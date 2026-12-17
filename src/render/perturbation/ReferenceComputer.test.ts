import { afterEach, describe, expect, it, vi } from 'vitest';
import { bigComplex } from '../../math/bigfloat';
import type { OrbitTarget, ReferenceOrbit } from '../../math/reference-orbit';
import { ReferenceComputer } from './ReferenceComputer';

/** Stands in for the orbit worker: the test plays its messages. */
class FakeWorker {
  static last: FakeWorker;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  sent: unknown[] = [];
  terminated = false;
  constructor() {
    FakeWorker.last = this;
  }
  postMessage(message: unknown) {
    this.sent.push(message);
  }
  terminate() {
    this.terminated = true;
  }
}

const target: OrbitTarget = {
  kind: 'mandelbrot',
  ref: bigComplex(0, 1),
  c: bigComplex(0, 0),
  maxIter: 1000,
  bailout: 256,
  bits: 128,
  sampleRadius: 1e-30,
  blaLog2DcMax: -90,
};

const orbitMessage = {
  id: 1,
  data: new Float32Array(8),
  lenA: 2,
  startB: 0,
  lenB: 2,
};

describe('ReferenceComputer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('marks the table and suggestion unavailable when the worker fails after the orbit', () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let orbit: ReferenceOrbit | null = null;
    const suggestions: unknown[] = [];
    const computer = new ReferenceComputer(
      (o) => (orbit = o),
      () => {},
      (_o, s) => suggestions.push(s),
    );
    computer.request(target);
    const worker = FakeWorker.last;
    worker.onmessage!({ data: orbitMessage });
    expect(orbit!.bla).toBeUndefined();
    expect(orbit!.suggestedMaxIter).toBeUndefined();

    // Building the table runs out of memory.
    worker.onerror!({ message: 'out of memory' });
    expect(worker.terminated).toBe(true);
    expect(orbit!.bla).toBeNull();
    expect(suggestions).toEqual([null]);
  });

  it('delivers the suggested limit and the typical one', () => {
    vi.stubGlobal('Worker', FakeWorker);
    const suggestions: unknown[] = [];
    const computer = new ReferenceComputer(
      () => {},
      () => {},
      (_o, s) => suggestions.push(s),
    );
    const bla = { data: new Float32Array(0) };
    const play = (id: number, limit: number | null, typical: number | null) => {
      computer.request(target);
      const post = FakeWorker.last.onmessage!;
      post({ data: { ...orbitMessage, id } });
      post({ data: { id, bla } });
      post({ data: { id, suggestedMaxIter: limit, typicalMaxIter: typical } });
    };
    play(1, 20000, 2800);
    play(2, null, null);
    expect(suggestions).toEqual([{ limit: 20000, typical: 2800 }, null]);
  });

  it('leaves what already arrived alone', () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let orbit: ReferenceOrbit | null = null;
    const bla = { data: new Float32Array(0) };
    const computer = new ReferenceComputer(
      (o) => (orbit = o),
      () => {},
      () => {},
      (o, table) => (o.bla = table as never),
    );
    computer.request(target);
    const worker = FakeWorker.last;
    worker.onmessage!({ data: orbitMessage });
    worker.onmessage!({ data: { id: 1, bla } });
    worker.onerror!({ message: 'out of memory' });
    expect(orbit!.bla).toBe(bla);
  });
});
