import type { BigComplex } from '../../math/bigfloat';
import type { BlaTable } from '../../math/bla';
import type { IterationSuggestion } from '../../math/perturbation';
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
 *   `bla` and `suggestedMaxIter` undefined if they were asked for. The BLA
 *   table follows through `onBla`, then the suggestion through
 *   `onSuggestion`.
 * - If the worker fails after delivering the orbit, a table or suggestion
 *   still to come is set to null (unavailable) instead.
 * - A new request supersedes one in progress. A synchronous BigInt loop
 *   can't be interrupted, so a busy worker is terminated and replaced; an
 *   idle one is reused.
 */
export class ReferenceComputer {
  private worker: Worker | null = null;
  private nextId = 1;
  /**
   * The request being worked on, if any: `orbit` while the orbit itself is
   * being computed, then the number of messages still to come after it.
   */
  private busy: {
    id: number;
    target: OrbitTarget;
    orbit: boolean;
    rest: number;
  } | null = null;
  private readonly onResult: (orbit: ReferenceOrbit) => void;
  private readonly onProgress: (p: ReferenceProgress) => void;
  private readonly onSuggestion: (
    orbit: ReferenceOrbit,
    suggestion: IterationSuggestion | null,
  ) => void;
  private readonly onBla: (orbit: ReferenceOrbit, table: BlaTable) => void;
  private delivered: ReferenceOrbit | null = null;

  constructor(
    onResult: (orbit: ReferenceOrbit) => void,
    onProgress: (p: ReferenceProgress) => void,
    onSuggestion: (
      orbit: ReferenceOrbit,
      suggestion: IterationSuggestion | null,
    ) => void = () => {},
    onBla: (orbit: ReferenceOrbit, table: BlaTable) => void = () => {},
  ) {
    this.onResult = onResult;
    this.onProgress = onProgress;
    this.onSuggestion = onSuggestion;
    this.onBla = onBla;
  }

  /** The target whose orbit is still being computed, if any. */
  get pending(): OrbitTarget | null {
    return this.busy?.orbit ? this.busy.target : null;
  }

  request(target: OrbitTarget) {
    if (this.busy) this.terminate();
    const worker = this.worker ?? this.spawn();
    const id = this.nextId++;
    this.busy = { id, target, orbit: true, rest: 0 };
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
        const bla = busy.target.blaLog2DcMax !== undefined;
        const rest = (sampling ? 1 : 0) + (bla ? 1 : 0);
        this.busy = rest > 0 ? { ...busy, orbit: false, rest } : null;
        this.onProgress(null);
        this.delivered = {
          ...busy.target,
          data: e.data.data,
          lenA: e.data.lenA,
          startB: e.data.startB,
          lenB: e.data.lenB,
          suggestedMaxIter: sampling ? undefined : null,
          typicalMaxIter: sampling ? undefined : null,
          bla: bla ? undefined : null,
        };
        this.onResult(this.delivered);
      } else if ('bla' in e.data) {
        this.finishOne(busy);
        if (this.delivered) this.onBla(this.delivered, e.data.bla);
      } else if ('suggestedMaxIter' in e.data) {
        this.finishOne(busy);
        if (this.delivered) {
          const { suggestedMaxIter: limit, typicalMaxIter: typical } = e.data;
          this.onSuggestion(
            this.delivered,
            limit === null ? null : { limit, typical },
          );
        }
      }
    };
    worker.onerror = (e) => {
      console.error('Reference orbit worker failed', e.message);
      const busy = this.busy;
      const orbit = this.delivered;
      this.terminate();
      this.onProgress(null);
      // Failed after delivering the orbit (building a large BLA table can
      // run out of memory): what was still to come never will, so mark it
      // unavailable rather than leave the renderer waiting for it.
      if (busy && !busy.orbit && orbit) {
        if (orbit.bla === undefined) orbit.bla = null;
        if (orbit.suggestedMaxIter === undefined)
          this.onSuggestion(orbit, null);
      }
    };
    this.worker = worker;
    return worker;
  }

  /** One of the messages after the orbit arrived. */
  private finishOne(busy: NonNullable<ReferenceComputer['busy']>) {
    this.busy = busy.rest > 1 ? { ...busy, rest: busy.rest - 1 } : null;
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
