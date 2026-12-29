import { randomUUID } from "node:crypto"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { writeAccessLevels } from "./access-requests"
import {
  createApiToken,
  deleteApiToken,
  getApiToken,
  listApiTokens,
  resolveApiToken,
  revokeAllApiTokens,
  revokeApiToken,
  updateApiToken,
  type TokenInput,
} from "./api-tokens"
import {
  allowedReach,
  decideScript,
  writeScriptAccess,
  writeScriptReach,
} from "./browser-scripts"
import type { VaultContext } from "./context"
import { db } from "./db"
import { loadGatewayServers } from "./gateway"
import { createServer } from "./servers"
import { createSkill, setTokenSkills, tokenSkills } from "./skills"
import { loadStoreLevels, writeFolderLevel } from "./storage/folder-levels"
import { ensureOwnStore } from "./storage/roots"
import { scratchDatabase } from "./test-db"
import {
  addToReach,
  effectiveReach,
  ownReach,
  type OwnReach,
  type Reach,
} from "./token-group-rows"
import {
  createTokenGroup,
  deleteTokenGroup,
  followGroupLevel,
  followGroupReach,
  joinTokenGroup,
  leaveTokenGroup,
  listTokenGroups,
  ownDifferences,
  shareWithGroup,
} from "./token-groups"
import {
  copyTokenAccess,
  effectiveLevel,
  loadToolAccess,
  setServerToolAccess,
  setToolAccess,
  setToolAccessShared,
} from "./tool-access"
import { setupVault } from "./vault"
import {
  decideSite,
  listFetchRules,
  privateAllowedFor,
  setFetchMethod,
  setFetchPrivate,
  setFetchRuleShared,
  setFetchSite,
} from "./web-fetch"

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
})

afterEach(async () => {
  await cleanup()
})

async function server(name: string, tools: string[] = ["run"]) {
  const { id } = await createServer(ctx, {
    name,
    url: `https://${name.toLowerCase()}.example.com/mcp`,
    description: `${name} things.`,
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

const token = (name: string, input: Partial<TokenInput> = {}) =>
  createApiToken(ctx, { name, allowAllServers: true, ...input })

const level = async (tokenId: string, serverId: string, tool = "run") =>
  effectiveLevel(await loadToolAccess(ctx, tokenId), serverId, tool)

const reaches = async (tokenId: string) => {
  const summary = await getApiToken(ctx, tokenId)
  return summary.allowAllServers
    ? "all"
    : summary.servers.map((each) => each.name).sort()
}

/** Saves a token's (or a group's) form as its page does, with changes. */
async function save(tokenId: string, changes: Partial<TokenInput>) {
  const now = await getApiToken(ctx, tokenId)
  await updateApiToken(ctx, tokenId, {
    name: now.name,
    allowAllServers: now.allowAllServers,
    serverIds: now.servers.map((each) => each.id),
    manageEndpoints: now.manageEndpoints,
    keepMemories: now.keepMemories,
    webFetch: now.webFetch,
    runCode: now.runCode,
    manageWrappers: now.manageWrappers,
    shareFiles: now.shareFiles,
    builtinTools: now.builtinTools,
    ...changes,
  })
}

/** Claude and ChatGPT in one group made from Claude. */
async function pair(input: Partial<TokenInput> = {}) {
  const claude = await token("Claude", input)
  const chatgpt = await token("ChatGPT")
  const group = await createTokenGroup(ctx, {
    name: "Chats",
    baseId: claude.id,
  })
  await joinTokenGroup(ctx, chatgpt.id, group.id)

  return { claude, chatgpt, group: group.id }
}

describe("a group of tokens", () => {
  it("starts from one token's permissions, and changes reach every member", async () => {
    const mail = await server("Mail", ["run", "send"])
    const claude = await token("Claude", { runCode: true })
    const chatgpt = await token("ChatGPT", { shareFiles: true })
    await setToolAccess(ctx, claude.id, mail, "run", "allowed")
    await setToolAccess(ctx, chatgpt.id, mail, "send", "allowed")

    const { id } = await createTokenGroup(ctx, {
      name: "Chats",
      baseId: claude.id,
    })
    expect(await level(claude.id, mail)).toBe("allowed")

    await joinTokenGroup(ctx, chatgpt.id, id)
    expect(await level(chatgpt.id, mail)).toBe("allowed")
    expect(await level(chatgpt.id, mail, "send")).toBe("ask")
    expect(await getApiToken(ctx, chatgpt.id)).toMatchObject({
      runCode: true,
      shareFiles: false,
    })

    await setToolAccess(ctx, id, mail, "run", "blocked")
    await save(id, { runCode: false, builtinTools: ["web_search"] })

    for (const member of [claude, chatgpt]) {
      expect(await level(member.id, mail)).toBe("blocked")
      const resolved = (await resolveApiToken(member.token))!
      expect(resolved).toMatchObject({
        runCode: false,
        builtinTools: ["web_search"],
      })
      const [served] = await loadGatewayServers({
        ...resolved,
        publicUrl: "http://localhost:3000",
      })
      expect(served!.tools.find((tool) => tool.name === "run")).toMatchObject({
        access: "blocked",
      })
    }

    expect(await listTokenGroups(ctx)).toEqual([
      {
        id,
        name: "Chats",
        members: [
          { id: claude.id, name: "Claude" },
          { id: chatgpt.id, name: "ChatGPT" },
        ],
      },
    ])
  })

  it("leaves a token's own level alone, an ask too, until it follows again", async () => {
    const mail = await server("Mail")
    const { claude, chatgpt, group } = await pair()

    // Ask is no row elsewhere; in a group it has to hold.
    await setToolAccess(ctx, claude.id, mail, "run", "ask")
    await setToolAccess(ctx, group, mail, "run", "allowed")
    expect(await level(claude.id, mail)).toBe("ask")
    expect(await level(chatgpt.id, mail)).toBe("allowed")

    await followGroupLevel(ctx, claude.id, {
      kind: "tool",
      serverId: mail,
      tool: "run",
    })
    expect(await level(claude.id, mail)).toBe("allowed")

    await setServerToolAccess(ctx, claude.id, mail, "ask")
    expect(await level(claude.id, mail)).toBe("ask")
    await followGroupLevel(ctx, claude.id, {
      kind: "tool",
      serverId: mail,
      tool: "run",
    })
    await writeAccessLevels(ctx, claude.id, [
      { serverId: mail, tool: "run", access: "ask" },
    ])
    expect(await level(claude.id, mail)).toBe("ask")
  })

  it("wins over the level for all tokens, which it does not let a member change", async () => {
    const mail = await server("Mail")
    const { claude, group } = await pair()
    const other = await token("Other")

    await setToolAccess(ctx, other.id, mail, "run", "allowed")
    await setToolAccessShared(ctx, other.id, mail, "run", true)
    expect(await level(claude.id, mail)).toBe("allowed")

    // The group's own ask overrides it, as a token's does.
    await setToolAccess(ctx, group, mail, "run", "ask")
    expect(await level(claude.id, mail)).toBe("ask")
    await expect(
      setToolAccessShared(ctx, claude.id, mail, "run", true),
    ).rejects.toThrow("group sets this level")
    expect(await level(other.id, mail)).toBe("allowed")
  })

  it("takes a member's own level when the owner shares it", async () => {
    const mail = await server("Mail")
    const { claude, chatgpt } = await pair()
    const target = { kind: "tool", serverId: mail, tool: "run" } as const

    await setToolAccess(ctx, claude.id, mail, "run", "allowed")
    expect(await level(chatgpt.id, mail)).toBe("ask")
    await shareWithGroup(ctx, claude.id, target)
    expect(await level(chatgpt.id, mail)).toBe("allowed")
    expect((await loadToolAccess(ctx, claude.id)).own.size).toBe(0)
    await expect(shareWithGroup(ctx, claude.id, target)).rejects.toThrow(
      "no level of its own",
    )
  })

  it("keeps a switch a member has of its own through any change to the group", async () => {
    const { claude, chatgpt, group } = await pair({ runCode: true })

    await save(claude.id, { runCode: false })
    expect(await ownDifferences(ctx, claude.id, new Map())).toEqual([
      { part: "runCode", on: false },
    ])

    // The two agree for a while, and part again: still its own.
    await save(group, { runCode: false })
    await save(group, { runCode: true, keepMemories: true })
    expect(await getApiToken(ctx, claude.id)).toMatchObject({
      runCode: false,
      keepMemories: true,
    })
    expect((await getApiToken(ctx, chatgpt.id)).runCode).toBe(true)

    await followGroupReach(ctx, claude.id, "runCode")
    expect((await getApiToken(ctx, claude.id)).runCode).toBe(true)
  })

  it("keeps a member's own servers and skills, one by one", async () => {
    const [mail, files, home] = [
      await server("Mail"),
      await server("Files"),
      await server("Home"),
    ]
    const { claude, chatgpt, group } = await pair({
      allowAllServers: false,
      serverIds: [mail, files],
    })

    // Without Files, with Home, whatever the group has.
    await save(claude.id, { serverIds: [mail, home] })
    expect(await reaches(claude.id)).toEqual(["Home", "Mail"])
    const news = await server("News")
    await save(group, { serverIds: [files, news] })
    expect(await reaches(claude.id)).toEqual(["Home", "News"])
    expect(await reaches(chatgpt.id)).toEqual(["Files", "News"])
    expect(await ownDifferences(ctx, claude.id, new Map())).toEqual([
      { part: "servers", all: null, with: ["Home"], without: ["Files"] },
    ])

    // A group that comes to reach every one does not bring Files back.
    await save(group, { allowAllServers: true })
    expect(await reaches(chatgpt.id)).toBe("all")
    expect(await reaches(claude.id)).toEqual(["Home", "Mail", "News"])

    // One it asked for and the owner agreed to is its own.
    await save(group, { allowAllServers: false, serverIds: [mail] })
    const made = await server("Made")
    await addToReach(ctx, chatgpt.id, { serverId: made })
    await save(group, { serverIds: [mail, news] })
    expect(await reaches(chatgpt.id)).toEqual(["Made", "Mail", "News"])

    const skill = await createSkill(ctx, {
      name: "greet",
      description: "How to greet.",
      tools: [],
      body: "Say hello.",
    })
    await setTokenSkills(ctx, group, { all: false, skillIds: [] })
    expect((await tokenSkills(ctx, claude.id)).all).toBe(false)
    await setTokenSkills(ctx, claude.id, { all: false, skillIds: [skill.id] })
    await setTokenSkills(ctx, group, { all: false, skillIds: [] })
    expect((await tokenSkills(ctx, claude.id)).skillIds).toEqual([skill.id])
  })

  it("decides web pages, scripts and folders the same way", async () => {
    const store = await ensureOwnStore(ctx)
    const { claude, chatgpt, group } = await pair({ webFetch: true })
    const site = async (id: string, host: string) =>
      (await decideSite({ ctx, tokenId: id }, host, "GET")).access

    // A site the token met before the group had a level is no override.
    expect(await site(claude.id, "example.com")).toBe("ask")
    await setFetchSite(ctx, group, "example.com", "blocked")
    await setFetchMethod(ctx, group, "GET", "allowed")
    await setFetchPrivate(ctx, group, "allowed")
    expect(await site(claude.id, "example.com")).toBe("blocked")
    expect(await site(claude.id, "example.org")).toBe("allowed")
    expect(await privateAllowedFor(ctx, claude.id)).toBe(true)
    await expect(
      setFetchRuleShared(ctx, claude.id, "method", "GET", true),
    ).rejects.toThrow("group sets this level")

    await setFetchMethod(ctx, claude.id, "GET", "ask")
    await setFetchPrivate(ctx, claude.id, "blocked")
    expect(await site(claude.id, "example.org")).toBe("ask")
    expect(await privateAllowedFor(ctx, claude.id)).toBe(false)
    expect(await site(chatgpt.id, "example.org")).toBe("allowed")
    expect(
      (await listFetchRules(ctx, claude.id)).methods.find(
        (method) => method.group === "GET",
      ),
    ).toMatchObject({ access: "ask", own: "ask", inGroup: "allowed" })

    await writeScriptAccess(ctx, claude.id, "example.com", "allowed")
    await writeScriptReach(ctx, claude.id, "example.com", ["cdn.example.net"])
    await shareWithGroup(ctx, claude.id, {
      kind: "script",
      site: "example.com",
    })
    expect(await decideScript(ctx, chatgpt.id, "example.com")).toBe("allowed")
    expect(await allowedReach(ctx, chatgpt.id, "example.com")).toEqual(
      new Set(["cdn.example.net"]),
    )

    const folder = { storeId: store, path: "Private" }
    await writeFolderLevel(ctx, {
      ...folder,
      tokenId: group,
      access: "blocked",
    })
    await writeFolderLevel(ctx, {
      ...folder,
      tokenId: claude.id,
      access: "ask",
    })
    await writeFolderLevel(ctx, { ...folder, tokenId: null, access: "allowed" })
    const at = async (id: string) =>
      (await loadStoreLevels(ctx, id, store)).get("Private")
    expect([await at(claude.id), await at(chatgpt.id)]).toEqual([
      "ask",
      "blocked",
    ])
  })

  it("does not share a site that goes by method, which would lift a block for all tokens", async () => {
    const { claude, chatgpt } = await pair({ webFetch: true })
    const other = await token("Other")
    const target = { kind: "site", key: "example.com" } as const
    const site = async (id: string) =>
      (await decideSite({ ctx, tokenId: id }, "example.com", "GET")).access

    // Claude only met it; the block for all tokens came later.
    expect(await site(claude.id)).toBe("ask")
    await setFetchSite(ctx, other.id, "example.com", "blocked")
    await setFetchRuleShared(ctx, other.id, "site", "example.com", true)
    expect(await site(chatgpt.id)).toBe("blocked")

    await expect(shareWithGroup(ctx, claude.id, target)).rejects.toThrow(
      "no level to share",
    )
    expect(await site(chatgpt.id)).toBe("blocked")
    expect(await site(claude.id)).toBe("ask")

    // A level the owner set is still theirs to share.
    await setFetchSite(ctx, claude.id, "example.com", "allowed")
    await shareWithGroup(ctx, claude.id, target)
    expect(await site(chatgpt.id)).toBe("allowed")
  })

  it("keeps a site blocked for all tokens blocked, whoever only met it before", async () => {
    const claude = await token("Claude", { webFetch: true })
    const chatgpt = await token("ChatGPT", { webFetch: true })
    const other = await token("Other")
    const site = async (id: string) =>
      (await decideSite({ ctx, tokenId: id }, "example.com", "GET")).access

    await setFetchMethod(ctx, claude.id, "GET", "allowed")
    expect(await site(claude.id)).toBe("allowed")
    await setFetchSite(ctx, other.id, "example.com", "blocked")
    await setFetchRuleShared(ctx, other.id, "site", "example.com", true)
    expect(await site(chatgpt.id)).toBe("blocked")
    const before = await site(claude.id)

    const { id: group } = await createTokenGroup(ctx, {
      name: "Chats",
      baseId: claude.id,
    })
    await joinTokenGroup(ctx, chatgpt.id, group)
    expect(await site(chatgpt.id)).toBe("blocked")
    expect(await site(group)).toBe("blocked")
    // Nothing changes for the token it was made from.
    expect(await site(claude.id)).toBe(before)

    // One that met it too brings no line of its own along either.
    const third = await token("Third", { webFetch: true })
    await db().webFetchRule.deleteMany({ where: { scope: "all" } })
    await site(third.id)
    await setFetchSite(ctx, other.id, "example.com", "blocked")
    await setFetchRuleShared(ctx, other.id, "site", "example.com", true)
    await joinTokenGroup(ctx, third.id, group)
    expect(await site(third.id)).toBe("blocked")
  })

  it("takes servers from a member kept from one, when the group is narrowed", async () => {
    const mail = await server("Mail")
    const files = await server("Files")
    const home = await server("Home")
    const { claude, chatgpt, group } = await pair()

    await save(claude.id, { allowAllServers: false, serverIds: [mail, files] })
    const asked = await server("Asked")
    await addToReach(ctx, claude.id, { serverId: asked })
    expect(await ownDifferences(ctx, claude.id, new Map())).toEqual([
      {
        part: "servers",
        all: false,
        with: ["Asked", "Files", "Mail"],
        without: [],
      },
    ])

    await save(group, { allowAllServers: false, serverIds: [mail, home] })
    expect(await reaches(chatgpt.id)).toEqual(["Home", "Mail"])
    // Not Files, which was the group's; the one it asked for is its own.
    expect(await reaches(claude.id)).toEqual(["Asked", "Mail"])
    expect(await ownDifferences(ctx, claude.id, new Map())).toEqual([
      { part: "servers", all: null, with: ["Asked"], without: ["Home"] },
    ])

    // With every one again, its own choice among them stands.
    await save(group, { allowAllServers: true })
    expect(await reaches(claude.id)).toEqual(["Asked", "Files", "Mail"])
  })

  it("changes nothing for a token that leaves, nor when it is removed", async () => {
    const store = await ensureOwnStore(ctx)
    const mail = await server("Mail", ["run", "send"])
    const { claude, chatgpt, group } = await pair({ runCode: true })
    await setToolAccess(ctx, group, mail, "run", "blocked")
    await setToolAccess(ctx, group, mail, "send", "allowed")
    await setToolAccess(ctx, claude.id, mail, "send", "ask")
    await setFetchSite(ctx, group, "example.com", "blocked")
    await writeFolderLevel(ctx, {
      storeId: store,
      path: "Private",
      tokenId: group,
      access: "blocked",
    })
    const has = async (id: string) => [
      await level(id, mail),
      await level(id, mail, "send"),
      (await decideSite({ ctx, tokenId: id }, "example.com", "GET")).access,
      (await loadStoreLevels(ctx, id, store)).get("Private"),
      (await getApiToken(ctx, id)).runCode,
    ]
    const before = ["blocked", "ask", "blocked", "blocked", true]
    expect(await has(claude.id)).toEqual(before)

    await leaveTokenGroup(ctx, claude.id)
    expect(await has(claude.id)).toEqual(before)
    await setToolAccess(ctx, group, mail, "run", "allowed")
    expect(await level(claude.id, mail)).toBe("blocked")

    await deleteTokenGroup(ctx, group)
    expect(await listTokenGroups(ctx)).toEqual([])
    expect(await has(chatgpt.id)).toEqual([
      "allowed",
      "allowed",
      "blocked",
      "blocked",
      true,
    ])
    expect((await getApiToken(ctx, chatgpt.id)).groupId).toBeNull()
  })

  it("is copied with a member's own by Copy access, and never copied over", async () => {
    const mail = await server("Mail", ["run", "send"])
    const { claude, group } = await pair()
    const other = await token("Other")
    await setToolAccess(ctx, group, mail, "run", "allowed")
    await setToolAccess(ctx, group, mail, "send", "allowed")
    await setToolAccess(ctx, claude.id, mail, "send", "blocked")

    await copyTokenAccess(ctx, other.id, claude.id)
    expect(await level(other.id, mail)).toBe("allowed")
    expect(await level(other.id, mail, "send")).toBe("blocked")
    await expect(copyTokenAccess(ctx, claude.id, other.id)).rejects.toThrow(
      "out of the group first",
    )
  })

  it("is no token: not listed, revoked or deleted as one", async () => {
    const { claude, chatgpt, group } = await pair()

    expect((await listApiTokens(ctx)).map((each) => each.name).sort()).toEqual([
      "ChatGPT",
      "Claude",
    ])
    await expect(revokeApiToken(ctx, group)).rejects.toThrow()
    await expect(deleteApiToken(ctx, group)).rejects.toThrow()
    await expect(joinTokenGroup(ctx, group, group)).rejects.toThrow()
    await expect(joinTokenGroup(ctx, claude.id, chatgpt.id)).rejects.toThrow()

    // A revoked member keeps its row as history; the group lives on.
    expect(await revokeAllApiTokens(ctx)).toBe(2)
    const mail = await server("Mail")
    await setToolAccess(ctx, group, mail, "run", "allowed")
    expect((await listTokenGroups(ctx))[0]!.members).toEqual([])
  })
})

describe("a member's reach", () => {
  const existing = new Set(["a", "b", "c"])
  const some = (...ids: string[]): Reach => ({ all: false, ids: new Set(ids) })
  const every: Reach = { all: true, ids: new Set() }
  const none: OwnReach = { ids: {} }

  it("comes out as the owner set it, whatever the group and it had", () => {
    const groups = [every, some(), some("a"), some("a", "b")]
    const owns: OwnReach[] = [
      none,
      { all: true, ids: {} },
      { all: false, ids: { a: true, b: false, c: false } },
      { all: false, picked: ["a", "b"], ids: { c: false } },
      { ids: { a: false, c: true } },
    ]
    const wanted = [every, some(), some("b"), some("a", "b", "c")]

    for (const base of groups) {
      for (const prior of owns) {
        for (const want of wanted) {
          const own = ownReach(base, prior, want, existing)
          expect(effectiveReach(base, own, existing)).toEqual(want)
        }
      }
    }
  })

  it("does not take a server added later when only some were chosen", () => {
    const own = ownReach(every, none, some("a"), existing)
    const later = new Set([...existing, "d"])
    expect(effectiveReach(every, own, later)).toEqual(some("a"))
  })

  it("follows the group again once set back to it", () => {
    const own = ownReach(some("a"), none, some("b"), existing)
    expect(ownReach(some("a"), own, some("a"), existing)).toEqual(none)
  })
})
