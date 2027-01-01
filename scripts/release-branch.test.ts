import { execFileSync, spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { parse } from "yaml"

// The steps that cut a release branch (release-branch.yml) and bring the
// release back into develop (release.yml), run as the workflows hold them,
// against a scratch repository and its remote.

const root = path.resolve(__dirname, "..")

function step(file: string, name: string) {
  const { jobs } = parse(
    readFileSync(path.join(root, ".github/workflows", file), "utf8"),
  ) as { jobs: Record<string, { steps?: { name?: string; run?: string }[] }> }
  const found = Object.values(jobs)
    .flatMap((job) => job.steps ?? [])
    .find((s) => s.name === name)
  if (!found?.run) throw new Error(`${file} has no step "${name}"`)
  return found.run
}

const CUT = step("release-branch.yml", "Cut the branch")
const MERGE = step("release.yml", "Merge the release into develop")
const CHECK = step("release.yml", "Check develop's builds")

let dir: string
let work: string

const env = () => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GITHUB_OUTPUT: path.join(dir, "output"),
  GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
  GH_REPO: "o/r",
})

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: work,
    env: env(),
    encoding: "utf8",
    stdio: "pipe",
  }).trim()

/** Runs a step as GitHub does, on the remote's state as a checkout has it. */
function run(script: string, vars: Record<string, string>) {
  git("fetch", "--quiet", "origin")
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
    cwd: work,
    env: { ...env(), ...vars },
    encoding: "utf8",
  })
  return { status: result.status, out: result.stdout + result.stderr }
}

function write(file: string, text: string) {
  writeFileSync(path.join(work, file), text)
}

const pkg = (version: string) =>
  `${JSON.stringify({ name: "p", version, type: "module" }, null, 2)}\n`

/** A commit on develop that changes one file, pushed. */
function develop(file: string, text = file) {
  git("checkout", "--quiet", "-B", "develop", "origin/develop")
  write(file, text)
  git("add", "-A")
  git("commit", "--quiet", "-m", file)
  git("push", "--quiet", "origin", "develop")
  return git("rev-parse", "HEAD")
}

/** Merges `from` into main and makes the release commit, as release.yml does. */
function release(from: string, version: string) {
  git("fetch", "--quiet", "origin")
  git("checkout", "--quiet", "-B", "main", "origin/main")
  git("merge", "--quiet", "--no-ff", "-m", "release pull request", from)
  write("package.json", pkg(version))
  write("CHANGELOG.md", version)
  git("add", "-A")
  git("commit", "--quiet", "-m", `Release v${version}`)
  git("tag", "-a", `v${version}`, "-m", version)
  git("push", "--quiet", "origin", "main", `v${version}`)
  return git("rev-parse", "HEAD")
}

const remote = (branch: string) =>
  git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0]

const output = () => readFileSync(path.join(dir, "output"), "utf8")

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pcp-release-branch-"))
  work = path.join(dir, "work")
  mkdirSync(path.join(work, "scripts"), { recursive: true })
  execFileSync("git", ["init", "--quiet", "--bare", path.join(dir, "remote")])
  git("init", "--quiet", "-b", "main")
  git("remote", "add", "origin", path.join(dir, "remote"))
  copyFileSync(
    path.join(root, "scripts/version.mjs"),
    path.join(work, "scripts/version.mjs"),
  )
  write("package.json", pkg("1.0.0"))
  write("CHANGELOG.md", "1.0.0")
  git("add", "-A")
  git("commit", "--quiet", "-m", "Release v1.0.0")
  git("tag", "-a", "v1.0.0", "-m", "1.0.0")
  git("push", "--quiet", "origin", "main", "main:develop", "v1.0.0")
  git("fetch", "--quiet", "origin")
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("cutting a release branch", () => {
  it("makes it at the chosen commit, which later merges do not move", () => {
    const chosen = develop("a")
    develop("b")

    const cut = run(CUT, { COMMIT: chosen.slice(0, 10) })

    expect(cut.status, cut.out).toBe(0)
    develop("c")
    expect(remote("release/1.0.1")).toBe(chosen)
    expect(readFileSync(path.join(dir, "summary"), "utf8")).toContain(
      "https://github.com/o/r/compare/main...release/1.0.1?expand=1",
    )
  })

  it("takes the newest commit when none is given", () => {
    const newest = develop("a")

    expect(run(CUT, { COMMIT: "" }).status).toBe(0)
    expect(remote("release/1.0.1")).toBe(newest)
  })

  it("never moves a branch that exists", () => {
    const first = develop("a")
    expect(run(CUT, { COMMIT: "" }).status).toBe(0)
    develop("b")

    const again = run(CUT, { COMMIT: "" })

    expect(again.status).toBe(1)
    expect(again.out).toContain("::error::release/1.0.1 was not made")
    expect(remote("release/1.0.1")).toBe(first)
  })

  it("refuses what is not an unreleased commit of develop", () => {
    const released = git("rev-parse", "origin/main")
    develop("a")
    git("checkout", "--quiet", "-b", "other")
    git("commit", "--quiet", "--allow-empty", "-m", "other")
    const other = git("rev-parse", "HEAD")

    expect(run(CUT, { COMMIT: released }).out).toContain("nothing to release")
    expect(run(CUT, { COMMIT: other }).out).toContain("is not on develop")
    expect(run(CUT, { COMMIT: "0123456789" }).out).toContain("no commit")
    expect(run(CUT, { COMMIT: "--all" }).out).toContain("Give the hash")
    expect(git("ls-remote", "origin", "refs/heads/release/*")).toBe("")
  })
})

describe("bringing a release back into develop", () => {
  const VERSION = "1.0.1"
  const after = () => {
    const merge = run(MERGE, { VERSION })
    expect(merge.status, merge.out).toBe(0)
    const level = /^level=(.*)$/m.exec(output())![1]!
    const check = run(CHECK, { VERSION, LEVEL: level })
    expect(check.status, check.out).toBe(0)
    return merge.out
  }

  it("fast-forwards a develop with nothing of its own, and moves its tag", () => {
    const tip = release(develop("a"), VERSION)

    after()

    expect(remote("develop")).toBe(tip)
    expect(output()).toContain("tag=true")
  })

  it("merges into a develop that moved on, and leaves its tag", () => {
    const chosen = develop("a")
    const later = develop("b")
    const tip = release(chosen, VERSION)

    after()

    git("fetch", "--quiet", "origin")
    expect(git("show", "-s", "--format=%P", "origin/develop")).toBe(
      `${later} ${tip}`,
    )
    expect(git("show", "origin/develop:package.json")).toContain(VERSION)
    expect(git("show", "origin/develop:b")).toBe("b")
    // The release lacks b, which a build of develop may already have.
    expect(output()).toContain("tag=false")
    // The next steps run on the release, not on develop.
    expect(git("rev-parse", "HEAD")).toBe(tip)
  })

  it("leaves a conflict to a person without failing the release", () => {
    const chosen = develop("a")
    const later = develop("package.json", pkg("1.1.0"))
    const tip = release(chosen, VERSION)

    expect(after()).toContain("::warning::v1.0.1 could not be merged")

    expect(remote("develop")).toBe(later)
    expect(output()).toContain("tag=false")
    expect(git("rev-parse", "HEAD")).toBe(tip)
    expect(git("status", "--porcelain")).toBe("")
  })
})
