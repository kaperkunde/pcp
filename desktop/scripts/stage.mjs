// Stages the server the app runs: the same files the Dockerfile copies into
// the image (the standalone output, the static assets, public/ and the
// migrations), with better-sqlite3's prebuilt binaries cut down to the one for
// the platform and arch packaged. Nothing of the app changes; the wrapper is a second host
// for the same build. The image's entry point (docker/start.cjs) is not
// staged: it picks HOSTNAME, which the wrapper sets itself; what else it does
// (the peer stamp) is docker/peer-stamp.cjs, staged with server-entry.cjs.
//
// The commit and the time of the build (PCP_COMMIT, PCP_BUILT_AT) are in the
// standalone output already: next.config.ts writes them into the build, from
// the Dockerfile's build arguments in the image and from build-desktop.yml's
// Build step here, so nothing of them is staged or set apart.
//
// Nor is install.sh, which the image carries only for the Linux installer on
// the host to read when it updates a container: the app has no installer.
//
// Chromium, which the Dockerfile installs for the browser, is not staged:
// the app looks for one on the machine (PCP_BROWSER_EXECUTABLE, or where
// Playwright installs it), and the Browser page's Install Chromium puts one
// in the data folder (lib/core/browser/install.ts, in the server's process).
//
//   node scripts/stage.mjs [--arch arm64|x64] [--electron-version x.y.z]
//
// Reads ../.next/standalone (run `pnpm build` at the repository root first)
// and writes ./server, plus the icon electron-builder cuts the platform icons
// from. The arch defaults to this machine's; a release build passes the one
// it packages for.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const desktopDir = fileURLToPath(new URL("..", import.meta.url))
const rootDir = path.resolve(desktopDir, "..")
const standaloneDir = path.join(rootDir, ".next", "standalone")
const serverDir = path.join(desktopDir, "server")

/** @param {string[]} argv */
function parseArgs(argv) {
  const options = { arch: process.arch, electronVersion: undefined }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--arch") options.arch = argv[++i]
    else if (argv[i] === "--electron-version")
      options.electronVersion = argv[++i]
    else throw new Error(`Unknown argument: ${argv[i]}`)
  }
  if (!["arm64", "x64"].includes(options.arch)) {
    throw new Error(`--arch must be arm64 or x64, not "${options.arch}".`)
  }
  return options
}

function installedElectronVersion() {
  const pkg = createRequire(path.join(desktopDir, "package.json"))(
    "electron/package.json",
  )
  return pkg.version
}

/** Every package.json named better-sqlite3 under a directory. */
function findPackages(dir, name, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      findPackages(full, name, found)
    } else if (entry.name === "package.json") {
      try {
        if (JSON.parse(readFileSync(full, "utf8")).name === name) {
          found.push(path.dirname(full))
        }
      } catch {
        // Not a package manifest (a fixture, a file in a test); skip it.
      }
    }
  }
  return found
}

/**
 * Links in the output would be pnpm's layout showing through: a symlinked
 * node_modules works on the machine that built it, and nowhere an installer
 * puts it. The release builds install the root with pnpm's hoisted linker
 * (`pnpm install --config.node-linker=hoisted`), which lays node_modules out
 * flat, so the standalone output is plain files.
 */
function assertNoSymlinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(
        `${path.relative(desktopDir, full)} is a symlink. Install the root with \`pnpm install --config.node-linker=hoisted\` and run \`pnpm build\` again, so the standalone output holds files rather than links.`,
      )
    }
    if (entry.isDirectory()) assertNoSymlinks(full)
  }
}

function copyServer() {
  if (!existsSync(path.join(standaloneDir, "server.js"))) {
    throw new Error(
      `${standaloneDir} has no server.js. Run \`pnpm build\` at the repository root first.`,
    )
  }

  rmSync(serverDir, { recursive: true, force: true })

  // The Dockerfile's COPY lines, in order.
  const copy = (from, to) =>
    cpSync(from, to, { recursive: true, verbatimSymlinks: true })
  copy(standaloneDir, serverDir)
  copy(
    path.join(rootDir, ".next", "static"),
    path.join(serverDir, ".next", "static"),
  )
  copy(path.join(rootDir, "public"), path.join(serverDir, "public"))
  copy(
    path.join(rootDir, "prisma", "migrations"),
    path.join(serverDir, "prisma", "migrations"),
  )

  copy(
    path.join(rootDir, "scripts", "snapshot.mjs"),
    path.join(serverDir, "scripts", "snapshot.mjs"),
  )

  // The Dockerfile's start.cjs stamps each request with the address that
  // connected; here the entry the app forks does, with the same helper.
  copy(
    path.join(rootDir, "docker", "peer-stamp.cjs"),
    path.join(serverDir, "peer-stamp.cjs"),
  )
  copy(
    path.join(desktopDir, "server-entry.cjs"),
    path.join(serverDir, "server-entry.cjs"),
  )

  assertNoSymlinks(serverDir)
}

/**
 * better-sqlite3 13 is built on Node-API, whose ABI is stable across Node and
 * Electron versions, so the binary the package ships (`prebuilds/<platform>-
 * <arch>.node`) loads in Electron's Node as it is: nothing is compiled or
 * fetched per Electron version (12 was built against V8 itself, and stopped
 * compiling with Electron 45). This checks the staged copy holds the binary
 * for the platform and arch the app is packaged for, and drops the others.
 */
function checkSqlite({ arch }) {
  const staged = findPackages(
    path.join(serverDir, "node_modules"),
    "better-sqlite3",
  )
  if (staged.length === 0) {
    throw new Error("The standalone output has no better-sqlite3 package.")
  }

  const rootRequire = createRequire(path.join(rootDir, "package.json"))
  const version = JSON.parse(
    readFileSync(rootRequire.resolve("better-sqlite3/package.json"), "utf8"),
  ).version
  const keep = `${process.platform}-${arch}.node`

  for (const dir of staged) {
    const stagedVersion = JSON.parse(
      readFileSync(path.join(dir, "package.json"), "utf8"),
    ).version
    if (stagedVersion !== version) {
      throw new Error(
        `The staged better-sqlite3 is ${stagedVersion} but the repository has ${version}; run \`pnpm build\` again.`,
      )
    }
    const prebuilds = path.join(dir, "prebuilds")
    if (!existsSync(path.join(prebuilds, keep))) {
      throw new Error(
        `The staged better-sqlite3 ${version} has no prebuilds/${keep}; run \`pnpm build\` again.`,
      )
    }
    for (const name of readdirSync(prebuilds)) {
      if (name !== keep) rmSync(path.join(prebuilds, name), { force: true })
    }
  }

  return { version, binary: keep, staged }
}

function copyIcon() {
  const source = path.join(rootDir, "assets", "icon.png")
  const destination = path.join(desktopDir, "build", "icon.png")
  mkdirSync(path.dirname(destination), { recursive: true })
  cpSync(source, destination)
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const electronVersion = options.electronVersion ?? installedElectronVersion()

  copyServer()
  const sqlite = checkSqlite({ arch: options.arch })
  copyIcon()

  const size = (dir) => {
    let total = 0
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      total += entry.isDirectory() ? size(full) : statSync(full).size
    }
    return total
  }

  console.log(
    `Staged ${path.relative(process.cwd(), serverDir) || "."} (${Math.round(size(serverDir) / 1024 / 1024)} MB) for Electron ${electronVersion} ${process.platform}-${options.arch}; better-sqlite3 ${sqlite.version} (${sqlite.binary}) in ${sqlite.staged.length} place(s).`,
  )
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
