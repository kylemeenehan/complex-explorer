import { describe, expect, it } from 'vitest';
import { bigComplex } from './bigfloat';
import {
  BLA_ESCAPE_MARGIN,
  BLA_FLOATS_PER_NODE,
  BLA_LOG2_ZERO,
  blaLevelCounts,
  buildBlaTable,
  type BlaTable,
} from './bla';
import {
  computeReferenceOrbit,
  FE_ZERO_EXP,
  type ReferenceOrbit,
} from './reference-orbit';

const SEAHORSE = bigComplex(
  '-0.743643887037158704752191506114774',
  '0.131825904205311970493132056385139',
);
const ZERO = bigComplex(0, 0);

function ref(orbit: ReferenceOrbit, i: number) {
  const d = orbit.data;
  if (d[i * 4 + 2] === FE_ZERO_EXP) return { re: 0, im: 0 };
  const s = 2 ** d[i * 4 + 2];
  return { re: d[i * 4] * s, im: d[i * 4 + 1] * s };
}

type Node = {
  level: number;
  /** First reference index of the step. */
  m: number;
  log2R: number;
  A: { re: number; im: number };
  B: { re: number; im: number };
};

/** Every stored node of one orbit's table. */
function nodes(table: BlaTable, len: number, orbitB = false): Node[] {
  const starts = orbitB ? table.startB : table.startA;
  const counts = blaLevelCounts(len, table.minLevel);
  const out: Node[] = [];
  counts.forEach((count, i) => {
    const level = table.minLevel + i;
    for (let k = 0; k < count; k++) {
      const o = (starts[i] + k) * BLA_FLOATS_PER_NODE;
      const t = table.data;
      out.push({
        level,
        m: 1 + k * 2 ** level,
        log2R: t[o + 1],
        A: { re: t[o + 4] * 2 ** t[o + 2], im: t[o + 5] * 2 ** t[o + 2] },
        B: { re: t[o + 6] * 2 ** t[o + 3], im: t[o + 7] * 2 ** t[o + 3] },
      });
    }
  });
  return out;
}

/** A deterministic pseudo-random sequence in [0, 1). */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s / 2 ** 31;
  };
}

describe('BLA table', () => {
  const r = 1e-20;
  const log2DcMax = Math.log2(4 * r);
  const orbit = computeReferenceOrbit({
    kind: 'mandelbrot',
    ref: SEAHORSE,
    c: ZERO,
    maxIter: 4000,
    bailout: 2,
    bits: 160,
  });
  const table = buildBlaTable(orbit, log2DcMax);
  const all = nodes(table, orbit.lenA);

  it('has one table, shared by orbits A and B, for the Mandelbrot set', () => {
    expect(table.startB).toBe(table.startA);
    expect(table.startA.length).toBeGreaterThan(5);
    // Nodes of levels ≥ minLevel, fewer than orbit points.
    expect(table.data.length / BLA_FLOATS_PER_NODE).toBeLessThan(orbit.lenA);
  });

  it('steps match exact perturbation for |δ| < R and |δc| ≤ δc_max', () => {
    const random = rng(7);
    let checked = 0;
    let worst = 0;
    for (const node of all) {
      if (node.log2R <= BLA_LOG2_ZERO || random() > 0.2) continue;
      const R = 2 ** node.log2R;
      const a = 2 * Math.PI * random();
      const b = 2 * Math.PI * random();
      let dx = 0.999 * R * Math.cos(a);
      let dy = 0.999 * R * Math.sin(a);
      const dcx = 2 ** log2DcMax * Math.cos(b);
      const dcy = 2 ** log2DcMax * Math.sin(b);
      const lx =
        node.A.re * dx - node.A.im * dy + node.B.re * dcx - node.B.im * dcy;
      const ly =
        node.A.re * dy + node.A.im * dx + node.B.re * dcy + node.B.im * dcx;
      const scale =
        Math.hypot(node.A.re, node.A.im) * R +
        Math.hypot(node.B.re, node.B.im) * 2 ** log2DcMax;
      for (let i = 0; i < 2 ** node.level; i++) {
        const Z = ref(orbit, node.m + i);
        const ax = 2 * Z.re + dx;
        const ay = 2 * Z.im + dy;
        [dx, dy] = [dx * ax - dy * ay + dcx, dx * ay + dy * ax + dcy];
      }
      const err = Math.hypot(lx - dx, ly - dy) / scale;
      // Relative to the size of the step's terms, in units of 2^-24 per
      // iteration skipped.
      worst = Math.max(worst, err / (2 ** -24 * 2 ** node.level));
      checked++;
    }
    expect(checked).toBeGreaterThan(100);
    // Measured: about 0.5.
    expect(worst).toBeLessThan(1);
  });

  it('never lets R grow with the level for steps starting at the same point', () => {
    const byStart = new Map<string, number>();
    for (const node of all) byStart.set(`${node.level},${node.m}`, node.log2R);
    let compared = 0;
    for (const node of all) {
      const below = byStart.get(`${node.level - 1},${node.m}`);
      if (below === undefined) continue;
      expect(node.log2R).toBeLessThanOrEqual(below);
      compared++;
    }
    expect(compared).toBeGreaterThan(100);
  });

  it('serves a wider range of δc with smaller radii', () => {
    const wide = nodes(buildBlaTable(orbit, log2DcMax + 10), orbit.lenA);
    let smaller = 0;
    wide.forEach((node, i) => {
      expect(node.log2R).toBeLessThanOrEqual(all[i].log2R);
      if (node.log2R < all[i].log2R) smaller++;
    });
    expect(smaller).toBeGreaterThan(0);
  });

  it('never steps over an escape or past the end of the reference', () => {
    // The reference escapes early here, so its last points are large.
    const short = computeReferenceOrbit({
      kind: 'mandelbrot',
      ref: bigComplex('0.2501', '0'),
      c: ZERO,
      maxIter: 2000,
      bailout: 2,
      bits: 64,
    });
    expect(short.lenA).toBeLessThan(2000);
    const t = buildBlaTable(short, Math.log2(1e-10), 0);
    let valid = 0;
    for (const node of nodes(t, short.lenA)) {
      const end = node.m + 2 ** node.level;
      expect(end).toBeLessThanOrEqual(short.lenA - 1);
      if (node.log2R <= BLA_LOG2_ZERO) continue;
      valid++;
      for (let k = node.m + 1; k < end; k++) {
        const Z = ref(short, k);
        expect(Math.hypot(Z.re, Z.im)).toBeLessThan(
          2 * (1 - BLA_ESCAPE_MARGIN),
        );
      }
    }
    expect(valid).toBeGreaterThan(0);
  });

  it('has a table for each orbit of a Julia set, independent of δc', () => {
    const orbitJ = computeReferenceOrbit({
      kind: 'julia',
      ref: bigComplex(
        '0.3966666666666666666666666',
        '0.1033333333333333333333',
      ),
      c: bigComplex('-0.12256116687665361', '0.74486176661974424'),
      maxIter: 1000,
      bailout: 2,
      bits: 128,
    });
    const t = buildBlaTable(orbitJ, 0);
    expect(t.log2DcMax).toBe(-Infinity);
    expect(t.startA.length).toBeGreaterThan(0);
    expect(t.startB.length).toBeGreaterThan(0);
    expect(t.startB[0]).toBeGreaterThan(t.startA[0]);
    // B is 0: Julia sets have no δc term.
    for (const node of nodes(t, orbitJ.lenB, true)) {
      expect(node.B).toEqual({ re: 0, im: 0 });
    }
    expect(buildBlaTable(orbitJ, -1000).data).toEqual(t.data);
  });

  it('builds a table for 400,000 iterations quickly', () => {
    const n = 400_001;
    const data = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      // Points on |Z| = 0.75, stored as mantissas in [0.5, 1) × 2^0.
      data[i * 4] = 0.75 * Math.cos(i);
      data[i * 4 + 1] = 0.75 * Math.sin(i);
      data[i * 4 + 2] = 0;
    }
    const synthetic: ReferenceOrbit = {
      kind: 'mandelbrot',
      ref: ZERO,
      c: ZERO,
      maxIter: n - 1,
      bailout: 2,
      bits: 64,
      data,
      lenA: n,
      startB: 0,
      lenB: n,
    };
    const started = performance.now();
    const t = buildBlaTable(synthetic, -100);
    const ms = performance.now() - started;
    // About 90 ms on Apple silicon; the bound leaves room for slow CI.
    expect(ms).toBeLessThan(1000);
    // Levels from BLA_MIN_LEVEL = 3 up: about a quarter as many nodes as
    // points, so the table is half the size of the orbit's texture.
    expect(t.data.length / BLA_FLOATS_PER_NODE).toBeLessThan(n / 4);
  });
});
