// Starts the app from this folder, as `electron .` does, and waits until its
// server answers: Electron's Node is not plain Node (its crypto is BoringSSL,
// the server runs in a utility process, from the staged files), so what the
// other tests run on says nothing about whether the app starts. CI runs it on
// Linux (ci.yml, "desktop app under Electron"); the packaged app is not
// tried.
//
//   pnpm run stage && xvfb-run -a pnpm smoke
//
// Its data goes in a folder of its own, removed afterwards; the vault of an
// app installed on this machine is not touched. That relies on
// XDG_CONFIG_HOME, which only Linux has, so it runs only there.

import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const desktopDir = fileURLToPath(new URL("..", import.meta.url))
const START_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 10_000

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

/** What /api/health says, or why it said nothing. */
async function health(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2_000),
    })
    const body = await response.text()
    // Only the desktop app's server says its version, so this also checks
    // that the wrapper told it where it runs.
    const ok = response.status === 200 && Boolean(JSON.parse(body).version)
    return { ok, said: `${response.status} ${body}` }
  } catch (error) {
    return { ok: false, said: String(error?.cause ?? error) }
  }
}

async function main() {
  if (process.platform !== "linux") {
    throw new Error("This runs on Linux only (see the top of the file).")
  }
  if (!existsSync(path.join(desktopDir, "server", "server-entry.cjs"))) {
    throw new Error("There is no staged server. Run `pnpm run stage` first.")
  }

  const electron = createRequire(import.meta.url)("electron")
  const home = mkdtempSync(path.join(os.tmpdir(), "pcp-smoke-"))
  const port = await freePort()
  const app = spawn(
    electron,
    // Chromium's sandbox wants a setuid helper or user namespaces, which a CI
    // runner does not give an unpacked Electron. The server is outside it
    // either way.
    ["--no-sandbox", desktopDir],
    {
      env: { ...process.env, XDG_CONFIG_HOME: home, PORT: String(port) },
      stdio: ["ignore", "inherit", "inherit"],
    },
  )
  let ended = null
  const exited = new Promise((resolve) => {
    app.once("error", (error) => resolve((ended = String(error))))
    app.once("exit", (code, signal) =>
      resolve((ended = `it exited with ${signal ?? `code ${code}`}`)),
    )
  })

  try {
    const deadline = Date.now() + START_TIMEOUT_MS
    let last = await health(port)
    while (!last.ok && ended === null && Date.now() < deadline) {
      await sleep(250)
      last = await health(port)
    }

    if (!last.ok) {
      const log = path.join(home, "PCP", "logs", "server.log")
      console.error(
        existsSync(log) ? readFileSync(log, "utf8") : "No server log.",
      )
      throw new Error(
        ended
          ? `The app did not start: ${ended}.`
          : `The app's server was not healthy within ${START_TIMEOUT_MS / 1000} seconds; /api/health last said: ${last.said}`,
      )
    }
    console.log(`The app is up: ${last.said}`)
  } finally {
    // The app stops its server as it quits.
    app.kill("SIGTERM")
    await Promise.race([exited, sleep(STOP_TIMEOUT_MS, null, { ref: false })])
    if (ended === null) app.kill("SIGKILL")
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
