import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import {
  decidePermission,
  withdrawPermission,
  withPermission,
} from "../permissions"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import { CALL_ID } from "./ids"
import { MAX_DEVICE_CALLS } from "./limits"
import {
  attachDevice,
  callDevice,
  cancelDeviceCalls,
  type DeviceToolCall,
  deviceOnline,
  forgetVoiceLink,
  onOwnerAsked,
  onRequestEnded,
  pendingDeviceCalls,
  settleDeviceCall,
} from "./link"

const OK = { ok: true, result: { done: true } } as const
const call = (tool = "get_time", signal?: AbortSignal) =>
  callDevice("vault", "token", {
    tool,
    arguments: {},
    timeoutMs: 1_000,
    ...(signal ? { signal } : {}),
  })

function sink() {
  const calls: DeviceToolCall[] = []
  const cancelled: string[] = []
  return {
    calls,
    cancelled,
    toolCall: (event: DeviceToolCall) => void calls.push(event),
    toolCancel: (id: string) => void cancelled.push(id),
  }
}

beforeEach(forgetVoiceLink)
afterEach(() => {
  vi.useRealTimers()
  forgetVoiceLink()
})

describe("the line to a phone", () => {
  it("answers one phone's calls only from that phone", async () => {
    const phone = sink()
    attachDevice("vault", "token", phone)
    const waiting = call()
    const { call_id: id } = phone.calls[0]!
    expect(id).toMatch(CALL_ID)

    expect(settleDeviceCall("vault", "other", id, OK)).toBe(false)
    expect(settleDeviceCall("other", "token", id, OK)).toBe(false)
    expect(settleDeviceCall("vault", "token", id, OK)).toBe(true)
    expect(await waiting).toEqual(OK)
    // Once.
    expect(settleDeviceCall("vault", "token", id, OK)).toBe(false)
  })

  it("keeps a call while the phone reconnects, with the time it has left", async () => {
    vi.useFakeTimers()
    const first = sink()
    const close = attachDevice("vault", "token", first)
    const waiting = call()
    vi.advanceTimersByTime(400)
    const second = sink()
    attachDevice("vault", "token", second)
    // The old stream's end is not the new one's.
    close()
    expect(deviceOnline("vault", "token")).toBe(true)
    expect(pendingDeviceCalls("vault", "token")).toEqual([
      { ...first.calls[0], deadline_ms: 600 },
    ])

    vi.advanceTimersByTime(600)
    expect(await waiting).toMatchObject({ error: { code: "timeout" } })
    expect(second.cancelled).toEqual([first.calls[0]!.call_id])
  })

  it("bounds what waits, and lets go of what is given up", async () => {
    const phone = sink()
    attachDevice("vault", "token", phone)
    const stop = new AbortController()
    const given = call("get_time", stop.signal)
    const others = Array.from({ length: MAX_DEVICE_CALLS - 1 }, () => call())
    expect(await call()).toMatchObject({ error: { code: "busy" } })

    stop.abort()
    expect(await given).toMatchObject({ error: { code: "cancelled" } })
    expect(phone.cancelled).toEqual([phone.calls[0]!.call_id])

    cancelDeviceCalls("vault", "token")
    for (const answer of await Promise.all(others)) {
      expect(answer).toMatchObject({ error: { code: "cancelled" } })
    }
    expect(pendingDeviceCalls("vault", "token")).toEqual([])
  })
})

describe("what the owner is asked", () => {
  let cleanup: () => Promise<void>
  let ctx: VaultContext

  beforeEach(async () => {
    ;({ cleanup } = await scratchDatabase())
    ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  })
  afterEach(() => cleanup())

  it("is told with its link, and once when it is over", async () => {
    const asked: Array<Parameters<Parameters<typeof onOwnerAsked>[0]>[0]> = []
    const ended: unknown[] = []
    onOwnerAsked(() => {
      throw new Error("A listener of someone else's.")
    })
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    onOwnerAsked((event) => asked.push(event))
    const stop = onRequestEnded((event) => ended.push(event))

    const { id: tokenId } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const { id: serverId } = await createServer(ctx, {
      name: "Postcards",
      url: "https://postcards.example.com/mcp",
      authType: "none",
    })
    const scope = { ctx, tokenId, publicUrl: "https://alice.pcp.gg" }
    const ask = (to: string) =>
      withPermission(
        scope as never,
        {
          kind: "call",
          server: { id: serverId, name: "Postcards", slug: "postcards" },
          tool: { name: "send_postcard", title: null },
          args: { to },
        } as never,
      )

    await ask("Ada")
    await ask("Grace")
    const [first, second] = asked
    expect(first).toMatchObject({ vaultId: ctx.vaultId, tokenId })
    expect(first!.url).toBe(
      `https://alice.pcp.gg/permissions/${first!.requestId}`,
    )
    expect(first!.label.length).toBeLessThanOrEqual(60)

    await decidePermission(ctx, first!.requestId, "decline", {
      publicUrl: scope.publicUrl,
    })
    await withdrawPermission(scope as never, second!.requestId)
    expect(ended).toEqual([
      {
        vaultId: ctx.vaultId,
        requestId: first!.requestId,
        outcome: "declined",
      },
      {
        vaultId: ctx.vaultId,
        requestId: second!.requestId,
        outcome: "withdrawn",
      },
    ])
    stop()
    expect(quiet).toHaveBeenCalled()
    quiet.mockRestore()
  })
})
