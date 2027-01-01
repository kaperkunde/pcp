import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { decidePermission, withPermission } from "../permissions"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import { forgetApprovalWatch, watchApprovals } from "./approvals"
import {
  channelsOf,
  deviceChannel,
  forgetChannels,
  hold,
  openStream,
  postTurn,
  speak,
  speakerChannel,
} from "./channel"
import { FAKE_PUBLIC_URL, type FakePhone, signInPhone } from "./fake-phone"
import { type FakeSessions, startFakeSessions } from "./fake-sessions"
import { newTurnId } from "./ids"
import { forgetVoiceLink } from "./link"
import { sendTurn, sessionsSetup, startSession } from "./sessions"
import type { TurnBody } from "./turns"

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const route = await import("@/app/api/voice/v1/conversations/delete/route")

const VOICE = `vc_${"h".repeat(26)}`
const OTHER = `vc_${"j".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let fake: FakeSessions
let serverId: string

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  forgetApprovalWatch()
  forgetChannels()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx)
  fake = await startFakeSessions()
})

afterEach(async () => {
  forgetVoiceLink()
  forgetApprovalWatch()
  forgetChannels()
  await fake.close()
  await cleanup()
})

async function addService(...allowed: string[]) {
  ;({ id: serverId } = await createServer(ctx, {
    name: "Claude sessions",
    url: fake.url,
    authType: "none",
  }))
  await sessionsSetup(phone.scope)
  for (const tool of allowed) await level(tool, "allowed")
}

const level = (tool: string, access: "allowed" | "ask" | "blocked") =>
  setToolAccess(ctx, phone.tokenId, serverId, tool, access)

const post = async (
  conversations: Array<{
    voice_id: string
    session_id: string | null
    sessions?: Array<{
      session_id: string
      provider: string | null
      joined: boolean
    }>
  }>,
  headers = phone.headers,
) => {
  const response = await route.POST(
    new Request(`${FAKE_PUBLIC_URL}/api/voice/v1/conversations/delete`, {
      method: "POST",
      headers,
      body: JSON.stringify({ conversations }),
    }),
    { params: Promise.resolve({}) },
  )
  return { status: response.status, body: await response.json() }
}

const remove = async (session_id: string | null = null, voice_id = VOICE) =>
  (await post([{ voice_id, session_id }])).body.conversations[0]

const start = (voiceId = VOICE) =>
  startSession(phone.scope, {
    voiceId,
    repo: "ada/new",
    branch: null,
    title: null,
    lang: "en",
    expressive: false,
    deviceTools: [],
  })

const turn = (heard: string): TurnBody => ({
  turn_id: newTurnId(),
  n: 1,
  at: new Date().toISOString(),
  lang: "en",
  heard,
  typed: false,
  go_ahead: false,
  local: [],
  handled_locally: false,
  interrupted: null,
  answer_to: null,
  option_id: null,
  session_id: null,
  session_attached: false,
})

const channel = (voiceId = VOICE) =>
  deviceChannel(ctx.vaultId, phone.tokenId, voiceId)

const made = (tool: string) => fake.calls.filter((call) => call.tool === tool)

/** A request of an assistant's own, as a session of the owner's makes it. */
const asks = async (tokenId: string) => {
  watchApprovals()
  await withPermission(
    { ctx, tokenId, publicUrl: FAKE_PUBLIC_URL },
    {
      kind: "access",
      input: { levels: [{ serverId, tool: "get_session", access: "allowed" }] },
    },
  )
  return (await db().permissionRequest.findFirstOrThrow({
    where: { tokenId },
  }))!.id
}

const status = async (id: string) =>
  (await db().permissionRequest.findUnique({ where: { id } }))?.status

it("ends a live call, forgets it and archives its session", async () => {
  await addService("start_session", "archive_session")
  await start()
  const live = channel()
  const events: string[] = []
  openStream(
    live,
    {
      send: (event, data) => events.push(`${event} ${JSON.stringify(data)}`),
      close: () => events.push("closed"),
    },
    null,
    { tokenExpiresAt: "", shareKeys: false },
  )
  speakerChannel(ctx.vaultId, "session-token", VOICE)
  speak(live, {
    kind: "speak",
    text: "Hello",
    lang: null,
    status: "Busy",
    options: null,
    interrupt: false,
  })
  const held = hold(live, { kind: "ask", ms: 10_000 })

  expect(await remove()).toEqual({
    voice_id: VOICE,
    deleted: true,
    withdrawn: 0,
    session: { session_id: "session_1", result: "archived" },
    sessions: [{ session_id: "session_1", result: "archived" }],
    left: [],
  })
  expect(await held).toEqual({ by: "ended", turns: [] })
  expect(events.slice(-2)).toEqual(['bye {"reason":"deleted"}', "closed"])
  expect(live).toMatchObject({ call: "ended", ring: [], says: new Map() })
  expect(made("archive_session").map((call) => call.args)).toEqual([
    { session_id: "session_1" },
  ])

  // Nothing opens it again: not a late request, nor its session.
  expect(() => channel()).toThrow("deleted")
  expect(() => speakerChannel(ctx.vaultId, "session-token", VOICE)).toThrow()
  await expect(start()).rejects.toMatchObject({ code: "not_found" })
  expect(channelsOf(ctx.vaultId)).toEqual([])
})

it("hands a held call no words of the deleted conversation", async () => {
  const live = channel()
  const held = hold(live, { kind: "ask", ms: 10_000 })
  // They wait: the held call's token is still being looked at.
  live.inbox.set("t", { turn: {} as never, sending: false, arrived: 1 })

  await remove()
  expect((await held).turns).toEqual([])
})

it("deletes the session where the service can", async () => {
  fake.canDelete = true
  await addService("delete_session", "archive_session")

  expect((await remove("session_9")).session).toEqual({
    session_id: "session_9",
    result: "deleted",
  })
  expect(made("archive_session")).toHaveLength(0)

  // Not where the owner blocked that.
  await level("delete_session", "blocked")
  expect((await remove("session_9")).session.result).toBe("archived")
})

it("counts a session that was already gone as deleted", async () => {
  fake.canDelete = true
  fake.deletion = { deleted: true, already: true }
  await addService("delete_session", "archive_session")

  expect(await remove("session_9")).toMatchObject({
    session: { session_id: "session_9", result: "deleted" },
    left: [],
  })
  expect(made("archive_session")).toHaveLength(0)
})

it("archives a session that its host will not delete", async () => {
  fake.canDelete = true
  fake.deletion = { deleted: false, reason: "not_supported" }
  await addService("delete_session", "archive_session")

  expect(await remove("session_9")).toMatchObject({
    session: { session_id: "session_9", result: "archived" },
    left: [],
  })
  expect(made("archive_session").map((call) => call.args)).toEqual([
    { session_id: "session_9" },
  ])

  // Archiving has its own level.
  await level("archive_session", "blocked")
  expect(await remove("session_9")).toMatchObject({
    session: { result: "left" },
    left: [{ what: "session", code: "blocked" }],
  })
  expect(made("archive_session")).toHaveLength(1)
})

it("says so when the host will not delete a session and none can be archived", async () => {
  fake.canDelete = true
  fake.canArchive = false
  fake.deletion = { deleted: false, reason: "not_supported" }
  await addService("delete_session")

  expect(await remove("session_9")).toMatchObject({
    session: { session_id: "session_9", result: "left" },
    left: [
      {
        what: "session",
        code: "forbidden",
        message: expect.stringContaining("cannot delete it"),
      },
    ],
  })
})

it("asks once about deleting and once about archiving a session its host keeps", async () => {
  fake.canDelete = true
  fake.deletion = { deleted: false, reason: "not_supported" }
  await addService()
  const allow = (id: string) =>
    decidePermission(ctx, id, "allow_once", { publicUrl: FAKE_PUBLIC_URL })

  const first = (await remove("session_9")).left[0]
  expect(first.code).toBe("needs_owner")
  await allow(first.request_id)

  const second = (await remove("session_9")).left[0]
  expect(second.code).toBe("needs_owner")
  expect(second.request_id).not.toBe(first.request_id)
  await allow(second.request_id)

  expect(await remove("session_9")).toMatchObject({
    session: { result: "archived" },
    left: [],
  })
  expect(made("delete_session")).toHaveLength(1)
  expect(made("archive_session")).toHaveLength(1)
})

it("leaves a running session alone until it is done", async () => {
  fake.canDelete = true
  fake.deletion = { deleted: false, reason: "running" }
  await addService("delete_session", "archive_session")

  expect(await remove("session_9")).toMatchObject({
    session: { session_id: "session_9", result: "left" },
    left: [
      {
        what: "session",
        // The app tries again by itself on this one.
        code: "conflict",
        message: expect.stringContaining("still running"),
      },
    ],
  })
  expect(fake.calls.map((call) => call.tool)).toEqual(["delete_session"])

  fake.deletion = { deleted: true, already: false }
  expect((await remove("session_9")).session.result).toBe("deleted")
})

/** Answers that do not say what became of the session, by their field. */
const unclear = (field: "deleted" | "archived") => [
  {},
  { ok: true },
  { [field]: null },
  { [field]: "true" },
  { [field]: "false", reason: "not_supported" },
  { [field]: 1 },
  { reason: "not_supported" },
  { reason: "running" },
  "",
  "Done.",
  "true",
  `[{"${field}":true}]`,
]

it.each(unclear("deleted"))(
  "neither calls a session deleted nor archives it on the answer %j",
  async (said) => {
    fake.canDelete = true
    fake.deletion = said
    await addService("delete_session", "archive_session")

    expect(await remove("session_9")).toMatchObject({
      session: { session_id: "session_9", result: "left" },
      left: [
        {
          what: "session",
          code: "upstream",
          message: expect.stringContaining("did not say whether it deleted"),
        },
      ],
    })
    expect(fake.calls.map((call) => call.tool)).toEqual(["delete_session"])
  },
)

it.each(unclear("archived"))(
  "does not call a session archived on the answer %j",
  async (said) => {
    fake.archival = said
    await addService("archive_session")

    expect(await remove("session_9")).toMatchObject({
      session: { session_id: "session_9", result: "left" },
      left: [
        {
          what: "session",
          code: "upstream",
          message: expect.stringContaining("did not say whether it archived"),
        },
      ],
    })
  },
)

it("leaves a session its service says it kept", async () => {
  fake.canDelete = true
  fake.deletion = { deleted: false, reason: "other" }
  fake.archival = { archived: false }
  await addService("delete_session", "archive_session")
  const kept = {
    session: { result: "left" },
    left: [{ code: "upstream", message: expect.stringContaining("kept") }],
  }

  expect(await remove("session_9")).toMatchObject(kept)
  expect(made("archive_session")).toHaveLength(0)

  await level("delete_session", "blocked")
  expect(await remove("session_9")).toMatchObject(kept)
  expect(made("archive_session")).toHaveLength(1)
})

it("takes the same answer as JSON text alone, also after the owner's yes", async () => {
  fake.canDelete = true
  fake.deletion = '{"deleted":true,"already":false}'
  fake.archival = '{"archived":true,"already":true}'
  await addService("archive_session")

  const [asked] = (await remove("session_9")).left
  expect(asked.code).toBe("needs_owner")
  await decidePermission(ctx, asked.request_id, "allow_once", {
    publicUrl: FAKE_PUBLIC_URL,
  })
  expect((await remove("session_9")).session.result).toBe("deleted")
  expect(made("delete_session")).toHaveLength(1)

  await level("delete_session", "blocked")
  expect((await remove("session_9")).session.result).toBe("archived")
})

it("neither deletes nor archives a session the call only joined", async () => {
  fake.canDelete = true
  await addService("delete_session", "archive_session")
  const { body } = await post([
    {
      voice_id: VOICE,
      session_id: null,
      sessions: [{ session_id: "session_9", provider: null, joined: true }],
    },
  ])

  expect(body.conversations[0]).toMatchObject({
    session: { session_id: "session_9", result: "kept" },
    left: [],
  })
  expect(fake.calls).toEqual([])
})

it("deletes several at once, also those PCP no longer holds", async () => {
  await addService("archive_session")
  channel()
  const { status, body } = await post([
    { voice_id: VOICE, session_id: "session_1" },
    { voice_id: OTHER, session_id: null },
    { voice_id: VOICE, session_id: "session_1" },
  ])

  expect(status).toBe(200)
  expect(
    body.conversations.map(
      (each: { session: { result: string } }) => each.session.result,
    ),
  ).toEqual(["archived", "none"])
  expect(made("archive_session")).toHaveLength(1)
  expect((await post([])).status).toBe(400)
})

it("says what is left when the session does not go, and deletes the rest", async () => {
  channel()
  expect(await remove("session_1")).toMatchObject({
    session: { session_id: "session_1", result: "left" },
    left: [{ what: "session", code: "setup_required" }],
  })
  expect(channelsOf(ctx.vaultId)).toEqual([])

  await addService("archive_session")
  fake.failArchive = true
  expect(await remove("session_1")).toMatchObject({
    session: { result: "left" },
    left: [{ what: "session", code: "upstream" }],
  })
  fake.failArchive = false
  expect((await remove("session_1")).session.result).toBe("archived")
})

it("asks the owner where the phone may not archive yet", async () => {
  await addService()
  const { left } = await remove("session_1")
  expect(left).toMatchObject([
    {
      what: "session",
      code: "needs_owner",
      url: expect.stringContaining("/permissions/"),
    },
  ])

  // Deleted again meanwhile, it is the same request, still open.
  expect((await remove("session_1")).left[0].request_id).toBe(
    left[0].request_id,
  )
  expect(made("archive_session")).toHaveLength(0)
  await decidePermission(ctx, left[0].request_id, "allow_once", {
    publicUrl: FAKE_PUBLIC_URL,
  })
  expect((await remove("session_1")).session.result).toBe("archived")
  expect(made("archive_session")).toHaveLength(1)
})

it("withdraws and deletes the phone's requests that hold its words", async () => {
  await addService("archive_session")
  await expect(start()).rejects.toMatchObject({ code: "needs_owner" })
  await expect(start(OTHER)).rejects.toMatchObject({ code: "needs_owner" })
  await expect(
    sendTurn(phone.scope, "session_1", "My words"),
  ).rejects.toMatchObject({ code: "needs_owner" })

  expect(await remove("session_1")).toMatchObject({ withdrawn: 2, left: [] })
  // The other conversation's stays.
  expect(await db().permissionRequest.count()).toBe(1)
  expect(
    await db().permissionRequest.count({ where: { status: "pending" } }),
  ).toBe(1)
})

it("finds the session that the owner's yes started with the phone away", async () => {
  await addService("archive_session")
  const asked = await start().catch((error) => error.extra.request_id)
  await decidePermission(ctx, asked, "allow_once", {
    publicUrl: FAKE_PUBLIC_URL,
  })

  expect((await remove()).session).toEqual({
    session_id: "session_1",
    result: "archived",
  })
  expect(await status(asked)).toBeUndefined()
})

it("puts away a session that was still starting", async () => {
  await addService("start_session", "archive_session")
  let deleting: Promise<{ session: unknown }> | null = null
  fake.onStart = () => {
    deleting = remove()
  }

  await expect(start()).rejects.toMatchObject({ code: "not_found" })
  expect((await deleting!).session).toEqual({
    session_id: "session_1",
    result: "archived",
  })
  expect(made("archive_session")).toHaveLength(1)
})

it("withdraws the session's requests, but not one another call shows", async () => {
  await addService("archive_session")
  const { id: tokenId } = await createApiToken(ctx, {
    name: "claude.ai",
    allowAllServers: true,
  })
  for (const voiceId of [VOICE, OTHER]) {
    channel(voiceId)
    speakerChannel(ctx.vaultId, tokenId, voiceId)
  }
  const asked = await asks(tokenId)

  expect(await remove("session_1")).toMatchObject({
    withdrawn: 0,
    left: [{ what: "request", request_id: asked }],
  })
  expect(await status(asked)).toBe("pending")

  expect(await remove("session_2", OTHER)).toMatchObject({
    withdrawn: 1,
    left: [],
  })
  expect(await status(asked)).toBe("withdrawn")
})

it("is any phone's of the owner, and never an assistant's", async () => {
  await addService()
  postTurn(channel(), turn("Hello"))
  const { token } = await createApiToken(ctx, {
    name: "claude.ai",
    allowAllServers: true,
  })
  expect(
    (
      await post([{ voice_id: VOICE, session_id: null }], {
        ...phone.headers,
        authorization: `Bearer ${token}`,
      })
    ).status,
  ).toBe(403)
  expect(channelsOf(ctx.vaultId)).toHaveLength(1)

  const second = await signInPhone(ctx, { name: "Second" })
  expect(
    (await post([{ voice_id: VOICE, session_id: null }], second.headers))
      .status,
  ).toBe(200)
  expect(channelsOf(ctx.vaultId)).toEqual([])
  expect(() => channel()).toThrow("deleted")
})
