import { resetRateLimits } from "@kaperkunde/security"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken } from "@/lib/core/api-tokens"
import type { VaultContext } from "@/lib/core/context"
import { db } from "@/lib/core/db"
import { newId } from "@/lib/core/ids"
import { serverCreateData } from "@/lib/core/server-meta"
import { scratchDatabase } from "@/lib/core/test-db"
import { sealedToolContent } from "@/lib/core/tool-rows"
import { setupVault } from "@/lib/core/vault"

// What a request to /mcp opens of the vault's tools: the tools it uses, each
// once, and nothing for a request that uses none. Opening them all made every
// request slower with each tool the owner added.

/** The associated data of each of a tool's columns opened, in order. */
const opened = vi.hoisted((): string[] => [])

vi.mock("@/lib/core/crypto", async (original) => {
  const crypto = await original<typeof import("@/lib/core/crypto")>()

  return {
    ...crypto,
    decryptString: (...args: Parameters<typeof crypto.decryptString>) => {
      if (args[2].startsWith("mcp_tool:")) {
        opened.push(args[2])
      }
      return crypto.decryptString(...args)
    },
  }
})
vi.mock("server-only", () => ({}))
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}))
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: () => {},
}))

const mcp = await import("@/app/mcp/route")

const TOOLS = 12

let cleanup: () => Promise<void>
let ctx: VaultContext
let token: string

beforeEach(async () => {
  resetRateLimits()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    webFetch: true,
  }))
  await addServer("alpha")
  await addServer("beta")
  // The first request makes PCP's own servers.
  await post("ping")
  opened.length = 0
})

afterEach(async () => {
  resetRateLimits()
  await cleanup()
})

async function addServer(slug: string): Promise<void> {
  const serverId = newId()

  await db().mcpServer.create({
    data: serverCreateData(ctx, {
      id: serverId,
      vaultId: ctx.vaultId,
      kind: "mcp",
      name: slug,
      slug,
      description: "",
      url: `https://${slug}.example/mcp`,
      authType: "none",
      status: "ok",
      lastSyncedAt: new Date(),
    }),
  })
  await db().mcpTool.createMany({
    data: Array.from({ length: TOOLS }, (_, i) => {
      const id = `${slug}-${i}`

      return {
        id,
        serverId,
        annotations: JSON.stringify({ readOnlyHint: i === 0 }),
        ...sealedToolContent(ctx, id, serverId, {
          name: `tool_${i}`,
          title: null,
          description: `What tool ${i} does.`,
          inputSchema: '{"type":"object"}',
          outputSchema: null,
          operation: null,
          output: null,
        }),
      }
    }),
  })
}

async function post(method: string, params: object = {}): Promise<string> {
  const response = await mcp.POST(
    new Request("https://alice.pcp.gg/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  )

  expect(response.status).toBe(200)
  return response.text()
}

const own = (tool: string, args: object) =>
  post("tools/call", {
    name: "execute_read",
    arguments: { tool, arguments: args },
  })

describe("the tools a request to /mcp opens", () => {
  it("are none for a request that uses none", async () => {
    expect(await post("tools/list")).toContain("execute_read")
    expect(opened).toEqual([])

    await own("check_permission", {})
    expect(opened).toEqual([])
  })

  it("are one server's, each once, when only that one is asked about", async () => {
    const listed = await own("list_tools", { server: "alpha" })

    expect(listed).toContain("tool_11")
    expect([...opened].sort()).toEqual(
      Array.from(
        { length: TOOLS },
        (_, i) => `mcp_tool:alpha-${i}:about`,
      ).sort(),
    )
  })

  it("are every one, without a schema, for the instructions, which count them", async () => {
    const hello = await post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })

    expect(hello).toContain(`- alpha: alpha (${TOOLS} tools)`)
    expect(hello).toContain(`- beta: beta (${TOOLS} tools)`)
    expect(new Set(opened).size).toBe(opened.length)
    expect(opened.filter((aad) => aad.endsWith(":schema"))).toEqual([])
  })
})
