import { describe, expect, it } from 'vitest';
import {
  buildPalette,
  isTwoTone,
  paletteInterior,
  PALETTE_IDS,
  PALETTE_SIZE,
  samplePalette,
} from './palettes';

describe('palettes', () => {
  it('two-colour palettes give every escaping point the same colour', () => {
    for (const [id, rgb] of [
      ['navy-white', [255, 255, 255]],
      ['black-blue', [28, 70, 192]],
    ] as const) {
      expect(isTwoTone(id)).toBe(true);
      const data = buildPalette(id);
      for (let i = 0; i < PALETTE_SIZE; i++) {
        expect([...data.slice(i * 4, i * 4 + 4)]).toEqual([...rgb, 255]);
      }
      for (const t of [0, 0.001, 0.5, 0.999, 3.7]) {
        expect(samplePalette(data, t)).toEqual(rgb);
      }
    }
  });

  it('gives the interior colour in 0–1, black by default', () => {
    expect(paletteInterior('navy-white')).toEqual([6 / 255, 6 / 255, 69 / 255]);
    expect(paletteInterior('black-blue')).toEqual([0, 0, 0]);
    for (const id of PALETTE_IDS) {
      if (!isTwoTone(id)) expect(paletteInterior(id)).toEqual([0, 0, 0]);
    }
  });
});
