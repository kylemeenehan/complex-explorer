/**
 * Measure how smoothly continuous wheel zooming runs, on the real GPU.
 *
 *   pnpm zoom-stress ["/mandelbrot?m=..."] [--secs 6] [--at 0.3,0.65]
 *     [--delta -40] [--size 1280x800] [--angle metal|swiftshader] [--pane mandelbrot]
 *     [--bla on|off]
 *
 * Loads the URL from a running dev server at BASE_URL (default
 * http://localhost:5173), waits for the first render, then sends a wheel
 * event every 16 ms for --secs seconds, aimed at --at (fractions of the
 * pane). It reports:
 *   - frame intervals (rAF), while zooming and while the final render
 *     finishes, and how many wheel events got through,
 *   - stale frames: the picture on screen lagged the requested view,
 *   - reference orbit workers started and terminated,
 *   - the iteration limits used, in order.
 * Needs the dev build (it reads canvas.__fractal) and a local port, so run it
 * with the agent sandbox disabled.
 */
import { chromium } from '@playwright/test';

const args = process.argv.slice(2);
const flags = new Map<string, string>();
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) flags.set(args[i].slice(2), args[++i]);
  else positional.push(args[i]);
}
const path =
  positional[0] ??
  '/mandelbrot?m=-0.743643887037158704752191506114774,0.131825904205311970493132056385139,1e-25&orbit=0&grid=0';
const secs = Number(flags.get('secs') ?? 6);
const [ax, ay] = (flags.get('at') ?? '0.3,0.65').split(',').map(Number);
const delta = Number(flags.get('delta') ?? -40);
const [width, height] = (flags.get('size') ?? '1280x800')
  .split('x')
  .map(Number);
const angle = flags.get('angle') ?? 'metal';
const pane = flags.get('pane') ?? 'mandelbrot';
const blaOn = (flags.get('bla') ?? 'on') !== 'off';
const base = process.env.BASE_URL ?? 'http://localhost:5173';

const browser = await chromium.launch({
  args: [
    `--use-angle=${angle}`,
    '--enable-gpu',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
  ],
});
try {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on('pageerror', (e) => console.log('page error:', e.message));
  await page.addInitScript(() => {
    const stats = { workersCreated: 0, workersTerminated: 0 };
    (window as unknown as { __stats: typeof stats }).__stats = stats;
    const Base = window.Worker;
    window.Worker = class extends Base {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        stats.workersCreated++;
      }
      terminate() {
        stats.workersTerminated++;
        super.terminate();
      }
    };
  });
  await page.goto(base + path);
  const canvas = page.getByTestId(`${pane}-canvas`);
  await canvas.waitFor();
  if (!blaOn) {
    await canvas.evaluate((c) =>
      (
        c as unknown as { __fractal: { setBlaEnabled(on: boolean): void } }
      ).__fractal.setBlaEnabled(false),
    );
  }
  await page.waitForFunction(
    (id) =>
      document.querySelector<HTMLElement>(`[data-testid=${id}-canvas]`)?.dataset
        .renderState === 'done',
    pane,
    { timeout: 120_000 },
  );

  // Record every animation frame: its interval, and whether the picture on
  // screen lagged the requested view.
  await canvas.evaluate((c) => {
    type R = {
      params: { view: unknown; maxIter: number };
      presentedView: unknown;
      reportedIterations: number;
    };
    const r = (c as unknown as { __fractal: R }).__fractal;
    const frames: { t: number; dt: number; stale: boolean; iter: number }[] =
      [];
    (window as unknown as { __frames: typeof frames }).__frames = frames;
    let last = performance.now();
    let lastView: unknown = null;
    const loop = () => {
      const now = performance.now();
      // Stale: a view requested at least a frame ago still isn't on screen.
      frames.push({
        t: now,
        dt: now - last,
        stale: r.presentedView !== r.params.view && r.params.view === lastView,
        iter: r.reportedIterations,
      });
      lastView = r.params.view;
      last = now;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });

  const box = (await page.getByTestId(pane).boundingBox())!;
  await page.mouse.move(box.x + box.width * ax, box.y + box.height * ay);
  const end = Date.now() + secs * 1000;
  let events = 0;
  while (Date.now() < end) {
    await page.mouse.wheel(0, delta);
    events++;
    await page.waitForTimeout(16);
  }
  const zoomEnd = await page.evaluate(() => performance.now());
  const settleStart = Date.now();
  await page.waitForFunction(
    (id) =>
      document.querySelector<HTMLElement>(`[data-testid=${id}-canvas]`)?.dataset
        .renderState === 'done',
    pane,
    { timeout: 120_000 },
  );
  const settleMs = Date.now() - settleStart;

  const { frames, stats, r } = await canvas.evaluate((c) => ({
    frames: (
      window as unknown as {
        __frames: { t: number; dt: number; stale: boolean; iter: number }[];
      }
    ).__frames,
    stats: (window as unknown as { __stats: object }).__stats,
    r: (
      c as unknown as {
        __fractal: { params: { view: { r: { toString(n: number): string } } } };
      }
    ).__fractal.params.view.r.toString(3),
  }));
  type Frame = (typeof frames)[number];
  const summary = (label: string, fs: Frame[]) => {
    if (fs.length === 0) return;
    const dts = fs.map((f) => f.dt).sort((a, b) => a - b);
    const q = (p: number) => dts[Math.floor(p * (dts.length - 1))].toFixed(1);
    const stale = fs.filter((f) => f.stale).length;
    console.log(
      `${label}: ${fs.length} frames, interval p50 ${q(0.5)} ms, p90 ${q(0.9)} ms, p99 ${q(0.99)} ms, max ${q(1)} ms; stale ${stale}`,
    );
  };
  const iters: number[] = [];
  for (const f of frames) if (iters.at(-1) !== f.iter) iters.push(f.iter);
  console.log(`zoomed to r = ${r} with ${events} wheel events in ${secs}s`);
  summary(
    'while zooming',
    frames.filter((f) => f.t <= zoomEnd),
  );
  summary(
    'while finishing',
    frames.filter((f) => f.t > zoomEnd),
  );
  console.log(`reference workers ${JSON.stringify(stats)}`);
  console.log(`iteration limits ${iters.join(' → ')}`);
  console.log(`final render finished ${settleMs} ms after the last event`);
} finally {
  await browser.close();
}
