import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import {
  checkPermission,
  decidePermission,
  type PermissionAsk,
  withPermission,
} from "../permissions"
import { createServer, getServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { forgetApprovalWatch, watchApprovals } from "./approvals"
import {
  deviceChannel,
  forgetChannels,
  openStream,
  speakerChannel,
} from "./channel"
import { FAKE_PUBLIC_URL, type FakePhone, signInPhone } from "./fake-phone"
import { DECLINE_RATE } from "./limits"
import { forgetVoiceLink } from "./link"

// The phone's own no to a permission request, as its request meets it.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))
vi.mock("../permissions", async (original) => {
  const real = await original<typeof import("../permissions")>()
  return { ...real, decidePermission: vi.fn(real.decidePermission) }
})

const { POST } =
  await import("@/app/api/voice/v1/permissions/[request_id]/decline/route")

const VOICE = `vc_${"g".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let sessionToken: string
let server: NonNullable<Awaited<ReturnType<typeof getServer>>>
let events: Array<{ event: string; data: unknown }>

function forget() {
  resetRateLimits()
  forgetApprovalWatch()
  forgetVoiceLink()
  forgetChannels()
}

beforeEach(async () => {
  forget()
  vi.mocked(decidePermission).mockClear()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx)
  sessionToken = await token("Session")
  const { id } = await createServer(ctx, {
    name: "Post",
    url: "https://post.example/mcp",
    authType: "none",
  })
  server = (await getServer(ctx, id))!
  events = []
})
afterEach(async () => {
  forget()
  await cleanup()
})

const token = async (name: string) =>
  (await createApiToken(ctx, { name, allowAllServers: true })).id

/** A call between the phone and the session's token, its stream open. */
function call(on = phone, voiceId = VOICE, by = sessionToken) {
  watchApprovals()
  openStream(
    deviceChannel(ctx.vaultId, on.tokenId, voiceId),
    {
      send: (event, data) => void events.push({ event, data }),
      close: () => {},
    },
    null,
    { tokenExpiresAt: "2030-01-01T00:00:00Z", shareKeys: false },
  )
  speakerChannel(ctx.vaultId, by, voiceId)
}

const scopeOf = (tokenId: string) => ({
  ctx,
  tokenId,
  publicUrl: FAKE_PUBLIC_URL,
})

async function ask(tokenId: string, over?: PermissionAsk): Promise<string> {
  await withPermission(
    scopeOf(tokenId),
    over ?? {
      kind: "call",
      server,
      tool: { name: "send_postcard" },
      args: { to: "Ada" },
    },
  )
  const { id } = await db().permissionRequest.findFirstOrThrow({
    where: { tokenId },
    orderBy: { createdAt: "desc" },
  })
  return id
}

async function decline(id: string, as = phone) {
  const response = await POST(
    new Request(`${FAKE_PUBLIC_URL}/api/voice/v1/permissions/${id}/decline`, {
      method: "POST",
      headers: as.headers,
    }),
    { params: Promise.resolve({ request_id: id }) },
  )
  const text = await response.text()
  return {
    status: response.status,
    error: text ? JSON.parse(text).error : null,
  }
}

const statusOf = async (id: string) =>
  (await db().permissionRequest.findUniqueOrThrow({ where: { id } })).status

const done = () =>
  events.filter((e) => e.event === "approval_done").map((e) => e.data)

describe("a request the phone was sent", () => {
  it("is declined as on the page: nothing runs, no level, the asker told", async () => {
    call()
    const id = await ask(sessionToken)

    expect(await decline(id)).toEqual({ status: 204, error: null })
    expect(await statusOf(id)).toBe("declined")
    expect(done()).toEqual([
      { request_id: id, outcome: "declined", asker: "unknown" },
    ])
    expect(await db().vaultToolAccess.count()).toBe(0)
    expect(await db().apiTokenToolAccess.count()).toBe(0)
    expect(
      JSON.stringify(await checkPermission(scopeOf(sessionToken), id)),
    ).toContain("The owner said no, so nothing ran.")

    // Again, as a phone that heard no answer does.
    expect((await decline(id)).status).toBe(204)
    expect(done()).toHaveLength(1)
  })

  it("keeps a memory to share for its assistant, as the page's no does", async () => {
    call()
    const id = await ask(sessionToken, {
      kind: "memory_share",
      input: { path: "preferences.md", text: "Metric units." },
    })

    expect((await decline(id)).status).toBe(204)
    expect(await statusOf(id)).toBe("declined")
    expect(await db().memory.findMany()).toMatchObject([
      { tokenId: sessionToken },
    ])
  })

  it("is declined as it is now, when it changes under the answer", async () => {
    call()
    const id = await ask(sessionToken)
    // What an answer to a request changed under it comes to: still waiting.
    vi.mocked(decidePermission).mockResolvedValueOnce({ content: [] })

    expect((await decline(id)).status).toBe(204)
    expect(await statusOf(id)).toBe("declined")
  })

  it("is never said to be declined while it waits", async () => {
    call()
    const id = await ask(sessionToken)
    for (let i = 0; i < 3; i++) {
      vi.mocked(decidePermission).mockResolvedValueOnce({ content: [] })
    }

    expect(await decline(id)).toMatchObject({
      status: 429,
      error: { code: "paced", retry_after_ms: 1_000 },
    })
    expect(await statusOf(id)).toBe("pending")
  })

  it("is left as it ended when it is over", async () => {
    call()
    const id = await ask(sessionToken)
    await db().permissionRequest.update({
      where: { id },
      data: { status: "executed" },
    })

    expect((await decline(id)).status).toBe(204)
    expect(await statusOf(id)).toBe("executed")
    expect(decidePermission).not.toHaveBeenCalled()
  })
})

describe("which requests", () => {
  it("takes the phone's own, with no call open", async () => {
    const id = await ask(phone.tokenId)

    expect((await decline(id)).status).toBe(204)
    expect(await statusOf(id)).toBe("declined")
  })

  it("knows no other: not an assistant's, nor what another phone was sent", async () => {
    call()
    const other = await signInPhone(ctx, { name: "Other phone" })
    const apart = await ask(await token("Elsewhere"))
    const shown = await ask(sessionToken)

    for (const answer of [
      await decline(apart),
      await decline(shown, other),
      await decline("nothing"),
    ]) {
      expect(answer).toMatchObject({
        status: 404,
        error: { code: "not_found" },
      })
    }
    expect(await statusOf(apart)).toBe("pending")
    expect(await statusOf(shown)).toBe("pending")
  })
})

it("is paced over all requests together", async () => {
  for (let i = 0; i < DECLINE_RATE.max; i++) {
    expect((await decline(`none${i}`)).status).toBe(404)
  }

  expect(await decline("one-more")).toMatchObject({
    status: 429,
    error: { code: "paced", retry_after_ms: expect.any(Number) },
  })
})
