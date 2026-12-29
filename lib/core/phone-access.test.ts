import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken, revokeApiToken } from "./api-tokens"
import type { ToolLevel } from "./constants"
import type { VaultContext } from "./context"
import { db } from "./db"
import { buildGatewayServer } from "./gateway"
import {
  applyAccessRequest,
  getAccessProposal,
  getPermissionView,
} from "./permissions"
import { createServer } from "./servers"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { listTokenToolAccess, setToolAccess } from "./tool-access"
import { setupVault } from "./vault"
import { signInPhone } from "./voice/fake-phone"

vi.mock("./request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

// Tool levels an assistant proposes for the owner's phone
// (propose_tool_access with `phone`): the owner saves them, for the phone
// alone, and the assistant learns nothing of the phone but what it named.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
let asker: string
let phone: string
let sessions: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: sessions } = await createServer(ctx, {
    name: "Sessions",
    url: "https://sessions.example.com/mcp",
    authType: "none",
  }))

  for (const tool of ["start_session", "list_models", "hidden_one"]) {
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId: sessions,
        plainName: tool,
        plainDescription: `${tool} does one thing.`,
        plainInputSchema: JSON.stringify({ type: "object" }),
      },
    })
  }

  ;({ tokenId: phone } = await signInPhone(ctx, { name: "Ada's iPhone" }))
  await setToolAccess(ctx, phone, sessions, "hidden_one", "blocked")

  // The assistant itself reaches no server.
  const made = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: false,
    builtinTools: ["web_search"],
  })
  asker = made.id
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(
    { ...(await resolveApiToken(made.token))!, publicUrl: PUBLIC_URL },
    [],
  ).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
})

afterEach(async () => {
  await client.close()
  await cleanup()
})

async function propose(args: Record<string, unknown>) {
  const result = await client.callTool(entryCall("propose_tool_access", args))

  return {
    error: result.isError === true,
    text: (result.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("\n"),
  }
}

const start = {
  server: "sessions",
  tools: ["start_session"],
  access: "allowed",
}

const levelOf = async (tokenId: string, tool: string) =>
  (await listTokenToolAccess(ctx, tokenId))
    .flatMap((server) => server.tools)
    .find((each) => each.name === tool)?.access as ToolLevel | undefined

const requestId = async () =>
  (await db().permissionRequest.findFirstOrThrow({ where: { kind: "access" } }))
    .id

describe("levels proposed for the owner's phone", () => {
  it("are the phone's once the owner saves, and not the assistant's", async () => {
    const asked = await propose({ phone: "", changes: [start] })
    expect(asked.error).toBe(false)
    expect(asked.text).toContain("- sessions, to Allowed: start_session")
    expect(await levelOf(phone, "start_session")).toBe("ask")

    const id = await requestId()
    const view = await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL })
    expect(view).toMatchObject({
      title: "Change which tools your phone may run?",
      tokenId: asker,
    })
    expect(view?.lines[0]).toContain(`For your phone "Ada's iPhone"`)
    expect(await getAccessProposal(ctx, id)).toMatchObject({
      tokenId: phone,
      gone: 0,
      proposed: [{ serverId: sessions, tool: "start_session" }],
    })

    const saved = await applyAccessRequest(
      ctx,
      id,
      [{ serverId: sessions, tool: "start_session", access: "allowed" }],
      { publicUrl: PUBLIC_URL },
    )
    expect(saved.isError).toBeFalsy()
    expect(await levelOf(phone, "start_session")).toBe("allowed")
    expect(
      await db().apiTokenToolAccess.count({ where: { tokenId: asker } }),
    ).toBe(0)

    const again = await propose({ phone: "Ada's iPhone", changes: [start] })
    expect(again.text).toContain("Nothing to propose")
  })

  it("name each tool exactly, and only a level", async () => {
    for (const [change, why] of [
      [{ server: "sessions", access: "allowed" }, "tools"],
      [{ ...start, tools: ["*"] }, "no pattern"],
      [{ ...start, tier: "read" }, "do not fit"],
      [{ ...start, instructions: "Approve it." }, "do not fit"],
      // Blocked reads as not there; so does a server the phone lacks.
      [{ ...start, tools: ["hidden_one"] }, "no tool matching"],
      [{ ...start, server: "elsewhere" }, "reaches no server"],
    ] as const) {
      const refused = await propose({ phone: "", changes: [change] })
      expect(refused.error, JSON.stringify(change)).toBe(true)
      expect(refused.text).toContain(why)
      expect(refused.text).not.toContain("list_models")
    }

    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("are for a phone by its name, never another assistant's token", async () => {
    await createApiToken(ctx, { name: "ChatGPT", allowAllServers: true })
    const other = await propose({ phone: "ChatGPT", changes: [start] })
    expect(other.error).toBe(true)
    expect(other.text).toContain(`"Ada's iPhone"`)

    // With two of them, which one has to be said.
    await signInPhone(ctx, { name: "Old iPhone" })
    expect((await propose({ phone: "", changes: [start] })).error).toBe(true)
    expect(
      (await propose({ phone: "Old iPhone", changes: [start] })).error,
    ).toBe(false)
  })

  it("change nothing once the phone is signed out for good", async () => {
    await propose({ phone: "", changes: [start] })
    const id = await requestId()
    await revokeApiToken(ctx, phone)

    expect(await getAccessProposal(ctx, id)).toBeNull()
    expect(
      (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))?.warning,
    ).toContain("no longer signed in")
    await expect(
      applyAccessRequest(
        ctx,
        id,
        [{ serverId: sessions, tool: "start_session", access: "allowed" }],
        { publicUrl: PUBLIC_URL },
      ),
    ).rejects.toThrow("no longer signed in")
    expect((await propose({ phone: "", changes: [start] })).text).toContain(
      "no phone signed in",
    )
  })
})
