import { randomBytes, randomUUID } from "node:crypto"
import { editTools, toolNamed } from "./test-servers"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { createBrowserServer } from "./browser/server"
import {
  base32,
  checkCallHandle,
  fromBase32,
  makeCallHandle,
  parseCallHandle,
} from "./call-handles"
import type { VaultContext } from "./context"
import { db } from "./db"
import {
  buildGatewayServer,
  loadGatewayServers,
  type GatewayScope,
} from "./gateway"
import type { PermissionExecutor } from "./permissions"
import { appendRequestLog } from "./request-log"
import { createServer } from "./servers"
import { scratchDatabase } from "./test-db"
import { describedHandle, entryCall, listEveryTool } from "./test-handles"
import { writeToolAccess } from "./tool-access"
import { setupVault } from "./vault"

// The execute_* entries take the call_handle describe gives, never a server and a
// tool name: a tool is described before it is called, a handle goes stale
// with its schema, and arguments that cannot work never reach the owner.

vi.mock("./request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

let cleanup: () => Promise<void>
let ctx: VaultContext
let scope: GatewayScope
let serverId: string
let ran: Array<{ tool: string; args: unknown }>

const executor: PermissionExecutor = {
  callTool: async (_ctx, _server, tool, args) => {
    ran.push({ tool, args })
    return { content: [{ type: "text", text: `ran ${tool}` }] }
  },
  syncTools: async () => ({ status: "ok", message: "", toolCount: 0 }),
}

const SEND_SCHEMA = {
  type: "object",
  properties: {
    to: { type: "string" },
    copies: { type: "integer" },
    size: { enum: ["A6", "A5"] },
  },
  required: ["to"],
  additionalProperties: false,
}

const TOOLS: Array<{ name: string; schema: unknown; annotations?: unknown }> = [
  {
    name: "list_cards",
    schema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
  { name: "send_postcard", schema: SEND_SCHEMA },
  { name: "ask_postcard", schema: SEND_SCHEMA },
]

async function tokenScope(name: string): Promise<GatewayScope> {
  const { token } = await createApiToken(ctx, { name, allowAllServers: true })
  const resolved = (await resolveApiToken(token))!

  for (const tool of ["list_cards", "send_postcard"]) {
    await writeToolAccess(ctx, resolved.tokenId, serverId, tool, "allowed")
  }

  return { ...resolved, publicUrl: "http://localhost:3000" }
}

/** A gateway for a token as it is now, as each request builds one. */
async function connect(as: GatewayScope = scope): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(as, await loadGatewayServers(as), {
    executor,
  }).connect(serverSide)
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
  return client
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result = await client.callTool(entryCall(name, args))
  const text = (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("")

  return { isError: result.isError === true, text }
}

/** The handle in an answer that describes a tool. */
function handleIn(text: string): string {
  const match = /"call_handle": "(ch_[a-z0-9_]+)"/.exec(text)
  expect(match, text).not.toBeNull()
  return match![1]!
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ran = []
  vi.mocked(appendRequestLog).mockClear()
  ;({ id: serverId } = await createServer(ctx, {
    name: "Postcards",
    url: "https://postcards.example.com/mcp",
    authType: "none",
  }))

  for (const tool of TOOLS) {
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: tool.name,
        plainDescription: `${tool.name} does one thing.`,
        plainInputSchema: JSON.stringify(tool.schema),
        annotations: tool.annotations ? JSON.stringify(tool.annotations) : null,
      },
    })
  }

  scope = await tokenScope("Claude")
})

afterEach(async () => {
  await cleanup()
})

describe("base32", () => {
  it("round-trips bytes, and refuses what it did not write", () => {
    for (const length of [0, 1, 5, 10, 16, 26]) {
      const bytes = randomBytes(length)
      expect(fromBase32(base32(bytes))).toEqual(bytes)
    }

    expect(base32(Buffer.from("foobar"))).toBe("mzxw6ytboi")
    expect(fromBase32("MZXW6")).toBeNull()
    expect(fromBase32("mzxw6ytbo1")).toBeNull()
    // Bits past the last byte must be zero.
    expect(fromBase32("mzxw6ytboj")).toBeNull()
  })
})

describe("a call handle", () => {
  const target = {
    tokenId: "token-1",
    serverId: "server-1",
    toolId: randomUUID(),
    tool: "send_postcard",
    inputSchema: JSON.stringify(SEND_SCHEMA),
  }
  const dek = randomBytes(32)

  it("names no tool, and checks out for its target alone", () => {
    const handle = makeCallHandle(dek, target)

    expect(handle).toMatch(/^ch_[a-z2-7]+_[a-z2-7]+$/)
    expect(handle).not.toContain("send")
    const parsed = parseCallHandle(handle)!
    expect(parsed.toolId).toBe(target.toolId)
    expect(checkCallHandle(dek, parsed, target)).toBe("current")
    expect(
      checkCallHandle(dek, parsed, { ...target, tokenId: "token-2" }),
    ).toBe("invalid")
    expect(checkCallHandle(randomBytes(32), parsed, target)).toBe("invalid")
    // The same schema with its keys in another order is the same schema.
    expect(
      checkCallHandle(dek, parsed, {
        ...target,
        inputSchema: JSON.stringify({
          additionalProperties: false,
          required: ["to"],
          properties: SEND_SCHEMA.properties,
          type: "object",
        }),
      }),
    ).toBe("current")
    expect(
      checkCallHandle(dek, parsed, {
        ...target,
        inputSchema: JSON.stringify({ type: "object" }),
      }),
    ).toBe("stale")
  })

  it("is not parsed from a name or a broken text", () => {
    for (const text of [
      "postcards/send_postcard",
      "send_postcard",
      "ch_",
      "ch_abc",
      "ch_abc_def_ghi",
      `${makeCallHandle(dek, target)}x`,
    ]) {
      expect(parseCallHandle(text)).toBeNull()
    }
  })
})

describe("call_tool with a call handle", () => {
  it("runs the tool describe gave it for, and logs it by name", async () => {
    const client = await connect()
    const described = await call(client, "describe", {
      server: "postcards",
      tool: "send_postcard",
    })
    const handle = handleIn(described.text)
    expect(described.text.indexOf('"call_handle"')).toBeLessThan(
      described.text.indexOf('"inputSchema"'),
    )

    // Another request, as /mcp builds one each time: nothing is stored.
    const later = await connect()
    const result = await call(later, "execute_destructive", {
      call_handle: handle,
      arguments: { to: "Grace", copies: 2 },
    })

    expect(result).toEqual({ isError: false, text: "ran send_postcard" })
    expect(ran).toEqual([
      { tool: "send_postcard", args: { to: "Grace", copies: 2 } },
    ])
    expect(vi.mocked(appendRequestLog)).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "execute_destructive",
        server: "postcards",
        upstreamTool: "send_postcard",
        ok: true,
      }),
    )
  })

  it("takes no server name, and a tool name only for PCP's own tools", async () => {
    const client = await connect()
    const { tools } = await listEveryTool(client)

    for (const name of ["execute_destructive", "execute_read"]) {
      const schema = tools.find((tool) => tool.name === name)!.inputSchema
      expect(Object.keys(schema.properties ?? {})).not.toContain("server")
      // A call_handle, or one of PCP's own tools by name: one of them.
      expect(JSON.stringify(schema.allOf)).toContain(
        '{"anyOf":[{"required":["call_handle"]},{"required":["tool"]}]}',
      )
    }

    const own = await call(client, "execute_destructive", {
      tool: "send_postcard",
      arguments: { to: "Ada" },
    })
    expect(own.isError).toBe(true)
    expect(own.text).toContain(
      "PCP has no tool of its own called send_postcard",
    )
    expect(ran).toEqual([])
  })

  it("answers a stale handle with the schema as it is now and a fresh handle", async () => {
    const client = await connect()
    const old = await describedHandle(client, "postcards", "send_postcard")
    await editTools(
      ctx,
      { serverId: serverId, name: "send_postcard" },
      {
        inputSchema: JSON.stringify({
          ...SEND_SCHEMA,
          properties: { ...SEND_SCHEMA.properties, from: { type: "string" } },
          required: ["to", "from"],
        }),
      },
    )

    const later = await connect()
    const stale = await call(later, "execute_destructive", {
      call_handle: old,
      arguments: { to: "Grace" },
    })

    expect(stale.isError).toBe(true)
    expect(stale.text).toContain("The tool changed since you described it")
    expect(stale.text).toContain('"from"')
    const fresh = handleIn(stale.text)
    expect(fresh).not.toBe(old)
    expect(ran).toEqual([])

    const result = await call(later, "execute_destructive", {
      call_handle: fresh,
      arguments: { to: "Grace", from: "Ada" },
    })
    expect(result.isError, result.text).toBe(false)
    expect(ran).toHaveLength(1)
  })

  it("refuses a handle whose MAC was changed or made up", async () => {
    const client = await connect()
    const handle = await describedHandle(client, "postcards", "send_postcard")
    // One character of the MAC changed (not the last, whose low bits pad).
    const at = handle.length - 5
    const tampered = `${handle.slice(0, at)}${handle[at] === "a" ? "b" : "a"}${handle.slice(at + 1)}`
    const ref = handle.split("_")[1]!

    for (const forged of [
      tampered,
      `ch_${ref}_${"a".repeat(52)}`,
      makeCallHandle(randomBytes(32), {
        tokenId: scope.tokenId,
        serverId,
        toolId: parseCallHandle(handle)!.toolId,
        tool: "send_postcard",
        inputSchema: JSON.stringify(SEND_SCHEMA),
      }),
    ]) {
      const result = await call(client, "execute_destructive", {
        call_handle: forged,
        arguments: { to: "Grace" },
      })

      expect(result.isError).toBe(true)
      expect(result.text).toContain("not one search gave this token")
      expect(result.text).not.toContain('"inputSchema"')
    }

    expect(ran).toEqual([])
  })

  it("refuses a keep path with a list index before anything runs (#149 review 3)", async () => {
    const client = await connect()
    const handle = await describedHandle(client, "postcards", "send_postcard")

    const result = await call(client, "execute_destructive", {
      call_handle: handle,
      arguments: { to: "Grace" },
      keep: ["items[0].token"],
    })

    expect(result.isError).toBe(true)
    // The schema's pattern refuses it; keep's description says why.
    expect(result.text).toContain('"keep/0" does not match')
    expect(ran).toEqual([])
  })

  it("refuses another token's handle", async () => {
    const other = await tokenScope("Other")
    const theirs = await describedHandle(
      await connect(other),
      "postcards",
      "send_postcard",
    )

    const result = await call(await connect(), "execute_destructive", {
      call_handle: theirs,
      arguments: { to: "Grace" },
    })

    expect(result.isError).toBe(true)
    expect(result.text).toContain("not one search gave this token")
    expect(ran).toEqual([])
  })

  it("answers a name passed as a handle with the tool described, ready to call", async () => {
    const client = await connect()

    // A different addressee each time: the same card twice is held back as
    // a repeat (#115).
    for (const [name, to] of [
      ["postcards/send_postcard", "Grace"],
      ["send_postcard", "Ada"],
    ]) {
      const result = await call(client, "execute_destructive", {
        call_handle: name,
        arguments: { to },
      })

      expect(result.isError).toBe(true)
      expect(result.text).toContain("not its name")
      expect(result.text).toContain('"inputSchema"')
      expect(ran).toEqual([])

      const retried = await call(client, "execute_destructive", {
        call_handle: handleIn(result.text),
        arguments: { to },
      })
      expect(retried.isError, retried.text).toBe(false)
      ran = []
    }

    const unknown = await call(client, "execute_destructive", {
      call_handle: "postcards/burn_cards",
    })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain("search again with its ref")
    expect(unknown.text).not.toContain('call_handle":')
  })

  it("refuses a handle for a tool the token can no longer reach", async () => {
    const client = await connect()
    const handle = await describedHandle(client, "postcards", "send_postcard")

    await db().mcpTool.delete({
      where: { id: (await toolNamed(ctx, "send_postcard", serverId)).id },
    })
    const gone = await call(await connect(), "execute_destructive", {
      call_handle: handle,
      arguments: { to: "Grace" },
    })
    expect(gone.isError).toBe(true)
    expect(gone.text).toContain("can no longer reach")

    const list = await describedHandle(client, "postcards", "list_cards")
    await db().mcpServer.update({
      where: { id: serverId },
      data: { enabled: false },
    })
    const off = await call(await connect(), "execute_destructive", {
      call_handle: list,
    })
    expect(off.text).toContain("can no longer reach")

    await db().mcpServer.update({
      where: { id: serverId },
      data: { enabled: true },
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      serverId,
      "list_cards",
      "blocked",
    )
    const blocked = await call(await connect(), "execute_destructive", {
      call_handle: list,
    })
    expect(blocked.text).toContain("blocked")
    expect(ran).toEqual([])
  })

  it("checks the arguments before asking the owner, and asks nothing for ones that cannot work", async () => {
    const client = await connect()
    const handle = await describedHandle(client, "postcards", "ask_postcard")

    const wrong = await call(client, "execute_destructive", {
      call_handle: handle,
      arguments: { recipient: "Grace", copies: "two", size: "A4" },
    })

    expect(wrong.isError).toBe(true)
    expect(wrong.text).toContain("nothing was run or asked")
    expect(wrong.text).toContain('"to" is missing')
    expect(wrong.text).toContain('"copies" is string')
    expect(wrong.text).toContain('"size" is not one of')
    expect(wrong.text).toContain('"recipient" is not an argument')
    expect(wrong.text).toContain('"required"')
    expect(await db().permissionRequest.count()).toBe(0)

    const asked = await call(client, "execute_destructive", {
      call_handle: handle,
      arguments: { to: "Grace" },
    })
    expect(asked.text).toContain("Not done yet")
    expect(await db().permissionRequest.count()).toBe(1)
    expect(ran).toEqual([])
  })

  it("checks lengths, patterns and formats too, before the owner is asked", async () => {
    await editTools(
      ctx,
      { name: "ask_postcard" },
      {
        inputSchema: JSON.stringify({
          type: "object",
          properties: {
            to: { type: "string", maxLength: 5 },
            code: { type: "string", pattern: "^[A-Z]{2}$" },
            on: { type: "string", format: "date" },
          },
          required: ["to"],
          additionalProperties: false,
        }),
      },
    )
    const client = await connect()
    const handle = await describedHandle(client, "postcards", "ask_postcard")

    const wrong = await call(client, "execute_destructive", {
      call_handle: handle,
      arguments: { to: "Grace Hopper", code: "nl", on: "tomorrow" },
    })

    expect(wrong.isError).toBe(true)
    expect(wrong.text).toContain("nothing was run or asked")
    expect(wrong.text).toContain('"to" is 12 characters long')
    expect(wrong.text).toContain('"code" does not match')
    expect(wrong.text).toContain('"on" is not a valid date')
    expect(await db().permissionRequest.count()).toBe(0)
    // The log says the arguments did not fit, never what they were.
    expect(
      JSON.stringify(vi.mocked(appendRequestLog).mock.calls),
    ).not.toContain("Grace")

    const fits = await call(client, "execute_destructive", {
      call_handle: handle,
      arguments: { to: "Grace", code: "NL", on: "2026-11-01" },
    })
    expect(fits.text).toContain("Not done yet")
    expect(await db().permissionRequest.count()).toBe(1)
  })

  it("checks a family's tool by its own definition: its rules, the tabs it lists, and old names renamed", async () => {
    await createBrowserServer(ctx)
    const browser = await db().mcpServer.findFirstOrThrow({
      where: { kind: "browser" },
    })
    await writeToolAccess(
      scope.ctx,
      scope.tokenId,
      browser.id,
      "snapshot",
      "ask",
    )
    await writeToolAccess(scope.ctx, scope.tokenId, browser.id, "click", "ask")
    const client = await connect()
    const snapshot = await describedHandle(client, "browser", "snapshot")
    const click = await describedHandle(client, "browser", "click")

    // No tab: refused before anything is asked, with the token's tabs.
    const tabless = await call(client, "execute_destructive", {
      call_handle: snapshot,
      arguments: {},
    })
    expect(tabless.isError).toBe(true)
    expect(tabless.text).toContain('"tab" is missing')
    expect(tabless.text).toContain("This token has no tab open (")

    // A rule across arguments, in its own words.
    const both = await call(client, "execute_destructive", {
      call_handle: click,
      arguments: {
        tab: "t1",
        ref: "e1",
        target: { role: "button", name: "Send" },
      },
    })
    expect(both.isError).toBe(true)
    expect(both.text).toContain(
      "Give a ref, a target or a point (x and y), one of them.",
    )
    expect(await db().permissionRequest.count()).toBe(0)

    const asked = await call(client, "execute_destructive", {
      call_handle: click,
      arguments: { tab: "t1", ref: "e1" },
    })
    expect(asked.text).toContain("Not done yet")
    expect(await db().permissionRequest.count()).toBe(1)
  })

  it("runs a Read tool through execute_read, and refuses a higher tier by name before checking or asking", async () => {
    const client = await connect()
    const list = await describedHandle(client, "postcards", "list_cards")
    const send = await describedHandle(client, "postcards", "send_postcard")

    expect(await call(client, "execute_read", { call_handle: list })).toEqual({
      isError: false,
      text: "ran list_cards",
    })

    // No hints: Destructive, so neither execute_read nor execute_write
    // runs it, and the refusal comes before its (wrong) arguments are
    // checked or the owner is asked.
    for (const entry of ["execute_read", "execute_write"]) {
      const refused = await call(client, entry, {
        call_handle: send,
        arguments: { nobody: true },
      })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain("is a Destructive tool")
      expect(refused.text).toContain("execute_destructive")
    }

    expect(ran).toEqual([{ tool: "list_cards", args: {} }])
    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("search with schemas, and several searches at once", () => {
  /** The tools an answer describes, each one's JSON on a line of its own. */
  const describedIn = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith('{"'))
      .map(
        (line) =>
          JSON.parse(line) as {
            call_handle?: string
            tool: string
            run_with: string
            inputSchema: unknown
          },
      )

  /** An answer's sections, by their headings. */
  const sections = (text: string) => text.split(/\n\n(?=## Search \d+: )/)

  const editSchema = (name: string, schema: unknown) =>
    editTools(ctx, { serverId, name }, { inputSchema: JSON.stringify(schema) })

  it("gives the schema and the ref's own handle, ready to run", async () => {
    const client = await connect()
    const compact = await call(client, "search", {
      query: "send_postcard",
      limit: 1,
    })
    const found = await call(client, "search", {
      query: "send_postcard",
      limit: 1,
      schemas: true,
    })
    const [tool, ...others] = describedIn(found.text)

    // The same result line, with the description after it.
    expect(found.text.startsWith(compact.text)).toBe(true)
    expect(others).toEqual([])
    expect(tool).toMatchObject({
      tool: "send_postcard",
      run_with: "execute_destructive",
      inputSchema: SEND_SCHEMA,
    })
    expect(tool!.call_handle).toBe(
      await describedHandle(client, "postcards", "send_postcard"),
    )
    expect(ran).toEqual([])

    const bad = await call(client, "execute_destructive", {
      call_handle: tool!.call_handle,
      arguments: { recipient: "Grace" },
    })
    expect(bad.isError).toBe(true)
    expect(ran).toEqual([])

    const good = await call(client, "execute_destructive", {
      call_handle: tool!.call_handle,
      arguments: { to: "Grace" },
    })
    expect(good).toEqual({ isError: false, text: "ran send_postcard" })
  })

  it("still runs nothing by name, and gives no handle in a compact result", async () => {
    const client = await connect()

    for (const args of [
      { query: "postcard" },
      { query: "postcard", schemas: false },
      { searches: [{ query: "postcard" }] },
    ]) {
      const { text } = await call(client, "search", args)
      expect(text).toContain("tool postcards/send_postcard")
      expect(text).not.toContain("ch_")
      expect(text).not.toContain("inputSchema")
    }

    // Also after its schema was given: only the handle runs it.
    await call(client, "search", { query: "postcard", schemas: true })

    for (const args of [
      { call_handle: "postcards/send_postcard" },
      { call_handle: "send_postcard" },
      { tool: "postcards/send_postcard" },
      { tool: "send_postcard" },
    ]) {
      const result = await call(client, "execute_destructive", {
        ...args,
        arguments: { to: "Grace" },
      })
      expect(result.isError, JSON.stringify(args)).toBe(true)
    }

    expect(ran).toEqual([])
  })

  it("gives a handle that goes stale with its schema, for its token alone", async () => {
    const { text } = await call(await connect(), "search", {
      searches: [{ query: "send_postcard", limit: 1, schemas: true }],
    })
    const handle = describedIn(text)[0]!.call_handle

    const other = await call(
      await connect(await tokenScope("Other")),
      "execute_destructive",
      { call_handle: handle, arguments: { to: "Grace" } },
    )
    expect(other.text).toContain("not one search gave this token")

    await editSchema("send_postcard", { ...SEND_SCHEMA, required: ["size"] })
    const stale = await call(await connect(), "execute_destructive", {
      call_handle: handle,
      arguments: { to: "Grace" },
    })
    expect(stale.isError).toBe(true)
    expect(stale.text).toContain("The tool changed since you described it")
    expect(ran).toEqual([])
  })

  it("answers each search as on its own, with its own limit and schemas", async () => {
    const client = await connect()
    const searches = [
      { query: "postcard", limit: 2, schemas: true },
      { query: "postcard", limit: 1 },
      { query: "list cards", server: "postcards" },
      { ref: "postcards/list_cards" },
      { query: "cards", server: "nowhere" },
      { query: "check_permission", kind: "pcp", limit: 1, schemas: true },
    ]
    const { text, isError } = await call(client, "search", { searches })
    const parts = sections(text)

    expect(isError).toBe(false)
    expect(parts).toHaveLength(searches.length)

    for (const [index, search] of searches.entries()) {
      const alone = await call(client, "search", search)
      const [heading, ...rest] = parts[index]!.split("\n")

      expect(heading).toContain(`## Search ${index + 1}: `)
      expect(heading).toContain(
        JSON.stringify("ref" in search ? search.ref : search.query),
      )

      if ("ref" in search) {
        // The same tool, on one line.
        expect(rest).toHaveLength(1)
        expect(JSON.parse(rest[0]!)).toEqual(JSON.parse(alone.text))
      } else {
        expect(rest.join("\n")).toBe(
          alone.isError ? `Refused: ${alone.text}` : alone.text,
        )
      }
    }

    expect(parts.map((part) => describedIn(part).length)).toEqual([
      2, 0, 0, 1, 0, 1,
    ])
    // One of PCP's own tools is described too, run by name as ever.
    expect(describedIn(parts[5]!)[0]).toMatchObject({
      tool: "check_permission",
      run_with: "execute_read",
    })
    expect(describedIn(parts[5]!)[0]).not.toHaveProperty("call_handle")
    expect(ran).toEqual([])
  })

  it("describes a tool two searches found once, and never a blocked one", async () => {
    await writeToolAccess(
      ctx,
      scope.tokenId,
      serverId,
      "ask_postcard",
      "blocked",
    )
    const { text } = await call(await connect(), "search", {
      searches: [
        { query: "send_postcard", limit: 1, schemas: true },
        { query: "postcard", kind: "tool", schemas: true },
      ],
    })

    expect(
      describedIn(text).filter((tool) => tool.tool === "send_postcard"),
    ).toHaveLength(1)
    expect(text).toContain("postcards/send_postcard: described under search 1.")
    expect(text).not.toContain("ask_postcard")
  })

  it("names what is too long to describe instead of cutting it", async () => {
    const long = (chars: number) => ({
      ...SEND_SCHEMA,
      properties: {
        ...SEND_SCHEMA.properties,
        note: { type: "string", description: "x".repeat(chars) },
      },
    })
    await editSchema("send_postcard", long(30_000))
    const client = await connect()
    const { text } = await call(client, "search", {
      query: "postcard",
      kind: "tool",
      schemas: true,
    })

    expect(describedIn(text).map((tool) => tool.tool)).not.toContain(
      "send_postcard",
    )
    expect(describedIn(text).map((tool) => tool.tool)).toContain("ask_postcard")
    expect(text).toMatch(/Not described here[^\n]*: postcards\/send_postcard\./)
    // Its ref gives it whole.
    await expect(
      describedHandle(client, "postcards", "send_postcard"),
    ).resolves.toMatch(/^ch_/)
  })

  it("keeps the whole answer bounded, each search's best tools first", async () => {
    for (let index = 0; index < 12; index++) {
      await db().mcpTool.create({
        data: {
          id: randomUUID(),
          serverId,
          plainName: `stamp_${index}`,
          plainDescription: "Print a stamp.",
          plainInputSchema: JSON.stringify({
            type: "object",
            properties: {
              text: { type: "string", description: "y".repeat(10_200) },
            },
          }),
        },
      })
    }

    const client = await connect()
    const { text } = await call(client, "search", {
      searches: [
        { query: "stamp", limit: 12, schemas: true },
        { query: "send_postcard", limit: 1, schemas: true },
        // Six refs of over 10,000 characters: only the first ones fit.
        ...Array.from({ length: 6 }, (_, index) => ({
          ref: `postcards/stamp_${index}`,
        })),
      ],
    })
    const parts = sections(text)

    expect(text.length).toBeLessThanOrEqual(40_000)
    expect(parts).toHaveLength(8)
    expect(parts[0]).toContain("Not described here")
    expect(describedIn(parts[1]!)).toHaveLength(1)
    expect(parts[7]).toContain("Left out: this call's answer is full")

    // On its own, the first describes what fits and names every other one.
    const alone = (
      await call(client, "search", { query: "stamp", limit: 12, schemas: true })
    ).text
    const described = describedIn(alone).map((tool) => tool.tool)
    const named = /Not described here[^\n]*/.exec(alone)![0]

    expect(alone.length).toBeLessThanOrEqual(40_000)
    expect(described.length).toBeGreaterThan(2)

    for (let index = 0; index < 12; index++) {
      expect(described.includes(`stamp_${index}`)).toBe(
        !new RegExp(`postcards/stamp_${index}\\b`).test(named),
      )
    }
  })

  it("leaves out a ref's outputSchema where several do not fit, and names it", async () => {
    const outputSchema = JSON.stringify({
      type: "object",
      properties: { card: { type: "string", description: "z".repeat(18_000) } },
    })

    for (const name of ["list_cards", "send_postcard", "ask_postcard"]) {
      await editTools(ctx, { serverId, name }, { outputSchema })
    }

    const client = await connect()
    const { text } = await call(client, "search", {
      searches: ["list_cards", "send_postcard", "ask_postcard"].map((name) => ({
        ref: `postcards/${name}`,
      })),
    })
    const parts = sections(text)

    expect(text.length).toBeLessThanOrEqual(40_000)
    // The first two have room for theirs; every one can be run.
    expect(parts.map((part) => part.includes("zzz"))).toEqual([
      true,
      true,
      false,
    ])
    expect(parts.map((part) => part.includes("Left out for length"))).toEqual([
      false,
      false,
      true,
    ])
    expect(describedIn(parts[2]!)[0]).toMatchObject({
      call_handle: await describedHandle(client, "postcards", "ask_postcard"),
      inputSchema: SEND_SCHEMA,
    })
  })

  it("refuses arguments that do not go together", async () => {
    const client = await connect()

    for (const args of [
      { query: "a", searches: [{ query: "b" }] },
      { schemas: true, searches: [{ query: "b" }] },
      { ref: "postcards/list_cards", schemas: true },
      { schemas: true },
      { searches: [] },
      { searches: [{}] },
      { searches: [{ limit: 3 }] },
      { searches: [{ query: "a", ref: "postcards/list_cards" }] },
      { searches: [{ ref: "postcards/list_cards", limit: 1 }] },
      { searches: Array.from({ length: 9 }, () => ({ query: "a" })) },
    ]) {
      const result = await call(client, "search", args)
      expect(result.isError, JSON.stringify(args)).toBe(true)
    }
  })
})
