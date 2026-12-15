import type { BigComplex } from '../../math/bigfloat';
import type { OrbitTarget, ReferenceOrbit } from '../../math/reference-orbit';
import type { OrbitRequestMessage } from './orbit.worker';

const wire = (z: BigComplex) => ({
  re: { m: z.re.m, e: z.re.e },
  im: { m: z.im.m, e: z.im.e },
});

export type ReferenceProgress = { iterations: number; maxIter: number } | null;

/**
 * Runs reference-orbit computations in a Web Worker, one at a time.
 *
 * - The orbit is delivered as soon as it is ready (`onResult`), with
 *   `suggestedMaxIter` undefined if a suggestion was asked for; the
 *   suggestion follows through `onSuggestion`.
 * - A new request supersedes one in progress. A synchronous BigInt loop
 *   can't be interrupted, so a busy worker is terminated and replaced; an
 *   idle one is reused.
 */
export class ReferenceComputer {
  private worker: Worker | null = null;
  private nextId = 1;
  /** The request being worked on (orbit or suggestion), if any. */
  private busy: { id: number; target: OrbitTarget; orbit: boolean } | null =
    null;
  private readonly onResult: (orbit: ReferenceOrbit) => void;
  private readonly onProgress: (p: ReferenceProgress) => void;
  private readonly onSuggestion: (
    orbit: ReferenceOrbit,
    suggestedMaxIter: number | null,
  ) => void;
  private delivered: ReferenceOrbit | null = null;

  constructor(
    onResult: (orbit: ReferenceOrbit) => void,
    onProgress: (p: ReferenceProgress) => void,
    onSuggestion: (
      orbit: ReferenceOrbit,
      suggestedMaxIter: number | null,
    ) => void = () => {},
  ) {
    this.onResult = onResult;
    this.onProgress = onProgress;
    this.onSuggestion = onSuggestion;
  }

  /** The target whose orbit is still being computed, if any. */
  get pending(): OrbitTarget | null {
    return this.busy?.orbit ? this.busy.target : null;
  }

  request(target: OrbitTarget) {
    if (this.busy) this.terminate();
    const worker = this.worker ?? this.spawn();
    const id = this.nextId++;
    this.busy = { id, target, orbit: true };
    const message: OrbitRequestMessage = {
      id,
      target: { ...target, ref: wire(target.ref), c: wire(target.c) },
    };
    worker.postMessage(message);
    this.onProgress({ iterations: 0, maxIter: target.maxIter });
  }

  private spawn(): Worker {
    const worker = new Worker(new URL('./orbit.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (e) => {
      const busy = this.busy;
      if (!busy || busy.id !== e.data.id) return;
      if ('progress' in e.data) {
        this.onProgress({
          iterations: e.data.progress,
          maxIter: busy.target.maxIter,
        });
      } else if ('data' in e.data) {
        const sampling = busy.target.sampleRadius !== undefined;
        this.busy = sampling ? { ...busy, orbit: false } : null;
        this.onProgress(null);
        this.delivered = {
          ...busy.target,
          data: e.data.data,
          lenA: e.data.lenA,
          startB: e.data.startB,
          lenB: e.data.lenB,
          suggestedMaxIter: sampling ? undefined : null,
        };
        this.onResult(this.delivered);
      } else if ('suggestedMaxIter' in e.data) {
        this.busy = null;
        if (this.delivered) {
          this.onSuggestion(this.delivered, e.data.suggestedMaxIter);
        }
      }
    };
    worker.onerror = (e) => {
      console.error('Reference orbit worker failed', e.message);
      this.terminate();
      this.onProgress(null);
    };
    this.worker = worker;
    return worker;
  }

  private terminate() {
    this.worker?.terminate();
    this.worker = null;
    this.busy = null;
  }

  dispose() {
    this.terminate();
  }
}
