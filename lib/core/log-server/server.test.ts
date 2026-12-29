import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  createApiToken,
  getApiToken,
  resolveApiToken,
  revokeApiToken,
} from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { buildGatewayServer, loadGatewayServers } from "../gateway"
import { decidePermission } from "../permissions"
import { appendRequestLog, type RequestLogEntry } from "../request-log"
import { createServer, deleteServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { describedHandle } from "../test-handles"
import { createTokenGroup, joinTokenGroup } from "../token-groups"
import { setToolAccess } from "../tool-access"
import { setupVault } from "../vault"
import { ensureLogServer } from "./server"

// PCP Log's tools through the gateway: a token's own log at once, others'
// only with the owner's yes, and never more of a line than each may see.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let logId: string
let mine: { id: string; token: string }
let other: { id: string; token: string }

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  mine = await createApiToken(ctx, { name: "Claude", allowAllServers: true })
  other = await createApiToken(ctx, { name: "ChatGPT", allowAllServers: true })
  logId = await ensureLogServer(ctx)
})

afterEach(() => cleanup())

const log = (tokenId: string, entry: Partial<RequestLogEntry> = {}) =>
  appendRequestLog({
    vaultId: ctx.vaultId,
    dek: ctx.dek,
    tokenId,
    tool: "execute_read",
    server: "mail",
    upstreamTool: "read",
    ok: true,
    ms: 5,
    ...entry,
  })

async function connect(token: string) {
  const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  return client
}

async function read(
  tool: "read_own_log" | "read_other_logs",
  args: Record<string, unknown> = {},
  token = mine.token,
) {
  const client = await connect(token)
  const result = await client.callTool({
    name: "execute_read",
    arguments: {
      call_handle: await describedHandle(client, "pcp-log", tool),
      arguments: args,
    },
  })
  const text = (result.content as Array<{ text?: string }>)
    .map((part) => part.text ?? "")
    .join("")
  const page = (text.startsWith("{") ? JSON.parse(text) : {}) as {
    calls?: object[]
    next?: string | null
  }
  return { result, text, ...page }
}

const allowOthers = () =>
  setToolAccess(ctx, mine.id, logId, "read_other_logs", "allowed")

describe("read_own_log", () => {
  it("is allowed from the start, and holds this token's calls alone", async () => {
    await log(mine.id, {
      upstreamTool: "send",
      ok: false,
      error: "The call failed.",
      secret: "Mail login",
      origin: "https://mail.example",
    })
    await log(other.id, { upstreamTool: "wipe" })
    // The AI agent's review of this token's request: the owner's to read.
    await log(mine.id, { tool: "ai_agent", upstreamTool: "looked_up" })

    const { calls, text } = await read("read_own_log", { text: "mail" })

    expect(calls).toEqual([
      expect.objectContaining({
        tool: "execute_read",
        server: "mail",
        server_tool: "send",
        outcome: "error",
        error: "The call failed.",
        secret: "Mail login",
        typed_at: "https://mail.example",
      }),
    ])
    expect(text).not.toContain("wipe")
    expect(text).not.toContain("ai_agent")
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("filters by outcome and pages back", async () => {
    for (const upstreamTool of ["one", "two", "three"]) {
      await log(mine.id, { upstreamTool })
    }
    await log(mine.id, { upstreamTool: "asks", asked: true })

    expect((await read("read_own_log", { outcome: "asked" })).calls).toEqual([
      expect.objectContaining({ server_tool: "asks" }),
    ])

    const first = await read("read_own_log", { text: "mail", limit: 2 })
    expect(first.calls).toMatchObject([
      { server_tool: "asks" },
      { server_tool: "three" },
    ])
    const second = await read("read_own_log", {
      text: "mail",
      before: first.next,
    })
    expect(second.calls).toMatchObject([
      { server_tool: "two" },
      { server_tool: "one" },
    ])
    expect(second.next).toBeNull()
  })

  it("is the owner's to block", async () => {
    await setToolAccess(ctx, mine.id, logId, "read_own_log", "blocked")
    const client = await connect(mine.token)
    await expect(
      describedHandle(client, "pcp-log", "read_own_log"),
    ).rejects.toThrow()
  })
})

describe("read_other_logs", () => {
  it("asks the owner first, and reads on their yes", async () => {
    await log(other.id, { upstreamTool: "wipe" })
    const asked = await read("read_other_logs")
    expect(asked.result.structuredContent).toMatchObject({
      kind: "needs_owner",
    })
    expect(asked.text).not.toContain("wipe")

    const row = await db().permissionRequest.findFirstOrThrow()
    expect(row.kind).toBe("call")
    const done = await decidePermission(ctx, row.id, "allow_once", {
      publicUrl: PUBLIC_URL,
    })
    expect(JSON.stringify(done)).toContain("wipe")
  })

  it("names the assistant, tool and outcome, never its errors, secrets, the phone or itself", async () => {
    await allowOthers()
    const phone = await createApiToken(ctx, {
      name: "Phone",
      allowAllServers: true,
    })
    await db().apiToken.update({
      where: { id: phone.id },
      data: { voiceDevice: true },
    })
    await log(phone.id, { upstreamTool: "from_phone" })
    await log(mine.id, { upstreamTool: "from_me" })
    await log(other.id, { tool: "ai_agent" })
    await log(other.id, {
      ok: false,
      error: "Private words",
      secret: "Bank login",
      origin: "https://bank.example",
      exit: "Home",
    })

    const { calls, text } = await read("read_other_logs")
    expect(calls).toEqual([
      {
        assistant: "ChatGPT",
        at: expect.any(String),
        tool: "execute_read",
        server: "mail",
        server_tool: "read",
        outcome: "error",
        ms: 5,
      },
    ])
    expect(text).not.toMatch(/Private|[Bb]ank|Home/)
    // Nor by whether a search for it finds something.
    expect((await read("read_other_logs", { text: "bank" })).calls).toEqual([])
  })

  it("reads one by name, a revoked one too, and refuses an unknown name", async () => {
    await allowOthers()
    const old = await createApiToken(ctx, {
      name: "Old",
      allowAllServers: true,
    })
    await log(old.id, { upstreamTool: "long_ago" })
    await log(other.id)
    await revokeApiToken(ctx, old.id)

    expect(
      (await read("read_other_logs", { assistant: "Old" })).calls,
    ).toMatchObject([{ assistant: "Old", server_tool: "long_ago" }])

    const own = await read("read_other_logs", { assistant: "Claude" })
    expect(own.result.isError).toBe(true)
    expect(own.text).toContain("read_own_log")
  })
})

describe("the server", () => {
  it("is in reach of the tokens and groups that had only some servers", async () => {
    await db().mcpServer.delete({ where: { id: logId } })
    const { id: mail } = await createServer(ctx, {
      name: "Mail",
      url: "https://mail.example.com/mcp",
      authType: "none",
    })
    const some = () => ({ allowAllServers: false, serverIds: [mail] })
    const narrow = await createApiToken(ctx, { name: "Narrow", ...some() })
    const base = await createApiToken(ctx, { name: "Base", ...some() })
    const member = await createApiToken(ctx, { name: "Member", ...some() })
    const { id: group } = await createTokenGroup(ctx, {
      name: "Few",
      baseId: base.id,
    })
    await joinTokenGroup(ctx, member.id, group)

    const id = await ensureLogServer(ctx)
    expect(await ensureLogServer(ctx)).toBe(id)

    for (const token of [narrow, base, member]) {
      expect(
        (await getApiToken(ctx, token.id))!.servers
          .map((server) => server.name)
          .sort(),
      ).toEqual(["Mail", "PCP Log"])
    }
    // The members have it from the group, not as their own.
    expect(
      await db().apiTokenServer.count({
        where: { tokenId: group, serverId: id },
      }),
    ).toBe(1)
    await log(narrow.id, { upstreamTool: "mine" })
    expect(
      (await read("read_own_log", { text: "mail" }, narrow.token)).calls,
    ).toMatchObject([{ server_tool: "mine" }])
  })

  it("stays", async () => {
    await expect(deleteServer(ctx, logId)).rejects.toThrow("always there")
  })
})
