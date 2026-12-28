import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { openServer } from "../server-meta"

import { createApiToken, resolveApiToken, revokeApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { nextPendingRequest } from "../owner-queue"
import {
  decidePermission,
  listPendingRequests,
  withdrawPermission,
  withPermission,
} from "../permissions"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  listFetchRules,
  setFetchPrivate,
  setFetchRuleShared,
  setFetchSite,
} from "../web-fetch"
import { callBrowserTool, performNavigate } from "./call"
import { chromiumExecutable } from "./executable"
import {
  browserOverview,
  browserTokens,
  closeOwnerTab,
  forgetSites,
  handBackTab,
  openOwnerTab,
  ownerNavigate,
  startChromiumInstall,
  stopBrowser,
  tabFor,
  takeOverTab,
} from "./owner"
import { loadProfile } from "./profile"
import { closeAllBrowsers, runningBrowser } from "./runtime"
import { createBrowserServer } from "./server"
import { isOwnerNeeded, type OwnerNeeded } from "./types"
import type { OpenServer } from "../server-meta"

// What the owner does from PCP's pages, against a real Chromium: a tab of
// their own that no assistant sees until they hand it to a token they
// choose, an assistant's tab taken over and handed back, and the sign-ins
// forgotten.

const executable = await chromiumExecutable()
const PUBLIC_URL = "http://pcp.test"
/** A page's icon: a PNG of one pixel. */
const ICON = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)

let cleanup: () => Promise<void>
let api: TestApi
/** Another site on the same machine: the same pages, another port. */
let elsewhere: TestApi
let ctx: VaultContext
let tokenId: string
let server: OpenServer

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  })
  tokenId = (await resolveApiToken(token))!.tokenId
  server = openServer(
    ctx,
    await db().mcpServer.findUniqueOrThrow({
      where: { id: (await createBrowserServer(ctx)).id },
    }),
  )
  const pages: Parameters<typeof startTestApi>[0] = (request, res) => {
    if (request.url === "/icon.png") {
      res.setHeader("content-type", "image/png")
      res.end(ICON)
      return
    }
    res.setHeader("content-type", "text/html")
    if (request.url === "/iconic") {
      res.end('<title>Iconic</title><link rel="icon" href="/icon.png">')
      return
    }
    if (request.url === "/login") {
      res.setHeader("set-cookie", "session=signed-in; Max-Age=3600")
    }
    res.end(`<title>${request.url}</title><h1>${request.url}</h1>`)
  }
  api = await startTestApi(pages)
  elsewhere = await startTestApi(pages)
  // The owner's own tab follows the line for all tokens.
  await setFetchPrivate(ctx, tokenId, "allowed")
  await setFetchRuleShared(ctx, tokenId, "private", "private", true)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeAllBrowsers()
  await api.close()
  await elsewhere.close()
  await cleanup()
})

function textOf(result: CallToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
}

function call(name: string, args: Record<string, unknown> = {}) {
  return callBrowserTool(ctx, server, name, args, {
    tokenId,
    publicUrl: PUBLIC_URL,
  })
}

/** A second token, which reaches the browser too. */
async function otherToken() {
  const { id } = await createApiToken(ctx, {
    name: "Other",
    allowAllServers: true,
  })

  return {
    tokenId: id,
    call: (name: string, args: Record<string, unknown> = {}) =>
      callBrowserTool(ctx, server, name, args, {
        tokenId: id,
        publicUrl: PUBLIC_URL,
      }),
  }
}

/** A Mac or Windows machine gives the browser a window of its own. */
const OWN_WINDOW =
  process.platform === "darwin" || process.platform === "win32"
    ? "window"
    : "headless"
/** What `PCP_BROWSER_DISPLAY=virtual` asks for: Linux is the only place. */
const WANTS_VIRTUAL = process.platform === "linux" ? "virtual" : OWN_WINDOW

describe("the browser overview", () => {
  it("says which mode is wanted on this machine, and none is running", async () => {
    vi.stubEnv("PCP_DESKTOP", "")
    vi.stubEnv("PCP_CONTAINER", "")

    for (const [setting, wanted] of [
      ["virtual", WANTS_VIRTUAL],
      ["headless", "headless"],
      ["auto", OWN_WINDOW],
    ] as const) {
      vi.stubEnv("PCP_BROWSER_DISPLAY", setting)
      const overview = await browserOverview(ctx)
      expect(overview.chromium.display, setting).toBe(wanted)
      expect(overview.status, setting).toMatchObject({
        running: false,
        display: null,
      })
    }

    // In the container image a window on a virtual display is the default.
    vi.stubEnv("PCP_CONTAINER", "1")
    expect((await browserOverview(ctx)).chromium.display).toBe(WANTS_VIRTUAL)

    // The desktop app runs on a real screen and starts none: Chromium has a
    // window of its own there, kept off the screen.
    vi.stubEnv("PCP_DESKTOP", "1")
    vi.stubEnv("PCP_BROWSER_DISPLAY", "virtual")
    expect((await browserOverview(ctx)).chromium.display).toBe("window")
    vi.stubEnv("PCP_BROWSER_DISPLAY", "")
    expect((await browserOverview(ctx)).chromium.display).toBe("window")
  })
})

describe.skipIf(!executable)("the owner's tabs", { timeout: 90_000 }, () => {
  it("opens a tab of their own, which no assistant sees until they hand it to one", async () => {
    const tab = await openOwnerTab(ctx, {
      url: `${api.origin}/login`,
      publicUrl: PUBLIC_URL,
    })
    expect(tab).toMatchObject({
      openedBy: "owner",
      tokenId: null,
      control: "owner",
      url: `${api.origin}/login`,
    })
    expect(
      (await loadProfile(ctx))?.cookies.map((cookie) => cookie.name),
    ).toEqual(["session"])

    // To an assistant it is a tab that does not exist.
    const refused = await call("snapshot", { tab: tab.id })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain(`There is no tab ${tab.id}`)
    expect(textOf(await call("tabs", { action: "list" }))).not.toContain(tab.id)

    await ownerNavigate(ctx, tab.id, {
      url: `${api.origin}/account`,
      publicUrl: PUBLIC_URL,
    })
    await expect(
      ownerNavigate(ctx, tab.id, {
        url: `${PUBLIC_URL}/settings`,
        publicUrl: PUBLIC_URL,
      }),
    ).rejects.toThrow(/its own pages/)

    // Handed to another token, it is that token's: it lists and reads it,
    // at a site the owner allowed it for this tab by handing it over.
    const other = await otherToken()
    await handBackTab(ctx, tab.id, other.tokenId)
    expect(await tabFor(ctx, tab.id)).toMatchObject({
      control: "assistant",
      tokenId: other.tokenId,
    })
    expect(textOf(await other.call("tabs", { action: "list" }))).toContain(
      `- ${tab.id}:`,
    )
    const read = textOf(await other.call("read_page", { tab: tab.id }))
    expect(read).toContain(`Tab ${tab.id}:`)
    expect(read).toContain(`Address: ${api.origin}/account`)

    // The first token still has no such tab, and a navigate naming it opens
    // a tab of its own.
    expect(textOf(await call("snapshot", { tab: tab.id }))).toContain(
      `There is no tab ${tab.id}`,
    )
    await setFetchSite(ctx, tokenId, new URL(api.origin).host, "allowed")
    const elsewhere = await call("navigate", {
      tab: tab.id,
      url: `${api.origin}/next`,
    })
    expect(textOf(elsewhere)).toContain('heading "/next"')
    expect(textOf(elsewhere)).not.toContain(`Tab ${tab.id}:`)
    expect(await tabFor(ctx, tab.id)).toMatchObject({
      url: `${api.origin}/account`,
    })
  })

  it("takes over an assistant's tab and hands it back to that assistant by default", async () => {
    const opened = await performNavigate(
      { ctx, tokenId, publicUrl: PUBLIC_URL, serverId: server.id },
      { tabId: null, url: `${api.origin}/start` },
      { allowedByOwner: true },
    )
    const tabId = textOf(opened).match(/^Tab (\S+):/m)![1]!

    await takeOverTab(ctx, tabId)
    expect(textOf(await call("snapshot", { tab: tabId }))).toContain(
      "taken over",
    )
    // The token whose tab it was is the one Hand back offers first.
    expect(await tabFor(ctx, tabId)).toMatchObject({
      control: "owner",
      tokenId,
    })
    await ownerNavigate(ctx, tabId, {
      url: `${elsewhere.origin}/account`,
      publicUrl: PUBLIC_URL,
    })
    await handBackTab(ctx, tabId, tokenId)

    const seen = textOf(await call("snapshot", { tab: tabId }))
    expect(seen).toContain(`Tab ${tabId}:`)
    expect(seen).toContain(`Address: ${elsewhere.origin}/account`)

    // Where the owner left it, the assistant may go on from, unasked.
    const next = await call("navigate", {
      tab: tabId,
      url: `${elsewhere.origin}/next`,
    })
    expect(textOf(next)).toContain('heading "/next"')

    // Another assistant neither sees it nor is handed it.
    const other = await otherToken()
    expect(textOf(await other.call("snapshot", { tab: tabId }))).toContain(
      `There is no tab ${tabId}`,
    )
  })

  it("gives a hand-over's tab back when it is withdrawn, and closes its request with the tab or the browser", async () => {
    const scope = { ctx, tokenId, publicUrl: PUBLIC_URL }
    const open = async () =>
      textOf(
        await performNavigate(
          { ...scope, serverId: server.id },
          { tabId: null, url: `${api.origin}/start` },
          { allowedByOwner: true },
        ),
      ).match(/^Tab (\S+):/m)![1]!
    const handOver = async (tab: string) => {
      const needed: unknown = await call("hand_over", {
        tab,
        message: "Please sign in.",
      }).catch((error: unknown) => error)
      expect(isOwnerNeeded(needed)).toBe(true)
      await withPermission(scope, (needed as OwnerNeeded).ask)
      return (
        await db().permissionRequest.findFirstOrThrow({
          where: { status: "pending" },
          orderBy: { createdAt: "desc" },
        })
      ).id
    }
    const statusOf = async (id: string) =>
      (await db().permissionRequest.findUniqueOrThrow({ where: { id } })).status

    // Withdrawn: the tab is the assistant's again.
    const first = await open()
    const withdrawn = await handOver(first)
    expect(await tabFor(ctx, first)).toMatchObject({ handover: true })
    await withdrawPermission(scope, withdrawn)
    expect(await statusOf(withdrawn)).toBe("withdrawn")
    expect(await tabFor(ctx, first)).toMatchObject({
      control: "assistant",
      handover: false,
    })

    // The owner closes the tab: nothing is left waiting for it.
    const closedTab = await handOver(first)
    await closeOwnerTab(ctx, first)
    expect(await statusOf(closedTab)).toBe("closed")

    // The browser closes: every tab's hand-over with it.
    const closedBrowser = await handOver(await open())
    await stopBrowser(ctx)
    expect(await statusOf(closedBrowser)).toBe("closed")
    expect((await listPendingRequests(ctx, PUBLIC_URL)).total).toBe(0)
  })

  it("lists every tab with its icon, its token and the hand-over waiting on it, answered there", async () => {
    const scope = { ctx, tokenId, publicUrl: PUBLIC_URL }
    const opened = await performNavigate(
      { ...scope, serverId: server.id },
      { tabId: null, url: `${api.origin}/iconic` },
      { allowedByOwner: true },
    )
    const tabId = textOf(opened).match(/^Tab (\S+):/m)![1]!
    const own = await openOwnerTab(ctx, {
      url: `${api.origin}/plain`,
      publicUrl: PUBLIC_URL,
    })
    const listed = async (id: string) =>
      (await browserOverview(ctx)).tabs.find((tab) => tab.id === id)

    // The icon the page names, as Chromium loaded it for the page, once it
    // has: a data: address, so the owner's page asks the site for nothing.
    await vi.waitFor(
      async () =>
        expect((await listed(tabId))?.favicon).toBe(
          `data:image/png;base64,${ICON.toString("base64")}`,
        ),
      { timeout: 10_000, interval: 200 },
    )
    expect(await listed(tabId)).toMatchObject({
      openedBy: "Claude",
      tokenName: "Claude",
      control: "assistant",
      busy: false,
      waiting: null,
    })
    // A page with no icon of its own has none: the list shows a letter.
    expect(await listed(own.id)).toMatchObject({
      favicon: null,
      openedBy: "owner",
      tokenId: null,
      tokenName: null,
      control: "owner",
    })

    // The assistant hands its tab over: the hand-over waits on the tab, and
    // every link to it (the bell, Home, the walk on) leads there.
    const needed: unknown = await call("hand_over", {
      tab: tabId,
      message: "Please sign in.",
    }).catch((error: unknown) => error)
    expect(isOwnerNeeded(needed)).toBe(true)
    await withPermission(scope, (needed as OwnerNeeded).ask)
    const { id } = await db().permissionRequest.findFirstOrThrow({
      where: { kind: "browser_handover", status: "pending" },
    })
    expect(await listed(tabId)).toMatchObject({
      control: "owner",
      handover: true,
      waiting: {
        id,
        tabId,
        message: "Please sign in.",
        tokenName: "Claude",
        decisions: [
          { value: "allow_once", label: "Done" },
          { value: "decline", label: "Not now" },
        ],
      },
    })
    const href = `/browser?tab=${tabId}`
    expect((await listPendingRequests(ctx, PUBLIC_URL)).requests).toEqual([
      expect.objectContaining({ id, href }),
    ])
    expect(await nextPendingRequest(ctx)).toBe(href)

    // Done, from the tab: it is the assistant's again, and nothing waits.
    await decidePermission(ctx, id, "allow_once", { publicUrl: PUBLIC_URL })
    expect(await listed(tabId)).toMatchObject({
      control: "assistant",
      handover: false,
      waiting: null,
    })
    expect(await nextPendingRequest(ctx)).toBeNull()
  })

  it("hands a tab to another token without the sites allowed for the one before", async () => {
    const host = new URL(api.origin).host
    const opened = await performNavigate(
      { ctx, tokenId, publicUrl: PUBLIC_URL, serverId: server.id },
      { tabId: null, url: `${api.origin}/start` },
      { allowedByOwner: true },
    )
    const tabId = textOf(opened).match(/^Tab (\S+):/m)![1]!

    await takeOverTab(ctx, tabId)
    await ownerNavigate(ctx, tabId, {
      url: `${elsewhere.origin}/account`,
      publicUrl: PUBLIC_URL,
    })
    const other = await otherToken()
    await handBackTab(ctx, tabId, other.tokenId)

    // Allow once was the first token's: only the site the owner handed the
    // tab over at is allowed for it now.
    expect([
      ...runningBrowser(ctx.vaultId)!.tabs.get(tabId)!.allowedHosts,
    ]).toEqual([new URL(elsewhere.origin).host])
    expect(textOf(await other.call("snapshot", { tab: tabId }))).toContain(
      `Address: ${elsewhere.origin}/account`,
    )
    await expect(
      other.call("navigate", { tab: tabId, url: `${api.origin}/again` }),
    ).rejects.toSatisfy(isOwnerNeeded)
    expect(
      (await listFetchRules(ctx, other.tokenId)).sites.map((site) => site.host),
    ).toEqual([host])

    // The first token has lost it.
    expect(textOf(await call("snapshot", { tab: tabId }))).toContain(
      `There is no tab ${tabId}`,
    )
    expect(textOf(await call("tabs", { action: "list" }))).not.toContain(tabId)
  })

  it("hands a tab only to a live token of the vault that reaches the browser", async () => {
    const tab = await openOwnerTab(ctx, {
      url: `${api.origin}/login`,
      publicUrl: PUBLIC_URL,
    })

    const revoked = await createApiToken(ctx, {
      name: "Revoked",
      allowAllServers: true,
    })
    await revokeApiToken(ctx, revoked.id)
    const expired = await createApiToken(ctx, {
      name: "Expired",
      allowAllServers: true,
    })
    await db().apiToken.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    })
    // Scoped to chosen servers, the browser not among them.
    const elsewhere = await createApiToken(ctx, {
      name: "No browser",
      allowAllServers: false,
      serverIds: [server.id],
    })
    await db().apiTokenServer.deleteMany({ where: { tokenId: elsewhere.id } })
    const chosen = await createApiToken(ctx, {
      name: "Browser only",
      allowAllServers: false,
      serverIds: [server.id],
    })
    // A token of another vault, with the same reach.
    await db().vault.create({ data: { id: "another", name: "Bob" } })
    await db().keyGrant.create({
      data: {
        id: "another-grant",
        vaultId: "another",
        kind: "token",
        kdf: "none",
        kdfParams: "{}",
        wrappedDek: Buffer.alloc(0),
      },
    })
    await db().apiToken.create({
      data: {
        id: "another-token",
        vaultId: "another",
        grantId: "another-grant",
        plainName: "Bob's",
        prefix: "pcp_",
        allowAllServers: true,
      },
    })

    expect((await browserTokens(ctx)).map((token) => token.name)).toEqual([
      "Browser only",
      "Claude",
    ])

    for (const id of [
      revoked.id,
      expired.id,
      elsewhere.id,
      "another-token",
      "nosuchtoken",
    ]) {
      await expect(handBackTab(ctx, tab.id, id), id).rejects.toThrow(
        /Choose a token that can use the browser/,
      )
    }
    expect(await tabFor(ctx, tab.id)).toMatchObject({
      control: "owner",
      tokenId: null,
    })

    await handBackTab(ctx, tab.id, chosen.id)
    expect(await tabFor(ctx, tab.id)).toMatchObject({ tokenId: chosen.id })
  })

  it("shows the tabs and the sign-ins, and forgets them all", async () => {
    // Pinned to headless so the test needs no virtual display.
    vi.stubEnv("PCP_BROWSER_DISPLAY", "headless")

    await openOwnerTab(ctx, {
      url: `${api.origin}/login`,
      publicUrl: PUBLIC_URL,
    })

    const overview = await browserOverview(ctx)
    expect(overview.server).toMatchObject({ id: server.id, enabled: true })
    expect(overview.status).toMatchObject({
      running: true,
      tabs: 1,
      display: "headless",
    })
    expect(overview.tabs).toHaveLength(1)
    expect(overview.profile).toMatchObject({ cookies: 1 })
    expect(overview.chromium).toMatchObject({
      path: executable,
      install: { stage: "idle" },
      display: "headless",
    })

    await forgetSites(ctx)
    const after = await browserOverview(ctx)
    expect(after.status).toMatchObject({ running: false, display: null })
    expect(after.profile).toBeNull()
  })

  it("saves the running browser's sign-ins when the owner opens the page, not on its refreshes", async () => {
    // #190: an assistant's actions save them at most every half minute, so
    // the page would show what was kept before the last sign-in.
    vi.stubEnv("PCP_BROWSER_DISPLAY", "headless")
    await openOwnerTab(ctx, {
      url: `${api.origin}/login`,
      publicUrl: PUBLIC_URL,
    })
    await runningBrowser(ctx.vaultId)!.context.addCookies([
      { name: "later", value: "1", url: api.origin },
    ])

    expect((await browserOverview(ctx)).profile).toMatchObject({ cookies: 1 })
    expect((await browserOverview(ctx, { fresh: true })).signInsSave).toBe(
      "saving",
    )
    await vi.waitFor(async () =>
      expect(await browserOverview(ctx)).toMatchObject({
        signInsSave: null,
        profile: { cookies: 2 },
      }),
    )
  })

  it("keeps how the browser runs apart from the mode wanted on this machine", async () => {
    vi.stubEnv("PCP_DESKTOP", "")
    vi.stubEnv("PCP_BROWSER_DISPLAY", "headless")
    await openOwnerTab(ctx, { url: `${api.origin}/`, publicUrl: PUBLIC_URL })

    // Wanting a window on a virtual display changes what the page
    // describes, not the browser that is already running.
    vi.stubEnv("PCP_BROWSER_DISPLAY", "virtual")
    const overview = await browserOverview(ctx)
    expect(overview.chromium.display).toBe(WANTS_VIRTUAL)
    expect(overview.status).toMatchObject({
      running: true,
      display: "headless",
    })
  })

  it("gives Chromium a folder of its own outside the user's home, gone once it closes", async () => {
    // A system user with no home, as PCP's image runs as: Chromium's crash
    // reporter cannot make its database under ~/.config.
    // Claude Code's cloud container starts Chromium through a script that,
    // as root, drops the folders it was given, unless told to keep them.
    vi.stubEnv("CHROMIUM_KEEP_HOME", "1")
    const home = process.env.HOME
    process.env.HOME = "/nonexistent/pcp-home"
    try {
      await openOwnerTab(ctx, { url: `${api.origin}/`, publicUrl: PUBLIC_URL })
    } finally {
      process.env.HOME = home
    }

    const { scratchDir } = runningBrowser(ctx.vaultId)!
    expect(path.dirname(scratchDir)).toBe(os.tmpdir())
    // The process's id in the name, for the cleanup after a crash (#100).
    expect(path.basename(scratchDir)).toMatch(
      new RegExp(`^pcp-chromium-${process.pid}-[A-Za-z0-9]{6}$`),
    )
    const [product] = await fs.readdir(path.join(scratchDir, "config"))
    expect(
      existsSync(path.join(scratchDir, "config", product!, "Crash Reports")),
    ).toBe(true)

    await stopBrowser(ctx)
    await vi.waitFor(() => expect(existsSync(scratchDir)).toBe(false))
  })

  it("installs no Chromium where one is found", async () => {
    await expect(startChromiumInstall()).rejects.toThrow(/already on this/)
    expect((await browserOverview(ctx)).chromium.install.stage).toBe("idle")
  })

  it("asks to add the browser before it opens anything", async () => {
    await db().mcpServer.delete({ where: { id: server.id } })
    await expect(
      openOwnerTab(ctx, { url: `${api.origin}/`, publicUrl: PUBLIC_URL }),
    ).rejects.toThrow(/Add the browser first/)
  })
})
