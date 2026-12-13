---
created: 2026-02-12
updated: 2026-12-13
status: published
---

# Bundle Size

All measurements are for ESM output with minification enabled. Gzipped delta is the cost of adding that plugin on top of the base bundle.

## Size Table

| Plugin | Minified | Gzipped | Delta |
|--------|----------|---------|-------|
| Base (`createVList`) | {{size:base:min}} KB | {{size:base:gz}} KB | — |
| `vlist/synthetic` entry (deprecated) | {{size:synthetic:min}} KB | {{size:synthetic:gz}} KB | +{{size:synthetic:delta}} KB |
| a11y | {{size:a11y:min}} KB | {{size:a11y:gz}} KB | +{{size:a11y:delta}} KB |
| selection | {{size:selection:min}} KB | {{size:selection:gz}} KB | +{{size:selection:delta}} KB |
| data | {{size:data:min}} KB | {{size:data:gz}} KB | +{{size:data:delta}} KB |
| scrollbar | {{size:scrollbar:min}} KB | {{size:scrollbar:gz}} KB | +{{size:scrollbar:delta}} KB |
| sortable | {{size:sortable:min}} KB | {{size:sortable:gz}} KB | +{{size:sortable:delta}} KB |
| groups | {{size:groups:min}} KB | {{size:groups:gz}} KB | +{{size:groups:delta}} KB |
| page | {{size:page:min}} KB | {{size:page:gz}} KB | +{{size:page:delta}} KB |
| snapshots | {{size:snapshots:min}} KB | {{size:snapshots:gz}} KB | +{{size:snapshots:delta}} KB |
| transition | {{size:transition:min}} KB | {{size:transition:gz}} KB | +{{size:transition:delta}} KB |
| autosize | {{size:autosize:min}} KB | {{size:autosize:gz}} KB | +{{size:autosize:delta}} KB |
| search | {{size:search:min}} KB | {{size:search:gz}} KB | +{{size:search:delta}} KB |
| carousel | {{size:carousel:min}} KB | {{size:carousel:gz}} KB | +{{size:carousel:delta}} KB |
| **Layout** | | | |
| grid | {{size:grid:min}} KB | {{size:grid:gz}} KB | +{{size:grid:delta}} KB |
| table | {{size:table:min}} KB | {{size:table:gz}} KB | +{{size:table:delta}} KB |
| masonry | {{size:masonry:min}} KB | {{size:masonry:gz}} KB | +{{size:masonry:delta}} KB |
| tree | {{size:tree:min}} KB | {{size:tree:gz}} KB | +{{size:tree:delta}} KB |

The synthetic driver is not in the base. A list that goes synthetic, with `scroll.mode:
"synthetic"` or `"auto"` past the browser's size limit, downloads it as a separate file,
`synthetic-driver.js` — **6.5 KB gzipped**, the first time it needs it. That is the published
3.10.0 package's `dist/synthetic-driver.js`: 16,560 B minified, 6,485 B gzipped with Bun's
`gzipSync` (6,441 B with `gzip -9`).

A package-size service such as Bundlephobia measures a package's root entry. vlist's root entry exports every plugin, so its figure is the whole library rather than what an app ships. An app pays the base, **{{size:base:gz}} KB gzipped**, plus only the plugins it imports.

## Tree-Shaking

Only imported plugins are bundled. Dead code elimination has been verified for all 16 plugins.

Example: importing only `createVList` + `selection` produces a **{{size:selection:gz}} KB** gzipped bundle — no cost for unused plugins.

```ts
// Only createVList + selection are bundled — nothing else
import { createVList, selection } from "vlist";
```

## Measuring

```bash
bun run size
```
