import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { createEndpoint } from "./endpoints"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import { TOOL_USE_DAYS } from "./log-limits"
import { appendRequestLog, toolUse, type RequestLogEntry } from "./request-log"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"

// What a token uses, from its own lines of the request log, and search
// through the gateway ranking by it.

let cleanup: () => Promise<void>
let ctx: VaultContext
let mine: { id: string; token: string }
let other: { id: string; token: string }

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  mine = await createApiToken(ctx, { name: "Claude", allowAllServers: true })
  other = await createApiToken(ctx, { name: "ChatGPT", allowAllServers: true })
})

afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

const DAY = 86_400_000

/** A call logged some days ago. */
async function called(
  tokenId: string,
  upstreamTool: string,
  daysAgo = 0,
  entry: Partial<RequestLogEntry> = {},
) {
  const now = Date.now()
  vi.useFakeTimers({ toFake: ["Date"], now: now - daysAgo * DAY })

  try {
    await appendRequestLog({
      vaultId: ctx.vaultId,
      dek: ctx.dek,
      tokenId,
      tool: "execute_write",
      server: "desk",
      upstreamTool,
      ok: true,
      ms: 1,
      ...entry,
    })
  } finally {
    vi.useRealTimers()
  }
}

describe("toolUse", () => {
  it("counts the days a token used a tool, not its calls", async () => {
    await called(mine.id, "file_ticket")
    await called(mine.id, "file_ticket")
    await called(mine.id, "file_ticket", 1)
    await called(mine.id, "asks", 0, { asked: true })
    await called(mine.id, "", 0, {
      tool: "list_secrets",
      server: undefined,
      upstreamTool: undefined,
    })

    const used = await toolUse(ctx, mine.id)

    expect(used.get("desk/file_ticket")).toBe(2)
    expect(used.get("desk/asks")).toBe(1)
    expect(used.get("list_secrets")).toBe(1)
  })

  it("leaves out other tokens, failures, lookups and old days", async () => {
    await called(other.id, "theirs")
    await called(mine.id, "failed", 0, { ok: false })
    await called(mine.id, "looked_up", 0, { tool: "search" })
    await called(mine.id, "old", TOOL_USE_DAYS)

    expect(await toolUse(ctx, mine.id)).toEqual(new Map())
  })
})

describe("search", () => {
  async function firstLine(token: string, query: string) {
    const scope = {
      ...(await resolveApiToken(token))!,
      publicUrl: "http://localhost:3000",
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
      serverSide,
    )
    const client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
    const result = await client.callTool({
      name: "search",
      arguments: { query, server: "desk" },
    })
    await client.close()
    const [part] = result.content as Array<{ text: string }>

    return part!.text.split("\n")[0]
  }

  it("brings up what the token itself uses", async () => {
    const operations = {
      move_problem: "Copy a problem to another place.",
      add_request: "File a problem or an idea.",
    }
    await createEndpoint(ctx, {
      name: "Desk",
      description: "",
      baseUrl: "https://api.example.com/v1",
      readOnly: false,
      authType: "none",
      specSource: "upload",
      specText: JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Desk" },
        servers: [{ url: "https://api.example.com/v1" }],
        paths: Object.fromEntries(
          Object.entries(operations).map(([operationId, summary]) => [
            `/${operationId}`,
            { get: { operationId, summary } },
          ]),
        ),
      }),
    })

    for (let day = 0; day < 5; day++) {
      await called(mine.id, "add_request", day)
    }

    expect(await firstLine(mine.token, "problem")).toContain("desk/add_request")
    expect(await firstLine(other.token, "problem")).toContain(
      "desk/move_problem",
    )
  })
})
