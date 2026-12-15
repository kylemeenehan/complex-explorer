/**
 * Computes reference orbits off the main thread. BigFloats arrive as plain
 * {m, e} objects (structured clone drops the class) and are revived here.
 *
 * Replies, for each request:
 * - `{ id, progress }` now and then while iterating;
 * - `{ id, data, lenA, startB, lenB }`: the orbit, as soon as it is ready;
 * - `{ id, suggestedMaxIter }` afterwards, if the request asked for sampling
 *   (sampling pixels can take several times as long as the orbit itself, so
 *   rendering starts without waiting for it).
 */
import { BigFloat, type BigComplex } from '../../math/bigfloat';
import {
  computeReferenceOrbit,
  type OrbitTarget,
} from '../../math/reference-orbit';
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
  if (target.sampleRadius === undefined) {
    self.postMessage(
      { id, data, lenA, startB, lenB },
      { transfer: [data.buffer] },
    );
    return;
  }
  // Sampling needs the data after it is sent, so send a copy.
  self.postMessage({ id, data: data.slice(), lenA, startB, lenB });
  self.postMessage({
    id,
    suggestedMaxIter: suggestMaxIter(orbit, target.sampleRadius),
  });
};
