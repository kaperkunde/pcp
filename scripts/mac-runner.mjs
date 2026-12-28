// Which Mac builds a release's app (.github/workflows/build-desktop.yml).
// GitHub's runner is asked first. When it is late, a build on the
// organization's own Mac is queued as well, and one of the two is dropped
// before it builds, so an app is built and attached once. GitHub gives up on
// a job that found no runner in 15 minutes; an own runner that is offline
// leaves its job queued for a day, which is why that one is given up here.
//
//   node scripts/mac-runner.mjs late       wait for GitHub's runner, and
//                                          write late=true or late=false
//   node scripts/mac-runner.mjs decide     wait for either to start, and
//                                          write drop=github or drop=own
//   node scripts/mac-runner.mjs handover   on the own Mac: wait until
//                                          GitHub's job is out of the way
//
// HOSTED_JOB_NAME and OWN_JOB_NAME name the two jobs. Their state is read
// from the run's list of jobs, which is public in a public repository, so no
// job needs a permission for it. Anything that cannot be read leaves the
// build with GitHub.

import { appendFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const MINUTE = 60_000
const POLL_MS = 20_000
const REQUEST_TIMEOUT_MS = 15_000

/** How long GitHub's runner has to start before the own Mac is asked too. */
export const GITHUB_START_MS = 5 * MINUTE
/** How long the own Mac has to start: it may be busy, or off. */
export const OWN_START_MS = 30 * MINUTE
/** How long the own Mac waits for GitHub's job to be dropped. */
export const HANDOVER_MS = 10 * MINUTE

/**
 * @typedef {{ name: string, status: string, conclusion?: string | null, runner_name?: string | null }} Job
 * @typedef {"waiting" | "running" | "done" | "gone"} State
 *   gone: over without a build, dropped or never given a runner
 */

/**
 * A called workflow's jobs are listed as "<caller> / <name>".
 *
 * @param {Job[]} jobs @param {string} name @returns {State}
 */
export function jobState(jobs, name) {
  const job = jobs.find((j) => j.name === name || j.name.endsWith(` / ${name}`))
  if (!job) return "waiting"
  if (job.status === "in_progress") return "running"
  if (job.status !== "completed") return "waiting"
  return job.conclusion === "cancelled" || !job.runner_name ? "gone" : "done"
}

/**
 * Whether the own Mac is asked too; null to go on waiting.
 *
 * @param {State} github @param {boolean} timeUp @returns {boolean | null}
 */
export function isLate(github, timeUp) {
  if (github === "running" || github === "done") return false
  return github === "gone" || timeUp ? true : null
}

/**
 * Which job is dropped; null to go on waiting. GitHub's wins when both have
 * started.
 *
 * @param {State} github @param {State} own @param {boolean} timeUp
 * @returns {"github" | "own" | null}
 */
export function toDrop(github, own, timeUp) {
  if (github === "running" || github === "done") return "own"
  if (own === "running" || own === "done") return "github"
  return own === "gone" || timeUp ? "own" : null
}

/**
 * Asks until there is an answer or the time is up. A list that cannot be
 * read is asked for again; one that still cannot at the end answers null.
 *
 * @template T
 * @param {object} options
 * @param {() => Promise<Job[]>} options.list
 * @param {(jobs: Job[], timeUp: boolean) => T | null} options.answer
 * @param {number} options.limitMs
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<unknown>} [options.wait]
 * @returns {Promise<T | null>}
 */
export async function poll({
  list,
  answer,
  limitMs,
  now = Date.now,
  wait = sleep,
}) {
  const end = now() + limitMs
  for (;;) {
    const timeUp = now() >= end
    try {
      const found = answer(await list(), timeUp)
      if (found !== null) return found
    } catch (error) {
      console.log(
        `::warning::The run's jobs could not be read: ${error instanceof Error ? error.message : error}`,
      )
    }
    if (timeUp) return null
    await wait(POLL_MS)
  }
}

/** @param {NodeJS.ProcessEnv} env @returns {Promise<Job[]>} */
async function listJobs(env) {
  const url = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.GH_TOKEN}`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`GitHub answered ${response.status}`)
  return (await response.json()).jobs
}

/** @param {string | undefined} command @param {NodeJS.ProcessEnv} env */
async function main(command, env) {
  const { HOSTED_JOB_NAME: github, OWN_JOB_NAME: own } = env
  if (!github || !own) throw new Error("HOSTED_JOB_NAME and OWN_JOB_NAME?")
  const list = () => listJobs(env)
  /** @param {string} line */
  const output = (line) => {
    console.log(line)
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${line}\n`)
  }

  if (command === "late") {
    const late = await poll({
      list,
      limitMs: GITHUB_START_MS,
      answer: (jobs, timeUp) => isLate(jobState(jobs, github), timeUp),
    })
    return output(`late=${late ?? false}`)
  }
  if (command === "decide") {
    const drop = await poll({
      list,
      limitMs: OWN_START_MS,
      answer: (jobs, timeUp) =>
        toDrop(jobState(jobs, github), jobState(jobs, own), timeUp),
    })
    return output(`drop=${drop ?? "own"}`)
  }
  if (command === "handover") {
    const free = await poll({
      list,
      limitMs: HANDOVER_MS,
      answer: (jobs) => (jobState(jobs, github) === "gone" ? true : null),
    })
    if (free) return console.log("GitHub's job is out of the way.")
    throw new Error("GitHub's job was not dropped; this Mac does not build.")
  }
  throw new Error("Usage: node scripts/mac-runner.mjs late | decide | handover")
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv[2], process.env)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
