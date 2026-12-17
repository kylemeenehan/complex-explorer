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

  it('halves the estimate once for a batch first seen overdue', () => {
    const t = new ThroughputEstimator();
    const start = t.get('perturb');
    const stuck = batch(0);
    t.issued(stuck);
    t.frame(410, stuck, false);
    t.frame(1100, stuck, false);
    expect(t.get('perturb')).toBeCloseTo(start / 2);
  });

  it('cuts in proportion when a batch turns out to have taken far longer', () => {
    // WebKit: the frame after a 1 s batch starts only when it has finished.
    const t = new ThroughputEstimator();
    const start = t.get('perturb');
    const slow = batch(0);
    t.issued(slow);
    t.frame(1000, slow, true);
    expect(t.get('perturb')).toBeCloseTo(start * 0.4);
    // Never by more than 1/8 at once.
    const stuck = batch(2000);
    t.issued(stuck);
    t.frame(12_000, stuck, true);
    expect(t.get('perturb')).toBeCloseTo(start * 0.4 * 0.125);
  });

  it('ignores batches issued before the page was hidden', () => {
    // A background tab runs no frames: on return, a batch issued before
    // looks 30 s old, but that says nothing about the GPU.
    const t = new ThroughputEstimator();
    const start = t.get('perturb');
    const before = batch(0);
    t.issued(before);
    t.shown(30_000);
    t.frame(30_016, before, true);
    expect(t.get('perturb')).toBe(start);
    // Batches issued since count again.
    const after = batch(30_016);
    t.issued(after);
    t.frame(30_100, after, true);
    expect(t.get('perturb')).toBeCloseTo(start * 1.1);
  });

  /**
   * Closed loop: each frame issues one full settled batch (24 ms at the
   * current estimate) to a GPU of the given true throughput, and the
   * estimator sees what `tick` passes it. Returns the estimate and the
   * longest frame over the second half of the run.
   */
  function simulate(gpu: number, browser: 'chrome' | 'webkit', frames = 600) {
    const t = new ThroughputEstimator();
    const queue: { b: BatchInfo; doneAt: number }[] = [];
    let now = 0;
    let gpuFreeAt = 0;
    let worstFrame = 0;
    let worstEstimate = 0;
    const FENCE_LAG = 60;
    for (let i = 0; i < frames; i++) {
      // tick(): the oldest outstanding batch, then retire what is seen finished.
      const oldest = queue[0]?.b ?? null;
      const lag = browser === 'chrome' ? FENCE_LAG : 0;
      while (queue.length > 0 && queue[0].doneAt + lag <= now) queue.shift();
      t.frame(now, oldest, true);
      if (queue.length < 8) {
        const work = 24 * t.get('perturb');
        const b: BatchInfo = {
          mode: 'perturb',
          work,
          estimateMs: 24,
          budgetMs: 24,
          issuedAt: now,
        };
        t.issued(b);
        gpuFreeAt = Math.max(gpuFreeAt, now) + work / gpu;
        queue.push({ b, doneAt: gpuFreeAt });
      }
      // Chrome runs frames at display rate; WebKit waits for the GPU.
      const next =
        browser === 'chrome' ? now + 16 : Math.max(now + 16, gpuFreeAt);
      if (i > frames / 2) {
        worstFrame = Math.max(worstFrame, next - now);
        worstEstimate = Math.max(worstEstimate, t.get('perturb'));
      }
      now = next;
    }
    return { worstFrame, worstEstimate };
  }

  it('stays bounded when every frame waits for the GPU (WebKit)', () => {
    for (const gpu of [1e5, 2e6, 1e8]) {
      const { worstFrame, worstEstimate } = simulate(gpu, 'webkit');
      // Each frame's work settles near TARGET_LATENCY_MS (150 ms). Judging
      // only by batches still pending, the estimate hit MAX_THROUGHPUT.
      expect(worstFrame).toBeLessThan(250);
      expect(worstEstimate).toBeLessThan(10 * gpu);
    }
  });

  it('keeps work queued without running away when fences lag (Chrome)', () => {
    for (const gpu of [1e5, 2e6, 1e8]) {
      const { worstFrame, worstEstimate } = simulate(gpu, 'chrome');
      // As before the WebKit fix: ~3× the GPU's speed keeps work queued.
      expect(worstFrame).toBe(16);
      expect(worstEstimate).toBeLessThan(4 * gpu);
    }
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
