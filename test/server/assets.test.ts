import { describe, test, expect } from "bun:test";
import { resolve } from "node:path";
import { stampAssets } from "../../src/server/config/assets";
import { loadShell } from "../../src/server/renderers/base";

describe("stampAssets", () => {
  test("versions a site stylesheet by the deploy's asset version", () => {
    const out = stampAssets('<link rel="stylesheet" href="/styles/ui.css" />');
    expect(out).toMatch(/href="\/styles\/ui\.css\?v=[^"]+"/);
  });

  test("versions the library's stylesheet by the package version", () => {
    const out = stampAssets('"/dist/vlist.css"');
    expect(out).toMatch(/\/dist\/vlist\.css\?v=[^"]+"/);
    // The two keys are different in kind: a deploy renames the first, a release the second.
    const styles = /\/styles\/ui\.css\?v=([^"]+)/.exec(stampAssets('"/styles/ui.css"'))?.[1];
    const library = /\/dist\/vlist\.css\?v=([^"]+)/.exec(stampAssets('"/dist/vlist.css"'))?.[1];
    expect(styles).toBeString();
    expect(library).toBeString();
  });

  test("puts the entry under a versioned path, and the import map's prefix with it", () => {
    const out = stampAssets('"vlist": "/dist/index.js",\n"vlist/": "/dist/",');
    expect(out).toMatch(/"vlist": "\/dist\/v[0-9.]+\/index\.js"/);
    expect(out).toMatch(/"vlist\/": "\/dist\/v[0-9.]+\/"/);
    // A path prefix, not a query: the chunk the entry imports relative to itself
    // resolves under the same prefix, where a query string would not follow it.
    expect(out).not.toMatch(/index\.js\?v=/);
  });

  test("versions every plugin stylesheet the package ships", () => {
    for (const name of ["vlist", "vlist-table", "vlist-grid", "vlist-carousel", "vlist-search", "vlist-tree", "vlist-masonry", "vlist-extras"]) {
      const out = stampAssets(`"/dist/${name}.css"`);
      expect(out).toMatch(new RegExp(`"/dist/${name}\\.css\\?v=[^"]+"`));
    }
  });

  test("leaves a URL that already carries a version alone", () => {
    const once = stampAssets('"/styles/ui.css"');
    expect(stampAssets(once)).toBe(once);
    const explicit = stampAssets('"/styles/ui.css?v=abc"');
    expect(explicit).toBe('"/styles/ui.css?v=abc"');
  });

  test("leaves other assets and literal prose alone", () => {
    const source = '"/photos/1-400x300.webp" "/fonts/DIN.woff2" "styles/ui.css" "/styles/ui.css.map"';
    expect(stampAssets(source)).toBe(source);
  });

  test("stamps every stylesheet in a real shell", () => {
    const shell = loadShell(resolve("src/server/shells/base.html"));
    for (const name of ["shell", "ui", "search"]) {
      expect(new RegExp(`/styles/${name}\\.css\\?v=[^"]+`).test(shell)).toBe(true);
    }
    expect(/href="\/styles\/[a-z-]+\.css"/.test(shell)).toBe(false);
    expect(/"vlist": "\/dist\/v[0-9.]+\/index\.js"/.test(shell)).toBe(true);
  });
});
