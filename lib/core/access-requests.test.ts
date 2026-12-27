import { openRequestTool } from "./level-names"
import { randomUUID } from "node:crypto"

import type { CallToolResult } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  describeSavedAccess,
  listAccessLevels,
  loadRulesNow,
  MAX_LISTED_TOOLS,
  resolveAccessChanges,
  resolveAccessProposal,
  type AccessServer,
} from "./access-requests"
import { AGENT_MAX_TOOL_RULES } from "./agent/limits"
import {
  listToolRules,
  readToolRule,
  toolReviewOn,
  writeToolRule,
} from "./agent/tool-rules"
import { createApiToken, resolveApiToken, revokeApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { loadGatewayServers, type GatewayScope } from "./gateway"
import {
  applyAccessRequest,
  checkPermission,
  decidePermission,
  getAccessProposal,
  getPermissionView,
  withPermission,
} from "./permissions"
import { createServer } from "./servers"
import { scratchDatabase } from "./test-db"
import { listTokenToolAccess } from "./tool-access"
import { readOwnToolTiers, setToolTier, toolTier } from "./tool-tiers"
import { setupVault } from "./vault"

// Tool levels an assistant proposes for its own token: resolved from names
// and patterns, asked about only through PCP's page, and written only when
// the owner saves there, as they left them.

describe("resolveAccessChanges", () => {
  const servers: AccessServer[] = [
    {
      id: "s1",
      slug: "billing",
      tools: [
        { name: "list_invoices", access: "ask" },
        { name: "list_clients", access: "allowed" },
        { name: "delete_invoice", access: "ask" },
        { name: "secret_admin", access: "blocked" },
      ],
    },
    {
      id: "s2",
      slug: "blog",
      tools: [
        { name: "read_post", access: "ask" },
        { name: "publish_post", access: "ask" },
      ],
    },
  ]

  it("sets many tools across servers, later changes winning", () => {
    expect(
      resolveAccessChanges(servers, [
        { server: "billing", access: "allowed" },
        { server: "billing", tools: ["delete_*"], access: "blocked" },
        { server: "blog", tools: ["read_post"], access: "allowed" },
      ]),
    ).toEqual([
      { serverId: "s1", tool: "delete_invoice", access: "blocked" },
      { serverId: "s1", tool: "list_invoices", access: "allowed" },
      { serverId: "s2", tool: "read_post", access: "allowed" },
    ])
  })

  it("leaves out tools that already have the level", () => {
    expect(
      resolveAccessChanges(servers, [
        { server: "billing", tools: ["list_clients"], access: "allowed" },
      ]),
    ).toEqual([])
  })

  it("cannot reach a blocked tool, by name or by pattern", () => {
    expect(() =>
      resolveAccessChanges(servers, [
        { server: "billing", tools: ["secret_admin"], access: "allowed" },
      ]),
    ).toThrow(/no tool matching "secret_admin"/)
    expect(
      resolveAccessChanges(servers, [
        { server: "billing", tools: ["*"], access: "allowed" },
      ]).map((level) => level.tool),
    ).not.toContain("secret_admin")
  })

  it("names what it could not find", () => {
    expect(() =>
      resolveAccessChanges(servers, [{ server: "mail", access: "allowed" }]),
    ).toThrow(/No server called mail\. Servers: billing, blog/)
    expect(() =>
      resolveAccessChanges(servers, [
        { server: "blog", tools: ["edit_*"], access: "allowed" },
      ]),
    ).toThrow(/"edit_\*"/)
    expect(() =>
      resolveAccessChanges(servers, [
        { server: "blog", access: "everything" as never },
      ]),
    ).toThrow()
    expect(() => resolveAccessChanges(servers, [])).toThrow()
  })

  it("treats pattern characters other than * literally", () => {
    expect(() =>
      resolveAccessChanges(servers, [
        { server: "blog", tools: ["read.post"], access: "allowed" },
      ]),
    ).toThrow()
  })

  it("matches stars in order, with prefix and suffix anchored", () => {
    const tools = (patterns: string[]) =>
      resolveAccessChanges(servers, [
        { server: "billing", tools: patterns, access: "blocked" },
      ]).map((level) => level.tool)

    expect(tools(["*_invoice*"])).toEqual(["delete_invoice", "list_invoices"])
    expect(tools(["l*i*o*s"])).toEqual(["list_invoices"])
    expect(tools(["*e*e*_*"])).toEqual(["delete_invoice"])
    expect(() => tools(["list_*s_*"])).toThrow(/no tool matching/)
    expect(() => tools(["list_clients*s"])).toThrow(/no tool matching/)
  })

  it("answers a pattern of many stars at once", () => {
    // As a RegExp this backtracks for seconds and blocks every request.
    const long = [
      {
        id: "s3",
        slug: "long",
        tools: [{ name: "a".repeat(33), access: "ask" as const }],
      },
    ]
    const started = performance.now()

    expect(() =>
      resolveAccessChanges(long, [
        { server: "long", tools: [`${"*".repeat(199)}#`], access: "allowed" },
      ]),
    ).toThrow(/no tool matching/)
    expect(performance.now() - started).toBeLessThan(100)
  })
})

describe("resolveAccessProposal with tiers", () => {
  const servers: AccessServer[] = [
    {
      id: "s1",
      slug: "billing",
      tools: [
        {
          name: "list_invoices",
          access: "ask",
          tier: "read",
          tierOverride: null,
        },
        {
          name: "send_invoice",
          access: "ask",
          tier: "destructive",
          tierOverride: null,
        },
        {
          name: "delete_invoice",
          access: "allowed",
          tier: "write",
          tierOverride: "write",
        },
        {
          name: "secret_admin",
          access: "blocked",
          tier: "read",
          tierOverride: null,
        },
      ],
    },
  ]
  const own = [{ name: "web_fetch", tier: "write" as const, override: null }]

  it("takes a level and a tier together, or either alone, leaving out what is so", () => {
    expect(
      resolveAccessProposal(servers, [
        {
          server: "billing",
          tools: ["send_invoice"],
          access: "allowed",
          tier: "write",
        },
        { server: "billing", tools: ["list_*"], tier: "read" },
        { server: "billing", tools: ["delete_invoice"], tier: "default" },
      ]),
    ).toEqual({
      levels: [{ serverId: "s1", tool: "send_invoice", access: "allowed" }],
      tiers: [
        { serverId: "s1", tool: "delete_invoice", tier: "default" },
        { serverId: "s1", tool: "send_invoice", tier: "write" },
      ],
      rules: [],
    })
  })

  it("refuses a tier it does not know, a change with neither, and a blocked tool", () => {
    expect(() =>
      resolveAccessProposal(servers, [
        // @ts-expect-error: not a tier
        { server: "billing", tier: "harmless" },
      ]),
    ).toThrow(/not a tier/)
    expect(() =>
      resolveAccessProposal(servers, [
        { server: "billing", tools: ["list_invoices"] },
      ]),
    ).toThrow(/an access level, a tier, auto_review or instructions/)
    expect(() =>
      resolveAccessProposal(servers, [
        { server: "billing", tools: ["secret_admin"], tier: "write" },
      ]),
    ).toThrow(/no tool matching/)
  })

  it("names PCP's own tools on the server pcp, for a tier only", () => {
    expect(
      resolveAccessProposal(
        servers,
        [{ server: "pcp", tools: ["web_fetch"], tier: "read" }],
        own,
      ).tiers,
    ).toEqual([{ serverId: null, tool: "web_fetch", tier: "read" }])
    expect(() =>
      resolveAccessProposal(
        servers,
        [{ server: "pcp", tools: ["web_fetch"], access: "allowed" }],
        own,
      ),
    ).toThrow(/tier only/)
  })
})

describe("resolveAccessProposal with the agent's reviews (#254)", () => {
  const servers: AccessServer[] = [
    {
      id: "s1",
      slug: "billing",
      tools: [
        { name: "list_invoices", access: "ask" },
        { name: "send_invoice", access: "ask" },
        { name: "secret_admin", access: "blocked" },
      ],
    },
  ]
  const own = [{ name: "web_fetch", tier: "write" as const, override: null }]

  it("proposes auto_review and instructions per tool, later changes winning field by field", () => {
    const { levels, tiers, rules } = resolveAccessProposal(
      servers,
      [
        { server: "billing", auto_review: true, instructions: "  Flag it.  " },
        { server: "billing", tools: ["send_*"], auto_review: false },
      ],
      [],
      new Map([
        ["s1/list_invoices", { review: true, instructions: "" }],
        ["s1/send_invoice", { review: true, instructions: "Mine." }],
      ]),
    )

    expect(levels).toEqual([])
    expect(tiers).toEqual([])
    expect(rules).toEqual([
      // Already reviewed: only the instructions, cleaned.
      {
        serverId: "s1",
        tool: "list_invoices",
        instructions: "Flag it.",
        was: { review: true, instructions: "" },
      },
      {
        serverId: "s1",
        tool: "send_invoice",
        review: false,
        instructions: "Flag it.",
        was: { review: true, instructions: "Mine." },
      },
    ])
  })

  it("leaves out a review already so, but keeps instructions even when they match the owner's", () => {
    const now = new Map([
      ["s1/list_invoices", { review: false, instructions: "Mine." }],
    ])

    expect(
      resolveAccessProposal(
        servers,
        [{ server: "billing", tools: ["list_invoices"], auto_review: false }],
        [],
        now,
      ).rules,
    ).toEqual([])
    // What the owner wrote is not the assistant's to test for.
    expect(
      resolveAccessProposal(
        servers,
        [
          {
            server: "billing",
            tools: ["list_invoices"],
            instructions: "Mine.",
          },
        ],
        [],
        now,
      ).rules,
    ).toEqual([
      {
        serverId: "s1",
        tool: "list_invoices",
        instructions: "Mine.",
        was: { review: false, instructions: "Mine." },
      },
    ])
  })

  it("refuses them for PCP's own tools, past the limit, and never reaches a blocked tool", () => {
    expect(() =>
      resolveAccessProposal(
        servers,
        [{ server: "pcp", auto_review: false }],
        own,
      ),
    ).toThrow(/tier only/)
    expect(() =>
      resolveAccessProposal(servers, [
        { server: "billing", instructions: "x".repeat(5_000) },
      ]),
    ).toThrow(/under/)
    expect(() =>
      resolveAccessProposal(servers, [
        { server: "billing", tools: ["secret_admin"], auto_review: true },
      ]),
    ).toThrow(/no tool matching/)
    expect(
      resolveAccessProposal(servers, [
        { server: "billing", auto_review: false },
      ]).rules.map((rule) => rule.tool),
    ).toEqual(["list_invoices", "send_invoice"])
  })

  it("lists them for the assistant without the owner's text", () => {
    const listed = listAccessLevels(
      [],
      [{ id: "s1", slug: "billing" }],
      [],
      [
        {
          serverId: "s1",
          tool: "send_invoice",
          review: false,
          instructions: "Flag it.",
          was: { review: true, instructions: "The owner's own words." },
        },
      ],
    )

    expect(listed).toContain(
      "- billing/send_invoice: auto-review off, instructions (8 characters)",
    )
    expect(listed).not.toContain("owner's own words")
  })
})

describe("listAccessLevels", () => {
  const servers = [
    { id: "s1", slug: "billing" },
    { id: "s2", slug: "blog" },
  ]

  it("names each tool that would change, by server and level", () => {
    expect(
      listAccessLevels(
        [
          { serverId: "s1", tool: "delete_invoice", access: "blocked" },
          { serverId: "s1", tool: "list_invoices", access: "allowed" },
          { serverId: "s1", tool: "list_clients", access: "allowed" },
          { serverId: "s2", tool: "read_post", access: "allowed" },
        ],
        servers,
      ).split("\n"),
    ).toEqual([
      "Tools that would change (those already at the level you asked for are left out):",
      "- billing, to Blocked: delete_invoice",
      "- billing, to Allowed: list_invoices, list_clients",
      "- blog, to Allowed: read_post",
    ])
  })

  it("stops naming them past the limit and says how many more", () => {
    const levels = Array.from({ length: MAX_LISTED_TOOLS + 3 }, (_, i) => ({
      serverId: "s1",
      tool: `tool_${i}`,
      access: "ask" as const,
    }))
    const listed = listAccessLevels(levels, servers)

    expect(listed).toContain("tool_0, tool_1")
    expect(listed).not.toContain(`tool_${MAX_LISTED_TOOLS},`)
    expect(listed).toContain("- and 3 more, shown to the owner on the page")
  })
})

describe("describeSavedAccess", () => {
  const proposed = [
    { serverId: "s", tool: "a", access: "allowed" as const },
    { serverId: "s", tool: "b", access: "allowed" as const },
  ]

  it("says what was taken, left out and added", () => {
    expect(describeSavedAccess(proposed, proposed)).toBe(
      "The owner saved new levels for 2 tools: 2 to Allowed. Every level you proposed was saved.",
    )
    expect(
      describeSavedAccess(proposed, [
        { serverId: "s", tool: "a", access: "allowed" },
        { serverId: "s", tool: "b", access: "blocked" },
        { serverId: "s", tool: "c", access: "blocked" },
      ]),
    ).toBe(
      "The owner saved new levels for 3 tools: 1 to Allowed, 2 to Blocked. They did not take 1 of the 2 levels you proposed. They also changed 1 tool you did not name.",
    )
  })
})

describe("proposing tool levels", () => {
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ cleanup } = await scratchDatabase())
  })

  afterEach(async () => {
    await cleanup()
  })

  const PUBLIC_URL = "http://localhost:3000"

  function textOf(result: unknown): string {
    return ((result as CallToolResult).content ?? [])
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("")
  }

  async function addServer(ctx: VaultContext, name: string, tools: string[]) {
    const { id } = await createServer(ctx, {
      name,
      url: `https://${name.toLowerCase()}.example.com/mcp`,
      authType: "none",
    })

    for (const tool of tools) {
      await db().mcpTool.create({
        data: {
          id: randomUUID(),
          serverId: id,
          plainName: tool,
          plainDescription: `${tool} does one thing.`,
          plainInputSchema: JSON.stringify({ type: "object" }),
        },
      })
    }

    return id
  }

  async function setup() {
    const ctx = await setupVault({
      name: "Ada",
      password: "correct horse battery staple",
    })
    const billing = await addServer(ctx, "Billing", [
      "list_invoices",
      "list_clients",
      "delete_invoice",
    ])
    const blog = await addServer(ctx, "Blog", ["read_post", "publish_post"])
    const { id: tokenId, token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: true,
    })
    const resolved = (await resolveApiToken(token))!
    const scope: GatewayScope = { ...resolved, publicUrl: PUBLIC_URL }

    return { ctx, scope, tokenId, billing, blog }
  }

  async function propose(scope: GatewayScope) {
    const servers = await loadGatewayServers(scope)
    const levels = resolveAccessChanges(servers, [
      { server: "billing", tools: ["list_*"], access: "allowed" },
      { server: "billing", tools: ["delete_invoice"], access: "blocked" },
      { server: "blog", tools: ["read_post"], access: "allowed" },
    ])

    return withPermission(scope, { kind: "access", input: { levels } })
  }

  async function levelsOf(ctx: VaultContext, tokenId: string) {
    return Object.fromEntries(
      (await listTokenToolAccess(ctx, tokenId)).flatMap((server) =>
        server.tools.map((tool) => [
          `${server.slug}/${tool.name}`,
          tool.access,
        ]),
      ),
    )
  }

  it("hands out the page's link and changes nothing", async () => {
    const { ctx, scope, tokenId } = await setup()

    const asked = await propose(scope)
    const row = await db().permissionRequest.findFirstOrThrow()
    expect(row.kind).toBe("access")
    expect(openRequestTool(ctx, row)).toBe("propose_tool_access")
    expect(textOf(asked)).toContain(`${PUBLIC_URL}/permissions/${row.id}`)
    expect(textOf(asked)).toContain("4 tools would change")
    // The assistant can check what its patterns caught, and the link is
    // still last.
    expect(textOf(asked)).toContain(
      "- billing, to Allowed: list_clients, list_invoices",
    )
    expect(textOf(asked)).toContain("- billing, to Blocked: delete_invoice")
    expect(textOf(asked)).toContain("- blog, to Allowed: read_post")
    expect(textOf(asked).trimEnd().split("\n").at(-1)).toMatch(
      new RegExp(`^\\[.+\\]\\(${PUBLIC_URL}/permissions/${row.id}\\)$`),
    )

    // The same proposal again finds the same request.
    await propose(scope)
    expect(await db().permissionRequest.count()).toBe(1)

    const checked = await checkPermission(scope, row.id, { waitMs: 0 })
    expect(textOf(checked)).toContain("Still waiting")

    expect(Object.values(await levelsOf(ctx, tokenId))).toEqual(
      Array(5).fill("ask"),
    )
  })

  it("takes no answer but no outside its page", async () => {
    const { ctx, scope, tokenId } = await setup()
    await propose(scope)
    const id = (await db().permissionRequest.findFirstOrThrow()).id

    for (const decision of ["allow_once", "always"] as const) {
      const result = await decidePermission(ctx, id, decision, {
        publicUrl: PUBLIC_URL,
        tokenId,
      })
      expect(result.isError).toBe(true)
    }

    expect(Object.values(await levelsOf(ctx, tokenId))).toEqual(
      Array(5).fill("ask"),
    )
    expect(
      (await db().permissionRequest.findUniqueOrThrow({ where: { id } }))
        .status,
    ).toBe("pending")
  })

  it("writes what the owner saved on the page, once", async () => {
    const { ctx, scope, tokenId, billing, blog } = await setup()
    await propose(scope)
    const id = (await db().permissionRequest.findFirstOrThrow()).id

    const proposal = await getAccessProposal(ctx, id)
    expect(proposal?.tokenId).toBe(tokenId)
    expect(proposal?.proposed).toHaveLength(4)
    const view = await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL })
    expect(view?.title).toBe("Change which tools an assistant may run?")
    expect(view?.warning).toMatch(/allow 3 tools/)

    // The owner keeps two, says blocked instead of allowed for one, and
    // also blocks a tool the assistant did not name.
    const saved = await applyAccessRequest(
      ctx,
      id,
      [
        { serverId: billing, tool: "list_invoices", access: "allowed" },
        { serverId: billing, tool: "list_clients", access: "blocked" },
        { serverId: billing, tool: "delete_invoice", access: "blocked" },
        { serverId: blog, tool: "publish_post", access: "blocked" },
      ],
      { publicUrl: PUBLIC_URL },
    )

    expect(saved.isError).toBeUndefined()
    expect(await levelsOf(ctx, tokenId)).toEqual({
      "billing/delete_invoice": "blocked",
      "billing/list_clients": "blocked",
      "billing/list_invoices": "allowed",
      "blog/publish_post": "blocked",
      "blog/read_post": "ask",
    })

    const outcome = textOf(await checkPermission(scope, id))
    expect(outcome).toContain("They did not take 2 of the 4 levels")
    expect(outcome).toContain("They also changed 1 tool")

    await expect(
      applyAccessRequest(ctx, id, [], { publicUrl: PUBLIC_URL }),
    ).rejects.toThrow(/already answered/)
    expect(await getAccessProposal(ctx, id)).toBeNull()
  })

  it("refuses a tool the token does not reach, and saves nothing", async () => {
    const { ctx, scope, tokenId, billing } = await setup()
    await propose(scope)
    const id = (await db().permissionRequest.findFirstOrThrow()).id
    const other = await addServer(ctx, "Elsewhere", ["anything"])
    await db().apiToken.update({
      where: { id: tokenId },
      data: {
        allowAllServers: false,
        servers: { create: [{ serverId: billing }] },
      },
    })

    await expect(
      applyAccessRequest(
        ctx,
        id,
        [
          { serverId: billing, tool: "list_invoices", access: "allowed" },
          { serverId: other, tool: "anything", access: "allowed" },
        ],
        { publicUrl: PUBLIC_URL },
      ),
    ).rejects.toThrow(/no longer reaches anything/)
    expect(await db().apiTokenToolAccess.count()).toBe(0)

    // Still open: the page leaves out what the token no longer reaches.
    const proposal = await getAccessProposal(ctx, id)
    expect(proposal?.gone).toBe(1)
    expect(proposal?.proposed).toHaveLength(3)
  })

  it("closes on a no, and for a revoked token", async () => {
    const { ctx, scope, tokenId, billing } = await setup()
    await propose(scope)
    const id = (await db().permissionRequest.findFirstOrThrow()).id

    const declined = await decidePermission(ctx, id, "decline", {
      publicUrl: PUBLIC_URL,
    })
    expect(textOf(declined)).toContain("no tool's level changed")
    expect(textOf(await checkPermission(scope, id))).toContain(
      "no tool's level changed",
    )

    await propose(scope)
    const second = (
      await db().permissionRequest.findFirstOrThrow({
        where: { status: "pending" },
      })
    ).id
    await revokeApiToken(ctx, tokenId)

    await expect(
      applyAccessRequest(
        ctx,
        second,
        [{ serverId: billing, tool: "list_invoices", access: "allowed" }],
        { publicUrl: PUBLIC_URL },
      ),
    ).rejects.toThrow(/no longer valid/)
    expect(
      (
        await db().permissionRequest.findUniqueOrThrow({
          where: { id: second },
        })
      ).status,
    ).toBe("declined")
  })

  it("proposes tiers, writes nothing until the owner saves, then their choice, on the definition", async () => {
    const { ctx, scope, tokenId, billing } = await setup()
    // Another server of Billing's definition: a tier there is the same.
    const twin = await addServer(ctx, "Billing2", ["list_invoices"])
    const definitionId = (
      await db().mcpServer.findUniqueOrThrow({ where: { id: billing } })
    ).definitionId
    await db().mcpServer.update({
      where: { id: twin },
      data: { definitionId },
    })

    const { levels, tiers } = resolveAccessProposal(
      await loadGatewayServers(scope),
      [
        {
          server: "billing",
          tools: ["list_*"],
          access: "allowed",
          tier: "read",
        },
        { server: "billing", tools: ["delete_invoice"], tier: "write" },
      ],
    )
    expect(tiers).toHaveLength(3)
    const asked = await withPermission(scope, {
      kind: "access",
      input: { levels, tiers },
    })
    expect(textOf(asked)).toContain("Tiers that would change")
    expect(textOf(asked)).toContain(
      "- billing, to Read: list_clients, list_invoices",
    )
    const id = (await db().permissionRequest.findFirstOrThrow()).id

    // Nothing is written before the save.
    expect(await toolTier(ctx, billing, "list_invoices")).toBe("destructive")
    expect(await db().toolTier.count()).toBe(0)
    const proposal = await getAccessProposal(ctx, id)
    expect(proposal?.proposedTiers).toHaveLength(3)
    expect(proposal?.tiers[`${billing}/list_invoices`]).toEqual({
      tier: "destructive",
      derived: "destructive",
      override: null,
    })
    expect(proposal?.sharedWith[billing]).toEqual(["Billing2"])
    const view = await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL })
    expect(view?.lines.join("\n")).toContain("3 tools would get another tier")

    // The owner takes Read for list_invoices, says Destructive for
    // delete_invoice and leaves list_clients as it is.
    await applyAccessRequest(
      ctx,
      id,
      [{ serverId: billing, tool: "list_invoices", access: "allowed" }],
      {
        publicUrl: PUBLIC_URL,
        tiers: [
          { serverId: billing, tool: "list_invoices", tier: "read" },
          { serverId: billing, tool: "delete_invoice", tier: "destructive" },
        ],
      },
    )

    expect(await toolTier(ctx, billing, "list_invoices")).toBe("read")
    expect(await toolTier(ctx, twin, "list_invoices")).toBe("read")
    expect(await toolTier(ctx, billing, "list_clients")).toBe("destructive")
    expect(
      (await db().toolTier.findMany()).map((row) => row.definitionId),
    ).toEqual([definitionId, definitionId])
    expect((await levelsOf(ctx, tokenId))["billing/list_invoices"]).toBe(
      "allowed",
    )
    const outcome = textOf(await checkPermission(scope, id))
    expect(outcome).toContain("They saved new tiers for 2 tools")
    expect(outcome).toContain("They did not take 2 of the 3 tiers you proposed")
  })

  it("refuses a tier it does not know on save, and a tool of PCP's own it does not have", async () => {
    const { ctx, scope, billing } = await setup()
    const { tiers } = resolveAccessProposal(await loadGatewayServers(scope), [
      { server: "billing", tools: ["list_invoices"], tier: "write" },
    ])
    await withPermission(scope, {
      kind: "access",
      input: { levels: [], tiers },
    })
    const id = (await db().permissionRequest.findFirstOrThrow()).id

    await expect(
      applyAccessRequest(ctx, id, [], {
        publicUrl: PUBLIC_URL,
        tiers: [{ serverId: billing, tool: "list_invoices", tier: "harmless" }],
      }),
    ).rejects.toThrow(/not a tier/)
    await expect(
      applyAccessRequest(ctx, id, [], {
        publicUrl: PUBLIC_URL,
        tiers: [{ serverId: null, tool: "web_fetch", tier: "read" }],
        ownNames: async () => ["memory"],
      }),
    ).rejects.toThrow(/no longer reaches web_fetch/)
    expect(await db().toolTier.count()).toBe(0)

    // PCP's own tool, known: its tier goes in the vault's setting. (Not an
    // entry such as search, whose tier is its name since #113.)
    await applyAccessRequest(ctx, id, [], {
      publicUrl: PUBLIC_URL,
      tiers: [{ serverId: null, tool: "memory", tier: "write" }],
      ownNames: async () => ["memory"],
    })
    expect(await readOwnToolTiers(ctx)).toEqual({ memory: "write" })
    await setToolTier(ctx, billing, "list_invoices", null)
  })

  it("proposes the agent's reviews, writes nothing until the owner saves, then what they left, over the rule as proposed (#254)", async () => {
    const { ctx, scope, tokenId, billing, blog } = await setup()
    await writeToolRule(ctx, blog, "read_post", { instructions: "Mine." })
    const servers = await loadGatewayServers(scope)
    const { rules } = resolveAccessProposal(
      servers,
      [
        {
          server: "billing",
          tools: ["list_*"],
          auto_review: false,
        },
        {
          server: "billing",
          tools: ["delete_invoice"],
          instructions: "Approve deleting drafts only.",
        },
        { server: "blog", tools: ["read_post"], auto_review: false },
      ],
      [],
      await loadRulesNow(ctx),
    )
    expect(rules).toHaveLength(4)

    const asked = await withPermission(scope, {
      kind: "access",
      input: { levels: [], rules },
    })
    const id = (await db().permissionRequest.findFirstOrThrow()).id
    expect(textOf(asked)).toContain("billing/delete_invoice: instructions")
    const view = await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL })
    expect(view?.title).toBe("Change how your AI agent reviews tools?")
    expect(view?.lines.join("\n")).toMatch(
      /reviews of 4 tools would change, for every token's calls: 3 off, 1 with new instructions/,
    )
    // Nothing written yet.
    expect(await listToolRules(ctx)).toEqual([
      expect.objectContaining({ tool: "read_post", instructions: "Mine." }),
    ])

    const proposal = await getAccessProposal(ctx, id)
    expect(proposal?.rules).toHaveLength(4)
    expect(
      proposal?.rules.find((rule) => rule.tool === "read_post")?.now,
    ).toEqual({ review: true, instructions: "Mine." })

    // A tool the proposal did not name, and a rule shape it cannot be.
    await expect(
      applyAccessRequest(ctx, id, [], {
        publicUrl: PUBLIC_URL,
        rules: [
          {
            serverId: blog,
            tool: "publish_post",
            review: false,
            instructions: "",
          },
        ],
      }),
    ).rejects.toThrow(/did not name/)
    await expect(
      applyAccessRequest(ctx, id, [], {
        publicUrl: PUBLIC_URL,
        rules: [{ serverId: billing, tool: "list_invoices", review: "no" }],
      }),
    ).rejects.toThrow(/Each rule names/)

    // The owner changed read_post's rule meanwhile: the save is refused
    // and writes nothing, until they see it as it is.
    await writeToolRule(ctx, blog, "read_post", { instructions: "Mine, now." })
    const owner = [
      // Kept as proposed.
      {
        serverId: billing,
        tool: "list_invoices",
        review: false,
        instructions: "",
      },
      // Not taken: left reviewed.
      {
        serverId: billing,
        tool: "list_clients",
        review: true,
        instructions: "",
      },
      // Edited.
      {
        serverId: billing,
        tool: "delete_invoice",
        review: true,
        instructions: "Never approve.",
      },
      {
        serverId: blog,
        tool: "read_post",
        review: false,
        instructions: "Mine.",
      },
    ]
    await expect(
      applyAccessRequest(ctx, id, [], { publicUrl: PUBLIC_URL, rules: owner }),
    ).rejects.toThrow(/changed since this was proposed/)
    expect(await toolReviewOn(ctx, billing, "list_invoices")).toBe(true)

    await writeToolRule(ctx, blog, "read_post", { instructions: "Mine." })
    const saved = await applyAccessRequest(ctx, id, [], {
      publicUrl: PUBLIC_URL,
      rules: owner,
    })
    expect(saved.isError).toBeUndefined()
    expect(await readToolRule(ctx, billing, "list_invoices")).toEqual({
      review: false,
      instructions: null,
    })
    expect(await readToolRule(ctx, billing, "list_clients")).toEqual({
      review: true,
      instructions: null,
    })
    expect(await readToolRule(ctx, billing, "delete_invoice")).toEqual({
      review: true,
      instructions: "Never approve.",
    })
    expect(await readToolRule(ctx, blog, "read_post")).toEqual({
      review: false,
      instructions: "Mine.",
    })
    // Levels are untouched.
    expect(Object.values(await levelsOf(ctx, tokenId))).toEqual(
      Array(5).fill("ask"),
    )

    const outcome = textOf(await checkPermission(scope, id))
    expect(outcome).toContain("They changed how their AI agent reviews 3 tools")
    expect(outcome).toContain("They did not take 2 of the 4")
  })

  it("saves nothing of a proposal when a later part of it is refused, and says so", async () => {
    const { ctx, scope, tokenId, billing, blog } = await setup()
    const definitionId = (
      await db().mcpServer.findUniqueOrThrow({ where: { id: billing } })
    ).definitionId
    await setToolTier(ctx, billing, "list_invoices", "write")
    // One rule short of the most PCP keeps: the second new one is refused,
    // after the levels, the tiers and the first rule were written.
    await db().agentToolRule.createMany({
      data: Array.from({ length: AGENT_MAX_TOOL_RULES - 1 }, (_, i) => ({
        id: randomUUID(),
        vaultId: ctx.vaultId,
        serverId: blog,
        nameKey: `other-${i}`,
        sealed: new Uint8Array([0]),
      })),
    })

    const { levels, tiers, rules } = resolveAccessProposal(
      await loadGatewayServers(scope),
      [
        {
          server: "billing",
          tools: ["list_*"],
          access: "allowed",
          tier: "read",
          auto_review: false,
        },
      ],
      [],
      await loadRulesNow(ctx),
    )
    await withPermission(scope, {
      kind: "access",
      input: { levels, tiers, rules },
    })
    const id = (await db().permissionRequest.findFirstOrThrow()).id

    const saved = await applyAccessRequest(ctx, id, levels, {
      publicUrl: PUBLIC_URL,
      tiers: [...tiers, { serverId: null, tool: "memory", tier: "write" }],
      rules: rules.map((rule) => ({
        serverId: rule.serverId,
        tool: rule.tool,
        review: false,
        instructions: "",
      })),
      ownNames: async () => ["memory"],
    })

    expect(saved.isError).toBe(true)
    expect(textOf(saved)).toMatch(/keeps rules for at most/)
    expect(textOf(saved)).toContain("Nothing of this proposal was saved.")
    expect(textOf(await checkPermission(scope, id))).toContain(
      "Nothing of this proposal was saved.",
    )
    expect(Object.values(await levelsOf(ctx, tokenId))).toEqual(
      Array(5).fill("ask"),
    )
    // The tier the owner had before is still theirs.
    expect(await db().toolTier.findMany()).toEqual([
      expect.objectContaining({ definitionId, tier: "write" }),
    ])
    expect(await readOwnToolTiers(ctx)).toEqual({})
    expect(await db().agentToolRule.count()).toBe(AGENT_MAX_TOOL_RULES - 1)
  })

  it("saves levels, tiers and rules together, on a server that has no definition yet", async () => {
    const { ctx, scope, tokenId, billing } = await setup()
    await db().mcpServer.update({
      where: { id: billing },
      data: { definitionId: null },
    })
    const { levels, tiers, rules } = resolveAccessProposal(
      await loadGatewayServers(scope),
      [
        {
          server: "billing",
          tools: ["list_*"],
          access: "allowed",
          tier: "read",
          auto_review: false,
        },
      ],
      [],
      await loadRulesNow(ctx),
    )
    await withPermission(scope, {
      kind: "access",
      input: { levels, tiers, rules },
    })
    const id = (await db().permissionRequest.findFirstOrThrow()).id

    const saved = await applyAccessRequest(ctx, id, levels, {
      publicUrl: PUBLIC_URL,
      tiers: [
        ...tiers,
        { serverId: null, tool: "memory", tier: "write" },
        { serverId: null, tool: "web_fetch", tier: "read" },
      ],
      rules: rules.map((rule) => ({
        serverId: rule.serverId,
        tool: rule.tool,
        review: false,
        instructions: "",
      })),
      ownNames: async () => ["memory", "web_fetch"],
    })

    expect(saved.isError).toBeUndefined()
    expect(await levelsOf(ctx, tokenId)).toMatchObject({
      "billing/list_clients": "allowed",
      "billing/list_invoices": "allowed",
    })
    expect(await toolTier(ctx, billing, "list_clients")).toBe("read")
    expect(await toolTier(ctx, billing, "list_invoices")).toBe("read")
    expect(await readOwnToolTiers(ctx)).toEqual({
      memory: "write",
      web_fetch: "read",
    })
    expect(await toolReviewOn(ctx, billing, "list_clients")).toBe(false)
  })
})
