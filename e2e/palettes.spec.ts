/**
 * Two-colour palettes: one colour for points in the set, another for points
 * that escape, with no bands from the iteration count.
 */
import { expect, test } from '@playwright/test';
import {
  fractionMatching,
  paneBox,
  samplePixels,
  urlParam,
  waitForRender,
} from './helpers';

const VIEW = { re: -0.5, im: 0, r: 1.5 };
/** Well inside the main cardioid and the period-2 bulb. */
const INSIDE = [
  { re: -0.1, im: 0 },
  { re: -0.1, im: 0.3 },
  { re: -1, im: 0 },
];
/** Escaping points, some near the set and some far from it. */
const OUTSIDE = [
  { re: 0.6, im: 0 },
  { re: 0.5, im: 0.8 },
  { re: -1.5, im: 0.9 },
  { re: -0.75, im: 0.3 },
];

type Rgb = [number, number, number];

function toPixel(
  size: { width: number; height: number },
  z: { re: number; im: number },
) {
  const ps = (2 * VIEW.r) / Math.min(size.width, size.height);
  return {
    x: Math.round(size.width / 2 + (z.re - VIEW.re) / ps),
    y: Math.round(size.height / 2 - (z.im - VIEW.im) / ps),
  };
}

test.describe('two-colour palettes', () => {
  test.use({ viewport: { width: 480, height: 360 } });

  for (const [pal, inside, outside] of [
    ['navy-white', [6, 6, 69], [255, 255, 255]],
    ['black-blue', [0, 0, 0], [28, 70, 192]],
  ] as [string, Rgb, Rgb][]) {
    test(`${pal} colours only by membership`, async ({ page }) => {
      await page.goto(
        `/mandelbrot?m=${VIEW.re},${VIEW.im},${VIEW.r}&pal=${pal}&orbit=0`,
      );
      await waitForRender(page, 'mandelbrot');
      const box = await paneBox(page, 'mandelbrot');
      const sample = (zs: typeof INSIDE) =>
        samplePixels(
          page,
          'mandelbrot',
          zs.map((z) => toPixel(box, z)),
        );
      const inPx = await sample(INSIDE);
      const outPx = await sample(OUTSIDE);
      expect(
        fractionMatching(
          inPx,
          INSIDE.map(() => inside),
          2,
        ),
      ).toBe(1);
      expect(
        fractionMatching(
          outPx,
          OUTSIDE.map(() => outside),
          2,
        ),
      ).toBe(1);
    });
  }
});

test('choosing a two-colour palette disables the banding controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/mandelbrot');
  if (!(await page.getByTestId('control-panel').isVisible()))
    await page.getByTestId('toggle-panel').click();
  const density = page.getByRole('slider', { name: /Colour density/ });
  await expect(density).toBeEnabled();

  await page.getByRole('combobox', { name: 'Palette' }).click();
  await page
    .getByRole('option', { name: 'Two-colour: set black, outside blue' })
    .click();
  expect(await urlParam(page, 'pal')).toBe('black-blue');
  await expect(density).toBeDisabled();
  await expect(page.getByRole('switch', { name: /Smooth/ })).toBeDisabled();
  await expect(page.getByTestId('control-panel')).toContainText(
    'show only whether a point escaped',
  );
});
