---
created: 2026-12-14
updated: 2026-12-14
status: draft
---

# RFC-016: Headless Core (`vlist/core`)

**Status:** Draft — awaiting owner review  
**Author:** Pyramus (architect)  
**Type:** Core Architecture  
**Created:** 2026-12-14  
**Target:** vlist 3.x (additive, post-launch; no breaking changes to `vlist`)  
**Related:** [RFC-006: Hot-Path Optimization](RFC-006-Core-Hot-Path-Optimization.md), [RFC-012: Logical Scroll Model](RFC-012-Logical-Scroll-Model.md), [RFC-015: Overflow Handoff](RFC-015-Overflow-Handoff.md)

---

## Summary

This RFC answers a single design question from the owner: **what does it imply to offer a headless version of `vlist`?**

**Recommendation: Option A — a small, DOM-free compute entry (`vlist/core`), shipped in two gated phases, with `vlist` remaining the batteries-included flagship built on the exact same internal math modules.**

- **Phase 1 (~2.0–2.4 KB gzipped, 0 DOM references):** `createVirtualCore`, `createSizeCache`, and the RFC-012 logical-scroll conversions (`pixelToLogical`, `logicalToPixel`, `normalizeLogical`, `createScrollAdapter`), backed by the existing zero-allocation TypedArray `EngineState` and `phase1Calculate`.
- **Phase 2 (opt-in, tree-shaken, +0.6–1.3 KB gz per layout):** the five pure layout evaluators (`createGridLayout`, `createMasonryLayout`, `createGroupLayout`, `createTableLayout`, `createTreeLayout`), promoted only after stripping `HTMLElement` leaks from their TypeScript config types.
- **What stays out of `vlist/core`:** DOM plugins (`table`, `groups`, `sortable`, `scrollbar`, `selection`, `a11y`, `search`, `carousel`, `autosize` observer), `PluginContext`, element pooling, and the synthetic input driver. Today's `vlist` keeps **0 B size growth** and **0 behaviour change**, and the in-package framework entries (`vlist/vue`, `vlist/svelte`, `vlist/svelte/attach`, `vlist/solid`, `vlist/react`) stay thin wrappers over batteries-included `vlist`.

---

## Codebase Audit (`main` at `e2a8f2f4`)

Every recommendation below is grounded in a direct audit of `floor/vlist` at `e2a8f2f4` (post-`3.11.1` and `#584`).

### 1. Modules that are already DOM-free

Using the DOM-reference pattern (`document.|HTMLElement|.style.|classList|setAttribute|addEventListener|appendChild|ResizeObserver|getBoundingClientRect|requestAnimationFrame`):

| Module | LOC | DOM lines | Role |
|---|---:|---:|---|
| `src/rendering/sizes.ts` | 353 | 0 | Fixed (`O(1)`) and two-level 512-item block variable `SizeCache` (`O(1)` offset, `O(log n)` lookup, `O(n/512)` partial invalidation) |
| `src/core/state.ts` | 150 | 0 | Persistent `EngineState` singleton with pre-allocated `Int32Array` / `Float64Array` buffers |
| `src/core/adapter.ts` | 199 | 0 | Pure RFC-012 logical scroll conversions (`pixelToLogical`, `logicalToPixel`, `normalizeLogical`) and `createScrollAdapter` |
| `src/core/velocity.ts` | 47 | 0 | Scroll velocity tracker (note: uses `performance.now` / timestamp input) |
| `src/core/hooks.ts` | 84 | 0 | Linear hook runner |
| `phase1Calculate` (`src/core/pipeline.ts:98–182`) | 85 | 0* | Visible range + overscan + `maxWindow` clamp + TypedArray buffer fill |

**Important finding on `phase1Calculate`:** the function itself touches no DOM, **but** it lives in `src/core/pipeline.ts` (469 LOC, 34 DOM lines) alongside `phase2Commit`, which imports `rowContentWritten` from `./dom`. Extracting `phase1Calculate` into its own pure file (`src/core/calculate.ts`) is a clean, 0-byte prerequisite before `vlist/core` can import it without pulling in `./dom`.

### 2. Plugins are deeply DOM-coupled, even when their math submodules are pure

| Plugin | Total LOC | DOM lines | Pure 0-DOM submodules inside |
|---|---:|---:|---|
| `table` | 4,252 | 228 | `layout.ts` (253 LOC)* |
| `sortable` | 1,080 | 114 | — |
| `groups` | 2,371 | 72 | `layout.ts` (377 LOC)*, `async-bridge.ts` (337 LOC) |
| `scrollbar` | 945 | 71 | — |
| `search` | 1,125 | 50 | — |
| `carousel` | 3,051 | 47 | `engine.ts` (192 LOC), `keylines.ts` (391 LOC), `presets.ts`, `release.ts` |
| `tree` | 1,504 | 43 | `layout.ts` (355 LOC) |
| `masonry` | 1,680 | 41 | `layout.ts` (329 LOC) |
| `grid` | 1,119 | 28 | `layout.ts` (345 LOC) |
| `transition` | 487 | 27 | — |
| `autosize` | 699 | 26 | — |
| `page` | 264 | 16 | — |
| `selection` | 1,371 | 8 | `state.ts` (475 LOC) |
| `a11y` | 507 | 7 | — |
| `snapshots` | 412 | 6 | — |
| `data` | 2,486 | 2 | `manager.ts` (866 LOC), `sparse.ts` (786 LOC), `placeholder.ts` (240 LOC) |

Across the 16 plugins there are **786 DOM lines** (plus 22 in `src/core/create.ts`, 17 in `src/core/dom.ts`, 5 in `src/core/pool.ts`, and 34 in `src/core/pipeline.ts`). More fundamentally, `PluginContext` (`src/core/types.ts:109–160`) exposes `DomCapability` (`root`, `viewport`, `content`, `liveRegion`, `renderedElement`, `enableListbox`) and `ElementPool` directly to every plugin's `setup()`.

**Type-level DOM leak caught during audit (`*` above):**
- `src/plugins/table/types.ts` references `HTMLElement` on `TableColumn.label` (line 43), `TableColumn.cell` (line 73), and `TableColumn.header` (line 83). `table/layout.ts` imports `TableColumn` from `./types`.
- `src/plugins/groups/types.ts` re-exports `GroupsConfig` from `src/types.ts`, whose `headerTemplate` returns `string | HTMLElement`.
- In contrast, `grid/types.ts`, `masonry/types.ts`, and `tree/types.ts` contain zero `HTMLElement` references.

If `vlist/core` re-exported `table/layout.ts` or `groups/layout.ts` as-is, any consumer compiling under a non-DOM `tsconfig` (`"lib": ["ES2022"]`, such as SSR, Web Workers, or Node/Bun) would fail `tsc --noEmit` on missing `HTMLElement`.

### 3. What `vlist/internals` already exports

`src/internals.ts` already exports `createSizeCache`, `createGridLayout`, `createMasonryLayout`, `createGroupLayout`, `createTableLayout`, `createSelectionState`, `createDataManager`, and `createEmitter` — **mixed together with DOM-dependent factories** (`createTableHeader`, `createTableRenderer`, `createMasonryRenderer`, `createStickyHeader`, `createScrollbar`) and explicitly documented as `"implementation details — use at your own risk"`. It cannot simply be aliased as `vlist/core` because:

1. It bundles DOM code (`dist/internals.js`).
2. It exposes raw internal helpers with no semver stability guarantee.
3. It does not expose a cohesive virtualization engine (`EngineState` + `phase1Calculate` + logical scroll + measurement anchoring).

---

## 1. Scope: Option A vs Option B vs Option C

### The three options

| Option | What `vlist/core` exports | Measured / est. size (gzipped) | Impact on `vlist` & plugins |
|---|---|---:|---|
| **A — Compute only** *(recommended)* | Phase 1: `createVirtualCore`, `createSizeCache`, logical scroll (`pixelToLogical`, `logicalToPixel`, `normalizeLogical`, `createScrollAdapter`). Phase 2: pure layout evaluators (`grid`, `masonry`, `groups`, `table`, `tree`) after type cleanup. | ~2.0–2.4 KB (Phase 1); ~5.5–6.0 KB unshaken w/ all 5 layouts (tree-shaken per layout) | Extract `phase1Calculate` to `src/core/calculate.ts`; 0 B growth and 0 behaviour change in `vlist`. |
| **B — Core + headless plugin state** | Option A + `selection/state.ts` (+1.13 KB gz), `data/manager.ts` + `sparse.ts` (+3.96 KB gz), and extracted sort/pin/reorder state machines. | ~10–13 KB unshaken | Freezes internal plugin state shapes under semver; forces refactoring `table` (just reverted in 3.11.1), `selection`, and `data` into split state/DOM layers. |
| **C — Fully headless `vlist`** | Full headless engine + headless versions of all 16 plugins, with `vlist` becoming a DOM renderer on top. | Replaces architecture | Rewrites 786+ DOM lines across 16 plugins and `PluginContext`; high regression risk; duplicates the product into two competing paradigms. |

### Verdict: Confirm Option A

The codebase confirms Achilles's recommendation for **Option A**, with two explicit guardrails:

1. **Reject Option C.** Splitting all 16 plugins across a headless/DOM seam contradicts the project's strategic positioning (`docs/launch-plan.md`: *"batteries-included beats headless for initial adoption"*) and creates massive regression surface right after the 3.9.1–3.11.0 table incident showed how tightly layout, DOM positioning, and pointer interaction couple in practice.
2. **Reject Option B for now.** Exporting `selection/state.ts` or `data/manager.ts` looks cheap because they already have 0 DOM lines, **but** both carry internal coupling (`selection/state.ts` knows about `PLACEHOLDER_ID_PREFIX` from `data()` and `clampPageTarget` from `utils/grid-nav.ts`; `table`'s sort/pin/reorder state is intertwined with header/body coordination). Furthermore, headless consumers in React, Vue, Svelte, or Solid already have framework-native state for selection and sorting — they want fast virtualization math, not a second foreign state manager that lacks the keyboard/ARIA wiring `vlist` provides.
3. **Gate Option A into Phase 1 (1D list core) and Phase 2 (5 pure layouts).** Phase 1 ships a tiny, rock-solid semver contract first. Phase 2 promotes `grid`, `masonry`, `groups`, `table`, and `tree` layouts only after removing `HTMLElement` from `TableColumn` and `GroupsConfig` layout types so the entire `vlist/core` entry stays 100% DOM-free at both runtime and compile time.

### Exact public API & semver boundary for `vlist/core`

**Stable under semver (Phase 1):**
- `createVirtualCore(config)` — cohesive headless 1D virtualizer (facade over `SizeCache` + `EngineState` + `phase1Calculate` + logical coordinates + scroll-to-index + measured-size anchor delta).
- `createSizeCache(size, totalItems, gap?)` and `SizeCache` type.
- `pixelToLogical`, `logicalToPixel`, `normalizeLogical`, `createScrollAdapter`, and `LogicalScrollPosition` / `ScrollAdapter` types.
- `VirtualCore`, `VirtualCoreConfig`, `ScrollAlign`, `VisibleRange` types.

**Stable under semver (Phase 2, tree-shaken from `vlist/core`):**
- `createGridLayout`, `createMasonryLayout`, `createGroupLayout` (plus `buildLayoutItems`, `createGroupedSizeFn`), `createTableLayout`, `createTreeLayout` — each typed against pure, DOM-free config interfaces.

**Explicitly NOT part of `vlist/core` (remains internal or in `vlist/internals`):**
- `EngineState` raw mutation internals, `CompiledHooks`, `PluginContext`, `ElementPool`, `RenderConfig`.
- `selection/state.ts`, `data/manager.ts`, `data/sparse.ts`, `carousel/engine.ts` (available in `vlist/internals` without semver promise).
- Any DOM listener, `ResizeObserver`, `requestAnimationFrame`, or synthetic scroll handler.

---

## 2. Shape of the API & Per-Frame Framework Cost

### Driving `vlist/core`

`vlist/core` is **push-in, pull-out, synchronous, and zero-allocation on the hot path**. The consumer owns scroll input, container observation, and rendering; `vlist/core` owns size prefix-sums, logical coordinates, visible range calculation, and scroll-anchor math.

```ts
export type ScrollAlign = "start" | "center" | "end" | "auto";

export interface VirtualCoreConfig {
  /** Initial item count (>= 0). */
  totalItems: number;
  /** Fixed pixel size, or function returning item size for `index` (including gap if desired). */
  itemSize: number | ((index: number) => number);
  /** Initial viewport size along the main axis in pixels (default: 0). */
  containerSize?: number;
  /** Extra items rendered before and after the visible window (default: 3). */
  overscan?: number;
  /** Leading padding inside the scroll content in pixels (default: 0). */
  startPadding?: number;
  /** Trailing padding inside the scroll content in pixels (default: 0). */
  endPadding?: number;
  /** Spacing between items subtracted once from totalSize (default: 0). */
  gap?: number;
}

export interface MeasureResult {
  /** True if the size changed beyond tolerance and the cache was invalidated. */
  changed: boolean;
  /**
   * Scroll-anchor compensation in pixels: non-zero when an item strictly above
   * the current scroll offset changed size. Add this delta to scrollOffset (and
   * to the host scroll container) to prevent visual jumping.
   */
  scrollDelta: number;
}

export interface VirtualCore {
  // ── Inputs (mutate internal state, zero allocation on hot path) ──────────
  setScrollOffset(px: number): void;
  setLogicalPosition(index: number, offsetPx: number): void;
  scrollBy(deltaPx: number): void;
  setBaseOffset(px: number): void;
  setContainerSize(px: number): void;
  setTotalItems(count: number): void;

  /**
   * Notify core that measured sizes changed for `index` (or a batch `[start, end]`).
   * For autosize: caller updates its own size store (or uses core's optional
   * measured-size map via `setMeasuredSize`), then invalidates only the affected
   * 512-item block(s) — O(n / 512) instead of O(n).
   */
  setMeasuredSize(index: number, size: number): MeasureResult;
  invalidateSizes(startIndex: number, endIndex?: number): void;

  // ── Compute (zero allocation) ────────────────────────────────────────────
  /**
   * Run Phase 1 range calculation into the pre-allocated TypedArray buffers.
   * Returns `false` when the visible range and baseOffset are unchanged
   * (fast path: caller can skip re-rendering completely).
   */
  calculate(): boolean;

  // ── Zero-allocation reads ────────────────────────────────────────────────
  readonly visibleCount: number;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly totalSize: number;
  readonly scrollOffset: number;
  readonly maxScrollOffset: number;
  readonly baseOffset: number;
  readonly windowClamped: boolean;

  /** Valid entries are `0 <= slot < visibleCount`. Do not retain across calls. */
  readonly indices: Int32Array;
  readonly offsets: Float64Array;
  readonly sizes: Float64Array;

  /** Iterate visible items with zero allocation (`offset` is already `itemOffset - baseOffset`). */
  forEachVisible(
    fn: (index: number, offset: number, size: number, slot: number) => void,
  ): void;

  // ── Point queries & scroll math ──────────────────────────────────────────
  getOffset(index: number): number;
  getSize(index: number): number;
  getLogicalPosition(): LogicalScrollPosition;
  getScrollTarget(index: number, align?: ScrollAlign): number;
}
```

### How each consumer concern maps cleanly

1. **Scroll input:** on `scroll` (or wheel/touch/camera movement in Canvas), call `core.setScrollOffset(el.scrollTop)` (or `core.setLogicalPosition(idx, px)`), then `if (core.calculate()) render()`.
2. **Container resize:** on `ResizeObserver`, call `core.setContainerSize(entry.contentRect.height)` and `if (core.calculate()) render()`.
3. **Measured sizes (autosize):** when a row's real height arrives from `ResizeObserver` (or text layout in Canvas), call `const { changed, scrollDelta } = core.setMeasuredSize(index, height)`. Internally this updates an optional `Float64Array` / sparse measured cache, calls `sizeCache.invalidate(index)` (recomputing only that 512-item block), and computes `scrollDelta` if `getOffset(index) < scrollOffset`. If `scrollDelta !== 0`, the consumer shifts `el.scrollTop += scrollDelta` and `core.setScrollOffset(el.scrollTop)` before `core.calculate()`.
4. **Output:** `indices[0..visibleCount)`, `offsets[0..visibleCount)`, `sizes[0..visibleCount)` plus `totalSize` (for the spacer element) and `startIndex` / `endIndex`.

### Per-frame cost across frameworks (and keeping core zero-allocation)

The zero-allocation rule holds **strictly inside `vlist/core`**: `setScrollOffset` and `calculate` allocate **0 objects and 0 arrays** on every steady-state frame (buffers grow only on cold container-size increases via `EngineState.ensureCapacity`).

Framework rendering cost splits cleanly into **two classes of scroll frames**:

| Frame type | Frequency | `vlist/core` cost | Vanilla / Canvas | SolidJS (`<Index>` / `<For>`) | Svelte 5 (`{#each}`) | Vue 3 (`v-for`) | React (`useSyncExternalStore` / `useState`) |
|---|---|---|---|---|---|---|---|
| **Range unchanged** (sub-item scroll in native mode) | Most frames (~70–95% at 40–100 px rows) | `calculate()` returns `false`. **0 allocs.** | **0 work** (browser scrolls natively) | **0 signal writes, 0 DOM work** | **0 reactivity, 0 DOM work** | **0 re-renders, 0 VDOM diff** | **0 re-renders, 0 VDOM diff** |
| **Range changed** (crossed row boundary) | Once per item height scrolled | Writes `visibleCount` entries into `Int32Array`/`Float64Array`. **0 allocs.** | `forEachVisible(...)` reads TypedArrays directly. **0 allocs.** | Updates signal of `[start, end]`; mounts entering rows, unmounts leaving rows. No VDOM diff. | Updates `$state` range (`start..end`); compiled keyed loop patches entering/leaving rows. Minimal allocs. | Updates `shallowRef` range; VDOM diffs `visibleCount` (~15–30) keyed VNodes; patches entering/leaving rows. | Triggers 1 component render; maps `visibleCount` (~15–30) elements into JSX; reconciles entering/leaving rows. |

**Key design rules for framework consumers:**
- **Never materialize `VirtualItem[]` inside `vlist/core`.** Compare with `@tanstack/virtual-core@3.21.0`, whose `getVirtualItems()` allocates a new `virtualItems = []` array (and clones every item object `{ ...measurement, start: measurement.start - hold, end: measurement.end - hold }` whenever `_holdOffset !== 0`). Keeping `vlist/core` strictly TypedArray-based lets Canvas/WebGL/vanilla/Solid pay zero GC, while React/Vue/Svelte consumers iterate `for (let s = 0; s < core.visibleCount; s++)` only when `calculate()` returns `true`.
- **Logical/synthetic mode (`baseOffset` changes every frame):** do not trigger framework re-renders on every pixel when `startIndex`/`endIndex` are unchanged. Shift a single wrapper element via `wrapper.style.transform = \`translateY(${-core.baseOffset}px)\`` imperatively, and trigger framework reconciliation only when `startIndex`/`endIndex` change.

---

## 3. What `vlist` Itself Becomes & Size Estimate

### Relationship between `vlist` and `vlist/core`

- **Single source of truth in `src/`:** `vlist` (`src/core/create.ts` and `src/core/pipeline.ts`) imports directly from the exact same pure modules that `vlist/core` exports (`src/rendering/sizes.ts`, `src/core/state.ts`, `src/core/adapter.ts`, and the extracted `src/core/calculate.ts`). There is **one** calculation engine — no forked math that can drift.
- **No behaviour change:** `createVList()` keeps the exact same 2-phase pipeline, DOM structure, element pool, `PluginContext`, and plugin API.
- **No size growth on `vlist` (`0 B`):** Remember the empirical lesson from **RFC-015** (`docs/rfcs/RFC-015-Overflow-Handoff.md:70–72`): letting the bundler split shared constants/helpers into a common chunk cost the root base **446 B gzipped** because cross-module inlining was lost. Therefore:
  - `dist/index.js` keeps inlining `sizes`, `state`, `adapter`, and `calculate` (byte-identical to `3.11.1` base: **10,677 B gzipped**).
  - `dist/core.js` is built standalone from `src/core-entry.ts` (the exact pattern already used for `dist/internals.js` in `build.ts:217–248`).
  - Practically no application imports *both* batteries-included `vlist` and headless `vlist/core` in the same bundle; optimizing for zero penalty on the flagship `dist/index.js` is the right tradeoff.

### Measured size estimate (`Bun.build({ minify: true })` + `gzipSync` at `e2a8f2f4`)

| Export / Slice | Minified (B) | Gzipped (B) | Gzipped (KB) | Notes |
|---|---:|---:|---:|---|
| `createSizeCache` only (`src/rendering/sizes.ts`) | 1,184 | 592 | 0.58 KB | Fixed + 2-level block variable cache |
| `sizes + state + adapter` | 3,031 | 1,312 | 1.28 KB | Without `phase1Calculate` |
| `sizes + state + adapter + phase1Calculate` | 3,944 | 1,644 | 1.61 KB | Exact measured base of Option A |
| **Estimated `vlist/core` Phase 1** (`createVirtualCore` + `getScrollTarget` + anchor delta) | ~5,000–5,800 | ~2,050–2,450 | **~2.0–2.4 KB** | Measured 1,644 B + ~400–800 B thin facade |
| `+ createGridLayout` (Phase 2, opt-in) | +1,617 | +727 | +0.71 KB | Tree-shaken if unused |
| `+ createMasonryLayout` (Phase 2, opt-in) | +1,731 | +825 | +0.81 KB | Tree-shaken if unused |
| `+ createGroupLayout` + helpers (Phase 2, opt-in) | +2,274 | +854 | +0.83 KB | Tree-shaken if unused |
| `+ createTableLayout` (Phase 2, opt-in) | +1,289 | +643 | +0.63 KB | Tree-shaken if unused |
| `+ createTreeLayout` (Phase 2, opt-in) | +3,311 | +1,293 | +1.26 KB | Tree-shaken if unused |
| **Option A full (Phase 1 math + all 5 layouts)** | 14,125 | 5,273 | **5.15 KB** | ~5.6–6.0 KB with `createVirtualCore` facade |
| *(Comparison)* Current `vlist` root base (`createVList`) | — | 10,677 | 10.43 KB | From 3.11.1 `CHANGELOG.md` (unchanged: **+0 B**) |

---

## 4. Framework Adapters: Native Components on Core vs Thin Wrappers

### Current state of the adapters

In `vlist 3.x`, the four standalone repositories (`vlist-react`, `vlist-vue`, `vlist-svelte`, `vlist-solidjs`) are deprecated in favour of five in-package entries:

| Entry | Source LOC | Shipped size (README) | How it works today |
|---|---:|---:|---|
| `vlist/react` | 97 | 0.4 KB gz | `useVList` / `useVListEvent` holding a `containerRef` and `createVList` instance |
| `vlist/vue` | 89 | 0.4 KB gz | `useVList` / `useVListEvent` composable |
| `vlist/svelte` | 68 | 0.2 KB gz | `use:vlist` action (Svelte 4 & 5) |
| `vlist/svelte/attach` | 38 | 0.3 KB gz | `{@attach vlistAttachment(...)}` (Svelte 5.32+, `#578`) |
| `vlist/solid` | 91 | 0.3 KB gz | `createVList` / `createVListEvent` primitives |
| **Total** | **383 LOC** | **0.2–0.4 KB each** | **Inherits all 16 plugins with zero duplication** |

### What rendering native framework components on `vlist/core` would gain

1. **Idiomatic component rendering:** React JSX, Vue SFC `<slot>`s, Svelte 5 snippets, and Solid JSX instead of HTML string or raw `HTMLElement` templates (`item.template`).
2. **Framework context & reactivity inside rows:** Direct access to React Context, Vue `inject()`, Svelte stores/runes, Solid contexts, scoped component CSS, framework event handlers, and DevTools component trees without a manual DOM bridge.
3. **SSR & hydration:** Ability to server-render the initial `N` rows using `vlist/core` (zero DOM required) and hydrate cleanly on the client.

### What it would cost (maintenance & product coherence)

Rebuilding the four adapters as native-component renderers on `vlist/core` turns **383 LOC of thin glue** into **four separate framework virtual-list libraries** (comparable to `virtua`'s per-framework `VList`/`VGrid` implementations):

1. **4× DOM/measurement machinery:** Every framework needs its own scroll listener, `ResizeObserver` wiring, `autosize` scroll-anchor compensation, reverse/chat anchoring, SSR/hydration guards, and browser quirks (Safari elastic scroll, iOS momentum, classic vs overlay scrollbars).
2. **4× framework version & tooling matrix:** Svelte 4 vs Svelte 5 (remember `#573`/`#578` where importing `svelte/attachments` broke Svelte 4 builds), React 18/19 StrictMode double-mount effects, Vue 3 reactivity proxies, Solid `--conditions browser` test/SSR traps (documented in `docs/adapters.md:47–50`).
3. **4× accessibility & focus preservation:** When a framework unmounts an offscreen row that holds focus or `aria-activedescendant`, the adapter must coordinate focus parking, roving `tabindex`, `aria-posinset`/`aria-setsize`, and live-region announcements per framework.
4. **The feature cliff:** Native framework components rendered over `vlist/core` **cannot** run `vlist`'s DOM plugins (`table()`, `groups()`, `sortable()`, `selection()`, `a11y()`, `scrollbar()`, `search()`, `tree()`, `carousel()`). Users picking `<VList>` in Vue or React would immediately discover that none of `vlist`'s flagship plugins work with it.

### Recommendation for adapters

- **Do not rewrite `vlist/{react,vue,svelte,solid}` onto `vlist/core`.** Their entire value proposition is delivering 100% of `vlist`'s plugins in 0.2–0.4 KB each with near-zero maintenance.
- Keep the deprecated standalone `vlist-*` packages in maintenance/deprecation mode.
- If user demand for framework-native rendering on `vlist/core` materializes **after** Phase 1 ships, provide minimal **documentation recipes** first (~30–40 lines of copy-pasteable React/Vue/Svelte/Solid hook code), and only consider shipping thin opt-in headless hooks (`useVirtualCore` etc.) once the core API has proven stable.

---

## 5. What Headless Users Lose (and How Docs State It Honestly)

Moving from `vlist` to `vlist/core` removes everything outside pure range/offset math. Headless consumers must build or supply all of the following themselves:

### 1. Accessibility (ARIA, keyboard, live region)
- **Roles & attributes:** `vlist` manages `role="list"` vs `role="listbox"` (`src/core/dom.ts:78`, `DomCapability.enableListbox`), `aria-orientation`, `aria-label`, and data-space `aria-posinset` / `aria-setsize` (which exclude group headers via `src/rendering/aria.ts`).
- **Keyboard & focus:** `a11y()` (`src/plugins/a11y/plugin.ts`, `focus.ts`) manages `aria-activedescendant`, roving focus, `ArrowUp`/`ArrowDown`/`Home`/`End`/`PageUp`/`PageDown`, typeahead, and safe focus recovery when a focused row scrolls out of the DOM.
- **Live region:** `src/core/dom.ts:90–98` mounts a polite `role="status"` `aria-atomic="true"` live region for screen-reader announcements (selection changes, search matches, async loading).
- **In `vlist/core`:** **none of this exists.** A headless consumer who forgets ARIA ships an inaccessible list.

### 2. Element pooling & DOM recycling
- `vlist` recycles row nodes via `src/core/pool.ts` (`acquire` / `release` / idle `trim`), avoiding DOM node creation/destruction during steady scroll and holding memory flat (~0.1–0.3 MB at 1M items).
- A framework rendering over `vlist/core` relies on the framework's own mount/unmount lifecycle; fast jumps create and garbage-collect fresh component trees unless the consumer adds pooling manually.

### 3. Overflow handoff (>16M px) & custom scrollbar
- `vlist` handles `scroll.mode: "auto"` (RFC-015): native scrolling up to 16,000,000 px, then seamless in-place handoff to the lazily loaded `dist/synthetic-driver.js` and custom `scrollbar()` (71 DOM lines) so Chrome's 33.5M px and Safari's 16.7M px browser height limits never cut off rows.
- `vlist/core` gives the consumer the **logical scroll math** (`{ index, offsetPx }`), **not** a synthetic wheel/touch/scrollbar driver. If a headless consumer attaches `vlist/core` to a plain native `overflow: auto` div, the browser will still clamp `height` past ~16.7M–33.5M px.

### 4. Built-in layout & interaction plugins
- `table()` (228 DOM lines: sticky/scrolling header alignment, column resize, drag & keyboard reorder, left/right column pinning, multi-sort indicators, row/cell attributes), `groups()` sticky headers (72 DOM lines), `sortable()` drag-and-drop (114 DOM lines), `autosize()` `ResizeObserver` + image-load remeasure (26 DOM lines), `search()`, `tree()`, `carousel()`, `snapshots()`, `page()`.

### How documentation should state this honestly

The `vlist/core` documentation page should open with a blunt, side-by-side decision box — never bury the tradeoffs:

> **Use `vlist` (default) if** you want a working list, grid, masonry, table, tree, or grouped view in the DOM with built-in WAI-ARIA, keyboard navigation, element pooling, and automatic 1M+ row overflow handoff.
>
> **Use `vlist/core` only if** you must own every rendered node yourself (Canvas/WebGL, SSR pre-calculation, Web Worker layout, or a bespoke framework-native component) **and** you are prepared to wire your own scroll listeners, `ResizeObserver`, keyboard navigation, ARIA roles/live regions, and any UI chrome (headers, scrollbars, selection).

---

## 6. Positioning Against TanStack Virtual and `virtua`

All facts and bundle sizes below come from published packages inspected and bundled with `Bun.build({ minify: true })` + `gzipSync` on 2026-12-14, and from each project's official README/code.

### Measured comparison

| Dimension | `vlist/core` (proposed Phase 1) | `@tanstack/virtual-core@3.21.0` | `virtua@0.56.0` |
|---|---|---|---|
| **Role** | Pure DOM-free compute engine | Headless DOM-coupled virtualizer (`@tanstack/{react,vue,solid,svelte,angular,lit}-virtual`) | Zero-config framework components (`VList`, `VGrid`, masonry) for React, Vue, Solid, Svelte, Angular |
| **Official tagline** | *(Proposed)* Zero-DOM virtualization math | *"Headless UI for virtualizing scrollable elements in TS/JS + Frameworks"* (npm) | *"A zero-config, fast and small virtual list, grid and masonry component for React, Vue, Solid, Svelte and Angular."* (README) |
| **Measured min + gzip** | **~2.0–2.4 KB gz** (1.61 KB core math measured) | **41,437 B min / 11,852 B gz (11.57 KB)** (`Virtualizer` + observers) | React `VList`: **4.13 KB gz**; Vue `VList`: **4.51 KB gz**; `virtua/unstable_core` (`createVirtualStore`): **1.03 KB gz** (full `unstable_core`: **7.80 KB gz**) |
| **DOM-free runtime & types?** | **Yes** (0 DOM refs, compiles without `lib: ["DOM"]`) | **No** (`dom=true`: ships `ResizeObserver`, `observeElementRect`, `observeElementOffset`, `elementScroll`, `windowScroll`, iOS gesture detection) | Public entries: **No**. `virtua/unstable_core` `createVirtualStore`: DOM-free, but explicitly unstable (`unstable_core`) |
| **Hot-path allocation** | **Zero** (`Int32Array` / `Float64Array` buffers) | Allocates `VirtualItem[]` in `getVirtualItems()` (clones every item object when `_holdOffset !== 0`) | Internal store + framework VDOM/component rendering |
| **Variable-size update complexity** | Two-level 512-item block prefix sums: `O(n / 512)` partial `invalidate(a, b)` | Cached measurements array (`createLazyMeasurementsView`) | Automatic measurement via `ResizeObserver` |
| **Logical scroll / >16M px** | Built-in `{ index, offsetPx }` coordinate conversions | No browser-cap / logical scroll model in `Virtualizer` | Native scroll container (no logical >16M px driver documented) |
| **Layouts** | Phase 1: 1D list; Phase 2: pure `grid`, `masonry`, `groups`, `table`, `tree` | 1D + `lanes` (masonry/grid tracks) | `VList`, `VGrid`, masonry |
| **Ecosystem & adoption** | New entry inside `vlist` | Dominant standard (1.2B+ downloads across ecosystem, 6.8K+ stars) | Growing fast, strong zero-config DX |

### Honest answer: is there a reason to choose `vlist/core` over them?

**Be candid: for a standard headless React list wired to the DOM, `vlist/core` does NOT beat `@tanstack/react-virtual` or `virtua`.** TanStack Virtual already solves DOM scroll observation, window scrolling, and iOS momentum quirks for teams that want headless DOM hooks; `virtua` already delivers zero-config native components across five frameworks in ~4.1–4.5 KB gz. Trying to out-headless TanStack Virtual for React DOM apps would be fighting on their home turf while abandoning `vlist`'s biggest strengths (batteries-included plugins, built-in WAI-ARIA, element pooling, automatic 1M+ overflow handoff).

**Where `vlist/core` DOES have a genuine, defensible reason to exist:**

1. **True non-DOM targets (Canvas, WebGL, Web Workers, SSR, terminal/custom engines):** `@tanstack/virtual-core` is 11.57 KB gz and coupled to browser DOM observers; `virtua`'s core is explicitly `unstable_core`. A ~2 KB gz, strictly DOM-free, semver-stable compute engine with zero-DOM TypeScript types fills a real gap.
2. **Strict zero-allocation hot path:** TypedArray buffers + 512-item block prefix sums for frame-budget-sensitive renderers (60/120 fps Canvas/WebGL timelines, financial grids, log viewers) where per-frame `VirtualItem[]` allocations trigger GC pauses.
3. **Built-in logical scroll coordinates (`{ index, offsetPx }`):** Ready-made RFC-012 coordinate normalization for custom renderers handling millions of rows beyond the browser's pixel cap.
4. **Shared math & escape hatch for existing `vlist` users:** Teams adopting `vlist` across an app (for tables, trees, grouped lists, accessible listboxes) who hit one bespoke surface (a Canvas timeline or a custom framework-native component) can drop down to `vlist/core` using the same package, size cache, and (in Phase 2) layout geometry — instead of installing a second virtualization library.

This aligns directly with `docs/launch-plan.md`: **batteries-included `vlist` leads adoption; `vlist/core` is a clean, low-cost companion entry shipped after launch momentum, not a strategic pivot.**

---

## 7. Implementation Plan, Tests, and Risks

### Phased rollout

| Phase | Scope | Exit criteria |
|---|---|---|
| **Phase 0 — Pure extraction** *(no public API change)* | Move `phase1Calculate` from `src/core/pipeline.ts` into `src/core/calculate.ts`; re-export internally. | `dist/index.js` byte-identical (or 0 B gz delta); all existing unit tests, `bun run size`, `bun run heap`, and all 23 `test:browser` scripts green. |
| **Phase 1 — Minimal `vlist/core`** *(post-launch, minor release)* | Add `src/core-entry.ts` (`createVirtualCore`, `createSizeCache`, logical scroll exports), `package.json` `./core` export, standalone `dist/core.js` build in `build.ts`, docs with honest tradeoffs. | All new gates below green; `vlist` base stays pinned at 10,677 B gz; `vlist/core` within its dedicated budget (~2.5 KB gz ceiling). |
| **Phase 2 — Pure layouts** *(gated on real demand after Phase 1)* | Decouple `HTMLElement` from `TableColumn` and `GroupsConfig` layout types; export pure `createGridLayout`, `createMasonryLayout`, `createGroupLayout`, `createTableLayout`, `createTreeLayout` from `vlist/core`. | Pure-ES2022 `tsc` still passes; per-layout tree-shaking + size budgets verified in `scripts/size.ts`; zero regression in `vlist` table/groups/grid/masonry/tree browser suites. |
| **Phase 3 — Thin headless framework recipes / bindings** *(optional, demand-driven)* | Start with docs recipes (~35 LOC per framework). Only ship code bindings if users ask and Phase 1 API has settled for 2+ minor releases. | Separate from `vlist/{react,vue,svelte,solid}`; never replaces batteries-included adapters. |

### Verification & test gates

1. **Unit suite (`test/core-entry/`):**
   - Fixed, variable, and `gap > 0` size caches; `invalidateSizes` partial block updates vs full `rebuild`.
   - `setMeasuredSize` anchor-delta math: item above viewport (returns non-zero `scrollDelta`), item inside viewport (`0`), item below viewport (`0`), boundary item straddling `scrollOffset`.
   - Edge cases: `totalItems = 0`, `containerSize = 0`, degenerate `itemSize = 0` (`windowClamped` ceiling), logical overflow/underflow normalization, `getScrollTarget` for `"start" | "center" | "end" | "auto"`.
2. **Non-DOM TypeScript gate:** a dedicated `tsconfig` check (`"lib": ["ES2022"]`, **no `"DOM"`**) compiling a consumer file that imports every public symbol and type from `vlist/core`. Fails immediately if any `HTMLElement` or `Window` type leaks in.
3. **Zero-DOM bundle gate (`build.ts`):** asserts `dist/core.js` contains zero DOM tokens (`document.`, `window.`, `HTMLElement`, `ResizeObserver`, `getBoundingClientRect`), zero `CORE_MARKER`, and zero `pan-x pinch-zoom`. Uses `forceInclusionWrapper` / `sourceValueExports` so `.d.ts` and `.js` value exports cannot drift.
4. **Zero-allocation heap gate (`scripts/heap.ts`):** drives 10,000 `setScrollOffset` + `calculate` + `forEachVisible` iterations and asserts zero steady-state heap growth.
5. **Size & tree-shaking gate (`scripts/size.ts`):** adds `vlist/core` scenario(s) with fixed gzip budgets, verifies `vlist` base does not grow by a single byte, and (in Phase 2) verifies unused layouts tree-shake out cleanly.
6. **Real-browser integration gate (`scripts/core-browser.mjs` in `test:browser`):** mounts a minimal native-scrolling DOM host driven solely by `vlist/core` in Chromium (fixed list, variable list with `ResizeObserver` + `setMeasuredSize` anchor compensation while scrolling up, and `getScrollTarget` jumps), asserting pixel-exact row alignment and zero scroll-jump jitter.

### Risks — tied to incidents we have already lived through

| Risk | Precedent we lived through | Concrete mitigation |
|---|---|---|
| **Shared-math extraction silently breaks a DOM feature in a way unit tests cannot see** | **3.9.1–3.11.0 table regression** (`reviews/postmortem-table-3.9.1.md`): happy-dom did no layout and unit tests asserted broken inline styles while column drag failed in real browsers for 3 releases. | Phase 0 extraction touches no DOM layout; must pass the entire 23-script `test:browser` suite (including `table-reorder-align-browser.mjs` and `table-features-browser.mjs`). Phase 1 adds `scripts/core-browser.mjs` to `test:browser`. |
| **Sharing a chunk between `dist/index.js` and `dist/core.js` bloats the flagship `vlist` base** | **RFC-015 chunk-split regression** (`RFC-015-Overflow-Handoff.md:70–72`): letting the bundler split helpers shared with the synthetic driver cost `dist/index.js` **+446 B gzipped**. | Build `dist/core.js` standalone (like `dist/internals.js`) while `dist/index.js` keeps inlining; enforce the existing 10,677 B gz base ceiling in `scripts/size.ts`. |
| **Platform/DOM type leaks break non-DOM or older-environment consumers at build time** | **`#573`/`#578` (`vlist/svelte/attach`):** importing `svelte/attachments` in `vlist/svelte` broke Svelte 4 builds (`Could not resolve`); today `table/types.ts:43` and `GroupsConfig` already leak `HTMLElement`. | Dedicated `"lib": ["ES2022"]` (no DOM) `tsc --noEmit` check in CI + build-time DOM-token scan on `dist/core.js`. |
| **Barrel re-exports vanish from `.js` while remaining in `.d.ts`** | **`build.ts:73–76` (`DEFAULT_SEARCH_TEXT`):** Bun tree-shook a re-export barrel while `.d.ts` still advertised the value, causing runtime link failures. | Drive `src/core-entry.ts` through `forceInclusionWrapper` / `sourceValueExports` in `build.ts`, plus a runtime import smoke test against built `dist/core.js`. |
| **Scope creep from Option A into Option B/C** | **2026-12-08 "fewer plugins" discipline** (`decisions.md`): sprawling entrypoints and overlapping abstractions dilute the core pitch and multiply test/review load. | Document non-goals explicitly in RFC-016 and `vlist/core` docs; keep `selection`, `data`, and `table` plugin state out of `vlist/core`. |
| **Turning adapters into native-component libraries multiplies framework CI/release traps** | **4-adapter port traps** (`docs/adapters.md:45–127`): Solid `--conditions browser` SSR failures, `file:../vlist` leakage, duplicate lockfiles across 4 repos. | Keep `vlist/{react,vue,svelte,solid}` as thin ~70 LOC wrappers over batteries-included `vlist`; offer only docs recipes for headless framework wiring until proven needed. |

---

## Open Questions for the Owner

1. **Confirm Option A:** Do you approve keeping `vlist/core` strictly compute-only (no headless plugins, `vlist` stays batteries-included on top of the shared internal math)?
2. **Timing:** Should Phase 1 ship after the public launch per `docs/launch-plan.md` (Phase 4), or should we pull Phase 0 + Phase 1 (~2 KB gz compute core) forward into `3.12`?
3. **Phase 2 layouts:** Should `vlist/core` stop at the 1D list compute core (`createVirtualCore` + `SizeCache` + logical scroll), or also promote the five pure layouts (`grid`, `masonry`, `groups`, `table`, `tree`) under semver once their `HTMLElement` type leaks are cleaned up?
4. **Relationship to `vlist/internals`:** Keep `vlist/internals` as-is (explicitly unstable, includes DOM helpers) alongside semver-stable `vlist/core`, or plan to deprecate overlapping compute exports from `vlist/internals` in 4.0?
