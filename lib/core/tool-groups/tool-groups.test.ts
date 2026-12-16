import { randomUUID } from "node:crypto"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { exportVault, readExport, restoreExport } from "../backup"
import { cloneServer } from "../definitions"
import { createApiToken, resolveApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import {
  buildGatewayServer,
  loadGatewayServers,
  type GatewayScope,
} from "../gateway"
import {
  checkPermission,
  checkPermissions,
  decidePermission,
  listPendingRequests,
  getPermissionView,
  type PermissionExecutor,
} from "../permissions"
import { appendRequestLog } from "../request-log"
import { createServer } from "../servers"
import { scratchDatabase } from "../test-db"
import { entryCall, withCallHandle } from "../test-handles"
import {
  effectiveAccess,
  copyTokenAccess,
  loadToolAccess,
  writeToolAccess,
} from "../tool-access"
import { setupVault, unlockOwnerVault } from "../vault"

import {
  applyToolGroupsChange,
  saveOwnerGrouping,
  showToolGroupsChange,
} from "./admin"
import {
  loadGroupLevels,
  readGrouping,
  saveGrouping,
  setGroupLevelShared,
  writeGroupLevel,
} from "./rows"
import { scriptRunner } from "./run"

// Two groups made one per value at most, so the bound is reached in a test.
vi.mock("./limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./limits")>()),
  MAX_VALUE_GROUPS_PER_GROUPING: 2,
}))

vi.mock("../request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

// A tool whose level depends on who a postcard goes to (#232): the groups,
// their levels for a token, and what a call meets.

let cleanup: () => Promise<void>
let ctx: VaultContext
let scope: GatewayScope
let client: Client
let serverId: string
let tokenId: string
let ran: Array<{ tool: string; args: Record<string, unknown> }>

const PUBLIC_URL = "http://localhost:3000"

const executor: PermissionExecutor = {
  callTool: async (_ctx, _server, tool, args) => {
    ran.push({ tool, args })

    if (tool === "whois") {
      return {
        content: [{ type: "text", text: `Person ${String(args.name)}` }],
      }
    }

    return { content: [{ type: "text", text: `ran ${tool}` }] }
  },
  syncTools: async () => ({ status: "ok", message: "", toolCount: 0 }),
}

const GROUPING = {
  argument: "/to",
  canonical: "return args.trim().toLowerCase()",
  label: 'return "Person " + args',
  calls: [] as string[],
}

async function connect() {
  ;({ id: serverId } = await createServer(ctx, {
    name: "Postcards",
    url: "https://postcards.example.com/mcp",
    authType: "none",
  }))

  for (const [name, annotations] of [
    ["send_postcard", { readOnlyHint: false, destructiveHint: false }],
    ["whois", { readOnlyHint: true }],
  ] as const) {
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: name,
        plainDescription: `${name} does one thing.`,
        plainInputSchema: JSON.stringify({
          type: "object",
          properties: { to: { type: "string" }, name: { type: "string" } },
        }),
        annotations: JSON.stringify(annotations),
      },
    })
  }

  ;({ id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  }).then(async (made) => {
    scope = {
      ...(await resolveApiToken(made.token))!,
      publicUrl: PUBLIC_URL,
    }
    return made
  }))
  await writeToolAccess(ctx, tokenId, serverId, "send_postcard", "ask")
  await writeToolAccess(ctx, tokenId, serverId, "whois", "allowed")
}

async function reconnect() {
  await client?.close()
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope), {
    executor,
  }).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
}

async function send(to: string) {
  const result = await client.callTool(
    entryCall(
      "execute_write",
      await withCallHandle(client, {
        server: "postcards",
        tool: "send_postcard",
        arguments: { to },
      }),
    ),
  )
  return (result.content as Array<{ text?: string }>)
    .map((part) => part.text ?? "")
    .join("")
}

async function sendAs(gateway: Client, to: string) {
  const result = await gateway.callTool(
    entryCall(
      "execute_write",
      await withCallHandle(gateway, {
        server: "postcards",
        tool: "send_postcard",
        arguments: { to },
      }),
    ),
  )
  return (result.content as Array<{ text?: string }>)
    .map((part) => part.text ?? "")
    .join("")
}

async function groups() {
  const grouping = (await readGrouping(ctx, serverId, "send_postcard"))!
  return Object.fromEntries(grouping.groups.map((g) => [g.name, g.id]))
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ran = []
  vi.mocked(appendRequestLog).mockClear()
  await connect()
})

afterEach(async () => {
  await client?.close()
  await cleanup()
})

describe("a tool's groups", () => {
  it("canonicalises the owner's typed values and names them by the label program", async () => {
    const saved = await saveOwnerGrouping(
      ctx,
      serverId,
      "send_postcard",
      {
        ...GROUPING,
        groups: [
          { name: "Family", keep: [], add: ["  MOM ", "Dad"] },
          { name: "Work", keep: [], add: [] },
        ],
      },
      { ctx, publicUrl: PUBLIC_URL, executor },
    )

    expect(saved.groups[0]!.values).toEqual([
      { id: "mom", label: "Person mom" },
      { id: "dad", label: "Person dad" },
    ])
  })

  it("refuses a typed value the program makes no id of, by name", async () => {
    await expect(
      saveOwnerGrouping(
        ctx,
        serverId,
        "send_postcard",
        {
          ...GROUPING,
          canonical: "throw new Error('no')",
          groups: [{ name: "Family", keep: [], add: ["Mom"] }],
        },
        { ctx, publicUrl: PUBLIC_URL, executor },
      ),
    ).rejects.toThrow(/made no id of "Mom"/)
  })

  it("lets a program call a listed Read tool of its server, and no other", async () => {
    const run = scriptRunner({ ctx, publicUrl: PUBLIC_URL, executor })
    const grouping = {
      serverId,
      canonical: 'return await pcp.call("postcards", "whois", { name: args })',
      label: "return args",
      calls: ["whois"],
    }

    expect(await run(grouping, "canonical", "bob")).toBe("Person bob")
    expect(ran.map((r) => r.tool)).toEqual(["whois"])

    // Not listed, a Write tool, or another server: the program fails.
    expect(await run({ ...grouping, calls: [] }, "canonical", "bob")).toBeNull()
    expect(
      await run(
        {
          ...grouping,
          canonical:
            'return await pcp.call("postcards", "send_postcard", { to: args })',
          calls: ["send_postcard"],
        },
        "canonical",
        "bob",
      ),
    ).toBeNull()
    expect(
      await run(
        {
          ...grouping,
          canonical: 'return await pcp.call("other", "whois", { name: args })',
        },
        "canonical",
        "bob",
      ),
    ).toBeNull()
    expect(ran).toHaveLength(1)
  })

  it("keeps the id exactly as the program returned it", async () => {
    const run = scriptRunner({ ctx, publicUrl: PUBLIC_URL, executor })
    const grouping = {
      serverId,
      canonical: 'return args + " "',
      label: "return args",
      calls: [],
    }

    expect(await run(grouping, "canonical", "mom")).toBe("mom ")
  })

  it("refuses a grouping by an argument that is not text or a number", async () => {
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId,
        plainName: "send_many",
        plainDescription: "send_many does one thing.",
        plainInputSchema: JSON.stringify({
          type: "object",
          properties: {
            to: { type: "array", items: { type: "string" } },
            who: { type: "object", properties: { a: { type: "string" } } },
            n: { type: "integer" },
          },
        }),
        annotations: JSON.stringify({ readOnlyHint: false }),
      },
    })
    const input = { ...GROUPING, groups: [] }

    for (const argument of ["/to", "/to/0", "/who"]) {
      await expect(
        saveGrouping(ctx, serverId, "send_many", { ...input, argument }),
      ).rejects.toThrow(/not text or a number/)
    }
    await saveGrouping(ctx, serverId, "send_many", {
      ...input,
      argument: "/who/a",
    })
    await saveGrouping(ctx, serverId, "send_many", { ...input, argument: "/n" })
  })

  it("refuses a program that does not compile or a call to an unknown tool", async () => {
    await expect(
      saveGrouping(ctx, serverId, "send_postcard", {
        ...GROUPING,
        canonical: "return (",
        groups: [],
      }),
    ).rejects.toThrow(/does not compile/)
    await expect(
      saveGrouping(ctx, serverId, "send_postcard", {
        ...GROUPING,
        calls: ["nothing"],
        groups: [],
      }),
    ).rejects.toThrow()
  })

  it("keeps a group's levels when the grouping is saved again by id", async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      groups: [{ name: "Family", values: [{ id: "mom" }] }],
    })
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "allowed")
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      groups: [
        { id: Family!, name: "Kin", values: [{ id: "mom" }, { id: "dad" }] },
      ],
    })
    expect((await loadGroupLevels(ctx, tokenId)).own.get(Family!)).toBe(
      "allowed",
    )
  })
})

describe("a call of a grouped tool", () => {
  beforeEach(async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      groups: [
        { name: "Family", values: [{ id: "mom", label: "Mom" }] },
        { name: "Strangers", values: [{ id: "spammer" }] },
      ],
    })
    await reconnect()
  })

  it("follows the tool's level while no group has one", async () => {
    expect(await send("Mom")).toMatch(/Not done yet|permission/i)
    expect(ran).toEqual([])
  })

  it("runs unasked for a member of an Allowed group on an Ask tool, and asks for anyone else", async () => {
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "allowed")
    await reconnect()

    expect(await send(" MOM")).toContain("ran send_postcard")
    expect(await send("Eve")).toMatch(/Not done yet|permission/i)
    expect(ran.map((r) => r.tool)).toEqual(["send_postcard"])
  })

  it("refuses a Blocked group's member before anything asks or runs", async () => {
    const { Strangers } = await groups()
    await writeGroupLevel(ctx, tokenId, Strangers!, "blocked")
    await reconnect()

    expect(await send("Spammer")).toContain("blocked")
    expect(ran).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("asks for a member of an Ask group on an Allowed tool, and offers Always allow and Block for the group", async () => {
    await writeToolAccess(ctx, tokenId, serverId, "send_postcard", "allowed")
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "ask")
    await reconnect()

    expect(await send("mom")).toMatch(/Not done yet|permission/i)
    const {
      requests: [pending],
    } = await listPendingRequests(ctx, PUBLIC_URL)
    const view = (await getPermissionView(ctx, pending!.id, {
      publicUrl: PUBLIC_URL,
    }))!
    const offered = view.decisions.map((d) => d.value)

    expect(offered).toContain("always")
    expect(offered).toContain("block")
    expect(offered).not.toContain("allow_for")
    const refused = await decidePermission(
      ctx,
      pending!.id,
      "allow_for",
      { publicUrl: PUBLIC_URL, tokenId, minutes: 60 },
      executor,
    )
    expect(JSON.stringify(refused)).toContain("not one of the answers")
    expect(ran).toEqual([])

    // Always allow writes the group's level for the token, not the tool's.
    await decidePermission(
      ctx,
      pending!.id,
      "always",
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
    expect((await loadGroupLevels(ctx, tokenId)).own.get(Family!)).toBe(
      "allowed",
    )
    expect(
      effectiveAccess(
        await loadToolAccess(ctx, tokenId),
        serverId,
        "send_postcard",
      ),
    ).toBe("allowed")
  })

  it("settles another waiting request for a member of the group once the owner always allows it", async () => {
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "ask")
    await writeToolAccess(ctx, tokenId, serverId, "send_postcard", "allowed")
    await reconnect()
    await send("mom")
    await send("MOM ")
    const waiting = await listPendingRequests(ctx, PUBLIC_URL)
    expect(waiting.total).toBe(2)

    await decidePermission(
      ctx,
      waiting.requests[0]!.id,
      "always",
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
    expect((await listPendingRequests(ctx, PUBLIC_URL)).total).toBe(0)
    expect(ran.map((r) => r.args.to).sort()).toEqual(["MOM ", "mom"])
  })

  it("tells an assistant nothing of the groups, in any text it reads", async () => {
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "ask")
    await writeToolAccess(ctx, tokenId, serverId, "send_postcard", "allowed")
    await reconnect()
    const first = await send("mom")
    const {
      requests: [pending],
    } = await listPendingRequests(ctx, PUBLIC_URL)
    const check = await checkPermission(scope, pending!.id, { waitMs: 0 })
    const checked = await checkPermissions(scope, [pending!.id], { waitMs: 0 })
    const texts = [first, JSON.stringify(check), JSON.stringify(checked)]
    expect(texts[1]).toContain("Still waiting")

    for (const text of texts) {
      expect(text).not.toMatch(/Family|Person mom|\bmom\b.*group|in the group/)
    }
    // The owner still reads it.
    const view = await getPermissionView(ctx, pending!.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(view!.lines.join("\n")).toContain("Family")
  })

  it("applies the strictest group level when the program fails, and says it could not read the value", async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      canonical:
        'if (args.startsWith("boom")) { throw new Error("no") } return args.trim().toLowerCase()',
      groups: [
        { name: "Family", values: [{ id: "mom" }] },
        { name: "Strangers", values: [{ id: "spammer" }] },
      ],
    })
    const { Family, Strangers } = await groups()
    await writeToolAccess(ctx, tokenId, serverId, "send_postcard", "allowed")

    // No group has a level: the tool's own, allowed.
    await reconnect()
    expect(await send("boom")).toContain("ran send_postcard")

    // An Ask group: asked, with nothing for the groups to answer.
    await writeGroupLevel(ctx, tokenId, Family!, "ask")
    await reconnect()
    const asked = await send("boom2")
    expect(asked).toMatch(/Not done yet/)
    expect(asked).not.toMatch(/Family|Strangers/)
    const {
      requests: [pending],
    } = await listPendingRequests(ctx, PUBLIC_URL)
    const view = (await getPermissionView(ctx, pending!.id, {
      publicUrl: PUBLIC_URL,
    }))!
    expect(view.lines.join("\n")).toContain("could not be read for grouping")
    expect(view.decisions.map((d) => d.value).sort()).toEqual([
      "allow_once",
      "decline",
    ])

    // A Block group: refused outright.
    await writeGroupLevel(ctx, tokenId, Strangers!, "blocked")
    await reconnect()
    const before = ran.length
    expect(await send("boom3")).toContain("blocked")
    expect(ran).toHaveLength(before)
  })

  it("blocks only the group that asked, never one that allowed the call", async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      groups: [
        { name: "Family", values: [{ id: "mom" }] },
        { name: "Friends", values: [{ id: "mom" }] },
      ],
    })
    const { Family, Friends } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "allowed")
    await writeGroupLevel(ctx, tokenId, Friends!, "ask")
    await reconnect()
    await send("mom")
    const {
      requests: [pending],
    } = await listPendingRequests(ctx, PUBLIC_URL)
    await decidePermission(
      ctx,
      pending!.id,
      "block",
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
    const levels = await loadGroupLevels(ctx, tokenId)

    expect(levels.own.get(Friends!)).toBe("blocked")
    expect(levels.own.get(Family!)).toBe("allowed")
  })

  it("answers a Block on a group's ask by blocking the group, not the tool", async () => {
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "ask")
    await reconnect()
    await send("mom")
    const {
      requests: [pending],
    } = await listPendingRequests(ctx, PUBLIC_URL)

    await decidePermission(
      ctx,
      pending!.id,
      "block",
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
    expect((await loadGroupLevels(ctx, tokenId)).own.get(Family!)).toBe(
      "blocked",
    )
    expect(
      effectiveAccess(
        await loadToolAccess(ctx, tokenId),
        serverId,
        "send_postcard",
      ),
    ).toBe("ask")
  })

  it("takes the level for all tokens when the token has none of its own", async () => {
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "allowed")
    await setGroupLevelShared(ctx, tokenId, Family!, true)
    await reconnect()
    expect(await send("mom")).toContain("ran send_postcard")
  })

  it("keeps the request log free of values, labels and group names", async () => {
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "allowed")
    await reconnect()
    await send("mom")

    const lines = vi.mocked(appendRequestLog).mock.calls
    expect(lines.length).toBeGreaterThan(0)
    expect(JSON.stringify(lines)).not.toMatch(/Family|Mom|mom/)
  })
})

describe("one group per value", () => {
  beforeEach(async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      perValue: true,
      groups: [],
    })
    await reconnect()
  })

  async function pending() {
    return (await listPendingRequests(ctx, PUBLIC_URL)).requests
  }

  async function view(id: string) {
    return (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))!
  }

  function answer(id: string, decision: "always_value" | "block_value") {
    return decidePermission(
      ctx,
      id,
      decision,
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
  }

  it("asks about a value no group decides, offering it alone first and the tool's answers after", async () => {
    const asked = await send("Eve")
    expect(asked).toMatch(/Not done yet/)
    const [request] = await pending()
    const shown = await view(request!.id)

    expect(shown.decisions.map((d) => d.value)).toEqual([
      "always_value",
      "block_value",
      "allow_once",
      "allow_for",
      "always",
      "block",
      "decline",
    ])
    expect(shown.decisions[0]!.label).toBe("Always allow for Person eve")
    expect(shown.decisions[1]!.label).toBe("Block Person eve")
    expect(shown.lines.join("\n")).toContain("Person eve (eve)")

    // An assistant reads nothing of the value's group or name.
    const check = await checkPermission(scope, request!.id, { waitMs: 0 })
    for (const text of [asked, JSON.stringify(check)]) {
      expect(text).not.toMatch(/Person|per value|group/i)
    }
  })

  it("makes a group of the value on Always allow, for that token only, and runs the call", async () => {
    await send("Eve")
    const [request] = await pending()
    await answer(request!.id, "always_value")

    const grouping = (await readGrouping(ctx, serverId, "send_postcard"))!
    expect(
      grouping.groups.map((g) => [g.name, g.values, g.valueGroup]),
    ).toEqual([["Person eve", [{ id: "eve", label: "Person eve" }], true]])
    const group = grouping.groups[0]!.id
    expect((await loadGroupLevels(ctx, tokenId)).own.get(group)).toBe("allowed")
    expect(await db().vaultToolGroupAccess.count()).toBe(0)
    // The tool's own level is as it was.
    expect(
      effectiveAccess(
        await loadToolAccess(ctx, tokenId),
        serverId,
        "send_postcard",
      ),
    ).toBe("ask")
    expect(ran.map((r) => r.args.to)).toEqual(["Eve"])

    // That person from now on; anyone else still asks.
    await reconnect()
    expect(await send(" EVE")).toContain("ran send_postcard")
    expect(await send("bob")).toMatch(/Not done yet/)

    // Another token is asked about the same person, and its yes sets its own
    // level on that group rather than making another.
    const other = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
    })
    await writeToolAccess(ctx, other.id, serverId, "send_postcard", "ask")
    const otherScope = {
      ...(await resolveApiToken(other.token))!,
      publicUrl: PUBLIC_URL,
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(otherScope, await loadGatewayServers(otherScope), {
      executor,
    }).connect(serverSide)
    const otherClient = new Client({ name: "other", version: "1.0.0" })
    await otherClient.connect(clientSide)
    expect(await sendAs(otherClient, "eve")).toMatch(/Not done yet/)
    const theirs = (await pending()).find((r) => r.tokenName === "Other")!
    await decidePermission(
      ctx,
      theirs.id,
      "always_value",
      { publicUrl: PUBLIC_URL, tokenId: other.id },
      executor,
    )
    await otherClient.close()
    expect(
      (await readGrouping(ctx, serverId, "send_postcard"))!.groups.map(
        (g) => g.id,
      ),
    ).toEqual([group])
    expect((await loadGroupLevels(ctx, other.id)).own.get(group)).toBe(
      "allowed",
    )
  })

  it("blocks the value alone on Block, never the tool, and runs nothing", async () => {
    await send("spammer")
    const [request] = await pending()
    const outcome = await answer(request!.id, "block_value")

    expect(JSON.stringify(outcome)).not.toMatch(/Person|spammer/)
    expect(ran).toEqual([])
    const grouping = (await readGrouping(ctx, serverId, "send_postcard"))!
    const group = grouping.groups[0]!
    expect(group.values.map((v) => v.id)).toEqual(["spammer"])
    expect((await loadGroupLevels(ctx, tokenId)).own.get(group.id)).toBe(
      "blocked",
    )
    expect(
      effectiveAccess(
        await loadToolAccess(ctx, tokenId),
        serverId,
        "send_postcard",
      ),
    ).toBe("ask")

    await reconnect()
    expect(await send("Spammer")).toContain("blocked")
    expect(await send("eve")).toMatch(/Not done yet/)
  })

  it("sets the level of a group that holds the value already, but has none for the token", async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      perValue: true,
      groups: [{ name: "Mother", values: [{ id: "mom", label: "Mom" }] }],
    })
    await reconnect()
    await send("mom")
    const [request] = await pending()
    expect((await view(request!.id)).decisions[0]!.label).toBe(
      "Always allow for Mom",
    )
    await answer(request!.id, "always_value")
    const { Mother } = await groups()

    expect(Object.keys(await groups())).toEqual(["Mother"])
    expect((await loadGroupLevels(ctx, tokenId)).own.get(Mother!)).toBe(
      "allowed",
    )
  })

  it("asks about a value in a per-value group set to Ask as a group's ask", async () => {
    await send("eve")
    await answer((await pending())[0]!.id, "always_value")
    const { "Person eve": eve } = await groups()
    await writeGroupLevel(ctx, tokenId, eve!, "ask")
    await reconnect()
    // Another spelling: the same call again would be a repeat (calls/guard.ts).
    await send("Eve ")
    const shown = await view((await pending())[0]!.id)

    expect(shown.decisions.map((d) => d.value)).toEqual([
      "allow_once",
      "always",
      "block",
      "decline",
    ])
    expect(shown.decisions[1]!.label).toBe("Always allow for Person eve")
  })

  it("settles the token's other waiting calls to that value once it is always allowed", async () => {
    await send("eve")
    await send(" EVE ")
    await send("bob")
    const waiting = await pending()
    expect(waiting).toHaveLength(3)
    const eve = (
      await Promise.all(
        waiting.map(async (r) => ({ r, lines: (await view(r.id)).lines })),
      )
    ).find(({ lines }) => lines.join("\n").includes("(eve)"))!.r

    await answer(eve.id, "always_value")
    const left = await pending()

    expect(left).toHaveLength(1)
    expect(ran.map((r) => r.args.to).sort()).toEqual([" EVE ", "eve"])
    expect((await view(left[0]!.id)).lines.join("\n")).toContain("(bob)")
  })

  it("stops offering the value alone at the bound, and says why on the owner's page", async () => {
    for (const to of ["ann", "bea"]) {
      await send(to)
      await answer((await pending())[0]!.id, "always_value")
    }
    await reconnect()
    await send("cat")
    const [request] = await pending()
    const shown = await view(request!.id)

    expect(shown.decisions.map((d) => d.value)).toEqual([
      "allow_once",
      "allow_for",
      "always",
      "block",
      "decline",
    ])
    expect(shown.lines.join("\n")).toContain("the most it keeps")
    expect(shown.ownerOnly.join("\n")).toContain("the most it keeps")
    const refused = await answer(request!.id, "always_value")
    expect(JSON.stringify(refused)).toContain("not one of the answers")
    expect(Object.keys(await groups())).toEqual(["Person ann", "Person bea"])

    // A value that has its group already is still answered for alone, and
    // the owner's own groups do not count against the bound.
    await saveOwnerGrouping(
      ctx,
      serverId,
      "send_postcard",
      {
        ...GROUPING,
        perValue: true,
        groups: [
          ...(await readGrouping(ctx, serverId, "send_postcard"))!.groups.map(
            (g) => ({
              id: g.id,
              name: g.name,
              keep: g.values.map((v) => v.id),
              add: [],
            }),
          ),
          { name: "Friends", keep: [], add: ["dan"] },
        ],
      },
      { ctx, publicUrl: PUBLIC_URL, executor },
    )
    const saved = (await readGrouping(ctx, serverId, "send_postcard"))!
    expect(saved.groups.map((g) => [g.name, g.valueGroup === true])).toEqual([
      ["Person ann", true],
      ["Person bea", true],
      ["Friends", false],
    ])
    await writeGroupLevel(ctx, tokenId, saved.groups[0]!.id, "ask")
    await reconnect()
    await send("ANN")
    const again = (await pending()).find((r) => r.id !== request!.id)!
    // Ann's group asks now: a group's ask.
    expect((await view(again.id)).decisions.map((d) => d.value)).toContain(
      "always",
    )
  })

  it("is said to an assistant only as a level that depends on the arguments", async () => {
    const described = await client.callTool(
      entryCall("search", { ref: "postcards/send_postcard" }),
    )
    const text = JSON.stringify(described.content)
    expect(text).toContain("access_depends_on_arguments")
    expect(text).not.toMatch(/per.?value/i)
  })
})

describe("a proposal of groups", () => {
  const proposed = {
    ...GROUPING,
    groups: [{ name: "Family", values: ["mom"] }],
  }

  async function propose() {
    const { proposeToolGroups } = await import("./admin")
    return proposeToolGroups(
      ctx,
      { id: serverId, name: "Postcards" },
      "send_postcard",
      proposed,
    )
  }

  it("is shown in full and written as shown, with no level", async () => {
    const ask = await propose()
    const shown = await showToolGroupsChange(ctx, ask)

    expect(JSON.stringify(shown.proposed)).toContain("Family")
    expect(JSON.stringify(shown.proposed)).toContain("mom")
    await applyToolGroupsChange(ctx, ask, {
      ctx,
      publicUrl: PUBLIC_URL,
      executor,
    })

    const grouping = (await readGrouping(ctx, serverId, "send_postcard"))!
    expect(grouping.argument).toBe("/to")
    expect(grouping.canonical).toBe(GROUPING.canonical)
    expect(grouping.label).toBe(GROUPING.label)
    expect(grouping.calls).toEqual([])
    expect(
      grouping.groups.map((g) => [g.name, g.values.map((v) => v.id)]),
    ).toEqual([["Family", ["mom"]]])
    expect(await db().apiTokenToolGroupAccess.count()).toBe(0)
    expect(await db().vaultToolGroupAccess.count()).toBe(0)
  })

  it("writes nothing once the grouping moved since the owner was shown it", async () => {
    const ask = await propose()
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      groups: [{ name: "Other", values: [{ id: "x" }] }],
    })

    await expect(
      applyToolGroupsChange(ctx, ask, { ctx, publicUrl: PUBLIC_URL, executor }),
    ).rejects.toThrow()
    expect(
      (await readGrouping(ctx, serverId, "send_postcard"))!.groups[0]!.name,
    ).toBe("Other")
  })

  it("is asked through propose_tool_groups as a request that sets no level", async () => {
    await reconnect()
    const result = await client.callTool(
      entryCall("propose_tool_groups", {
        server: "postcards",
        tool: "send_postcard",
        ...proposed,
      }),
    )
    const text = JSON.stringify(result.content)

    expect(result.isError, text).not.toBe(true)
    expect(text).toContain("Not done yet")
    const row = await db().permissionRequest.findFirstOrThrow()
    expect(row.kind).toBe("tool_groups_change")
    expect(await db().toolGrouping.count()).toBe(0)
  })

  it("takes per_value from propose_tool_groups, shows it, and saves it as shown", async () => {
    await reconnect()
    const result = await client.callTool(
      entryCall("propose_tool_groups", {
        server: "postcards",
        tool: "send_postcard",
        ...proposed,
        per_value: true,
      }),
    )
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
    const row = await db().permissionRequest.findFirstOrThrow()
    const shown = (await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    }))!

    expect(shown.toolGroups!.proposed.perValue).toBe(true)
    expect(shown.lines.join("\n")).toContain(
      "It asks about each value separately",
    )
    await decidePermission(
      ctx,
      row.id,
      "allow_once",
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
    const grouping = (await readGrouping(ctx, serverId, "send_postcard"))!
    expect(grouping.perValue).toBe(true)
    expect(await db().apiTokenToolGroupAccess.count()).toBe(0)
  })

  it("leaves per_value off when a proposal does not name it", async () => {
    await applyToolGroupsChange(ctx, await propose(), {
      ctx,
      publicUrl: PUBLIC_URL,
      executor,
    })
    expect((await readGrouping(ctx, serverId, "send_postcard"))!.perValue).toBe(
      false,
    )
  })

  it("keeps the groups the owner's answers made, unshown, when it is saved", async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      perValue: true,
      groups: [],
    })
    await writeToolAccess(ctx, tokenId, serverId, "send_postcard", "ask")
    await reconnect()
    await send("eve")
    const {
      requests: [pending],
    } = await listPendingRequests(ctx, PUBLIC_URL)
    await decidePermission(
      ctx,
      pending!.id,
      "always_value",
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
    const { "Person eve": eve } = await groups()

    // A proposal made before or after the answer moves nothing.
    const ask = await propose()
    const shown = await showToolGroupsChange(ctx, ask)
    expect(shown.valueGroups).toBe(1)
    expect(JSON.stringify(shown.current)).not.toContain("Person eve")
    const outcome = await applyToolGroupsChange(ctx, ask, {
      ctx,
      publicUrl: PUBLIC_URL,
      executor,
    })
    expect(outcome).toContain("1 group")

    const after = (await readGrouping(ctx, serverId, "send_postcard"))!
    expect(after.groups.map((g) => [g.name, g.valueGroup === true])).toEqual([
      ["Family", false],
      ["Person eve", true],
    ])
    expect((await loadGroupLevels(ctx, tokenId)).own.get(eve!)).toBe("allowed")
  })

  it("refuses a program that lists a Write tool or an unknown argument field in the call's tool", async () => {
    const { proposeToolGroups } = await import("./admin")
    await expect(
      proposeToolGroups(
        ctx,
        { id: serverId, name: "Postcards" },
        "send_postcard",
        { ...proposed, calls: ["nothing"] },
      ),
    ).rejects.toThrow()
  })
})

describe("groups travel with what holds them", () => {
  const password = "correct horse battery staple"

  async function withGroup() {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      groups: [{ name: "Family", values: [{ id: "mom", label: "Mom" }] }],
    })
    const { Family } = await groups()
    await writeGroupLevel(ctx, tokenId, Family!, "allowed")
    await setGroupLevelShared(ctx, tokenId, Family!, true)
    await writeGroupLevel(ctx, tokenId, Family!, "blocked")
    return Family!
  }

  it("come back from an export, with their levels", async () => {
    const group = await withGroup()
    const file = await exportVault(ctx, "export password here")

    expect(file.toString("utf8")).not.toContain("Family")
    await db().toolGrouping.deleteMany()
    await db().apiTokenToolGroupAccess.deleteMany()

    const { payload } = await readExport(file, "export password here")
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const unlocked = (await unlockOwnerVault(password))!
    const grouping = await readGrouping(unlocked, serverId, "send_postcard")

    expect(grouping!.groups.map((g) => [g.id, g.name, g.values])).toEqual([
      [group, "Family", [{ id: "mom", label: "Mom" }]],
    ])
    const levels = await loadGroupLevels(unlocked, tokenId)
    expect(levels.own.get(group)).toBe("blocked")
    expect(levels.shared.get(group)).toBe("allowed")
  })

  it("come back from an export one per value, as they were", async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      perValue: true,
      groups: [],
    })
    await reconnect()
    await send("eve")
    const {
      requests: [pending],
    } = await listPendingRequests(ctx, PUBLIC_URL)
    await decidePermission(
      ctx,
      pending!.id,
      "always_value",
      { publicUrl: PUBLIC_URL, tokenId },
      executor,
    )
    const before = (await readGrouping(ctx, serverId, "send_postcard"))!
    const file = await exportVault(ctx, "export password here")

    expect(file.toString("utf8")).not.toContain("Person eve")
    await db().toolGrouping.deleteMany()
    const { payload } = await readExport(file, "export password here")
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const unlocked = (await unlockOwnerVault(password))!
    const after = (await readGrouping(unlocked, serverId, "send_postcard"))!

    expect(after.perValue).toBe(true)
    expect(after.groups).toEqual(before.groups)
    expect(after.groups[0]!.valueGroup).toBe(true)
    expect(
      (await loadGroupLevels(unlocked, tokenId)).own.get(after.groups[0]!.id),
    ).toBe("allowed")
  })

  it("are copied one per value to another instance of a definition", async () => {
    await saveGrouping(ctx, serverId, "send_postcard", {
      ...GROUPING,
      perValue: true,
      groups: [{ name: "Family", values: [{ id: "mom" }] }],
    })
    const clone = await cloneServer(ctx, serverId, {
      name: "Postcards two",
      url: "https://postcards2.example.com/mcp",
      authType: "none",
    })

    expect((await readGrouping(ctx, clone.id, "send_postcard"))!.perValue).toBe(
      true,
    )
  })

  it("are copied to another instance of a definition, with their levels", async () => {
    const group = await withGroup()
    const clone = await cloneServer(ctx, serverId, {
      name: "Postcards two",
      url: "https://postcards2.example.com/mcp",
      authType: "none",
    })
    const copied = await readGrouping(ctx, clone.id, "send_postcard")

    expect(copied!.groups.map((g) => g.name)).toEqual(["Family"])
    expect(copied!.groups[0]!.id).not.toBe(group)
    const levels = await loadGroupLevels(ctx, tokenId)
    expect(levels.own.get(copied!.groups[0]!.id)).toBe("blocked")
    expect(levels.shared.get(copied!.groups[0]!.id)).toBe("allowed")
  })

  it("follow a token's levels when another token copies them", async () => {
    const group = await withGroup()
    const { id: otherId } = await createApiToken(ctx, {
      name: "Other",
      allowAllServers: true,
    })

    await copyTokenAccess(ctx, otherId, tokenId)
    expect((await loadGroupLevels(ctx, otherId)).own.get(group)).toBe("blocked")
  })
})
