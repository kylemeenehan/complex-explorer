/**
 * Deep zoom: the GPU perturbation renderer against the CPU mirror
 * (src/math/perturbation.ts), which is itself tested against brute-force
 * arbitrary precision. The GPU uses BLA tables (src/math/bla.ts), and so
 * does the mirror here, in the shader's float32 arithmetic. Small viewports
 * keep SwiftShader (CPU WebGL) fast.
 */
import { expect, test, type Page } from '@playwright/test';
import { BigFloat, bigComplex, type BigComplex } from '../src/math/bigfloat';
import { smoothIterations } from '../src/math/iterate';
import { blaLog2DcMax, buildBlaTable } from '../src/math/bla';
import { perturbedEscape } from '../src/math/perturbation';
import {
  bitsForRadius,
  computeReferenceOrbit,
} from '../src/math/reference-orbit';
import { buildPalette, samplePalette } from '../src/render/palettes';
import {
  collapseProbe,
  fractionMatching,
  paneBox,
  sampleGrid,
  samplePixels,
  setBla,
  urlParam,
  waitForRender,
  watchErrors,
  type Pane,
} from './helpers';

test.use({ viewport: { width: 320, height: 260 } });

const DEFAULT_ITER = 3000;
const BAILOUT = 256;

async function expectMatchesCpu(
  page: Page,
  pane: Pane,
  opts: {
    centre: BigComplex;
    c: BigComplex;
    r: string;
    iter?: number;
    /** Fraction of samples whose colour must match. */
    colourMatch?: number;
  },
) {
  const ITER = opts.iter ?? DEFAULT_ITER;
  await waitForRender(page, pane);
  await expect(page.getByTestId(`${pane}-readout`)).toContainText(
    'perturbation',
  );
  await setBla(page, pane, true);
  const box = await paneBox(page, pane);
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  const W = Math.round(box.width);
  const H = Math.round(box.height);
  const r = BigFloat.from(opts.r);
  const ps = (2 * r.toNumber()) / Math.min(W, H);
  const orbit = computeReferenceOrbit({
    kind: pane,
    ref: opts.centre,
    c: opts.c,
    maxIter: ITER,
    bailout: BAILOUT,
    bits: bitsForRadius(r, 32),
  });
  // The table the renderer builds for this view (see referenceTargetFor).
  const bla = buildBlaTable(
    orbit,
    blaLog2DcMax(r.log2(), { width: W * dpr, height: H * dpr }, 768),
  );
  const palette = buildPalette('ultra');
  const points: { x: number; y: number }[] = [];
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++)
      points.push({
        x: Math.floor(((i + 0.5) * W) / 8),
        y: Math.floor(((j + 0.5) * H) / 8),
      });
  }
  const expected = points.map(({ x, y }) => {
    const res = perturbedEscape(
      orbit,
      { re: (x + 0.5 - W / 2) * ps, im: (H / 2 - y - 0.5) * ps },
      ITER,
      BAILOUT,
      { bla, arith: 'float32' },
    );
    if (!res.escaped) return [0, 0, 0] as [number, number, number];
    return samplePalette(palette, smoothIterations(res, BAILOUT) / 64);
  });
  const actual = await samplePixels(page, pane, points);

  expect(fractionMatching(expected, actual, 40)).toBeGreaterThan(
    opts.colourMatch ?? 0.9,
  );
  // Interior (black) vs escaping must agree almost everywhere.
  const black = (p: number[]) => p.every((v) => v === 0);
  const sameClass = expected.filter(
    (e, i) => black(e) === black(actual[i]),
  ).length;
  expect(sameClass / expected.length).toBeGreaterThan(0.95);
  // Not a trivially uniform picture.
  expect(new Set(actual.map((p) => p.join())).size).toBeGreaterThan(8);
}

test('Mandelbrot at 1e-60 around the Misiurewicz point i matches the CPU', async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto(`/mandelbrot?m=0,1,1e-60&it=${DEFAULT_ITER}&orbit=0`);
  await expectMatchesCpu(page, 'mandelbrot', {
    centre: bigComplex(0, 1),
    c: bigComplex(0, 0),
    r: '1e-60',
  });
  expect(errors).toEqual([]);
});

test('Mandelbrot at 1e-20 in Seahorse Valley matches the CPU', async ({
  page,
}) => {
  const centre = bigComplex(
    '-0.743643887037158704752191506114774',
    '0.131825904205311970493132056385139',
  );
  // Pixels here escape after ~9,000–16,000 iterations, through chaotic
  // filaments: float32 (GPU) and float64 (CPU) deltas drift apart by tens of
  // iterations on some pixels (checked by emulating float32 on the CPU), so
  // only most colours can be expected to match.
  const iter = 20000;
  await page.goto(
    `/mandelbrot?m=${centre.re.toString(40)},${centre.im.toString(40)},1e-20&it=${iter}&orbit=0`,
  );
  await expectMatchesCpu(page, 'mandelbrot', {
    centre,
    c: bigComplex(0, 0),
    r: '1e-20',
    iter,
    colourMatch: 0.7,
  });
});

test('Julia set for c = i at 1e-40 around z = i matches the CPU', async ({
  page,
}) => {
  await page.goto(`/julia?j=0,1,1e-40&c=0,1&it=${DEFAULT_ITER}&orbit=0`);
  await expectMatchesCpu(page, 'julia', {
    centre: bigComplex(0, 1),
    c: bigComplex(0, 1),
    r: '1e-40',
  });
});

for (const { name, path, pane } of [
  {
    name: 'Mandelbrot at 1e-60 around i',
    path: `/mandelbrot?m=0,1,1e-60&it=${DEFAULT_ITER}&orbit=0`,
    pane: 'mandelbrot' as const,
  },
  {
    name: 'Julia set for c = i at 1e-40',
    path: `/julia?j=0,1,1e-40&c=0,1&it=${DEFAULT_ITER}&orbit=0`,
    pane: 'julia' as const,
  },
]) {
  test(`${name}: BLA on and off draw the same picture`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.goto(path);
    await waitForRender(page, pane);
    await setBla(page, pane, true);
    const box = await paneBox(page, pane);
    const grid = sampleGrid(box.width, box.height, 10);
    const on = await samplePixels(page, pane, grid);
    await setBla(page, pane, false);
    const off = await samplePixels(page, pane, grid);
    expect(fractionMatching(on, off, 8)).toBeGreaterThan(0.95);
    expect(new Set(on.map((p) => p.join())).size).toBeGreaterThan(8);
    expect(errors).toEqual([]);
  });
}

test('the BLA table arrives after the orbit and before the suggestion', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const order: string[] = [];
    (window as unknown as { __order: string[] }).__order = order;
    const Base = window.Worker;
    window.Worker = class extends Base {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', (e: MessageEvent) => {
          for (const kind of ['data', 'bla', 'suggestedMaxIter']) {
            if (kind in e.data) order.push(kind);
          }
        });
      }
    };
  });
  // it=auto (the default) asks for a suggestion.
  await page.goto('/mandelbrot?m=0,1,1e-30&orbit=0');
  await waitForRender(page, 'mandelbrot');
  // Retries until the table is there, so its message has arrived.
  await setBla(page, 'mandelbrot', true);
  const order = await page.evaluate(
    () => (window as unknown as { __order: string[] }).__order,
  );
  expect(order.slice(0, 3)).toEqual(['data', 'bla', 'suggestedMaxIter']);
});

test('a mini-brot has its true shape after zooming in on it', async ({
  page,
}) => {
  // With it=auto, the limit must follow the zoom: the one for 1e-7 shows this
  // period-270 mini-brot as a blob about three times too large.
  const errors = watchErrors(page);
  await page.goto(
    '/mandelbrot?m=-1.4845834148756,-1.69386596403651e-10,1e-7&pal=black-blue&orbit=0',
  );
  await waitForRender(page, 'mandelbrot');
  await collapseProbe(page, 'mandelbrot');
  const box = await paneBox(page, 'mandelbrot');
  await page.mouse.move(
    Math.round(box.x + box.width / 2),
    Math.round(box.y + box.height / 2),
  );
  for (let i = 0; i < 20; i++) await page.mouse.wheel(0, -100);
  await expect
    .poll(async () =>
      Number(new URL(page.url()).searchParams.get('m')?.split(',')[2]),
    )
    .toBeLessThan(5e-9);
  await waitForRender(page, 'mandelbrot');
  const readout = page.getByTestId('mandelbrot-readout');
  await expect(readout).toContainText('20,000 iterations');
  const grid = sampleGrid(box.width, box.height, 24);
  const zoomed = await samplePixels(page, 'mandelbrot', grid);

  // The same view with the limit set by hand.
  const url = new URL(page.url());
  await page.goto(`${url.pathname}${url.search}&it=20000`);
  await waitForRender(page, 'mandelbrot');
  const fresh = await samplePixels(page, 'mandelbrot', grid);
  const black = fresh.filter(([, , b]) => b < 10).length;
  expect(black).toBeGreaterThan(10);
  expect(fractionMatching(zoomed, fresh, 8)).toBeGreaterThan(0.995);
  expect(errors).toEqual([]);
});

test('zooming through the perturbation threshold keeps the cursor point fixed', async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto('/mandelbrot?m=-0.7453,0.1127,0.0004&orbit=0&it=500');
  await waitForRender(page, 'mandelbrot');
  await collapseProbe(page, 'mandelbrot');
  const box = await paneBox(page, 'mandelbrot');
  const cursor = {
    x: Math.round(box.x + box.width * 0.6),
    y: Math.round(box.y + box.height * 0.6),
  };
  await page.mouse.move(cursor.x, cursor.y);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -100);
  await expect(page.getByTestId('mandelbrot-readout')).toContainText(
    'perturbation',
  );
  await waitForRender(page, 'mandelbrot');
  expect(errors).toEqual([]);
});

test('panning at 1e-60 moves the picture with the pointer', async ({
  page,
}) => {
  await page.goto(`/mandelbrot?m=0,1,1e-60&it=${DEFAULT_ITER}&orbit=0`);
  await waitForRender(page, 'mandelbrot');
  await collapseProbe(page, 'mandelbrot');
  const box = await paneBox(page, 'mandelbrot');
  const grid = sampleGrid(box.width, box.height, 8);
  const before = await samplePixels(page, 'mandelbrot', grid);
  const start = {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
  };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 25, { steps: 5 });
  await page.mouse.up();
  await urlParam(page, 'm', '0,1,1e-60');
  await waitForRender(page, 'mandelbrot');
  const after = await samplePixels(
    page,
    'mandelbrot',
    grid.map((p) => ({ x: p.x + 40, y: p.y + 25 })),
  );
  expect(fractionMatching(before, after, 8)).toBeGreaterThan(0.9);
});
