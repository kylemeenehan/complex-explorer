import { describe, expect, it } from 'vitest';
import { BigFloat, bigComplex } from '../math/bigfloat';
import { latticeFor, makeView } from '../math/viewport';
import {
  APRON,
  Coverage,
  entryDone,
  finishPart,
  localRange,
  neededRect,
  requireRect,
  sameStyle,
  slotRect,
  splitRect,
  subtractRect,
  TILE,
  TileStore,
  tilesMeeting,
  visibleTiles,
  type Entry,
  type Style,
} from './tile-cache';

const style: Style = {
  kind: 'mandelbrot',
  c: bigComplex(0, 0),
  bailout: 256,
  palette: 'classic',
  density: 1,
  offset: 0,
  smooth: true,
  interior: [0, 0, 0],
};
const size = { width: 640, height: 400 };
const lattice = latticeFor(makeView(-0.5, 0, 1.25), size);

describe('sameStyle', () => {
  it('ignores c for the Mandelbrot set but not for Julia sets', () => {
    expect(sameStyle(style, { ...style, c: bigComplex(0.3, 0.1) })).toBe(true);
    const julia = { ...style, kind: 'julia' as const };
    expect(sameStyle(julia, { ...julia })).toBe(true);
    expect(sameStyle(julia, { ...julia, c: bigComplex(0.3, 0.1) })).toBe(false);
  });

  it('tells colourings apart', () => {
    expect(sameStyle(style, { ...style, density: 2 })).toBe(false);
    expect(sameStyle(style, { ...style, interior: [0, 0, 0.1] })).toBe(false);
    expect(sameStyle(style, { ...style, smooth: false })).toBe(false);
  });
});

describe('TileStore', () => {
  it('lays slots out in layers', () => {
    const store = new TileStore(TILE, 100);
    expect(store.perRow).toBe(8);
    expect(store.layerSide).toBe(8 * (TILE + 2 * APRON));
    expect(store.layers).toBe(2);
    expect(store.slotOrigin(0)).toEqual({ layer: 0, x: 0, y: 0 });
    expect(store.slotOrigin(9)).toEqual({ layer: 0, x: 130, y: 130 });
    expect(store.slotOrigin(64)).toEqual({ layer: 1, x: 0, y: 0 });
  });

  it('keeps at most maxLayers layers', () => {
    const store = new TileStore(TILE, 1000, 1040, 3);
    expect(store.layers).toBe(3);
    expect(store.capacity).toBe(192);
  });

  it('reuses an entry, and evicts by rank then least recently shown', () => {
    const store = new TileStore(TILE, 3);
    const grid = store.addGrid(lattice, style);
    const keepAll = () => null;
    const a = store.obtain(grid, 0, 0, keepAll)!;
    expect(a.fresh).toBe(true);
    expect(store.obtain(grid, 0, 0, keepAll)).toEqual({
      entry: a.entry,
      fresh: false,
    });
    store.now = 1;
    const b = store.obtain(grid, 1, 0, keepAll)!.entry;
    store.now = 2;
    const c = store.obtain(grid, 2, 0, keepAll)!.entry;
    // Full, and everything is protected.
    expect(store.obtain(grid, 3, 0, keepAll)).toBeNull();
    // Same rank: the least recently shown (a) goes.
    const d = store.obtain(grid, 3, 0, () => 1)!;
    expect(d.fresh).toBe(true);
    expect(d.entry.slot).toBe(a.entry.slot);
    expect(store.get(grid, 0, 0)).toBeUndefined();
    // A lower rank goes first, however recently shown.
    const rank = (e: Entry) => (e === c ? 0 : e === d.entry ? null : 1);
    const e = store.obtain(grid, 4, 0, rank)!;
    expect(e.entry.slot).toBe(c.slot);
    expect(store.get(grid, 1, 0)).toBe(b);
  });

  it('prunes empty grids except those kept', () => {
    const store = new TileStore(TILE, 4);
    const a = store.addGrid(lattice, style);
    const b = store.addGrid(lattice, style);
    const c = store.addGrid(lattice, style);
    store.obtain(c, 0, 0, () => null);
    store.prune([a]);
    expect(store.grids()).toEqual([a, c]);
    expect(a.id).not.toBe(b.id);
  });

  it('draws what is needed, adds to it, and redraws it all for a new limit', () => {
    const store = new TileStore(TILE, 4);
    const grid = store.addGrid(lattice, style);
    const { entry } = store.obtain(grid, 0, 0, () => null)!;
    const left = { x: 0, y: 0, width: 50, height: 130 };
    expect(entryDone(entry, 500, left)).toBe(false);
    requireRect(entry, left, 500);
    expect(entry.remaining).toEqual([left]);
    finishPart(entry);
    expect(entry.complete).toEqual(left);
    expect(entryDone(entry, 500, left)).toBe(true);
    // More of the tile comes into view: only the new part is drawn.
    const wider = { x: 0, y: 0, width: 90, height: 130 };
    expect(entryDone(entry, 500, wider)).toBe(false);
    requireRect(entry, wider, 500);
    expect(entry.remaining).toEqual([{ x: 50, y: 0, width: 40, height: 130 }]);
    finishPart(entry);
    expect(entry.complete).toEqual(wider);
    // A new limit draws everything shown so far again, keeping it meanwhile.
    requireRect(entry, left, 600);
    expect(entry.remaining).toEqual([wider]);
    expect(entry.complete).toEqual(wider);
    // So does invalidate.
    finishPart(entry);
    store.invalidate();
    expect(entryDone(entry, 600, left)).toBe(false);
    requireRect(entry, left, 600);
    expect(entry.remaining).toEqual([wider]);
  });
});

describe('rects', () => {
  it('subtracts a contained rect as up to four parts', () => {
    const outer = { x: 0, y: 0, width: 10, height: 10 };
    const parts = subtractRect(outer, { x: 2, y: 3, width: 4, height: 5 });
    expect(parts).toHaveLength(4);
    expect(parts.reduce((s, r) => s + r.width * r.height, 0)).toBe(100 - 20);
    expect(subtractRect(outer, outer)).toEqual([]);
    expect(subtractRect(outer, { x: 0, y: 0, width: 10, height: 4 })).toEqual([
      { x: 0, y: 4, width: 10, height: 6 },
    ]);
  });

  it('finds the texels of a tile meeting the canvas, with aprons', () => {
    const canvas = { x: 0, y: 0, width: 300, height: 200 };
    // A tile fully on the canvas needs its whole slot.
    const p = { scale: 1, x: 0, y: 0 };
    expect(neededRect(p, TILE, 0, 0, canvas)).toEqual(slotRect(TILE));
    // Tile 2 spans x 256…383: 44 columns meet the canvas.
    const right = neededRect(p, TILE, 2, 0, canvas)!;
    expect(right).toEqual({ x: 0, y: 0, width: 46, height: 130 });
    expect(localRange(right, TILE)).toEqual({ x0: 0, x1: 44, y0: 0, y1: 128 });
    // Row 1 spans y 128…255: its top 72 rows meet the canvas. They are the
    // highest rows of the slot.
    const below = neededRect(p, TILE, 0, 1, canvas)!;
    expect(below).toEqual({ x: 0, y: 56, width: 130, height: 74 });
    expect(localRange(below, TILE)).toEqual({ x0: 0, x1: 128, y0: 0, y1: 72 });
    // A whole slot shows its whole tile.
    expect(localRange(slotRect(TILE), TILE)).toEqual({
      x0: 0,
      x1: TILE,
      y0: 0,
      y1: TILE,
    });
    expect(neededRect(p, TILE, 3, 0, canvas)).toBeNull();
    // A preview grid, 8 canvas px per texel: texels are rounded outwards.
    const q = { scale: 8, x: -4, y: 0 };
    expect(neededRect(q, 32, 0, 0, canvas)).toEqual({
      x: 0,
      y: 7,
      width: 32 + 2,
      height: 25 + 2,
    });
  });
});

describe('visibleTiles', () => {
  it('finds the tiles meeting the canvas, centre first', () => {
    const tiles = visibleTiles({ x: -320, y: -200 }, size, TILE);
    // x: −320…319 → tiles −3…2; y: −200…199 → tiles −2…1.
    expect(tiles).toHaveLength(6 * 4);
    expect(Math.min(...tiles.map((t) => t.tx))).toBe(-3);
    expect(Math.max(...tiles.map((t) => t.tx))).toBe(2);
    expect(Math.min(...tiles.map((t) => t.ty))).toBe(-2);
    expect(Math.max(...tiles.map((t) => t.ty))).toBe(1);
    const first = tiles[0];
    expect([-1, 0]).toContain(first.tx);
    expect([-1, 0]).toContain(first.ty);
  });

  it('needs only the new column after a pan by a few pixels', () => {
    const before = visibleTiles({ x: 0, y: 0 }, size, TILE);
    const after = visibleTiles({ x: 10, y: 0 }, size, TILE);
    const key = (t: { tx: number; ty: number }) => `${t.tx},${t.ty}`;
    const had = new Set(before.map(key));
    expect(after.filter((t) => !had.has(key(t)))).toEqual([
      expect.objectContaining({ tx: 5 }),
      expect.objectContaining({ tx: 5 }),
      expect.objectContaining({ tx: 5 }),
      expect.objectContaining({ tx: 5 }),
    ]);
  });
});

describe('tilesMeeting', () => {
  it('maps canvas rects to the tiles of a scaled grid', () => {
    // Texels 8 px wide, world origin at canvas (100, 50).
    const p = { scale: 8, x: 100, y: 50 };
    const tiles = tilesMeeting(
      p,
      32,
      [{ x: 0, y: 0, width: 32, height: 32 }],
      size,
    );
    expect(tiles).toEqual([
      { tx: -1, ty: -1, area: { x: 0, y: 0, width: 32, height: 32 } },
    ]);
    // A rect ending exactly on a tile boundary doesn't reach the next tile.
    const edge = tilesMeeting(
      p,
      32,
      [{ x: 100, y: 50, width: 256, height: 256 }],
      size,
    );
    expect(edge.map(({ tx, ty }) => ({ tx, ty }))).toEqual([{ tx: 0, ty: 0 }]);
  });
});

describe('Coverage', () => {
  it('counts a cell covered when one grid covers all of it', () => {
    const cov = new Coverage({ width: 100, height: 70 }, 32);
    expect(cov.cols).toBe(4);
    expect(cov.rows).toBe(3);
    // Two tiles of one grid meeting mid-cell cover the cells across the join.
    cov.add(-10, -10, 50, 40);
    cov.add(50, -10, 120, 40);
    cov.endGrid();
    for (let c = 0; c < 4; c++) expect(cov.covered(c, 0)).toBe(true);
    expect(cov.covered(0, 1)).toBe(false);
    // Uncovered cells are clipped to the canvas.
    const rects = cov.uncovered();
    expect(rects).toHaveLength(8);
    expect(rects[rects.length - 1]).toEqual({
      x: 96,
      y: 64,
      width: 4,
      height: 6,
    });
  });

  it('does not add up halves from different grids', () => {
    const cov = new Coverage({ width: 64, height: 64 }, 32);
    cov.add(0, 0, 16, 64);
    cov.endGrid();
    cov.add(16, 0, 64, 64);
    cov.endGrid();
    expect(cov.covered(0, 0)).toBe(false);
    expect(cov.covered(1, 0)).toBe(true);
  });
});

describe('splitRect', () => {
  it('quarters a slot until the parts fit, covering it exactly', () => {
    const slot = { x: 0, y: 0, width: 130, height: 130 };
    expect(splitRect(slot, 128)).toEqual([slot]);
    const parts = splitRect(slot, 64);
    expect(parts).toHaveLength(4);
    expect(parts.reduce((s, r) => s + r.width * r.height, 0)).toBe(130 * 130);
    expect(Math.max(...parts.map((r) => r.width))).toBe(65);
  });
});

describe('grid ids', () => {
  it('are unique across stores', () => {
    const a = new TileStore(TILE, 2).addGrid(lattice, style);
    const b = new TileStore(32, 2).addGrid(
      { anchor: lattice.anchor, ps: lattice.ps.mul(BigFloat.fromNumber(4)) },
      style,
    );
    expect(a.id).not.toBe(b.id);
  });
});
