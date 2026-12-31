import { askerOf } from "./askers"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  createApiToken,
  getApiToken,
  resolveApiToken,
  setTokenClientProfile,
  type ResolvedToken,
} from "../api-tokens"
import { requestClient } from "../client-hello"
import type { VaultContext } from "../context"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  CLIENT_SEEN_INTERVAL_MS,
  detectClient,
  noteClientSeen,
  parseClientSeen,
} from "./detect"
import { takeMemoryReminder } from "./sessions"

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
})

afterEach(async () => {
  await cleanup()
})

async function token(): Promise<{ id: string; resolved: ResolvedToken }> {
  const { id, token: value } = await createApiToken(ctx, {
    name: "Phone",
    allowAllServers: true,
  })
  return { id, resolved: (await resolveApiToken(value))! }
}

function initialize(name: string, version = "1.0"): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name, version },
    },
  })
}

const LATER_CALL = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "search", arguments: { query: "mail" } },
})

describe("detectClient", () => {
  it("knows the app from its initialize, and remembers it for the requests after", async () => {
    const { resolved } = await token()

    const hello = detectClient(
      resolved,
      requestClient(initialize("claude-ai", "0.1.0"), new Headers()),
    )
    expect(hello).toMatchObject({
      name: "claude-ai",
      version: "0.1.0",
      chosen: false,
    })
    expect(hello.profile.id).toBe("claude-ai")

    // An older protocol's later request names no client.
    const later = detectClient(
      resolved,
      requestClient(LATER_CALL, new Headers()),
    )
    expect(later.profile.id).toBe("claude-ai")
    expect(later.sessionKey).toBe(hello.sessionKey)
  })

  it("tells the connections of a token apart by the id PCP gave each", async () => {
    const { resolved } = await token()
    const over = (id: string) =>
      detectClient(
        resolved,
        requestClient(LATER_CALL, new Headers({ "Mcp-Session-Id": id })),
      ).sessionKey
    const hello = detectClient(
      resolved,
      requestClient(initialize("claude-code"), new Headers(), "first"),
    )

    expect(over("first")).toBe(hello.sessionKey)
    expect(over("second")).not.toBe(hello.sessionKey)
    expect(askerOf(over("first"))).toMatch(/^connection:[0-9a-f]{32}$/)
    // A client that sends none, or no usable one, is not told apart.
    const plain = detectClient(
      resolved,
      requestClient(LATER_CALL, new Headers()),
    )
    expect(askerOf(plain.sessionKey)).toBeNull()
    expect(over("not an id")).toBe(plain.sessionKey)
  })

  it("knows the app from a 2026-07-28 request's _meta", async () => {
    const { resolved } = await token()
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "search",
        _meta: {
          "io.modelcontextprotocol/clientInfo": {
            name: "claude-code",
            version: "2.1",
          },
        },
      },
    })

    expect(
      detectClient(resolved, requestClient(call, new Headers())).profile.id,
    ).toBe("claude-code")
  })

  it("knows the app from its headers when nothing names it", async () => {
    const { resolved } = await token()

    expect(
      detectClient(
        resolved,
        requestClient(
          LATER_CALL,
          new Headers({ "X-Anthropic-Client": "claude-ai" }),
        ),
      ).profile.id,
    ).toBe("claude-ai")
    expect(
      detectClient(resolved, requestClient(LATER_CALL, new Headers())).profile
        .id,
    ).toBe("generic")
  })

  it("answers with the owner's choice over what it detects", async () => {
    const { id, resolved } = await token()
    await setTokenClientProfile(ctx, id, "claude-code")
    const chosen = (await getApiToken(ctx, id))!

    expect(chosen.clientProfile).toBe("claude-code")

    const detected = detectClient(
      { ...resolved, clientProfile: chosen.clientProfile },
      requestClient(initialize("claude-ai"), new Headers()),
    )
    expect(detected.profile.id).toBe("claude-code")
    expect(detected.detected.id).toBe("claude-ai")
    expect(detected.chosen).toBe(true)

    await setTokenClientProfile(ctx, id, null)
    expect((await getApiToken(ctx, id))!.clientProfile).toBeNull()
    await expect(setTokenClientProfile(ctx, id, "netscape")).rejects.toThrow(
      /not a client profile/,
    )
  })

  it("starts the session over on an initialize", async () => {
    const { resolved } = await token()
    const first = detectClient(
      resolved,
      requestClient(initialize("claude-ai"), new Headers()),
    )

    expect(takeMemoryReminder(first.sessionKey)).toBe(true)
    expect(takeMemoryReminder(first.sessionKey)).toBe(false)

    detectClient(
      resolved,
      requestClient(initialize("claude-ai"), new Headers()),
    )
    expect(takeMemoryReminder(first.sessionKey)).toBe(true)
  })

  it("keeps a session per conversation where the client names it", async () => {
    const { resolved } = await token()
    const { resolved: another } = await token()
    const call = (id: unknown, by = resolved) =>
      detectClient(
        by,
        requestClient(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "search", _meta: { "openai/session": id } },
          }),
          new Headers(),
        ),
      ).sessionKey
    const start = (name: string) =>
      detectClient(resolved, requestClient(initialize(name), new Headers()))

    const shared = start("openai-mcp").sessionKey
    const one = call("one")

    expect(takeMemoryReminder(one)).toBe(true)
    expect(takeMemoryReminder(call("two"))).toBe(true)
    expect(takeMemoryReminder(shared)).toBe(true)
    // The same id from another token is another session.
    expect(call("one", another)).not.toBe(one)
    // Without a usable id, the client's session as before.
    expect(call(undefined)).toBe(shared)
    expect(call("")).toBe(shared)

    // An initialize names no conversation: it starts only the shared session
    // over, and another app on the token does not change the key either.
    start("openai-mcp")
    start("claude-ai")
    expect(call("one")).toBe(one)
    expect(takeMemoryReminder(one)).toBe(false)
    expect(takeMemoryReminder(call("two"))).toBe(false)
    expect(takeMemoryReminder(shared)).toBe(true)
  })
})

describe("noteClientSeen", () => {
  it("keeps the client last seen on the token, without writing it again needlessly", async () => {
    const { id, resolved } = await token()
    const detected = detectClient(
      resolved,
      requestClient(
        initialize("claude-ai", "0.1.0"),
        new Headers({ Authorization: "Bearer pcp_secret" }),
      ),
    )
    const now = new Date("2026-11-02T12:00:00Z")

    expect(await noteClientSeen(ctx, resolved, detected, now)).toBe(true)

    const seen = (await getApiToken(ctx, id))!.clientSeen
    expect(seen).toEqual({
      name: "claude-ai",
      version: "0.1.0",
      profile: "claude-ai",
      at: now.toISOString(),
    })

    // The same client a minute later: nothing to write.
    expect(
      await noteClientSeen(
        ctx,
        { tokenId: id, clientSeen: seen },
        detected,
        new Date(now.getTime() + 60_000),
      ),
    ).toBe(false)
    // A while later, or another version: written again.
    expect(
      await noteClientSeen(
        ctx,
        { tokenId: id, clientSeen: seen },
        detected,
        new Date(now.getTime() + CLIENT_SEEN_INTERVAL_MS + 1),
      ),
    ).toBe(true)
    expect(
      await noteClientSeen(
        ctx,
        { tokenId: id, clientSeen: seen },
        { ...detected, version: "0.2.0" },
        new Date(now.getTime() + 60_000),
      ),
    ).toBe(true)

    // The token as the gateway resolves it carries it, for detection after
    // a restart.
    const stored = (await getApiToken(ctx, id))!.clientSeen
    expect(JSON.stringify(stored)).not.toContain("pcp_secret")
  })

  it("reads only what it wrote", () => {
    expect(parseClientSeen(null)).toBeNull()
    expect(parseClientSeen("not json")).toBeNull()
    expect(parseClientSeen('{"profile":"netscape","at":"x"}')).toBeNull()
    expect(
      parseClientSeen(
        JSON.stringify({ name: "a".repeat(500), profile: "generic", at: "t" }),
      )?.name,
    ).toHaveLength(200)
  })
})
