#!/usr/bin/env bun

const REPO = "floor/vlist.io"
const [sha, version, extra] = process.argv.slice(2)
const stable = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/

if (!sha || !version || extra !== undefined || !/^[a-f0-9]{40}$/.test(sha) || !stable.test(version)) {
  console.error("Usage: bun run deploy <full-site-sha> <stable-vlist-version>")
  process.exit(1)
}

const dispatch = Bun.spawn([
  "gh", "workflow", "run", "deploy.yml", "--repo", REPO, "--ref", "main",
  "-f", `site_sha=${sha}`, "-f", `version=${version}`,
], { stdout: "pipe", stderr: "inherit" })
const url = (await new Response(dispatch.stdout).text()).trim()
if (await dispatch.exited !== 0) process.exit(1)

const runId = url.match(/^https:\/\/github\.com\/floor\/vlist\.io\/actions\/runs\/(\d+)$/)?.[1]
if (!runId) {
  console.error("GitHub accepted the request without returning a run URL. Check the Deploy workflow for the requested SHA.")
  process.exit(1)
}

console.log(url)
const watch = Bun.spawn(["gh", "run", "watch", runId, "--repo", REPO, "--exit-status"],
  { stdout: "inherit", stderr: "inherit" })
process.exit(await watch.exited)
