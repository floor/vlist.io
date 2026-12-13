import { describe, test, expect } from "bun:test";
import { resolve } from "node:path";
import { stampAssets } from "../../src/server/config/assets";
import { loadShell } from "../../src/server/renderers/base";

describe("stampAssets", () => {
  test("versions a site stylesheet by the deploy's asset version", () => {
    const out = stampAssets('<link rel="stylesheet" href="/styles/ui.css" />');
    expect(out).toMatch(/href="\/styles\/ui\.css\?v=[^"]+"/);
  });

  test("versions the library's stylesheet and entry by the package version", () => {
    const out = stampAssets('<link rel="stylesheet" href="/dist/vlist.css" />\n"vlist": "/dist/index.js",');
    expect(out).toMatch(/\/dist\/vlist\.css\?v=[^"]+"/);
    expect(out).toMatch(/\/dist\/index\.js\?v=[^"]+"/);
    // The two keys are different in kind: a deploy renames the first, a release the second.
    const styles = /\/styles\/ui\.css\?v=([^"]+)/.exec(stampAssets('"/styles/ui.css"'))?.[1];
    const library = /\/dist\/vlist\.css\?v=([^"]+)/.exec(stampAssets('"/dist/vlist.css"'))?.[1];
    expect(styles).toBeString();
    expect(library).toBeString();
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
    expect(/"vlist": "\/dist\/index\.js"/.test(shell)).toBe(false);
  });
});
