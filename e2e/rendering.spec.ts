/**
 * The progressive renderer: recovery from a lost WebGL context, and the
 * moved picture being on screen at once while a deep view renders.
 */
import { expect, test } from '@playwright/test';
import {
  collapseProbe,
  sampleGrid,
  samplePixels,
  paneBox,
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
