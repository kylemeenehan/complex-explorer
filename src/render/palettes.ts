/**
 * Colour palettes. Each palette is a cyclic gradient sampled into a 256-texel
 * texture; the shader looks up fract(offset + density · ν / 64), where ν is the
 * (smooth) iteration count. So with density 1, one palette cycle = 64 iterations.
 *
 * Points that never escape get the palette's `interior` colour (black unless
 * set). The two-tone palettes have a constant gradient, so they show only
 * whether a point escaped: the bands of the other palettes come from the
 * escape-time algorithm, not from the set itself.
 */

export type PaletteId =
  | 'classic'
  | 'ultra'
  | 'fire'
  | 'ocean'
  | 'grey'
  | 'zebra'
  | 'navy-white'
  | 'black-blue';

type Stop = [position: number, hex: string];

type Palette = {
  label: string;
  stops: Stop[] | 'hsv';
  /** Colour of points that never escape. Default black. */
  interior?: string;
  /** Every escaping point has the same colour: density, offset and smoothing do nothing. */
  twoTone?: boolean;
  /** Escaping points are light, so overlay lines must be dark. */
  lightOutside?: boolean;
};

export const PALETTES: Record<PaletteId, Palette> = {
  classic: { label: 'Classic rainbow', stops: 'hsv' },
  ultra: {
    label: 'Ultra',
    stops: [
      [0, '#000764'],
      [0.16, '#206bcb'],
      [0.42, '#edffff'],
      [0.6425, '#ffaa00'],
      [0.8575, '#000200'],
      [1, '#000764'],
    ],
  },
  fire: {
    label: 'Fire',
    stops: [
      [0, '#000000'],
      [0.25, '#7a0000'],
      [0.5, '#ff5a00'],
      [0.75, '#ffe066'],
      [0.9, '#ffffff'],
      [1, '#000000'],
    ],
  },
  ocean: {
    label: 'Ocean',
    stops: [
      [0, '#00111f'],
      [0.3, '#005f73'],
      [0.55, '#94d2bd'],
      [0.75, '#e9f5db'],
      [1, '#00111f'],
    ],
  },
  grey: {
    label: 'Greyscale',
    stops: [
      [0, '#000000'],
      [0.5, '#ffffff'],
      [1, '#000000'],
    ],
  },
  zebra: {
    label: 'Zebra (level sets)',
    stops: [
      [0, '#ffffff'],
      [0.499, '#ffffff'],
      [0.5, '#000000'],
      [0.999, '#000000'],
      [1, '#ffffff'],
    ],
  },
  'navy-white': {
    label: 'Two-colour: set navy, outside white',
    stops: [
      [0, '#ffffff'],
      [1, '#ffffff'],
    ],
    interior: '#060645',
    twoTone: true,
    lightOutside: true,
  },
  'black-blue': {
    label: 'Two-colour: set black, outside blue',
    stops: [
      [0, '#1c46c0'],
      [1, '#1c46c0'],
    ],
    interior: '#000000',
    twoTone: true,
  },
};

export const PALETTE_IDS = Object.keys(PALETTES) as PaletteId[];

export function isPaletteId(s: string): s is PaletteId {
  return s in PALETTES;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The colour of non-escaping points, in 0–1 for the `uInterior` uniform. */
export function paletteInterior(id: PaletteId): [number, number, number] {
  return hexToRgb(PALETTES[id].interior ?? '#000000').map((v) => v / 255) as [
    number,
    number,
    number,
  ];
}

export function isTwoTone(id: PaletteId): boolean {
  return PALETTES[id].twoTone === true;
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const f = (n: number) => {
    const k = (n + h * 6) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5) * 255, f(3) * 255, f(1) * 255];
}

export const PALETTE_SIZE = 256;

/** RGBA8 texels for a palette, PALETTE_SIZE wide. */
export function buildPalette(id: PaletteId): Uint8Array {
  const out = new Uint8Array(PALETTE_SIZE * 4);
  const { stops } = PALETTES[id];
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const t = i / PALETTE_SIZE;
    let rgb: [number, number, number];
    if (stops === 'hsv') {
      rgb = hsvToRgb(t, 1, 1);
    } else {
      let j = 0;
      while (j < stops.length - 2 && stops[j + 1][0] <= t) j++;
      const [p0, c0] = stops[j];
      const [p1, c1] = stops[j + 1];
      const u = p1 > p0 ? (t - p0) / (p1 - p0) : 0;
      const a = hexToRgb(c0);
      const b = hexToRgb(c1);
      rgb = [0, 1, 2].map((k) => a[k] + (b[k] - a[k]) * u) as typeof rgb;
    }
    out.set([...rgb.map(Math.round), 255], i * 4);
  }
  return out;
}

/**
 * CPU equivalent of the shader's palette lookup (LINEAR filtering, REPEAT
 * wrapping), for tests and tools.
 */
export function samplePalette(
  data: Uint8Array,
  t: number,
): [number, number, number] {
  const x = (t - Math.floor(t)) * PALETTE_SIZE - 0.5;
  const i0 = Math.floor(x);
  const f = x - i0;
  const a = ((i0 % PALETTE_SIZE) + PALETTE_SIZE) % PALETTE_SIZE;
  const b = (a + 1) % PALETTE_SIZE;
  return [0, 1, 2].map((k) =>
    Math.round(data[a * 4 + k] * (1 - f) + data[b * 4 + k] * f),
  ) as [number, number, number];
}
