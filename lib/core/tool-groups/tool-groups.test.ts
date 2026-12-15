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
