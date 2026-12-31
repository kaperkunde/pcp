import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createApiToken, getApiToken, resolveApiToken } from "./api-tokens"
import { writeScriptAccess, writeScriptReach } from "./browser-scripts"
import type { VaultContext } from "./context"
import { db } from "./db"
import { buildGatewayServer } from "./gateway"
import { decidePermission, getPermissionView } from "./permissions"
import { createServer } from "./servers"
import { createSkill, setTokenSkills } from "./skills"
import { writeFolderLevel } from "./storage/folder-levels"
import { ensureOwnStore } from "./storage/roots"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import {
  createTokenGroup,
  joinTokenGroup,
  listTokenGroups,
} from "./token-groups"
import { setToolAccess } from "./tool-access"
import {
  applyTokenGroupChange,
  proposeTokenGroupChange,
} from "./token-group-changes"
import { setupVault } from "./vault"
import {
  decideSite,
  setFetchMethod,
  setFetchRuleShared,
  setFetchSite,
} from "./web-fetch"

vi.mock("./request-log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./request-log")>()),
  appendRequestLog: vi.fn(async () => {}),
}))

// Groups of tokens as an assistant reads and proposes them: by name only,
// and made by the owner alone.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
let mail: string
let claude: { id: string; token: string }
let chatgpt: { id: string; token: string }

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: mail } = await createServer(ctx, {
    name: "Mail",
    url: "https://mail.example.com/mcp",
    authType: "none",
  }))

  for (const tool of ["read", "send", "wipe"]) {
    await db().mcpTool.create({
      data: {
        id: randomUUID(),
        serverId: mail,
        plainName: tool,
        plainDescription: `${tool} does one thing.`,
        plainInputSchema: JSON.stringify({ type: "object" }),
      },
    })
  }

  claude = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    runCode: true,
  })
  chatgpt = await createApiToken(ctx, {
    name: "ChatGPT",
    allowAllServers: true,
    shareFiles: true,
  })
  await setToolAccess(ctx, claude.id, mail, "send", "allowed")
  await setToolAccess(ctx, chatgpt.id, mail, "wipe", "allowed")
  await setFetchMethod(ctx, claude.id, "GET", "allowed")
  await setFetchSite(ctx, chatgpt.id, "example.com", "allowed")

  // Asked by a third, which may do everything PCP lets a token do.
  const asker = await createApiToken(ctx, {
    name: "Asker",
    allowAllServers: true,
    manageEndpoints: true,
    manageWrappers: true,
  })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(
    { ...(await resolveApiToken(asker.token))!, publicUrl: PUBLIC_URL },
    [],
  ).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
})

afterEach(async () => {
  await client.close()
  await cleanup()
})

async function call(tool: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool(entryCall(tool, args))

  return {
    isError: result.isError === true,
    first: (result.content as Array<{ text: string }>)[0]!.text,
    text: JSON.stringify([result.content, result.structuredContent ?? null]),
    value: result.structuredContent as Record<string, unknown> | undefined,
  }
}

/** Proposes, and hands back the request with what the assistant was told. */
async function propose(args: Record<string, unknown>) {
  const told = await call("propose_token_group", {
    note: "To keep them in step.",
    ...args,
  })
  expect(told.isError, told.text).toBe(false)
  const row = await db().permissionRequest.findFirstOrThrow({
    where: { kind: "token_group_change", status: "pending" },
  })

  return { ...told, id: row.id }
}

const members = async () =>
  (await listTokenGroups(ctx)).map((group) => [
    group.name,
    group.members.map((member) => member.name),
  ])

const shown = async (id: string) =>
  (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))!

/** The owner's yes, and the request as it is then. */
async function agree(id: string) {
  await decidePermission(ctx, id, "allow_once", { publicUrl: PUBLIC_URL })
  return shown(id)
}

describe("list_token_groups", () => {
  it("names the tokens and groups, and nothing else of them", async () => {
    await createTokenGroup(ctx, { name: "Chats", baseId: claude.id })
    const phone = await createApiToken(ctx, {
      name: "Phone",
      allowAllServers: true,
    })
    await db().apiToken.update({
      where: { id: phone.id },
      data: { voiceDevice: true },
    })
    const listed = await call("list_token_groups")

    expect(JSON.parse(listed.first)).toEqual({
      tokens: [
        { name: "Claude", group: "Chats", this_token: false },
        { name: "ChatGPT", group: null, this_token: false },
        { name: "Asker", group: null, this_token: true },
      ],
      groups: ["Chats"],
    })
    for (const hidden of [claude.id, claude.token, "Allowed", "Mail"]) {
      expect(listed.text).not.toContain(hidden)
    }
  })
})

describe("propose_token_group", () => {
  it("asks the owner, who sees what each token gains and loses, and makes it as shown", async () => {
    const { id, text } = await propose({
      group: "Chats",
      create_from: "Claude",
      add: ["ChatGPT"],
    })

    // Nothing is changed, and the assistant learns nothing of the levels.
    expect(text).toContain("Not done yet")
    expect(await members()).toEqual([])
    const checked = await call("check_permission")
    for (const told of [text, checked.text]) {
      for (const hidden of [
        "Mail",
        "wipe",
        "example.com",
        "gains",
        "Run code",
      ]) {
        expect(told).not.toContain(hidden)
      }
    }

    const view = await shown(id)
    expect(view.decisions.map((each) => each.value)).toEqual([
      "allow_once",
      "decline",
    ])
    expect(view.tokenGroup).toEqual({
      moved: false,
      effects: [
        {
          name: "Claude",
          change: "starts",
          from: null,
          gains: [],
          loses: [],
          changes: [],
        },
        {
          name: "ChatGPT",
          change: "joins",
          from: null,
          gains: [
            "Mail, Ask you first → Allowed: send",
            "Run code",
            "Web pages, GET: Ask you first → Allowed",
            "The memories and skills the group Chats keeps, to read, change and delete without asking",
          ],
          loses: [
            "Mail, Allowed → Ask you first: wipe",
            "Move files by link",
            "The site example.com: Allowed → by method",
          ],
          changes: [],
        },
      ],
    })

    const done = await agree(id)
    expect(done.outcomeIsError, String(done.outcome)).toBe(false)
    expect(await members()).toEqual([["Chats", ["Claude", "ChatGPT"]]])
    const heard = await call("check_permission", { id })
    expect(heard.text).toContain("The owner agreed")
    expect(heard.text).not.toContain("wipe")
    expect(await getApiToken(ctx, chatgpt.id)).toMatchObject({
      runCode: true,
      shareFiles: false,
    })
  })

  it("shows servers, skills, sites, scripts and folders that change too", async () => {
    const store = await ensureOwnStore(ctx)
    const files = await createServer(ctx, {
      name: "Notes",
      url: "https://notes.example.com/mcp",
      authType: "none",
    })
    const skill = await createSkill(ctx, {
      name: "greet",
      description: "How to greet.",
      tools: [],
      body: "Say hello.",
    })
    const narrow = await createApiToken(ctx, {
      name: "Narrow",
      allowAllServers: false,
      serverIds: [files.id],
    })
    await setTokenSkills(ctx, narrow.id, { all: false, skillIds: [] })
    await setTokenSkills(ctx, claude.id, { all: false, skillIds: [skill.id] })
    // Below a folder with a level, one of its own counts against that.
    const folder = (path: string, tokenId: string, access: "ask" | "blocked") =>
      writeFolderLevel(ctx, { storeId: store, path, tokenId, access })
    await folder("Work", claude.id, "blocked")
    await folder("Work/Open", narrow.id, "ask")
    await writeScriptAccess(ctx, claude.id, "example.org", "allowed")
    await writeScriptReach(ctx, claude.id, "example.org", ["cdn.example.net"])
    // Blocked for all: a site Claude only met is no level of the group's.
    await decideSite({ ctx, tokenId: claude.id }, "blocked.example", "GET")
    await setFetchSite(ctx, narrow.id, "blocked.example", "blocked")
    await setFetchRuleShared(ctx, narrow.id, "site", "blocked.example", true)

    const { id } = await propose({
      group: "Chats",
      create_from: "Claude",
      add: ["Narrow"],
    })
    const joins = (await shown(id)).tokenGroup!.effects[1]!
    expect(joins.gains).toEqual(
      expect.arrayContaining([
        "Every server, also ones you add later",
        "The server Mail",
        "Mail, Allowed: send",
        "Mail, Ask you first: read, wipe",
        "The skill greet",
        "Scripts at example.org: Ask you first → Allowed",
        "Scripts at example.org may reach cdn.example.net",
      ]),
    )
    expect(joins.loses).toEqual([
      "The folder Work in PCP files: no level → Blocked",
      "The folder Work/Open in PCP files: Ask you first → Blocked",
    ])
    expect(JSON.stringify(joins)).not.toContain("blocked.example")
    expect((await agree(id)).outcomeIsError).toBe(false)
    expect(
      (await decideSite({ ctx, tokenId: narrow.id }, "blocked.example", "GET"))
        .access,
    ).toBe("blocked")
  })

  it("adds to a group and takes out of it, and says so when nothing would change", async () => {
    const { id: group } = await createTokenGroup(ctx, {
      name: "Chats",
      baseId: claude.id,
    })
    await createTokenGroup(ctx, { name: "Other", baseId: chatgpt.id })
    const { id } = await propose({
      group: "Chats",
      add: ["ChatGPT"],
      remove: ["Claude"],
    })
    const { tokenGroup } = await shown(id)
    expect(
      tokenGroup!.effects.map(({ name, change, from }) => [name, change, from]),
    ).toEqual([
      ["ChatGPT", "joins", "Other"],
      ["Claude", "leaves", null],
    ])
    await agree(id)
    expect(await members()).toEqual([
      ["Chats", ["ChatGPT"]],
      ["Other", []],
    ])
    // It keeps what it had.
    expect((await getApiToken(ctx, claude.id)).runCode).toBe(true)

    await joinTokenGroup(ctx, claude.id, group)
    const same = await call("propose_token_group", {
      group: "Chats",
      add: ["Claude"],
      note: "Again.",
    })
    expect(same.value).toEqual({ kind: "unchanged" })
  })

  it("changes nothing once what was shown is no longer so, or the owner says no", async () => {
    const args = { group: "Chats", create_from: "Claude", add: ["ChatGPT"] }
    const { id } = await propose(args)
    await setToolAccess(ctx, claude.id, mail, "wipe", "blocked")

    const view = await shown(id)
    expect(view.tokenGroup!.moved).toBe(true)
    const refused = await agree(id)
    expect(refused.outcomeIsError).toBe(true)
    expect(refused.outcome).toContain("nothing was changed")
    expect(await members()).toEqual([])

    const { id: again } = await propose({ ...args, note: "Once more." })
    await decidePermission(ctx, again, "decline", { publicUrl: PUBLIC_URL })
    expect(await members()).toEqual([])
  })

  it("changes nothing when something moves just before the change is made", async () => {
    const ask = (await proposeTokenGroupChange(ctx, {
      group: "Chats",
      create_from: "Claude",
      add: ["ChatGPT"],
      note: "To keep them in step.",
    }))!
    const client = db()
    const start = client.$transaction.bind(client) as (
      ...args: unknown[]
    ) => Promise<unknown>
    const spy = vi.spyOn(client, "$transaction").mockImplementationOnce((async (
      ...args: unknown[]
    ) => {
      await setToolAccess(ctx, claude.id, mail, "wipe", "allowed")
      return start(...args)
    }) as never)

    try {
      await expect(applyTokenGroupChange(ctx, ask)).rejects.toThrow(
        "nothing was changed",
      )
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }

    expect(await members()).toEqual([])
  })

  it("refuses names that do not say which token or group, and offers no way to set a level", async () => {
    await createApiToken(ctx, { name: "ChatGPT", allowAllServers: true })
    await createTokenGroup(ctx, { name: "Chats", baseId: claude.id })
    const refused = async (args: Record<string, unknown>, words: string) => {
      const told = await call("propose_token_group", { note: "Why.", ...args })
      expect(told.isError, told.text).toBe(true)
      expect(told.text).toContain(words)
    }

    await refused({ group: "Chats", add: ["ChatGPT"] }, "More than one token")
    await refused({ group: "Chats", add: ["Nobody"] }, "No token is called")
    await refused({ group: "New", add: ["Asker"] }, "No group is called")
    await refused({ group: "Chats", create_from: "Asker" }, "already")
    await refused(
      { group: "Chats", add: ["Asker"], remove: ["Asker"] },
      "not both",
    )
    await refused(
      { group: "New", create_from: "Asker", remove: ["Claude"] },
      "no tokens to take out",
    )
    await refused(
      { group: "Chats", add: ["Asker"], access: "allowed" },
      "access",
    )
    await refused({ group: "Chats", add: ["Asker"], note: "a\nb" }, "one line")
    expect(await db().permissionRequest.count()).toBe(0)
  })
})
