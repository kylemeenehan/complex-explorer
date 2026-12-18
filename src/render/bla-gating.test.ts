import { describe, expect, it } from 'vitest';
import { BigFloat, bigComplex } from '../math/bigfloat';
import { blaLog2DcMax, type BlaTable } from '../math/bla';
import type { ReferenceOrbit } from '../math/reference-orbit';
import { makeView } from '../math/viewport';
import {
  referenceTargetFor,
  suggestionStale,
  TILE_OVERHANG_PX,
  usableBla,
  type RenderParams,
} from './FractalRenderer';

const SIZE = { width: 1280, height: 800 };
const CENTRE = [
  '-0.743643887037158704752191506114774',
  '0.131825904205311970493132056385139',
];

function params(overrides: Partial<RenderParams> = {}): RenderParams {
  return {
    kind: 'mandelbrot',
    view: makeView(CENTRE[0], CENTRE[1], '1e-25'),
    c: bigComplex(0, 0),
    maxIter: 20000,
    bailout: 256,
    palette: 'ultra',
    density: 1,
    offset: 0,
    smooth: true,
    interior: [0, 0, 0],
    ...overrides,
  };
}

/** An orbit (no data needed) with a table built for `p` on SIZE. */
function orbitFor(p: RenderParams): ReferenceOrbit {
  const target = referenceTargetFor(p, SIZE);
  const table: BlaTable = {
    data: new Float32Array(0),
    minLevel: 2,
    startA: [],
    startB: [],
    log2DcMax: p.kind === 'julia' ? -Infinity : target.blaLog2DcMax!,
    bailout: p.bailout,
  };
  return {
    ...target,
    data: new Float32Array(0),
    lenA: 0,
    startB: 0,
    lenB: 0,
    bla: table,
  };
}

describe('usableBla', () => {
  it('asks for a table covering the view, the refresh margin and tile overhang', () => {
    const target = referenceTargetFor(params(), SIZE);
    expect(target.blaLog2DcMax).toBeCloseTo(
      blaLog2DcMax(Math.log2(1e-25), SIZE, 768 + TILE_OVERHANG_PX),
      10,
    );
  });

  it('uses the table for the view it was built for, and when zoomed in', () => {
    const p = params();
    const orbit = orbitFor(p);
    expect(usableBla(orbit, p, SIZE)).toBe(orbit.bla);
    const deeper = params({ view: makeView(CENTRE[0], CENTRE[1], '1e-30') });
    expect(usableBla(orbit, deeper, SIZE)).toBe(orbit.bla);
  });

  it('drops a Mandelbrot table once pixels are beyond its δc range', () => {
    const orbit = orbitFor(params());
    // Zoomed out 8×: the corners are far beyond the table's range.
    const out = params({ view: makeView(CENTRE[0], CENTRE[1], '8e-25') });
    expect(usableBla(orbit, out, SIZE)).toBeNull();
    // Panned by 700 px (within the margin) is fine; by 2000 px it is not.
    const ps = 2e-25 / 800;
    const near = params({
      view: makeView(
        orbit.ref.re.add(BigFloat.fromNumber(700 * ps)),
        CENTRE[1],
        '1e-25',
      ),
    });
    expect(usableBla(orbit, near, SIZE)).toBe(orbit.bla);
    // Including the parts of edge tiles beyond the canvas.
    expect(usableBla(orbit, near, SIZE, TILE_OVERHANG_PX)).toBe(orbit.bla);
    const far = params({
      view: makeView(
        orbit.ref.re.add(BigFloat.fromNumber(2000 * ps)),
        CENTRE[1],
        '1e-25',
      ),
    });
    expect(usableBla(orbit, far, SIZE)).toBeNull();
  });

  it('drops a table built for a larger bailout than the pixels use', () => {
    const orbit = orbitFor(params({ bailout: 256 }));
    expect(usableBla(orbit, params({ bailout: 1000 }), SIZE)).toBe(orbit.bla);
    expect(usableBla(orbit, params({ bailout: 2 }), SIZE)).toBeNull();
  });

  it('keeps a Julia table at any offset (it has no δc term)', () => {
    const p = params({ kind: 'julia', c: bigComplex(0, 1) });
    const orbit = orbitFor(p);
    const out = params({
      kind: 'julia',
      c: bigComplex(0, 1),
      view: makeView(CENTRE[0], CENTRE[1], '1e-20'),
    });
    expect(usableBla(orbit, out, SIZE)).toBe(orbit.bla);
  });

  it('has nothing to use while the table is pending or absent', () => {
    const p = params();
    expect(usableBla({ ...orbitFor(p), bla: undefined }, p, SIZE)).toBeNull();
    expect(usableBla({ ...orbitFor(p), bla: null }, p, SIZE)).toBeNull();
  });
});

describe('suggestionStale', () => {
  const at = (r: string, overrides: Partial<RenderParams> = {}) =>
    params({
      view: makeView(CENTRE[0], CENTRE[1], r),
      autoIter: true,
      ...overrides,
    });
  const sampled = (p: RenderParams): ReferenceOrbit => ({
    ...orbitFor(p),
    suggestedMaxIter: 20000,
    typicalMaxIter: 17000,
  });

  it('asks to sample again once the view is over twice as small or large', () => {
    const orbit = sampled(at('1e-25'));
    expect(suggestionStale(orbit, at('1e-25'))).toBe(false);
    expect(suggestionStale(orbit, at('6e-26'))).toBe(false);
    expect(suggestionStale(orbit, at('1.9e-25'))).toBe(false);
    expect(suggestionStale(orbit, at('4e-26'))).toBe(true);
    expect(suggestionStale(orbit, at('3e-25'))).toBe(true);
    // Also when there was nothing to suggest (an all-interior view).
    const interior = { ...orbit, suggestedMaxIter: null };
    expect(suggestionStale(interior, at('4e-26'))).toBe(true);
  });

  it('waits for a suggestion still being computed', () => {
    const orbit = { ...sampled(at('1e-25')), suggestedMaxIter: undefined };
    expect(suggestionStale(orbit, at('1e-27'))).toBe(false);
  });

  it('matters only with an automatic limit', () => {
    const fixed = { autoIter: false };
    const orbit = sampled(at('1e-25'));
    expect(suggestionStale(orbit, at('1e-27', fixed))).toBe(false);
    // Switching to automatic: the reference was never sampled.
    const unsampled = {
      ...orbitFor(at('1e-25', fixed)),
      suggestedMaxIter: null,
    };
    expect(suggestionStale(unsampled, at('1e-25'))).toBe(true);
  });

  it('does not ask again and again where the radius underflows', () => {
    const orbit = { ...sampled(at('1e-400')), suggestedMaxIter: null };
    expect(orbit.sampleRadius).toBe(0);
    expect(suggestionStale(orbit, at('1e-420'))).toBe(false);
  });
});
