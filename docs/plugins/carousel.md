---
created: 2026-06-06
updated: 2026-12-13
status: published
---

# Carousel

Infinite-loop scrolling with snap-to-item, aligned with [Material Design 3 Carousel](https://m3.material.io/components/carousel/overview) patterns.

```ts
import { createVList, carousel } from "vlist";

const list = createVList({
  container: "#app",
  item: { height: 400, template: renderSlide },
  items: slides,
}, [carousel()]);

list.on("carousel:change", ({ index }) => {
  console.log("Active slide:", index);
});
```

The 3.10.0 release measured 19,677 bytes gzipped for the base list with `carousel()`, up from 16.0 KB in the previous release. The [bundle size table](/docs/bundle-size) tracks the installed release.

## Config

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `variant` | `CarouselVariant \| SlotConfig \| SlotConfigResolver` | `"full"` | Layout variant name, a `SlotConfig` object, or a resolver function |
| `snap` | `boolean` | `true` (`false` for `"free"`) | Land on a slide after input. The built-in `"full"` variant always snaps. |
| `snapDuration` | `number` | unset | Override spring navigation with a timed animation in milliseconds. |
| `snapEasing` | `(t: number) => number` | unset | Easing for timed navigation. Setting only the easing uses a 400 ms duration. |
| `peek` | `number \| string \| "auto"` | `"auto"` | Visible peek of adjacent items (px, `"20%"`, or `"auto"`) |
| `gap` | `number` | `0` | Gap between items in px |
| `wheel` | `boolean` | `false` | Let a vertical wheel turn a horizontal carousel. By default it scrolls the page. Wheel and swipe input along the carousel axis always move the slides. |
| `features` | `readonly CarouselFeature[]` | none | Optional capabilities, such as `[carouselKeylines()]`. |
| `initialIndex` | `number` | `0` | Initial item index |

```ts
type CarouselVariant = "full" | "hero" | "hero-center" | "multi" | "uncontained" | "static" | "free" | (string & {});
```

The type accepts any string — built-in names are autocompleted, but you can pass any name registered via `registerPreset()`.

### Custom variant

There are three ways to define a custom layout:

**Inline `SlotConfig`** — a fixed slot layout:

```ts
carousel({
  variant: { slots: [0.7, 0.2, 0.1], focalSlot: 0 },
});
```

**`SlotConfigResolver` function** — a dynamic resolver that receives the container size and peek value:

```ts
carousel({
  variant: (containerSize, peek) => ({
    slots: [0.6, 0.4],
    focalSlot: 0,
  }),
});
```

**Registered preset** — a named resolver added to the global registry (see [Presets](#presets)).

## Variants

| Variant | Description | Snap |
|---------|-------------|------|
| `"full"` | Each slide stays the size of the container as the next pushes it out, separated by `gap`. Each slide’s text fades in proportion to how much is visible. | Always |
| `"hero"` | One large item + one small peek item | On by default |
| `"hero-center"` | One large centered item + two small peek items | On by default |
| `"multi"` | Multiple visible items: large + medium + small | On by default |
| `"uncontained"` | Single-size items scroll past the container edge | On by default |
| `"multi-aspect"` | Variable-width items using native aspect ratios, no layout engine | On by default |
| `"free"` | Items of various widths scroll freely by default | Off by default |
| `"static"` | Items use their native size, no layout engine | On by default |

## Keylines

```ts
import { carousel, carouselKeylines } from "vlist";

const hero = carousel({ variant: "hero", features: [carouselKeylines()] });
```

With keylines, `"multi"`, `"hero"` and `"hero-center"` fit large, medium and small slides to the container. Each slide changes size as it moves through those positions. Small slides measure 40–56 px unless you set `peek`. Under `"uncontained"`, slides keep the size supplied by the list. With reduced motion enabled, keyline slides have a single size and move without animation.

Omit the feature to use the slot presets. Bundlers can leave the keyline code out when you do not import it. A custom resolver registered over `"full"` still controls that variant’s layout.

## Presets

Presets are named `SlotConfigResolver` functions stored in a global registry. Built-in variants (`full`, `hero`, `hero-center`, `multi`, `uncontained`) are pre-registered — you can add your own or override existing ones.

```ts
import { registerPreset, getPreset, resolvePreset } from "vlist";
```

| Function | Description |
|----------|-------------|
| `registerPreset(name, resolver)` | Register a named preset. Overwrites any existing preset with the same name. |
| `getPreset(name)` | Get a resolver by name, or `undefined` if not registered. |
| `resolvePreset(name, containerSize, peek)` | Resolve a name to a `SlotConfig`. Returns `null` if the name is unknown or the resolver returns `null`. |

```ts
type TextFade = "role" | "viewport" | "size";

interface SlotConfig {
  slots: number[];
  focalSlot: number;
  textFade?: TextFade;  // default: "role"
}

type SlotConfigResolver = (containerSize: number, peek: number) => SlotConfig | null;
```

A resolver returning `null` means "no layout engine" — the plugin falls back to variable-width item rendering (used by `multi-aspect` and `static` variants, which are not registered as presets).

### Registering a custom preset

```ts
import { registerPreset, full } from "vlist";

// A new preset with custom slot proportions
registerPreset("panorama", (containerSize, peek) => ({
  slots: [0.8, 0.1, 0.1],
  focalSlot: 0,
}));

// An alias for an existing preset
registerPreset("full-h", full);

// Use it by name
carousel({ variant: "panorama" });
```

### Built-in preset exports

Each built-in preset is also exported as a named `SlotConfigResolver` function for direct use:

```ts
import { full, hero, heroCenter, multi, uncontained } from "vlist";

const config = hero(800, 56);
// { slots: [0.93, 0.07], focalSlot: 0 }
```

## Methods

| Method | Description |
|--------|-------------|
| `next(step?, options?)` | Advance by `step` items (default 1). Smooth by default; pass `{ behavior: "auto" }` for instant. |
| `prev(step?, options?)` | Go back by `step` items (default 1). Smooth by default; pass `{ behavior: "auto" }` for instant. |
| `goTo(index, options?)` | Navigate to a specific item. Instant by default; pass `{ behavior: "smooth" }` to animate. Options: `{ direction, behavior, duration }` |
| `getCarouselState()` | Returns `{ index, scrollPosition }` |

Animated navigation and arrow keys use the same spring as a drag release. Press Next twice while moving and the target advances twice without stopping in between. Set `snapDuration` or `snapEasing` for timed navigation, or pass a duration for an individual move, for example `list.goTo(4, { behavior: "smooth", duration: 250 })`.

### goTo direction

| Direction | Behavior |
|-----------|----------|
| `"auto"` | Shortest path (default) |
| `"forward"` | Always scroll forward, wrapping if needed |
| `"backward"` | Always scroll backward, wrapping if needed |

## Events

| Event | Payload |
|-------|---------|
| `carousel:change` | `{ index, scrollPosition }` — emitted when the focal item changes |

## CSS variables

Updated per rendered element on every scroll frame:

| Variable | Type | Description |
|----------|------|-------------|
| `--vlist-carousel-progress` | 0–1 | Distance from focal center |
| `--vlist-carousel-offset` | integer | Signed item distance from focal |
| `--vlist-carousel-role` | string | `"large"`, `"medium"`, or `"small"` |
| `--vlist-carousel-role-weight` | 0–1 | Text overlay visibility weight — driven by the preset's `textFade` mode (see below) |
| `--vlist-carousel-width` | px | Dynamic item width |
| `--vlist-carousel-focal-width` | px | Focal slot width (constant per preset) — use to stabilize media sizing |
| `--vlist-carousel-radius` | px | Read by `vlist-carousel.css` for slide border-radius |

### `textFade`

The `textFade` option on `SlotConfig` controls how `--vlist-carousel-role-weight` is computed:

| Mode | Behavior | Used by |
|------|----------|---------|
| `"role"` (default) | `1 - progress` for large items, `0` for medium/small. Text is visible on the focal item and fades during transitions. | `hero`, `hero-center`, `multi` |
| `"viewport"` | Visibility ratio — how much of the item is inside the viewport. Text fades in as an item enters and out as it leaves. | Built-in `full` and `multi-aspect` |
| `"size"` | Ratio of the item's rendered size to the focal slot's size. Text fades when items shrink at the edges and appears when they grow. | `uncontained` |

Use the variable in CSS to drive overlay opacity:

```css
.slide__overlay {
  opacity: var(--vlist-carousel-role-weight, 0);
}
```

Use these variables in your CSS for scroll-driven effects:

```css
.slide {
  opacity: calc(1 - var(--vlist-carousel-progress) * 0.4);
  filter: grayscale(var(--vlist-carousel-progress));
}
```

## Custom features

A `CarouselFeature` receives the per-list `CarouselHost`. Set its `layout` callback to supply a `CarouselLayout` for the container, or return `null` to keep the default layout. See [Exports](/docs/exports#types-public) for the 3.10.0 type imports.

## Stylesheet

Optional structural styles for carousel slides. Handles media stabilization (no image "breathing" during transitions), overlay visibility, and text truncation:

```ts
import "vlist/styles/carousel";
```

The root has `vlist--draggable` and gains `vlist--dragging` during a drag. The stylesheet supplies grab and grabbing cursors. The viewport disables text selection and allows pinch zoom and cross-axis panning (horizontal carousels use `touch-action: pinch-zoom pan-y`).

Add the `vlist-carousel-slide` classes to your template:

```html
<div class="vlist-carousel-slide">
  <img class="vlist-carousel-slide__media" src="..." />
  <div class="vlist-carousel-slide__overlay">
    <span class="vlist-carousel-slide__title">Title</span>
    <span class="vlist-carousel-slide__subtitle">Subtitle</span>
  </div>
</div>
```

Set `--vlist-carousel-radius` on the slide to control border-radius:

```css
.my-slide { --vlist-carousel-radius: 28px; }
```

## How it works

The plugin creates a **repeating virtual scroll window** — the content is repeated across multiple cycles with items mapped via modulo. Scrolling past the last item seamlessly continues to the first.

Since 3.10, the carousel handles input and advances its logical position with its own engine under every `scroll.mode`, including when imported through `vlist/synthetic`. It wraps by whole laps as you move. The carousel does not use a native scroller along its axis or load the synthetic driver. Setting `scroll: { mode: "synthetic" }` still reports `scroll:mode`.

## Input

Drag along the carousel’s axis with a mouse, finger or pen. A cross-axis touch pans the page. At 400 px/s or faster, releasing throws the carousel forward in the direction of travel. A single-slide layout advances one slide. A multi-slide layout can travel farther with a faster throw. With snapping enabled, a slower release settles on the nearest slide on a spring without bounce.

Press a moving carousel to catch it. The click that ends a drag or catch is suppressed. With snapping enabled, clicking another slide brings it forward. Several clicks in succession take you to the last slide clicked.

On a snapping carousel, wheel deltas accumulate over one gesture. Even a small turn advances to the first slide in its path, and larger turns can carry it farther. The carousel springs to that target without snapping back to the slide where the gesture started. With `snap: false`, the carousel follows the wheel directly.

## Compatibility

Every combination below has been measured. The ones marked incompatible throw at
creation, so you find out immediately rather than through a list that renders
wrongly.

| Plugin | Status |
|--------|--------|
| `selection()` | Compatible — logical indices, ARIA stays at real count |
| `a11y()` | Compatible |
| `scrollbar()` | Compatible (lap progress indicator) |
| `autosize()` | Compatible |
| `snapshots()` | Compatible — a restore lands in the home lap |
| `transition()` | Compatible |
| `data()` | Compatible |
| `grid()` | **Not compatible** — two layout owners; creation throws |
| `table()` | **Not compatible** — two layout owners; creation throws |
| `masonry()` | **Not compatible** — two layout owners; creation throws |
| `tree()` | **Not compatible** — two layout owners; creation throws |
| `groups()` | **Not compatible** — infinite wrap doesn't map to grouped sections |
| `page()` | **Not compatible** — page scrolling cannot wrap; creation throws |
| `search()` | **Not yet** — filter mode replaces the accessors the carousel window owns, and the laps do not come back when the query is cleared. Creation throws today; this one is fixable and may be allowed in a later release |
| `sortable()` | **Not yet** — a drop is computed in the carousel's virtual index space, so it reports an index outside the list. Creation throws today; also fixable |

The distinction in the last two rows is deliberate. A searchable carousel and a
sortable carousel are reasonable things to want, and both are broken for reasons
that can be fixed rather than fundamental ones. They throw now because a clear
error beats a list that silently corrupts itself, and allowing a combination
later breaks nobody while forbidding one later breaks everybody who shipped it.

## Accessibility

- Tab focuses the first carousel item
- Arrow keys navigate between items
- Container has `role="region"`, items labeled "item X of N"
- `prefers-reduced-motion` disables item size transitions
- RTL horizontal layout swaps arrow key directions

## Notes

- `list.total`, click events, selection, and ARIA always report the **real item count** — the virtual cycles are strictly internal
- Empty lists render nothing; all methods no-op
- Single-item lists render one item; `next`/`prev` no-op
- `getScrollPosition()` returns a normalized offset within one lap
- If the container collapses to zero along the scroll axis (for example, in a hidden tab), the carousel remembers its slide and lays it out again when shown.

### Known limits in 3.10.0

- If slides arrive asynchronously, create the carousel once you have at least two items. Starting with zero or one and filling it later with `setItems()` leaves drag and wrap inactive. [Issue #565](https://github.com/floor/vlist/issues/565)
- After a slide click, a press during later button or keyboard navigation can take a hold or a drag to stop the strip. A cross-axis touch while moving toward a clicked slide can interrupt it and settle on a different slide. [Issue #569](https://github.com/floor/vlist/issues/569)
- The 3.10.0 input changes were verified in headless Chromium. Safari, Firefox and physical touch devices remain unverified.

## Examples

- [Carousel](/examples/carousel) — select Hero and toggle **Material keylines** to compare the layouts. Turn on **Vertical wheel turns horizontal slides** to try wheel input.
- [Plugin Wizard](/examples/plugin-wizard) — carousel-powered plugin explorer with dots, prev/next, and orientation toggle
