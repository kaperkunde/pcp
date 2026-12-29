import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { openServer, type OpenServer } from "../server-meta"

import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { decidePermission, withPermission } from "../permissions"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { setFetchPrivate, setFetchSite } from "../web-fetch"
import { callBrowserTool } from "./call"
import { chromiumExecutable } from "./executable"
import {
  browserOverview,
  closeOwnerTab,
  handBackTab,
  takeOverTab,
  tabFor,
} from "./owner"
import { saveProfile } from "./profile"
import { closeAllBrowsers, runningBrowser } from "./runtime"
import { createBrowserServer } from "./server"
import { isOwnerNeeded, type OwnerNeeded } from "./types"

// Reading the browser's storage state can wait for good on a busy page. The
// save that waits must not hold a site's turn, a tab's place, or the owner's
// Done (#194): a hand-over's answer and the next action come back at once,
// the save goes on by itself. The save here never answers.

vi.mock("./profile", async (importOriginal) => {
  const real = await importOriginal<typeof import("./profile")>()
  return { ...real, saveProfile: vi.fn(() => new Promise<never>(() => {})) }
})

const executable = await chromiumExecutable()
const PUBLIC_URL = "http://pcp.test"

let cleanup: () => Promise<void>
let api: TestApi
let ctx: VaultContext
let tokenId: string
let server: OpenServer

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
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
  api = await startTestApi((_, res) => {
    res.setHeader("content-type", "text/html")
    res.end(
      `<title>Form</title><label>Name <input id="name"></label><button>Save</button>`,
    )
  })
  await setFetchSite(ctx, tokenId, new URL(api.origin).host, "allowed")
  await setFetchPrivate(ctx, tokenId, "allowed")
})

afterEach(async () => {
  await closeAllBrowsers()
  await api.close()
  await cleanup()
})

function call(name: string, args: Record<string, unknown> = {}) {
  return callBrowserTool(ctx, server, name, args, {
    tokenId,
    publicUrl: PUBLIC_URL,
  })
}

function textOf(result: CallToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
}

async function handOver(tab: string) {
  const needed: unknown = await call("hand_over", {
    tab,
    message: "Please add the photos.",
  }).catch((error: unknown) => error)
  expect(isOwnerNeeded(needed)).toBe(true)
  await withPermission(
    { ctx, tokenId, publicUrl: PUBLIC_URL },
    (needed as OwnerNeeded).ask,
  )

  return (
    await db().permissionRequest.findFirstOrThrow({
      where: { kind: "browser_handover", status: "pending" },
    })
  ).id
}

describe.skipIf(!executable)(
  "a save that does not answer",
  { timeout: 60_000 },
  () => {
    it("does not hold the next action's turn or its place on the tab", async () => {
      const opened = await call("tabs", { action: "open", url: api.origin })
      const tab = textOf(opened).match(/^Tab (\S+):/m)![1]!
      const box = textOf(opened).match(/textbox "Name" \[ref=(\w+)\]/)![1]!

      // Its sign-ins are due to be saved after this action.
      runningBrowser(ctx.vaultId)!.lastSavedAt = 0
      const started = Date.now()
      const typed = await call("type", { tab, ref: box, text: "Ada" })
      expect(typed.isError, textOf(typed)).toBeUndefined()
      expect(Date.now() - started).toBeLessThan(10_000)

      // The turn and the tab are free: the next call runs, never "Paced".
      const next = await call("type", { tab, ref: box, text: "Ada L" })
      expect(next.isError, textOf(next)).toBeUndefined()
      expect(textOf(next)).not.toContain("Paced")
    })

    it("does not hold the owner's Done, and a waiting hand-over holds nothing", async () => {
      const opened = await call("tabs", { action: "open", url: api.origin })
      const tab = textOf(opened).match(/^Tab (\S+):/m)![1]!
      const id = await handOver(tab)

      // While it waits for the owner the tab is refused at once, with when
      // to ask again, and a second tab at the site is not held up.
      const refused = await call("snapshot", { tab })
      expect(refused.isError).toBe(true)
      expect(refused._meta?.["gg.pcp/error"]).toMatchObject({
        code: "browser_busy",
        retryAfterMs: expect.any(Number),
      })
      const other = await call("tabs", { action: "open", url: api.origin })
      expect(other.isError, textOf(other)).toBeUndefined()

      const started = Date.now()
      await decidePermission(ctx, id, "allow_once", { publicUrl: PUBLIC_URL })
      expect(Date.now() - started).toBeLessThan(15_000)
      expect(
        (await db().permissionRequest.findUniqueOrThrow({ where: { id } }))
          .status,
      ).toBe("executed")
      expect(await tabFor(ctx, tab)).toMatchObject({ control: "assistant" })
    })

    it("does not hold the owner's Browser page, which says the sign-ins are being saved", async () => {
      const opened = await call("tabs", { action: "open", url: api.origin })
      const tab = textOf(opened).match(/^Tab (\S+):/m)![1]!
      await handOver(tab)
      vi.mocked(saveProfile).mockClear()

      // The page is stuck too: its tab keeps the title it had.
      const { page } = runningBrowser(ctx.vaultId)!.tabs.get(tab)!
      vi.spyOn(page, "title").mockReturnValue(new Promise(() => {}))

      // Opened, opened again and refreshed: the hand-over is there each time,
      // and only one save is asked for.
      const started = Date.now()
      for (const fresh of [true, true, false]) {
        expect(await browserOverview(ctx, { fresh })).toMatchObject({
          signInsSave: "saving",
          tabs: [
            {
              id: tab,
              title: "Form",
              waiting: { message: "Please add the photos." },
            },
          ],
        })
      }
      expect(Date.now() - started).toBeLessThan(4_000)
      expect(runningBrowser(ctx.vaultId)!.saves).toBe(1)

      // Closing the tab waits for the save only so long.
      await closeOwnerTab(ctx, tab)
      expect(Date.now() - started).toBeLessThan(15_000)
      expect(await tabFor(ctx, tab)).toBeNull()
    })

    it("says so on the Browser page when the sign-ins could not be saved, until they are", async () => {
      await call("tabs", { action: "open", url: api.origin })
      const logged = vi.spyOn(console, "error").mockImplementation(() => {})
      vi.mocked(saveProfile).mockRejectedValueOnce(new Error("no answer"))
      await browserOverview(ctx, { fresh: true })
      await vi.waitFor(async () =>
        expect((await browserOverview(ctx)).signInsSave).toBe("failed"),
      )
      logged.mockRestore()

      vi.mocked(saveProfile).mockResolvedValueOnce("hash")
      await browserOverview(ctx, { fresh: true })
      await vi.waitFor(async () =>
        expect((await browserOverview(ctx)).signInsSave).toBeNull(),
      )
    })

    it("answers the hand-over when the owner takes over and hands back on the Watch page, and leaves the page alone", async () => {
      const opened = await call("tabs", { action: "open", url: api.origin })
      const tab = textOf(opened).match(/^Tab (\S+):/m)![1]!
      const id = await handOver(tab)

      await takeOverTab(ctx, tab)
      // Still the assistant's hand-over: the request waits on the tab.
      expect(await tabFor(ctx, tab)).toMatchObject({
        control: "owner",
        handover: true,
      })

      await handBackTab(ctx, tab, tokenId)

      expect(
        (await db().permissionRequest.findUniqueOrThrow({ where: { id } }))
          .status,
      ).toBe("executed")
      expect(await tabFor(ctx, tab)).toMatchObject({
        control: "assistant",
        handover: false,
      })
      expect(textOf(await call("snapshot", { tab }))).toContain(`Tab ${tab}`)
    })
  },
)
