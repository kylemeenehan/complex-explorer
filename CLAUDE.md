# Complex Explorer

An interactive explorer for the Mandelbrot set, Julia sets, and the relationship between them. It is aimed at maths students and lecturers. Everything renders on the GPU (WebGL2). Views can be set precisely, zoomed very deep, and shared as links.

Stack: React 19, TypeScript, Vite 8, MUI 9, react-router 7, Vitest, Playwright. Deployed on Netlify as an SPA (`netlify.toml`).

## Language

Write **British English** in UI text, docs, comments and commit messages: "maths", "colour", "centre", "behaviour", "normalise". Identifiers that must match an API keep the API's spelling (CSS `color`, MUI props).

## Commands

| Command                      | What it does                                                                                                                                                                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                   | Dev server (Vite)                                                                                                                                                                                                                                                                  |
| `pnpm test`                  | Unit tests (Vitest, `src/**/*.test.ts`)                                                                                                                                                                                                                                            |
| `pnpm test:e2e`              | Browser tests (Playwright, `e2e/`); starts Vite on port 5199 itself                                                                                                                                                                                                                |
| `pnpm typecheck`             | `tsc -b`                                                                                                                                                                                                                                                                           |
| `pnpm lint` / `pnpm format`  | ESLint / Prettier                                                                                                                                                                                                                                                                  |
| `pnpm check`                 | lint + typecheck + unit + e2e. **Run this before calling work done.**                                                                                                                                                                                                              |
| `pnpm shot <path> <out.png>` | Render an app URL to a PNG with headless Chromium, e.g. `pnpm shot "/mandelbrot?m=-0.745,0.113,0.006" shots/x.png --size 1200x800 [--element mandelbrot]`                                                                                                                          |
| `pnpm zoom-stress [path]`    | Wheel-zoom a running dev server (`BASE_URL`, default :5173) on the real GPU and report frame intervals, stale frames, reference workers and iteration limits. Flags: `--secs`, `--at x,y`, `--size`, `--angle metal\|swiftshader`, `--bla on\|off`. Use it after renderer changes. |
| `pnpm render-time [path…]`   | Load deep views (default: the Seahorse 10²⁵× and Tan Lei 10¹⁰⁰× presets) from a running dev server N times on the real GPU and report the median time to `data-render-state="done"`, with when the orbit, BLA table and suggestion arrived. Flags: `--runs`, `--size`, `--angle`.  |

- **Look at rendering changes, don't just test them.** After changing shaders, colouring, overlays or layout, run `pnpm shot` and view the PNG. `shots/` is gitignored.
- **Agent sandbox:** Vite, Playwright, `pnpm shot`, `pnpm zoom-stress` and `pnpm render-time` need to bind a local port. In the Claude Code sandbox, run them with the sandbox disabled, or set `sandbox.network.allowLocalBinding: true`.
- **pnpm version:** `node_modules` was installed with pnpm 11. If `pnpm` on PATH is older and complains about the store, use the pnpm 11 binary for `add`/`install`.
- Node 24 runs `.ts` scripts directly (`node scripts/shot.ts`), so no tsx or ts-node is needed.

## Architecture

```
src/math/        Pure maths, no DOM. Heavily unit-tested.
  bigfloat.ts      Arbitrary-precision binary floats (BigInt mantissa + exponent)
  viewport.ts      Pixel ↔ complex-plane mapping, pan, zoom-about-a-point
  iterate.ts       CPU escape time, orbits, period detection (ground truth for shaders)
  reference-orbit.ts  Arbitrary-precision reference orbits for perturbation (fixed-point BigInt)
  perturbation.ts  CPU mirror of the perturbation shader (float64, or the shader's float32/FE) + iteration-count suggestion
  bla.ts           Bilinear approximation tables for perturbation: build, layout, step lookup
src/render/      WebGL2
  FractalRenderer.ts  Owns a context; chooses direct vs perturbation; progressive tiled rendering
  perturbation/       Web Worker + ReferenceComputer that compute reference orbits off-thread
  shaders/            GLSL ES 3.00; `#include "name"` chunks resolved by glsl.ts
  palettes.ts         Gradient → 256-texel palette texture
src/interaction/ gestures.ts (pure GestureController, unit-tested) + usePanZoom.ts (DOM wiring)
src/state/       app-state.ts (state shape, URL encode/decode, defaults), AppStateContext.tsx, presets.ts
src/components/  FractalView (canvas + 2D overlay + readout), ControlPanel, ProbeCard, overlay.ts
src/pages/       Home, Mandelbrot, Julia, Explore (side by side); panes.tsx holds the two panes
src/app/         ExplorerShell (app bar, tabs, parameter panel), menus, help dialog
e2e/             Playwright specs; helpers.ts has URL/pixel helpers
scripts/shot.ts  Screenshot tool
scripts/zoom-stress.ts  Zoom smoothness measurement on the real GPU
scripts/render-time.ts  Time to a finished deep render on the real GPU
```

### Maths and rendering conventions

These are load-bearing. Breaking them makes dragging feel "off" again.

- **A view is `{ re, im, r }`.** `r` is the distance from the centre to the edge of the **shorter** canvas side. Pixel size is `2r / min(width, height)`. The shaders use exactly the same formula, in device pixels.
- **Screen y points down and the complex plane is y-up.** All pixel↔complex conversion goes through `src/math/viewport.ts`. Don't re-derive it inline.
- **Never hold view state in a JS `number`.** Centres, radii and c are `BigFloat`. A float64 loses position below about 1e-15 and underflows below 1e-308. Convert with `toNumber()` only at the edge (shader uniforms, overlays at shallow zoom), and use `ratio()` / `toFloatExp()` when the values might be tiny.
- **Gestures use absolute anchoring.** A drag computes the view from the view and pointer position at gesture start, never by accumulating deltas. Zooming keeps the point under the cursor or pinch midpoint fixed. Floating controls over a view need `data-gesture-ignore`, because the native listeners run before React's `stopPropagation`.
- **Iteration count convention:** `n` is the number of applications of z ↦ z² + c when |z| first exceeds the bailout R. The smooth count is `ν = n + 1 − log₂(ln|z| / ln R)`. `iterate.ts` and `shaders/colour.glsl` must agree.
- **Rendering is batched.** `FractalRenderer.setParams()` schedules one draw per animation frame. Don't create GL objects per frame. The canvas carries `data-render-state="pending|done"` for tests.
- In dev builds the canvas exposes `canvas.__fractal.samplePixels([{x, y}])`. The e2e tests use it to read rendered colours.

### Deep zoom (perturbation)

- Views with r < 2e-4 use `shaders/perturb.frag`. A reference orbit at the view centre is computed at arbitrary precision in a worker and uploaded as an RGBA32F texture.
  - Each pixel iterates δ = z − Z with float32. Below 2⁻⁶⁰ it switches to float-with-exponent ("FE"), so depth is unlimited.
  - Zhuoran rebasing replaces glitch detection. For Julia sets, orbit A starts at the view centre and orbit B at the critical point 0.
- **`src/math/perturbation.ts` is the specification.** Change the algorithm there first, keep its tests (against brute-force BigFloat iteration) green, then port to GLSL. Its `arith: 'float32'` mode follows the shader operation by operation, FE switching included. `e2e/deep.spec.ts` compares GPU pixels with that mirror.
- **Bilinear approximation (BLA, `src/math/bla.ts`)** skips runs of iterations where δ² is negligible: δ ← Aδ + Bδc for 2^j iterations at once. This skips ~93% of iterations at Seahorse 10²⁵× and makes its GPU work ~8× faster.
  - ε = 2⁻²⁴, so the added error is about float32 rounding. Pictures must not change; don't loosen it without asking.
  - The worker builds the table right after the orbit and sends it between the orbit and the suggestion. The first picture never waits for it. When it arrives, a render in progress carries on with it rather than restarting (tiles don't depend on the reference or its table).
  - The table is a second RGBA32F texture with two texels per node, levels from `BLA_MIN_LEVEL`. Steps are power-of-two aligned (2^j divides m − 1). R never grows with the level, so the shader climbs levels until one fails.
  - Steps never jump over an escape or a rebase (see the guarantees in `bla.ts`).
  - A Mandelbrot table is valid for |δc| up to the `blaLog2DcMax` it was built for: the view's half-diagonal plus `REFRESH_REF_OFFSET_PX`. A table also needs pixel bailout ≥ its bailout. `usableBla()` checks both. When either fails (zooming out, lowering R), the reference stops counting as fresh and a new one is requested.
  - The dev hook has `setBlaEnabled(false)` and `blaInUse` for comparisons and tests.
- A reference is reused while panning, offset by `uRefOffset`. A new one is requested in the background when the centre moves more than 768 px, or when zooming needs more precision. `referenceUsable` and `plan()` in `FractalRenderer.ts` decide.
- With `it=auto`, deep views also sample a 12×12 grid of pixel escape times on the CPU, then raise the iteration limit to resolve them (`suggestMaxIter`). Depth alone is a poor guide: Seahorse Valley at 1e-25 needs ~20,000 iterations.
  - Too low a limit distorts mini-brots: near one of period p, points take many times p iterations to escape, and until then they look inside. A visible mini-brot can be too small for the samples to show this. So when few samples stay inside, the limit goes as high as the reference allows (≥ 20,000), since only pixels that never escape pay for it (`INSIDE_BUDGET`).
  - The suggestion belongs to the view it was sampled for. `suggestionStale` asks for a new reference once the view is over 2× smaller or larger.
  - The cost model goes by `Plan.costIter` (what nearly all samples need), not by the limit. Otherwise the throughput estimate would climb far too high in such views, then overshoot in interior ones. Frames drawn while the view moves are sized by the limit, because the tiles drawn first are often a mini-brot's inside.
- float32 deltas drift by tens of iterations over ~10,000 iterations in chaotic filaments. That is a precision limit, not a bug. Emulate float32 on the CPU (`Math.fround`) before chasing a GPU/CPU mismatch.
- Rendering is progressive and must never queue much GPU work. A long submission freezes the page, and on iOS the GPU watchdog then loses the context.
  - Finished pixels live in a tile cache (`src/render/tile-cache.ts`): 128-px tiles on **grids**, pixel lattices fixed in the complex plane (`Lattice` in `viewport.ts`), kept in `TEXTURE_2D_ARRAY` atlases. Each frame draws the cached tiles moved and scaled to the view (`shaders/tiles.vert`), so pans and zooms move at display rate however slow the fractal is.
    - A pan keeps the grid. Its tiles move by whole pixels and stay exact (the picture is within ½ device px of the view), so only tiles coming into view are drawn. Tiles that scroll off stay cached (about 3 canvases' worth, LRU), and so do earlier zoom levels: going back to a pixel size within 2⁻³⁰ reuses that grid.
    - While the view's radius changes from frame to frame, nothing is drawn at full resolution. Cached tiles are shown scaled, each resampled once straight from its slot (never chained). When the zoom pauses, a grid for the new pixel size is drawn over them. A resize is not a zoom: the canvas's first measurement must not hold back the first sharp tiles.
    - Tiles are drawn only where they meet the canvas, plus a 1-texel apron for bilinear filtering, so edge tiles cost no more than the pixels shown. A tile records what it holds as rects (`complete`, `target`); a pan that reveals more of it draws only the new part.
    - The shaders map pixels as `anchor + (gl_FragCoord − uOrigin)·ps`. `drawNow` uses the view centre and `uOrigin = size/2`, exactly as the CPU mirror does. Tiles use their grid's anchor, so a pixel is computed by the same float operations in any slot, which leaves no seams between cached and new tiles.
  - Tiles are split to ~6 ms per draw from a throughput estimate (pixel-iterations per ms).
  - Previews (coarse grids at 2–16 px per texel) are drawn only where nothing can be shown, and only if drawing that area in full would take more than a frame of the current schedule: a first picture, edges revealed by zooming out or panning, a new colouring or Julia c. A preview is never drawn over sharp tiles.
    - Sharp tiles from another iteration limit are redrawn in place. Preview tiles count as cover only at the current limit. At another limit they are drawn beneath the rest of the picture and evicted first: at a low limit much of a deep view shows as inside (black).
    - A new colouring, bailout or Julia c is a different picture. Its old tiles show beneath until covered and are evicted first.
  - While the view is moving, frames carry ~1 ms of work and always present. Once it has settled (250 ms), frames carry ~24 ms and the estimate adapts to keep the oldest unfinished batch near 150 ms old. Chrome reports fences several frames late and presents wait for queued work: the reasons are in the comment on `SCHEDULES`.
  - WebKit (Safari, all iOS browsers) runs the next frame only once the GPU has finished, so no batch is ever seen pending. The estimate therefore goes by the oldest batch outstanding at the end of the previous frame, finished or not. Judging only by pending batches, it grew without bound in Safari and iOS reset the GPU. Check scheduling changes in Safari too, for example in the iOS Simulator.
  - `data-render-state="done"` is set only once the final fence signals. The dev hook also exposes `presentedView`.
- The device pixel ratio is capped at 2 (`MAX_DEVICE_PIXEL_RATIO`).
- A lost WebGL context is expected (mobile GPU resets, backgrounded tabs). The renderer waits for `webglcontextrestored` and redraws. Only a real shader error reaches `onError`.
- With `it=auto`, the limit moves in steps of 2^(1/4) (`effectiveMaxIter`), and `stableMaxIter` ignores suggestions within −20%/+25%, so the picture doesn't change as references come and go. The orbit worker sends the orbit first and the suggestion afterwards.
- Headless tests run WebGL on SwiftShader (the CPU), so deep renders are slow there. Keep deep e2e viewports small (`test.use({ viewport })`).

### State and URLs

The whole state (views, c, settings) lives in the URL query (`src/state/app-state.ts` documents the format). It is synced with `history.replaceState` after a 200 ms debounce. Decimal strings carry as many digits as the zoom needs. Parsing must tolerate missing or junk values by falling back per key, because shared links should never break. When adding a setting:

1. Add it to `Settings` and `DEFAULT_SETTINGS`.
2. Add it to `parseState` and `serializeState`.
3. Add a round-trip test.

## Testing expectations

- Pure logic (maths, viewport, gestures, URL state) gets Vitest unit tests next to the code.
- User-visible interaction gets a Playwright test. The established patterns:
  - Assert on the URL with `urlParam`, which waits for the debounce to settle.
  - Assert geometry in pixels with `expectWithinPixels`.
  - Compare rendered colours with `samplePixels` + `fractionMatching`.
- Chromium rounds synthetic mouse coordinates to whole pixels, so aim tests at integer positions.
- Touch and pinch tests live in `e2e/touch.spec.ts` (Pixel 7 project) and use CDP `Input.dispatchTouchEvent`.
