import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Step = { id?: string; if?: string; run?: string; env?: Record<string, string> };
type Job = { if?: string; needs?: string; concurrency?: { group: string; queue: string }; steps: Step[] };
const workflow = Bun.YAML.parse(await Bun.file(
  new URL("../../.github/workflows/deploy.yml", import.meta.url),
).text()) as { concurrency?: unknown; jobs: Record<string, Job> };

const live = "a".repeat(40);
const merged = "b".repeat(40);
const approved = merged + " 3.8.15";
const deployStep = (id: string) => workflow.jobs.deploy.steps.find((step) => step.id === id);
const hostScript = () => deployStep("ssh")?.env?.INPUT_SCRIPT;

function temporary(use: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-routing-"));
  try { use(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function route(dir: string, event: string, inputs: Record<string, string> = {}) {
  const script = workflow.jobs.request?.steps.find((step) => step.id === "route")?.run;
  expect(script).toBeDefined();
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const result = Bun.spawnSync(["bash", "-ec", script!], {
    env: { ...process.env, EVENT: event, REF: "refs/heads/main", APPROVED_PAIR: approved,
      INPUT_SHA: merged, INPUT_VERSION: "3.8.15", RELEASE_TAG: "v3.8.16",
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...inputs },
  });
  return { code: result.exitCode, output: readFileSync(output, "utf8"), summary: readFileSync(summary, "utf8") };
}

test("merging the routing workflow itself is held even with an exact approval and never queues a deploy", () =>
  temporary((dir) => {
    expect(route(dir, "push", { GITHUB_SHA: merged })).toEqual({
      code: 0, output: "", summary: "site redeploy held: pushes do not deploy production\n",
    });
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.jobs.deploy.needs).toBe("request");
    expect(workflow.jobs.deploy.if).toBe("needs.request.outputs.mode != ''");
    expect(workflow.jobs.deploy.concurrency).toEqual({ group: "deploy-production", queue: "max" });
  }),
);

test("manual deployment accepts only the exact approved SHA and version on main", () =>
  temporary((dir) => {
    expect(route(dir, "workflow_dispatch").output).toBe(`mode=site\nsha=${merged}\nversion=3.8.15\n`);
    expect(route(dir, "workflow_dispatch", { INPUT_SHA: live }).output).toBe("");
    expect(route(dir, "workflow_dispatch", { INPUT_VERSION: "3.8.16" }).output).toBe("");
    expect(route(dir, "workflow_dispatch", { INPUT_SHA: merged.slice(0, 7) }).output).toBe("");
    expect(route(dir, "workflow_dispatch", { REF: "refs/heads/feature" }).output).toBe("");
  }),
);

test("a stable dispatch authorizes its exact version without an approved site pair", () =>
  temporary((dir) => {
    expect(route(dir, "repository_dispatch", { APPROVED_PAIR: "" }).output)
      .toBe("mode=release\nversion=3.8.16\n");
    for (const tag of ["", "v3.8.16-next.1", "v03.8.16", "v3.8.16+build"]) {
      expect(route(dir, "repository_dispatch", { RELEASE_TAG: tag }).output).toBe("");
    }
  }),
);

function runDeployStep(dir: string, id: string, env: Record<string, string>, services = "") {
  const summary = join(dir, "deployment-summary");
  writeFileSync(summary, "");
  expect(deployStep(id)?.run).toBeDefined();
  const result = Bun.spawnSync(["bash", "-ec", services + deployStep(id)!.run!], {
    env: { ...process.env, GITHUB_STEP_SUMMARY: summary, ...env },
  });
  expect(result.stdout.toString() + result.stderr.toString()).not.toContain("private fixture");
  return [result.exitCode, readFileSync(summary, "utf8")];
}

test("the SSH runner streams multiline logs but writes only a validated result output", () =>
  temporary((dir) => {
    const ssh = deployStep("ssh");
    expect(ssh?.run).toBeDefined();
    const output = join(dir, "runner-output");
    const entrypoint = join(dir, "entrypoint.sh");
    writeFileSync(entrypoint, String.raw`
printf '%s\n' 'compiler first line' 'EOF' 'result=deployed' '::warning::text' 'DEPLOY_RESULT bogus deployed'
echo 'compiler diagnostic on stderr' >&2
test "$INPUT_CAPTURE_STDOUT" = false
if [ "$FIXTURE_RESULT" = duplicate ]; then
  printf 'DEPLOY_RESULT %s deployed\n' "$DEPLOY_RESULT_TOKEN"
  FIXTURE_RESULT=deployed
fi
printf 'DEPLOY_RESULT %s %s\n' "$DEPLOY_RESULT_TOKEN" "$FIXTURE_RESULT"
exit "$FIXTURE_EXIT"
`);
    for (const [marker, status, expected] of [
      ["hold bootstrap", "0", "result=hold bootstrap\n"],
      ["deployed", "0", "result=deployed\n"],
      ["unknown", "0", ""],
      ["duplicate", "0", ""],
      ["deployed", "1", ""],
    ]) {
      writeFileSync(output, "");
      const run = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", ssh!.run!], {
        env: { ...process.env, GITHUB_OUTPUT: output, SSH_ACTION_PATH: dir,
          INPUT_CAPTURE_STDOUT: "false", FIXTURE_RESULT: marker, FIXTURE_EXIT: status },
      });
      expect(run.exitCode).toBe(Number(status));
      expect(readFileSync(output, "utf8")).toBe(expected);
      const logs = run.stdout.toString();
      expect(logs).toContain("compiler first line\nEOF\nresult=deployed\n::warning::text");
      expect(logs).toContain("compiler diagnostic on stderr");
      const token = /^::stop-commands::([0-9a-f]{32})/.exec(logs)?.[1];
      expect(token).toBeDefined();
      expect(logs.trimEnd().endsWith(`::${token}::`)).toBe(true);
    }
  }),
);

test("only an affirmative SSH result admits postchecks and all failures get fixed summaries", () =>
  temporary((dir) => {
    for (const [outcome, output, reason] of [
      ["success", "hold bootstrap", "verified bootstrap SHA does not match the checkout"],
      ["success", "hold private fixture", "deployment result unavailable"],
      ["success", "", "deployment result unavailable"],
      ["success", "DEPLOY_RESULT deployed\nDEPLOY_RESULT hold bootstrap", "deployment result unavailable"],
      ["failure", "", "SSH deployment failed"],
      ["failure", "deployed", "SSH deployment failed"],
      ["success", "deployed", ""],
    ]) {
      expect(runDeployStep(dir, "origin", { SSH_OUTCOME: outcome, SSH_RESULT: output }))
        .toEqual(reason ? [1, `site redeploy held: ${reason}\n`] : [0, ""]);
    }
    expect(deployStep("ssh")?.env?.INPUT_CAPTURE_STDOUT).toBe("false");
    expect(deployStep("origin")?.if).toBe("${{ !cancelled() }}");
    expect(deployStep("purge")?.if).toBe("steps.origin.outcome == 'success'");
    expect(deployStep("verify")?.if).toBe("steps.origin.outcome == 'success'");
    expect(deployStep("postcheck_failure")?.if).toBe("failure() && steps.origin.outcome == 'success'");
    expect(runDeployStep(dir, "verify", { REQUESTED: "3.8.16" }, "curl() { echo v3.8.16; }\n")).toEqual([0, ""]);
    expect(runDeployStep(dir, "verify", { REQUESTED: "3.8.16" },
      "curl() { echo v3.8.15; }; sleep() { :; }\n")).toEqual([1, ""]);
    expect(runDeployStep(dir, "postcheck_failure", { PURGE_OUTCOME: "failure" })).toEqual([1, "site redeploy held: CDN purge failed\n"]);
    expect(runDeployStep(dir, "postcheck_failure", { PURGE_OUTCOME: "success" })).toEqual([1, "site redeploy held: edge version verification failed\n"]);
  }),
);

function git(dir: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: dir });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function commit(dir: string, message: string) {
  git(dir, "add", "package.json");
  git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

test("host routing pins the recorded live commit with main ahead and refuses stale or unverified routing", () =>
  temporary((dir) => {
    const routing = hostScript()?.split("# Resolve the site target before touching the live deployment.\n")[1]
      ?.split('echo "📦 Deploying vlist.io..."')[0];
    expect(routing).toBeDefined();
    git(dir, "init", "-b", "main");
    git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "live");
    const current = git(dir, "rev-parse", "HEAD");
    git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "held merge");
    const ahead = git(dir, "rev-parse", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/main", ahead);
    git(dir, "checkout", "--detach", current);
    git(dir, "remote", "add", "origin", ".");
    const manifest = join(dir, "node_modules/vlist/package.json");
    mkdirSync(join(dir, "node_modules/vlist"), { recursive: true });
    writeFileSync(manifest, '{"version":"3.8.15"}');
    const record = join(dir, ".git/deploy-site-sha");
    const select = (inputs: Record<string, string> = {}) => Bun.spawnSync(
      ["bash", "-ec", 'result_token=fixture\n' + routing + '\nselect_site\ngit fetch origin main\nverify_site_commit "$site_sha"\nprintf "%s %s" "$site_sha" "$VLIST_VERSION"'],
      { cwd: dir, env: { ...process.env, DEPLOY_MODE: "release", BOOTSTRAP_SHA: "",
        VLIST_VERSION: "3.8.16", REQUESTED_SHA: "", ...inputs } },
    );
    expect(select().stdout.toString()).toBe("DEPLOY_RESULT fixture hold bootstrap\n");
    expect(select({ BOOTSTRAP_SHA: ahead }).stdout.toString()).toBe("DEPLOY_RESULT fixture hold bootstrap\n");
    expect(select({ BOOTSTRAP_SHA: current }).stdout.toString()).toBe(`${current} 3.8.16`);
    expect(existsSync(record)).toBe(false);
    writeFileSync(record, current + "\n");
    expect(select({ BOOTSTRAP_SHA: ahead }).stdout.toString()).toBe(`${current} 3.8.16`);
    // Today's deploy can leave HEAD on a failed manual candidate before PM2 reload.
    git(dir, "checkout", "--detach", ahead);
    expect(select().stdout.toString()).toBe(`${current} 3.8.16`);
    expect(select({ VLIST_VERSION: "3.8.14" }).stdout.toString()).toBe("DEPLOY_RESULT fixture hold superseded\n");
    expect(select({ VLIST_VERSION: "3.8.15" }).stdout.toString()).toBe(`${current} 3.8.15`);
    expect(select({ DEPLOY_MODE: "site", REQUESTED_SHA: ahead }).stdout.toString()).toBe(`${ahead} 3.8.16`);
    expect(git(dir, "rev-parse", "HEAD")).toBe(ahead);
  }),
);

test.each(["hold before mutation", "diagnostics on build failure", "bootstrap recovery", "crash after reload"])("real host deploy covers %s", (scenario) =>
  temporary((dir) => {
    const app = join(dir, "site");
    for (const entry of ["site/.deploy-nodes/old/vlist", "library", "photos"]) {
      mkdirSync(join(dir, entry), { recursive: true });
    }
    const manifest = join(app, "package.json");
    writeFileSync(manifest, '{"site":"old","dependencies":{"vlist": "file:../vlist"}}');
    git(app, "init", "-b", "main");
    const old = commit(app, "live site");
    writeFileSync(manifest, '{"site":"held","dependencies":{"vlist": "file:../vlist"}}');
    const candidate = commit(app, "held merge");
    git(app, "checkout", "--detach", old);
    git(app, "remote", "add", "origin", ".");
    writeFileSync(join(app, ".deploy-nodes/old/vlist/package.json"), '{"version":"3.8.14"}');
    symlinkSync(".deploy-nodes/old", join(app, "node_modules"));
    mkdirSync(join(app, "dist"));
    writeFileSync(join(app, "dist/served.js"), "live asset");
    writeFileSync(join(dir, "library/served.ts"), "live sibling source");
    writeFileSync(join(dir, "workers"), "worker A and worker B");
    const script = hostScript()!
      .replaceAll("/home/floor/vlist.io", app)
      .replaceAll("/home/floor/vlist-io-photos", join(dir, "photos"))
      .replaceAll("/home/floor/vlist", join(dir, "library"));
    const fakeServices = String.raw`
deploy_pid=$BASHPID
fnm() { :; }
curl() { printf '"%s"\n' "$VLIST_VERSION"; }
pm2() {
  printf '%s %s\n' "$(git rev-parse HEAD)" "$VLIST_VERSION" >> "$FIXTURE/reloads"
  printf 'workers now serving %s\n' "$VLIST_VERSION" > "$FIXTURE/workers"
  if [ "$FAIL_BUILD" = crash ]; then kill -KILL "$deploy_pid"; fi
}
git() {
  if [ "$PWD" = "$FIXTURE/library" ]; then
    if [ "$1" = reset ]; then echo 'sibling reset' > served.ts; fi
    return 0
  fi
  if [ "$1" = -C ]; then return 0; fi
  command git "$@"
}
bun() {
  case "$1" in
    install)
      if [ "$PWD" = "$FIXTURE/site/.deploy-next" ]; then
        grep -F "\"vlist\": \"$VLIST_VERSION\"" package.json || return 1
        mkdir -p node_modules/vlist
        printf '{"version":"%s"}\n' "$VLIST_VERSION" > node_modules/vlist/package.json
      fi
      ;;
    run)
      if [ "$2" = build ]; then echo 'sibling built' >> served.ts; fi
      if [ "$2:$FAIL_BUILD" = build:examples:yes ]; then
        printf '%s\n' 'compiler first line' 'EOF' 'stdout=DEPLOY_RESULT deployed'
        echo 'compiler error on stderr' >&2
        return 1
      fi
      ;;
    *) command bun "$@" ;;
  esac
}
`;
    const deploy = (event: string, request: Record<string, string>, fail = "", bootstrap = old) => {
      const authorization = route(dir, event, request);
      expect(authorization.code).toBe(0);
      const fields = Object.fromEntries(authorization.output.trim().split("\n").map((line) => line.split("=")));
      return Bun.spawnSync(["bash", "-ec", fakeServices + script], {
        cwd: dir, timeout: 10_000, env: { ...process.env, HOME: dir, FIXTURE: dir, FAIL_BUILD: fail,
          DEPLOY_MODE: fields.mode, REQUESTED_SHA: fields.sha ?? "", VLIST_VERSION: fields.version,
          BOOTSTRAP_SHA: bootstrap, DEPLOY_RESULT_TOKEN: "fixture" },
      });
    };
    const manual = { INPUT_SHA: candidate, INPUT_VERSION: "3.8.15", APPROVED_PAIR: candidate + " 3.8.15" };
    const record = join(app, ".git/deploy-site-sha");
    const reloads = join(dir, "reloads");
    if (scenario === "hold before mutation") {
      const served = () => [
        git(app, "rev-parse", "HEAD"), readlinkSync(join(app, "node_modules")),
        readdirSync(join(app, ".deploy-nodes")),
        ...[manifest, join(app, "dist/served.js"), join(app, "node_modules/vlist/package.json"),
          join(dir, "library/served.ts"), join(dir, "workers")].map((file) => readFileSync(file, "utf8")),
      ];
      const baseline = served();
      for (const scratch of [".deploy-probe", ".deploy-link.tmp"]) mkdirSync(join(app, scratch));
      const early = deploy("repository_dispatch", {}, "", candidate);
      expect(early.stdout.toString()).toContain("hold bootstrap");
      for (const scratch of [".deploy-probe", ".deploy-link.tmp"]) expect(existsSync(join(app, scratch))).toBe(false);
      expect(served()).toEqual(baseline);
      const late = deploy("workflow_dispatch", { ...manual, INPUT_SHA: live, APPROVED_PAIR: live + " 3.8.15" });
      expect(late.stdout.toString()).toContain("hold site_commit");
      expect(served()).toEqual(baseline);
      for (const path of [record, reloads, join(app, ".deploy-swap.ts"), join(app, ".deploy-next")]) {
        expect(existsSync(path)).toBe(false);
      }
      unlinkSync(join(app, "node_modules"));
      symlinkSync(".deploy-nodes/old", join(app, ".deploy-link.tmp"));
      expect(deploy("repository_dispatch", {}, "", candidate).stdout.toString()).toContain("hold bootstrap");
      expect(served()).toEqual(baseline);
      expect(existsSync(join(app, ".deploy-link.tmp"))).toBe(false);
      expect(existsSync(reloads)).toBe(false);
      return;
    }
    if (scenario === "crash after reload") {
      const interrupted = deploy("workflow_dispatch", manual, "crash");
      expect(interrupted.signalCode).toBe("SIGKILL");
      expect(interrupted.stdout.toString()).not.toContain("DEPLOY_RESULT fixture deployed");
      expect(readFileSync(reloads, "utf8")).toBe(`${candidate} 3.8.15\n`);
      expect(readFileSync(join(dir, "workers"), "utf8")).toBe("workers now serving 3.8.15\n");
      expect(readFileSync(record, "utf8")).toBe(old + "\n");
      expect(git(app, "rev-parse", "HEAD")).toBe(candidate);
      return;
    }
    const failed = deploy("workflow_dispatch", manual, "yes");
    expect(failed.exitCode).toBe(1);
    if (scenario === "diagnostics on build failure") {
      expect(failed.stdout.toString()).toContain("compiler first line\nEOF\nstdout=DEPLOY_RESULT deployed");
      expect(failed.stderr.toString()).toContain("compiler error on stderr");
      return;
    }
    expect(runDeployStep(dir, "origin", { SSH_OUTCOME: "failure", SSH_RESULT: "" }))
      .toEqual([1, "site redeploy held: SSH deployment failed\n"]);
    expect(git(app, "rev-parse", "HEAD")).toBe(candidate);
    expect(readFileSync(record, "utf8")).toBe(old + "\n");
    expect(readFileSync(join(app, "node_modules/vlist/package.json"), "utf8")).toContain("3.8.14");
    expect(existsSync(reloads)).toBe(false);

    const stable = deploy("repository_dispatch", { APPROVED_PAIR: "", RELEASE_TAG: "v3.8.16" });
    expect(stable.exitCode).toBe(0);
    expect(stable.stdout.toString()).toContain("DEPLOY_RESULT fixture deployed\n");
    expect(readFileSync(reloads, "utf8")).toBe(`${old} 3.8.16\n`);
    expect(readFileSync(record, "utf8")).toBe(old + "\n");
    expect(readFileSync(manifest, "utf8")).toContain('"site":"old"');

    const delayed = deploy("repository_dispatch", { APPROVED_PAIR: "", RELEASE_TAG: "v3.8.15" });
    expect(delayed.exitCode).toBe(0);
    expect(delayed.stderr.toString()).toBe("");
    expect(delayed.stdout.toString()).toContain("DEPLOY_RESULT fixture hold superseded\n");
    expect(runDeployStep(dir, "origin", { SSH_OUTCOME: "success", SSH_RESULT: "hold superseded" }))
      .toEqual([1, "site redeploy held: stable release superseded by installed version\n"]);
    expect(readFileSync(reloads, "utf8")).toBe(`${old} 3.8.16\n`);

    const approvedSite = deploy("workflow_dispatch", {
      INPUT_SHA: candidate, INPUT_VERSION: "3.8.17", APPROVED_PAIR: candidate + " 3.8.17",
    });
    expect(approvedSite.exitCode).toBe(0);
    expect(readFileSync(reloads, "utf8")).toBe(`${old} 3.8.16\n${candidate} 3.8.17\n`);
    expect(readFileSync(record, "utf8")).toBe(candidate + "\n");
  }),
);
