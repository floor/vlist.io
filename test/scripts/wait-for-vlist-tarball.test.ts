import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../../scripts/wait-for-vlist-tarball.sh");

// The fake curl records the URL it was given and answers with the next status
// from CURL_CODES. It never touches the network: the real registry runs are
// the dry run quoted on the pull request.
function run(version: string, statuses: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vlist-tarball-wait-"));
  const log = join(dir, "curl.log");
  const codes = join(dir, "codes");
  const fake = join(dir, "curl");
  writeFileSync(log, "");
  writeFileSync(codes, statuses.length > 0 ? `${statuses.join("\n")}\n` : "");
  writeFileSync(
    fake,
    `#!/bin/sh
url=
for arg in "$@"; do url=$arg; done
printf '%s\\n' "$url" >> "$CURL_LOG"
code=$(head -n 1 "$CURL_CODES" 2>/dev/null || true)
if [ -n "$code" ]; then
  tail -n +2 "$CURL_CODES" > "$CURL_CODES.next"
  mv "$CURL_CODES.next" "$CURL_CODES"
else
  code=404
fi
printf '%s' "$code"
`,
    { mode: 0o755 },
  );
  const result = Bun.spawnSync(["bash", script, version], {
    env: {
      ...process.env,
      CURL_BIN: fake,
      CURL_LOG: log,
      CURL_CODES: codes,
      WAIT_INTERVAL: "1",
      WAIT_TIMEOUT: "2",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    urls: readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0),
  };
}

test("a tarball that is already 200 returns at once", () => {
  const result = run("3.9.0", ["200"]);
  expect(result.exitCode).toBe(0);
  expect(result.urls).toEqual(["https://registry.npmjs.org/vlist/-/vlist-3.9.0.tgz"]);
  expect(result.stdout).toContain("https://registry.npmjs.org/vlist/-/vlist-3.9.0.tgz returned 200");
});

test("a cached 404 is polled until the tarball returns 200", () => {
  const result = run("3.9.0", ["404", "200"]);
  expect(result.exitCode).toBe(0);
  expect(result.urls).toEqual([
    "https://registry.npmjs.org/vlist/-/vlist-3.9.0.tgz",
    "https://registry.npmjs.org/vlist/-/vlist-3.9.0.tgz",
  ]);
});

test("a tarball that never returns 200 fails with the url and the last status", () => {
  const result = run("9.9.9", ["404"]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain(
    "https://registry.npmjs.org/vlist/-/vlist-9.9.9.tgz did not return 200 after 2s (last status: 404)",
  );
  expect(result.urls.length).toBeGreaterThan(0);
  expect(result.urls.every((url) => url === "https://registry.npmjs.org/vlist/-/vlist-9.9.9.tgz")).toBe(true);
});

test("a version that is not a plain semver is refused before any request", () => {
  const result = run("3.9.0;curl", ["200"], { WAIT_TIMEOUT: "30" });
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain("not a plain semver");
  expect(result.urls).toEqual([]);
});
