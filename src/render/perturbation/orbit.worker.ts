/**
 * Computes reference orbits off the main thread. BigFloats arrive as plain
 * {m, e} objects (structured clone drops the class) and are revived here.
 *
 * Replies, for each request:
 * - `{ id, progress }` now and then while iterating;
 * - `{ id, data, lenA, startB, lenB }`: the orbit, as soon as it is ready;
 * - `{ id, bla }` next, if the request asked for a BLA table (rendering
 *   starts without it, and speeds up once it arrives);
 * - `{ id, suggestedMaxIter, typicalMaxIter }` last, if the request asked for
 *   sampling (see suggestMaxIter; both null if it has no suggestion).
 *   Sampling pixels can take several times as long as the orbit itself, so
 *   rendering starts without waiting for it. It uses the BLA table.
 */
import { BigFloat, type BigComplex } from '../../math/bigfloat';
import {
  computeReferenceOrbit,
  type OrbitTarget,
} from '../../math/reference-orbit';
import { buildBlaTable, type BlaTable } from '../../math/bla';
import { suggestMaxIter } from '../../math/perturbation';

type Wire = { m: bigint; e: number };
type WireComplex = { re: Wire; im: Wire };
export type OrbitRequestMessage = {
  id: number;
  target: Omit<OrbitTarget, 'ref' | 'c'> & { ref: WireComplex; c: WireComplex };
};

const revive = (z: WireComplex): BigComplex => ({
  re: new BigFloat(z.re.m, z.re.e),
  im: new BigFloat(z.im.m, z.im.e),
});

self.onmessage = (e: MessageEvent<OrbitRequestMessage>) => {
  const { id, target } = e.data;
  const orbit = computeReferenceOrbit(
    { ...target, ref: revive(target.ref), c: revive(target.c) },
    (iterations) => self.postMessage({ id, progress: iterations }),
  );
  const { data, lenA, startB, lenB } = orbit;
  const wantBla = target.blaLog2DcMax !== undefined;
  const sampling = target.sampleRadius !== undefined;
  if (!wantBla && !sampling) {
    self.postMessage(
      { id, data, lenA, startB, lenB },
      { transfer: [data.buffer] },
    );
    return;
  }
  // The table and sampling need the data after it is sent, so send a copy.
  self.postMessage({ id, data: data.slice(), lenA, startB, lenB });
  let bla: BlaTable | null = null;
  if (wantBla) {
    bla = buildBlaTable(orbit, target.blaLog2DcMax!);
    if (sampling) {
      self.postMessage({ id, bla: { ...bla, data: bla.data.slice() } });
    } else {
      self.postMessage({ id, bla }, { transfer: [bla.data.buffer] });
      return;
    }
  }
  const suggestion = suggestMaxIter(orbit, target.sampleRadius!, bla);
  self.postMessage({
    id,
    suggestedMaxIter: suggestion?.limit ?? null,
    typicalMaxIter: suggestion?.typical ?? null,
  });
};
