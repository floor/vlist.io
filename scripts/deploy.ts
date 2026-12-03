#!/usr/bin/env bun

/**
 * Manual deploy script for vlist.io
 * Triggers the GitHub Actions deploy workflow and monitors until complete.
 *
 * Usage:
 *   bun run deploy <full site SHA> <stable vlist version>
 */

const REPO = "floor/vlist.io"

const [sha, version, ...extra] = process.argv.slice(2)
const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
if (extra.length || !/^[0-9a-f]{40}$/.test(sha ?? "") || !stable.test(version ?? "")) {
  console.error("Usage: bun run deploy <full site SHA> <stable vlist version>")
  process.exit(1)
}

const workflow = "deploy.yml"
const label = "vlist.io"

async function run(cmd: string[]): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" })
  const out = await new Response(proc.stdout).text()
  const err = await new Response(proc.stderr).text()
  const code = await proc.exited
  if (code !== 0) throw new Error(`Command failed: ${cmd.join(" ")}\n${err}`)
  return out.trim()
}

async function main(): Promise<void> {
  console.log(`\nDeploying ${label}...\n`)

  const url = await run(["gh", "workflow", "run", workflow, "--repo", REPO, "--ref", "main",
    "-f", `site_sha=${sha}`, "-f", `version=${version}`])
  const prefix = `https://github.com/${REPO}/actions/runs/`
  const runId = url.slice(prefix.length)
  if (!url.startsWith(prefix) || !/^[0-9]+$/.test(runId)) {
    throw new Error("GitHub CLI did not return a run URL. Check Actions for the submitted request.")
  }
  console.log(url)

  try {
    await run(["gh", "run", "watch", runId, "--repo", REPO, "--exit-status"])
  } catch {
    throw new Error(`Deploy failed. See ${url}`)
  }
  console.log(`Deployed ${label} successfully.\n`)
}

main().catch((error: Error) => {
  console.error(error.message)
  process.exitCode = 1
})
