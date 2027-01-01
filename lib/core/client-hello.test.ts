import { describe, expect, it } from "vitest"

import {
  clientHello,
  clientSeen,
  mayAskInstructions,
  requestClient,
} from "./client-hello"

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: { elicitation: { form: {}, url: {} }, roots: {} },
    clientInfo: { name: "claude-ai", version: "0.1.0" },
  },
}

describe("clientHello", () => {
  it("reads the client's name, version, capabilities and user agent", () => {
    const hello = clientHello(
      JSON.stringify(initialize),
      new Headers({
        "User-Agent": "Claude-User",
        Authorization: "Bearer pcp_secret",
        "Mcp-Protocol-Version": "2025-11-25",
      }),
    )

    expect(hello).toEqual({
      client: { name: "claude-ai", title: undefined, version: "0.1.0" },
      protocolVersion: "2025-11-25",
      capabilities: { elicitation: ["form", "url"], roots: [] },
      userAgent: "Claude-User",
      headers: ["authorization", "mcp-protocol-version", "user-agent"],
    })
  })

  it("never keeps a header's value but the user agent's", () => {
    const hello = clientHello(
      JSON.stringify(initialize),
      new Headers({ Authorization: "Bearer pcp_secret" }),
    )

    expect(JSON.stringify(hello)).not.toContain("pcp_secret")
  })

  it("is null for anything but initialize", () => {
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }

    expect(clientHello(JSON.stringify(call), new Headers())).toBeNull()
    expect(clientHello("not json", new Headers())).toBeNull()
    expect(clientHello("null", new Headers())).toBeNull()
  })

  it("cuts what a client chooses to send", () => {
    const hello = clientHello(
      JSON.stringify({
        ...initialize,
        params: {
          clientInfo: { name: "x".repeat(10_000) },
          capabilities: Object.fromEntries(
            Array.from({ length: 100 }, (_, i) => [`c${i}`, {}]),
          ),
        },
      }),
      new Headers(),
    )

    expect(hello?.client.name).toHaveLength(200)
    expect(Object.keys(hello?.capabilities ?? {})).toHaveLength(40)
  })
})

describe("clientSeen", () => {
  const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })

  it("describes a token's client the first time only", () => {
    const headers = new Headers({
      "User-Agent": "Claude-User",
      Authorization: "Bearer pcp_secret",
    })

    expect(clientSeen("token-a", call, headers)).toEqual({
      method: "tools/call",
      userAgent: "Claude-User",
      labels: {},
      headers: ["authorization", "user-agent"],
    })
    expect(clientSeen("token-a", call, headers)).toBeNull()
    expect(clientSeen("token-b", call, headers)).not.toBeNull()
  })

  it("sees a new user agent or header set as a new client", () => {
    const first = new Headers({ "User-Agent": "one" })

    expect(clientSeen("token-c", call, first)).not.toBeNull()
    expect(
      clientSeen("token-c", call, new Headers({ "User-Agent": "two" })),
    ).not.toBeNull()
    expect(
      clientSeen(
        "token-c",
        call,
        new Headers({ "User-Agent": "one", "X-Extra": "1" }),
      ),
    ).not.toBeNull()
  })

  it("never keeps a header's value but the user agent's", () => {
    const seen = clientSeen(
      "token-d",
      "not json",
      new Headers({ Authorization: "Bearer pcp_secret" }),
    )

    expect(JSON.stringify(seen)).not.toContain("pcp_secret")
    expect(seen?.method).toBeUndefined()
  })

  it("reads the client from a 2026-07-28 request's _meta and its label headers", () => {
    const listen = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "subscriptions/listen",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "claude-ai",
            version: "1.0",
          },
          "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
        },
      },
    })
    const headers = new Headers({
      "User-Agent": "Claude-User",
      "X-Anthropic-Client": "claude-ai",
      "Mcp-Protocol-Version": "2026-07-28",
      Authorization: "Bearer pcp_secret",
    })

    expect(clientSeen("token-e", listen, headers)).toEqual({
      method: "subscriptions/listen",
      client: { name: "claude-ai", version: "1.0" },
      protocolVersion: "2026-07-28",
      capabilities: { elicitation: [] },
      userAgent: "Claude-User",
      labels: {
        "mcp-protocol-version": "2026-07-28",
        "x-anthropic-client": "claude-ai",
      },
      headers: [
        "authorization",
        "mcp-protocol-version",
        "user-agent",
        "x-anthropic-client",
      ],
    })
    // The same client calling something else is not new.
    expect(
      clientSeen(
        "token-e",
        listen.replace("subscriptions/listen", "tools/call"),
        headers,
      ),
    ).toBeNull()
  })
})

describe("requestClient", () => {
  const named = (id: unknown) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "search", _meta: { "openai/session": id } },
    })

  it("tells conversations apart by ChatGPT's id, kept only as a hash", () => {
    const one = requestClient(named("v1/conv-one"), new Headers())

    expect(one.conversation).toMatch(/^[0-9a-f]{64}$/)
    expect(requestClient(named("v1/conv-one"), new Headers())).toEqual(one)
    expect(
      requestClient(named("v1/conv-two"), new Headers()).conversation,
    ).not.toBe(one.conversation)

    // The server log says that there was one, never which.
    const seen = clientSeen("token-f", named("v1/conv-one"), new Headers())
    expect(seen?.conversation).toBe(true)
    expect(JSON.stringify([one, seen])).not.toContain("conv-one")
    expect(
      clientSeen("token-f", named("v1/conv-two"), new Headers()),
    ).toBeNull()
  })

  it("reads Codex's session id, by the turn metadata only Codex sends", () => {
    const call = (meta: Record<string, unknown>) =>
      requestClient(
        JSON.stringify({ method: "tools/call", params: { _meta: meta } }),
        new Headers(),
      ).conversation
    const turn = { session_id: "s-1", thread_id: "t-2" }
    const id = call({
      sessionId: "s-1",
      threadId: "t-2",
      "x-codex-turn-metadata": turn,
    })

    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(call({ "x-codex-turn-metadata": turn })).toBe(id)
    // Another client's sessionId may mean anything, a connection say.
    expect(call({ sessionId: "s-1" })).toBeUndefined()
  })

  it.each([
    [""],
    ["  "],
    ["a\nb"],
    ["a".repeat(201)],
    [7],
    [null],
    [{}],
    [["a"]],
  ])("takes %j for no conversation id", (id) => {
    expect(requestClient(named(id), new Headers())).not.toHaveProperty(
      "conversation",
    )
  })

  it("names the client of an initialize, and says it is one", () => {
    expect(
      requestClient(
        JSON.stringify(initialize),
        new Headers({ "User-Agent": "Claude-User", Authorization: "Bearer x" }),
      ),
    ).toEqual({
      initialize: true,
      client: { name: "claude-ai", title: undefined, version: "0.1.0" },
      userAgent: "Claude-User",
      labels: {},
    })
  })

  it("names the client of a 2026-07-28 request from its _meta", () => {
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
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

    expect(requestClient(call, new Headers())).toMatchObject({
      initialize: false,
      client: { name: "claude-code", version: "2.1" },
    })
  })

  it("has only headers for an older protocol's later request", () => {
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "search" },
    })
    const seen = requestClient(
      call,
      new Headers({
        "X-Anthropic-Client": "claude-ai",
        Authorization: "Bearer pcp_secret",
      }),
    )

    expect(seen).toEqual({
      initialize: false,
      userAgent: undefined,
      labels: { "x-anthropic-client": "claude-ai" },
    })
    expect(JSON.stringify(seen)).not.toContain("pcp_secret")
  })
})

describe("mayAskInstructions", () => {
  const body = (method: string) => JSON.stringify({ jsonrpc: "2.0", method })

  it("rules out only the messages whose answer never carries them", () => {
    for (const method of ["initialize", "server/discover", "something/new"]) {
      expect(mayAskInstructions(body(method))).toBe(true)
    }
    expect(mayAskInstructions("not json")).toBe(true)

    for (const method of [
      "tools/call",
      "tools/list",
      "ping",
      "notifications/initialized",
    ]) {
      expect(mayAskInstructions(body(method))).toBe(false)
    }
  })
})
