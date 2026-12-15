/**
 * Bilinear approximation (BLA) for perturbation rendering: skipping runs of
 * iterations where the perturbation is close to linear.
 *
 * One perturbation step at reference index m (see reference-orbit.ts) is
 *
 *   δ ← 2 Z_m δ + δ² + δc        (δc = 0 for Julia sets).
 *
 * While |δ| is tiny next to |Z_m|, δ² is negligible and the step is affine:
 * δ ← A δ + B δc with A = 2 Z_m and B = 1 (B = 0 for Julia sets). Affine
 * maps compose (x first, then y):
 *
 *   A = A_y A_x,   B = A_y B_x + B_y,
 *
 * so one table entry ("node") can replace 2^j iterations. Each node has a
 * validity radius R: the step is accurate for |δ| < R. Following Heiland-Allen
 * (2022), for a single step and for x then y,
 *
 *   R = max(0, (ε|A| − |B| δc_max) / (|A| + 1)),
 *   R = min(R_x, max(0, (R_y − |B_x| δc_max) / |A_x|)),
 *
 * where δc_max bounds |δc| over every pixel the table serves. With ε = 2⁻²⁴
 * the error a step adds is about float32 rounding, which the GPU has anyway.
 *
 * Guarantees the renderer relies on:
 * - Every intermediate point of a step satisfies |δ_k| < R_k ≤ 2ε|Z_k|, so
 *   |z_k| > |δ_k| there: a step never jumps over a rebase.
 * - Single steps at a point with |Z_k| ≥ bailout·(1 − ESCAPE_MARGIN) get
 *   R = 0, and a merged R is 0 whenever any of its single steps' is, so a step
 *   never jumps over an escape (for pixel bailouts ≥ the table's).
 * - Nodes never land past the last point of the reference.
 * - For nodes starting at the same m, R never grows with the level
 *   (R ≤ R_x), so the longest valid step is found by climbing levels until
 *   one fails.
 *
 * Layout. Single steps start at m = 1 (Z₀ = 0 for the Mandelbrot set, so a
 * step from 0 is never valid). Level j has floor((len − 2) / 2^j) nodes, node
 * k covering iterations [1 + k·2^j, 1 + (k+1)·2^j). Only levels ≥ minLevel are
 * stored: short steps save too little to pay for their lookups. Julia sets have a
 * table for each orbit (A, from the view centre, and B, from 0); for the
 * Mandelbrot set orbit B is orbit A. Each node is 8 floats (two RGBA texels):
 *
 *   [R (float32, 0 below 2⁻⁶²), log₂R, A exponent, B exponent,
 *    A.re, A.im, B.re, B.im]  (mantissas normalised as in the orbit)
 *
 * The lookup reads only the first texel unless the step is taken.
 */
import { FE_ZERO_EXP, type ReferenceOrbit } from './reference-orbit';

/** log₂ ε, the tolerance for neglecting δ² relative to the linear terms. */
export const BLA_LOG2_EPSILON = -24;
/**
 * Lowest level stored (steps of 2^BLA_MIN_LEVEL iterations). Measured on
 * Apple silicon at Seahorse 10²⁵×, a 512² draw took 66, 56, 49, 52 and 62 ms
 * for levels 1–5 (412 ms without BLA): shorter steps cost a lookup for little
 * gain, and longer minimum steps are valid less often.
 */
export const BLA_MIN_LEVEL = 3;
/** Most levels stored per orbit (the shader's uniform arrays have this size). */
export const BLA_MAX_LEVELS = 24;
export const BLA_FLOATS_PER_NODE = 8;
/** Single steps from points this close (relatively) to the bailout are invalid. */
export const BLA_ESCAPE_MARGIN = 2 ** -16;
/** log₂R stored for R = 0 (the shader's feLog2 of 0 is -1e30 too). */
export const BLA_LOG2_ZERO = -1e30;
/** R is stored as a float32 only from here up (its square must stay normal). */
const R32_MIN_LOG2 = -62;

export type BlaTable = {
  data: Float32Array;
  minLevel: number;
  /** Node index of each stored level (minLevel, minLevel + 1, …) for orbit A. */
  startA: number[];
  /** The same for orbit B (equal to startA for the Mandelbrot set). */
  startB: number[];
  /** log₂ of the largest |δc| served (−Infinity for Julia sets). */
  log2DcMax: number;
  /** Pixel bailout the table is safe for (and any larger one). */
  bailout: number;
};

/** log₂(2^a − 2^b), −Infinity if b ≥ a. */
function log2Sub(a: number, b: number): number {
  if (b === -Infinity) return a;
  if (b >= a) return -Infinity;
  return a + Math.log1p(-(2 ** (b - a))) / Math.LN2;
}

/** log₂(2^a + 1). */
function log2OnePlus(a: number): number {
  return a > 60 ? a : Math.log2(1 + 2 ** a);
}

/** Node counts of the stored levels for an orbit of `len` points. */
export function blaLevelCounts(len: number, minLevel: number): number[] {
  const leaves = Math.max(0, len - 2);
  const counts: number[] = [];
  for (
    let j = minLevel;
    Math.floor(leaves / 2 ** j) >= 1 && counts.length < BLA_MAX_LEVELS;
    j++
  ) {
    counts.push(Math.floor(leaves / 2 ** j));
  }
  return counts;
}

/**
 * Build the BLA table for a reference orbit, serving |δc| ≤ 2^log2DcMax
 * (ignored for Julia sets) and pixel bailouts ≥ orbit.bailout.
 */
export function buildBlaTable(
  orbit: ReferenceOrbit,
  log2DcMax: number,
  minLevel = BLA_MIN_LEVEL,
): BlaTable {
  const mandelbrot = orbit.kind === 'mandelbrot';
  const dc = mandelbrot ? log2DcMax : -Infinity;
  const segments: [number, number][] = mandelbrot
    ? [[0, orbit.lenA]]
    : [
        [0, orbit.lenA],
        [orbit.startB, orbit.lenB],
      ];
  let total = 0;
  const starts = segments.map(([, len]) =>
    blaLevelCounts(len, minLevel).map((count) => {
      const start = total;
      total += count;
      return start;
    }),
  );
  const data = new Float32Array(total * BLA_FLOATS_PER_NODE);
  segments.forEach(([base, len], s) =>
    buildSegment(orbit, base, len, mandelbrot, dc, minLevel, starts[s], data),
  );
  return {
    data,
    minLevel,
    startA: starts[0],
    startB: starts[mandelbrot ? 0 : 1],
    log2DcMax: dc,
    bailout: orbit.bailout,
  };
}

function buildSegment(
  orbit: ReferenceOrbit,
  base: number,
  len: number,
  mandelbrot: boolean,
  dc: number,
  minLevel: number,
  starts: number[],
  out: Float32Array,
) {
  const leaves = Math.max(0, len - 2);
  if (starts.length === 0) return;
  // Complex values as normalised mantissa (max-abs in [0.5, 1)) × 2^exponent,
  // in float64: |A| over a long step overflows any float.
  const ax = new Float64Array(leaves);
  const ay = new Float64Array(leaves);
  const ae = new Float64Array(leaves);
  const bx = new Float64Array(leaves);
  const by = new Float64Array(leaves);
  const be = new Float64Array(leaves);
  const lr = new Float64Array(leaves);
  const escapeLog2 =
    Math.log2(orbit.bailout) + Math.log2(1 - BLA_ESCAPE_MARGIN);
  const d = orbit.data;
  for (let i = 0; i < leaves; i++) {
    const p = (base + i + 1) * 4;
    const zx = d[p];
    const zy = d[p + 1];
    const ze = d[p + 2];
    if (mandelbrot) {
      bx[i] = 0.5;
      by[i] = 0;
      be[i] = 1;
    } else {
      bx[i] = 0;
      by[i] = 0;
      be[i] = FE_ZERO_EXP;
    }
    if (ze === FE_ZERO_EXP || (zx === 0 && zy === 0)) {
      ax[i] = 0;
      ay[i] = 0;
      ae[i] = FE_ZERO_EXP;
      lr[i] = -Infinity;
      continue;
    }
    // A = 2Z: the orbit's mantissas are already normalised.
    ax[i] = zx;
    ay[i] = zy;
    ae[i] = ze + 1;
    const lz = Math.log2(Math.sqrt(zx * zx + zy * zy)) + ze;
    if (lz >= escapeLog2) {
      lr[i] = -Infinity;
      continue;
    }
    const la = lz + 1;
    lr[i] = log2Sub(BLA_LOG2_EPSILON + la, dc) - log2OnePlus(la);
  }
  if (minLevel === 0) write(0, leaves);

  for (let j = 1; Math.floor(leaves / 2 ** j) >= 1; j++) {
    const count = Math.floor(leaves / 2 ** j);
    // Merge pairs in place: node k reads 2k and 2k + 1, both ≥ k.
    for (let k = 0; k < count; k++) {
      const x = 2 * k;
      const y = x + 1;
      const xax = ax[x];
      const xay = ay[x];
      const xae = ae[x];
      const xbx = bx[x];
      const xby = by[x];
      const xbe = be[x];
      const yax = ax[y];
      const yay = ay[y];
      const yae = ae[y];
      // R first: it needs |A_x| and |B_x|.
      let r = lr[x];
      if (r !== -Infinity) {
        const ry = lr[y];
        if (ry === -Infinity) {
          r = -Infinity;
        } else {
          // lr[x] finite means every Z in x is non-zero, so A_x ≠ 0.
          const lax = Math.log2(Math.sqrt(xax * xax + xay * xay)) + xae;
          const lbx =
            xbx === 0 && xby === 0
              ? -Infinity
              : Math.log2(Math.sqrt(xbx * xbx + xby * xby)) + xbe;
          r = Math.min(r, log2Sub(ry, lbx + dc) - lax);
        }
      }
      lr[k] = r;
      // A = A_y A_x
      let px = yax * xax - yay * xay;
      let py = yax * xay + yay * xax;
      let pe = yae + xae;
      let big = Math.max(Math.abs(px), Math.abs(py));
      if (big === 0) {
        ax[k] = 0;
        ay[k] = 0;
        ae[k] = FE_ZERO_EXP;
      } else {
        const s = Math.floor(Math.log2(big)) + 1;
        ax[k] = px * 2 ** -s;
        ay[k] = py * 2 ** -s;
        ae[k] = pe + s;
      }
      // B = A_y B_x + B_y
      px = yax * xbx - yay * xby;
      py = yax * xby + yay * xbx;
      pe = yae + xbe;
      let qx = bx[y];
      let qy = by[y];
      let qe = be[y];
      if (px === 0 && py === 0) {
        // A_y B_x = 0: B = B_y.
      } else if (qx === 0 && qy === 0) {
        qx = px;
        qy = py;
        qe = pe;
      } else if (pe >= qe) {
        const f = 2 ** (qe - pe);
        qx = px + qx * f;
        qy = py + qy * f;
        qe = pe;
      } else {
        const f = 2 ** (pe - qe);
        qx = qx + px * f;
        qy = qy + py * f;
      }
      big = Math.max(Math.abs(qx), Math.abs(qy));
      if (big === 0) {
        bx[k] = 0;
        by[k] = 0;
        be[k] = FE_ZERO_EXP;
      } else {
        const s = Math.floor(Math.log2(big)) + 1;
        bx[k] = qx * 2 ** -s;
        by[k] = qy * 2 ** -s;
        be[k] = qe + s;
      }
    }
    if (j >= minLevel && j - minLevel < starts.length) write(j, count);
  }

  function write(j: number, count: number) {
    let o = starts[j - minLevel] * BLA_FLOATS_PER_NODE;
    for (let k = 0; k < count; k++, o += BLA_FLOATS_PER_NODE) {
      const r = lr[k];
      out[o] = r >= R32_MIN_LOG2 ? 2 ** r : 0;
      out[o + 1] = r === -Infinity ? BLA_LOG2_ZERO : r;
      out[o + 2] = ae[k];
      out[o + 3] = be[k];
      out[o + 4] = ax[k];
      out[o + 5] = ay[k];
      out[o + 6] = bx[k];
      out[o + 7] = by[k];
    }
  }
}

/**
 * The longest BLA step to take at reference index m of the orbit starting at
 * `base` (0 for orbit A), after n iterations: returns its level j (the step is
 * 2^j iterations) or −1 for none. `valid(node)` says whether |δ| < R for the
 * node with that index. Mirrored by the lookup in shaders/perturb.frag.
 */
export function findBlaLevel(
  table: BlaTable,
  orbitB: boolean,
  m: number,
  len: number,
  n: number,
  maxIter: number,
  valid: (node: number) => boolean,
): number {
  const starts = orbitB ? table.startB : table.startA;
  const i0 = m - 1;
  const leaves = len - 2;
  let best = -1;
  for (let i = 0; i < starts.length; i++) {
    const j = table.minLevel + i;
    const size = 2 ** j;
    if (i0 < 0 || i0 % size !== 0) break;
    const k = i0 / size;
    if (k >= Math.floor(leaves / size) || n + size > maxIter) break;
    if (!valid(starts[i] + k)) break;
    best = j;
  }
  return best;
}

/** Node index of the level-j step at reference index m (as found above). */
export function blaNode(
  table: BlaTable,
  orbitB: boolean,
  j: number,
  m: number,
): number {
  const starts = orbitB ? table.startB : table.startA;
  return starts[j - table.minLevel] + (m - 1) / 2 ** j;
}

/**
 * log₂ of the largest |δc| a Mandelbrot table must serve for a view of
 * radius 2^log2R on a canvas of `size`, if the reference may be up to
 * `marginPx` pixels from the view centre.
 */
export function blaLog2DcMax(
  log2R: number,
  size: { width: number; height: number },
  marginPx: number,
): number {
  const halfDiagonal = Math.hypot(size.width, size.height) / 2;
  return (
    log2R +
    Math.log2(
      (2 * (halfDiagonal + marginPx)) / Math.min(size.width, size.height),
    )
  );
}
