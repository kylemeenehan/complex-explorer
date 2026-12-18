/**
 * Owns one WebGL2 context and draws Mandelbrot/Julia sets into it.
 *
 * Two rendering paths, chosen per frame:
 * - **direct** (shaders/fractal.frag): plain float32 escape time, used while
 *   the view is shallow enough for float32 coordinates.
 * - **perturb** (shaders/perturb.frag): perturbation against a high-precision
 *   reference orbit computed in a Web Worker. Works at any depth. Once the
 *   worker has also built the orbit's BLA table (src/math/bla.ts), pixels
 *   skip most iterations with it.
 *
 * Frames are rendered progressively, and the amount of GPU work is bounded:
 * - A cost model (pixels × iterations ÷ measured throughput) sizes
 *   every draw call and every frame's batch to a few milliseconds, so the
 *   page and its input stay responsive and a mobile GPU never runs long
 *   enough to trip its watchdog (which loses the context).
 * - Each frame draws into an offscreen "display" image that holds exactly
 *   what is on screen. When the view changes, the previous display image is
 *   first reprojected to the new view (moved and scaled, see
 *   shaders/reproject.frag), so panning and zooming track the input at
 *   display rate even when the fractal itself takes seconds.
 * - Expensive views then get a tiled low-resolution preview, then full
 *   resolution tiles, centre first. GPU fences pace the work: the queue is
 *   held to about TARGET_LATENCY_MS, and throughput is adapted to that.
 * - While the view is moving, frames carry little work and always present;
 *   once it settles, they carry more and present only now and then (see
 *   SCHEDULES).
 *
 * Other details:
 * - Shaders, buffers and textures are created once, not per frame.
 * - The canvas tracks its CSS size × devicePixelRatio (capped at
 *   MAX_DEVICE_PIXEL_RATIO) through a ResizeObserver.
 * - A lost WebGL context is restored when the browser allows it.
 * - The canvas gets `data-render-state="pending" | "done"`, so tests and the
 *   screenshot script can wait for a finished frame.
 */
import type { BigComplex } from '../math/bigfloat';
import { BLA_MAX_LEVELS, blaLog2DcMax, type BlaTable } from '../math/bla';
import type { FractalKind } from '../math/iterate';
import {
  bitsForRadius,
  type OrbitTarget,
  type ReferenceOrbit,
} from '../math/reference-orbit';
import { pixelSize, ratio, reprojection, type View } from '../math/viewport';
import { resolveIncludes } from './glsl';
import { buildPalette, PALETTE_SIZE, type PaletteId } from './palettes';
import {
  ReferenceComputer,
  type ReferenceProgress,
} from './perturbation/ReferenceComputer';
import vertexSource from './shaders/fullscreen.vert?raw';
import fractalSource from './shaders/fractal.frag?raw';
import perturbSource from './shaders/perturb.frag?raw';
import reprojectSource from './shaders/reproject.frag?raw';
import colourChunk from './shaders/colour.glsl?raw';

export type { FractalKind };

export type RenderParams = {
  kind: FractalKind;
  view: View;
  /** Julia parameter (ignored for the Mandelbrot set). */
  c: BigComplex;
  maxIter: number;
  /**
   * maxIter came from the depth heuristic: deep views may raise it to what
   * sampled pixels need (see suggestMaxIter).
   */
  autoIter?: boolean;
  bailout: number;
  palette: PaletteId;
  density: number;
  offset: number;
  smooth: boolean;
  interior: [number, number, number];
};

/** Views with a smaller radius than this use perturbation. */
const DEEP_LOG2_RADIUS = Math.log2(2e-4);
/** A reference stays usable while the view centre is within this many pixels of it. */
const MAX_REF_OFFSET_PX = 4096;
/** Past this offset a fresh reference is requested in the background. */
const REFRESH_REF_OFFSET_PX = 768;
const ORBIT_TEXTURE_WIDTH = 4096;

/** Device pixels per CSS pixel are capped at this (3× phones render at 2×). */
export const MAX_DEVICE_PIXEL_RATIO = 2;
/** Tile sides to choose from, largest first. */
const TILE_SIZES = [256, 128, 64, 32, 16];
/** Target GPU time of one draw call. */
const DRAW_BUDGET_MS = 6;
/**
 * How frames share the GPU. Measured in Chrome on Apple silicon:
 * - A frame that updates the canvas waits for all GPU work queued before it:
 *   4 ms of fractal work per presented frame halved the frame rate, and
 *   2 ms still dropped frames now and then. 1 ms held 60 fps.
 * - Work in frames that don't update the canvas costs the page nothing
 *   (24 ms per frame still ran at 60 fps).
 * - Small batches run slowly: per-frame batches of 12, 24 and 48 ms got
 *   39%, 51% and 61% of the GPU's throughput on one big submission. The GPU
 *   does best with work always queued.
 * - A fence is seen to have signalled only 3–4 frames (50–70 ms) after it
 *   was issued, however little work it covered.
 * WebKit differs (measured in the iOS 18.5 simulator): the next frame starts
 * only once the GPU has finished the last one's work, so queued work shows
 * up as long frames, not as pending fences. ThroughputEstimator handles both.
 * So while the view is moving, frames carry very little work and always
 * present (the reprojected picture keeps up with the input). Once it has
 * settled, frames carry much more work, enough is kept queued to keep the
 * GPU busy, and the canvas is updated only now and then. Only the settled
 * schedule adapts the throughput estimate.
 */
const SCHEDULES = {
  interactive: {
    budgetMs: 1,
    maxInFlight: 2,
    presentEveryMs: 0,
    adapt: false,
  },
  // Queued work is held to about TARGET_LATENCY_MS (see ThroughputEstimator):
  // far below GPU watchdog limits, and only a brief wait for the first frame
  // of a new gesture.
  settled: { budgetMs: 24, maxInFlight: 8, presentEveryMs: 250, adapt: true },
};
type Schedule = (typeof SCHEDULES)[keyof typeof SCHEDULES];
/** The view counts as moving for this long after it last changed. */
const INTERACTION_MS = 250;
/** Resolution divisors for the preview of views that take several frames. */
const PREVIEW_SCALES = [4, 8, 16];
/**
 * Starting guesses for throughput in pixel-iterations per millisecond, on
 * the low side so the first frames on a slow GPU are not too heavy. They
 * adapt within a few frames to how well the GPU keeps up.
 */
const INITIAL_THROUGHPUT = { direct: 2e7, perturb: 2e6, bla: 2e7 };
const MAX_THROUGHPUT = 1e11;
/**
 * While settled, aim for the oldest pending batch to be about this old: the
 * fence lag plus around 100 ms of queued work.
 */
const TARGET_LATENCY_MS = 150;
/** A batch still pending after this long means the estimate is far too high. */
const OVERDUE_MS = 400;
/** The most one overdue batch cuts the estimate by (as a factor). */
const MAX_OVERDUE_CUT = 1 / 8;

const CHUNKS = { colour: colourChunk };

type Mode = 'direct' | 'perturb';
/**
 * What the throughput estimate is kept for: BLA makes iterations far cheaper,
 * so perturbation with and without it are estimated separately.
 */
type CostKey = Mode | 'bla';

type Plan = {
  params: RenderParams;
  maxIter: number;
  /**
   * The iteration count the cost model goes by. An automatic limit can be far
   * above what nearly every pixel needs (see suggestMaxIter): judging the
   * work by it would teach the estimator too high a throughput. (Frames drawn
   * while the view moves do allow for the limit: see tick.)
   */
  costIter: number;
} & (
  | { mode: 'direct' }
  | {
      mode: 'perturb';
      orbit: ReferenceOrbit;
      offset: { mant: [number, number]; exp: number };
      /** The orbit's BLA table, if it is ready and serves this view. */
      bla: BlaTable | null;
    }
);

/**
 * Do two plans draw the same picture (up to BLA's rounding-level error)? A
 * job in progress then carries on with the newer plan instead of starting
 * again, e.g. when a BLA table or an unchanged iteration suggestion arrives.
 */
function samePicture(a: Plan, b: Plan): boolean {
  if (a.mode !== b.mode || a.params !== b.params || a.maxIter !== b.maxIter) {
    return false;
  }
  return a.mode === 'direct' || a.orbit === (b as typeof a).orbit;
}

function costKey(plan: Plan): CostKey {
  return plan.mode === 'perturb' && plan.bla ? 'bla' : plan.mode;
}

type Rect = { x: number; y: number; width: number; height: number };

/** One resolution of a job: scale 1 is the display itself, >1 a preview. */
type Pass = {
  scale: number;
  width: number;
  height: number;
  tiles: Rect[];
  next: number;
};

type Job = { plan: Plan; passes: Pass[]; pass: number };

/** GPU work issued in one frame, with the fence that says when it is done. */
type Batch = BatchInfo & { fence: WebGLSync };

type Target = {
  framebuffer: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
};

/** The WebGL context was lost: wait for `webglcontextrestored`. */
class ContextLostError extends Error {
  constructor() {
    super('The WebGL context was lost.');
  }
}

function compile(gl: WebGL2RenderingContext, type: GLenum, source: string) {
  const shader = gl.createShader(type);
  if (!shader) throw new ContextLostError();
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    // A lost context reports every shader as failed, with no log.
    if (gl.isContextLost()) throw new ContextLostError();
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

class Program {
  readonly program: WebGLProgram;
  private readonly locations = new Map<string, WebGLUniformLocation | null>();
  private readonly gl: WebGL2RenderingContext;

  constructor(gl: WebGL2RenderingContext, vs: string, fs: string) {
    this.gl = gl;
    const program = gl.createProgram();
    if (!program) throw new ContextLostError();
    const v = compile(gl, gl.VERTEX_SHADER, vs);
    const f = compile(gl, gl.FRAGMENT_SHADER, resolveIncludes(fs, CHUNKS));
    gl.attachShader(program, v);
    gl.attachShader(program, f);
    gl.bindAttribLocation(program, 0, 'aPosition');
    gl.linkProgram(program);
    gl.deleteShader(v);
    gl.deleteShader(f);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (gl.isContextLost()) throw new ContextLostError();
      throw new Error(`Shader link failed: ${gl.getProgramInfoLog(program)}`);
    }
    this.program = program;
  }

  loc(name: string) {
    if (!this.locations.has(name)) {
      this.locations.set(name, this.gl.getUniformLocation(this.program, name));
    }
    return this.locations.get(name)!;
  }
}

/** Does this view need perturbation? */
export function isDeep(view: View): boolean {
  return view.r.log2() < DEEP_LOG2_RADIUS;
}

/**
 * The reference orbit to ask for when rendering `params` on a canvas of
 * `size` (with headroom), with a BLA table that serves the view while the
 * reference stays within REFRESH_REF_OFFSET_PX of its centre.
 */
export function referenceTargetFor(
  params: RenderParams,
  size: Size,
): OrbitTarget {
  return {
    kind: params.kind,
    ref: { re: params.view.re, im: params.view.im },
    c: params.c,
    // In auto mode, compute far enough to discover how many iterations the
    // view really needs.
    maxIter: params.autoIter
      ? Math.min(Math.max(params.maxIter * 4, 20_000), MAX_AUTO_ITER)
      : Math.ceil(Math.max(params.maxIter * 1.25, 1000)),
    bailout: params.bailout,
    bits: bitsForRadius(params.view.r, 64),
    sampleRadius: params.autoIter ? params.view.r.toNumber() : undefined,
    blaLog2DcMax: blaLog2DcMax(
      params.view.r.log2(),
      size,
      REFRESH_REF_OFFSET_PX,
    ),
  };
}

/** Upper bound for automatically chosen iteration counts. */
export const MAX_AUTO_ITER = 400_000;

/**
 * Hysteresis for automatic iteration limits: keep the previous limit while
 * the desired one is within [0.8×, 1.25×] of it, so the picture doesn't
 * change every time a new reference orbit suggests a slightly different one.
 */
export function stableMaxIter(
  previous: number | null,
  desired: number,
): number {
  if (
    previous !== null &&
    desired >= previous * 0.8 &&
    desired <= previous * 1.25
  ) {
    return previous;
  }
  return desired;
}

type Size = { width: number; height: number };

/** How far (in pixels) the view centre is from a reference point. */
function offsetPixels(target: OrbitTarget, params: RenderParams, size: Size) {
  const ps = pixelSize(params.view, size);
  return Math.max(
    Math.abs(ratio(params.view.re.sub(target.ref.re), ps)),
    Math.abs(ratio(params.view.im.sub(target.ref.im), ps)),
  );
}

/** Can a reference (or a pending request for one) render these params? */
export function referenceUsable(
  target: OrbitTarget | ReferenceOrbit,
  params: RenderParams,
  size: Size,
  maxOffset = MAX_REF_OFFSET_PX,
): boolean {
  if (target.kind !== params.kind) return false;
  if (
    params.kind === 'julia' &&
    !(target.c.re.equals(params.c.re) && target.c.im.equals(params.c.im))
  ) {
    return false;
  }
  if (target.bits < bitsForRadius(params.view.r)) return false;
  if (params.bailout > Math.max(target.bailout, 1e4)) return false;
  // A reference that escaped before its iteration limit serves any limit.
  const finished =
    'lenA' in target &&
    target.lenA <= target.maxIter &&
    target.lenB <= target.maxIter;
  if (target.maxIter < params.maxIter && !finished) return false;
  return offsetPixels(target, params, size) < maxOffset;
}

/**
 * The orbit's BLA table, if it is ready and safe for these params: built for
 * a bailout no larger than the pixels' (so no step jumps over an escape), and
 * for the Mandelbrot set, serving every pixel's |δc| (the view may have moved
 * or zoomed out since the table was built).
 */
export function usableBla(
  orbit: ReferenceOrbit,
  params: RenderParams,
  size: Size,
): BlaTable | null {
  const table = orbit.bla;
  if (!table) return null;
  if (params.bailout < table.bailout) return null;
  return blaCovers(orbit, table.log2DcMax, params, size) ? table : null;
}

/**
 * Whether a table built for |δc| up to 2^log2DcMax around `target`'s
 * reference serves every pixel of the view (Julia tables don't depend on δc).
 */
export function blaCovers(
  target: OrbitTarget,
  log2DcMax: number,
  params: RenderParams,
  size: Size,
): boolean {
  if (target.kind === 'julia') return true;
  const ps = pixelSize(params.view, size);
  const farthestPx =
    Math.hypot(
      ratio(params.view.re.sub(target.ref.re), ps),
      ratio(params.view.im.sub(target.ref.im), ps),
    ) +
    Math.hypot(size.width, size.height) / 2;
  return Math.log2(farthestPx) + ps.log2() <= log2DcMax;
}

/**
 * An automatic iteration limit comes from pixels sampled over the view the
 * reference was made for. Once the view is more than this many times smaller
 * or larger, the limit no longer fits it (too low a limit distorts mini-brots
 * while zooming in on them), and it must be sampled again.
 */
const RESAMPLE_ZOOM = 2;

/** Is the orbit's suggested iteration limit out of date for this view? */
export function suggestionStale(
  orbit: ReferenceOrbit,
  params: RenderParams,
): boolean {
  // While the suggestion is being computed, let it finish: asking for a new
  // reference would cancel it, and the BLA table, again and again in a zoom.
  if (!params.autoIter || orbit.suggestedMaxIter === undefined) return false;
  // Made for a fixed limit, so never sampled.
  if (orbit.sampleRadius === undefined) return true;
  // Too deep to sample (the radius underflowed): a new one would be the same.
  if (orbit.sampleRadius === 0) return false;
  const zoom = params.view.r.log2() - Math.log2(orbit.sampleRadius);
  return Math.abs(zoom) > Math.log2(RESAMPLE_ZOOM);
}

/** The largest tile side in TILE_SIZES whose estimated cost fits the budget. */
export function tileSide(
  costPerPixelMs: number,
  budgetMs = DRAW_BUDGET_MS,
): number {
  return (
    TILE_SIZES.find((s) => s * s * costPerPixelMs <= budgetMs) ??
    TILE_SIZES[TILE_SIZES.length - 1]
  );
}

/** Split `area` into tiles of at most side × side, nearest to (cx, cy) first. */
export function makeTiles(
  area: Rect,
  side: number,
  cx = area.x + area.width / 2,
  cy = area.y + area.height / 2,
): Rect[] {
  const tiles: Rect[] = [];
  for (let y = area.y; y < area.y + area.height; y += side) {
    for (let x = area.x; x < area.x + area.width; x += side) {
      tiles.push({
        x,
        y,
        width: Math.min(side, area.x + area.width - x),
        height: Math.min(side, area.y + area.height - y),
      });
    }
  }
  const d = (t: Rect) =>
    Math.hypot(t.x + t.width / 2 - cx, t.y + t.height / 2 - cy);
  return tiles.sort((a, b) => d(a) - d(b));
}

/** What the throughput estimate needs to know about a batch of GPU work. */
export type BatchInfo = {
  mode: CostKey;
  /** Estimated pixel-iterations. */
  work: number;
  /** The work as the cost model estimated it, in ms. */
  estimateMs: number;
  /** The budget it was issued under, in ms. */
  budgetMs: number;
  /** performance.now() when it was issued. */
  issuedAt: number;
};

/**
 * Estimates GPU throughput (pixel-iterations per ms) for each shader, by
 * holding queue latency near a target. Each frame looks at the oldest batch
 * that was outstanding at the end of the previous frame, whether or not it
 * has finished since, and at its age.
 * - Chrome reports fences a few frames late, so single timings mean little.
 *   But that age is robust: it stays near the fence lag while the GPU keeps
 *   up and grows when it falls behind.
 * - WebKit (Safari, every iOS browser) runs the next frame only once the GPU
 *   has finished everything queued, so every batch has finished by the next
 *   frame. Its age then is how long the GPU took, frame time included. This
 *   is why finished batches count: looking only at pending ones, WebKit
 *   never shows any, and the estimate grew without bound until iOS reset the
 *   GPU.
 * After each full batch the estimate grows if that age is under
 * TARGET_LATENCY_MS and shrinks if it is over. A batch older than OVERDUE_MS
 * cuts the estimate at once: by half when it is first seen overdue (Chrome),
 * and by more when it turns out to have taken much longer (WebKit).
 */
export class ThroughputEstimator {
  private readonly value: Record<CostKey, number> = { ...INITIAL_THROUGHPUT };
  private latest: BatchInfo | null = null;
  private cutFor: BatchInfo | null = null;
  /** When the page was last shown again after being hidden. */
  private shownAt = -Infinity;

  get(mode: CostKey): number {
    return this.value[mode];
  }

  /**
   * The page has just become visible again. While it was hidden no frames
   * ran, so batches issued before then look as old as the pause was long:
   * they say nothing about the GPU and are ignored.
   */
  shown(now: number) {
    this.shownAt = now;
  }

  issued(batch: BatchInfo) {
    this.latest = batch;
  }

  /**
   * At the start of a frame, with the oldest batch that was outstanding at
   * the end of the previous frame (if any, finished since or not) and
   * whether the frame's schedule adapts the estimate.
   */
  frame(now: number, oldest: BatchInfo | null, adapt: boolean) {
    if (oldest && oldest.issuedAt < this.shownAt) return;
    const age = oldest ? now - oldest.issuedAt : 0;
    if (oldest && age > OVERDUE_MS) {
      if (oldest !== this.cutFor) {
        // Half when first seen overdue; in proportion when it took longer.
        const cut = Math.max(MAX_OVERDUE_CUT, Math.min(0.5, OVERDUE_MS / age));
        this.value[oldest.mode] *= cut;
        this.cutFor = oldest;
      }
      return;
    }
    const latest = this.latest;
    if (!adapt || !latest || latest.estimateMs < latest.budgetMs / 2) return;
    const factor = age > TARGET_LATENCY_MS ? 0.8 : 1.1;
    this.value[latest.mode] = Math.min(
      this.value[latest.mode] * factor,
      MAX_THROUGHPUT,
    );
    // One adjustment per batch issued.
    this.latest = null;
  }
}

export type RendererOptions = {
  /** Track the canvas's CSS size (default true). Off for offscreen export. */
  autoResize?: boolean;
  preserveDrawingBuffer?: boolean;
  onError?: (error: Error) => void;
  /** Progress of the reference orbit computation (null when idle). */
  onReferenceProgress?: (p: ReferenceProgress) => void;
  /** The iteration limit actually used, whenever it changes. */
  onIterations?: (maxIter: number) => void;
  /** The WebGL context was lost (true) or has been restored (false). */
  onContextLost?: (lost: boolean) => void;
};

export class FractalRenderer {
  readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private direct!: Program;
  private perturb!: Program;
  private reproject!: Program;
  private vao!: WebGLVertexArrayObject;
  private buffer!: WebGLBuffer;
  private paletteTex!: WebGLTexture;
  private orbitTex!: WebGLTexture;
  private blaTex!: WebGLTexture;
  /** Width in texels of the BLA table in blaTex. */
  private blaWidth = 1;
  /** Use BLA tables when they are ready (off only for tests and comparisons). */
  private blaEnabled = true;
  /** GL objects exist (false while the context is lost). */
  private live = false;
  /** Two display images: `display[front]` is what is on screen. */
  private display: [Target, Target] | null = null;
  private front = 0;
  /** The view shown by display[front], for reprojection. */
  private shownView: View | null = null;
  private preview: Target | null = null;
  private loadedPalette: PaletteId | null = null;
  private params: RenderParams | null = null;
  private orbit: ReferenceOrbit | null = null;
  private readonly references: ReferenceComputer;
  private job: Job | null = null;
  /**
   * What the last job drew (or is drawing), at what size, and whether every
   * full-resolution tile was (or will be) drawn with a BLA table.
   */
  private drawn: {
    plan: Plan;
    width: number;
    height: number;
    allBla: boolean;
  } | null = null;
  private dirty = false;
  /** Batches issued and not yet known to be finished, oldest first. */
  private batches: Batch[] = [];
  private readonly throughput = new ThroughputEstimator();
  /** performance.now() when the view last changed. */
  private viewChangedAt = -Infinity;
  /** The automatic iteration limit last used (for stableMaxIter). */
  private autoMaxIter: number | null = null;
  /** The typical iteration count last suggested (see Plan.costIter). */
  private autoTypicalIter: number | null = null;
  private presentedAt = -Infinity;
  private frame = 0;
  private resizeObserver?: ResizeObserver;
  private disposed = false;
  private readonly onError: (error: Error) => void;
  private readonly onContextLost: (lost: boolean) => void;
  private orbitWaiters: (() => void)[] = [];
  private readonly onIterations: (maxIter: number) => void;
  private reportedIterations = 0;

  constructor(canvas: HTMLCanvasElement, options: RendererOptions = {}) {
    this.canvas = canvas;
    this.onError = options.onError ?? ((e) => console.error(e));
    this.onIterations = options.onIterations ?? (() => {});
    this.onContextLost = options.onContextLost ?? (() => {});
    const gl = canvas.getContext('webgl2', {
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? false,
    });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;
    canvas.addEventListener('webglcontextlost', this.handleContextLost);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored);
    document.addEventListener('visibilitychange', this.handleVisibility);
    try {
      this.init();
    } catch (err) {
      // A context lost already will be restored later; anything else is fatal.
      if (!(err instanceof ContextLostError)) throw err;
    }
    this.references = new ReferenceComputer(
      (orbit) => this.setReference(orbit),
      options.onReferenceProgress ?? (() => {}),
      (orbit, suggestion) => {
        orbit.suggestedMaxIter = suggestion?.limit ?? null;
        orbit.typicalMaxIter = suggestion?.typical ?? null;
        if (orbit !== this.orbit) return;
        this.wakeWaiters();
        if (this.params?.autoIter) this.invalidate();
      },
      (orbit, table) => this.setBla(orbit, table),
    );
    if (import.meta.env.DEV) {
      // Test/debug hook: e2e tests sample rendered pixels through this.
      (
        canvas as HTMLCanvasElement & { __fractal?: FractalRenderer }
      ).__fractal = this;
    }

    if (options.autoResize ?? true) {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        const dpr = window.devicePixelRatio || 1;
        const box = entry.devicePixelContentBoxSize?.[0];
        const width = box
          ? box.inlineSize
          : Math.round(entry.contentRect.width * dpr);
        const height = box
          ? box.blockSize
          : Math.round(entry.contentRect.height * dpr);
        const k = Math.min(1, MAX_DEVICE_PIXEL_RATIO / dpr);
        this.setSize(Math.round(width * k), Math.round(height * k));
      });
      try {
        this.resizeObserver.observe(canvas, {
          box: 'device-pixel-content-box',
        });
      } catch {
        this.resizeObserver.observe(canvas);
      }
    }
  }

  private init() {
    const gl = this.gl;
    if (gl.isContextLost()) throw new ContextLostError();
    this.direct = new Program(gl, vertexSource, fractalSource);
    this.perturb = new Program(gl, vertexSource, perturbSource);
    this.reproject = new Program(gl, vertexSource, reprojectSource);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 3, -1, -1, 3]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.paletteTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.loadedPalette = null;

    this.orbitTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.orbitTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.orbit) this.uploadOrbit(this.orbit);

    this.blaTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.blaTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.orbit?.bla) this.uploadBla(this.orbit.bla);

    this.display = null;
    this.shownView = null;
    this.preview = null;
    this.batches = [];
    this.live = true;
  }

  private handleContextLost = (e: Event) => {
    // preventDefault tells the browser we want the context back.
    e.preventDefault();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.live = false;
    // Every GL object, the fences included, died with the context.
    this.batches = [];
    this.job = null;
    this.drawn = null;
    this.display = null;
    this.shownView = null;
    this.preview = null;
    this.dirty = true;
    this.onContextLost(true);
  };

  private handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      this.throughput.shown(performance.now());
    }
  };

  private handleContextRestored = () => {
    try {
      this.init();
    } catch (err) {
      // Lost again already: wait for the next restore.
      if (err instanceof ContextLostError) return;
      this.onError(err as Error);
      return;
    }
    this.onContextLost(false);
    this.invalidate();
  };

  /** Set the backing-store size in device pixels. */
  setSize(width: number, height: number) {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.invalidate();
  }

  setParams(params: RenderParams, { draw = true } = {}) {
    if (this.params && this.params.view !== params.view) {
      this.viewChangedAt = performance.now();
    }
    this.params = params;
    if (draw) this.invalidate();
  }

  /** Install a reference orbit (normally called when the worker finishes). */
  setReference(orbit: ReferenceOrbit) {
    if (this.disposed) return;
    this.orbit = orbit;
    if (this.live) this.uploadOrbit(orbit);
    this.wakeWaiters();
    this.invalidate();
  }

  private wakeWaiters() {
    const waiters = this.orbitWaiters;
    this.orbitWaiters = [];
    waiters.forEach((w) => w());
  }

  /**
   * Install an orbit's BLA table (normally called when the worker has built
   * it, soon after the orbit). A render in progress with that orbit switches
   * to it for its remaining tiles, rather than starting again (samePicture).
   */
  setBla(orbit: ReferenceOrbit, table: BlaTable) {
    if (this.disposed) return;
    orbit.bla = table;
    if (orbit !== this.orbit) return;
    if (this.live) this.uploadBla(table);
    this.invalidate();
  }

  /** Turn BLA on or off (for tests and comparisons; it is on by default). */
  setBlaEnabled(on: boolean) {
    this.blaEnabled = on;
    // Draw again, so the picture really is with (or without) BLA.
    this.drawn = null;
    this.invalidate();
  }

  /**
   * Whether the picture on screen (or being drawn) is drawn entirely with
   * BLA. A table that arrives after some tiles were drawn speeds up the rest
   * but doesn't count; setBlaEnabled(true) draws the picture again. For tests.
   */
  get blaInUse(): boolean {
    return this.drawn?.allBla ?? false;
  }

  /**
   * Resolves once the current params can be drawn as they should finally look:
   * a reference orbit is ready if needed, and so is an automatic limit.
   */
  ready(): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        const plan = this.plan();
        const sampling =
          plan?.mode === 'perturb' &&
          plan.params.autoIter &&
          plan.orbit.suggestedMaxIter === undefined;
        if (plan && !sampling) resolve();
        else this.orbitWaiters.push(check);
      };
      check();
    });
  }

  /** The view currently on screen (possibly a reprojected placeholder). For tests. */
  get presentedView(): View | null {
    return this.shownView;
  }

  private invalidate() {
    if (this.disposed) return;
    this.dirty = true;
    this.canvas.dataset.renderState = 'pending';
    this.schedule();
  }

  private schedule() {
    if (this.disposed || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      try {
        this.tick();
      } catch (err) {
        this.onError(err as Error);
      }
    });
  }

  private uploadOrbit(orbit: ReferenceOrbit) {
    const gl = this.gl;
    const points = orbit.data.length / 4;
    const width = Math.min(ORBIT_TEXTURE_WIDTH, Math.max(points, 1));
    const height = Math.ceil(points / width);
    let data = orbit.data;
    if (data.length < width * height * 4) {
      data = new Float32Array(width * height * 4);
      data.set(orbit.data);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.orbitTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      width,
      height,
      0,
      gl.RGBA,
      gl.FLOAT,
      data,
    );
  }

  private uploadBla(table: BlaTable) {
    const gl = this.gl;
    const texels = table.data.length / 4;
    const width = Math.min(ORBIT_TEXTURE_WIDTH, Math.max(texels, 1));
    const height = Math.max(1, Math.ceil(texels / width));
    let data = table.data;
    if (data.length < width * height * 4) {
      data = new Float32Array(width * height * 4);
      data.set(table.data);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.blaTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32F,
      width,
      height,
      0,
      gl.RGBA,
      gl.FLOAT,
      data,
    );
    this.blaWidth = width;
  }

  /** Decide how to draw the current params, requesting a reference orbit if needed. */
  private plan(): Plan | null {
    const params = this.params;
    if (!params) return null;
    if (!isDeep(params.view)) {
      const maxIter = params.maxIter;
      return { mode: 'direct', params, maxIter, costIter: maxIter };
    }

    const size = {
      width: this.gl.drawingBufferWidth,
      height: this.gl.drawingBufferHeight,
    };
    const pending = this.references.pending;
    // A request in progress is left to finish if it will be able to draw
    // this view, with BLA: restarting it on every move could mean it never
    // finishes, but one whose table won't cover the view (zooming out)
    // would arrive only to be replaced.
    const pendingOk =
      pending !== null &&
      referenceUsable(pending, params, size) &&
      (pending.blaLog2DcMax === undefined ||
        blaCovers(pending, pending.blaLog2DcMax, params, size));
    const orbit = this.orbit;
    const usable = orbit !== null && referenceUsable(orbit, params, size);
    const bla = usable ? usableBla(orbit, params, size) : null;
    const fresh =
      usable &&
      offsetPixels(orbit, params, size) < REFRESH_REF_OFFSET_PX &&
      orbit.bits >= bitsForRadius(params.view.r, 16) &&
      // A table that no longer serves the view (zoomed out, or a lower
      // bailout) calls for a new one. No table yet (still being built) or
      // none at all (its worker failed: a new one would fail too) doesn't.
      (!orbit.bla || bla !== null) &&
      !suggestionStale(orbit, params);
    if (!fresh && !pendingOk) {
      this.references.request(referenceTargetFor(params, size));
    }
    if (!usable) return null;

    const re = params.view.re.sub(orbit.ref.re).toFloatExp();
    const im = params.view.im.sub(orbit.ref.im).toFloatExp();
    const exp = Math.max(
      re.mant ? re.exp : -Infinity,
      im.mant ? im.exp : -Infinity,
    );
    const offset = Number.isFinite(exp)
      ? {
          mant: [
            re.mant * 2 ** (re.exp - exp),
            im.mant * 2 ** (im.exp - exp),
          ] as [number, number],
          exp,
        }
      : { mant: [0, 0] as [number, number], exp: -100000 };
    let maxIter = params.maxIter;
    let costIter = maxIter;
    if (params.autoIter) {
      let desired = Math.max(maxIter, orbit.suggestedMaxIter ?? 0);
      // While this orbit's suggestion is still being computed, don't drop
      // below the limit in use: it will most likely be needed again.
      if (orbit.suggestedMaxIter === undefined && this.autoMaxIter !== null) {
        desired = Math.max(desired, this.autoMaxIter);
      }
      maxIter = stableMaxIter(this.autoMaxIter, desired);
      // Don't run past the end of an unfinished reference.
      if (orbit.lenA > orbit.maxIter) {
        maxIter = Math.min(maxIter, orbit.maxIter);
      }
      this.autoMaxIter = maxIter;
      // As for the limit, keep to the last value while sampling.
      if (orbit.typicalMaxIter !== undefined) {
        this.autoTypicalIter = orbit.typicalMaxIter;
      }
      costIter = Math.min(
        maxIter,
        Math.max(params.maxIter, this.autoTypicalIter ?? 0),
      );
    }
    return {
      mode: 'perturb',
      params,
      maxIter,
      costIter,
      orbit,
      offset,
      bla: this.blaEnabled ? bla : null,
    };
  }

  private makeTarget(w: number, h: number, old: Target | null): Target {
    const gl = this.gl;
    if (old && old.width === w && old.height === h) return old;
    if (old) {
      gl.deleteFramebuffer(old.framebuffer);
      gl.deleteTexture(old.texture);
    }
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    );
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { framebuffer, texture, width: w, height: h };
  }

  private ensureTargets(width: number, height: number) {
    const old = this.display;
    if (!old || old[0].width !== width || old[0].height !== height) {
      // A new size: the old picture can't be reprojected.
      this.display = [
        this.makeTarget(width, height, old?.[0] ?? null),
        this.makeTarget(width, height, old?.[1] ?? null),
      ];
      this.shownView = null;
    }
    this.preview = this.makeTarget(
      Math.max(1, Math.ceil(width / PREVIEW_SCALES[0])),
      Math.max(1, Math.ceil(height / PREVIEW_SCALES[0])),
      this.preview,
    );
  }

  /** Bind the program and set every uniform for a plan rendered at width × height. */
  private applyPlan(plan: Plan, width: number, height: number) {
    const gl = this.gl;
    const p = plan.params;
    const prog = plan.mode === 'direct' ? this.direct : this.perturb;
    gl.useProgram(prog.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
    if (this.loadedPalette !== p.palette) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        PALETTE_SIZE,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        buildPalette(p.palette),
      );
      this.loadedPalette = p.palette;
    }
    gl.uniform1i(prog.loc('uPalette'), 0);
    gl.uniform1f(prog.loc('uDensity'), p.density);
    gl.uniform1f(prog.loc('uOffset'), p.offset);
    gl.uniform1f(prog.loc('uBailout'), p.bailout);
    gl.uniform1i(prog.loc('uSmooth'), p.smooth ? 1 : 0);
    gl.uniform3f(prog.loc('uInterior'), ...p.interior);
    gl.uniform2f(prog.loc('uResolution'), width, height);
    gl.uniform1i(prog.loc('uKind'), p.kind === 'mandelbrot' ? 0 : 1);
    gl.uniform1i(prog.loc('uMaxIter'), plan.maxIter);
    // Same mapping as src/math/viewport.ts, in this target's pixels.
    const ps = pixelSize(p.view, { width, height });

    if (plan.mode === 'direct') {
      gl.uniform2f(
        prog.loc('uCenter'),
        p.view.re.toNumber(),
        p.view.im.toNumber(),
      );
      gl.uniform1f(prog.loc('uPixelSize'), ps.toNumber());
      gl.uniform2f(prog.loc('uC'), p.c.re.toNumber(), p.c.im.toNumber());
    } else {
      const fe = ps.toFloatExp();
      gl.uniform1f(prog.loc('uPixelMant'), fe.mant);
      gl.uniform1i(prog.loc('uPixelExp'), fe.exp);
      gl.uniform2f(prog.loc('uRefOffsetMant'), ...plan.offset.mant);
      gl.uniform1i(prog.loc('uRefOffsetExp'), plan.offset.exp);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.orbitTex);
      gl.uniform1i(prog.loc('uOrbit'), 1);
      gl.uniform1i(
        prog.loc('uOrbitWidth'),
        Math.min(ORBIT_TEXTURE_WIDTH, plan.orbit.data.length / 4),
      );
      gl.uniform1i(prog.loc('uLenA'), plan.orbit.lenA);
      gl.uniform1i(prog.loc('uStartB'), plan.orbit.startB);
      gl.uniform1i(prog.loc('uLenB'), plan.orbit.lenB);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.blaTex);
      gl.uniform1i(prog.loc('uBla'), 2);
      const bla = plan.bla;
      gl.uniform1i(prog.loc('uBlaOn'), bla ? 1 : 0);
      if (bla) {
        gl.uniform1i(prog.loc('uBlaWidth'), this.blaWidth);
        gl.uniform1i(prog.loc('uBlaMinLevel'), bla.minLevel);
        gl.uniform1i(prog.loc('uBlaLevelsA'), bla.startA.length);
        gl.uniform1i(prog.loc('uBlaLevelsB'), bla.startB.length);
        const starts = new Int32Array(BLA_MAX_LEVELS);
        starts.set(bla.startA);
        gl.uniform1iv(prog.loc('uBlaStartA'), starts);
        starts.fill(0);
        starts.set(bla.startB);
        gl.uniform1iv(prog.loc('uBlaStartB'), starts);
      }
    }
  }

  /** Estimated GPU milliseconds per pixel for a plan, typical or at worst. */
  private costPerPixel(plan: Plan, worst = false): number {
    const iterations = worst ? plan.maxIter : plan.costIter;
    return iterations / this.throughput.get(costKey(plan));
  }

  private makeJob(plan: Plan, width: number, height: number): Job {
    const perPixel = this.costPerPixel(plan);
    const fullMs = width * height * perPixel;
    const passes: Pass[] = [];
    if (fullMs > SCHEDULES.settled.budgetMs) {
      // Too much for one frame: show a coarse preview first, coarse enough
      // to take no more than a couple of frames.
      const scale =
        PREVIEW_SCALES.find(
          (s) => fullMs / (s * s) <= 2 * SCHEDULES.settled.budgetMs,
        ) ?? PREVIEW_SCALES[PREVIEW_SCALES.length - 1];
      const w = Math.max(1, Math.ceil(width / scale));
      const h = Math.max(1, Math.ceil(height / scale));
      passes.push({
        scale,
        width: w,
        height: h,
        tiles: makeTiles({ x: 0, y: 0, width: w, height: h }, TILE_SIZES[0]),
        next: 0,
      });
    }
    passes.push({
      scale: 1,
      width,
      height,
      tiles: makeTiles({ x: 0, y: 0, width, height }, TILE_SIZES[0]),
      next: 0,
    });
    return { plan, passes, pass: 0 };
  }

  /**
   * Draw the image of display[front] (showing shownView) moved and scaled
   * to `view` into the other display image, and make that the front.
   */
  private reprojectTo(view: View) {
    const gl = this.gl;
    const [a, b] = this.display!;
    const from = this.front === 0 ? a : b;
    const to = this.front === 0 ? b : a;
    gl.bindFramebuffer(gl.FRAMEBUFFER, to.framebuffer);
    gl.viewport(0, 0, to.width, to.height);
    gl.disable(gl.SCISSOR_TEST);
    const map = this.shownView
      ? reprojection(this.shownView, view, {
          width: to.width,
          height: to.height,
        })
      : null;
    if (map && Number.isFinite(map.scale) && map.scale > 0) {
      const prog = this.reproject;
      gl.useProgram(prog.program);
      gl.bindVertexArray(this.vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, from.texture);
      gl.uniform1i(prog.loc('uPrevious'), 0);
      gl.uniform2f(prog.loc('uResolution'), to.width, to.height);
      gl.uniform1f(prog.loc('uScale'), map.scale);
      // Screen y is down, GL's is up.
      gl.uniform2f(prog.loc('uShift'), map.dx, -map.dy);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    this.front = 1 - this.front;
    this.shownView = view;
  }

  private tick() {
    const gl = this.gl;
    if (gl.isContextLost() || !this.live) return;

    // Retire finished batches and update the throughput estimate. The
    // estimate goes by the oldest batch outstanding before this frame, even
    // if it has finished: in WebKit it always has (see ThroughputEstimator).
    const now = performance.now();
    const oldest = this.batches[0] ?? null;
    while (
      this.batches.length > 0 &&
      gl.clientWaitSync(this.batches[0].fence, 0, 0) !== gl.TIMEOUT_EXPIRED
    ) {
      gl.deleteSync(this.batches.shift()!.fence);
    }
    if (this.batches.length === 0 && !this.job && !this.dirty) {
      // The GPU has finished everything issued, so a completed job is on screen.
      this.canvas.dataset.renderState = 'done';
    }
    const schedule: Schedule =
      now - this.viewChangedAt < INTERACTION_MS
        ? SCHEDULES.interactive
        : SCHEDULES.settled;
    this.throughput.frame(now, oldest, schedule.adapt);
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    let moved = false;
    if (this.dirty && this.params) {
      this.ensureTargets(width, height);
      const view = this.params.view;
      if (this.shownView !== view) {
        // Show the last picture moved to the new view straight away.
        this.reprojectTo(view);
        moved = true;
      }
      const plan = this.plan();
      if (!plan) {
        // Waiting for a reference orbit (setReference re-triggers). Keep
        // showing the reprojected picture meanwhile.
        this.job = null;
        this.drawn = null;
        if (moved) this.present();
        return;
      }
      this.dirty = false;
      if (plan.maxIter !== this.reportedIterations) {
        this.reportedIterations = plan.maxIter;
        this.onIterations(plan.maxIter);
      }
      const drawn = this.drawn;
      if (
        !moved &&
        drawn &&
        drawn.width === width &&
        drawn.height === height &&
        samePicture(drawn.plan, plan)
      ) {
        // Nothing new to see: finish the job in progress (if any) with the
        // new plan, which may draw faster.
        const full = this.job?.passes[this.job.passes.length - 1];
        const started = !full || full.next > 0;
        drawn.allBla = (drawn.allBla || !started) && costKey(plan) === 'bla';
        if (this.job) this.job.plan = plan;
        drawn.plan = plan;
      } else {
        this.job = this.makeJob(plan, width, height);
        this.drawn = { plan, width, height, allBla: costKey(plan) === 'bla' };
      }
    }
    const job = this.job;
    if (!job || this.batches.length >= schedule.maxInFlight) {
      if (moved) this.present();
      // Keep checking until the last fences signal and the frame is done.
      if (this.batches.length > 0 || job) this.schedule();
      // Nothing was left to draw (the new plan matched the finished picture).
      else this.canvas.dataset.renderState = 'done';
      return;
    }

    const display = this.display![this.front];
    const preview = this.preview!;
    // While the view moves, every frame must be on time, so allow for tiles
    // where all pixels run to the limit: the centre, drawn first, is often the
    // inside of the mini-brot being zoomed in on.
    const perPixel = this.costPerPixel(
      job.plan,
      schedule === SCHEDULES.interactive,
    );
    // Tiles are queued at the largest size and split as the throughput
    // estimate requires, so they grow again as the estimate improves.
    // No tile may exceed the frame's budget: one 4 ms tile per presented
    // frame already halves the frame rate.
    const side = tileSide(
      perPixel,
      Math.min(DRAW_BUDGET_MS, schedule.budgetMs),
    );
    const firstPass = job.pass;
    let estimateMs = 0;
    while (job.pass < job.passes.length) {
      const pass = job.passes[job.pass];
      const target = pass.scale === 1 ? display : preview;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, pass.width, pass.height);
      this.applyPlan(job.plan, pass.width, pass.height);
      gl.enable(gl.SCISSOR_TEST);
      const first = pass.next;
      while (pass.next < pass.tiles.length) {
        const t = pass.tiles[pass.next];
        if (t.width > side || t.height > side) {
          const parts = makeTiles(t, side, pass.width / 2, pass.height / 2);
          pass.tiles.splice(pass.next, 1, ...parts);
          continue;
        }
        const ms = t.width * t.height * perPixel;
        // Always draw at least one tile per frame.
        if (estimateMs > 0 && estimateMs + ms > schedule.budgetMs) break;
        // Preview tiles get a one-texel apron: they are scaled up with
        // linear filtering, which reads just beyond each tile's edge.
        const apron = pass.scale === 1 ? 0 : 1;
        gl.scissor(
          t.x - apron,
          t.y - apron,
          t.width + 2 * apron,
          t.height + 2 * apron,
        );
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        estimateMs += ms;
        pass.next++;
      }
      gl.disable(gl.SCISSOR_TEST);
      if (pass.scale !== 1) this.blitPreview(pass, first, display);
      if (pass.next < pass.tiles.length) break;
      job.pass++;
    }
    const finished = job.pass >= job.passes.length;
    if (
      moved ||
      finished ||
      job.pass !== firstPass ||
      now - this.presentedAt >= schedule.presentEveryMs
    ) {
      this.present();
    }

    const issued: Batch = {
      fence: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!,
      mode: costKey(job.plan),
      work: estimateMs * this.throughput.get(costKey(job.plan)),
      estimateMs,
      budgetMs: schedule.budgetMs,
      issuedAt: performance.now(),
    };
    this.batches.push(issued);
    this.throughput.issued(issued);
    gl.flush();
    if (finished) this.job = null;
    this.schedule();
  }

  /** Scale preview tiles [first, pass.next) up into the display image. */
  private blitPreview(pass: Pass, first: number, display: Target) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.preview!.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, display.framebuffer);
    const sx = display.width / pass.width;
    const sy = display.height / pass.height;
    for (let i = first; i < pass.next; i++) {
      const t = pass.tiles[i];
      gl.blitFramebuffer(
        t.x,
        t.y,
        t.x + t.width,
        t.y + t.height,
        Math.round(t.x * sx),
        Math.round(t.y * sy),
        Math.round((t.x + t.width) * sx),
        Math.round((t.y + t.height) * sy),
        gl.COLOR_BUFFER_BIT,
        gl.LINEAR,
      );
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  }

  /** Copy the display image to the canvas. */
  private present() {
    const gl = this.gl;
    this.presentedAt = performance.now();
    const display = this.display![this.front];
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, display.framebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(
      0,
      0,
      display.width,
      display.height,
      0,
      0,
      display.width,
      display.height,
      gl.COLOR_BUFFER_BIT,
      gl.NEAREST,
    );
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  /**
   * Draw synchronously into the canvas's own framebuffer (for export and
   * tests). Returns false if a needed reference orbit isn't ready yet.
   */
  drawNow(scissor?: Rect): boolean {
    const gl = this.gl;
    if (!this.live || gl.isContextLost()) return false;
    const plan = this.plan();
    if (!plan) return false;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    this.applyPlan(plan, width, height);
    if (scissor) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(scissor.x, scissor.y, scissor.width, scissor.height);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.SCISSOR_TEST);
    return true;
  }

  /** Which path the current params use. */
  get mode(): 'direct' | 'perturb' | null {
    if (!this.params) return null;
    return isDeep(this.params.view) ? 'perturb' : 'direct';
  }

  /**
   * Render now and read back RGB at CSS-pixel positions (top-left origin).
   * For tests and debugging; this stalls the GPU pipeline.
   */
  samplePixels(points: { x: number; y: number }[]): [number, number, number][] {
    if (!this.drawNow()) {
      throw new Error('Not ready to draw (reference orbit pending)');
    }
    const gl = this.gl;
    const rect = this.canvas.getBoundingClientRect();
    const sx = gl.drawingBufferWidth / rect.width;
    const sy = gl.drawingBufferHeight / rect.height;
    const px = new Uint8Array(4);
    return points.map(({ x, y }) => {
      const dx = Math.floor(x * sx);
      const dy = gl.drawingBufferHeight - 1 - Math.floor(y * sy);
      gl.readPixels(dx, dy, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return [px[0], px[1], px[2]];
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.resizeObserver?.disconnect();
    this.references.dispose();
    document.removeEventListener('visibilitychange', this.handleVisibility);
    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.removeEventListener(
      'webglcontextrestored',
      this.handleContextRestored,
    );
    if (!this.live) return;
    const gl = this.gl;
    // Free GPU objects, but leave the context itself alone: React StrictMode
    // remounts reuse the same canvas, and getContext would return a lost context.
    for (const b of this.batches) gl.deleteSync(b.fence);
    gl.deleteProgram(this.direct.program);
    gl.deleteProgram(this.perturb.program);
    gl.deleteProgram(this.reproject.program);
    gl.deleteBuffer(this.buffer);
    gl.deleteVertexArray(this.vao);
    gl.deleteTexture(this.paletteTex);
    gl.deleteTexture(this.orbitTex);
    gl.deleteTexture(this.blaTex);
    for (const t of [...(this.display ?? []), this.preview]) {
      if (t) {
        gl.deleteFramebuffer(t.framebuffer);
        gl.deleteTexture(t.texture);
      }
    }
  }
}

/** Export tile sides stay within these bounds. */
const EXPORT_TILE_MIN = 32;
const EXPORT_TILE_MAX = 512;
/** Aim each export draw at about this long, well under GPU watchdog limits. */
const EXPORT_DRAW_TARGET_MS = 40;

/**
 * Render a view at an arbitrary resolution into a PNG. Draws in tiles sized
 * from measured draw times, so a heavy render doesn't trip the GPU watchdog
 * (which would lose the context) in one enormous draw call.
 */
export async function renderToBlob(
  params: RenderParams,
  width: number,
  height: number,
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const renderer = new FractalRenderer(canvas, {
    autoResize: false,
    preserveDrawingBuffer: true,
  });
  try {
    renderer.setParams(params, { draw: false });
    await renderer.ready();
    const gl = canvas.getContext('webgl2')!;
    let tile = 64;
    // Rows of tiles; the tile size adapts between rows.
    for (let y = 0; y < height; ) {
      const rowHeight = tile;
      let slowest = 0;
      for (let x = 0; x < width; x += rowHeight) {
        const started = performance.now();
        renderer.drawNow({ x, y, width: rowHeight, height: rowHeight });
        gl.finish();
        slowest = Math.max(slowest, performance.now() - started);
        if (gl.isContextLost()) throw new Error('The WebGL context was lost.');
        // Yield so the page stays responsive during big exports.
        await new Promise((r) => setTimeout(r, 0));
      }
      y += rowHeight;
      if (slowest > EXPORT_DRAW_TARGET_MS) {
        tile = Math.max(EXPORT_TILE_MIN, tile / 2);
      } else if (slowest < EXPORT_DRAW_TARGET_MS / 4) {
        tile = Math.min(EXPORT_TILE_MAX, tile * 2);
      }
    }
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Export failed'))),
        'image/png',
      ),
    );
  } finally {
    renderer.dispose();
    canvas
      .getContext('webgl2')
      ?.getExtension('WEBGL_lose_context')
      ?.loseContext();
  }
}
