import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { revokeApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { decidePermission } from "../permissions"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import {
  deviceChannel,
  forgetChannels,
  holdBack,
  turnsArrived,
} from "./channel"
import { type FakePhone, signInPhone } from "./fake-phone"
import { type FakeSessions, startFakeSessions } from "./fake-sessions"
import { newTurnId } from "./ids"
import {
  MAX_DEVICE_PICTURE_RESULT_BYTES,
  MAX_DEVICE_RESULT_BYTES,
} from "./limits"
import { attachDevice, callDevice, forgetVoiceLink } from "./link"
import { sessionsSetup } from "./sessions"

// The stream and a turn as the phone's requests meet them.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const stream = await import("@/app/api/voice/v1/stream/route")
const turns =
  await import("@/app/api/voice/v1/conversations/[voice_id]/turns/route")
const fallbacks =
  await import("@/app/api/voice/v1/conversations/[voice_id]/fallbacks/route")

const sessions = await import("@/app/api/voice/v1/sessions/route")
const results =
  await import("@/app/api/voice/v1/device/results/[call_id]/route")

const API = "https://alice.pcp.gg/api/voice/v1"
const VOICE = `vc_${"f".repeat(26)}`

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  forgetChannels()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: false })
})

afterEach(async () => {
  forgetVoiceLink()
  forgetChannels()
  await cleanup()
})

describe("the stream", () => {
  it("says bye and ends once the token is revoked", async () => {
    const response = await stream.GET(
      new Request(`${API}/stream?voice_id=${VOICE}`, {
        headers: phone.headers,
      }),
      { params: Promise.resolve({}) },
    )
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = decoder.decode((await reader.read()).value)
    await revokeApiToken(ctx, phone.tokenId)

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value)
    }

    expect(text).toContain("event: hello")
    expect(text).toContain('event: bye\ndata: {"reason":"revoked"}')
  }, 20_000)
})

const channelOf = () =>
  deviceChannel(ctx.vaultId, phone.tokenId, VOICE, { create: false })

it.each([
  ["", false],
  ["&show=1", true],
])("the stream says whether the app shows things (%s)", async (query, can) => {
  const response = await stream.GET(
    new Request(`${API}/stream?voice_id=${VOICE}${query}`, {
      headers: phone.headers,
    }),
    { params: Promise.resolve({}) },
  )
  const { value } = await response.body!.getReader().read()

  expect(new TextDecoder().decode(value)).toContain("event: hello")
  expect(channelOf().canShow).toBe(can)
})

describe("the answer to a call of the phone's tool", () => {
  it.each([
    ["any tool's", undefined, MAX_DEVICE_RESULT_BYTES],
    [
      "a picture's",
      MAX_DEVICE_PICTURE_RESULT_BYTES,
      MAX_DEVICE_PICTURE_RESULT_BYTES,
    ],
  ])("is taken up to its tool's size (%s)", async (_, maxResultBytes, max) => {
    let id = ""
    attachDevice(ctx.vaultId, phone.tokenId, {
      toolCall: (call) => void (id = call.call_id),
      toolCancel: () => {},
    })
    const waiting = callDevice(ctx.vaultId, phone.tokenId, {
      tool: "get_photo",
      arguments: {},
      timeoutMs: 10_000,
      ...(maxResultBytes ? { maxResultBytes } : {}),
    })
    const post = async (size: number) => {
      const empty = JSON.stringify({ ok: true, result: { jpeg: "" } })
      const body = empty.replace('""', `"${"A".repeat(size - empty.length)}"`)
      const response = await results.POST(
        new Request(`${API}/device/results/${id}`, {
          method: "POST",
          headers: phone.headers,
          body,
        }),
        { params: Promise.resolve({ call_id: id }) },
      )
      return response.status
    }

    expect(await post(max + 1)).toBe(413)
    expect(await post(max)).toBe(204)
    expect(await waiting).toMatchObject({ ok: true })
  })
})

describe("a line the phone said itself", () => {
  const post = (body: object) =>
    fallbacks.POST(
      new Request(`${API}/conversations/${VOICE}/fallbacks`, {
        method: "POST",
        headers: phone.headers,
        body: JSON.stringify({
          text: "I'm opening your calendar",
          at: new Date().toISOString(),
          turn: 1,
          waited_ms: 2_000,
          ...body,
        }),
      }),
      { params: Promise.resolve({ voice_id: VOICE }) },
    )

  it("is kept for the session of an open conversation", async () => {
    expect((await post({})).status).toBe(404)
    deviceChannel(ctx.vaultId, phone.tokenId, VOICE)
    expect((await post({ text: "" })).status).toBe(400)
    expect((await post({})).status).toBe(204)
    expect(channelOf().fallbacks).toMatchObject([
      { text: "I'm opening your calendar", told: "no" },
    ])
  })
})

describe("a stream that is open", () => {
  const listen = async () => {
    const response = await stream.GET(
      new Request(`${API}/stream?voice_id=${VOICE}`, {
        headers: phone.headers,
      }),
      { params: Promise.resolve({}) },
    )
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""

    return {
      reader,
      async until(part: string) {
        while (!text.includes(part)) {
          const { done, value } = await reader.read()
          if (done) throw new Error(`The stream ended without ${part}`)
          text += decoder.decode(value)
        }
      },
    }
  }

  it("does not outlive the sign-in it was opened with", async () => {
    const { until } = await listen()
    await until("event: snapshot")
    await db().oAuthCredential.delete({ where: { id: phone.scope.accessId } })

    await until('event: bye\ndata: {"reason":"token_expiring"}')
  }, 20_000)

  it("tells the phone when what it may use changed", async () => {
    const { reader, until } = await listen()
    await until("event: snapshot")
    await createServer(ctx, {
      name: "Claude sessions",
      url: "https://sessions.example/mcp",
      authType: "none",
    }).catch(() => {})

    await until('event: config_changed\ndata: {"what":"sessions"}')
    await reader.cancel()
  }, 20_000)
})

describe("a turn for a session that may not be written to yet", () => {
  let fake: FakeSessions

  beforeEach(async () => {
    fake = await startFakeSessions()
  })
  afterEach(async () => {
    await fake.close()
  })

  it("asks the owner, keeps the turn and sends it when posted again", async () => {
    const { id } = await createServer(ctx, {
      name: "Claude sessions",
      url: fake.url,
      authType: "none",
    })
    await sessionsSetup(phone.scope)
    const body = {
      turn_id: newTurnId(),
      n: 1,
      at: new Date().toISOString(),
      lang: "en",
      heard: "Carry on",
      typed: false,
      go_ahead: false,
      local: [],
      handled_locally: false,
      interrupted: null,
      answer_to: null,
      option_id: null,
      session_id: "session_1",
      session_attached: true,
    }
    const post = async () => {
      const response = await turns.POST(
        new Request(`${API}/conversations/${VOICE}/turns`, {
          method: "POST",
          headers: phone.headers,
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ voice_id: VOICE }) },
      )

      return { status: response.status, ...(await response.json()) }
    }

    await setToolAccess(ctx, phone.tokenId, id, "send_message", "ask")
    expect(await post()).toMatchObject({
      status: 403,
      error: { code: "needs_owner" },
    })

    const asked = (await post()).error.request_id as string
    // The request still waits: the turn is neither sent nor dropped.
    await setToolAccess(ctx, phone.tokenId, id, "send_message", "allowed")
    expect(await post()).toMatchObject({
      status: 409,
      error: { code: "conflict" },
    })
    await setToolAccess(ctx, phone.tokenId, id, "send_message", "ask")
    await decidePermission(ctx, asked, "allow_once", {
      publicUrl: "https://alice.pcp.gg",
    })
    expect(await post()).toMatchObject({ status: 200, route: "message" })
    expect(await post()).toMatchObject({ status: 200, route: "duplicate" })
    expect(fake.calls.filter((c) => c.tool === "send_message")).toHaveLength(1)
  })
})

describe("a line of the session's while a turn comes in", () => {
  it("waits for it, and is not said", async () => {
    const fake = await startFakeSessions()

    try {
      const { id } = await createServer(ctx, {
        name: "Claude sessions",
        url: fake.url,
        authType: "none",
      })
      await sessionsSetup(phone.scope)
      for (const tool of ["session_status", "send_message"]) {
        await setToolAccess(ctx, phone.tokenId, id, tool, "allowed")
      }
      // PCP first asks whether the session's context was compacted.
      fake.statusDelayMs = 200
      const channel = deviceChannel(ctx.vaultId, phone.tokenId, VOICE)
      const posting = turns.POST(
        new Request(`${API}/conversations/${VOICE}/turns`, {
          method: "POST",
          headers: phone.headers,
          body: JSON.stringify({
            turn_id: newTurnId(),
            n: 2,
            at: new Date().toISOString(),
            lang: "en",
            heard: "And the day after?",
            typed: false,
            go_ahead: false,
            local: [],
            handled_locally: false,
            interrupted: null,
            answer_to: null,
            option_id: null,
            session_id: "session_1",
            session_attached: true,
          }),
        }),
        { params: Promise.resolve({ voice_id: VOICE }) },
      )
      await vi.waitFor(() =>
        expect(fake.calls.map((c) => c.tool)).toContain("session_status"),
      )
      expect(channel.inbox.size).toBe(0)
      await turnsArrived(channel)
      const line = {
        kind: "speak" as const,
        text: "Tomorrow is the dentist.",
        lang: null,
        status: null,
        options: null,
        interrupt: false,
      }

      expect(holdBack(channel, { input: line, content: null })).toMatchObject({
        turns: [],
        messages: [2],
      })
      expect((await posting).status).toBe(200)
    } finally {
      await fake.close()
    }
  })
})

describe("the first message of a session the phone starts", () => {
  let fake: FakeSessions

  beforeEach(async () => {
    fake = await startFakeSessions()
    const { id } = await createServer(ctx, {
      name: "Claude sessions",
      url: fake.url,
      authType: "none",
    })
    await sessionsSetup(phone.scope)
    await setToolAccess(ctx, phone.tokenId, id, "start_session", "allowed")
  })
  afterEach(async () => {
    await fake.close()
  })

  const firstMessage = async (over: Record<string, unknown>) => {
    const response = await sessions.POST(
      new Request(`${API}/sessions`, {
        method: "POST",
        headers: phone.headers,
        body: JSON.stringify({
          voice_id: VOICE,
          repo: "ada/new",
          branch: null,
          title: null,
          lang: "en",
          expressive: true,
          device_tools: [],
          ...over,
        }),
      }),
      { params: Promise.resolve({}) },
    )
    expect(response.status).toBe(201)

    return fake.calls.find((c) => c.tool === "start_session")!.args
      .task as string
  }

  it.each([{}, { voice_tags: false }])(
    "says nothing of voice tags to an app that does not ask (%o)",
    async (over) => {
      const task = await firstMessage({ ...over, expressive: false })

      expect(task).toContain("- No tags in square brackets.\n")
      expect(task).not.toMatch(/\[voice:|\[model:|list_voices/)
    },
  )

  it("takes the phone's photos and session log among its tools, and names it to the session", async () => {
    const task = await firstMessage({
      device_tools: ["time", "photos", "logs"],
    })

    expect(task).toContain(
      "Their phone's own tools (time, photos, logs) are in PCP",
    )
  })

  it("says that the phone fills a silence only for an app that does", async () => {
    const task = await firstMessage({})

    expect(task).toContain('"working":true')
    expect(task).toContain("they hear nothing")
    expect(task).not.toContain("phone_said")
  })

  it("says what the phone does with a silence", async () => {
    const task = await firstMessage({ fills_in: true })

    expect(task).toContain("about 2 seconds")
    expect(task).toContain("phone_said")
    expect(task).not.toContain("they hear nothing.")
  })

  it("says that the phone speaks first only for an app that does", async () => {
    expect(await firstMessage({})).not.toContain("speaks first")
  })

  it("tells the session to answer, not acknowledge, after the phone's first line", async () => {
    const task = await firstMessage({ first_line: true, fills_in: true })

    expect(task).toContain("phone speaks first")
    expect(task).toContain("do not acknowledge")
    expect(task).toContain("about 2 seconds")
  })

  it("explains what can be shown only to an app that shows it", async () => {
    expect(await firstMessage({ show: false })).not.toMatch(/"show"/)
    expect(channelOf().canShow).toBe(false)
  })

  it("explains what can be shown to an app that shows it", async () => {
    const task = await firstMessage({ show: true })

    expect(task).toContain("[short label](https://…)")
    expect(task).toContain("approves nothing in PCP")
    expect(channelOf().canShow).toBe(true)
  })

  it.each([true, false])(
    "explains voice tags to an app that has them (tone tags: %s)",
    async (expressive) => {
      const task = await firstMessage({ voice_tags: true, expressive })

      for (const part of [
        "[voice:ID]",
        "[voice:ID model:ID]",
        "[model:ID]",
        "[voice:default]",
        "list_voices",
      ]) {
        expect(task).toContain(part)
      }
      expect(task).not.toContain("No tags in square brackets")
      expect(task.includes("[sighs]")).toBe(expressive)
    },
  )
})
