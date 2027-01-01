import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { setFetchPrivate, setFetchRuleShared } from "../web-fetch"
import { chromiumExecutable } from "./executable"
import { holdSecret, maskTyped } from "./held"
import {
  browserOverview,
  forgetPersistentProfile,
  forgetSites,
  openOwnerTab,
  ownerNavigate,
  savePersistentSites,
  saveRegion,
  stopBrowser,
} from "./owner"
import { setMemoryBase } from "./persistent"
import { loadProfile } from "./profile"
import {
  closeAllBrowsers,
  closeBrowser,
  closeIfIdle,
  getTab,
  placeTab,
  runningBrowser,
  saveVaultProfile,
  settleIdleBrowser,
  type Tab,
  type VaultBrowser,
} from "./runtime"
import { createBrowserServer } from "./server"

// The persistent profile (#205), against a real Chromium: the owner's sites
// open in a real profile on a folder in memory, kept sealed between runs and
// saved only with a request's key; every other site in the snapshot context.
// The persistent sites here are 127.0.0.2 (its own server), the rest
// 127.0.0.1.

const executable = await chromiumExecutable()
const PUBLIC_URL = "http://pcp.test"
const PASSWORD = "correct horse battery staple"

let cleanup: () => Promise<void>
let api: TestApi
let kept: http.Server
let keptOrigin: string
let base: string
let ctx: VaultContext
let tokenId: string
let keptRequests: number

const PAGE = `<title>kept</title><a id="out" href="__OUT__">out</a>
<script>localStorage.setItem("note", "remembered")</script>`

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: PASSWORD })
  await createBrowserServer(ctx)
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  })
  ;({ tokenId } = (await resolveApiToken(token))!)
  api = await startTestApi((request, res) => {
    res.setHeader("content-type", "text/html")
    if (request.url !== "/favicon.ico") {
      res.setHeader(
        "set-cookie",
        `snap${request.url!.slice(1)}=1; Max-Age=3600`,
      )
    }
    res.end(`<title>${request.url}</title>`)
  })
  keptRequests = 0
  kept = http.createServer((request, res) => {
    keptRequests++
    res.setHeader("content-type", "text/html")
    if (request.url === "/set") {
      res.setHeader("set-cookie", "kept=1; Max-Age=3600")
    }
    res.end(PAGE.replace("__OUT__", `${api.origin}/linked`))
  })
  await new Promise<void>((resolve) => kept.listen(0, "127.0.0.2", resolve))
  keptOrigin = `http://127.0.0.2:${(kept.address() as AddressInfo).port}`
  base = mkdtempSync(path.join(os.tmpdir(), "pcp-memory-test-"))
  setMemoryBase(base)
  // The owner's own tab follows the line for all tokens: loopback allowed.
  await setFetchPrivate(ctx, tokenId, "allowed")
  await setFetchRuleShared(ctx, tokenId, "private", "private", true)
})

afterEach(async () => {
  await closeAllBrowsers()
  setMemoryBase(undefined)
  await api.close()
  await new Promise((resolve) => kept.close(resolve))
  rmSync(base, { recursive: true, force: true })
  await cleanup()
})

function tabOf(id: string): Tab {
  return getTab(ctx.vaultId, id)!
}

async function open(url: string): Promise<Tab> {
  return tabOf((await openOwnerTab(ctx, { url, publicUrl: PUBLIC_URL })).id)
}

function vault(): VaultBrowser {
  return runningBrowser(ctx.vaultId)!
}

async function archiveRow() {
  return db().browserPersistentProfile.findUnique({
    where: { vaultId: ctx.vaultId },
  })
}

function profileFolders(): string[] {
  return readdirSync(base).filter((name) => name.startsWith("pcp-profile-"))
}

describe("a tab with an exit", () => {
  it("never moves into the persistent profile", async () => {
    const tab = { exit: { id: "x", name: "us", label: "" }, persistent: false }
    const fake = {
      persistent: { sites: [{ host: "google.com", subdomains: true }] },
    }

    expect(
      await placeTab(
        fake as unknown as VaultBrowser,
        tab as unknown as Tab,
        "https://accounts.google.com/",
      ),
    ).toBeNull()
  })
})

describe.skipIf(!executable)(
  "the persistent profile, in Chromium",
  { timeout: 180_000 },
  () => {
    it("opens the owner's sites in it, keeps it sealed between runs, and nothing else in it", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])

      const persistent = await open(`${keptOrigin}/set`)
      const snapshot = await open(`${api.origin}/other`)
      expect(persistent.persistent).toBe(true)
      expect(snapshot.persistent).toBe(false)
      expect(persistent.page.context()).toBe(vault().persistent!.context)
      // The test's site is on this machine: the private context, which shares
      // the snapshot's sign-ins.
      expect(snapshot.page.context()).toBe(vault().privateContext!.context)
      // Its folder is under the memory folder while the browser runs.
      expect(vault().persistent!.dir.startsWith(base)).toBe(true)
      expect(profileFolders()).toHaveLength(1)

      await stopBrowser(ctx)

      // Saved with the key as it closed, sealed, and the folder gone.
      const row = await archiveRow()
      expect(row?.archive).toBeTruthy()
      expect(row!.size).toBeGreaterThan(0)
      expect(
        Buffer.from(row!.archive!).includes(Buffer.from("remembered")),
      ).toBe(false)
      expect(profileFolders()).toEqual([])
      // The snapshot holds the other site, never the persistent one's.
      const names = (await loadProfile(ctx))!.cookies.map((c) => c.name)
      expect(names).toContain("snapother")
      expect(names).not.toContain("kept")

      // Started again: the persistent site's cookie and storage are back.
      const again = await open(`${keptOrigin}/check`)
      expect(again.persistent).toBe(true)
      expect(await again.page.evaluate(() => document.cookie)).toContain(
        "kept=1",
      )
      expect(
        await again.page.evaluate(() => localStorage.getItem("note")),
      ).toBe("remembered")
      // ...and the snapshot context never had it.
      const other = await open(`${api.origin}/x`)
      expect(
        (await other.page.context().cookies(keptOrigin)).map((c) => c.name),
      ).not.toContain("kept")
    })

    it("moves a tab when PCP opens an address of the other kind, but not for a link the page follows", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])
      const tab = await open(`${api.origin}/first`)
      expect(tab.persistent).toBe(false)
      holdSecret(tab.page, "Shop", "hunter2-hunter2")

      await ownerNavigate(ctx, tab.id, {
        url: `${keptOrigin}/set`,
        publicUrl: PUBLIC_URL,
      })
      expect(tabOf(tab.id)).toBe(tab)
      // What PCP typed into the tab goes along to its new page.
      expect(maskTyped(tab.page, "is hunter2-hunter2")).toBe(
        "is [secret: Shop]",
      )
      expect(tab.persistent).toBe(true)
      expect(tab.page.context()).toBe(vault().persistent!.context)

      // A link the page follows to another site stays where the tab is.
      // The test's own limit is the one that counts, not the page's for an
      // action (ACTION_TIMEOUT_MS): a click waits for Chromium to draw, which
      // takes it seconds on a busy machine.
      await tab.page.click("#out", { timeout: 0 })
      await tab.page.waitForURL(`${api.origin}/linked`, { timeout: 0 })
      expect(tab.persistent).toBe(true)

      await ownerNavigate(ctx, tab.id, {
        url: `${api.origin}/back`,
        publicUrl: PUBLIC_URL,
      })
      expect(tab.persistent).toBe(false)
      expect(tab.page.context()).toBe(vault().privateContext!.context)
    })

    it("is saved only with a key: a close without one keeps what was there", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])
      // The owner's Open saves with their key.
      const tab = await open(`${keptOrigin}/check`)
      const before = Buffer.from((await archiveRow())!.archive!)

      // A change no request saved, then a close without a key.
      await tab.page.goto(`${keptOrigin}/set`)
      expect(vault().persistent!.changes).toBeGreaterThan(
        vault().persistent!.savedChanges,
      )
      await closeBrowser(ctx.vaultId)

      expect(Buffer.from((await archiveRow())!.archive!).equals(before)).toBe(
        true,
      )
      expect(profileFolders()).toEqual([])
    })

    it("is not closed by the idle close while it has unsaved changes; the next keyed request saves and closes it", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])
      const tab = await open(`${keptOrigin}/check`)
      const before = (await archiveRow())!.savedAt!
      // A page that changed on its own since the owner's Open saved.
      await tab.page.goto(`${keptOrigin}/set`)
      const running = vault()

      expect(closeIfIdle(ctx.vaultId)).toBe("deferred")
      expect(runningBrowser(ctx.vaultId)).toBe(running)
      expect(running.idleDue).toBe(true)
      expect((await archiveRow())!.savedAt).toEqual(before)

      await settleIdleBrowser(ctx)

      expect(runningBrowser(ctx.vaultId)).toBeNull()
      expect((await archiveRow())!.savedAt!.getTime()).toBeGreaterThan(
        before.getTime(),
      )
    })

    it("is closed by the idle close once saved", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])
      await open(`${keptOrigin}/set`)
      await saveVaultProfile(ctx, vault(), { force: true })

      expect(closeIfIdle(ctx.vaultId)).toBe("closed")
      await expect
        .poll(() => runningBrowser(ctx.vaultId), { timeout: 10_000 })
        .toBeNull()
    })

    it("starts empty from an archive that does not open, and its next save replaces it", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])
      await open(`${keptOrigin}/set`)
      await stopBrowser(ctx)
      const row = (await archiveRow())!
      const tampered = Buffer.from(row.archive!)
      tampered[tampered.length - 5] ^= 1
      await db().browserPersistentProfile.update({
        where: { vaultId: ctx.vaultId },
        data: { archive: tampered },
      })

      const tab = await open(`${keptOrigin}/check`)
      expect(tab.persistent).toBe(true)
      expect(await tab.page.evaluate(() => document.cookie)).not.toContain(
        "kept",
      )

      await stopBrowser(ctx)
      expect(Buffer.from((await archiveRow())!.archive!).equals(tampered)).toBe(
        false,
      )
    })

    it("is forgotten on the owner's word, its sites kept", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])
      await open(`${keptOrigin}/set`)
      await stopBrowser(ctx)
      expect((await archiveRow())?.archive).toBeTruthy()

      await forgetPersistentProfile(ctx)

      expect(runningBrowser(ctx.vaultId)).toBeNull()
      const overview = await browserOverview(ctx)
      expect(overview.persistent.saved).toBeNull()
      expect(overview.persistent.sites.map((site) => site.host)).toEqual([
        "127.0.0.2",
      ])

      await open(`${keptOrigin}/set`)
      await forgetSites(ctx)
      expect((await archiveRow())?.archive ?? null).toBeNull()
    })

    it("goes out through the same proxy: a private address is refused there unless allowed", async () => {
      await setFetchRuleShared(ctx, tokenId, "private", "private", false)
      await savePersistentSites(ctx, ["127.0.0.2"])

      const tab = await open(`${keptOrigin}/set`)

      expect(tab.persistent).toBe(true)
      expect(keptRequests).toBe(0)
    })

    // Their workers can end the process's tests with an error no one catches
    // when the browser closes right after its start (launchArgs).
    it("starts none of Chromium's built-in extensions", async () => {
      await savePersistentSites(ctx, ["127.0.0.2"])
      await open(`${keptOrigin}/set`)

      const cdp = await vault().browser.newBrowserCDPSession()
      const { targetInfos } = await cdp.send("Target.getTargets")

      expect(targetInfos.map((target) => target.url)).toContain(
        `${keptOrigin}/set`,
      )
      expect(
        targetInfos.filter((t) => t.url.startsWith("chrome-extension://")),
      ).toEqual([])
    })

    it("is not there on a machine with no folder in memory", async () => {
      setMemoryBase(null)
      await savePersistentSites(ctx, ["127.0.0.2"])

      const tab = await open(`${keptOrigin}/set`)

      expect(tab.persistent).toBe(false)
      expect(vault().persistent).toBeNull()
      expect((await browserOverview(ctx)).persistent.available).toBe(false)
    })

    it("closes a running browser that should start with it, its sign-ins saved", async () => {
      await open(`${api.origin}/before`)
      expect(vault().persistent).toBeNull()

      await savePersistentSites(ctx, ["127.0.0.2"])

      expect(runningBrowser(ctx.vaultId)).toBeNull()
      expect((await loadProfile(ctx))!.cookies.map((c) => c.name)).toContain(
        "snapbefore",
      )
      expect((await open(`${keptOrigin}/set`)).persistent).toBe(true)
    })

    it("follows the owner's time zone and language", async () => {
      await saveRegion(ctx, { timeZone: "Asia/Tokyo", locale: "de-DE" })

      const tab = await open(`${api.origin}/region`)

      expect(
        await tab.page.evaluate(
          () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        ),
      ).toBe("Asia/Tokyo")
      // With a window, Chromium adds English after them, as a person's
      // Chrome set to German does.
      expect(
        (await tab.page.evaluate(() => [...navigator.languages])).slice(0, 2),
      ).toEqual(["de-DE", "de"])
    })
  },
)
