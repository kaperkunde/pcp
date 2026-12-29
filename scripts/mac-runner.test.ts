import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"

import { isLate, jobState, poll, toDrop } from "./mac-runner.mjs"

const workflows = path.resolve(__dirname, "../.github/workflows")
const read = (file: string) => readFileSync(path.join(workflows, file), "utf8")

type Step = { name?: string; uses?: string; run?: string }
type Workflow = {
  on: Record<string, unknown>
  jobs: Record<
    string,
    { if?: string; "runs-on": string; steps: Step[]; permissions?: object }
  >
}

const APP = "macOS app (Apple silicon)"
const listed = (status: string, conclusion?: string, runner_name = "") => [
  { name: `desktop apps / ${APP}, our own Mac`, status: "queued" },
  { name: `desktop apps / ${APP}`, status, conclusion, runner_name },
]

describe("jobState", () => {
  it("finds the job by its own name under the caller's", () => {
    expect(jobState(listed("in_progress"), APP)).toBe("running")
    expect(jobState(listed("in_progress"), `${APP}, our own Mac`)).toBe(
      "waiting",
    )
    expect(jobState([], APP)).toBe("waiting")
  })

  it("tells a job that never had a runner from one that built", () => {
    // What GitHub leaves of a job its runners did not take in 15 minutes.
    expect(jobState(listed("completed", "cancelled"), APP)).toBe("gone")
    expect(jobState(listed("completed", "failure"), APP)).toBe("gone")
    expect(jobState(listed("completed", "failure", "GitHub 1"), APP)).toBe(
      "done",
    )
    expect(jobState(listed("completed", "success", "GitHub 1"), APP)).toBe(
      "done",
    )
  })
})

describe("the choice of a runner", () => {
  it("asks the own Mac only when GitHub's is late or gave up", () => {
    expect(isLate("waiting", false)).toBeNull()
    expect(isLate("waiting", true)).toBe(true)
    expect(isLate("gone", false)).toBe(true)
    expect(isLate("running", true)).toBe(false)
    expect(isLate("done", true)).toBe(false)
  })

  it("drops whichever did not start, and the own Mac's when both did", () => {
    expect(toDrop("waiting", "waiting", false)).toBeNull()
    expect(toDrop("waiting", "running", false)).toBe("github")
    expect(toDrop("gone", "running", false)).toBe("github")
    expect(toDrop("running", "waiting", false)).toBe("own")
    expect(toDrop("running", "running", false)).toBe("own")
  })

  it("leaves the build with GitHub when the own Mac does not start", () => {
    expect(toDrop("waiting", "waiting", true)).toBe("own")
    expect(toDrop("gone", "waiting", false)).toBeNull()
    expect(toDrop("gone", "waiting", true)).toBe("own")
  })
})

describe("poll", () => {
  const clock = () => {
    let time = 0
    return {
      now: () => time,
      wait: async (ms: number) => void (time += ms),
    }
  }

  it("asks again after a list it could not read", async () => {
    let asked = 0
    const found = await poll({
      ...clock(),
      limitMs: 60_000,
      list: async () => {
        if (++asked === 1) throw new Error("503")
        return listed("in_progress")
      },
      answer: (jobs, timeUp) => isLate(jobState(jobs, APP), timeUp),
    })
    expect(found).toBe(false)
    expect(asked).toBe(2)
  })

  it("answers nothing when the list cannot be read at the end", async () => {
    const found = await poll({
      ...clock(),
      limitMs: 60_000,
      list: () => Promise.reject(new Error("403")),
      answer: () => true,
    })
    expect(found).toBeNull()
  })
})

describe("the workflows", () => {
  const { on, jobs } = parse(read("build-desktop.yml")) as Workflow

  it("name the own runner in build-desktop.yml alone, which only release.yml calls", () => {
    const files = readdirSync(workflows)
    const having = (text: string) => files.filter((f) => read(f).includes(text))

    expect(having("vars.RELEASE_MAC_RUNNER")).toEqual(["build-desktop.yml"])
    expect(having("uses: ./.github/workflows/build-desktop.yml")).toEqual([
      "release.yml",
    ])
    expect(Object.keys(on)).toEqual(["workflow_call"])
    expect(
      Object.keys((parse(read("release.yml")) as Workflow).on).sort(),
    ).toEqual(["push", "workflow_dispatch"])
  })

  it("use it only with the variable set, for a release from main", () => {
    for (const job of [jobs.late, jobs.own]) {
      expect(job.if).toContain("vars.RELEASE_MAC_RUNNER != ''")
      expect(job.if).toContain("github.ref == 'refs/heads/main'")
    }
    expect(jobs.own.if).toContain("needs.late.outputs.late == 'true'")
    expect(jobs.desktop["runs-on"]).toBe("${{ inputs.os }}")
  })

  it("never take a runner's label from the caller but GitHub's", () => {
    // Any workflow may call build-desktop.yml at main, which the own Mac's
    // runner group accepts: a pull request's could name the Mac's label.
    expect(jobs.desktop.if).toBe(
      `contains(fromJSON('["macos-latest", "windows-latest"]'), inputs.os)`,
    )
    const matrix = (
      parse(read("release.yml")) as {
        jobs: {
          desktop: { strategy: { matrix: { include: { os: string }[] } } }
        }
      }
    ).jobs.desktop.strategy.matrix.include
    for (const { os } of matrix) {
      expect(["macos-latest", "windows-latest"]).toContain(os)
    }
    // No input is written into a script, where it could add a command.
    for (const job of Object.values(jobs)) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? "").not.toContain("${{ inputs.")
      }
    }
  })

  it("build with the same steps on both, the own Mac after the handover", () => {
    const handover = jobs.own.steps.findIndex((step) =>
      step.run?.includes("mac-runner.mjs handover"),
    )
    expect(jobs.own.steps[handover + 1].name).toBe("Set the version")
    expect(jobs.own.steps.filter((_, i) => i !== handover)).toEqual(
      jobs.desktop.steps,
    )
  })

  it("name the jobs as the script looks for them", () => {
    const named = jobs as unknown as Record<string, { name: string }>
    const { env } = jobs.late.steps[1] as { env: Record<string, string> }
    expect(env.HOSTED_JOB_NAME).toBe(named.desktop.name)
    expect(env.OWN_JOB_NAME).toBe(named.own.name)
  })
})
