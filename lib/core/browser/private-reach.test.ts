import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import type { ExitDialer } from "../exits/dial"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { openServer, type OpenServer } from "../server-meta"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { setFetchPrivate, setFetchSite } from "../web-fetch"
import { callBrowserTool } from "./call"
import { chromiumExecutable } from "./executable"
import { savePersistentSites } from "./owner"
import { setMemoryBase } from "./persistent"
import { loadProfile } from "./profile"
import {
  closeAllBrowsers,
  closeTab,
  ensureBrowser,
  openTab,
  placeTab,
  recomputePrivate,
  runningBrowser,
  saveVaultProfile,
  type Tab,
} from "./runtime"
import { createBrowserServer } from "./server"

// Which tabs reach private addresses, against a real Chromium: only those
// whose own token may, whatever other tabs are open, with the sign-ins the
// same on both sides. The pages are on this machine, so all are private.

const executable = await chromiumExecutable()

let cleanup: () => Promise<void>
let ctx: VaultContext
let server: OpenServer
let api: TestApi
let base: string
/** May reach private addresses. */
let allowed: string
/** May not. */
let other: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  server = openServer(
    ctx,
    await db().mcpServer.findUniqueOrThrow({
      where: { id: (await createBrowserServer(ctx)).id },
    }),
  )
  api = await startTestApi((request, res) => {
    res.setHeader("access-control-allow-origin", "*")
    res.setHeader("content-type", "text/html")
    if (request.url === "/sign-in") {
      res.setHeader("set-cookie", "session=here; Max-Age=3600")
      return res.end(
        '<title>in</title><script>localStorage.setItem("kept", "yes")</script>',
      )
    }
    res.end(`<title>${request.url}</title>`)
  })
  allowed = await token("Allowed")
  other = await token("Other")
  await setFetchPrivate(ctx, allowed, "allowed")
  base = mkdtempSync(path.join(os.tmpdir(), "pcp-memory-test-"))
  setMemoryBase(base)
})

afterEach(async () => {
  await closeAllBrowsers()
  setMemoryBase(undefined)
  await api.close()
  rmSync(base, { recursive: true, force: true })
  await cleanup()
})

async function token(name: string): Promise<string> {
  const { token } = await createApiToken(ctx, { name, allowAllServers: true })
  const { tokenId } = (await resolveApiToken(token))!
  await setFetchSite(ctx, tokenId, new URL(api.origin).host, "allowed")
  return tokenId
}

function call(
  tokenId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return callBrowserTool(ctx, server, name, args, {
    tokenId,
    publicUrl: "http://pcp.test",
  })
}

function textOf(result: CallToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
}

/** The token's newest tab, after it opened the address. */
async function open(tokenId: string, at: string) {
  const result = await call(tokenId, "tabs", {
    action: "open",
    url: `${api.origin}${at}`,
  })
  const tab = [...runningBrowser(ctx.vaultId)!.tabs.values()]
    .filter((one) => one.tokenId === tokenId)
    .at(-1)!
  return { tab, result }
}

/** Whether a page in the tab gets an answer from the private address. */
async function reaches(tab: Tab, at: string): Promise<boolean> {
  const got = await tab.page.evaluate(
    (url) =>
      fetch(url).then(
        (answer) => answer.ok,
        () => false,
      ),
    `${api.origin}${at}`,
  )
  expect(api.requests.some((request) => request.url === at)).toBe(got)
  return got
}

describe.skipIf(!executable)(
  "private addresses in the browser",
  { timeout: 90_000 },
  () => {
    it("are reached from the tabs of a token that may, and no other tab", async () => {
      const mine = await open(allowed, "/mine")
      expect(mine.result.isError, textOf(mine.result)).toBeUndefined()

      const theirs = await open(other, "/theirs")
      expect(theirs.result.isError).toBe(true)
      expect(textOf(theirs.result)).toContain(
        "which the owner has not allowed for this token",
      )
      await theirs.tab.page.goto("about:blank")

      expect(await reaches(theirs.tab, "/from-theirs")).toBe(false)
      expect(await reaches(mine.tab, "/from-mine")).toBe(true)
      expect(mine.tab.page.context()).not.toBe(theirs.tab.page.context())
    })

    it("stay closed to a tab once its token may no longer reach them", async () => {
      const { tab } = await open(allowed, "/mine")
      await setFetchPrivate(ctx, allowed, "blocked")
      await call(allowed, "snapshot", { tab: tab.id })

      expect(await reaches(tab, "/after")).toBe(false)

      // Its next page opens where every other tab's does.
      const again = await call(allowed, "navigate", {
        tab: tab.id,
        url: `${api.origin}/again`,
      })
      expect(again.isError).toBe(true)
      expect(textOf(again)).toContain("was opened again")
      expect(tab.page.context()).toBe(runningBrowser(ctx.vaultId)!.context)
    })

    it("share the sign-ins with the other tabs, and are saved with them", async () => {
      const vault = await ensureBrowser(ctx)
      await vault.context.addCookies([
        { name: "before", value: "1", url: "http://public.test/" },
      ])
      const { tab } = await open(allowed, "/sign-in")
      const inPrivate = tab.page.context()
      const names = async (context = vault.context) =>
        (await context.cookies()).map((cookie) => cookie.name).sort()

      expect(await names(inPrivate)).toEqual(["before", "session"])

      // Signed in, then out, in either: the same in the other.
      await vault.context.addCookies([
        { name: "later", value: "1", url: "http://public.test/" },
      ])
      await saveVaultProfile(ctx, vault, { force: true })
      expect(await names()).toEqual(["before", "later", "session"])
      expect(await names(inPrivate)).toEqual(["before", "later", "session"])

      await vault.context.clearCookies({ name: "before" })
      await saveVaultProfile(ctx, vault, { force: true })
      expect(await names(inPrivate)).toEqual(["later", "session"])

      const saved = (await loadProfile(ctx))!
      expect(saved.cookies.map((cookie) => cookie.name).sort()).toEqual([
        "later",
        "session",
      ])
      expect(saved.origins).toMatchObject([
        {
          origin: api.origin,
          localStorage: [{ name: "kept", value: "yes" }],
        },
      ])

      // A browser started again has them in the private context too.
      await closeAllBrowsers()
      const again = await open(allowed, "/again")
      expect(
        await again.tab.page.evaluate(() => localStorage.getItem("kept")),
      ).toBe("yes")
    })

    it("are reached from the persistent profile only while every tab in it may", async () => {
      await savePersistentSites(ctx, ["127.0.0.1"])
      const mine = await open(allowed, "/mine")
      expect(mine.tab.persistent).toBe(true)
      expect(await reaches(mine.tab, "/alone")).toBe(true)

      const theirs = await open(other, "/theirs")
      expect(theirs.tab.persistent).toBe(true)
      await theirs.tab.page.goto("about:blank")
      expect(await reaches(theirs.tab, "/from-theirs")).toBe(false)
      expect(await reaches(mine.tab, "/together")).toBe(false)
      expect(
        textOf(
          await call(allowed, "navigate", {
            tab: mine.tab.id,
            url: `${api.origin}/together`,
          }),
        ),
      ).toContain("Try again once that tab has closed")

      await closeTab(runningBrowser(ctx.vaultId)!, theirs.tab)
      expect(await reaches(mine.tab, "/alone-again")).toBe(true)
    })

    it("are reached through an exit only from the tabs of a token that may", async () => {
      const vault = await ensureBrowser(ctx)
      const dialled: string[] = []
      const { port } = new URL(api.origin)
      const dialer = {
        dial: async (
          host: string,
          _port: number,
          { allowPrivate }: { allowPrivate: boolean },
        ) => {
          dialled.push(`${host} ${allowPrivate}`)
          return net.connect(Number(port), "127.0.0.1")
        },
      } as unknown as ExitDialer
      const exit = { id: "x", name: "us", label: "", dialer }
      const meta = { openedBy: "Claude", tokenId: null, rules: null }
      const may = await openTab(vault, { ...meta, privateAllowed: true }, exit)
      const not = await openTab(vault, { ...meta, privateAllowed: false }, exit)

      await may.page.goto("http://may.test/")
      await not.page.goto("http://not.test/")
      expect(dialled).toContain("may.test true")
      expect(dialled).not.toContain("may.test false")
      expect(dialled).toContain("not.test false")
      expect(dialled).not.toContain("not.test true")

      may.privateAllowed = false
      recomputePrivate(vault)
      await may.page.goto("http://later.test/")
      expect(dialled).toContain("later.test false")
      expect(await placeTab(vault, may, "http://later.test/")).toBeNull()
    })
  },
)
