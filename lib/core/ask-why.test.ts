import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { MAX_WHY_CHARS } from "./ask-why"
import type { VaultContext } from "./context"
import { db } from "./db"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import { getPermissionView } from "./permissions"
import { createServer } from "./servers"
import { scratchDatabase } from "./test-db"
import { describedHandle } from "./test-handles"
import { setupVault } from "./vault"
import { type OwnerAsked, forgetVoiceLink, onOwnerAsked } from "./voice/link"

// What a call is for, as an assistant says it beside the call, from the
// entry to the request the owner reads and the news their phone gets.

const PUBLIC_URL = "http://localhost:3000"
const WHY = "To invite Sam to dinner on Friday"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
let asked: OwnerAsked[]

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  const { id: serverId } = await createServer(ctx, {
    name: "Postcards",
    url: "https://postcards.example.com/mcp",
    authType: "none",
  })
  await db().mcpTool.create({
    data: {
      id: randomUUID(),
      serverId,
      plainName: "send_postcard",
      plainDescription: "Send a postcard.",
      plainInputSchema: JSON.stringify({ type: "object" }),
    },
  })
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    runCode: true,
  })
  const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  forgetVoiceLink()
  asked = []
  onOwnerAsked((event) => void asked.push(event))
})

afterEach(async () => {
  forgetVoiceLink()
  await client.close()
  await cleanup()
})

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as Array<{ text?: string }>)
    .map((part) => part.text ?? "")
    .join("")
  return { isError: result.isError === true, text }
}

async function send(to: string, why?: string) {
  return call("execute_destructive", {
    call_handle: await describedHandle(client, "postcards", "send_postcard"),
    arguments: { to },
    ...(why === undefined ? {} : { why }),
  })
}

/** Each request there is, oldest first, as the owner's page has it. */
async function requests() {
  const rows = await db().permissionRequest.findMany({
    orderBy: { createdAt: "asc" },
  })
  return Promise.all(
    rows.map(
      async ({ id }) =>
        (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))!,
    ),
  )
}

describe("why, beside a call that asks the owner", () => {
  it("is on the request and in the phone's news, apart from what PCP says, and sealed", async () => {
    const { text } = await send("Ada", ` ${WHY}\n`)
    const [view] = await requests()

    expect(view!.why).toBe(WHY)
    expect([view!.title, ...view!.lines].join("\n")).not.toContain(WHY)
    expect(text).toContain("Not done yet")
    expect(asked).toEqual([expect.objectContaining({ why: WHY })])
    expect(JSON.stringify(asked[0]!.details)).not.toContain(WHY)

    const row = await db().permissionRequest.findFirstOrThrow()
    expect(Buffer.from(row.whyCiphertext!).toString("latin1")).not.toContain(
      "invite Sam",
    )
  })

  it("asks as before without one, and never carries one over from another call", async () => {
    await send("Ada", WHY)
    await send("Grace")

    expect((await requests()).map((view) => view.why)).toEqual([WHY, null])
  })

  it("is no part of what is asked: the first words stay, and missing ones are filled in", async () => {
    await send("Ada")
    await send("Ada", WHY)
    await send("Ada", "Something else")

    expect((await requests()).map((view) => view.why)).toEqual([WHY])
  })

  it("refuses more than one short sentence before anyone is asked, on both ways in", async () => {
    const long = "x".repeat(MAX_WHY_CHARS + 1)
    const own = await call("execute_destructive", {
      tool: "memory",
      arguments: { command: "view" },
      why: long,
    })

    for (const answer of [await send("Ada", long), own]) {
      expect(answer.isError).toBe(true)
      expect(answer.text).toContain("why")
    }
    expect(await requests()).toEqual([])
  })

  it("writes out what would hide in it", async () => {
    await send("Ada", "To\u202Eevil")

    expect((await requests())[0]!.why).toBe("To\\u202Eevil")
  })

  it("goes with a proposal through one of PCP's own tools", async () => {
    const { text } = await call("execute_write", {
      tool: "propose_tool_access",
      arguments: {
        changes: [
          { server: "postcards", tools: ["send_postcard"], access: "allowed" },
        ],
      },
      why: WHY,
    })
    const views = await requests()

    expect(views, text).toHaveLength(1)
    expect(views[0]).toMatchObject({ kind: "access", why: WHY })
  })

  it("goes with what a program asks: the call it stops at, and the calls it declares", async () => {
    await call("run_destructive", {
      code: 'await pcp.sleep(5); return pcp.call("postcards", "send_postcard", { to: "Ada" })',
      why: WHY,
    })
    await call("run_destructive", {
      code: 'return pcp.call("postcards", "send_postcard", { to: "Grace" })',
      requires: [{ server: "postcards", tool: "send_postcard" }],
      why: "To thank Grace",
    })

    expect((await requests()).map(({ kind, why }) => ({ kind, why }))).toEqual([
      { kind: "call", why: WHY },
      { kind: "run", why: "To thank Grace" },
    ])
  })
})
