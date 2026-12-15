import { describe, expect, it } from 'vitest';
import {
  makeTiles,
  stableMaxIter,
  ThroughputEstimator,
  tileSide,
  type BatchInfo,
} from './FractalRenderer';

describe('stableMaxIter', () => {
  it('keeps the previous limit for small changes and follows big ones', () => {
    expect(stableMaxIter(null, 17_443)).toBe(17_443);
    expect(stableMaxIter(20_792, 17_443)).toBe(20_792);
    expect(stableMaxIter(20_792, 25_000)).toBe(20_792);
    expect(stableMaxIter(20_792, 30_000)).toBe(30_000);
    expect(stableMaxIter(20_792, 10_000)).toBe(10_000);
  });
});

describe('tiles', () => {
  it('picks the largest tile that fits the draw budget', () => {
    expect(tileSide(0)).toBe(256);
    // 6 ms per draw: 64² pixels at 1e-3 ms each is 4.1 ms, 128² is 16 ms.
    expect(tileSide(1e-3)).toBe(64);
    // Even the smallest tile is over budget: use it anyway.
    expect(tileSide(1)).toBe(16);
    // A smaller budget (a frame's, while the view moves) gives smaller tiles.
    expect(tileSide(1e-3, 1)).toBe(16);
    expect(tileSide(1e-5, 1)).toBe(256);
  });

  it('covers an area exactly, nearest the centre first', () => {
    const area = { x: 0, y: 0, width: 300, height: 200 };
    const tiles = makeTiles(area, 64);
    const covered = tiles.reduce((sum, t) => sum + t.width * t.height, 0);
    expect(covered).toBe(300 * 200);
    for (const t of tiles) {
      expect(t.width).toBeLessThanOrEqual(64);
      expect(t.height).toBeLessThanOrEqual(64);
      expect(t.x + t.width).toBeLessThanOrEqual(300);
      expect(t.y + t.height).toBeLessThanOrEqual(200);
    }
    const centre = tiles[0];
    expect(centre.x).toBeLessThanOrEqual(150);
    expect(centre.x + centre.width).toBeGreaterThanOrEqual(150);
  });

  it('splits a tile within its own bounds', () => {
    const tile = { x: 256, y: 512, width: 256, height: 100 };
    const parts = makeTiles(tile, 32, 0, 0);
    expect(parts.reduce((s, t) => s + t.width * t.height, 0)).toBe(25600);
    expect(Math.min(...parts.map((t) => t.x))).toBe(256);
    expect(Math.max(...parts.map((t) => t.y + t.height))).toBe(612);
    // Ordered by distance from (0, 0).
    expect(parts[0]).toMatchObject({ x: 256, y: 512 });
  });
});

describe('ThroughputEstimator', () => {
  const batch = (issuedAt: number, estimateMs = 24): BatchInfo => ({
    mode: 'perturb',
    work: 1,
    estimateMs,
    budgetMs: 24,
    issuedAt,
  });

  it('grows while the queue keeps up and shrinks when it lags', () => {
    const t = new ThroughputEstimator();
    const start = t.get('perturb');
    const b = batch(0);
    t.issued(b);
    t.frame(50, b, true); // pending for the usual fence lag
    expect(t.get('perturb')).toBeCloseTo(start * 1.1);
    // Only one adjustment per batch.
    t.frame(60, b, true);
    expect(t.get('perturb')).toBeCloseTo(start * 1.1);

    const late = batch(100);
    t.issued(late);
    t.frame(300, late, true); // 200 ms old: behind
    expect(t.get('perturb')).toBeCloseTo(start * 1.1 * 0.8);
  });

  it('ignores batches that were not full, and schedules that do not adapt', () => {
    const t = new ThroughputEstimator();
    const start = t.get('perturb');
    const small = batch(0, 3);
    t.issued(small);
    t.frame(20, null, true);
    expect(t.get('perturb')).toBe(start);
    const full = batch(30);
    t.issued(full);
    t.frame(50, full, false);
    expect(t.get('perturb')).toBe(start);
  });

  it('halves the estimate once for a batch that is far overdue', () => {
    const t = new ThroughputEstimator();
    const start = t.get('perturb');
    const stuck = batch(0);
    t.issued(stuck);
    t.frame(1000, stuck, false);
    t.frame(1100, stuck, false);
    expect(t.get('perturb')).toBeCloseTo(start / 2);
  });

  it('keeps separate estimates per shader', () => {
    const t = new ThroughputEstimator();
    const direct = t.get('direct');
    const b = batch(0);
    t.issued(b);
    t.frame(1000, b, true);
    expect(t.get('direct')).toBe(direct);
  });
});
