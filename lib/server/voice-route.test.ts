import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { createApiToken, revokeApiToken } from "@/lib/core/api-tokens"
import type { VaultContext } from "@/lib/core/context"
import { db } from "@/lib/core/db"
import { scratchDatabase } from "@/lib/core/test-db"
import { setupVault } from "@/lib/core/vault"
import {
  announcement,
  type FakePhone,
  openPhone,
  signInPhone,
} from "@/lib/core/voice/fake-phone"
import { VoiceError } from "@/lib/core/voice/errors"
import { ANNOUNCE_RATE, MAX_VOICE_BODY_BYTES } from "@/lib/core/voice/limits"
import { callDevice, forgetVoiceLink } from "@/lib/core/voice/link"

// The voice app's API is a phone's alone, and /mcp is never a phone's.

vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const { voiceRoute } = await import("./voice-route")
const hello = await import("@/app/api/voice/v1/hello/route")
const device = await import("@/app/api/voice/v1/device/route")
const results =
  await import("@/app/api/voice/v1/device/results/[call_id]/route")
const mcp = await import("@/app/mcp/route")

const API = "https://alice.pcp.gg/api/voice/v1"
// As Next calls a route without parameters: with none, not an empty set.
const none = { params: undefined as unknown as Promise<Record<string, string>> }

let cleanup: () => Promise<void>
let ctx: VaultContext
let phone: FakePhone

beforeEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  phone = await signInPhone(ctx, { keys: true })
})

afterEach(async () => {
  resetRateLimits()
  forgetVoiceLink()
  await cleanup()
})

function request(
  method: string,
  path: string,
  {
    body,
    headers = phone.headers,
  }: { body?: unknown; headers?: HeadersInit } = {},
) {
  return new Request(`${API}${path}`, {
    method,
    headers,
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  })
}

async function refusal(response: Response) {
  return { status: response.status, ...(await response.json()).error }
}

describe("an assistant's connection to /mcp", () => {
  it("gets an id at initialize, and needs none after", async () => {
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const post = (method: string, params: object, headers = {}) =>
      mcp.POST(
        new Request("https://alice.pcp.gg/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      )
    const initialize = () =>
      post("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      })
    const id = (await initialize()).headers.get("mcp-session-id")

    expect(id).toBeTruthy()
    expect((await initialize()).headers.get("mcp-session-id")).not.toBe(id)

    // With it, with one PCP never gave (it restarted), and without.
    for (const sent of [id!, "unknown", null]) {
      const listed = await post(
        "tools/list",
        {},
        sent ? { "mcp-session-id": sent } : {},
      )
      expect(listed.status).toBe(200)
      expect(listed.headers.get("mcp-session-id")).toBeNull()
    }
  })
})

describe("who gets in", () => {
  it("tells a phone what it is to PCP", async () => {
    const response = await hello.GET(request("GET", "/hello"), none)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("pcp-voice-protocol")).toBe("1")
    expect(await response.json()).toMatchObject({
      protocol: 1,
      min_protocol: 1,
      device: {
        token_id: phone.tokenId,
        token_name: "Phone",
        share_keys: true,
        server: null,
      },
      sessions: { state: "no_service", server: null },
      voice: { providers: 0, any_ready: false },
      limits: {
        say_chars: 1200,
        turn_chars: 8000,
        hold_s: 45,
        heartbeat_s: 15,
      },
    })
  })

  it("answers a request with no token as /mcp does", async () => {
    for (const authorization of [null, "Bearer nope", "Bearer pcpat_nope"]) {
      const response = await hello.GET(
        request("GET", "/hello", {
          headers: {
            "PCP-Voice-Protocol": "1",
            ...(authorization ? { authorization } : {}),
          },
        }),
        none,
      )
      expect(response.headers.get("www-authenticate")).toContain(
        "resource_metadata=",
      )
      expect(await refusal(response)).toMatchObject({
        status: 401,
        code: "unauthorized",
      })
    }
  })

  it("refuses an assistant's token, and a phone's once revoked", async () => {
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    expect(
      await refusal(
        await hello.GET(
          request("GET", "/hello", {
            headers: { ...phone.headers, authorization: `Bearer ${token}` },
          }),
          none,
        ),
      ),
    ).toMatchObject({ status: 403, code: "not_voice_device" })

    // An assistant that signed in is no more a phone than that.
    await db().apiToken.update({
      where: { id: phone.tokenId },
      data: { voiceDevice: false },
    })
    expect(
      await refusal(await hello.GET(request("GET", "/hello"), none)),
    ).toMatchObject({ status: 403, code: "not_voice_device" })
    await db().apiToken.update({
      where: { id: phone.tokenId },
      data: { voiceDevice: true },
    })

    await revokeApiToken(ctx, phone.tokenId)
    expect(
      await refusal(await hello.GET(request("GET", "/hello"), none)),
    ).toMatchObject({ status: 401 })
  })

  it("refuses a phone at /mcp, before anything of the gateway is built", async () => {
    const response = await mcp.POST(
      new Request("https://alice.pcp.gg/mcp", {
        method: "POST",
        headers: {
          ...phone.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    )
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: "voice_device" })
  })

  it("asks for a protocol it speaks", async () => {
    for (const version of [undefined, "0", "2", "1.5", "one"]) {
      expect(
        await refusal(
          await hello.GET(
            request("GET", "/hello", {
              headers: {
                authorization: phone.headers.authorization!,
                ...(version ? { "PCP-Voice-Protocol": version } : {}),
              },
            }),
            none,
          ),
        ),
      ).toMatchObject({
        status: 426,
        code: "protocol_unsupported",
        min: 1,
        max: 1,
      })
    }
  })
})

describe("what gets in", () => {
  it("bounds a body, and says which field is wrong", async () => {
    const put = (body: unknown) =>
      device.PUT(request("PUT", "/device", { body }), none)

    expect(
      await refusal(await put(`"${"x".repeat(MAX_VOICE_BODY_BYTES)}"`)),
    ).toMatchObject({ status: 413, code: "too_large" })
    expect(await refusal(await put("{"))).toMatchObject({ status: 400 })
    expect(
      await refusal(await put(announcement({ name: "x".repeat(41) }))),
    ).toMatchObject({ status: 400, code: "validation", field: "name" })
  })

  it("slows a phone down per route, whatever the route's parameters", async () => {
    const limited = voiceRoute(
      { limit: { max: 1, windowMs: 60_000 } },
      async () => {},
    )
    const at = (id: string, path = "says") =>
      limited(request("POST", `/${path}/${id}`), {
        params: Promise.resolve({ id }),
      })

    expect((await at("one")).status).toBe(204)
    const second = await at("two")
    expect(second.headers.get("retry-after")).toBeTruthy()
    expect(await refusal(second)).toMatchObject({
      status: 429,
      code: "paced",
      retry_after_ms: expect.any(Number),
    })
    expect((await at("one", "turns")).status).toBe(204)
    expect(ANNOUNCE_RATE.max).toBe(30)
  })

  it("answers in the API's codes, and keeps a fault to itself", async () => {
    const failing = (error: unknown) =>
      voiceRoute({ body: z.object({}) }, async () => {
        throw error
      })(request("POST", "/x", { body: {} }), none)

    expect(
      await refusal(
        await failing(new VoiceError("conflict", "Other.", { route: "a" })),
      ),
    ).toEqual({ status: 409, code: "conflict", message: "Other.", route: "a" })

    const quiet = vi.spyOn(console, "error").mockImplementation(() => {})
    const fault = await refusal(await failing(new Error("a secret path")))
    quiet.mockRestore()
    expect(fault).toMatchObject({ status: 500, code: "internal" })
    expect(fault.message).not.toContain("secret path")
  })
})

describe("a phone's tools over its API", () => {
  it("announces itself, and answers a call once", async () => {
    const announced = await device.PUT(
      request("PUT", "/device", { body: announcement() }),
      none,
    )
    expect(announced.status).toBe(200)
    const { server, tools } = await announced.json()
    expect(tools).toHaveLength(16)
    expect(
      (await (await hello.GET(request("GET", "/hello"), none)).json()).device
        .server,
    ).toEqual(server)

    const { calls } = openPhone(phone)
    const waiting = callDevice(ctx.vaultId, phone.tokenId, {
      tool: "get_time",
      arguments: {},
      timeoutMs: 5_000,
    })
    const answer = (callId: string) =>
      results.POST(
        request("POST", `/device/results/${callId}`, {
          body: { ok: true, result: { now: "x" } },
        }),
        { params: Promise.resolve({ call_id: callId }) },
      )

    expect((await answer("nope")).status).toBe(404)
    expect((await answer(calls[0]!.call_id)).status).toBe(204)
    expect(await waiting).toEqual({ ok: true, result: { now: "x" } })
    expect((await answer(calls[0]!.call_id)).status).toBe(404)
  })
})
