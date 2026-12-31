import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { writeAccessLevels } from "../access-requests"
import { afterAnswerScope } from "../after-answer"
import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import {
  clearToolAccess,
  listTokenToolAccess,
  setServerToolAccess,
  setToolAccess,
  setToolAccessShared,
} from "../tool-access"
import { setupVault } from "../vault"
import { BACKGROUND_WAITS, freeForWords } from "./background"
import {
  type Channel,
  deviceChannel,
  forgetChannels,
  hold,
  setCallState,
  speak,
} from "./channel"
import { type FakePhone, signInPhone } from "./fake-phone"
import { type FakeSessions, startFakeSessions } from "./fake-sessions"
import {
  BACKGROUND_AFTER_MS,
  EARLY_ANSWER_AFTER_MS,
  FALLBACK_AFTER_MS,
} from "./limits"
import { sessionsSetup } from "./sessions"

vi.mock("../request-log", async (original) => ({
  ...(await original<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(),
}))

const SESSION = "session_1"

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone
let fake: FakeSessions
let serverId: string
let channel: Channel

beforeEach(async () => {
  resetRateLimits()
  forgetChannels()
  BACKGROUND_WAITS.callsMs = 5
  BACKGROUND_WAITS.afterMs = [10, 20, 30]
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: false })
  fake = await startFakeSessions()
})

afterEach(async () => {
  BACKGROUND_WAITS.callsMs = EARLY_ANSWER_AFTER_MS
  BACKGROUND_WAITS.afterMs = BACKGROUND_AFTER_MS
  forgetChannels()
  await fake.close()
  await cleanup()
})

/** The sessions service, with the tool at this level or without the tool. */
async function service(access: "allowed" | "ask" | "blocked" | "unset" | null) {
  fake.canBackground = access !== null
  ;({ id: serverId } = await createServer(ctx, {
    name: "Claude sessions",
    url: fake.url,
    authType: "none",
  }))
  // The first look reads the server's tools.
  await sessionsSetup(phone.scope)
  if (access && access !== "unset") {
    await setToolAccess(ctx, phone.tokenId, serverId, "background_work", access)
  }
  channel = deviceChannel(ctx.vaultId, phone.tokenId, `vc_${"a".repeat(26)}`)
  channel.sessionId = SESSION
}

/** Words that reached the session as a message, and what came of them. */
async function words(meanwhile?: () => void) {
  const later = afterAnswerScope()
  await later.run(async () => freeForWords(phone.scope, channel, SESSION))
  meanwhile?.()
  await later.drain()

  return fake.calls.filter((call) => call.tool === "background_work")
}

const line = {
  kind: "speak",
  text: "On it.",
  interrupt: false,
} as unknown as Parameters<typeof speak>[1]

describe("a session that is busy as the owner speaks", () => {
  it("has its running work moved, again while it stays silent", async () => {
    await service("allowed")

    expect((await words()).map((call) => call.args)).toEqual([
      { session_id: SESSION },
      { session_id: SESSION },
      { session_id: SESSION },
    ])
    expect(channel.activity).toMatchObject({ working: true, background: true })
  })

  it("has it moved where the owner set no level: a phone's starts at allowed", async () => {
    await service("unset")

    expect(await db().apiTokenToolAccess.count()).toBe(0)
    expect(await words()).toHaveLength(3)
  })

  it("is left alone once it speaks, listens, or the call ends", async () => {
    await service("allowed")

    expect(await words(() => speak(channel, line))).toEqual([])
    expect(
      await words(() => void hold(channel, { kind: "listen", ms: 200 })),
    ).toEqual([])
    channel.held?.release("timeout")
    expect(await words(() => (channel.sessionId = "session_2"))).toEqual([])
    channel.sessionId = SESSION
    expect(await words(() => setCallState(channel, "ended"))).toEqual([])
  })

  it("is watched for the newest words only", async () => {
    await service("allowed")
    const later = afterAnswerScope()
    await later.run(async () => {
      freeForWords(phone.scope, channel, SESSION)
      freeForWords(phone.scope, channel, SESSION)
    })
    await later.drain()

    expect(
      fake.calls.filter((call) => call.tool === "background_work"),
    ).toHaveLength(3)
  })

  it("says nothing went to the background where the service cannot tell", async () => {
    await service("allowed")
    fake.moved = null

    expect(await words()).toHaveLength(3)
    expect(channel.activity.background).toBe(false)
  })
})

describe("where it cannot be done", () => {
  it("asks for nothing: no tool, or a level that asks", async () => {
    await service(null)
    expect(await words()).toEqual([])
  })

  it("never makes a request to the owner for it", async () => {
    await service("ask")
    expect(await words()).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("keeps to a block, and to the owner's Ask in every way it is set", async () => {
    await service("blocked")
    expect(await words()).toEqual([])

    await setServerToolAccess(ctx, phone.tokenId, serverId, "ask")
    expect(await words()).toEqual([])

    // Asking for all tokens, then no longer for all: still the phone's Ask.
    await setToolAccessShared(
      ctx,
      phone.tokenId,
      serverId,
      "background_work",
      true,
    )
    expect(await words()).toEqual([])
    await setToolAccessShared(
      ctx,
      phone.tokenId,
      serverId,
      "background_work",
      false,
    )
    expect(await words()).toEqual([])

    await clearToolAccess(ctx, phone.tokenId, serverId, "background_work")
    await writeAccessLevels(ctx, phone.tokenId, [
      { serverId, tool: "background_work", access: "ask" },
    ])
    expect(await words()).toEqual([])
  })

  it("starts at allowed for the phone alone", async () => {
    await service("unset")
    const { id } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const levelFor = async (tokenId: string, tool: string) =>
      (await listTokenToolAccess(ctx, tokenId))
        .find((server) => server.id === serverId)
        ?.tools.find((each) => each.name === tool)?.access

    expect(await levelFor(phone.tokenId, "background_work")).toBe("allowed")
    expect(await levelFor(phone.tokenId, "start_session")).toBe("ask")
    expect(await levelFor(id, "background_work")).toBe("ask")
  })

  it("fails quietly", async () => {
    await service("allowed")
    fake.failBackground = true
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})

    await words()
    expect(channel.activity.background).toBe(false)
    logged.mockRestore()
  })
})

it("first acts before the phone would speak in the session's place", () => {
  expect(BACKGROUND_AFTER_MS[0]).toBeLessThan(FALLBACK_AFTER_MS)
})
