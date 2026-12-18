/**
 * The progressive renderer: recovery from a lost WebGL context, the moved
 * picture being on screen at once while a deep view renders, and the tile
 * cache (pans draw only new tiles, zooming in never shows a preview).
 */
import { expect, test } from '@playwright/test';
import {
  collapseProbe,
  fractionMatching,
  paneBox,
  presentedPixels,
  sampleGrid,
  samplePixels,
  tileStats,
  waitForRender,
} from './helpers';

test('rendering recovers when the WebGL context is lost and restored', async ({
  page,
}) => {
  await page.goto('/mandelbrot?m=-0.75,0.1,0.35&orbit=0');
  await waitForRender(page, 'mandelbrot');
  const canvas = page.getByTestId('mandelbrot-canvas');

  // Keep the extension: a lost context won't hand it out.
  await canvas.evaluate(async (c: HTMLCanvasElement) => {
    const ext = c.getContext('webgl2')!.getExtension('WEBGL_lose_context')!;
    (window as unknown as { __lose: typeof ext }).__lose = ext;
    const lost = new Promise((r) =>
      c.addEventListener('webglcontextlost', r, { once: true }),
    );
    ext.loseContext();
    await lost;
  });
  await expect(page.getByTestId('mandelbrot-context-lost')).toBeVisible();

  await page.evaluate(() =>
    (
      window as unknown as { __lose: { restoreContext(): void } }
    ).__lose.restoreContext(),
  );
  await expect(page.getByTestId('mandelbrot-context-lost')).toBeHidden();
  await waitForRender(page, 'mandelbrot');
  await expect(page.getByRole('alert')).toHaveCount(0);
  const box = await paneBox(page, 'mandelbrot');
  const colours = await samplePixels(
    page,
    'mandelbrot',
    sampleGrid(box.width, box.height, 6),
  );
  expect(new Set(colours.map((p) => p.join())).size).toBeGreaterThan(4);
});

test.describe('deep views', () => {
  test.use({ viewport: { width: 320, height: 260 } });

  test('a zoom shows the moved picture at once while the view renders', async ({
    page,
  }) => {
    await page.goto('/mandelbrot?m=0,1,1e-60&it=3000&orbit=0');
    await waitForRender(page, 'mandelbrot');
    await collapseProbe(page, 'mandelbrot');
    const result = await page.getByTestId('mandelbrot').evaluate(async (el) => {
      type R = { presentedView: unknown; params: { view: unknown } };
      const canvas = el.querySelector('canvas')!;
      const r = (canvas as unknown as { __fractal: R }).__fractal;
      const before = r.params.view;
      const rect = el.getBoundingClientRect();
      el.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -200,
          clientX: rect.left + rect.width * 0.3,
          clientY: rect.top + rect.height * 0.4,
          bubbles: true,
          cancelable: true,
        }),
      );
      // Count frames from the new view reaching the renderer to its being
      // on screen.
      let committed = -1;
      for (let frame = 0; frame < 60; frame++) {
        await new Promise((res) => requestAnimationFrame(res));
        if (r.params.view === before) continue;
        if (committed < 0) committed = frame;
        if (r.presentedView === r.params.view) {
          return {
            frames: frame - committed,
            pending: canvas.dataset.renderState === 'pending',
          };
        }
      }
      return { frames: Infinity, pending: false };
    });
    expect(result.frames).toBeLessThanOrEqual(2);
    // Shown long before the new picture is finished.
    expect(result.pending).toBe(true);
    await waitForRender(page, 'mandelbrot');
  });
});

test.describe('tile cache', () => {
  test.use({ viewport: { width: 640, height: 400 } });
  const DEEP = '/mandelbrot?m=0,1,1e-60&it=3000&orbit=0';

  test('a pan draws only the tiles that come into view', async ({ page }) => {
    await page.goto(DEEP);
    await waitForRender(page, 'mandelbrot');
    await collapseProbe(page, 'mandelbrot');
    await waitForRender(page, 'mandelbrot');
    const first = await tileStats(page, 'mandelbrot');
    const box = await paneBox(page, 'mandelbrot');
    const start = {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
    };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 40, start.y + 25, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    await waitForRender(page, 'mandelbrot');
    const after = await tileStats(page, 'mandelbrot');
    // The first picture drew every pixel on the canvas; the pan only the
    // strips that came into view (which may get a quick preview first).
    expect(after.exactPixels - first.exactPixels).toBeLessThan(
      0.5 * first.exactPixels,
    );

    // What is on screen, kept tiles and new ones alike, is the picture a
    // fresh render draws.
    const grid = sampleGrid(box.width, box.height, 16);
    const shown = await presentedPixels(page, 'mandelbrot', grid);
    const fresh = await samplePixels(page, 'mandelbrot', grid);
    expect(fractionMatching(shown, fresh, 8)).toBeGreaterThan(0.99);
  });

  test('zooming in shows the magnified picture, never a preview', async ({
    page,
  }) => {
    await page.goto(DEEP);
    await waitForRender(page, 'mandelbrot');
    await collapseProbe(page, 'mandelbrot');
    await waitForRender(page, 'mandelbrot');
    const box = await paneBox(page, 'mandelbrot');
    await page.mouse.move(
      Math.round(box.x + box.width * 0.4),
      Math.round(box.y + box.height * 0.6),
    );
    const before = await tileStats(page, 'mandelbrot');
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -100);
    await page.waitForTimeout(300);
    await waitForRender(page, 'mandelbrot');
    const zoomed = await tileStats(page, 'mandelbrot');
    expect(zoomed.previewTiles).toBe(before.previewTiles);
    expect(zoomed.exactTiles).toBeGreaterThan(before.exactTiles);
    const grid = sampleGrid(box.width, box.height, 16);
    const shown = await presentedPixels(page, 'mandelbrot', grid);
    const fresh = await samplePixels(page, 'mandelbrot', grid);
    expect(fractionMatching(shown, fresh, 8)).toBeGreaterThan(0.99);

    // Zooming back out to where it started finds that level's tiles.
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(300);
    await waitForRender(page, 'mandelbrot');
    const back = await tileStats(page, 'mandelbrot');
    expect(back.exactTiles).toBe(zoomed.exactTiles);
    expect(
      fractionMatching(
        await presentedPixels(page, 'mandelbrot', grid),
        await samplePixels(page, 'mandelbrot', grid),
        8,
      ),
    ).toBeGreaterThan(0.99);

    // Zooming out further reveals edges, which are filled (by cached
    // preview tiles or new ones) and then drawn in full.
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(300);
    await waitForRender(page, 'mandelbrot');
    const out = await tileStats(page, 'mandelbrot');
    expect(out.exactTiles).toBeGreaterThan(back.exactTiles);
    expect(
      fractionMatching(
        await presentedPixels(page, 'mandelbrot', grid),
        await samplePixels(page, 'mandelbrot', grid),
        8,
      ),
    ).toBeGreaterThan(0.99);
  });

  test('panning back shows the cached tiles without drawing them again', async ({
    page,
  }) => {
    await page.goto(DEEP);
    await waitForRender(page, 'mandelbrot');
    await collapseProbe(page, 'mandelbrot');
    await waitForRender(page, 'mandelbrot');
    const box = await paneBox(page, 'mandelbrot');
    const start = {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
    };
    const drag = async (dx: number) => {
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x + dx, start.y, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(300);
      await waitForRender(page, 'mandelbrot');
    };
    await drag(-300);
    const away = await tileStats(page, 'mandelbrot');
    await drag(300);
    const back = await tileStats(page, 'mandelbrot');
    expect(back.exactPixels).toBe(away.exactPixels);
  });
});
