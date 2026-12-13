// src/server/config/assets.ts
// Stamp a version onto the asset URLs a page asks for.
//
// The server caches by path. `/styles/*` is served `static` (7 days) and
// `/dist/*` `immutable` (a year), and neither URL carried anything that
// changes when the file does: after a deploy a browser paired the new HTML
// with the stylesheet or bundle it already had — on 2026-12-13 the docs pages
// rendered the version switcher as loose v1/v2 labels and the search box as a
// bare input, and a rebuilt `vlist.css` could not reach anyone who had loaded
// the demos before.
//
// A `?v=` key is what makes a long cache safe. `/styles/*` changes with a
// deploy, so it is keyed on ASSET_VERSION (site version plus the deploy's
// commit). `/dist/vlist.css` and `/dist/index.js` change with a vlist release,
// so they are keyed on the package version the site serves.

import { ASSET_VERSION, vlistVersion } from "../config";

/** `/styles/x.css` in an href or a template literal: same deploy, new content. */
const SITE_ASSETS = /(["'])(\/styles\/[\w.-]+\.css)(?![\w.-]|\?v=)/g;
/** The library's own files, which move only when the package does: the entry, and
 *  the stylesheet of the base plus one per plugin (`vlist-table.css` is 3.10.1's fix). */
/** The library's stylesheets and entry. Stylesheets take `?v=`; the entry takes a
 *  `/dist/v<version>/` prefix, so the chunk it imports relatively is versioned too. */
const LIBRARY_STYLES = /(["'])(\/dist\/vlist(?:-[\w-]+)?\.css)(?![\w.-]|\?v=)/g;
const LIBRARY_ENTRY = /(["'])\/dist\/index\.js(?![\w.-]|\?v=)/g;
/** The subpath mapping in the import map (`"vlist/": "/dist/"`). */
const LIBRARY_PREFIX = /(["'])\/dist\/(?=["'])/g;

/**
 * Add a version to every site and library asset URL in `source` — a template
 * read from disk, or a fragment a renderer builds. Idempotent: a URL that
 * already carries `?v=` is left alone.
 */
export function stampAssets(source: string): string {
  return source
    .replace(SITE_ASSETS, `$1$2?v=${ASSET_VERSION}`)
    .replace(LIBRARY_STYLES, `$1$2?v=${vlistVersion()}`)
    .replace(LIBRARY_ENTRY, `$1/dist/v${vlistVersion()}/index.js`)
    .replace(LIBRARY_PREFIX, `$1/dist/v${vlistVersion()}/`);
}
