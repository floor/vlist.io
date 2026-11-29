import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const sha = "a".repeat(40);
const version = "3.8.13";
const url = "https://github.com/floor/vlist.io/actions/runs/123";

function deploy(args: string[], status = 0, returnUrl = url) {
  const result = Bun.spawnSync([
    process.execPath, "--preload", join(import.meta.dir, "fixtures/gh-preload.mjs"),
    "scripts/deploy.ts", ...args,
  ], {
    cwd: root,
    env: { ...process.env, DEPLOY_TEST_STATUS: String(status), DEPLOY_TEST_URL: returnUrl },
  });
  const stderr = result.stderr.toString();
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr,
    commands: stderr.split("\n")
      .filter((line) => line.startsWith("DEPLOY_TEST_GH "))
      .map((line) => JSON.parse(line.slice("DEPLOY_TEST_GH ".length)) as string[]),
  };
}

test("the package exposes the production deploy command", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  expect(scripts.deploy).toBe("bun run scripts/deploy.ts");
  expect(scripts["deploy:staging"]).toBeUndefined();
});

test.each([[], ["staging"], [sha], [sha, "latest"], [sha, "3.8.13-rc.1"], ["abc123", version]])(
  "requires an exact SHA and library version before invoking gh",
  (...args) => {
    const result = deploy(args);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Usage: bun run deploy");
    expect(result.commands).toEqual([]);
  },
);

test("manual deployment dispatches the exact pair and watches its own run", () => {
  const result = deploy([sha, version]);
  expect(result.exitCode).toBe(0);
  expect(result.commands).toEqual([
    ["gh", "workflow", "run", "deploy.yml", "--repo", "floor/vlist.io", "--ref", "main",
      "-f", `site_sha=${sha}`, "-f", `version=${version}`],
    ["gh", "run", "watch", "123", "--repo", "floor/vlist.io", "--exit-status"],
  ]);
  expect(result.stdout).toContain(url);
});

test("a failed production run fails the wrapper", () => {
  const result = deploy([sha, version], 1);
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toContain(url);
});

test("without a run URL the wrapper never watches a different deployment", () => {
  const result = deploy([sha, version], 0, "");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("without returning a run URL");
  expect(result.commands).toHaveLength(1);
});
