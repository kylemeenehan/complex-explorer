/**
 * CPU mirror of the perturbation shader (src/render/shaders/perturb.frag).
 * It is the executable specification the shader is ported from, and what the
 * tests compare with brute-force arbitrary precision. See reference-orbit.ts
 * for the theory and bla.ts for the bilinear approximation.
 *
 * Two arithmetics:
 * - 'float64' (default): float64 deltas. Simple and accurate to about 1e-300,
 *   used for iteration suggestions.
 * - 'float32': the shader's arithmetic, operation by operation: float32
 *   deltas while |δ| is large, float-with-exponent ("FE") below 2⁻⁶⁰, with
 *   the same switching thresholds. Tests use it to cover the FE paths.
 */
import {
  blaNode,
  findBlaLevel,
  BLA_FLOATS_PER_NODE,
  type BlaTable,
} from './bla';
import { FE_ZERO_EXP, type ReferenceOrbit } from './reference-orbit';
import type { Complex, EscapeResult } from './iterate';

export type PerturbOptions = {
  /** Skip iterations with this table (see bla.ts). */
  bla?: BlaTable | null;
  arith?: 'float64' | 'float32';
};

export type PerturbResult = EscapeResult & {
  rebases: number;
  /** BLA steps taken. */
  blaSteps: number;
  /** Iterations those steps covered (n − skipped were iterated one by one). */
  skipped: number;
};

function refAt(orbit: ReferenceOrbit, i: number): Complex {
  const d = orbit.data;
  const e = d[i * 4 + 2];
  if (e === FE_ZERO_EXP) return { re: 0, im: 0 };
  const s = 2 ** e;
  return { re: d[i * 4] * s, im: d[i * 4 + 1] * s };
}

/** x · 2^e without overflowing the intermediate scale. */
function mulPow2(x: number, e: number): number {
  const h = Math.trunc(e / 2);
  return x * 2 ** h * 2 ** (e - h);
}

/**
 * Escape time of the pixel at `delta` from the reference point (δc for the
 * Mandelbrot set, δz₀ for Julia sets).
 */
export function perturbedEscape(
  orbit: ReferenceOrbit,
  delta: Complex,
  maxIter: number,
  bailout: number,
  options: PerturbOptions = {},
): PerturbResult {
  return options.arith === 'float32'
    ? perturbedEscape32(orbit, delta, maxIter, bailout, options.bla ?? null)
    : perturbedEscape64(orbit, delta, maxIter, bailout, options.bla ?? null);
}

function perturbedEscape64(
  orbit: ReferenceOrbit,
  delta: Complex,
  maxIter: number,
  bailout: number,
  bla: BlaTable | null,
): PerturbResult {
  const julia = orbit.kind === 'julia';
  const dcx = julia ? 0 : delta.re;
  const dcy = julia ? 0 : delta.im;
  let dx = julia ? delta.re : 0;
  let dy = julia ? delta.im : 0;
  let base = 0;
  let len = orbit.lenA;
  let m = 0;
  let Z = refAt(orbit, 0);
  const r2 = bailout * bailout;
  let rebases = 0;
  let blaSteps = 0;
  let skipped = 0;
  const lowSize = bla ? 2 ** bla.minLevel : 0;
  const t = bla?.data;
  let n = 0;
  while (n < maxIter) {
    let j = -1;
    if (bla && m >= 1 && (m - 1) % lowSize === 0) {
      const orbitB = base !== 0;
      // As the shader's feLog2: 0 maps to -1e30, which no node accepts.
      const l = Math.max(Math.log2(Math.hypot(dx, dy)), -1e30);
      j = findBlaLevel(
        bla,
        orbitB,
        m,
        len,
        n,
        maxIter,
        (node) => l < t![node * BLA_FLOATS_PER_NODE + 1],
      );
      if (j >= 0) {
        // δ ← A δ + B δc
        const o = blaNode(bla, orbitB, j, m) * BLA_FLOATS_PER_NODE;
        const ae = t![o + 2];
        const be = t![o + 3];
        const ax = t![o + 4];
        const ay = t![o + 5];
        const bx = t![o + 6];
        const by = t![o + 7];
        const nx =
          mulPow2(ax * dx - ay * dy, ae) + mulPow2(bx * dcx - by * dcy, be);
        const ny =
          mulPow2(ax * dy + ay * dx, ae) + mulPow2(bx * dcy + by * dcx, be);
        dx = nx;
        dy = ny;
        const size = 2 ** j;
        n += size;
        m += size;
        blaSteps++;
        skipped += size;
      }
    }
    if (j < 0) {
      // δ ← δ (2Z + δ) + δc
      const ax = 2 * Z.re + dx;
      const ay = 2 * Z.im + dy;
      const nx = dx * ax - dy * ay + dcx;
      const ny = dx * ay + dy * ax + dcy;
      dx = nx;
      dy = ny;
      n++;
      m++;
    }
    Z = refAt(orbit, base + m);
    const zx = Z.re + dx;
    const zy = Z.im + dy;
    const mag2 = zx * zx + zy * zy;
    if (mag2 > r2)
      return { n, escaped: true, mag2, rebases, blaSteps, skipped };
    if (mag2 < dx * dx + dy * dy || m >= len - 1) {
      dx = zx;
      dy = zy;
      m = 0;
      base = orbit.startB;
      len = orbit.lenB;
      Z = refAt(orbit, base);
      rebases++;
    }
  }
  return { n: maxIter, escaped: false, mag2: 0, rebases, blaSteps, skipped };
}

// ---- float32 emulation of the shader -------------------------------------

const f = Math.fround;
const bitsF = new Float32Array(1);
const bitsI = new Int32Array(bitsF.buffer);

type FE = { x: number; y: number; e: number };
const FE0: FE = { x: 0, y: 0, e: FE_ZERO_EXP };
/** Switch to float32 once δ's exponent exceeds this, */
const FAST_ABOVE = -50;
/** and back to FE if it falls below this (as in the shader). */
const SLOW_BELOW = -60;

function exp2i(e: number): number {
  if (e < -126) return 0;
  return 2 ** Math.min(e, 127);
}

function scale2(v: number, e: number): number {
  const h = Math.trunc(e / 2);
  return f(f(v * exp2i(h)) * exp2i(e - h));
}

function feNorm(x: number, y: number, e: number): FE {
  const big = Math.max(Math.abs(x), Math.abs(y));
  if (big === 0) return FE0;
  bitsF[0] = big;
  const k = ((bitsI[0] >> 23) & 0xff) - 126;
  return { x: scale2(x, -k), y: scale2(y, -k), e: e + k };
}

function feAdd(a: FE, b: FE): FE {
  if (a.e < b.e) [a, b] = [b, a];
  const d = b.e - a.e;
  if (d < -60) return a;
  return feNorm(f(a.x + scale2(b.x, d)), f(a.y + scale2(b.y, d)), a.e);
}

function feMul(a: FE, b: FE): FE {
  return feNorm(
    f(f(a.x * b.x) - f(a.y * b.y)),
    f(f(a.x * b.y) + f(a.y * b.x)),
    a.e + b.e,
  );
}

function feLog2(a: FE): number {
  const l = f(Math.sqrt(f(f(a.x * a.x) + f(a.y * a.y))));
  return l === 0 ? -1e30 : f(f(Math.log2(l)) + a.e);
}

/** A float64 complex as FE (how the shader receives a pixel's offset). */
function toFE(re: number, im: number): FE {
  const big = Math.max(Math.abs(re), Math.abs(im));
  if (big === 0) return FE0;
  let k = Math.floor(Math.log2(big)) + 1;
  if (mulPow2(big, -k) >= 1) k++;
  if (mulPow2(big, -k) < 0.5) k--;
  return { x: f(mulPow2(re, -k)), y: f(mulPow2(im, -k)), e: k };
}

function refFE(orbit: ReferenceOrbit, i: number): FE {
  const d = orbit.data;
  return { x: d[i * 4], y: d[i * 4 + 1], e: d[i * 4 + 2] };
}

function perturbedEscape32(
  orbit: ReferenceOrbit,
  delta: Complex,
  maxIter: number,
  bailout: number,
  bla: BlaTable | null,
): PerturbResult {
  const julia = orbit.kind === 'julia';
  const pixel = toFE(delta.re, delta.im);
  const dc = julia ? FE0 : pixel;
  let dz = julia ? pixel : FE0;
  const dcfx = scale2(dc.x, dc.e);
  const dcfy = scale2(dc.y, dc.e);

  let base = 0;
  let len = orbit.lenA;
  let m = 0;
  let Z = refFE(orbit, 0);
  let fast = Math.max(dz.e, dc.e) > FAST_ABOVE;
  let dx = scale2(dz.x, dz.e);
  let dy = scale2(dz.y, dz.e);
  const r2 = f(bailout * bailout);
  const log2R = f(Math.log2(bailout));
  const slow = exp2i(SLOW_BELOW);
  const t = bla?.data;
  const lowSize = bla ? 2 ** bla.minLevel : 0;
  let rebases = 0;
  let blaSteps = 0;
  let skipped = 0;
  let n = 0;

  const done = (escaped: boolean, mag2: number): PerturbResult => ({
    n,
    escaped,
    mag2,
    rebases,
    blaSteps,
    skipped,
  });

  while (n < maxIter) {
    let o = -1;
    if (bla && m >= 1 && (m - 1) % lowSize === 0) {
      const orbitB = base !== 0;
      const dd = fast ? f(f(dx * dx) + f(dy * dy)) : 0;
      const ld = fast ? 0 : feLog2(dz);
      const j = findBlaLevel(bla, orbitB, m, len, n, maxIter, (node) => {
        const p = node * BLA_FLOATS_PER_NODE;
        return fast ? dd < f(t![p] * t![p]) : ld < t![p + 1];
      });
      if (j >= 0) {
        o = blaNode(bla, orbitB, j, m) * BLA_FLOATS_PER_NODE;
        const size = 2 ** j;
        n += size;
        m += size;
        blaSteps++;
        skipped += size;
      }
    }
    if (fast) {
      if (o >= 0) {
        const A = { x: t![o + 4], y: t![o + 5], e: t![o + 2] };
        const B = { x: t![o + 6], y: t![o + 7], e: t![o + 3] };
        const afx = scale2(A.x, A.e);
        const afy = scale2(A.y, A.e);
        const bdc = feMul(B, dc);
        const nx = f(f(f(afx * dx) - f(afy * dy)) + scale2(bdc.x, bdc.e));
        const ny = f(f(f(afx * dy) + f(afy * dx)) + scale2(bdc.y, bdc.e));
        dx = nx;
        dy = ny;
      } else {
        n++;
        const zfx = scale2(Z.x, Z.e);
        const zfy = scale2(Z.y, Z.e);
        const ax = f(f(2 * zfx) + dx);
        const ay = f(f(2 * zfy) + dy);
        const nx = f(f(f(dx * ax) - f(dy * ay)) + dcfx);
        const ny = f(f(f(dx * ay) + f(dy * ax)) + dcfy);
        dx = nx;
        dy = ny;
        m++;
      }
      Z = refFE(orbit, base + m);
      const zx = f(scale2(Z.x, Z.e) + dx);
      const zy = f(scale2(Z.y, Z.e) + dy);
      const z2 = f(f(zx * zx) + f(zy * zy));
      if (z2 > r2) return done(true, z2);
      if (z2 < f(f(dx * dx) + f(dy * dy)) || m >= len - 1) {
        dx = zx;
        dy = zy;
        base = orbit.startB;
        len = orbit.lenB;
        m = 0;
        Z = refFE(orbit, base);
        rebases++;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < slow) {
          fast = false;
          dz = feNorm(dx, dy, 0);
        }
      } else if (o >= 0 && Math.max(Math.abs(dx), Math.abs(dy)) < slow) {
        // A BLA step can shrink δ a long way (|A| < 1): keep it representable.
        fast = false;
        dz = feNorm(dx, dy, 0);
      }
    } else {
      if (o >= 0) {
        const A = { x: t![o + 4], y: t![o + 5], e: t![o + 2] };
        const B = { x: t![o + 6], y: t![o + 7], e: t![o + 3] };
        dz = feAdd(feMul(A, dz), feMul(B, dc));
      } else {
        n++;
        dz = feAdd(
          feMul(dz, feAdd({ x: 2 * Z.x, y: 2 * Z.y, e: Z.e }, dz)),
          dc,
        );
        m++;
      }
      Z = refFE(orbit, base + m);
      const z = feAdd(Z, dz);
      const lz = feLog2(z);
      if (lz > log2R) return done(true, 2 ** (2 * lz));
      if (lz < feLog2(dz) || m >= len - 1) {
        dz = z;
        base = orbit.startB;
        len = orbit.lenB;
        m = 0;
        Z = refFE(orbit, base);
        rebases++;
      }
      if (dz.e > FAST_ABOVE) {
        fast = true;
        dx = scale2(dz.x, dz.e);
        dy = scale2(dz.y, dz.e);
      }
    }
  }
  n = maxIter;
  return done(false, 0);
}

/**
 * How many iterations per pixel, averaged over the view, a suggested limit may
 * spend on pixels that never escape (see suggestMaxIter).
 */
const INSIDE_BUDGET = 2000;

export type IterationSuggestion = {
  /** The iteration limit to use. */
  limit: number;
  /**
   * A limit that resolves nearly all escaping samples. Pixels seldom run past
   * it, however high `limit` is, so it is what the cost of a render goes by.
   */
  typical: number;
};

/**
 * Suggest an iteration limit for a view by computing escape times of a grid
 * of sample pixels (float64 deltas, so only for half-widths above ~1e-300).
 * Returns null if no sample escaped, i.e. the view is (mostly) interior.
 *
 * Too low a limit shows escaping points as inside, which distorts the shape
 * of mini-brots: near one of period p, points take many times p iterations to
 * escape. A mini-brot that is easy to see can still cover too little of the
 * view for the samples to show that. But a high limit costs time only on the
 * pixels that never escape, so when those are few, the limit goes as high as
 * INSIDE_BUDGET allows, up to the end of the reference.
 */
export function suggestMaxIter(
  orbit: ReferenceOrbit,
  halfWidth: number,
  bla: BlaTable | null = null,
  grid = 12,
): IterationSuggestion | null {
  if (!(halfWidth > 1e-300)) return null;
  const limit = orbit.maxIter;
  const escapes: number[] = [];
  for (let i = 0; i < grid; i++) {
    for (let j = 0; j < grid; j++) {
      const d = {
        re: ((2 * i + 1) / grid - 1) * halfWidth,
        im: ((2 * j + 1) / grid - 1) * halfWidth,
      };
      const res = perturbedEscape(orbit, d, limit, Math.max(orbit.bailout, 2), {
        bla,
      });
      if (res.escaped) escapes.push(res.n);
    }
  }
  if (escapes.length === 0) return null;
  escapes.sort((a, b) => a - b);
  const high = escapes[Math.floor(0.98 * (escapes.length - 1))];
  const low = escapes[0];
  // Enough to resolve the slowest escaping samples, with room for the
  // structure between them.
  const typical = Math.ceil(high + Math.max(1000, 0.5 * (high - low)));
  const samples = grid * grid;
  const inside = Math.max(samples - escapes.length, 1) / samples;
  const affordable = Math.min(limit, Math.round(INSIDE_BUDGET / inside));
  return { limit: Math.max(typical, affordable), typical };
}
