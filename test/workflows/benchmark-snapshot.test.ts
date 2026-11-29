import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const workflow = Bun.YAML.parse(
  readFileSync(join(root, ".github/workflows/deploy.yml"), "utf8"),
) as any;
const sha = "a".repeat(40);
const feature = "refs/heads/feat/benchmark-snapshot";

test("Deploy preserves main routing and isolates the reviewed feature ref", () => {
  expect(workflow.on.push.branches).toEqual(["main"]);
  expect(workflow.on.repository_dispatch.types).toEqual(["vlist-released"]);
  expect(workflow.on.workflow_dispatch?.inputs).toHaveProperty("snapshot");
  expect(workflow.on.workflow_dispatch?.inputs).toHaveProperty("expected_sha");
  expect(workflow.jobs.deploy.if).toContain("github.ref == 'refs/heads/main'");
  expect(workflow.jobs.deploy.if).toContain("inputs.snapshot == '' && inputs.expected_sha == ''");
  expect(workflow.jobs.snapshot.if).toContain(`github.ref == '${feature}'`);
  expect(workflow.jobs.snapshot.if).toContain("github.event_name == 'workflow_dispatch'");
  expect(workflow.jobs.snapshot.steps[0].id).toBe("snapshot_request");
  const names = workflow.jobs.snapshot.steps.map((step: any) => step.name);
  expect(names).not.toContain("Purge Cloudflare cache");
  expect(JSON.stringify(workflow.jobs.snapshot)).not.toContain("CF_API_TOKEN");
  const ssh = workflow.jobs.deploy.steps.find((step: any) => step.name === "Deploy via SSH");
  const appDir = ssh.with.script.match(/^APP_DIR="([^"]+)"$/m)?.[1];
  expect(appDir).toBeTruthy();
  const helper = readFileSync(join(root, "scripts/benchmark-snapshot.py"), "utf8");
  expect(helper).toContain(`LIVE_DATABASE = Path("${appDir}/data/benchmarks.db")`);
});

test("the workflow validates phase and SHA before accessing the SSH credentials", () => {
  const steps = workflow.jobs.snapshot?.steps ?? [];
  const validation = steps.find((step: any) => step.id === "snapshot_request");
  expect(validation?.run).toBeTruthy();
  expect(JSON.stringify(validation)).not.toContain("secrets.");
  expect(steps.findIndex((step: any) => JSON.stringify(step).includes("SERVER_SSH_KEY"))).toBeGreaterThan(0);
  const dir = mkdtempSync(join(tmpdir(), "snapshot-routing-"));
  try {
    function check(overrides: Record<string, string>) {
      const output = join(dir, "github-output");
      rmSync(output, { force: true });
      const result = Bun.spawnSync(["bash", "-euc", validation.run], {
        cwd: root,
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, EVENT_NAME: "workflow_dispatch",
          EVENT_REF: feature, EVENT_SHA: sha, EXPECTED_SHA: sha, SNAPSHOT_PHASE: "before", ...overrides },
      });
      return { exit: result.exitCode, log: result.stdout.toString() + result.stderr.toString(),
        output: result.exitCode === 0 ? readFileSync(output, "utf8") : "" };
    }

    for (const phase of ["before", "after"]) {
      expect(check({ SNAPSHOT_PHASE: phase })).toMatchObject({
        exit: 0, output: `phase=${phase}\nsha=${sha}\n`,
      });
    }
    for (const invalid of [
      { SNAPSHOT_PHASE: "" }, { SNAPSHOT_PHASE: "deploy" }, { SNAPSHOT_PHASE: "before; pm2 reload" },
      { EXPECTED_SHA: "" }, { EXPECTED_SHA: sha.slice(1) }, { EXPECTED_SHA: "b".repeat(40) },
      { EXPECTED_SHA: sha + "\n" }, { EXPECTED_SHA: sha.toUpperCase() }, { EVENT_SHA: sha.slice(1) },
      { EVENT_REF: "refs/heads/main" }, { EVENT_REF: "refs/heads/unreviewed" }, { EVENT_NAME: "push" },
    ]) {
      expect(check(invalid)).toEqual({ exit: 1, output: "", log: "Snapshot request rejected.\n" });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the actual snapshot helper and SSH transport pass isolated SQLite and kernel fixtures", () => {
  const result = Bun.spawnSync(["python3", "test/workflows/fixtures/benchmark_snapshot_test.py"], {
    cwd: root, stdout: "pipe", stderr: "pipe",
  });
  expect({ exit: result.exitCode, log: result.stderr.toString() }).toMatchObject({ exit: 0 });
}, 90000);
