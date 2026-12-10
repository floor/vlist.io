import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");
const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/deploy.yml"), "utf8")) as any;

test("only an admitted main request can reach the filtered deployment transport", () => {
  expect(workflow.on.repository_dispatch.types).toEqual(["vlist-released"]);
  expect(workflow.on.schedule).toBeUndefined();
  expect(workflow.jobs.deploy.needs).toBe("request");
  expect(workflow.jobs.deploy.if).toContain("github.ref == 'refs/heads/main'");
  expect(workflow.jobs.deploy.concurrency).toMatchObject({ queue: "max", "cancel-in-progress": false });
  expect(workflow.jobs.deploy.permissions?.actions).toBeUndefined();
  const steps = workflow.jobs.deploy.steps;
  const recovery = steps.find((step: any) => step.id === "recovery");
  expect(JSON.stringify(recovery)).not.toContain("GH_TOKEN");
  expect(recovery.run).toContain("https://api.github.com/repos/");
  expect(steps.find((step: any) => step.id === "ssh").run).toBe("bash scripts/production-ssh.sh");
  expect(steps.find((step: any) => step.id === "finish").run).toBe("bash scripts/production-ssh.sh");
  expect(steps.some((step: any) => step.uses?.includes("ssh-action"))).toBe(false);
});

test("a fresh attempt uses an actual confined pair and leaves only a bounded manifest after success", () => {
  const result = Bun.spawnSync(["python3", "-B", "test/workflows/fixtures/unattended_snapshot_test.py"], {
    cwd: root, stdout: "pipe", stderr: "pipe",
  });
  expect({ code: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({ code: 0 });
}, 90000);

test("required deployment phases are unattended and protection failures have fixed reasons", () => {
  const source = readFileSync(join(root, "scripts/deploy-production.sh"), "utf8");
  expect(source).not.toContain("wait_for_manual_benchmark");
  expect(source).toContain("run_snapshot pre");
  expect(source).toContain("run_snapshot post");
  expect(source).toContain("run_snapshot accept");
  const summary = workflow.jobs.deploy.steps.find((step: any) => step.id === "summary");
  expect(summary.run).toContain("site redeploy held:");
  expect(summary.env).toHaveProperty("CAPACITY_WARNING");
});
