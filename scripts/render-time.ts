/**
 * Measure how long deep views take to finish rendering, on the real GPU.
 *
 *   pnpm render-time [path ...] [--runs 7] [--size 1280x800]
 *     [--angle metal|swiftshader]
 *
 * With no paths, it measures the two deep presets: Seahorse at 10²⁵× on the
 * Mandelbrot page, and Tan Lei's c = i at 10¹⁰⁰× on the explore page (both
 * panes deep). Each run loads the URL from a running dev server at BASE_URL
 * (default http://localhost:5173) in a fresh page. It reports, from
 * navigation start, the median and range over the runs of:
 *   - when the reference orbit, the BLA table and the iteration suggestion
 *     arrived from the orbit workers (the last of each, over all panes);
 *   - when every canvas last became data-render-state="done" and stayed so.
 * Needs a local port, so run it with the agent sandbox disabled.
 */
import { chromium } from '@playwright/test';

const SEAHORSE =
  '/mandelbrot?m=-0.743643887037158704752191506114774,0.131825904205311970493132056385139,1e-25&c=-0.743643887037158704752191506114774,0.131825904205311970493132056385139';
const DENDRITE = '/explore?m=0,1,1e-100&j=0,1,1e-100&c=0,1';

const args = process.argv.slice(2);
const flags = new Map<string, string>();
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) flags.set(args[i].slice(2), args[++i]);
  else positional.push(args[i]);
}
const paths = positional.length > 0 ? positional : [SEAHORSE, DENDRITE];
const runs = Number(flags.get('runs') ?? 7);
const [width, height] = (flags.get('size') ?? '1280x800')
  .split('x')
  .map(Number);
const angle = flags.get('angle') ?? 'metal';
const base = process.env.BASE_URL ?? 'http://localhost:5173';
/** "Done" must hold this long, with no worker message since, to count as final. */
const STEADY_MS = 1500;

type Timeline = {
  orbit: number | null;
  table: number | null;
  suggestion: number | null;
  done: number;
};

const browser = await chromium.launch({
  args: [
    `--use-angle=${angle}`,
    '--enable-gpu',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
  ],
});

async function measure(path: string): Promise<Timeline> {
  const page = await browser.newPage({ viewport: { width, height } });
  try {
    page.on('pageerror', (e) => console.log('page error:', e.message));
    await page.addInitScript(() => {
      const t = {
        orbit: null as number | null,
        table: null as number | null,
        suggestion: null as number | null,
        done: null as number | null,
      };
      (window as unknown as { __timing: typeof t }).__timing = t;
      const Base = window.Worker;
      window.Worker = class extends Base {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener('message', (e: MessageEvent) => {
            const now = performance.now();
            if ('data' in e.data) t.orbit = now;
            else if ('bla' in e.data) t.table = now;
            else if ('suggestedMaxIter' in e.data) t.suggestion = now;
          });
        }
      };
      // The time every canvas last turned "done" (null while any is pending).
      const loop = () => {
        const canvases = [
          ...document.querySelectorAll<HTMLCanvasElement>(
            'canvas[data-render-state]',
          ),
        ];
        const done =
          canvases.length > 0 &&
          canvases.every((c) => c.dataset.renderState === 'done');
        if (!done) t.done = null;
        else if (t.done === null) t.done = performance.now();
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });
    await page.goto(base + path);
    await page.waitForFunction(
      (steady) => {
        const t = (window as unknown as { __timing: Timeline }).__timing;
        if (t.done === null) return false;
        const last = Math.max(
          t.done,
          t.orbit ?? 0,
          t.table ?? 0,
          t.suggestion ?? 0,
        );
        return performance.now() - last > steady;
      },
      STEADY_MS,
      { timeout: 120_000, polling: 100 },
    );
    return await page.evaluate(
      () => (window as unknown as { __timing: Timeline }).__timing,
    );
  } finally {
    await page.close();
  }
}

const fmt = (xs: (number | null)[]) => {
  const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b);
  if (v.length === 0) return '—';
  const median = v[Math.floor((v.length - 1) / 2)];
  return `${Math.round(median)} ms (${Math.round(v[0])}–${Math.round(v.at(-1)!)})`;
};

try {
  for (const path of paths) {
    console.log(path);
    const results: Timeline[] = [];
    // One unmeasured warm-up load, so Vite's module transforms are cached.
    await measure(path);
    for (let i = 0; i < runs; i++) {
      const r = await measure(path);
      results.push(r);
      console.log(
        `  run ${i + 1}: done ${Math.round(r.done)} ms` +
          ` (orbit ${r.orbit === null ? '—' : Math.round(r.orbit)},` +
          ` table ${r.table === null ? '—' : Math.round(r.table)},` +
          ` suggestion ${r.suggestion === null ? '—' : Math.round(r.suggestion)})`,
      );
    }
    console.log(`  orbit      ${fmt(results.map((r) => r.orbit))}`);
    console.log(`  table      ${fmt(results.map((r) => r.table))}`);
    console.log(`  suggestion ${fmt(results.map((r) => r.suggestion))}`);
    console.log(`  done       ${fmt(results.map((r) => r.done))}`);
  }
} finally {
  await browser.close();
}
