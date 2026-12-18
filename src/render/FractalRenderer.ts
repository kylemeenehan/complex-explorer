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
 * - Finished pixels are kept in a tile cache (src/render/tile-cache.ts):
 *   tiles on pixel lattices fixed in the complex plane, in texture arrays.
 *   Every frame shows the cached tiles moved and scaled to the current view
 *   (shaders/tiles.vert), so panning and zooming track the input at display
 *   rate even when the fractal itself takes seconds. A pan moves tiles by
 *   whole pixels, so they stay exact and only tiles coming into view are
 *   drawn; tiles that scroll off stay cached until their slots are needed.
 *   A zoom shows each tile resampled once, straight from its slot, until
 *   tiles at the new pixel size are drawn over it.
 * - Tiles are drawn centre first. Where nothing can be shown (a first
 *   picture, edges revealed by zooming out, a new colouring or Julia c),
 *   a coarse preview grid is drawn first if the full picture would be slow.
 *   GPU fences pace the work: the queue is held to about TARGET_LATENCY_MS,
 *   and throughput is adapted to that.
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
import type { BigComplex, BigFloat } from '../math/bigfloat';
import { BLA_MAX_LEVELS, blaLog2DcMax, type BlaTable } from '../math/bla';
import type { FractalKind } from '../math/iterate';
import {
  bitsForRadius,
  type OrbitTarget,
  type ReferenceOrbit,
} from '../math/reference-orbit';
import {
  latticeFor,
  latticeOrigin,
  latticePlacement,
  pixelSize,
  ratio,
  type Lattice,
  type View,
} from '../math/viewport';
import { resolveIncludes } from './glsl';
import { buildPalette, PALETTE_SIZE, type PaletteId } from './palettes';
import {
  ReferenceComputer,
  type ReferenceProgress,
} from './perturbation/ReferenceComputer';
import vertexSource from './shaders/fullscreen.vert?raw';
import fractalSource from './shaders/fractal.frag?raw';
import perturbSource from './shaders/perturb.frag?raw';
import tilesVertexSource from './shaders/tiles.vert?raw';
import tilesSource from './shaders/tiles.frag?raw';
import colourChunk from './shaders/colour.glsl?raw';
import {
  APRON,
  Coverage,
  containsRect,
  entryDone,
  finishPart,
  localRange,
  neededRect,
  PREVIEW_TILE,
  requireRect,
  sameStyle,
  splitRect,
  TILE,
  TileStore,
  tilesMeeting,
  visibleTiles,
  type EvictionRank,
  type Grid,
  type Style,
} from './tile-cache';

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
/**
 * How far beyond the canvas (diagonally) a pixel drawn for an exact tile
 * can lie (its apron): BLA tables must serve those pixels too.
 */
export const TILE_OVERHANG_PX = Math.ceil((APRON + 1) * Math.SQRT2);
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
 * present (the cached picture keeps up with the input). Once it has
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
/** Resolution divisors for previews, where nothing can be shown yet. */
const PREVIEW_SCALES = [2, 4, 8, 16];
/** Keep about this many canvases' worth of exact tiles... */
const CACHE_SCREENS = 3;
/** ...but no more than this many bytes of them per canvas. */
const MAX_CACHE_BYTES = 128 * 2 ** 20;
/** Atlas layers are at most this many texels a side. */
const MAX_LAYER_SIDE = 1040;
/** Side of the cells the coverage map is kept in, in device pixels. */
const COVERAGE_CELL = 32;
/** Pixel sizes this close (relative) count as the same grid. */
const SAME_PIXEL_SIZE = 2 ** -30;
/**
 * A grid serves views within this many of its pixels of its anchor, so that
 * pixel offsets stay exact in float32 in the shaders.
 */
const MAX_GRID_OFFSET = 2 ** 20;
/** Grids scaled by less or more than this are not shown. */
const MIN_SHOWN_SCALE = 1 / 8;
const MAX_SHOWN_SCALE = 32;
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
      /** The orbit's BLA table, if it is ready and serves this view. */
      bla: BlaTable | null;
    }
);

function costKey(plan: Plan): CostKey {
  return plan.mode === 'perturb' && plan.bla ? 'bla' : plan.mode;
}

type Rect = { x: number; y: number; width: number; height: number };

/** GPU work issued in one frame, with the fence that says when it is done. */
type Batch = BatchInfo & { fence: WebGLSync };

/** A tile store and the texture array its slots live in. */
type Atlas = {
  store: TileStore;
  texture: WebGLTexture;
  /** One per layer. */
  framebuffers: WebGLFramebuffer[];
  /** The capacity asked for (the store may have less, if memory ran out). */
  requested: number;
};

/** A tile to draw, and the part of its slot that is needed. */
type WorkItem = {
  atlas: Atlas;
  grid: Grid;
  tx: number;
  ty: number;
  need: Rect;
};

/** Running totals of tiles and texels drawn (for tests). */
export type TileStats = {
  exactTiles: number;
  previewTiles: number;
  exactPixels: number;
  previewPixels: number;
};

/** The picture style of some params (see tile-cache.ts). */
function styleOf(p: RenderParams): Style {
  return {
    kind: p.kind,
    c: p.c,
    bailout: p.bailout,
    palette: p.palette,
    density: p.density,
    offset: p.offset,
    smooth: p.smooth,
    interior: p.interior,
  };
}

/** a − b as float-with-exponent with a shared exponent (as the shader takes it). */
function feOffset(a: BigComplex, b: BigComplex) {
  const re = a.re.sub(b.re).toFloatExp();
  const im = a.im.sub(b.im).toFloatExp();
  const exp = Math.max(
    re.mant ? re.exp : -Infinity,
    im.mant ? im.exp : -Infinity,
  );
  return Number.isFinite(exp)
    ? {
        mant: [
          re.mant * 2 ** (re.exp - exp),
          im.mant * 2 ** (im.exp - exp),
        ] as [number, number],
        exp,
      }
    : { mant: [0, 0] as [number, number], exp: -100000 };
}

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
      REFRESH_REF_OFFSET_PX + TILE_OVERHANG_PX,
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
 * or zoomed out since the table was built), including pixels up to marginPx
 * beyond the canvas.
 */
export function usableBla(
  orbit: ReferenceOrbit,
  params: RenderParams,
  size: Size,
  marginPx = 0,
): BlaTable | null {
  const table = orbit.bla;
  if (!table) return null;
  if (params.bailout < table.bailout) return null;
  return blaCovers(orbit, table.log2DcMax, params, size, marginPx)
    ? table
    : null;
}

/**
 * Whether a table built for |δc| up to 2^log2DcMax around `target`'s
 * reference serves every pixel of the view, and pixels up to marginPx
 * beyond it (Julia tables don't depend on δc).
 */
export function blaCovers(
  target: OrbitTarget,
  log2DcMax: number,
  params: RenderParams,
  size: Size,
  marginPx = 0,
): boolean {
  if (target.kind === 'julia') return true;
  const ps = pixelSize(params.view, size);
  const farthestPx =
    Math.hypot(
      ratio(params.view.re.sub(target.ref.re), ps),
      ratio(params.view.im.sub(target.ref.im), ps),
    ) +
    Math.hypot(size.width, size.height) / 2 +
    marginPx;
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
  private tiles!: Program;
  private vao!: WebGLVertexArrayObject;
  /** Per-tile instance attributes for presenting (see shaders/tiles.vert). */
  private tilesVao!: WebGLVertexArrayObject;
  private instanceBuffer!: WebGLBuffer;
  private instanceData = new Float32Array(0);
  /** Atlas layers allowed (MAX_ARRAY_TEXTURE_LAYERS is at least 256). */
  private maxLayers = 256;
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
  /** Exact tiles (TILE texels, one per pixel) and preview tiles. */
  private exactAtlas: Atlas | null = null;
  private previewAtlas: Atlas | null = null;
  /**
   * The grid at the view's pixel size, which tiles are drawn on (null while
   * the view is zooming: the cached tiles are shown scaled meanwhile).
   */
  private exactGrid: Grid | null = null;
  /** World pixel at the canvas's top-left corner on exactGrid. */
  private exactOrigin = { x: 0, y: 0 };
  /** The last exact grid: preview grids share its anchor. */
  private baseGrid: Grid | null = null;
  /** The preview grid being drawn on, if any. */
  private previewGrid: Grid | null = null;
  /** The view's radius at the last view change, to tell zooms from pans. */
  private lastZoomRadius: BigFloat | null = null;
  /** A zoom is in progress: check again next frame whether it has paused. */
  private zooming = false;
  /** What the current params draw, and the tiles to draw for it. */
  private current: { plan: Plan; style: Style } | null = null;
  private queue: WorkItem[] = [];
  /** Items of `queue` before this one are drawn. */
  private queued = 0;
  /** Keys (grid id, tile) of the tiles in `queue`. */
  private readonly queuedKeys = new Set<string>();
  /** The view and canvas size last presented. */
  private shownView: View | null = null;
  private shownSize = '';
  private stats: TileStats = {
    exactTiles: 0,
    previewTiles: 0,
    exactPixels: 0,
    previewPixels: 0,
  };
  private loadedPalette: PaletteId | null = null;
  private params: RenderParams | null = null;
  private orbit: ReferenceOrbit | null = null;
  private readonly references: ReferenceComputer;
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
    this.tiles = new Program(gl, tilesVertexSource, tilesSource);
    this.maxLayers = Math.min(
      256,
      gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number,
    );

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

    this.tilesVao = gl.createVertexArray();
    gl.bindVertexArray(this.tilesVao);
    this.instanceBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    // Per instance: canvas position (2 floats), slot texel and layer (3).
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 20, 8);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);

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

    this.resetCache();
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
    this.resetCache();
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
   * to it for its remaining tiles, rather than starting again (the table
   * is not part of a tile's picture: see tile-cache.ts).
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
    this.exactAtlas?.store.invalidate();
    this.previewAtlas?.store.invalidate();
    this.invalidate();
  }

  /**
   * Whether the picture on screen is finished and drawn entirely with BLA.
   * A table that arrives after some tiles were drawn speeds up the rest but
   * doesn't count; setBlaEnabled(true) draws the picture again. For tests.
   */
  get blaInUse(): boolean {
    const grid = this.exactGrid;
    const atlas = this.exactAtlas;
    if (!grid || !atlas || !this.current) return false;
    const size = this.drawingSize();
    const canvas = { x: 0, y: 0, ...size };
    const p = this.placementOf(grid, this.params!.view, size);
    return visibleTiles(this.exactOrigin, size, TILE).every(({ tx, ty }) => {
      const e = atlas.store.get(grid, tx, ty);
      const need = neededRect(p, TILE, tx, ty, canvas);
      return (
        !need ||
        (e !== undefined &&
          entryDone(e, this.current!.plan.maxIter, need) &&
          e.allBla)
      );
    });
  }

  /** Running totals of tiles and texels drawn. For tests. */
  get tileStats(): TileStats {
    return { ...this.stats };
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

  /** The view currently on screen (possibly still being drawn). For tests. */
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

    const size = this.drawingSize();
    const pending = this.references.pending;
    // A request in progress is left to finish if it will be able to draw
    // this view, with BLA: restarting it on every move could mean it never
    // finishes, but one whose table won't cover the view (zooming out)
    // would arrive only to be replaced.
    const pendingOk =
      pending !== null &&
      referenceUsable(pending, params, size) &&
      (pending.blaLog2DcMax === undefined ||
        blaCovers(
          pending,
          pending.blaLog2DcMax,
          params,
          size,
          TILE_OVERHANG_PX,
        ));
    const orbit = this.orbit;
    const usable = orbit !== null && referenceUsable(orbit, params, size);
    const bla = usable
      ? usableBla(orbit, params, size, TILE_OVERHANG_PX)
      : null;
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
      bla: this.blaEnabled ? bla : null,
    };
  }

  /** The drawing buffer's size in device pixels. */
  private drawingSize(): Size {
    return {
      width: this.gl.drawingBufferWidth,
      height: this.gl.drawingBufferHeight,
    };
  }

  /** Forget every cached tile (callers free or have lost the GL objects). */
  private resetCache() {
    this.exactAtlas = null;
    this.previewAtlas = null;
    this.exactGrid = null;
    this.baseGrid = null;
    this.previewGrid = null;
    this.lastZoomRadius = null;
    this.zooming = false;
    this.current = null;
    this.queue = [];
    this.queued = 0;
    this.queuedKeys.clear();
    this.shownView = null;
  }

  /** Make sure both atlases exist and have room enough for the canvas. */
  private ensureAtlases(size: Size) {
    const maxLayers = this.maxLayers;
    const across = (n: number) =>
      (Math.ceil(size.width / n) + 1) * (Math.ceil(size.height / n) + 1);
    const slotBytes = (TILE + 2 * APRON) ** 2 * 4;
    const exact = Math.min(
      CACHE_SCREENS * across(TILE),
      Math.floor(MAX_CACHE_BYTES / slotBytes),
    );
    // Room for a canvas's worth of the finest preview: the most one queue
    // can ask for (tiles waiting to be drawn are never evicted). Older
    // previews give way, least recently shown first.
    const preview = across(PREVIEW_TILE * PREVIEW_SCALES[0]);
    let changed = false;
    if (!this.exactAtlas || this.exactAtlas.requested < exact) {
      this.deleteAtlas(this.exactAtlas);
      this.exactAtlas = this.makeAtlas(TILE, exact, across(TILE), maxLayers);
      this.exactGrid = null;
      this.baseGrid = null;
      changed = true;
    }
    if (!this.previewAtlas || this.previewAtlas.requested < preview) {
      this.deleteAtlas(this.previewAtlas);
      this.previewAtlas = this.makeAtlas(
        PREVIEW_TILE,
        preview,
        across(PREVIEW_TILE * PREVIEW_SCALES[0]),
        maxLayers,
      );
      this.previewGrid = null;
      changed = true;
    }
    if (changed) {
      this.queue = [];
      this.queued = 0;
      this.queuedKeys.clear();
      this.dirty = true;
    }
  }

  /**
   * A texture array with room for `capacity` tiles, or fewer (down to
   * `minimum`) if the GPU is out of memory.
   */
  private makeAtlas(
    tile: number,
    capacity: number,
    minimum: number,
    maxLayers: number,
  ): Atlas {
    const gl = this.gl;
    for (
      let want = capacity;
      ;
      want = Math.max(minimum, Math.floor(want / 2))
    ) {
      const store = new TileStore(tile, want, MAX_LAYER_SIDE, maxLayers);
      const texture = gl.createTexture();
      if (!texture) throw new ContextLostError();
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
      // Clear old errors so that only this allocation's is seen.
      for (let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i++);
      gl.texStorage3D(
        gl.TEXTURE_2D_ARRAY,
        1,
        gl.RGBA8,
        store.layerSide,
        store.layerSide,
        store.layers,
      );
      if (gl.getError() === gl.OUT_OF_MEMORY && want > minimum) {
        gl.deleteTexture(texture);
        continue;
      }
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(
        gl.TEXTURE_2D_ARRAY,
        gl.TEXTURE_WRAP_S,
        gl.CLAMP_TO_EDGE,
      );
      gl.texParameteri(
        gl.TEXTURE_2D_ARRAY,
        gl.TEXTURE_WRAP_T,
        gl.CLAMP_TO_EDGE,
      );
      const framebuffers: WebGLFramebuffer[] = [];
      for (let layer = 0; layer < store.layers; layer++) {
        const fb = gl.createFramebuffer();
        if (!fb) throw new ContextLostError();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.framebufferTextureLayer(
          gl.FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          texture,
          0,
          layer,
        );
        framebuffers.push(fb);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { store, texture, framebuffers, requested: capacity };
    }
  }

  private deleteAtlas(atlas: Atlas | null) {
    if (!atlas) return;
    for (const fb of atlas.framebuffers) this.gl.deleteFramebuffer(fb);
    this.gl.deleteTexture(atlas.texture);
  }

  /**
   * The grid to draw the view on at its own pixel size: the latest one made
   * for this style and pixel size that is near enough, or a new one.
   */
  private exactGridFor(
    view: View,
    size: Size,
    ps: BigFloat,
    style: Style,
  ): Grid {
    const store = this.exactAtlas!.store;
    const grids = store.grids();
    for (let i = grids.length - 1; i >= 0; i--) {
      const g = grids[i];
      if (!sameStyle(g.style, style)) continue;
      if (Math.abs(ratio(ps, g.ps) - 1) > SAME_PIXEL_SIZE) continue;
      const o = latticeOrigin(g, view, size);
      if (Math.max(Math.abs(o.x), Math.abs(o.y)) > MAX_GRID_OFFSET) continue;
      return g;
    }
    return store.addGrid(latticeFor(view, size), style);
  }

  /**
   * A grid with `scale` to 2·scale canvas pixels per texel: one already made
   * if there is one (the latest), or a new one. New ones share the last
   * exact grid's anchor and have a power of two times its pixel size.
   */
  private previewGridFor(
    view: View,
    size: Size,
    ps: BigFloat,
    style: Style,
    scale: number,
  ): Grid {
    const store = this.previewAtlas!.store;
    const grids = store.grids();
    for (let i = grids.length - 1; i >= 0; i--) {
      const g = grids[i];
      if (!sameStyle(g.style, style)) continue;
      const p = latticePlacement(g, view, size);
      if (p.scale < scale || p.scale >= 2 * scale) continue;
      if (Math.max(Math.abs(p.x), Math.abs(p.y)) / p.scale > MAX_GRID_OFFSET) {
        continue;
      }
      return g;
    }
    const base: Lattice =
      this.baseGrid && sameStyle(this.baseGrid.style, style)
        ? this.baseGrid
        : latticeFor(view, size);
    const k = Math.ceil(Math.log2(scale * ratio(ps, base.ps)) - 1e-9);
    const gps = base.ps.mulPow2(k);
    let anchor = base.anchor;
    const p = latticePlacement({ anchor, ps: gps }, view, size);
    if (Math.max(Math.abs(p.x), Math.abs(p.y)) / p.scale > MAX_GRID_OFFSET) {
      anchor = latticeFor(view, size).anchor;
    }
    return store.addGrid({ anchor, ps: gps }, style);
  }

  /** Where a grid's world pixels lie on the canvas showing `view`. */
  private placementOf(grid: Grid, view: View, size: Size) {
    if (grid === this.exactGrid) {
      return { scale: 1, x: -this.exactOrigin.x, y: -this.exactOrigin.y };
    }
    return latticePlacement(grid, view, size);
  }

  /** The exact grid's tiles that meet the canvas. */
  private exactRange(size: Size) {
    const o = this.exactOrigin;
    return {
      tx0: Math.floor(o.x / TILE),
      tx1: Math.floor((o.x + size.width - 1) / TILE),
      ty0: Math.floor(o.y / TILE),
      ty1: Math.floor((o.y + size.height - 1) / TILE),
    };
  }

  /**
   * Which tiles to draw for the current params: previews where nothing of
   * this style can be shown (if drawing it in full would take more than a
   * frame of the schedule, or no exact grid is being drawn), then the exact
   * grid's tiles on the canvas.
   */
  private buildQueue(view: View, size: Size, ps: BigFloat, schedule: Schedule) {
    this.queue = [];
    this.queued = 0;
    this.queuedKeys.clear();
    this.previewGrid = null;
    const exactAtlas = this.exactAtlas!;
    const previewAtlas = this.previewAtlas!;
    const current = this.current;
    if (current) {
      const { plan, style } = current;
      const exact = this.exactGrid;
      const coverage = new Coverage(size, COVERAGE_CELL);
      for (const atlas of [exactAtlas, previewAtlas]) {
        for (const grid of atlas.store.grids()) {
          if (!sameStyle(grid.style, style)) continue;
          const p = this.placementOf(grid, view, size);
          if (
            grid !== exact &&
            (p.scale < MIN_SHOWN_SCALE || p.scale > MAX_SHOWN_SCALE)
          ) {
            continue;
          }
          const t = grid.tile;
          // Sharp tiles drawn at another iteration limit still count (they
          // are redrawn in place, never under a preview). Preview tiles count
          // only at this limit: a coarse picture at a much lower limit, with
          // escaping points shown as inside, is no better than a new one.
          const anyLimit = atlas === exactAtlas;
          for (const e of atlas.store.entries(grid)) {
            if (!e.complete) continue;
            if (!anyLimit && e.maxIter !== plan.maxIter) continue;
            const r = localRange(e.complete, t);
            coverage.add(
              p.x + (e.tx * t + r.x0) * p.scale,
              p.y + (e.ty * t + r.y0) * p.scale,
              p.x + (e.tx * t + r.x1) * p.scale,
              p.y + (e.ty * t + r.y1) * p.scale,
            );
          }
          coverage.endGrid();
        }
      }
      const uncovered = coverage.uncovered();
      if (uncovered.length > 0) {
        const area = uncovered.reduce((sum, r) => sum + r.width * r.height, 0);
        const fullMs = area * this.costPerPixel(plan);
        const budget = schedule.budgetMs;
        if (!exact || fullMs > budget) {
          // Coarse enough to take no more than a couple of frames.
          const scale =
            PREVIEW_SCALES.find((s) => fullMs / (s * s) <= 2 * budget) ??
            PREVIEW_SCALES[PREVIEW_SCALES.length - 1];
          const grid = this.previewGridFor(view, size, ps, style, scale);
          this.previewGrid = grid;
          const p = latticePlacement(grid, view, size);
          for (const t of tilesMeeting(p, grid.tile, uncovered, size)) {
            const need = neededRect(p, grid.tile, t.tx, t.ty, t.area);
            if (!need) continue;
            const e = previewAtlas.store.get(grid, t.tx, t.ty);
            if (e && entryDone(e, plan.maxIter, need)) continue;
            this.enqueue(previewAtlas, grid, t.tx, t.ty, need);
          }
        }
      }
      if (exact) {
        const p = this.placementOf(exact, view, size);
        const canvas = { x: 0, y: 0, ...size };
        for (const { tx, ty } of visibleTiles(this.exactOrigin, size, TILE)) {
          const need = neededRect(p, TILE, tx, ty, canvas);
          if (!need) continue;
          const e = exactAtlas.store.get(exact, tx, ty);
          if (e && entryDone(e, plan.maxIter, need)) continue;
          this.enqueue(exactAtlas, exact, tx, ty, need);
        }
      }
    }
    exactAtlas.store.prune([this.exactGrid, this.baseGrid]);
    previewAtlas.store.prune([this.previewGrid]);
  }

  private enqueue(
    atlas: Atlas,
    grid: Grid,
    tx: number,
    ty: number,
    need: Rect,
  ) {
    this.queue.push({ atlas, grid, tx, ty, need });
    this.queuedKeys.add(`${grid.id}:${tx},${ty}`);
  }

  /**
   * Which tiles of a store to give up first for a new one: tiles of another
   * style and previews at another iteration limit, then tiles not shown last
   * frame, least recently shown first.
   * Tiles waiting to be drawn and the exact grid's tiles on the canvas are
   * kept.
   */
  private evictionRank(store: TileStore, size: Size): EvictionRank {
    const style = this.current?.style;
    const exact = this.exactGrid;
    const r = this.exactRange(size);
    return (e) => {
      if (this.queuedKeys.has(`${e.grid.id}:${e.tx},${e.ty}`)) return null;
      if (
        e.grid === exact &&
        e.tx >= r.tx0 &&
        e.tx <= r.tx1 &&
        e.ty >= r.ty0 &&
        e.ty <= r.ty1
      ) {
        return null;
      }
      if (!style || !sameStyle(e.grid.style, style)) return 0;
      // A preview at another iteration limit no longer counts as cover.
      if (
        store === this.previewAtlas?.store &&
        e.maxIter !== this.current?.plan.maxIter
      ) {
        return 0;
      }
      return e.lastUsed < store.now ? 1 : 2;
    };
  }

  /**
   * The BLA table for drawing on a grid, if it serves every pixel of its
   * tiles. Preview tiles reach further beyond the canvas than exact ones.
   */
  private blaFor(
    plan: Plan,
    grid: Grid,
    preview: boolean,
    view: View,
    size: Size,
  ): BlaTable | null {
    if (plan.mode !== 'perturb' || !plan.bla) return null;
    if (!preview) return plan.bla;
    // Preview texels meeting the canvas, and their aprons, reach up to two
    // texels beyond it.
    const scale = ratio(grid.ps, pixelSize(view, size));
    const margin = (APRON + 1) * scale * Math.SQRT2;
    return blaCovers(plan.orbit, plan.bla.log2DcMax, plan.params, size, margin)
      ? plan.bla
      : null;
  }

  /**
   * Bind the program for a plan and set every uniform but uOrigin, for
   * drawing on `lattice` with the given BLA table (perturbation only).
   */
  private applyPlan(
    plan: Plan,
    lattice: Lattice,
    bla: BlaTable | null,
  ): Program {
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
    gl.uniform1i(prog.loc('uKind'), p.kind === 'mandelbrot' ? 0 : 1);
    gl.uniform1i(prog.loc('uMaxIter'), plan.maxIter);

    if (plan.mode === 'direct') {
      gl.uniform2f(
        prog.loc('uCenter'),
        lattice.anchor.re.toNumber(),
        lattice.anchor.im.toNumber(),
      );
      gl.uniform1f(prog.loc('uPixelSize'), lattice.ps.toNumber());
      gl.uniform2f(prog.loc('uC'), p.c.re.toNumber(), p.c.im.toNumber());
    } else {
      const fe = lattice.ps.toFloatExp();
      gl.uniform1f(prog.loc('uPixelMant'), fe.mant);
      gl.uniform1i(prog.loc('uPixelExp'), fe.exp);
      const offset = feOffset(lattice.anchor, plan.orbit.ref);
      gl.uniform2f(prog.loc('uRefOffsetMant'), ...offset.mant);
      gl.uniform1i(prog.loc('uRefOffsetExp'), offset.exp);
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
    return prog;
  }

  /**
   * Estimated GPU milliseconds per pixel for a plan, typical or at worst,
   * drawn as `key` says (by default with the plan's BLA table, if any).
   */
  private costPerPixel(
    plan: Plan,
    worst = false,
    key: CostKey = costKey(plan),
  ): number {
    const iterations = worst ? plan.maxIter : plan.costIter;
    return iterations / this.throughput.get(key);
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
    if (
      this.batches.length === 0 &&
      this.queued >= this.queue.length &&
      !this.dirty
    ) {
      // The GPU has finished everything issued, so the finished picture is
      // on screen.
      this.canvas.dataset.renderState = 'done';
    }
    const schedule: Schedule =
      now - this.viewChangedAt < INTERACTION_MS
        ? SCHEDULES.interactive
        : SCHEDULES.settled;
    this.throughput.frame(now, oldest, schedule.adapt);
    const params = this.params;
    if (!params) return;
    const size = this.drawingSize();
    this.ensureAtlases(size);
    const view = params.view;
    let moved = false;
    if (this.dirty) {
      const shownSize = `${size.width}×${size.height}`;
      moved = this.shownView !== view || this.shownSize !== shownSize;
      const ps = pixelSize(view, size);
      // While the view's scale changes from frame to frame, the cached tiles
      // are shown scaled and nothing is drawn at full resolution (it would
      // be out of date by the next frame). Previews still fill what nothing
      // covers. A resize also changes the pixel size, but it is not a zoom:
      // the canvas's first measurement, for one, must not hold back the
      // first sharp tiles.
      this.zooming =
        this.lastZoomRadius !== null && !view.r.equals(this.lastZoomRadius);
      this.lastZoomRadius = view.r;
      const plan = this.plan();
      if (plan && plan.maxIter !== this.reportedIterations) {
        this.reportedIterations = plan.maxIter;
        this.onIterations(plan.maxIter);
      }
      const style = styleOf(params);
      this.exactGrid = this.zooming
        ? null
        : this.exactGridFor(view, size, ps, style);
      if (this.exactGrid) {
        this.baseGrid = this.exactGrid;
        this.exactOrigin = latticeOrigin(this.exactGrid, view, size);
      }
      this.current = plan ? { plan, style } : null;
      this.buildQueue(view, size, ps, schedule);
      // Without a plan, setReference draws again once the orbit is ready.
      // While zooming, the next frame tells whether the zoom has paused.
      this.dirty = this.zooming || !plan;
    }
    const current = this.current;
    const work = current !== null && this.queued < this.queue.length;
    if (!work || this.batches.length >= schedule.maxInFlight) {
      if (moved) this.present();
      // Keep checking until the last fences signal and the frame is done.
      if (this.batches.length > 0 || work || this.zooming) this.schedule();
      // Nothing was left to draw (the cache had it all).
      else if (!this.dirty) this.canvas.dataset.renderState = 'done';
      return;
    }

    const { estimateMs, mode, previewDone } = this.drawQueue(
      current.plan,
      schedule,
      view,
      size,
    );
    const finished = this.queued >= this.queue.length;
    if (
      moved ||
      finished ||
      previewDone ||
      now - this.presentedAt >= schedule.presentEveryMs
    ) {
      this.present();
    }

    const issued: Batch = {
      fence: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!,
      mode,
      work: estimateMs * this.throughput.get(mode),
      estimateMs,
      budgetMs: schedule.budgetMs,
      issuedAt: performance.now(),
    };
    this.batches.push(issued);
    this.throughput.issued(issued);
    gl.flush();
    this.schedule();
  }

  /**
   * Draw queued tiles for up to a frame's budget. Returns the estimated
   * cost, the shader path most of it went to, and whether a preview tile
   * was finished.
   */
  private drawQueue(plan: Plan, schedule: Schedule, view: View, size: Size) {
    const gl = this.gl;
    // While the view moves, every frame must be on time, so allow for tiles
    // where all pixels run to the limit: the centre, drawn first, is often
    // the inside of the mini-brot being zoomed in on.
    const worst = schedule === SCHEDULES.interactive;
    // No draw may exceed the frame's budget: one 4 ms draw per presented
    // frame already halves the frame rate.
    const drawBudget = Math.min(DRAW_BUDGET_MS, schedule.budgetMs);
    const msBy = new Map<CostKey, number>();
    const blaBy = new Map<Grid, BlaTable | null>();
    const ranks = new Map<TileStore, EvictionRank>();
    let estimateMs = 0;
    let previewDone = false;
    let applied: { grid: Grid; bla: BlaTable | null; prog: Program } | null =
      null;
    gl.enable(gl.SCISSOR_TEST);
    while (this.queued < this.queue.length) {
      const item = this.queue[this.queued];
      const { store } = item.atlas;
      const preview = item.atlas === this.previewAtlas;
      let rank = ranks.get(store);
      if (!rank) {
        rank = this.evictionRank(store, size);
        ranks.set(store, rank);
      }
      const got = store.obtain(item.grid, item.tx, item.ty, rank);
      if (!got) {
        // Every slot holds a tile still needed: skip this one.
        this.queued++;
        continue;
      }
      const { entry, fresh } = got;
      const slot = store.slotOrigin(entry.slot);
      gl.bindFramebuffer(gl.FRAMEBUFFER, item.atlas.framebuffers[slot.layer]);
      gl.viewport(0, 0, store.layerSide, store.layerSide);
      if (fresh) {
        // Parts not drawn yet show whatever lies beneath.
        const side = store.tile + 2 * APRON;
        gl.scissor(slot.x, slot.y, side, side);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      requireRect(entry, item.need, plan.maxIter);
      if (entry.remaining.length === 0) {
        this.queued++;
        continue;
      }
      let bla = blaBy.get(item.grid);
      if (bla === undefined) {
        bla = this.blaFor(plan, item.grid, preview, view, size);
        blaBy.set(item.grid, bla);
      }
      const key: CostKey = bla ? 'bla' : plan.mode;
      const perPixel = this.costPerPixel(plan, worst, key);
      const rect = entry.remaining[0];
      // Tiles are split as the throughput estimate requires.
      const parts = splitRect(rect, tileSide(perPixel, drawBudget));
      if (parts.length > 1) {
        entry.remaining.splice(0, 1, ...parts);
        continue;
      }
      const ms = rect.width * rect.height * perPixel;
      // Always draw at least one part per frame.
      if (estimateMs > 0 && estimateMs + ms > schedule.budgetMs) break;
      if (!applied || applied.grid !== item.grid || applied.bla !== bla) {
        const prog = this.applyPlan(plan, item.grid, bla);
        applied = { grid: item.grid, bla, prog };
      }
      // The anchor's position in this layer's pixels (see the slot layout
      // in tile-cache.ts: the tile is stored upright, top row highest).
      const t = store.tile;
      gl.uniform2f(
        applied.prog.loc('uOrigin'),
        slot.x + APRON - item.tx * t,
        slot.y + APRON + t + item.ty * t,
      );
      gl.scissor(slot.x + rect.x, slot.y + rect.y, rect.width, rect.height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      finishPart(entry);
      if (!bla) entry.allBla = false;
      estimateMs += ms;
      msBy.set(key, (msBy.get(key) ?? 0) + ms);
      const pixels = rect.width * rect.height;
      if (preview) this.stats.previewPixels += pixels;
      else this.stats.exactPixels += pixels;
      if (entry.remaining.length === 0) {
        this.queued++;
        if (preview) {
          this.stats.previewTiles++;
          previewDone = true;
        } else {
          this.stats.exactTiles++;
        }
      }
    }
    gl.disable(gl.SCISSOR_TEST);
    let mode = costKey(plan);
    let most = -1;
    for (const [k, ms] of msBy) {
      if (ms > most) {
        most = ms;
        mode = k;
      }
    }
    return { estimateMs, mode, previewDone };
  }

  /**
   * Is a canvas rect (clipped to the canvas) covered by finished parts of
   * the exact grid's tiles? Tiles of other grids there are hidden anyway.
   */
  private coveredByExact(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    size: Size,
  ): boolean {
    const grid = this.exactGrid;
    const atlas = this.exactAtlas;
    if (!grid || !atlas) return false;
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    x1 = Math.min(size.width, x1);
    y1 = Math.min(size.height, y1);
    if (x1 <= x0 || y1 <= y0) return true;
    const o = this.exactOrigin;
    const p = { scale: 1, x: -o.x, y: -o.y };
    const area = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const tx1 = Math.floor((x1 + o.x - 1e-6) / TILE);
    const ty1 = Math.floor((y1 + o.y - 1e-6) / TILE);
    for (let ty = Math.floor((y0 + o.y) / TILE); ty <= ty1; ty++) {
      for (let tx = Math.floor((x0 + o.x) / TILE); tx <= tx1; tx++) {
        const need = neededRect(p, TILE, tx, ty, area);
        if (!need) continue;
        const e = atlas.store.get(grid, tx, ty);
        if (!e || !containsRect(e.complete, need)) return false;
      }
    }
    return true;
  }

  /**
   * Show the cached tiles at the current view: tiles of other styles first,
   * then other grids coarsest first, then the exact grid on top.
   */
  private present() {
    const gl = this.gl;
    const params = this.params!;
    const view = params.view;
    const size = this.drawingSize();
    this.presentedAt = performance.now();
    this.shownView = view;
    this.shownSize = `${size.width}×${size.height}`;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, size.width, size.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const style = styleOf(params);
    const exact = this.exactGrid;
    const maxIter = this.current?.plan.maxIter;
    // Bottom to top: tiles of another picture; preview tiles drawn at
    // another iteration limit (at a low one, much of the view shows as
    // inside, so they are only a stopgap where nothing else is cached); the
    // rest of this picture, coarse first; the exact grid.
    const layers: {
      atlas: Atlas;
      grid: Grid;
      p: { scale: number; x: number; y: number };
      rank: number;
      /** Preview tiles only: draw those at another limit (true) or this one. */
      stale?: boolean;
    }[] = [];
    for (const atlas of [this.exactAtlas, this.previewAtlas]) {
      if (!atlas) continue;
      atlas.store.now++;
      for (const grid of atlas.store.grids()) {
        const p = this.placementOf(grid, view, size);
        if (
          grid !== exact &&
          (p.scale < MIN_SHOWN_SCALE || p.scale > MAX_SHOWN_SCALE)
        ) {
          continue;
        }
        if (!sameStyle(grid.style, style)) {
          layers.push({ atlas, grid, p, rank: 0 });
        } else if (atlas === this.previewAtlas) {
          layers.push({ atlas, grid, p, rank: 1, stale: true });
          layers.push({ atlas, grid, p, rank: 2, stale: false });
        } else {
          layers.push({ atlas, grid, p, rank: grid === exact ? 3 : 2 });
        }
      }
    }
    layers.sort((a, b) => a.rank - b.rank || b.p.scale - a.p.scale);
    const prog = this.tiles;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(prog.program);
    gl.bindVertexArray(this.tilesVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(prog.loc('uAtlas'), 0);
    gl.uniform2f(prog.loc('uCanvas'), size.width, size.height);
    for (const { atlas, grid, p, stale } of layers) {
      const { store } = atlas;
      const span = grid.tile * p.scale;
      let n = 0;
      for (const e of store.entries(grid)) {
        if (stale !== undefined && stale === (e.maxIter === maxIter)) continue;
        const x = p.x + e.tx * span;
        const y = p.y + e.ty * span;
        if (x >= size.width || y >= size.height) continue;
        if (x + span <= 0 || y + span <= 0) continue;
        if (
          grid !== exact &&
          this.coveredByExact(x, y, x + span, y + span, size)
        ) {
          continue;
        }
        e.lastUsed = store.now;
        const slot = store.slotOrigin(e.slot);
        if ((n + 1) * 5 > this.instanceData.length) {
          const grown = new Float32Array(
            Math.max(1280, this.instanceData.length * 2),
          );
          grown.set(this.instanceData);
          this.instanceData = grown;
        }
        const d = this.instanceData;
        const i = n * 5;
        d[i] = x;
        d[i + 1] = y;
        d[i + 2] = slot.x;
        d[i + 3] = slot.y;
        d[i + 4] = slot.layer;
        n++;
      }
      if (n === 0) continue;
      gl.bufferData(
        gl.ARRAY_BUFFER,
        this.instanceData.subarray(0, n * 5),
        gl.DYNAMIC_DRAW,
      );
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas.texture);
      gl.uniform1f(prog.loc('uSpan'), span);
      gl.uniform1f(prog.loc('uTile'), grid.tile);
      gl.uniform1f(prog.loc('uLayerSide'), store.layerSide);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    }
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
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
    // The view's own lattice with the anchor at the canvas centre: the same
    // arithmetic as the CPU mirror in src/math/perturbation.ts.
    const view = plan.params.view;
    const prog = this.applyPlan(
      plan,
      {
        anchor: { re: view.re, im: view.im },
        ps: pixelSize(view, { width, height }),
      },
      plan.mode === 'perturb' ? plan.bla : null,
    );
    gl.uniform2f(prog.loc('uOrigin'), width / 2, height / 2);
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
    return this.readPixels(points);
  }

  /**
   * Show the cached picture again and read back RGB at CSS-pixel positions,
   * as samplePixels does, but from what is on screen rather than from a
   * fresh render. For tests.
   */
  presentedPixels(
    points: { x: number; y: number }[],
  ): [number, number, number][] {
    if (!this.live || this.gl.isContextLost() || !this.params) {
      throw new Error('Nothing to show');
    }
    this.present();
    return this.readPixels(points);
  }

  /** Read RGB from the canvas at CSS-pixel positions (top-left origin). */
  private readPixels(
    points: { x: number; y: number }[],
  ): [number, number, number][] {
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
    gl.deleteProgram(this.tiles.program);
    gl.deleteBuffer(this.buffer);
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.instanceBuffer);
    gl.deleteVertexArray(this.tilesVao);
    gl.deleteTexture(this.paletteTex);
    gl.deleteTexture(this.orbitTex);
    gl.deleteTexture(this.blaTex);
    this.deleteAtlas(this.exactAtlas);
    this.deleteAtlas(this.previewAtlas);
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
