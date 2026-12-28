import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { runInNewContext } from "node:vm"

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import type { VaultContext } from "../context"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  acquireDisplay,
  displayRenderer,
  displaySwitches,
  hasRenderNode,
  PLAYWRIGHT_DISABLED_FEATURES,
  playwrightEnabledFeatures,
  rendererFor,
  runningDisplay,
  setXvfbCommand,
  wantsVirtualDisplay,
} from "./display"
import { chromiumExecutable } from "./executable"
import { OFF_SCREEN_WINDOW, SHOWN_WINDOW_POSITION } from "./limits"
import {
  browserStatus,
  closeAllBrowsers,
  closeSolvePage,
  ensureBrowser,
  openSolvePage,
  openTab,
} from "./runtime"
import { subscribeScreencast } from "./screencast"

// The virtual display a server's browser runs on, against the machine's own
// Xvfb. Skipped where there is none (`apt install xvfb`).

const xvfb = (() => {
  try {
    execFileSync("sh", ["-c", "command -v Xvfb"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()
const executable = await chromiumExecutable()

afterEach(() => {
  vi.unstubAllEnvs()
  setXvfbCommand(null)
})

afterAll(async () => {
  await closeAllBrowsers()
})

describe("whether the browser uses a virtual display", () => {
  it("does in the container image, or when asked, and never in the desktop app", () => {
    vi.stubEnv("PCP_DESKTOP", "")
    vi.stubEnv("PCP_BROWSER_DISPLAY", "")
    vi.stubEnv("PCP_CONTAINER", "1")
    expect(wantsVirtualDisplay()).toBe(process.platform === "linux")

    vi.stubEnv("PCP_CONTAINER", "")
    expect(wantsVirtualDisplay()).toBe(false)

    vi.stubEnv("PCP_BROWSER_DISPLAY", "virtual")
    expect(wantsVirtualDisplay()).toBe(process.platform === "linux")

    vi.stubEnv("PCP_CONTAINER", "1")
    vi.stubEnv("PCP_BROWSER_DISPLAY", "headless")
    expect(wantsVirtualDisplay()).toBe(false)

    vi.stubEnv("PCP_BROWSER_DISPLAY", "virtual")
    vi.stubEnv("PCP_DESKTOP", "1")
    expect(wantsVirtualDisplay()).toBe(false)
  })
})

/**
 * One of patchright-core's lists of features (chromiumSwitches.ts), as its
 * bundle works it out: the array and the filter after it, which leaves some
 * of the names in the array out again.
 */
function playwrightList(
  name: "disabledFeatures" | "enabledFeatures",
  env: Record<string, string> = {},
): string[] {
  const bundle = readFileSync(
    createRequire(import.meta.url).resolve("patchright-core/lib/coreBundle"),
    "utf8",
  )
  const source = bundle.match(
    new RegExp(
      `^ +${name} = (?:\\(\\) => )?(\\[[^\\]]*\\]\\.filter\\(.*\\));$`,
      "m",
    ),
  )?.[1]
  expect(source, name).toBeDefined()

  return [...(runInNewContext(source!, { process: { env } }) as string[])]
}

describe("Chromium's switches on the virtual display", () => {
  it("carry the features Playwright turns off, since Chromium keeps only the last list", () => {
    const playwrights = playwrightList("disabledFeatures")

    expect(playwrights.length).toBeGreaterThan(0)
    expect([...PLAYWRIGHT_DISABLED_FEATURES]).toEqual(playwrights)

    const switches = displaySwitches()
    const disable = switches.filter((s) => s.startsWith("--disable-features="))
    expect(disable).toHaveLength(1)
    expect(disable[0]!.slice("--disable-features=".length).split(",")).toEqual([
      ...playwrights,
      "RenderDocument",
    ])
  })

  it("draw in software without a GPU: SwiftShader, as before", () => {
    expect(rendererFor(false)).toBe("software")
    expect(displaySwitches("software")).toEqual(displaySwitches())

    const switches = displaySwitches("software")
    expect(switches[0]).toBe("--enable-unsafe-swiftshader")
    expect(switches).toHaveLength(2)
    expect(switches.join(" ")).not.toMatch(/vulkan|--enable-features/i)
  })

  it("draw with the GPU when there is one: ANGLE on Vulkan, SwiftShader only as the fallback", () => {
    expect(rendererFor(true)).toBe("gpu")

    const switches = displaySwitches("gpu", {})
    expect(switches).toEqual(
      expect.arrayContaining([
        "--use-angle=vulkan",
        "--disable-vulkan-surface",
        // Not a switch to software: WebGL falls back to it only when the
        // GPU does not start, and without it would be gone.
        "--enable-unsafe-swiftshader",
      ]),
    )
    // Nothing that makes Chromium draw in software, and no override of the
    // blocklist.
    for (const forced of [
      "--use-angle=swiftshader",
      "--use-gl=swiftshader",
      "--disable-gpu",
      "--ignore-gpu-blocklist",
    ]) {
      expect(switches).not.toContain(forced)
    }
    // The virtual display's other switches stay.
    expect(switches).toContain(displaySwitches("software")[1])
  })

  it("carry the features Playwright turns on with the GPU's, since Chromium keeps only the last list", () => {
    const legacy = { PLAYWRIGHT_LEGACY_SCREENSHOT: "1" }
    const playwrights = playwrightList("enabledFeatures")
    const playwrightsLegacy = playwrightList("enabledFeatures", legacy)
    expect(playwrights.length).toBeGreaterThan(0)
    expect(playwrightsLegacy).not.toEqual(playwrights)
    expect(playwrightEnabledFeatures({})).toEqual(playwrights)
    expect(playwrightEnabledFeatures(legacy)).toEqual(playwrightsLegacy)

    const enable = (env: Record<string, string>) => {
      const lists = displaySwitches("gpu", env).filter((s) =>
        s.startsWith("--enable-features="),
      )
      expect(lists).toHaveLength(1)
      return lists[0]!.slice("--enable-features=".length).split(",")
    }
    expect(enable({})).toEqual([...playwrights, "Vulkan"])
    // Playwright leaves one of its own out with this set, and so does PCP.
    expect(enable(legacy)).toEqual([...playwrightsLegacy, "Vulkan"])
    expect(
      displaySwitches("gpu", {}).filter((s) =>
        s.startsWith("--disable-features="),
      ),
    ).toHaveLength(1)
  })
})

describe("the GPU's render node", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "pcp-dri-"))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("is there when the container has one PCP may open", async () => {
    writeFileSync(path.join(dir, "card0"), "")
    expect(await hasRenderNode(dir)).toBe(false)

    writeFileSync(path.join(dir, "renderD128"), "")
    expect(await hasRenderNode(dir)).toBe(true)
  })

  it("is not without /dev/dri, or with only a node that is not there", async () => {
    expect(await hasRenderNode(path.join(dir, "missing"))).toBe(false)

    symlinkSync(path.join(dir, "gone"), path.join(dir, "renderD128"))
    expect(await hasRenderNode(dir)).toBe(false)
  })

  it.skipIf(process.getuid?.() === 0)(
    "is not when PCP's user may not read and write it",
    async () => {
      writeFileSync(path.join(dir, "renderD128"), "", { mode: 0o600 })
      chmodSync(path.join(dir, "renderD128"), 0o400)
      expect(await hasRenderNode(dir)).toBe(false)
    },
  )

  it("is said in the log once, as GPU or software, and again only when that changes", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    try {
      writeFileSync(path.join(dir, "renderD128"), "")
      const missing = path.join(dir, "missing")

      expect(await displayRenderer(dir)).toBe("gpu")
      expect(await displayRenderer(dir)).toBe("gpu")
      expect(await displayRenderer(missing)).toBe("software")
      expect(await displayRenderer(missing)).toBe("software")

      const lines = log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("virtual display draws"))
      expect(lines).toEqual([
        "[browser] Chromium on the virtual display draws with the GPU",
        "[browser] Chromium on the virtual display draws in software (no GPU render node it may use)",
      ])
      // Nothing of the device.
      expect(lines.join("\n")).not.toContain("renderD")
    } finally {
      log.mockRestore()
    }
  })
})

/** The cookie in an Xauthority file's first entry. */
function cookieOf(file: string): Buffer {
  const bytes = readFileSync(file)
  let at = 2

  const field = () => {
    const length = bytes.readUInt16BE(at)
    const value = bytes.subarray(at + 2, at + 2 + length)
    at += 2 + length
    return value
  }

  field()
  field()
  expect(field().toString()).toBe("MIT-MAGIC-COOKIE-1")
  return field()
}

/** Opens an X connection and answers whether the server let it in. */
function xConnects(display: string, cookie: Buffer | null): Promise<boolean> {
  const pad = (length: number) => Buffer.alloc((4 - (length % 4)) % 4)
  const name = cookie ? Buffer.from("MIT-MAGIC-COOKIE-1") : Buffer.alloc(0)
  const data = cookie ?? Buffer.alloc(0)
  const head = Buffer.alloc(12)
  head.write("l", 0)
  head.writeUInt16LE(11, 2)
  head.writeUInt16LE(0, 4)
  head.writeUInt16LE(name.length, 6)
  head.writeUInt16LE(data.length, 8)

  return new Promise((resolve, reject) => {
    const socket = net.connect(`/tmp/.X11-unix/X${display.slice(1)}`)
    socket.once("error", reject)
    socket.once("data", (chunk) => {
      socket.destroy()
      resolve(chunk[0] === 1)
    })
    socket.write(
      Buffer.concat([head, name, pad(name.length), data, pad(data.length)]),
    )
  })
}

/** Whether the display stopped and its cookie folder went, soon. */
async function stopped(authFile?: string): Promise<boolean> {
  const gone = () =>
    runningDisplay() === null && !(authFile && existsSync(authFile))

  for (let i = 0; i < 50 && !gone(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }

  return gone()
}

describe.skipIf(!xvfb)("the virtual display", { timeout: 60_000 }, () => {
  it("starts once for every browser, and stops when the last gives it back", async () => {
    const first = await acquireDisplay()
    const second = await acquireDisplay()

    expect(first?.display.display).toMatch(/^:\d+$/)
    expect(second?.display).toEqual(first?.display)
    expect(
      existsSync(`/tmp/.X11-unix/X${first!.display.display.slice(1)}`),
    ).toBe(true)

    first!.release()
    first!.release()
    expect(runningDisplay()).toEqual(first!.display)

    second!.release()
    expect(await stopped(first!.display.authFile)).toBe(true)
  })

  it("lets in only a client with its cookie", async () => {
    const held = await acquireDisplay()
    const { display, authFile } = held!.display

    expect(await xConnects(display, null)).toBe(false)
    expect(await xConnects(display, Buffer.alloc(16))).toBe(false)
    expect(await xConnects(display, cookieOf(authFile))).toBe(true)

    held!.release()
    expect(await stopped()).toBe(true)
  })

  it("leaves the browser headless when Xvfb does not start", async () => {
    setXvfbCommand("/nonexistent/Xvfb")

    expect(await acquireDisplay()).toBeNull()
    expect(runningDisplay()).toBeNull()
  })
})

describe.skipIf(!xvfb || !executable)(
  "a browser on the virtual display",
  { timeout: 90_000 },
  () => {
    let cleanup: () => Promise<void>
    let ctx: VaultContext
    let api: TestApi

    beforeEach(async () => {
      ;({ cleanup } = await scratchDatabase())
      ctx = await setupVault({
        name: "Ada",
        password: "correct horse battery staple",
      })
      api = await startTestApi((request, res) => {
        res.setHeader("content-type", "text/html; charset=utf-8")

        // The client hints are asked for in a promise: the title is set once
        // it settles.
        if (request.url?.startsWith("/hints")) {
          return res.end(`<!doctype html><title>?</title><script>
navigator.userAgentData
  .getHighEntropyValues(["platformVersion", "architecture"])
  .then((high) => {
    document.title = JSON.stringify({
      userAgent: navigator.userAgent,
      platformVersion: high.platformVersion,
      architecture: high.architecture,
    })
  })
</script>`)
        }

        if (request.url?.startsWith("/place")) {
          // A new window has no outer size for its first moments (more of
          // them on a busy machine): the page waits for one to report.
          return res.end(`<!doctype html><title>?</title><script>
let tries = 0
function report() {
  if (outerWidth === 0 && tries++ < 200) return setTimeout(report, 25)
  document.title = JSON.stringify({
    place: [screenX, screenY],
    window: [outerWidth, outerHeight, innerWidth, innerHeight],
    screen: [screen.width, screen.height],
    visible: document.visibilityState,
    userAgent: navigator.userAgent,
  })
}
report()
</script>`)
        }

        res.end(`<!doctype html><title>?</title><script>
const gl = document.createElement("canvas").getContext("webgl")
const info = gl && gl.getExtension("WEBGL_debug_renderer_info")
document.title = JSON.stringify({
  window: [outerWidth, outerHeight, innerWidth, innerHeight],
  screen: [screen.width, screen.height],
  webgl: gl ? gl.getParameter(gl.RENDERER) : null,
  renderer: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null,
})
</script>`)
      })
    })

    afterEach(async () => {
      await closeAllBrowsers()
      await api.close()
      await cleanup()
    })

    it("has a window around the page, a screen, and WebGL", async () => {
      vi.stubEnv("PCP_BROWSER_DISPLAY", "virtual")
      vi.stubEnv("PCP_DESKTOP", "")

      const vault = await ensureBrowser(ctx)
      expect(vault.display).toBe(runningDisplay()?.display)
      expect(browserStatus(ctx.vaultId).display).toBe("virtual")

      const tab = await openTab(vault, {
        openedBy: "owner",
        tokenId: null,
        rules: null,
        privateAllowed: true,
        private: true,
      })
      await tab.page.goto(api.origin)
      const seen = JSON.parse(await tab.page.title()) as {
        window: number[]
        screen: number[]
        webgl: string | null
        renderer: string | null
      }

      expect(seen.window[2]).toBe(1280)
      expect(seen.window[3]).toBe(800)
      expect(seen.window[1]).toBeGreaterThan(seen.window[3]!)
      expect(seen.screen).toEqual([1920, 1080])
      expect(seen.webgl).toBeTruthy()
      // Without a GPU render node, WebGL is SwiftShader's, as before.
      if (!(await hasRenderNode())) {
        expect(seen.renderer).toContain("SwiftShader")
      }

      // Every document sees the window as its script runs, not only the
      // first: a new document once read 0 by 0 until the window reached it.
      for (let n = 1; n <= 6; n++) {
        await tab.page.goto(`${api.origin}/${n}`)
        const again = JSON.parse(await tab.page.title()) as typeof seen
        expect(again.window[0]).toBeGreaterThan(again.window[2]!)
        expect(again.window[1]).toBeGreaterThan(again.window[3]!)
      }

      await closeAllBrowsers()
      expect(await stopped()).toBe(true)
    })

    it("keeps Chromium's own user agent and client hints, which a replaced one blanks", async () => {
      vi.stubEnv("PCP_BROWSER_DISPLAY", "virtual")
      vi.stubEnv("PCP_DESKTOP", "")

      const vault = await ensureBrowser(ctx)
      const tab = await openTab(vault, {
        openedBy: "owner",
        tokenId: null,
        rules: null,
        privateAllowed: true,
        private: true,
      })
      const hints = async (page: typeof tab.page) => {
        await page.goto(`${api.origin}/hints`)
        await vi.waitFor(async () => {
          expect(await page.title()).not.toBe("?")
        })
        return JSON.parse(await page.title()) as {
          userAgent: string
          platformVersion: string
          architecture: string
        }
      }
      const seen = await hints(tab.page)
      // What the same Chromium says in a context PCP set nothing on, its
      // page answered here rather than through the vault's proxy.
      const plain = await vault.browser.newContext()
      const page = await (await fetch(`${api.origin}/hints`)).text()
      await plain.route("**/*", (route) =>
        route.fulfill({ contentType: "text/html", body: page }),
      )
      const own = await hints(await plain.newPage()).finally(() =>
        plain.close(),
      )

      expect(seen.userAgent).toContain("Chrome/")
      expect(seen.userAgent).not.toContain("Headless")
      // Playwright builds the hints of a replaced user agent from the string,
      // with no platform version (Chromium 141 has one on Linux; 153 reports
      // none there itself), so the tab's must be Chromium's own.
      expect(seen).toEqual(own)
      expect(seen.architecture).not.toBe("")
    })

    it("in the desktop app, has a window of its own off the screen, which still paints for the live view", async () => {
      // The machine's own screen, as the desktop app has one: here a display
      // of PCP's, handed to Chromium as a desktop session's would be.
      const screen = await acquireDisplay()
      vi.stubEnv("DISPLAY", screen!.display.display)
      vi.stubEnv("XAUTHORITY", screen!.display.authFile)
      vi.stubEnv("PCP_DESKTOP", "1")
      vi.stubEnv("PCP_BROWSER_DISPLAY", "")

      try {
        const vault = await ensureBrowser(ctx)
        expect(vault.mode).toBe("window")
        expect(vault.display).toBeNull()
        expect(browserStatus(ctx.vaultId).display).toBe("window")

        const tab = await openTab(vault, {
          openedBy: "owner",
          tokenId: null,
          rules: null,
          privateAllowed: true,
          private: true,
        })
        const where = async (cdp: typeof tab.cdp) => {
          const { bounds } = await cdp.send("Browser.getWindowForTarget")
          return [bounds.left, bounds.top]
        }
        expect(await where(tab.cdp)).toEqual([
          OFF_SCREEN_WINDOW.x,
          OFF_SCREEN_WINDOW.y,
        ])

        await tab.page.goto(`${api.origin}/place`)
        await tab.page.waitForFunction(() => document.title !== "?")
        const seen = JSON.parse(await tab.page.title()) as {
          place: number[]
          window: number[]
          screen: number[]
          visible: string
          userAgent: string
        }
        // The page is told a place on the screen it is told of, not the
        // window's own, and still counts as seen.
        expect(seen.place).toEqual([
          SHOWN_WINDOW_POSITION.x,
          SHOWN_WINDOW_POSITION.y,
        ])
        expect(seen.window[0]).toBeGreaterThan(seen.window[2]!)
        expect(seen.window[1]).toBeGreaterThan(seen.window[3]!)
        expect(seen.screen).toEqual([1920, 1080])
        expect(seen.visible).toBe("visible")
        expect(seen.userAgent).not.toContain("Headless")

        // The live view's frames keep coming from a window no one sees.
        const frames: unknown[] = []
        const viewer = await subscribeScreencast(tab, (frame) => {
          frames.push(frame)
          viewer?.took()
        })
        await tab.page.evaluate(() => {
          document.body.style.background = "rgb(1, 2, 3)"
        })
        await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0), {
          timeout: 10_000,
        })
        viewer?.stop()

        // A popup opens where its page asks, on the screen, and moves off
        // it as it becomes a tab.
        await tab.page.evaluate(() => {
          window.open("about:blank", "", "popup,left=100,top=100")
        })
        await vi.waitFor(() => expect(vault.tabs.size).toBe(2), {
          timeout: 10_000,
        })
        const popup = [...vault.tabs.values()].find((other) => other !== tab)!
        expect(await where(popup.cdp)).toEqual([
          OFF_SCREEN_WINDOW.x,
          OFF_SCREEN_WINDOW.y,
        ])
      } finally {
        await closeAllBrowsers()
        screen?.release()
      }
    })

    it("in the desktop app, opens its own tabs and web_fetch's pages in windows of their own, in the background", async () => {
      const screen = await acquireDisplay()
      vi.stubEnv("DISPLAY", screen!.display.display)
      vi.stubEnv("XAUTHORITY", screen!.display.authFile)
      vi.stubEnv("PCP_DESKTOP", "1")
      vi.stubEnv("PCP_BROWSER_DISPLAY", "")
      const log = vi.spyOn(console, "error")

      try {
        const vault = await ensureBrowser(ctx)
        expect(vault.mode).toBe("window")
        const meta = {
          openedBy: "owner" as const,
          tokenId: null,
          rules: null,
          privateAllowed: true,
          private: true,
        }
        const first = await openTab(vault, meta)
        const second = await openTab(vault, meta)
        const solve = await openSolvePage(vault, {
          url: new URL(api.origin),
          privateAllowed: true,
        })
        const solveCdp = await solve.page.context().newCDPSession(solve.page)

        // Each opened through Target.createTarget in the background, not
        // Playwright's newPage: nothing fell back to it.
        expect(
          log.mock.calls.some((call) => String(call[0]).includes("in front")),
        ).toBe(false)

        const windows = new Set<number>()
        for (const cdp of [first.cdp, second.cdp, solveCdp]) {
          const { targetInfo } = await cdp.send("Target.getTargetInfo")
          expect(targetInfo.type).toBe("page")
          expect(targetInfo.url).toBe("about:blank")

          // A window of its own, off the screen.
          const { windowId, bounds } = await cdp.send(
            "Browser.getWindowForTarget",
          )
          windows.add(windowId)
          expect([bounds.left, bounds.top]).toEqual([
            OFF_SCREEN_WINDOW.x,
            OFF_SCREEN_WINDOW.y,
          ])
        }
        expect(windows.size).toBe(3)
        await solveCdp.detach()
        await closeSolvePage(vault, solve)

        // Neither tab is a hidden one of a shared window: both still draw.
        for (const tab of [first, second]) {
          await tab.page.goto(`${api.origin}/place`)
          await tab.page.waitForFunction(() => document.title !== "?")
          const seen = JSON.parse(await tab.page.title()) as {
            visible: string
          }
          expect(seen.visible).toBe("visible")

          const frames: unknown[] = []
          const viewer = await subscribeScreencast(tab, (frame) => {
            frames.push(frame)
            viewer?.took()
          })
          await tab.page.evaluate(() => {
            document.body.style.background = "rgb(4, 5, 6)"
          })
          await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0), {
            timeout: 10_000,
          })
          viewer?.stop()
        }
      } finally {
        log.mockRestore()
        await closeAllBrowsers()
        screen?.release()
      }
    })

    it.skipIf(process.platform !== "linux")(
      "runs headless when its own window does not open",
      async () => {
        // Linux with no screen at all: a windowed Chromium stops as it starts.
        vi.stubEnv("DISPLAY", "")
        vi.stubEnv("WAYLAND_DISPLAY", "")
        vi.stubEnv("PCP_DESKTOP", "1")
        vi.stubEnv("PCP_BROWSER_DISPLAY", "")
        const log = vi.spyOn(console, "error").mockImplementation(() => {})

        try {
          const vault = await ensureBrowser(ctx)
          expect(vault.mode).toBe("headless")
          expect(browserStatus(ctx.vaultId).display).toBe("headless")
          expect(String(log.mock.calls[0]?.[0])).toContain(
            "did not start in its window mode",
          )
        } finally {
          log.mockRestore()
        }
      },
    )

    it("is headless where no display is wanted", async () => {
      vi.stubEnv("PCP_BROWSER_DISPLAY", "headless")

      const vault = await ensureBrowser(ctx)

      expect(vault.display).toBeNull()
      expect(runningDisplay()).toBeNull()
      expect(browserStatus(ctx.vaultId).display).toBe("headless")
    })
  },
)
