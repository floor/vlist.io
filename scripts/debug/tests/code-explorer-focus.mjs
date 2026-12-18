/**
 * Browser test: Code Explorer moves focus to the symbol list on a deliberate
 * file pick (click or Enter/Space) so typing filters immediately in all Bar
 * modes, while keeping focus on the tree during load and arrow navigation.
 *
 * Usage:
 *   VLIST_BASE=http://localhost:4500 bun scripts/debug/tests/code-explorer-focus.mjs
 */

import { run } from "../runner.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function readState(page) {
  return page.evaluate(() => {
    const sc = document.querySelector("#symbol-container");
    const tc = document.querySelector("#tree-container");
    const ae = document.activeElement;
    const rows = sc ? [...sc.querySelectorAll("[data-index]")] : [];
    const inp = sc?.querySelector(".vlist-search__input");
    return {
      renderedRows: rows.length,
      setSize: rows[0]?.getAttribute("aria-setsize") ?? null,
      activeTag: ae?.tagName ?? null,
      activeClass: ae?.className ?? "",
      focusInSymbols: !!(sc && ae && sc.contains(ae)),
      focusInTree: !!(tc && ae && tc.contains(ae)),
      inputVal: inp ? inp.value : null,
      barHidden: sc?.querySelector(".vlist-search")?.classList.contains("cx-search--hidden") ?? null,
    };
  });
}

async function setBar(page, val) {
  await page.select("#cx-search-bar", val);
  await wait(250);
}

async function clickTreeRow(page, text) {
  const ok = await page.evaluate((t) => {
    const hit = [...document.querySelectorAll("#tree-container [data-index]")]
      .find((r) => r.textContent?.includes(t));
    if (!hit) return false;
    hit.click();
    return true;
  }, text);
  if (!ok) throw new Error(`tree row not found: ${text}`);
  await wait(250);
}

await run("/examples/code-explorer", { settle: 1000 }, async (s) => {
  const { page } = s;
  const failures = [];
  const check = (name, cond, detail) => {
    if (!cond) failures.push(`${name}: ${JSON.stringify(detail)}`);
    else console.log(`  ✓ ${name}`);
  };

  // 0. Load must not steal focus to symbols
  const onLoad = await readState(page);
  check("on load focus not stolen", !onLoad.focusInSymbols, onLoad);

  // 1. Bar = Hidden, click file -> focus moves to symbol list, typing filters, 1 Backspace restores
  await setBar(page, "hidden");
  await clickTreeRow(page, "constants.ts");
  const hiddenAfterPick = await readState(page);
  check("hidden: focus moves into symbol list on click", hiddenAfterPick.focusInSymbols, hiddenAfterPick);
  await page.keyboard.type("load", { delay: 20 });
  await wait(200);
  const hiddenAfterMatch = await readState(page);
  check("hidden: typing 'load' filters to 9 rows", hiddenAfterMatch.renderedRows === 9, hiddenAfterMatch);
  await page.keyboard.type("ddddd", { delay: 20 });
  await wait(200);
  const hiddenAfterPast = await readState(page);
  check("hidden: typing 'ddddd' gives 0 rows", hiddenAfterPast.renderedRows === 0 && hiddenAfterPast.focusInSymbols, hiddenAfterPast);
  await page.keyboard.press("Backspace");
  await wait(200);
  const hiddenAfterBs = await readState(page);
  check("hidden: 1 Backspace restores 9 rows", hiddenAfterBs.renderedRows === 9 && hiddenAfterBs.focusInSymbols, hiddenAfterBs);

  // 2. Keyboard-only in Bar = Hidden: focus tree, ArrowDown stays in tree, Enter on file moves focus & filters
  await page.reload({ waitUntil: "networkidle0" });
  await wait(400);
  await setBar(page, "hidden");
  await page.focus("#tree-container .vlist-content");
  await wait(100);
  // First ArrowDown moves onto src (or constants.ts if src already active); press until constants.ts is selected.
  for (let i = 0; i < 3; i++) {
    const cur = await page.evaluate(() => document.querySelector("#cx-context")?.textContent?.trim() ?? "");
    if (cur.includes("constants.ts")) break;
    await page.keyboard.press("ArrowDown");
    await wait(150);
  }
  const afterArrow = await readState(page);
  check("keyboard: ArrowDown onto constants.ts keeps focus in tree", afterArrow.focusInTree && afterArrow.setSize === "30", afterArrow);
  await page.keyboard.press("Enter");
  await wait(200);
  const afterEnter = await readState(page);
  check("keyboard: Enter on file moves focus into symbol list", afterEnter.focusInSymbols, afterEnter);
  await page.keyboard.type("load", { delay: 20 });
  await wait(200);
  const kbdMatch = await readState(page);
  check("keyboard: typing 'load' after Enter filters to 9 rows", kbdMatch.renderedRows === 9, kbdMatch);

  // 3. Bar = Auto: click file -> focus in symbol list, typing opens bar and filters
  await page.reload({ waitUntil: "networkidle0" });
  await wait(400);
  await setBar(page, "auto");
  await clickTreeRow(page, "constants.ts");
  const autoPick = await readState(page);
  check("auto: focus moves into symbol list on click", autoPick.focusInSymbols, autoPick);
  await page.keyboard.type("load", { delay: 20 });
  await wait(200);
  const autoMatch = await readState(page);
  check("auto: typing 'load' opens bar and filters to 9 rows", autoMatch.renderedRows === 9 && autoMatch.barHidden === false, autoMatch);

  // 4. Bar = Visible: click file -> input gets focus and typing filters
  await page.reload({ waitUntil: "networkidle0" });
  await wait(400);
  await setBar(page, "visible");
  await clickTreeRow(page, "constants.ts");
  const visPick = await readState(page);
  check("visible: search input gets focus on click", visPick.activeTag === "INPUT" && visPick.focusInSymbols, visPick);
  await page.keyboard.type("load", { delay: 20 });
  await wait(200);
  const visMatch = await readState(page);
  check("visible: typing 'load' filters to 9 rows", visMatch.renderedRows === 9 && visMatch.inputVal === "load", visMatch);

  // 5. Bar = Disabled: click file -> focus moves to symbol list cleanly
  await page.reload({ waitUntil: "networkidle0" });
  await wait(400);
  await setBar(page, "disabled");
  await clickTreeRow(page, "constants.ts");
  const disPick = await readState(page);
  check("disabled: focus moves into symbol list on click", disPick.focusInSymbols, disPick);

  // 6. Tree type-ahead then Enter: updates aria-selected on the picked file, moves focus to symbols, and filters
  await page.reload({ waitUntil: "networkidle0" });
  await wait(400);
  await setBar(page, "hidden");
  await page.focus("#tree-container .vlist-content");
  await wait(100);
  // ArrowDown onto constants.ts first so it is selected, then type-ahead "i" to jump focus to index.ts.
  for (let i = 0; i < 3; i++) {
    const cur = await page.evaluate(() => document.querySelector("#cx-context")?.textContent?.trim() ?? "");
    if (cur.includes("constants.ts")) break;
    await page.keyboard.press("ArrowDown");
    await wait(150);
  }
  await page.keyboard.press("i");
  await wait(200);
  await page.keyboard.press("Enter");
  await wait(250);
  const taAfterEnter = await page.evaluate(() => {
    const tc = document.querySelector("#tree-container");
    const sc = document.querySelector("#symbol-container");
    const ae = document.activeElement;
    const selectedIds = tc
      ? [...tc.querySelectorAll('[data-id][aria-selected="true"]')].map((el) => el.getAttribute("data-id"))
      : [];
    const ctx = document.querySelector("#cx-context")?.textContent?.trim() ?? "";
    return {
      selectedIds,
      ctx,
      focusInSymbols: !!(sc && ae && sc.contains(ae)),
    };
  });
  check(
    "type-ahead then Enter: moves aria-selected onto index.ts and focuses symbol list",
    taAfterEnter.focusInSymbols && taAfterEnter.ctx.includes("index.ts") && taAfterEnter.selectedIds.includes("src/index.ts"),
    taAfterEnter,
  );

  // 7. Modifier + Enter (Ctrl+Enter) on a file in the tree does not steal focus
  await page.focus("#tree-container .vlist-content");
  await wait(100);
  await page.keyboard.down("Control");
  await page.keyboard.press("Enter");
  await page.keyboard.up("Control");
  await wait(150);
  const afterCtrlEnter = await readState(page);
  check("modifier: Ctrl+Enter keeps focus in tree", afterCtrlEnter.focusInTree && !afterCtrlEnter.focusInSymbols, afterCtrlEnter);

  if (failures.length > 0) {
    console.error("\nFailures:\n  " + failures.join("\n  "));
    return { pass: false };
  }
  return { pass: true };
});
