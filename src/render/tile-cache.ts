/**
 * The renderer's cache of finished pixels: tiles on lattices fixed in the
 * complex plane (see Lattice in src/math/viewport.ts). Pure bookkeeping:
 * FractalRenderer owns the GPU textures the slots live in.
 *
 * - A **grid** is a lattice plus the picture style drawn on it. Panning keeps
 *   the grid, so cached tiles move by whole pixels and stay exact; only
 *   tiles that come into view need drawing. Zooming shows the grids drawn
 *   so far scaled (each tile is resampled once, straight from its slot),
 *   until a grid at the new pixel size has drawn over them.
 * - A **tile** is tile × tile world pixels, kept in a slot one pixel larger
 *   on every side (the apron), so bilinear sampling across tile edges reads
 *   real neighbours.
 * - Slots are reused least recently shown first (see TileStore.obtain).
 */
import type { BigComplex } from '../math/bigfloat';
import type { FractalKind } from '../math/iterate';
import type { Lattice, Size } from '../math/viewport';
import type { PaletteId } from './palettes';

/** World pixels per side of an exact tile. */
export const TILE = 128;
/** Texels per side of a preview tile (a preview texel covers several pixels). */
export const PREVIEW_TILE = 32;
/** Extra texels drawn around each tile, for bilinear filtering. */
export const APRON = 1;

/** Everything about a picture except its view and iteration limit. */
export type Style = {
  kind: FractalKind;
  c: BigComplex;
  bailout: number;
  palette: PaletteId;
  density: number;
  offset: number;
  smooth: boolean;
  interior: [number, number, number];
};

export function sameStyle(a: Style, b: Style): boolean {
  if (a === b) return true;
  return (
    a.kind === b.kind &&
    (a.kind === 'mandelbrot' ||
      (a.c.re.equals(b.c.re) && a.c.im.equals(b.c.im))) &&
    a.bailout === b.bailout &&
    a.palette === b.palette &&
    a.density === b.density &&
    a.offset === b.offset &&
    a.smooth === b.smooth &&
    a.interior.every((v, i) => v === b.interior[i])
  );
}

export type Grid = Lattice & {
  id: number;
  style: Style;
  /** Texels per tile side (TILE or PREVIEW_TILE). */
  tile: number;
};

export type Rect = { x: number; y: number; width: number; height: number };

export type Entry = {
  grid: Grid;
  tx: number;
  ty: number;
  slot: number;
  /**
   * The part of the slot that holds finished content (at this or an
   * earlier iteration limit), or null. Tiles are drawn only where they meet
   * the canvas, so this can be less than the whole slot.
   */
  complete: Rect | null;
  /** The iteration limit `target` is drawn with (−1: none yet). */
  maxIter: number;
  /** The part of the slot being drawn at maxIter (always ⊇ complete). */
  target: Rect | null;
  /** The parts of target still to draw. */
  remaining: Rect[];
  /** Every part drawn at maxIter so far used a BLA table. */
  allBla: boolean;
  /** When the tile was last shown (TileStore.now). */
  lastUsed: number;
};

/** The whole slot, apron included, in slot-local texels. */
export function slotRect(tile: number): Rect {
  const side = tile + 2 * APRON;
  return { x: 0, y: 0, width: side, height: side };
}

export function containsRect(outer: Rect | null, inner: Rect): boolean {
  return (
    outer !== null &&
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/** The smallest rect containing both. */
export function unionRect(a: Rect | null, b: Rect): Rect {
  if (!a) return b;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** outer minus inner (which it contains), as up to four rects. */
export function subtractRect(outer: Rect, inner: Rect): Rect[] {
  const parts: Rect[] = [];
  const ox1 = outer.x + outer.width;
  const oy1 = outer.y + outer.height;
  const ix1 = inner.x + inner.width;
  const iy1 = inner.y + inner.height;
  // Full-width bands below and above, then the sides between them.
  if (inner.y > outer.y) {
    parts.push({
      x: outer.x,
      y: outer.y,
      width: outer.width,
      height: inner.y - outer.y,
    });
  }
  if (oy1 > iy1) {
    parts.push({ x: outer.x, y: iy1, width: outer.width, height: oy1 - iy1 });
  }
  if (inner.x > outer.x) {
    parts.push({
      x: outer.x,
      y: inner.y,
      width: inner.x - outer.x,
      height: inner.height,
    });
  }
  if (ox1 > ix1) {
    parts.push({ x: ix1, y: inner.y, width: ox1 - ix1, height: inner.height });
  }
  return parts;
}

/**
 * Slot layout: texel column APRON + lx holds the tile's local x = lx, and
 * as the tile is stored upright, local y = ly is in row APRON + tile − 1 − ly.
 */

/**
 * The part of a tile's slot to draw for a canvas area (canvas pixels, y
 * down) when the grid is placed at (scale, x, y) on the canvas (see
 * latticePlacement): the texels that meet the area, and one more on each
 * side for bilinear filtering. Null if the tile misses the area.
 */
export function neededRect(
  placement: { scale: number; x: number; y: number },
  tile: number,
  tx: number,
  ty: number,
  area: Rect,
): Rect | null {
  const { scale } = placement;
  const local = (canvas: number, offset: number, t: number) =>
    (canvas - offset) / scale - t * tile;
  const lx0 = Math.max(0, Math.floor(local(area.x, placement.x, tx)));
  const lx1 = Math.min(
    tile,
    Math.ceil(local(area.x + area.width, placement.x, tx)),
  );
  const ly0 = Math.max(0, Math.floor(local(area.y, placement.y, ty)));
  const ly1 = Math.min(
    tile,
    Math.ceil(local(area.y + area.height, placement.y, ty)),
  );
  if (lx1 <= lx0 || ly1 <= ly0) return null;
  // Columns APRON + lx0 … APRON + lx1 − 1 and rows APRON + tile − ly1 …
  // APRON + tile − 1 − ly0, widened by the apron.
  return {
    x: lx0,
    y: tile - ly1,
    width: lx1 - lx0 + 2 * APRON,
    height: ly1 - ly0 + 2 * APRON,
  };
}

/**
 * The tile-local texels (x right, y down) that a slot rect of drawn texels
 * shows fully opaque: [x0, x1) × [y0, y1). With bilinear filtering, a texel
 * at the edge of what is drawn blends with undrawn (transparent) ones, so
 * only texels with drawn neighbours count: for a rect from neededRect,
 * exactly the texels that met the area (the aprons are only for filtering).
 */
export function localRange(rect: Rect, tile: number) {
  return {
    x0: Math.max(0, rect.x + 1 - APRON),
    x1: Math.min(tile, rect.x + rect.width - 1 - APRON),
    y0: Math.max(0, APRON + tile + 1 - rect.y - rect.height),
    y1: Math.min(tile, APRON + tile - 1 - rect.y),
  };
}

/** Is the entry drawn at this iteration limit wherever `need` says? */
export function entryDone(entry: Entry, maxIter: number, need: Rect): boolean {
  return (
    entry.maxIter === maxIter &&
    entry.remaining.length === 0 &&
    containsRect(entry.target, need)
  );
}

/**
 * Get an entry ready to draw `need` at maxIter. A new limit draws everything
 * shown so far again; otherwise only what isn't drawn yet is added.
 */
export function requireRect(entry: Entry, need: Rect, maxIter: number) {
  if (entry.maxIter !== maxIter) {
    entry.maxIter = maxIter;
    entry.target = unionRect(entry.complete, need);
    entry.remaining = [entry.target];
    entry.allBla = true;
  } else if (!containsRect(entry.target, need)) {
    const grown = unionRect(entry.target, need);
    if (entry.target) {
      entry.remaining.push(...subtractRect(grown, entry.target));
    } else {
      entry.remaining.push(grown);
    }
    entry.target = grown;
  }
}

/** Record that the first remaining part has been drawn. */
export function finishPart(entry: Entry) {
  entry.remaining.shift();
  if (entry.remaining.length === 0) entry.complete = entry.target;
}

/**
 * How eagerly an entry may be evicted: lower ranks go first, null never.
 */
export type EvictionRank = (entry: Entry) => number | null;

const key = (tx: number, ty: number) => `${tx},${ty}`;

/** Grid ids are unique across stores. */
let nextGridId = 1;

export class TileStore {
  readonly tile: number;
  readonly capacity: number;
  /** Slots per row of a layer, and per layer. */
  readonly perRow: number;
  readonly perLayer: number;
  readonly layers: number;
  /** Texels per side of a layer. */
  readonly layerSide: number;
  /** Advanced by the caller once per presented frame. */
  now = 0;
  private free: number[] = [];
  private readonly byGrid = new Map<Grid, Map<string, Entry>>();

  /**
   * Room for at least `capacity` tiles in layers no larger than
   * maxLayerSide texels, with at most maxLayers layers.
   */
  constructor(
    tile: number,
    capacity: number,
    maxLayerSide = 1040,
    maxLayers = 256,
  ) {
    this.tile = tile;
    const side = tile + 2 * APRON;
    this.perRow = Math.max(1, Math.floor(maxLayerSide / side));
    this.layerSide = this.perRow * side;
    this.perLayer = this.perRow * this.perRow;
    this.layers = Math.max(
      1,
      Math.min(maxLayers, Math.ceil(capacity / this.perLayer)),
    );
    this.capacity = Math.min(capacity, this.layers * this.perLayer);
    this.clear();
  }

  /** Where a slot is: its layer and its lower-left texel in that layer. */
  slotOrigin(slot: number): { layer: number; x: number; y: number } {
    const side = this.tile + 2 * APRON;
    const layer = Math.floor(slot / this.perLayer);
    const i = slot % this.perLayer;
    return {
      layer,
      x: (i % this.perRow) * side,
      y: Math.floor(i / this.perRow) * side,
    };
  }

  grids(): Grid[] {
    return [...this.byGrid.keys()];
  }

  /** Start a grid (it is dropped by prune() while it holds no tiles). */
  addGrid(lattice: Lattice, style: Style): Grid {
    const grid: Grid = { ...lattice, style, tile: this.tile, id: nextGridId++ };
    this.byGrid.set(grid, new Map());
    return grid;
  }

  get(grid: Grid, tx: number, ty: number): Entry | undefined {
    return this.byGrid.get(grid)?.get(key(tx, ty));
  }

  entries(grid: Grid): Iterable<Entry> {
    return this.byGrid.get(grid)?.values() ?? [];
  }

  *allEntries(): Iterable<Entry> {
    for (const tiles of this.byGrid.values()) yield* tiles.values();
  }

  get size(): number {
    return this.capacity - this.free.length;
  }

  /**
   * The entry for a tile, giving it a slot if it has none. When every slot
   * is taken, the entry with the lowest rank goes (least recently shown
   * first among equals); null if every entry is protected. A new entry's
   * slot holds whatever was there before: the caller clears it.
   */
  obtain(
    grid: Grid,
    tx: number,
    ty: number,
    rank: EvictionRank,
  ): { entry: Entry; fresh: boolean } | null {
    const tiles = this.byGrid.get(grid);
    if (!tiles) throw new Error('Unknown grid');
    const existing = tiles.get(key(tx, ty));
    if (existing) return { entry: existing, fresh: false };
    let slot = this.free.pop();
    if (slot === undefined) {
      let victim: Entry | null = null;
      let best = Infinity;
      for (const e of this.allEntries()) {
        const r = rank(e);
        if (r === null) continue;
        if (
          r < best ||
          (r === best && victim !== null && e.lastUsed < victim.lastUsed)
        ) {
          victim = e;
          best = r;
        }
      }
      if (!victim) return null;
      this.byGrid.get(victim.grid)!.delete(key(victim.tx, victim.ty));
      slot = victim.slot;
    }
    const entry: Entry = {
      grid,
      tx,
      ty,
      slot,
      complete: null,
      maxIter: -1,
      target: null,
      remaining: [],
      allBla: true,
      lastUsed: this.now,
    };
    tiles.set(key(tx, ty), entry);
    return { entry, fresh: true };
  }

  /** Draw every tile again (keeping what they show until then). */
  invalidate() {
    for (const e of this.allEntries()) {
      e.maxIter = -1;
      e.target = null;
      e.remaining = [];
    }
  }

  /** Drop grids that hold no tiles, except those in `keep`. */
  prune(keep: (Grid | null)[]) {
    for (const [grid, tiles] of this.byGrid) {
      if (tiles.size === 0 && !keep.includes(grid)) this.byGrid.delete(grid);
    }
  }

  clear() {
    this.byGrid.clear();
    this.free = [];
    for (let i = this.capacity - 1; i >= 0; i--) this.free.push(i);
  }
}

/**
 * The tiles of a grid that meet the canvas, nearest the centre first, when
 * the canvas's top-left corner is at world pixel `origin` (scale 1).
 */
export function visibleTiles(
  origin: { x: number; y: number },
  size: Size,
  tile: number,
): { tx: number; ty: number }[] {
  const tiles: { tx: number; ty: number; d: number }[] = [];
  const cx = origin.x + size.width / 2;
  const cy = origin.y + size.height / 2;
  const x1 = Math.floor((origin.x + size.width - 1) / tile);
  const y1 = Math.floor((origin.y + size.height - 1) / tile);
  for (let ty = Math.floor(origin.y / tile); ty <= y1; ty++) {
    for (let tx = Math.floor(origin.x / tile); tx <= x1; tx++) {
      const d = Math.hypot((tx + 0.5) * tile - cx, (ty + 0.5) * tile - cy);
      tiles.push({ tx, ty, d });
    }
  }
  tiles.sort((a, b) => a.d - b.d);
  return tiles.map(({ tx, ty }) => ({ tx, ty }));
}

/**
 * The tiles of a grid placed at (scale, x, y) on the canvas (see
 * latticePlacement) that meet any of `rects` (canvas pixels), nearest the
 * canvas centre first, each with the bounding box of the rects it meets.
 */
export function tilesMeeting(
  placement: { scale: number; x: number; y: number },
  tile: number,
  rects: Rect[],
  size: Size,
): { tx: number; ty: number; area: Rect }[] {
  const span = tile * placement.scale;
  const found = new Map<
    string,
    { tx: number; ty: number; d: number; area: Rect }
  >();
  const eps = 1e-6;
  for (const r of rects) {
    const tx0 = Math.floor((r.x - placement.x) / span + eps);
    const tx1 = Math.floor((r.x + r.width - placement.x) / span - eps);
    const ty0 = Math.floor((r.y - placement.y) / span + eps);
    const ty1 = Math.floor((r.y + r.height - placement.y) / span - eps);
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        const k = key(tx, ty);
        const seen = found.get(k);
        if (seen) {
          seen.area = unionRect(seen.area, r);
          continue;
        }
        const d = Math.hypot(
          placement.x + (tx + 0.5) * span - size.width / 2,
          placement.y + (ty + 0.5) * span - size.height / 2,
        );
        found.set(k, { tx, ty, d, area: r });
      }
    }
  }
  return [...found.values()]
    .sort((a, b) => a.d - b.d)
    .map(({ tx, ty, area }) => ({ tx, ty, area }));
}

/**
 * Which parts of the canvas something can be shown on, in square cells
 * (clipped to the canvas at its edges). Tiles are added one grid at a
 * time: a cell counts as covered when the tiles of a single grid cover all
 * of it. (Tiles of one grid never overlap, so their areas add up; across
 * grids they might, and two half-covering grids count as not covering.)
 */
export class Coverage {
  readonly cols: number;
  readonly rows: number;
  private readonly bits: Uint8Array;
  private readonly area: Float64Array;
  private readonly cellArea: Float64Array;
  private readonly size: Size;
  private readonly cell: number;

  constructor(size: Size, cell = 32) {
    this.size = size;
    this.cell = cell;
    this.cols = Math.ceil(size.width / cell);
    this.rows = Math.ceil(size.height / cell);
    const n = this.cols * this.rows;
    this.bits = new Uint8Array(n);
    this.area = new Float64Array(n);
    this.cellArea = new Float64Array(n);
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        this.cellArea[r * this.cols + c] =
          Math.min(cell, size.width - c * cell) *
          Math.min(cell, size.height - r * cell);
      }
    }
  }

  /** Add a tile (canvas pixels) of the grid being counted. */
  add(x0: number, y0: number, x1: number, y1: number) {
    const { cell, size, cols } = this;
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    x1 = Math.min(size.width, x1);
    y1 = Math.min(size.height, y1);
    if (x1 <= x0 || y1 <= y0) return;
    const c1 = Math.ceil(x1 / cell);
    const r1 = Math.ceil(y1 / cell);
    for (let r = Math.floor(y0 / cell); r < r1; r++) {
      const h = Math.min(y1, (r + 1) * cell) - Math.max(y0, r * cell);
      for (let c = Math.floor(x0 / cell); c < c1; c++) {
        const w = Math.min(x1, (c + 1) * cell) - Math.max(x0, c * cell);
        this.area[r * cols + c] += w * h;
      }
    }
  }

  /** Finish a grid: the cells its tiles cover entirely count as covered. */
  endGrid() {
    for (let i = 0; i < this.area.length; i++) {
      if (this.area[i] >= this.cellArea[i] * (1 - 1e-6)) this.bits[i] = 1;
    }
    this.area.fill(0);
  }

  covered(col: number, row: number): boolean {
    return this.bits[row * this.cols + col] === 1;
  }

  /** The uncovered cells, as canvas rects. */
  uncovered(): Rect[] {
    const rects: Rect[] = [];
    const { cell, size } = this;
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        if (this.covered(c, r)) continue;
        const x = c * cell;
        const y = r * cell;
        rects.push({
          x,
          y,
          width: Math.min(cell, size.width - x),
          height: Math.min(cell, size.height - y),
        });
      }
    }
    return rects;
  }
}

/** Split a rect into quarters until no side is longer than side + 2. */
export function splitRect(rect: Rect, side: number): Rect[] {
  if (rect.width <= side + 2 && rect.height <= side + 2) return [rect];
  const w = Math.ceil(rect.width / 2);
  const h = Math.ceil(rect.height / 2);
  const parts: Rect[] = [];
  for (const [x, width] of [
    [rect.x, w],
    [rect.x + w, rect.width - w],
  ]) {
    for (const [y, height] of [
      [rect.y, h],
      [rect.y + h, rect.height - h],
    ]) {
      if (width > 0 && height > 0) parts.push({ x, y, width, height });
    }
  }
  return parts;
}
