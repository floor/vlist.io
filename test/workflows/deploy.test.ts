// test/workflows/deploy.test.ts
import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readlinkSync, lstatSync, readdirSync, statSync, existsSync, rmSync, unlinkSync, renameSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

interface Step { id?: string; name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> }
interface Workflow {
  on: Record<string, { types?: string[]; branches?: string[] } | null>;
  jobs: Record<string, {
    steps: Step[];
    concurrency?: { group?: string; queue?: string; "cancel-in-progress"?: boolean };
  }>;
}

const workflow = Bun.YAML.parse(
  readFileSync(resolve(import.meta.dir, "../../.github/workflows/deploy.yml"), "utf-8"),
) as Workflow;
const steps = workflow.jobs.deploy.steps;
const indexOf = (name: string): number => steps.findIndex((step) => step.name === name);
const script = readFileSync(resolve(import.meta.dir, "../../scripts/deploy-production.sh"), "utf8");

// A shell function's body, from its name() line to the unindented closing brace.
// The deploy script's functions sit at column 0 after YAML parses the block.
function shellFunction(name: string): string {
  const match = script.match(new RegExp(`(?:^|\\n)${name}\\(\\) \\{\\n([\\s\\S]*?)\\n\\}`));
  return match?.[1] ?? "";
}

// The deploy writes this helper to the server with a quoted heredoc. It performs
// every publication swap and the one-time migration: both are single syscalls
// (rename(2); renameat2/renamex_np exchange). Recovery runs before the helper
// exists and restores the live path with a shell rename of its own.
const helperSource: string =
  script.match(/<<'DEPLOY_SWAP'\n([\s\S]*?)\nDEPLOY_SWAP/)?.[1] ?? "";

// Production installed vlist from npm but redeployed only on a vlist.io push or
// by hand, so it served 3.1.6 through four vlist releases. vlist's publish job
// now sends `vlist-released`; this workflow answers it.
describe("production deploy follows vlist releases", () => {
  test("a vlist release triggers a deploy", () => {
    expect(workflow.on.repository_dispatch?.types).toEqual(["vlist-released"]);
    expect(workflow.on.push?.branches).toEqual(["main"]);
    expect("workflow_dispatch" in workflow.on).toBe(true);
  });

  test("a release dispatch and a vlist.io push queue instead of colliding", () => {
    expect(workflow.jobs.request.concurrency).toBeUndefined();
    expect(workflow.jobs.deploy.concurrency).toEqual({
      group: "deploy-production", queue: "max", "cancel-in-progress": false,
    });
  });

  test("the released version is installed exactly, once the registry serves it", () => {
    expect(steps[indexOf("Deploy via SSH")]?.env).toHaveProperty("VLIST_VERSION");
    expect(script).toContain("pkg.dependencies.vlist = process.argv[1]");
    expect(script).toContain("hold release_metadata_mismatch");
    expect(script).not.toContain('VLIST_SPEC="latest"');
  });

  // 3.3.1's first release deploy: `npm view` saw the version, then `bun install`
  // reported "No version matching" a minute later. The installer reads the
  // abbreviated manifest, which can lag the full one; wait on that view, and
  // retry the install itself with a bounded backoff in case it still lags.
  test("the registry wait checks the view the installer reads", () => {
    expect(script).toContain("application/vnd.npm.install-v1+json");
    expect(script).toContain("https://registry.npmjs.org/vlist");
  });

  test("the production install retries with a bounded backoff, then fails", () => {
    const install = script.slice(script.indexOf("install_ok=0"));
    expect(install).toMatch(/for try in \$\(seq 1 6\)/);
    expect(install).toContain("bun install --force --no-cache");
    expect(install).toMatch(/sleep \$\(\(try \* 10\)\)/);
    expect(install).toMatch(/after 6 attempts[\s\S]*exit 1/);
  });

  test("the sibling checkout remains on its released line", () => {
    expect(script).toContain('git -C "$VLIST_DIR" fetch origin main');
    expect(script).toContain('git -C "$VLIST_DIR" reset --hard origin/main');
    expect(script).not.toContain("origin/staging");
  });

  test("the workflow verifies the exact release stamp after purge", () => {
    const verify = "Verify released library metadata at the edge";
    expect(indexOf(verify)).toBeGreaterThan(indexOf("Purge Cloudflare cache"));
    expect(steps[indexOf(verify)]?.run).toContain("https://vlist.io/dist/version.json");
  });
});

// 3.3.1's deploy deleted node_modules, the install then failed on a registry
// lag, and the live process served /dist/* from a path that no longer existed
// for about 45 minutes. The install now runs in a side directory. Publication
// must not repeat that outage for even a moment: a pair of renames leaves the
// live path absent between them, so node_modules is a link to a generation
// directory and every publication is one rename over that link.
describe("the live path is published by one atomic operation", () => {
  const installAt = script.indexOf("bun install --force --no-cache");
  const installCwdAt = script.indexOf("cd .deploy-next && bun install");
  const failAt = script.indexOf("after 6 attempts");
  const exitAt = script.indexOf("exit 1", failAt);
  // The failure branch: from the error line to the exit that ends the script.
  const failureBranch = script.slice(failAt, exitAt);
  const publishAt = script.indexOf('\npublish_link "$generation"');
  const reloadAt = script.indexOf("\nreload_site\n", publishAt);

  test("the deploy writes one exchange helper and uses it for every publication", () => {
    expect(helperSource.length).toBeGreaterThan(100);
    expect(helperSource).toContain("renameat2");
    expect(helperSource).toContain("renamex_np");
    expect(shellFunction("publish_link")).toContain('"$APP_DIR/.deploy-swap.ts" swap');
    expect(shellFunction("migrate_to_link")).toContain('"$APP_DIR/.deploy-swap.ts" exchange');
  });

  test("the helper performs one atomic exchange and one atomic link swap", () => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-swap-"));
    const helper = join(dir, "swap.ts");
    writeFileSync(helper, helperSource);

    // Steady state: node_modules is a link; a temp link replaces it in one rename.
    for (const [name, version] of [["old", "OLD"], ["new", "NEW"]]) {
      mkdirSync(join(dir, name, "vlist/dist"), { recursive: true });
      writeFileSync(join(dir, name, "vlist/dist/version.json"), version);
    }
    symlinkSync("old", join(dir, "node_modules"));
    symlinkSync("new", join(dir, ".deploy-link.tmp"));
    expect(Bun.spawnSync(["bun", helper, "swap", ".deploy-link.tmp", "node_modules"], { cwd: dir }).exitCode).toBe(0);
    expect(readlinkSync(join(dir, "node_modules"))).toBe("new");
    expect(readFileSync(join(dir, "node_modules/vlist/dist/version.json"), "utf-8")).toBe("NEW");
    // Nothing else appears at the directory level: a two-step swap that moves
    // the live link aside first leaves its intermediate name behind.
    expect(readdirSync(dir).sort()).toEqual(["new", "node_modules", "old", "swap.ts"]);

    // Migration: a real tree is hardlink-copied, then exchanged with a link in
    // one syscall. Both paths keep a full tree at every instant.
    mkdirSync(join(dir, "legacy/vlist/dist"), { recursive: true });
    writeFileSync(join(dir, "legacy/vlist/dist/version.json"), "LEGACY");
    expect(Bun.spawnSync(["bun", helper, "hardlink", "new", "legacy-copy"], { cwd: dir }).exitCode).toBe(0);
    // The copy shares inodes with the tree it will replace: a reader that
    // cached the live path sees the same files at the instant of the exchange.
    expect(statSync(join(dir, "legacy-copy/vlist/dist/version.json")).ino).toBe(
      statSync(join(dir, "new/vlist/dist/version.json")).ino,
    );
    symlinkSync("legacy-copy", join(dir, ".deploy-exchange.tmp"));
    expect(Bun.spawnSync(["bun", helper, "exchange", "new", ".deploy-exchange.tmp"], { cwd: dir }).exitCode).toBe(0);
    expect(lstatSync(join(dir, "new")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, ".deploy-exchange.tmp")).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, "new/vlist/dist/version.json"), "utf-8")).toBe("NEW");
    expect(readFileSync(join(dir, ".deploy-exchange.tmp/vlist/dist/version.json"), "utf-8")).toBe("NEW");
  });

  // Codex's round-3 re-review: replacing the swap's one rename with
  // `renameSync(b, b + ".previous"); renameSync(a, b)` leaves the live path
  // absent between the calls but produces the same final state, so final-state
  // assertions alone cannot catch it. The publication and the migration are
  // each one operation, and the helper holds exactly one rename.
  test("the swap and the exchange are each one operation, not a pair", () => {
    const swapCase = helperSource.match(/case "swap":\s*([^\n]*)/)?.[1] ?? "";
    expect(swapCase).not.toBe("");
    expect(swapCase.match(/renameSync\(/g) ?? []).toHaveLength(1);
    expect(swapCase).toContain("renameSync(a, b)");
    expect(swapCase).not.toMatch(/unlinkSync|rmSync|renameSync\(b|copyFileSync|linkSync|symlinkSync/);

    const exchangeCase = helperSource.match(/case "exchange":\s*([^\n]*)/)?.[1] ?? "";
    expect(exchangeCase).not.toBe("");
    expect(exchangeCase.match(/exchange\(/g) ?? []).toHaveLength(1);
    expect(exchangeCase).not.toMatch(/renameSync|unlinkSync|rmSync/);

    // One rename in the whole helper: a second one anywhere is a two-step
    // publication, including one that tidies its intermediate name.
    expect((helperSource.match(/renameSync\(/g) ?? []).length).toBe(1);
  });

  // The behavioral half of the same correction: a separate process lstats the
  // live entries (the entries themselves, never through the link) while the
  // helper publishes ten times and exchanges eight times. One rename and one
  // exchange never leave an entry absent; both multi-step mutations do, even
  // unpaused (measured: 717 absent samples in 60 two-rename swaps and 54 in 10
  // three-rename exchanges, against 0 in ~1M samples for the shipped helper).
  // Final-state assertions cannot see either mutation, which is why this
  // watches the window between the operations instead.
  test("the live entries are never absent while the helper publishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "deploy-continuity-"));
    writeFileSync(join(dir, "swap.ts"), helperSource);
    // Steady state: two generations and the live link the swap replaces.
    for (const name of ["old", "new"]) {
      mkdirSync(join(dir, name, "vlist/dist"), { recursive: true });
      writeFileSync(join(dir, name, "vlist/dist/version.json"), name);
    }
    symlinkSync("old", join(dir, "node_modules"));
    // Migration shape: a real tree and a link the exchange swaps.
    mkdirSync(join(dir, "tree/vlist/dist"), { recursive: true });
    writeFileSync(join(dir, "tree/vlist/dist/version.json"), "OLD");
    mkdirSync(join(dir, "legacy/vlist/dist"), { recursive: true });
    writeFileSync(join(dir, "legacy/vlist/dist/version.json"), "OLD");
    symlinkSync("legacy", join(dir, "link"));

    const ready = join(dir, ".observer-ready");
    const stop = join(dir, ".observer-stop");
    const observerSource = `
      import { existsSync, lstatSync, writeFileSync } from "node:fs";
      const [dir, namesArg, readyPath, stopPath] = process.argv.slice(2);
      const targets = namesArg.split(",").map((name) => dir + "/" + name);
      const missing: Record<string, number> = {};
      let samples = 0;
      function sample() {
        for (const target of targets) {
          samples++;
          try {
            lstatSync(target);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            missing[target + " " + String(code)] = (missing[target + " " + String(code)] ?? 0) + 1;
          }
        }
      }
      for (let i = 0; i < 200; i++) sample();
      writeFileSync(readyPath, String(process.pid));
      while (!existsSync(stopPath)) sample();
      console.log(JSON.stringify({ samples, missing }));
    `;
    writeFileSync(join(dir, "observer.ts"), observerSource);
    const observer = Bun.spawn(
      ["bun", join(dir, "observer.ts"), dir, "node_modules,tree,link", ready, stop],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    try {
      for (let waited = 0; !existsSync(ready) && waited < 10_000; waited += 10) Bun.sleepSync(10);
      expect(existsSync(ready)).toBe(true);

      // Ten publications and eight exchanges: an even number returns the
      // migration pair to its starting layout, so both fixtures stay valid.
      for (let i = 0; i < 10; i++) {
        symlinkSync(i % 2 === 0 ? "new" : "old", join(dir, "next"));
        expect(Bun.spawnSync(["bun", join(dir, "swap.ts"), "swap", "next", "node_modules"], { cwd: dir }).exitCode).toBe(0);
        // The helper did publish: an absent helper must not pass by no-op.
        if (i === 0) expect(readlinkSync(join(dir, "node_modules"))).toBe("new");
      }
      for (let i = 0; i < 8; i++) {
        expect(Bun.spawnSync(["bun", join(dir, "swap.ts"), "exchange", "tree", "link"], { cwd: dir }).exitCode).toBe(0);
        if (i === 0) {
          expect(lstatSync(join(dir, "tree")).isSymbolicLink()).toBe(true);
          expect(lstatSync(join(dir, "link")).isDirectory()).toBe(true);
        }
      }

      writeFileSync(stop, "1");
      const observed = JSON.parse(await new Response(observer.stdout).text()) as {
        samples: number;
        missing: Record<string, number>;
      };
      expect(await observer.exited).toBe(0);
      expect(observed.samples).toBeGreaterThan(10_000);
      expect(observed.missing).toEqual({});
      expect(readlinkSync(join(dir, "node_modules"))).toBe("old");
      expect(lstatSync(join(dir, "tree")).isDirectory()).toBe(true);
      expect(readlinkSync(join(dir, "link"))).toBe("legacy");
    } finally {
      try { writeFileSync(stop, "1"); } catch {}
      try { observer.kill(); } catch {}
    }
  }, 30000);

  test("a real node_modules is migrated by an exchange, never by a pair of renames", () => {
    const migration = shellFunction("migrate_to_link");
    expect(migration).toContain("hardlink");
    expect((migration.match(/"\$APP_DIR\/\.deploy-swap\.ts" exchange/g) ?? []).length).toBe(1);
    // The hardlink copy is complete before the exchange: both names hold the
    // same tree when they swap, so a cached-path reader sees identical files.
    const hardlinkAt = migration.indexOf(" hardlink ");
    const exchangeAt = migration.indexOf(" exchange ");
    expect(hardlinkAt).toBeGreaterThan(-1);
    expect(exchangeAt).toBeGreaterThan(hardlinkAt);
    expect(migration).not.toMatch(/\bmv node_modules\b/);
    expect(script).not.toContain("mv node_modules .deploy-prev");
    expect(script).not.toContain("mv .deploy-next/node_modules node_modules");
  });

  test("the install runs in a side directory, never in the live one", () => {
    expect(installCwdAt).toBeGreaterThan(-1);
    expect(installCwdAt).toBeLessThan(failAt);
    expect(script).toContain("mkdir -p .deploy-next");
    expect(script).toContain('git archive "$site_sha" | tar -xf - -C .deploy-next');
    // Before the install, the live tree is never moved away or deleted. The
    // only moves into node_modules restore a live path that is already absent.
    expect(script.slice(0, installAt)).not.toMatch(/(?:mv|rm -rf) node_modules(?![.\w])/);
  });

  test("a failed install leaves the live modules untouched and exits", () => {
    expect(failAt).toBeGreaterThan(installAt);
    expect(exitAt).toBeGreaterThan(failAt);
    expect(failureBranch).toContain("rm -rf .deploy-next");
    expect(script.slice(0, exitAt)).not.toContain('git checkout --detach --force "$site_sha"');
    expect(failureBranch).not.toMatch(/(?:mv|rm -rf) node_modules(?![.\w])/);
  });

  test("the finished tree is published only after the install succeeded", () => {
    expect(publishAt).toBeGreaterThan(exitAt);
    expect(script.slice(0, exitAt)).not.toContain('\npublish_link "$generation"');
  });

  test("the previous generation is kept through the reload", () => {
    const captureAt = script.indexOf('previous_nodes="$(readlink node_modules)"');
    expect(captureAt).toBeGreaterThan(exitAt);
    expect(captureAt).toBeLessThan(publishAt);
    expect(script.slice(publishAt, reloadAt)).not.toMatch(/rm -rf .*\.deploy-nodes/);
  });
});

// The reviewer's interrupted-run probe: a killed SSH session must never be able
// to leave the live path absent, and the next run must repair whatever state it
// left before any fetch, install or build can fail.
describe("a killed run cannot leave the live path absent", () => {
  const fetchAt = script.indexOf("git fetch origin");
  const recoverCallAt = script.search(/(?:^|\n)  recover_live_path\n/);
  const migrateCallAt = script.search(/(?:^|\n)  migrate_to_link\n/);

  test("recovery and migration run before any network or build work", () => {
    expect(recoverCallAt).toBeGreaterThan(-1);
    expect(migrateCallAt).toBeGreaterThan(-1);
    expect(recoverCallAt).toBeLessThan(fetchAt);
    expect(migrateCallAt).toBeLessThan(fetchAt);
    expect(script.indexOf("bun install --force --no-cache")).toBeGreaterThan(fetchAt);
  });

  test("recovery runs before the swap helper it must not depend on is created", () => {
    const helperAt = script.indexOf("<<'DEPLOY_SWAP'");
    expect(helperAt).toBeGreaterThan(-1);
    // Nothing fallible, not even writing the helper, runs before recovery.
    expect(recoverCallAt).toBeGreaterThan(-1);
    expect(recoverCallAt).toBeLessThan(helperAt);
    expect(helperAt).toBeLessThan(migrateCallAt);
  });

  test("recovery restores a live path from every state a killed run can leave", () => {
    const recovery = shellFunction("recover_live_path");
    expect(recovery).toContain(".deploy-link.tmp");
    expect(recovery).toContain(".deploy-prev");
    expect(recovery).toContain(".deploy-nodes/");
    expect(recovery).toContain("live_ok");
    expect(recovery).toContain("exit 1");
    // It restores with shell renames only: the helper does not exist yet.
    expect(recovery).not.toContain(".deploy-swap.ts");
    expect(recovery).toContain("adopt_live");
    expect(shellFunction("adopt_live")).toContain("mv ");
  });

  test("the publication mechanisms are checked before the install can fail", () => {
    const probe = shellFunction("probe_publication");
    expect(probe).toContain(" exchange ");
    expect(probe).toContain(" swap ");
    const probeCallAt = script.search(/(?:^|\n)  probe_publication\n/);
    expect(probeCallAt).toBeGreaterThan(-1);
    expect(probeCallAt).toBeLessThan(fetchAt);
  });
});

describe("failure after publication has a defined contract", () => {
  test("rollback restores the recorded checkout and both links before reloading", () => {
    const recovery = shellFunction("recover_deployment");
    expect(recovery).toContain('git checkout --detach --force "$previous_sha"');
    expect(recovery).toContain('publish_link "$previous_nodes"');
    expect(recovery).toContain('publish_assets "$previous_assets"');
    expect(recovery).toContain('wait_for_origin "$previous_sha" "$restored"');
  });

  test("generations retire only after the reload and verification", () => {
    const finalize = shellFunction("finish_activation");
    expect(finalize.indexOf("for candidate in .deploy-nodes/* .deploy-assets/*"))
      .toBeGreaterThan(finalize.indexOf('record_live "$next_sha"'));
    expect(finalize).toContain('"$candidate" == "$previous_nodes"');
    expect(finalize).toContain('"$candidate" == "$previous_assets"');
  });
});

const root = resolve(import.meta.dir, "../..");
const realGit = Bun.which("git")!;
const fixtureSource = readFileSync(join(import.meta.dir, "fixtures/deploy_service.py"));
const versions = ["3.8.13", "3.8.14", "3.8.15"];
const initial = versions[0];
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const workflowSha = git(root, "rev-parse", "HEAD");

function git(directory: string, ...args: string[]) {
  const result = Bun.spawnSync([realGit, "-C", directory, ...args], { env: gitEnv });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function step(id: string) {
  const found = steps.find((step) => step.id === id);
  if (!found?.run) throw new Error("Missing fixture step: " + id);
  return found.run;
}

function execute(command: string, env: Record<string, string | undefined>) {
  const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", command], { cwd: root, env });
  return { exit: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

const tables = ["benchmark_runs", "benchmark_metrics", "comparison_runs", "comparison_metrics",
  "ci_benchmark_runs", "ci_benchmark_metrics"];

type HostResult = {
  exit: number | null; stdout: string; stderr: string; log: string;
  hold?: string; warning?: string; recovered?: string; pending?: string;
};

class Fixture {
  path = mkdtempSync(join(tmpdir(), "deploy-routing-"));
  app = join(this.path, "vlist.io");
  library = join(this.path, "vlist");
  files = join(this.app, "data/benchmarks.db");
  output = join(this.path, "output");
  summary = join(this.path, "summary");
  env: Record<string, string>;
  live: string;
  held: string;
  metadata: Record<string, { version: string; commit: string; released: boolean }> = {};
  writer: Database;
  snapshotRoot = join(this.path, "home/.vlist-deploy-snapshots");
  nextOutput = 0;

  constructor() {
    const home = join(this.path, "home");
    const bin = join(this.path, "bin");
    mkdirSync(home);
    mkdirSync(bin);
    for (const command of ["bun", "curl", "fnm", "git", "pm2", "rm", "sleep", "ss", "ssh"]) {
      writeFileSync(join(bin, command), fixtureSource, { mode: 0o700 });
    }
    this.env = {
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      DEPLOY_FIXTURE: this.path,
      FIXTURE_REPO: root,
      RUNNER_TEMP: this.path,
      SERVER_HOST: "fixture.test",
      SERVER_USER: "fixture",
      SERVER_PORT: "22",
      SERVER_SSH_KEY: "fixture-only",
      FIXTURE_REAL_BUN: process.execPath,
      FIXTURE_REAL_GIT: realGit,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GITHUB_OUTPUT: this.output,
      GITHUB_STEP_SUMMARY: this.summary,
    };

    const origin = this.init("site-origin");
    writeFileSync(join(origin, "package.json"), '{"dependencies":{"vlist":"file:../vlist"}}');
    this.live = this.commit(origin, "live site");
    git(this.path, "clone", origin, this.app);
    this.held = this.commit(origin, "held changes on main");

    const libraryOrigin = this.init("library-origin");
    for (const version of versions) {
      this.commit(libraryOrigin, version);
      const commit = git(libraryOrigin, "rev-parse", "--short", "HEAD");
      git(libraryOrigin, "tag", "-a", `v${version}`, "-m", version);
      this.metadata[version] = { version, commit, released: true };
    }
    git(this.path, "clone", libraryOrigin, this.library);
    this.write("versions.json", this.metadata);
    this.write("origin.json", this.metadata[initial]);
    this.write("origin-sha.json", git(this.app, "rev-parse", "--short", "HEAD"));
    this.write("edge.json", this.metadata[initial]);
    this.write("workers.json", [1001, 1002]);
    this.write("vlist.io/node_modules/vlist/package.json", { version: initial });
    this.write("vlist.io/node_modules/vlist/dist/version.json", this.metadata[initial]);
    mkdirSync(join(this.app, "dist/benchmarks"), { recursive: true });
    writeFileSync(join(this.app, "dist/site.txt"), "live site");
    writeFileSync(join(this.app, "dist/benchmarks/script.js"), "live site");
    mkdirSync(join(this.app, "data"));
    this.writer = new Database(this.files);
    this.writer.exec("PRAGMA page_size=32768; PRAGMA journal_mode=WAL");
    for (const table of tables) {
      this.writer.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, payload TEXT)`);
      this.writer.query(`INSERT INTO ${table} VALUES (?, ?)`).run(1, "fixture history");
    }
  }

  init(name: string) {
    const path = join(this.path, name);
    mkdirSync(path);
    git(path, "init", "-b", "main");
    git(path, "config", "user.name", "Fixture");
    git(path, "config", "user.email", "fixture@example.test");
    return path;
  }

  commit(path: string, value: string) {
    writeFileSync(join(path, "site.txt"), value);
    git(path, "add", ".");
    git(path, "commit", "-m", value);
    return git(path, "rev-parse", "HEAD");
  }

  write(path: string, value: unknown) {
    const file = join(this.path, path);
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }

  state() { return readFileSync(join(this.app, ".deploy-live"), "utf8").trim().split("\n"); }
  head() { return git(this.app, "rev-parse", "HEAD"); }
  asset() { return readFileSync(join(this.app, "dist/site.txt"), "utf8"); }
  events() {
    const path = join(this.path, "events");
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
  }

  request(overrides: Record<string, string>) {
    rmSync(this.output, { force: true });
    rmSync(this.summary, { force: true });
    const check = workflow.jobs.request.steps.find((step) => step.id === "request")!.run!;
    const result = execute(check, { ...this.env, EVENT_NAME: "push", EVENT_REF: "refs/heads/main",
      EVENT_SHA: this.held, APPROVED_PAIR: "", REQUEST_SHA: "", REQUEST_VERSION: "",
      DISPATCH_VERSION: "", ...overrides });
    return { exit: result.exit, output: existsSync(this.output) ? readFileSync(this.output, "utf8").trim() : "",
      summary: existsSync(this.summary) ? readFileSync(this.summary, "utf8").trim() : "" };
  }

  async runHost(inputs: Record<string, string>): Promise<HostResult> {
    const output = join(this.path, `ssh-output-${this.nextOutput++}`);
    const proc = Bun.spawn(["bash", "-c", step("ssh")], { cwd: root, stdout: "pipe", stderr: "pipe",
      env: { ...this.env, WORKFLOW_SHA: workflowSha, GITHUB_OUTPUT: output, ...inputs } });
    const [exit, log, stderr] = await Promise.all([
      proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
    ]);
    const fields: Record<string, string> = existsSync(output) ? Object.fromEntries(
      readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")),
    ) : {};
    return { exit, log, stderr, stdout: fields.stdout ?? "", hold: fields.hold, warning: fields.warning,
      recovered: fields.recovered, pending: fields.pending };
  }

  activate(mode: "release" | "site", version: string, sha = "", id = "123", attempt = "1",
    recovery = "", bootstrap = this.live) {
    return this.runHost({ DEPLOY_PHASE: "activate", ACTIVATION: `${id}.${attempt}`,
      DEPLOY_MODE: mode, VLIST_VERSION: version, SITE_SHA: sha, REQUEST_ID: id,
      BOOTSTRAP_SHA: bootstrap, RECOVER_ACTIVATION: recovery });
  }

  finish(activation: string, action: string, sha = "", commit = "") {
    return this.runHost({ DEPLOY_PHASE: "finish", ACTIVATION: activation, POSTCHECK: action,
      RESULT_SHA: sha, RESULT_COMMIT: commit });
  }

  inspect(activation: string) {
    return this.runHost({ DEPLOY_PHASE: "inspect", ACTIVATION: activation });
  }

  report(activation: string, origin: HostResult, final: HostResult | undefined,
    reason = "", refresh = "skipped") {
    rmSync(this.summary, { force: true });
    return execute(step("summary"), { ...this.env, CAPACITY_WARNING:
      String(origin.warning === "true" || final?.warning === "true"),
      HOLD: final?.hold || origin.hold || "", REASON: reason,
      FINAL: final?.stdout ?? "", ATTEMPT: activation, RESTORE_EDGE: refresh });
  }

  runStep(id: string, inputs: Record<string, string>) {
    rmSync(this.output, { force: true });
    const run = execute(step(id), { ...this.env, ...inputs });
    const output = existsSync(this.output)
      ? Object.fromEntries(readFileSync(this.output, "utf8").trim().split("\n").map(line => line.split("=")))
      : {};
    return { ...run, output };
  }

  async postchecks(activation: string, version: string, origin: HostResult, loseMarker = false) {
    const parsed = this.runStep("result", { ACTIVATION: activation, SSH_RESULT: loseMarker ? "" : origin.stdout });
    const outcome = parsed.output.outcome ?? "";
    const checkEdge = origin.exit === 0 && parsed.exit === 0 && ["verify", "pending"].includes(outcome);
    const purge = checkEdge ? this.runStep("purge", { CF_API_TOKEN: "fake", CF_ZONE_ID: "fixture" }) : undefined;
    const edge = purge?.exit === 0 ? this.runStep("verify", {
      EXPECTED_VERSION: version, EXPECTED_COMMIT: parsed.output.commit,
    }) : undefined;
    const status = (code?: number) => code === undefined ? "skipped" : code === 0 ? "success" : "failure";
    const decision = this.runStep("disposition", { OUTCOME: outcome, SSH: status(origin.exit ?? 1),
      RESULT: status(parsed.exit ?? 1), PURGE: status(purge?.exit ?? undefined), VERIFY: status(edge?.exit ?? undefined) });
    expect(decision.exit).toBe(0);
    const final = await this.finish(activation, decision.output.action, parsed.output.sha, parsed.output.commit);
    const restored = final.stdout.includes(`DEPLOY_FINAL restored ${activation} `);
    const refresh = restored ? this.runStep("restore_edge", { CF_API_TOKEN: "fake", CF_ZONE_ID: "fixture" }) : undefined;
    const summary = this.report(activation, origin, final, decision.output.reason,
      status(refresh?.exit ?? undefined));
    return { exit: origin.exit || final.exit || summary.exit, stdout: origin.stdout + final.stdout,
      stderr: origin.stderr + final.stderr, log: origin.log + final.log, hold: final.hold || origin.hold,
      action: decision.output.action, final };
  }

  async deploy(mode: "release" | "site", version: string, sha = "", id = "123", attempt = "1", bootstrap = this.live) {
    const activation = `${id}.${attempt}`;
    const pending = await this.inspect(activation);
    if (pending.exit !== 0) {
      this.report(activation, pending, undefined);
      return pending;
    }
    const proof = this.runStep("recovery", { PENDING: pending.pending ?? "", CURRENT: activation,
      GITHUB_REPOSITORY: "floor/vlist.io" });
    if (proof.exit !== 0) {
      const held = { ...pending, exit: 1, hold: proof.output.hold };
      this.report(activation, held, undefined);
      return held;
    }
    const origin = await this.activate(mode, version, sha, id, attempt, proof.output.owner ?? "", bootstrap);
    return this.postchecks(activation, version, origin);
  }

  close() {
    this.writer.close();
    rmSync(this.path, { recursive: true, force: true });
  }
}

async function withFixture(exercise: (fixture: Fixture) => Promise<void> | void) {
  const fixture = new Fixture();
  try { await exercise(fixture); } finally { fixture.close(); }
}

test("new site pushes and manual runs require an exact matching release line", () => withFixture((f) => {
  expect(f.request({})).toMatchObject({ exit: 0, output: "mode=held\nsha=\nversion=" });
  expect(f.request({}).summary).toBe("site redeploy held: exact site release approval missing");
  const approved = `${f.held} 3.8.14`;
  const expected = `mode=site\nsha=${f.held}\nversion=3.8.14`;
  expect(f.request({ APPROVED_PAIR: `${f.live} 3.8.14` }).output).toContain("mode=held");
  expect(f.request({ APPROVED_PAIR: approved })).toMatchObject({ exit: 0, output: expected });
  const manual = { EVENT_NAME: "workflow_dispatch", REQUEST_SHA: f.held, REQUEST_VERSION: "3.8.14" };
  expect(f.request(manual).exit).toBe(1);
  expect(f.request({ ...manual, APPROVED_PAIR: `${f.held} 3.8.15` }).exit).toBe(1);
  expect(f.request({ ...manual, APPROVED_PAIR: approved, EVENT_REF: "refs/heads/topic" }).exit).toBe(1);
  expect(f.request({ ...manual, APPROVED_PAIR: approved })).toMatchObject({ exit: 0, output: expected });
  expect(f.events()).toEqual([]);
}), 30000);

test("stable dispatch requires a plain version and ignores the site release line", () => withFixture((f) => {
  const inputs = { EVENT_NAME: "repository_dispatch", APPROVED_PAIR: `${f.held} 3.8.15` };
  for (const version of ["", "latest", "v", "1.2.3-rc.1", "1.2.3+build", "01.2.3", "١.2.3", "1.2.3\n"]) {
    const rejected = f.request({ ...inputs, DISPATCH_VERSION: version });
    expect(rejected.exit).toBe(1);
    expect(rejected.summary).toContain("site redeploy held:");
  }
  expect(f.request({ ...inputs, DISPATCH_VERSION: "v3.8.14" }))
    .toMatchObject({ exit: 0, output: "mode=release\nsha=\nversion=3.8.14" });
}), 30000);

test("a stable dispatch uses the origin-verified SHA while main is held, and duplicates never reload", () => withFixture(async (f) => {
  expect(f.request({}).output).toContain("mode=held");
  const first = await f.deploy("release", "3.8.14");
  expect({ exit: first.exit, log: first.stderr }).toMatchObject({ exit: 0 });
  expect(first.stdout).toContain(`DEPLOY_RESULT pending 123.1 ${f.live} ${f.metadata["3.8.14"].commit}`);
  expect(f.head()).toBe(f.live);
  expect(f.asset()).toBe("live site");
  expect(f.state()[0].split(" ")[0]).toBe(f.live);
  expect(f.state()).toContain("release:3.8.14");
  expect(readdirSync(f.snapshotRoot)).toEqual(["last.json"]);
  expect(JSON.parse(readFileSync(join(f.snapshotRoot, "last.json"), "utf8")).after.attempt).toBe("123.1");
  const duplicate = await f.deploy("release", "3.8.14", "", "124", "1", "");
  expect(duplicate.exit).toBe(0);
  expect(duplicate.stdout).toContain(`DEPLOY_RESULT verify 124.1 ${f.live} ${f.metadata["3.8.14"].commit}`);
  expect(JSON.parse(readFileSync(join(f.snapshotRoot, "last.json"), "utf8")).after.attempt).toBe("124.1");
  expect(f.events().filter((event) => event.startsWith("reload:"))).toEqual(["reload:3.8.14"]);
}), 30000);

test("bootstrap refuses a checkout that the running origin does not prove", () => withFixture(async (f) => {
  f.write("origin-sha.json", "0".repeat(7));
  const failed = await f.deploy("release", "3.8.14");
  expect(failed.exit).toBe(1);
  expect(failed.hold).toBe("origin_evidence_missing");
  expect(existsSync(join(f.app, ".deploy-live"))).toBe(false);
  expect(f.events()).toEqual([]);
}), 30000);

test("an overlapping request waits on the host lock and may only resolve the next live SHA after finalization", async () => withFixture(async (f) => {
  const pause = join(f.path, "pause-3.8.14");
  writeFileSync(pause, "");
  const site = f.activate("site", "3.8.14", f.held);
  let overlap: ReturnType<Fixture["activate"]> | undefined;
  try {
    for (let i = 0; i < 400 && !existsSync(join(f.path, "origin-waiting")); i++) await Bun.sleep(10);
    expect(existsSync(join(f.path, "origin-waiting"))).toBe(true);
    overlap = f.activate("release", "3.8.15", "", "124");
    await Bun.sleep(60);
    expect(f.events()).not.toContain("install:3.8.15");
  } finally {
    unlinkSync(pause);
  }
  const provisional = await site;
  expect(provisional.exit).toBe(0);
  expect(await overlap).toMatchObject({ exit: 1 });
  expect((await f.finish("124.1", "rollback")).exit).toBe(1);
  expect((await f.finish("124.1", "edge")).exit).toBe(1);
  expect(f.head()).toBe(f.held);
  expect(f.state()[0]).toStartWith(f.live);
  expect((await f.postchecks("123.1", "3.8.14", provisional)).exit).toBe(0);
  expect((await f.deploy("release", "3.8.15", "", "124", "2")).exit).toBe(0);
  expect(f.head()).toBe(f.held);
  expect(f.asset()).toBe("held changes on main");
  expect(f.events().filter((event) => event.startsWith("reload:"))).toEqual(["reload:3.8.14", "reload:3.8.15"]);
}), 30000);

test("a bad package stamp and a failed staged build leave the original site and dependencies in place", () => withFixture(async (f) => {
  f.write("bad-install-stamp", true);
  const badStamp = await f.deploy("site", "3.8.14", f.held);
  expect(badStamp.exit).toBe(1);
  expect(badStamp.hold).toBe("release_metadata_mismatch");
  unlinkSync(join(f.path, "bad-install-stamp"));
  f.write("fail-build", true);
  expect((await f.deploy("site", "3.8.14", f.held)).exit).toBe(1);
  expect(f.head()).toBe(f.live);
  expect(f.asset()).toBe("live site");
  expect(f.events().filter((event) => event.startsWith("reload:"))).toEqual([]);
}), 30000);

test("a failed reload rolls back the checkout and both generations against the same SQLite WAL", () => withFixture(async (f) => {
  f.write("fail-reload", true);
  const db = new Database(f.files);
  try {
    db.query("INSERT INTO benchmark_runs VALUES (?, ?)").run(2, "new visitor row");
    const inode = statSync(f.files).ino;
    const failed = await f.deploy("site", "3.8.14", f.held);
    expect(failed.exit).toBe(1);
    expect(failed.log).not.toContain("private-fixture");
    expect(f.head()).toBe(f.live);
    expect(f.asset()).toBe("live site");
    expect(statSync(f.files).ino).toBe(inode);
    expect(db.query("SELECT payload FROM benchmark_runs WHERE id = 2").get()).toEqual({ payload: "new visitor row" });
    expect(f.state().filter((line) => line.startsWith("site:"))).toEqual([]);
    expect(existsSync(join(f.app, ".deploy-pending"))).toBe(false);
    expect(f.events().filter((event) => /^(reload|start):/.test(event)))
      .toEqual(["reload:3.8.14", "start:3.8.14", "reload:3.8.13"]);
  } finally { db.close(); }
}), 30000);

test("a lost runner leaves a fenced journal that is recovered before a later activation", () => withFixture(async (f) => {
  f.write("interrupt-reload", true);
  expect((await f.activate("release", "3.8.14")).exit).not.toBe(0);
  const pending = join(f.app, ".deploy-pending");
  expect(existsSync(pending)).toBe(true);
  expect((await f.activate("release", "3.8.14", "", "123", "2")).exit).toBe(1);
  expect((await f.deploy("release", "3.8.14", "", "123", "2")).hold)
    .toBe("previous_attempt_not_proven_complete");
  f.write("gh-status.json", "in_progress");
  expect((await f.deploy("release", "3.8.14", "", "123", "2")).hold)
    .toBe("previous_attempt_not_proven_complete");
  f.write("gh-status.json", "completed");
  f.write("wrong-attempt-response", true);
  expect((await f.deploy("release", "3.8.14", "", "123", "2")).hold)
    .toBe("previous_attempt_not_proven_complete");
  unlinkSync(join(f.path, "wrong-attempt-response"));
  const proven = f.runStep("recovery", { PENDING: "123.1", CURRENT: "123.2",
    GITHUB_REPOSITORY: "floor/vlist.io" });
  expect(proven.output.owner).toBe("123.1");
  const restored = await f.activate("release", "3.8.14", "", "123", "2", proven.output.owner);
  expect(restored.exit).toBe(0);
  expect(restored.recovered).toBe("true");
  expect((await f.finish("123.1", "rollback")).hold).toBe("previous_attempt_not_proven_complete");
  expect((await f.postchecks("123.2", "3.8.14", restored)).exit).toBe(0);
  expect(f.events().filter((event) => event.startsWith("reload:"))).toEqual(["reload:3.8.14", "reload:3.8.13", "reload:3.8.14"]);
  expect(existsSync(pending)).toBe(false);
}), 30000);

test("a failed release install retries its exact version and cannot hold a later release", () => withFixture(async (f) => {
  f.write("fail-install", true);
  expect((await f.deploy("release", "3.8.14")).exit).toBe(1);
  expect(f.events().filter((event) => event === "install:3.8.14")).toHaveLength(6);
  unlinkSync(join(f.path, "fail-install"));
  expect((await f.deploy("release", "3.8.15")).exit).toBe(0);
  const delayed = await f.deploy("release", "3.8.14");
  expect(delayed.exit).toBe(1);
  expect(delayed.hold).toBe("release_superseded");
  expect(f.events().filter((event) => event.startsWith("reload:"))).toEqual(["reload:3.8.15"]);
}), 30000);

test("edge verification requires all three metadata fields and reports failure for the exact release", () => withFixture((f) => {
  const metadata = f.metadata["3.8.14"];
  const stamp = { ...f.env, EXPECTED_VERSION: metadata.version, EXPECTED_COMMIT: metadata.commit };
  f.write("edge.json", metadata);
  expect(execute(step("verify"), stamp).exit).toBe(0);
  for (const bad of [{ version: "3.8.15" }, { commit: "0000000" }, { released: false }]) {
    f.write("edge.json", { ...metadata, ...bad });
    expect(execute(step("verify"), stamp).exit).toBe(1);
  }
  const parsed = f.runStep("result", { ACTIVATION: "123.1", SSH_RESULT: `DEPLOY_RESULT pending 123.1 ${f.live} ${metadata.commit}` });
  expect(parsed.exit).toBe(0);
  expect(parsed.output.commit).toBe(metadata.commit);
  expect(f.runStep("result", {
    ACTIVATION: "123.2", SSH_RESULT: `DEPLOY_RESULT pending 123.1 ${f.live} ${metadata.commit}`,
  }).exit).toBe(1);
}), 30000);

test("successive stable deliveries keep their exact versions and a late duplicate stays complete", async () => withFixture(async (f) => {
  expect((await f.deploy("release", "3.8.14")).exit).toBe(0);
  expect((await f.deploy("release", "3.8.15", "", "124")).exit).toBe(0);
  expect(f.events().filter((event) => event.startsWith("install:"))).toEqual(["install:3.8.14", "install:3.8.15"]);
  expect(f.state().slice(1)).toEqual(["release:3.8.14", "release:3.8.15"]);
  expect(f.head()).toBe(f.live);
  const lateDuplicate = await f.deploy("release", "3.8.14", "", "125");
  expect(lateDuplicate.exit).toBe(0);
  expect(lateDuplicate.stdout).toContain(`DEPLOY_RESULT completed 125.1 ${f.live} -`);
}), 30000);

test("an approved commit cannot replace the benchmark data directory", () => withFixture(async (f) => {
  const origin = join(f.path, "site-origin");
  mkdirSync(join(origin, "data"));
  writeFileSync(join(origin, "data/benchmarks.db"), "tracked fixture file");
  const sha = f.commit(origin, "attempt to replace data");
  const inode = statSync(f.files).ino;
  const failed = await f.deploy("site", "3.8.14", sha);
  expect(failed.exit).toBe(1);
  expect(failed.hold).toBe("reserved_site_path");
  expect(f.head()).toBe(f.live);
  expect(statSync(f.files).ino).toBe(inode);
  expect(f.events()).toEqual([]);
}), 30000);

test.each(["failed edge", "lost marker", "purge with available baseline", "purge without baseline",
  "edge without both workers", "edge without matching site baseline",
  "routine edge success without baseline", "routine edge success with changed history"])(
  "a verified new origin rolls back on %s and preserves concurrent visitor writes",
  (scenario) => withFixture(async (f) => {
    const mode = scenario === "edge without matching site baseline" ? "site" : "release";
    const sha = mode === "site" ? f.held : f.live;
    const origin = await f.activate(mode, "3.8.14", mode === "site" ? sha : "");
    expect(origin).toMatchObject({ exit: 0 });
    const originStamp = () => JSON.parse(readFileSync(join(f.path, "origin.json"), "utf8"));
    expect(originStamp()).toEqual(f.metadata["3.8.14"]);
    const pending = join(f.app, ".deploy-pending");
    const previous = existsSync(pending) ? readFileSync(pending, "utf8").split("\n")[1].split(" ") : [];
    const previousPaths = previous.slice(1).map(path => existsSync(join(f.app, path)));
    const provisionalReceipts = f.state().slice(1);

    if (scenario === "failed edge") f.write("fail-edge", true);
    if (scenario.startsWith("purge")) f.write("fail-purge", true);
    if (scenario === "edge without both workers") f.write("missing-worker", true);
    if (scenario === "purge without baseline" || scenario === "routine edge success without baseline") {
      unlinkSync(join(f.snapshotRoot, "before/manifest.json"));
    }
    if (scenario === "edge without matching site baseline") {
      const baseline = join(f.snapshotRoot, "before/manifest.json");
      writeFileSync(baseline, JSON.stringify({ ...JSON.parse(readFileSync(baseline, "utf8")), attempt: "400.1" }));
    }
    if (scenario === "routine edge success with changed history") {
      f.writer.exec("UPDATE benchmark_metrics SET payload='changed' WHERE id=1");
    }

    const db = new Database(f.files);
    try {
      const inode = statSync(f.files).ino;
      db.query("INSERT INTO benchmark_runs VALUES (?, ?)").run(2, "visitor submitted after new origin verified");
      const result = await f.postchecks("123.1", "3.8.14", origin, scenario === "lost marker");
      // Assert restored origin first so the same regression exposes the
      // previous candidate's behavior even when it has no recovery journal.
      expect(originStamp()).toEqual(f.metadata[initial]);
      expect(result.exit).toBe(1);
      expect(result.final.stdout).toContain("DEPLOY_FINAL restored 123.1");
      expect(origin.stdout).toContain(`DEPLOY_RESULT pending 123.1 ${sha} ${f.metadata["3.8.14"].commit}`);
      expect(previous[0]).toBe(f.live);
      expect(previousPaths).toEqual([true, true]);
      expect(provisionalReceipts).toEqual([]);
      expect(existsSync(pending)).toBe(false);
      expect(f.state().slice(1)).toEqual([]);
      expect(f.head()).toBe(f.live);
      expect(f.asset()).toBe("live site");
      expect(readlinkSync(join(f.app, "node_modules"))).toBe(previous[1]);
      expect(readlinkSync(join(f.app, "dist"))).toBe(previous[2]);
      if (scenario === "failed edge") {
        expect(JSON.parse(readFileSync(join(f.path, "edge.json"), "utf8"))).toEqual(f.metadata[initial]);
      }
      expect(readFileSync(f.summary, "utf8")).toContain("site redeploy held:");
      expect(statSync(f.files).ino).toBe(inode);
      expect(db.query("SELECT id, payload FROM benchmark_runs ORDER BY id").all()).toEqual([
        { id: 1, payload: "fixture history" }, { id: 2, payload: "visitor submitted after new origin verified" },
      ]);
    } finally {
      db.close();
    }
  }), 30000,
);

test.each(["no-confinement", "missing-sidecar", "small-capacity", "wrong-bootstrap"])(
  "%s holds before bootstrap and leaves origin serving", scenario => withFixture(async (f) => {
    if (scenario === "missing-sidecar") {
      renameSync(f.files + "-shm", f.files + "-hidden");
    } else if (scenario !== "wrong-bootstrap") {
      f.write(scenario, true);
    }
    const build = await f.deploy("release", "3.8.14", "", "123", "1",
      scenario === "wrong-bootstrap" ? f.held : f.live);
    expect(build.exit).toBe(1);
    expect(build.hold).toBe({
      "no-confinement": "snapshot_confinement_unavailable",
      "missing-sidecar": "snapshot_source_unavailable", "small-capacity": "snapshot_capacity_exceeded",
      "wrong-bootstrap": "bootstrap_evidence_missing",
    }[scenario]);
    expect(f.events().filter(event => event.startsWith("reload:"))).toEqual([]);
    expect(f.head()).toBe(f.live);
    expect(existsSync(join(f.app, ".deploy-live"))).toBe(false);
    expect(lstatSync(join(f.app, "node_modules")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(f.app, ".deploy-pending"))).toBe(false);
    const summary = readFileSync(f.summary, "utf8").trim().split("\n");
    expect(summary.filter(line => line.startsWith("site redeploy held: "))).toHaveLength(1);
    if (scenario === "small-capacity") expect(summary[0]).toBe("Snapshot capacity warning.");
    expect(JSON.parse(readFileSync(join(f.path, "origin.json"), "utf8"))).toEqual(f.metadata[initial]);
  }), 30000,
);

test("a capacity warning does not require attention or prevent routine promotion", () => withFixture(async (f) => {
  f.write("small-capacity-warning", true);
  const deployed = await f.deploy("release", "3.8.14");
  expect(deployed.exit).toBe(0);
  expect(deployed.log).not.toContain("private-fixture");
  expect(readFileSync(f.summary, "utf8")).toBe("Snapshot capacity warning.\nDeployment checks passed. Six historical digests matched and row counts did not shrink.\n");
  expect(readdirSync(f.snapshotRoot)).toEqual(["last.json"]);
}), 30000);

test("near-cap failed attempt restores under lock and cleans before the next stable pair", () => withFixture(async (f) => {
  const mib = 1024 * 1024;
  f.writer.exec("BEGIN");
  const seed = f.writer.query("INSERT INTO benchmark_metrics(payload) VALUES (zeroblob(30000))");
  for (let index = 0; index < 3776; index++) seed.run();
  f.writer.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  f.write("observe-cap", true);

  const provisional = await f.activate("site", "3.8.14", f.held);
  expect(provisional).toMatchObject({ exit: 0, warning: "true" });
  expect(f.head()).toBe(f.held);
  const before = join(f.snapshotRoot, "before/benchmarks.db");
  const retainedBytes = statSync(before).size;
  expect(retainedBytes).toBeGreaterThan(115 * mib);
  expect(retainedBytes).toBeLessThanOrEqual(120 * mib);
  f.write("fail-purge", true);
  expect(f.runStep("purge", { CF_API_TOKEN: "fake", CF_ZONE_ID: "fixture" }).exit).not.toBe(0);

  // Lose the runner before finalization. Model a known scratch file left
  // behind in addition to the retained baseline.
  const abandoned = join(f.snapshotRoot, ".pending");
  mkdirSync(abandoned, { mode: 0o700 });
  writeFileSync(join(abandoned, "benchmarks.db"), "abandoned", { mode: 0o600 });
  writeFileSync(join(abandoned, "benchmarks.db-shm"), "abandoned sidecar", { mode: 0o600 });
  unlinkSync(join(f.path, "fail-purge"));
  f.write("gh-status.json", "completed");
  expect(existsSync(join(f.app, ".deploy-pending"))).toBe(true);
  const oldInode = statSync(before).ino;
  let peak = 0;
  let images = 0;
  let observedCleanupBeforeCopy = false;
  const measure = () => {
    let bytes = 0;
    let imageCount = 0;
    for (const phase of ["before", "after", ".pending"]) {
      for (const name of ["benchmarks.db", "manifest.json"]) {
        try {
          const info = statSync(join(f.snapshotRoot, phase, name));
          bytes += Math.max(info.size, info.blocks * 512);
          if (name === "benchmarks.db") imageCount++;
          if (phase === ".pending" && name === "benchmarks.db" && info.size > 1 * mib &&
              f.events().includes("recovery-before-retained") && !existsSync(before)) {
            observedCleanupBeforeCopy = true;
          }
        } catch {}
      }
    }
    for (const name of ["", "before", "after", ".pending", "last.json", ".last.tmp"]) {
      try { bytes += statSync(join(f.snapshotRoot, name)).blocks * 512; } catch {}
    }
    peak = Math.max(peak, bytes);
    images = Math.max(images, imageCount);
  };
  const sampling = setInterval(measure, 5);
  try {
    const release = await f.deploy("release", "3.8.15", "", "124");
    expect(release.exit).toBe(0);
  } finally {
    clearInterval(sampling);
  }
  expect(observedCleanupBeforeCopy).toBe(true);
  expect(peak).toBeGreaterThan(2 * 115 * mib);
  expect(peak).toBeLessThanOrEqual(256 * mib);
  expect(images).toBeLessThanOrEqual(2);
  expect(readdirSync(f.snapshotRoot)).toEqual(["last.json"]);
  expect(existsSync(before)).toBe(false);
  expect(f.events()).toContain("recovery-before-retained");
  expect(f.events()).toContain("actions:123/attempts/1");
  expect(f.head()).toBe(f.live);
  expect(JSON.parse(readFileSync(join(f.path, "origin.json"), "utf8"))).toEqual(f.metadata["3.8.15"]);
  expect(readFileSync(f.summary, "utf8")).toBe("Snapshot capacity warning.\nDeployment checks passed. Six historical digests matched and row counts did not shrink.\n");
  console.log(`near-cap fixture before_inode=${oldInode} before_bytes=${retainedBytes} peak_bytes=${peak} max_images=${images}`);
}), 90000);

test("a lost sanitized transport result cannot commit a verified origin", () => withFixture(async (f) => {
  f.write("drop-activation-marker", true);
  const origin = await f.activate("release", "3.8.14");
  expect(origin.exit).toBe(1);
  expect(origin.log).toBe("Deployment transport failed.\n");
  expect(origin.stdout).toBe("");
  expect(JSON.parse(readFileSync(join(f.path, "origin.json"), "utf8"))).toEqual(f.metadata["3.8.14"]);
  const result = await f.postchecks("123.1", "3.8.14", origin);
  expect(result.final.stdout).toContain("DEPLOY_FINAL restored");
  expect(JSON.parse(readFileSync(join(f.path, "origin.json"), "utf8"))).toEqual(f.metadata[initial]);
  expect(readFileSync(f.summary, "utf8")).toBe("site redeploy held: activation result missing\n");
}), 30000);

test("a duplicate with failed edge verification keeps the fresh baseline and never reloads", () => withFixture(async (f) => {
  expect((await f.deploy("release", "3.8.14")).exit).toBe(0);
  f.write("fail-edge", true);
  const duplicate = await f.deploy("release", "3.8.14", "", "124");
  expect(duplicate.exit).toBe(1);
  expect(duplicate.stdout).toContain("DEPLOY_RESULT verify 124.1 ");
  expect(f.events().filter((entry) => entry.startsWith("reload:"))).toEqual(["reload:3.8.14"]);
  expect(JSON.parse(readFileSync(join(f.snapshotRoot, "before/manifest.json"), "utf8")).attempt).toBe("124.1");
  expect(existsSync(join(f.snapshotRoot, "after/benchmarks.db"))).toBe(false);
  expect(f.state()).toContain("release:3.8.14");
}), 30000);

test.each([
  ["", "site redeploy held: legacy bootstrap SHA is unset"],
  ["wrong", "site redeploy held: verified legacy site identity unavailable"],
])("a first stable dispatch with %j bootstrap config holds before migration", (configured, summary) =>
  withFixture(async (f) => {
    const binding = steps.find((item) => item.id === "ssh")?.env?.BOOTSTRAP_SHA;
    expect(binding).toBe("${{ vars.PRODUCTION_BOOTSTRAP_SHA }}");
    const ref = /^\$\{\{ vars\.(\w+) \}\}$/.exec(binding!);
    const vars: Record<string, string> = configured
      ? { PRODUCTION_BOOTSTRAP_SHA: f.held }
      : {};
    const bootstrap = vars[ref![1]] ?? "";
    const request = f.request({ EVENT_NAME: "repository_dispatch", DISPATCH_VERSION: "v3.8.14" });
    expect(request).toMatchObject({ exit: 0, output: "mode=release\nsha=\nversion=3.8.14" });
    const origin = await f.deploy("release", "3.8.14", "", "123", "1", bootstrap);
    expect(origin.exit).toBe(1);
    expect(f.events()).toEqual([]);
    expect(f.head()).toBe(f.live);
    expect(f.asset()).toBe("live site");
    expect(lstatSync(join(f.app, "node_modules")).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(f.app, "dist")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(f.app, ".deploy-swap.ts"))).toBe(false);
    expect(existsSync(join(f.app, ".deploy-live"))).toBe(false);
    expect(existsSync(join(f.app, ".deploy-pending"))).toBe(false);
    expect(existsSync(f.snapshotRoot)).toBe(false);
    expect(readFileSync(f.summary, "utf8")).toBe(summary + "\n");
  }), 30000,
);
