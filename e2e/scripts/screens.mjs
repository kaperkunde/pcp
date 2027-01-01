// Compares the owner's key pages with how they looked before a change, both
// drawn on this machine: the pictures in e2e/screenshots are CI's, and no
// other machine's fonts match them.
//
//   pnpm test:e2e:screens [base]      # base: origin/develop unless named
//
// The pictures to compare with come from the commit this checkout left the
// base at, built and drawn in a worktree of its own in the temporary folder,
// so nothing is stashed and its dependencies are its own. They stay in
// e2e/.screenshots until that commit is another one: a second run only
// builds and compares this checkout, uncommitted changes included.
import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..")
const pictures = path.join(root, "e2e", ".screenshots")
// Names the commit the pictures are of; written last, so pictures of a run
// that broke off are never taken for whole.
const marker = path.join(pictures, "commit")

const env = { ...process.env, PCP_E2E_SCREENSHOTS: "1", HUSKY: "0" }
// CI's own pictures, another server and the dev server are what this is not.
delete env.CI
delete env.PCP_URL
delete env.PCP_E2E_DEV

function run(cwd, command, ...args) {
  execFileSync(command, args, { cwd, env, stdio: "inherit" })
}

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
}

/** Builds the app in `cwd` and runs its screens project on a new database. */
function screens(cwd, updateSnapshots) {
  run(cwd, "pnpm", "test:e2e:build")
  run(cwd, "pnpm", "test:e2e:reset")
  run(
    cwd,
    "pnpm",
    "exec",
    "playwright",
    "test",
    "--project=screens",
    `--update-snapshots=${updateSnapshots}`,
  )
}

function drawBase(commit) {
  const parent = mkdtempSync(path.join(tmpdir(), "pcp-screens-"))
  const worktree = path.join(parent, "base")
  try {
    git("worktree", "add", "--detach", worktree, commit)
    run(worktree, "pnpm", "install", "--frozen-lockfile")
    run(worktree, "pnpm", "db:generate")
    screens(worktree, "all")
    rmSync(pictures, { recursive: true, force: true })
    cpSync(path.join(worktree, "e2e", ".screenshots"), pictures, {
      recursive: true,
    })
    writeFileSync(marker, commit)
  } finally {
    rmSync(parent, { recursive: true, force: true })
    git("worktree", "prune")
  }
}

/** Playwright reuses a server that answers, and would draw that one twice. */
function portTaken(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "localhost" })
    socket.once("connect", () => {
      socket.destroy()
      resolve(true)
    })
    socket.once("error", () => resolve(false))
  })
}

// Ctrl-C ends the command that is running, which throws here: the worktree
// is still removed.
process.on("SIGINT", () => {})

try {
  if (await portTaken(3000)) {
    throw new Error("something answers on port 3000: stop it first")
  }
  const commit = git("merge-base", process.argv[2] ?? "origin/develop", "HEAD")
  if (existsSync(marker) && readFileSync(marker, "utf8") === commit) {
    console.log(`[e2e] comparing with the pictures kept of ${commit}`)
  } else {
    console.log(`[e2e] drawing the pages of ${commit}`)
    drawBase(commit)
  }
  console.log("[e2e] drawing the pages of this checkout")
  // A page the base has no picture of fails as missing, and is not written:
  // the next run would pass on it.
  screens(root, "none")
} catch (error) {
  console.error(`[e2e] ${error instanceof Error ? error.message : error}`)
  process.exitCode = 1
}
