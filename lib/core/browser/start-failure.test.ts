import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import type { Browser } from "patchright-core"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { VaultContext } from "../context"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { chromiumExecutable } from "./executable"
import { setMemoryBase, writePersistentSites } from "./persistent"
import { closeAllBrowsers, ensureBrowser, runningBrowser } from "./runtime"

// A start that fails on the way leaves nothing behind, against a real
// Chromium: no browser, no proxy still listening, and none of its folders,
// the persistent profile's plaintext one above all.

const seen = vi.hoisted(() => ({
  failing: null as "region" | "context" | null,
  browsers: [] as Browser[],
  open: 0,
  started: 0,
}))

vi.mock("./proxy", async (original) => {
  const real = await original<typeof import("./proxy")>()
  return {
    ...real,
    startBrowserProxy: async (
      ...args: Parameters<typeof real.startBrowserProxy>
    ) => {
      const proxy = await real.startBrowserProxy(...args)
      seen.started++
      seen.open++
      return {
        ...proxy,
        close: async () => {
          await proxy.close()
          seen.open--
        },
      }
    },
  }
})

vi.mock("./launch", async (original) => {
  const real = await original<typeof import("./launch")>()
  return {
    ...real,
    newBrowserContext: async (
      ...args: Parameters<typeof real.newBrowserContext>
    ) => {
      seen.browsers.push(args[0])
      if (seen.failing === "context") throw new Error("no context")
      return real.newBrowserContext(...args)
    },
  }
})

vi.mock("./region", async (original) => {
  const real = await original<typeof import("./region")>()
  return {
    ...real,
    readBrowserRegion: async (
      ...args: Parameters<typeof real.readBrowserRegion>
    ) => {
      if (seen.failing === "region") throw new Error("no region")
      return real.readBrowserRegion(...args)
    },
  }
})

const executable = await chromiumExecutable()

let cleanup: () => Promise<void>
let base: string
let ctx: VaultContext

beforeEach(async () => {
  Object.assign(seen, { failing: null, browsers: [], open: 0, started: 0 })
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  // Every folder of the browser's goes under this one, to be counted.
  base = mkdtempSync(path.join(os.tmpdir(), "pcp-start-test-"))
  vi.stubEnv("TMPDIR", base)
  setMemoryBase(base)
  await writePersistentSites(ctx, [{ host: "example.com", subdomains: false }])
})

afterEach(async () => {
  await closeAllBrowsers()
  setMemoryBase(undefined)
  vi.unstubAllEnvs()
  rmSync(base, { recursive: true, force: true })
  await cleanup()
})

function folders(): string[] {
  return readdirSync(base).filter((name) =>
    /^pcp-(chromium|profile)-/.test(name),
  )
}

describe.skipIf(!executable)(
  "a browser start that fails",
  { timeout: 120_000 },
  () => {
    it("closes Chromium and its proxies and removes its folders when no context can be made", async () => {
      seen.failing = "context"
      await expect(ensureBrowser(ctx)).rejects.toThrow("no context")

      expect(seen.browsers).toHaveLength(1)
      expect(seen.browsers[0]!.isConnected()).toBe(false)
      expect(runningBrowser(ctx.vaultId)).toBeNull()
      expect(seen.started).toBe(2)
      expect(seen.open).toBe(0)
      expect(folders()).toEqual([])

      // The next start is a whole one, with the persistent profile.
      seen.failing = null
      const vault = await ensureBrowser(ctx)
      expect(vault.persistent).not.toBeNull()
      expect(seen.open).toBe(2)
      expect(folders()).toHaveLength(2)
    })

    it("leaves nothing when it fails before Chromium starts", async () => {
      seen.failing = "region"
      await expect(ensureBrowser(ctx)).rejects.toThrow("no region")

      expect(seen.browsers).toHaveLength(0)
      expect(seen.started).toBe(1)
      expect(seen.open).toBe(0)
      expect(folders()).toEqual([])
    })
  },
)
