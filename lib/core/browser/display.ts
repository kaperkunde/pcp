import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import { DISPLAY_START_TIMEOUT_MS, SCREEN } from "./limits"
import { makeScratchDir, removeScratchDir } from "./scratch"

/**
 * A screen for the browser on a server: Chromium runs with a window on a
 * virtual display (Xvfb) instead of in its headless mode, as a desktop's
 * Chrome does. A site's check of its visitors sees a browser with a window
 * around the page and a screen of its own; headless, the window is exactly
 * the page.
 *
 * Only where it is asked for: in the container image (PCP_CONTAINER=1) by
 * default, or with PCP_BROWSER_DISPLAY=virtual on another Linux machine;
 * PCP_BROWSER_DISPLAY=headless turns it off. Never in the desktop app,
 * which runs on a real screen and starts no child process: there Chromium
 * has a window of its own, kept off the screen (launch.ts).
 *
 * One display per PCP process, started when the first browser starts and
 * stopped when the last one closes. Its socket takes only clients that
 * show the display's cookie, which PCP keeps in a private folder and hands
 * to Chromium alone, so another program on the machine cannot watch the
 * browser or type into it. A display that does not start leaves the
 * browser headless, as before.
 */

export type DisplaySetting = "auto" | "virtual" | "headless"

/** The process's environment, or one a test hands in. */
export type Environment = Record<string, string | undefined>

export type VirtualDisplay = {
  /** As DISPLAY takes it: ":99". */
  display: string
  /** The cookie file, as XAUTHORITY takes it. */
  authFile: string
}

type Running = VirtualDisplay & { process: ChildProcess; folder: string }

type DisplayState = {
  starting: Promise<Running | null> | null
  running: Running | null
  users: number
  /** Replaces the Xvfb command; for tests. */
  command: string | null
}

const DISPLAY = Symbol.for("pcp.browser.display")

function state(): DisplayState {
  const holder = globalThis as unknown as { [DISPLAY]?: DisplayState }

  holder[DISPLAY] ??= { starting: null, running: null, users: 0, command: null }
  return holder[DISPLAY]
}

/**
 * The features Playwright turns off in every Chromium it launches
 * (chromiumSwitches.ts in patchright-core). Chromium keeps only the last
 * --disable-features it is given, so a list of PCP's own has to carry
 * Playwright's too; display.test.ts checks this one against the
 * patchright-core installed.
 */
export const PLAYWRIGHT_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "DestroyProfileOnBrowserClose",
  "HttpsUpgrades",
  "HttpsFirstBalancedModeAutoEnable",
  "LensOverlay",
  "PaintHolding",
  "SuppressFullscreenFromUnfocusedView",
  "AvoidCorsURLLoaderRestartOnRedirect",
  "TcpPortRandomizationWin",
  "OptimizationHints",
  "NetworkTimeServiceQuerying",
  "AimEnabled",
  "PreconnectToSearch",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
] as const

/**
 * The features Playwright turns on (chromiumSwitches.ts), which a list of
 * PCP's own has to carry for the same reason: Chromium keeps only the last
 * --enable-features. Playwright leaves CDPScreenshotNewSurface out when
 * PLAYWRIGHT_LEGACY_SCREENSHOT is set, and so does this.
 */
export function playwrightEnabledFeatures(
  env: Environment = process.env,
): string[] {
  return [
    ...(env.PLAYWRIGHT_LEGACY_SCREENSHOT ? [] : ["CDPScreenshotNewSurface"]),
    "SkipListAccountsWithoutGaiaCookies",
  ]
}

/**
 * How Chromium draws on the virtual display: with the machine's graphics
 * card, when the container was given one, or in software.
 */
export type Renderer = "gpu" | "software"

/** The GPU when a render node PCP may use is there; software otherwise. */
export function rendererFor(renderNode: boolean): Renderer {
  return renderNode ? "gpu" : "software"
}

/**
 * Whether the container has a GPU render node (/dev/dri/renderD128 and on)
 * that PCP's user may read and write: what the GPU's Vulkan driver opens.
 * The installer passes /dev/dri in where the host has one; a node PCP may
 * not open (no group of its) is as good as none.
 */
export async function hasRenderNode(dir = "/dev/dri"): Promise<boolean> {
  const names = await fs.readdir(dir).catch(() => [] as string[])

  for (const name of names) {
    if (!/^renderD\d+$/.test(name)) continue
    try {
      await fs.access(
        path.join(dir, name),
        fs.constants.R_OK | fs.constants.W_OK,
      )
      return true
    } catch {
      // Not this one; perhaps another.
    }
  }
  return false
}

const RENDERER_LOGGED = Symbol.for("pcp.browser.rendererLogged")

/**
 * The renderer for a browser on the virtual display, said in the log the
 * first time and whenever it changes: "GPU" or "software", nothing of the
 * device.
 */
export async function displayRenderer(dir?: string): Promise<Renderer> {
  const renderer = rendererFor(await hasRenderNode(dir))
  const holder = globalThis as unknown as {
    [RENDERER_LOGGED]?: Renderer
  }

  if (holder[RENDERER_LOGGED] !== renderer) {
    holder[RENDERER_LOGGED] = renderer
    console.log(
      renderer === "gpu"
        ? "[browser] Chromium on the virtual display draws with the GPU"
        : "[browser] Chromium on the virtual display draws in software (no GPU render node it may use)",
    )
  }
  return renderer
}

/**
 * Chromium's switches for a window on the virtual display.
 *
 * WebGL on Chromium's software renderer (SwiftShader), which headless uses
 * by itself: without it a windowed Chromium on a display with no graphics
 * card has no WebGL at all. With the GPU it stays as the fallback: it does
 * not make Chromium draw in software, it only lets WebGL fall back to
 * SwiftShader when the GPU does not start (no Vulkan driver for it, as an
 * NVIDIA card in the image has none), where WebGL would otherwise be gone.
 *
 * With the GPU ("gpu"), Chromium's documented switches for a Linux GPU
 * without a desktop session (Chrome's "Supercharge Web AI testing", the
 * same three):
 * - --use-angle=vulkan: WebGL through ANGLE on the system's Vulkan driver
 *   (Mesa's radv for AMD, anv for Intel, on the render node) rather than on
 *   OpenGL, which on Xvfb is only Mesa's llvmpipe, software again, and
 *   which Chromium's blocklist turns off.
 * - --enable-features=Vulkan: Chromium composites with Vulkan too, so...
 * - --disable-vulkan-surface: ...it hands each frame to the window by a
 *   copy (bit blit) instead of a Vulkan swapchain. A GPU's Vulkan driver
 *   presents to an X server only through DRI3, which Xvfb does not have.
 * No --ignore-gpu-blocklist: the blocklist leaves AMD and Intel on current
 * Mesa alone, and what it does block (software drivers, crash-prone ones)
 * falls back to SwiftShader as before. Mesa's own software Vulkan driver
 * (lavapipe), which it blocks with no fallback, is not in the image's
 * loader list (Dockerfile).
 *
 * RenderDocument off: with it (Chromium 153), every navigation starts a new
 * document in a new frame, and a script that runs while that document loads
 * often sees a window of 0 by 0 at 0,0 (outerWidth, outerHeight, screenX,
 * screenY) until the window's place reaches it a moment later. A site's
 * check reads those as it loads, and 0 is what no desktop's Chrome shows.
 */
export function displaySwitches(
  renderer: Renderer = "software",
  env: Environment = process.env,
): string[] {
  return [
    "--enable-unsafe-swiftshader",
    ...(renderer === "gpu"
      ? [
          "--use-angle=vulkan",
          `--enable-features=${[...playwrightEnabledFeatures(env), "Vulkan"].join(",")}`,
          "--disable-vulkan-surface",
        ]
      : []),
    `--disable-features=${[...PLAYWRIGHT_DISABLED_FEATURES, "RenderDocument"].join(",")}`,
  ]
}

/** Uses another Xvfb command (a missing one, to test the fallback). */
export function setXvfbCommand(command: string | null): void {
  state().command = command
}

export function displaySetting(env: Environment = process.env): DisplaySetting {
  const value = env.PCP_BROWSER_DISPLAY?.toLowerCase()
  return value === "virtual" || value === "headless" ? value : "auto"
}

/** Whether the browser should look for a virtual display here. */
export function wantsVirtualDisplay(
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.PCP_DESKTOP === "1" || platform !== "linux") {
    return false
  }

  const setting = displaySetting(env)
  return setting === "auto" ? env.PCP_CONTAINER === "1" : setting === "virtual"
}

/**
 * An Xauthority file with one cookie for every display on this machine
 * (FamilyWild), the format xauth writes: the X server reads it with -auth,
 * and Chromium with XAUTHORITY.
 */
function authEntry(cookie: Buffer): Buffer {
  const field = (bytes: Buffer) => {
    const length = Buffer.alloc(2)
    length.writeUInt16BE(bytes.length)
    return Buffer.concat([length, bytes])
  }
  const family = Buffer.alloc(2)
  family.writeUInt16BE(0xffff)

  return Buffer.concat([
    family,
    field(Buffer.alloc(0)),
    field(Buffer.alloc(0)),
    field(Buffer.from("MIT-MAGIC-COOKIE-1")),
    field(cookie),
  ])
}

async function start(): Promise<Running | null> {
  const folder = await makeScratchDir("display")
  const authFile = path.join(folder, "Xauthority")

  await fs.writeFile(authFile, authEntry(randomBytes(16)), { mode: 0o600 })

  const command = state().command ?? "Xvfb"
  const child = spawn(
    command,
    [
      // Xvfb picks a free display and writes its number to fd 3.
      "-displayfd",
      "3",
      "-screen",
      "0",
      `${SCREEN.width}x${SCREEN.height}x24`,
      "-nolisten",
      "tcp",
      "-auth",
      authFile,
      "-noreset",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe"] },
  )

  const number = await new Promise<string | null>((resolve) => {
    let text = ""
    const done = (value: string | null) => {
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => done(null), DISPLAY_START_TIMEOUT_MS)
    const pipe = child.stdio[3] as NodeJS.ReadableStream | null

    pipe?.on("data", (chunk: Buffer) => {
      text += chunk.toString()
      const line = text.match(/^(\d+)\n/)
      if (line) done(line[1]!)
    })
    child.once("error", () => done(null))
    child.once("exit", () => done(null))
  })

  if (number === null) {
    child.kill("SIGKILL")
    await removeScratchDir(folder)
    console.error(
      "[browser] the virtual display did not start; the browser runs headless",
    )
    return null
  }

  child.once("exit", () => {
    const current = state()
    if (current.running?.process === child) current.running = null
  })

  return { display: `:${number}`, authFile, process: child, folder }
}

function stop(running: Running): void {
  running.process.kill("SIGTERM")
  void removeScratchDir(running.folder)
}

/**
 * The display for one browser, started if it is not running, and a way to
 * give it back: the display stops once every browser has given it back.
 * Null when it could not start (the browser then runs headless).
 */
export async function acquireDisplay(): Promise<{
  display: VirtualDisplay
  release: () => void
} | null> {
  const current = state()

  if (!current.running) {
    current.starting ??= start().finally(() => {
      current.starting = null
    })
    current.running = await current.starting
  }

  const running = current.running

  if (!running) {
    return null
  }

  current.users++
  let released = false

  return {
    display: { display: running.display, authFile: running.authFile },
    release: () => {
      if (released) return
      released = true
      current.users = Math.max(0, current.users - 1)

      if (current.users === 0 && current.running === running) {
        current.running = null
        stop(running)
      }
    },
  }
}

/** Whether a virtual display is running; for tests and the Browser page. */
export function runningDisplay(): VirtualDisplay | null {
  const running = state().running
  return running
    ? { display: running.display, authFile: running.authFile }
    : null
}
