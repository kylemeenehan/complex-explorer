import { describe, expect, it } from 'vitest';
import { BigFloat, bigComplex, type BigComplex } from './bigfloat';
import { escapeTime, smoothIterations, type Complex } from './iterate';
import { buildBlaTable } from './bla';
import {
  perturbedEscape,
  suggestMaxIter,
  type PerturbOptions,
} from './perturbation';
import {
  bitsForRadius,
  computeReferenceOrbit,
  FE_ZERO_EXP,
} from './reference-orbit';

/** Ground truth: iterate in arbitrary precision. */
function bruteForce(
  z0: BigComplex,
  c: BigComplex,
  maxIter: number,
  bits: number,
  bailout = 2,
) {
  let x = z0.re;
  let y = z0.im;
  const r2 = bailout * bailout;
  for (let n = 1; n <= maxIter; n++) {
    const x2 = x.mul(x).roundAbs(bits);
    const y2 = y.mul(y).roundAbs(bits);
    const xy = x.mul(y).mulPow2(1).roundAbs(bits);
    x = x2.sub(y2).add(c.re);
    y = xy.add(c.im);
    const xf = x.toNumber();
    const yf = y.toNumber();
    if (xf * xf + yf * yf > r2) return { n, escaped: true };
  }
  return { n: maxIter, escaped: false };
}

const ZERO = bigComplex(0, 0);

describe('reference orbits', () => {
  it('stores the orbit of 0 for c = -1 (a 2-cycle 0, -1, 0, -1, …)', () => {
    const orbit = computeReferenceOrbit({
      kind: 'mandelbrot',
      ref: bigComplex(-1, 0),
      c: ZERO,
      maxIter: 5,
      bailout: 2,
      bits: 64,
    });
    expect(orbit.lenA).toBe(6);
    expect(orbit.startB).toBe(0);
    const values = Array.from({ length: 6 }, (_, i) =>
      orbit.data[i * 4 + 2] === FE_ZERO_EXP
        ? 0
        : orbit.data[i * 4] * 2 ** orbit.data[i * 4 + 2],
    );
    expect(values).toEqual([0, -1, 0, -1, 0, -1]);
  });

  it('stops after the reference escapes', () => {
    const orbit = computeReferenceOrbit({
      kind: 'mandelbrot',
      ref: bigComplex(1, 0),
      c: ZERO,
      maxIter: 100,
      bailout: 2,
      bits: 64,
    });
    // 0, 1, 2, 5, 26, 677, 458330 (> 1e4, stop)
    expect(orbit.lenA).toBe(7);
  });

  it('keeps tiny values instead of underflowing', () => {
    const tiny = BigFloat.from('1e-200');
    const orbit = computeReferenceOrbit({
      kind: 'julia',
      ref: { re: tiny, im: tiny.neg() },
      c: ZERO,
      maxIter: 1,
      bailout: 2,
      bits: 800,
    });
    const [m, , e] = orbit.data;
    expect(m * 2 ** (e + 600)).toBeCloseTo(1e-200 * 2 ** 600, 5);
    expect(orbit.startB).toBe(orbit.lenA);
  });
});

describe('perturbation matches brute-force arbitrary precision', () => {
  type Case = {
    name: string;
    kind: 'mandelbrot' | 'julia';
    centre: BigComplex;
    c: BigComplex;
    r: string;
    maxIter: number;
    expectRebases: boolean;
    /** Also check the shader's float32/FE arithmetic. */
    float32?: boolean;
    /** The float32 runs' agreement may be lower (chaotic filaments). */
    float32Agree?: number;
    /** BLA should skip iterations here (default true). */
    expectSkips?: boolean;
  };
  const cases: Case[] = [
    {
      name: 'Mandelbrot, Seahorse Valley at r = 1e-20 (beyond float64)',
      kind: 'mandelbrot',
      centre: bigComplex(
        '-0.743643887037158704752191506114774',
        '0.131825904205311970493132056385139',
      ),
      c: ZERO,
      r: '1e-20',
      maxIter: 3000,
      expectRebases: true,
      float32: true,
    },
    {
      name: 'Mandelbrot, near a mini-brot on the antenna at r = 1e-12',
      kind: 'mandelbrot',
      centre: bigComplex(
        '-1.7548776662466927600495',
        '0.0000000000000000000001',
      ),
      c: ZERO,
      r: '1e-12',
      maxIter: 3000,
      expectRebases: true,
      float32: true,
      // Z passes near 0 every 3 iterations (a period-3 mini-brot), so no
      // step of 2^BLA_MIN_LEVEL = 8 iterations is ever valid.
      expectSkips: false,
    },
    {
      name: 'Julia, rabbit at r = 1e-18',
      kind: 'julia',
      centre: bigComplex(
        '0.3966666666666666666666666',
        '0.1033333333333333333333',
      ),
      c: bigComplex('-0.12256116687665361', '0.74486176661974424'),
      r: '1e-18',
      maxIter: 2000,
      expectRebases: false,
      float32: true,
    },
    {
      // The reference (just off the dendrite) escapes before most pixels,
      // which then rebase onto orbit B and use its table.
      name: 'Julia, c = i, just off the dendrite at r = 1e-17 (rebases onto orbit B)',
      kind: 'julia',
      centre: bigComplex('0.000000000000000003', '1.000000000000000002'),
      c: bigComplex(0, 1),
      r: '1e-17',
      maxIter: 2000,
      expectRebases: true,
      float32: true,
    },
    {
      // δ starts far below 2^-60, so the float32 run uses FE deltas (and
      // FE BLA steps) before switching to float32.
      name: 'Mandelbrot, Misiurewicz point i at r = 1e-60 (FE deltas)',
      kind: 'mandelbrot',
      centre: bigComplex(0, 1),
      c: ZERO,
      r: '1e-60',
      maxIter: 3000,
      expectRebases: false,
      float32: true,
    },
    {
      name: 'Julia, c = i around z = i at r = 1e-100 (FE deltas)',
      kind: 'julia',
      centre: bigComplex(0, 1),
      c: bigComplex(0, 1),
      r: '1e-100',
      maxIter: 3000,
      expectRebases: false,
      float32: true,
    },
  ];

  for (const tc of cases) {
    it(tc.name, () => {
      const r = BigFloat.from(tc.r);
      const bits = bitsForRadius(r, 32);
      const orbit = computeReferenceOrbit({
        kind: tc.kind,
        ref: tc.centre,
        c: tc.c,
        maxIter: tc.maxIter,
        bailout: 2,
        bits,
      });
      const rr = r.toNumber();
      // Pixels up to the corners, plus the margin a renderer would allow.
      const bla = buildBlaTable(orbit, Math.log2(4 * rr));
      const deltas: Complex[] = [];
      const truths: { n: number; escaped: boolean }[] = [];
      for (let i = -3; i <= 3; i++) {
        for (let j = -3; j <= 3; j++) {
          const d = { re: (i / 3) * rr, im: (j / 3) * rr };
          deltas.push(d);
          const point = {
            re: tc.centre.re.add(BigFloat.fromNumber(d.re)),
            im: tc.centre.im.add(BigFloat.fromNumber(d.im)),
          };
          truths.push(
            tc.kind === 'mandelbrot'
              ? bruteForce(ZERO, point, tc.maxIter, bits)
              : bruteForce(point, tc.c, tc.maxIter, bits),
          );
        }
      }
      const variants: { label: string; options: PerturbOptions }[] = [
        { label: 'float64', options: {} },
        { label: 'float64 + BLA', options: { bla } },
      ];
      if (tc.float32) {
        variants.push(
          { label: 'float32', options: { arith: 'float32' } },
          { label: 'float32 + BLA', options: { arith: 'float32', bla } },
        );
      }
      for (const { label, options } of variants) {
        let agree = 0;
        let rebases = 0;
        let skipped = 0;
        deltas.forEach((d, k) => {
          const p = perturbedEscape(orbit, d, tc.maxIter, 2, options);
          rebases += p.rebases;
          skipped += p.skipped;
          const truth = truths[k];
          if (truth.escaped === p.escaped && Math.abs(truth.n - p.n) <= 1)
            agree++;
        });
        const need = label.startsWith('float32')
          ? (tc.float32Agree ?? 0.95)
          : 0.95;
        expect(agree / deltas.length, label).toBeGreaterThanOrEqual(need);
        // Where the reference escapes early, the rebasing path must be exercised.
        if (tc.expectRebases) expect(rebases, label).toBeGreaterThan(0);
        if (options.bla && tc.expectSkips !== false)
          expect(skipped, label).toBeGreaterThan(0);
      }
    });
  }

  it('agrees with plain float64 iteration at shallow zoom', () => {
    const centre = bigComplex('-0.75', '0.1');
    const orbit = computeReferenceOrbit({
      kind: 'mandelbrot',
      ref: centre,
      c: ZERO,
      maxIter: 500,
      bailout: 2,
      bits: 64,
    });
    // The reference is stored in float32, so chaotic points near the boundary
    // may differ by an iteration or two; the picture must still agree.
    let agree = 0;
    for (let i = 0; i < 200; i++) {
      const d = { re: Math.sin(i) * 0.01, im: Math.cos(i * 1.3) * 0.01 };
      const p = perturbedEscape(orbit, d, 500, 2);
      const direct = escapeTime(
        { re: 0, im: 0 },
        { re: -0.75 + d.re, im: 0.1 + d.im },
        500,
        2,
      );
      if (p.escaped === direct.escaped && Math.abs(p.n - direct.n) <= 1)
        agree++;
    }
    expect(agree / 200).toBeGreaterThan(0.95);
  });
});

describe('suggestMaxIter', () => {
  it('asks for enough iterations deep in Seahorse Valley', () => {
    const ref = bigComplex(
      '-0.743643887037158704752191506114774',
      '0.131825904205311970493132056385139',
    );
    const orbit = computeReferenceOrbit({
      kind: 'mandelbrot',
      ref,
      c: ZERO,
      maxIter: 40000,
      bailout: 2,
      bits: 200,
    });
    const { limit: n, typical } = suggestMaxIter(orbit, 1e-25)!;
    // Pixels here escape after ~16,000 iterations.
    expect(n).toBeGreaterThan(16100);
    expect(typical).toBeGreaterThan(16100);
    expect(typical).toBeLessThan(40000);
    // Every sample escapes, so a high limit costs next to nothing.
    expect(n).toBe(40000);
    // With BLA: about the same suggestion.
    const bla = buildBlaTable(orbit, Math.log2(4e-25));
    const withBla = suggestMaxIter(orbit, 1e-25, bla)!;
    expect(withBla.limit).toBe(n);
    expect(Math.abs(withBla.typical - typical) / typical).toBeLessThan(0.05);
  });

  it('skips most iterations with BLA in Seahorse Valley at 1e-25, with the same picture', () => {
    const ref = bigComplex(
      '-0.743643887037158704752191506114774',
      '0.131825904205311970493132056385139',
    );
    const orbit = computeReferenceOrbit({
      kind: 'mandelbrot',
      ref,
      c: ZERO,
      maxIter: 25000,
      bailout: 2,
      bits: 200,
    });
    const bla = buildBlaTable(orbit, Math.log2(4e-25));
    let total = 0;
    let skipped = 0;
    let close = 0;
    let count = 0;
    for (let i = 0; i < 12; i++) {
      for (let j = 0; j < 12; j++) {
        const d = {
          re: ((2 * i + 1) / 12 - 1) * 1e-25,
          im: ((2 * j + 1) / 12 - 1) * 1e-25,
        };
        const plain = perturbedEscape(orbit, d, 25000, 256);
        const fast = perturbedEscape(orbit, d, 25000, 256, { bla });
        total += fast.n;
        skipped += fast.skipped;
        count++;
        if (
          plain.escaped === fast.escaped &&
          Math.abs(smoothIterations(plain, 256) - smoothIterations(fast, 256)) <
            0.5
        )
          close++;
      }
    }
    // Measured: 93% skipped, and 134/144 the same colour. (Without BLA,
    // float32 deltas, as on the GPU, give the same colour as float64 for
    // only 125/144 here: chaotic filaments amplify any rounding.)
    expect(skipped / total).toBeGreaterThan(0.9);
    expect(close / count).toBeGreaterThan(0.9);
  });

  it('returns null when nothing escapes', () => {
    const orbit = computeReferenceOrbit({
      kind: 'mandelbrot',
      ref: bigComplex(0, 0),
      c: ZERO,
      maxIter: 2000,
      bailout: 2,
      bits: 64,
    });
    expect(suggestMaxIter(orbit, 0.1)).toBeNull();
  });

  it.each([1.2e-8, 6e-9, 3.2e-9])(
    'resolves the shape of a small mini-brot in a view of radius %s',
    (r) => {
      // Period 270, so points beside it take thousands of iterations to
      // escape. It covers 0.3–4% of these views.
      const maxIter = 20000;
      const orbit = computeReferenceOrbit({
        kind: 'mandelbrot',
        ref: bigComplex('-1.4845834148756', '-1.69386596403651e-10'),
        c: ZERO,
        maxIter,
        bailout: 256,
        bits: 160,
      });
      const bla = buildBlaTable(orbit, Math.log2(8 * r));
      const { limit, typical } = suggestMaxIter(orbit, r, bla)!;
      const inside = { all: 0, limit: 0, typical: 0 };
      const size = 4e-9;
      const grid = 48;
      for (let i = 0; i < grid; i++) {
        for (let j = 0; j < grid; j++) {
          const d = {
            re: ((2 * i + 1) / grid - 1) * size,
            im: ((2 * j + 1) / grid - 1) * size,
          };
          const res = perturbedEscape(orbit, d, maxIter, 256, { bla });
          const n = res.escaped ? res.n : Infinity;
          if (n > maxIter) inside.all++;
          if (n > limit) inside.limit++;
          if (n > typical) inside.typical++;
        }
      }
      expect(inside.all).toBeGreaterThan(50);
      expect(inside.limit).toBeLessThan(1.1 * inside.all);
      // What resolves 98% of the samples shows it too fat.
      expect(inside.typical).toBeGreaterThan(1.15 * inside.all);
    },
  );
});
