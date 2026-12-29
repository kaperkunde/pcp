import { randomUUID } from "node:crypto"

import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { createCalendarAccount } from "./caldav/accounts"
import { storeTools } from "./catalogue"
import type { VaultContext } from "./context"
import { db } from "./db"
import { cloneServer } from "./definitions"
import { createEndpoint } from "./endpoints"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import {
  decidePermission,
  defaultExecutor,
  getPermissionView,
  type PermissionExecutor,
} from "./permissions"
import { setPersonalNote } from "./personal-notes"
import { createSecret } from "./secrets"
import {
  createServer,
  getServer,
  setServerStatus,
  updateServer,
} from "./servers"
import { ensureOwnStore } from "./storage/roots"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { accessKey, loadToolAccess, writeToolAccess } from "./tool-access"
import { setupVault } from "./vault"
import { saveWrapperByOwner } from "./wrappers/admin"

// change_server and remove_server, as an assistant meets them through
// execute: each always asks, shows what changes, makes only that once the
// owner agrees while the server is as it was, and refuses what is another
// tool's or the owner's alone before anyone is asked.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client | undefined
let tokenId: string
let synced: string[]
const executor: PermissionExecutor = {
  ...defaultExecutor,
  async syncTools(_ctx, server) {
    synced.push(server.id)
    return { status: "ok" as const, message: "", toolCount: 1 }
  },
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  synced = []
})

afterEach(async () => {
  await client?.close()
  client = undefined
  await cleanup()
})

/** An MCP server with one tool, sending a secret. */
async function postcards() {
  const { id: secretId } = await createSecret(ctx, {
    name: "Postcards key",
    value: "pc_live_0123456789",
  })
  const { id } = await createServer(ctx, {
    name: "Postcards",
    url: "https://postcards.example/mcp",
    description: "Sends postcards.",
    authType: "header",
    authSecretId: secretId,
    authHeaderName: "Authorization",
    authValueTemplate: "Bearer {{secret}}",
  })
  await storeTools(ctx, id, [
    {
      name: "send",
      description: "Send one.",
      inputSchema: { type: "object" },
    },
  ])

  return { ...(await getServer(ctx, id)), secretId }
}

async function connect(serverIds?: string[]) {
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: !serverIds,
    serverIds: serverIds ?? [],
  })
  const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  tokenId = scope.tokenId
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(scope, await loadGatewayServers(scope)).connect(
    serverSide,
  )
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
}

async function call(tool: string, args: Record<string, unknown>) {
  const result = await client!.callTool(
    entryCall(tool, {
      ...(tool.endsWith("_server") ? { reason: "Tidying up." } : {}),
      ...args,
    }),
  )

  return {
    isError: result.isError === true,
    text: (result.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join(""),
  }
}

async function newest() {
  const row = await db().permissionRequest.findFirstOrThrow({
    orderBy: { createdAt: "desc" },
  })

  return {
    row,
    view: (await getPermissionView(ctx, row.id, { publicUrl: PUBLIC_URL }))!,
  }
}

const allow = (id: string) =>
  decidePermission(ctx, id, "allow_once", { publicUrl: PUBLIC_URL }, executor)

const requests = () => db().permissionRequest.count()

describe("change_server", () => {
  it("asks for a name, short name, description and tool description, and makes just those", async () => {
    const server = await postcards()
    await connect()
    await writeToolAccess(ctx, tokenId, server.id, "send", "allowed")

    const asked = await call("change_server", {
      server: "postcards",
      name: "Cards",
      short_name: "cards",
      description: "Posts paper cards.",
      tool_descriptions: { send: "Post a card to an address." },
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("Not done yet")
    expect((await getServer(ctx, server.id)).name).toBe("Postcards")

    const { row, view } = await newest()
    expect(row).toMatchObject({ kind: "server_change", serverId: server.id })
    expect(view.title).toBe("Change Postcards?")
    expect(view.decisions.map((each) => each.label)).toEqual([
      "Change it",
      "Not now",
    ])
    const lines = view.lines.join("\n")
    expect(lines).toContain("Name: Postcards → Cards")
    expect(lines).toContain("Short name: postcards → cards")
    expect(lines).toContain("Sends postcards.")
    expect(lines).toContain("Posts paper cards.")
    expect(lines).toContain("Send one.")
    expect(lines).toContain("Post a card to an address.")
    expect(lines).toContain("Tidying up.")

    expect((await allow(row.id)).isError).not.toBe(true)
    const after = await getServer(ctx, server.id)
    expect(after).toMatchObject({
      name: "Cards",
      slug: "cards",
      description: "Posts paper cards.",
      url: server.url,
      authSecretId: server.secretId,
      enabled: true,
    })
    expect(after.tools[0]!.descriptionOverride).toBe(
      "Post a card to an address.",
    )
    const levels = await loadToolAccess(ctx, tokenId)
    expect(levels.own.get(accessKey(server.id, "send"))).toBe("allowed")
  })

  it("turns a server off and on again, reading its tools as the owner's switch does", async () => {
    const server = await postcards()
    await connect()

    await call("change_server", { server: "postcards", enabled: false })
    const off = await newest()
    expect(off.view.title).toBe("Turn Postcards off?")
    await allow(off.row.id)
    expect((await getServer(ctx, server.id)).enabled).toBe(false)
    expect(synced).toEqual([])

    // One that is off is still found by its short name.
    await call("change_server", { server: "postcards", enabled: true })
    const on = await newest()
    expect(on.view.title).toBe("Turn Postcards on?")
    expect(on.view.lines.join("\n")).toContain("1: send")
    await allow(on.row.id)
    expect((await getServer(ctx, server.id)).enabled).toBe(true)
    expect(synced).toEqual([server.id])
  })

  it("changes nothing once the server changed since it was asked", async () => {
    const server = await postcards()
    await connect()
    await call("change_server", { server: "postcards", name: "Cards" })
    const { row } = await newest()

    await updateServer(ctx, server.id, {
      name: "Postcards",
      url: "https://elsewhere.example/mcp",
      description: server.description,
      authType: "none",
    })

    const { view } = await newest()
    expect(view.warning).toContain("changed since the assistant asked")
    expect((await allow(row.id)).isError).toBe(true)
    expect((await getServer(ctx, server.id)).name).toBe("Postcards")
  })

  it("names the servers that share the description it changes", async () => {
    const server = await postcards()
    const { id: twin } = await cloneServer(ctx, server.id, {
      name: "Second",
      url: "https://second.example/mcp",
      authType: "none",
    })
    await connect()
    await call("change_server", { server: "postcards", description: "Both." })
    const { row, view } = await newest()
    expect(view.lines.join("\n")).toContain("change on second too")
    await allow(row.id)
    expect((await getServer(ctx, twin)).description).toBe("Both.")
  })

  it("refuses before asking what cannot be, or is another tool's", async () => {
    await postcards()
    await createEndpoint(ctx, {
      name: "Pets",
      specSource: "upload",
      specText: JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Pets" },
        paths: { "/pets": { get: { operationId: "listPets" } } },
      }),
      baseUrl: "https://pets.example",
      readOnly: false,
      authType: "none",
    })
    await connect()

    for (const [args, says] of [
      [{ server: "postcards" }, "Nothing to change"],
      [{ server: "postcards", short_name: "pcp" }, "PCP's own tools"],
      [{ server: "postcards", short_name: "pets" }, "already called pets"],
      [{ server: "postcards", short_name: "Not A Slug" }, "lowercase"],
      [{ server: "postcards", name: "Two\nlines" }, "line breaks"],
      [{ server: "postcards", description: "a\u200bb" }, "does not show"],
      [{ server: "postcards", description: "x".repeat(1001) }, "1000"],
      [{ server: "postcards", tool_descriptions: { nope: "x" } }, "no tool"],
      [{ server: "pets", name: "Animals" }, "update_endpoint"],
      [{ server: "nowhere", name: "X" }, "No server called nowhere"],
    ] as const) {
      const refused = await call("change_server", args)
      expect(refused.isError, says).toBe(true)
      expect(refused.text).toContain(says)
    }

    const same = await call("change_server", {
      server: "postcards",
      name: "Postcards",
      enabled: true,
    })
    expect(same.text).toContain("Nothing to propose")
    expect(await requests()).toBe(0)
  })

  it("turns read-only on and off for an account, and reads its tools again", async () => {
    const { id: secretId } = await createSecret(ctx, {
      name: "Calendar password",
      value: "app-password",
    })
    const { id } = await createCalendarAccount(ctx, {
      name: "Calendar",
      url: "https://dav.example/",
      readOnly: false,
      authType: "basic",
      authUsername: "ada",
      authSecretId: secretId,
    })
    await connect()

    for (const on of [true, false]) {
      synced = []
      await connect()
      await call("change_server", { server: "calendar", read_only: on })
      const { row, view } = await newest()
      expect(view.lines.join("\n")).toContain(
        on ? "Read-only: off → on" : "Read-only: on → off",
      )
      expect((await getServer(ctx, id)).readOnly).toBe(!on)
      await allow(row.id)
      expect((await getServer(ctx, id)).readOnly).toBe(on)
      expect(synced).toEqual([id])
    }

    await connect()
    expect(
      (
        await call("change_server", {
          server: "calendar",
          read_only: false,
          enabled: true,
        })
      ).text,
    ).toContain("Nothing to propose")
  })

  it("disconnects an OAuth sign-in, and only the one it showed", async () => {
    const { id } = await createServer(ctx, {
      name: "Cloud",
      url: "https://cloud.example/mcp",
      authType: "oauth",
    })
    const signIn = async () => {
      const tokens = await db().secret.create({
        data: {
          id: randomUUID(),
          vaultId: ctx.vaultId,
          plainName: `oauth/${id}/${randomUUID()}`,
          kind: "oauth",
          ciphertext: Buffer.from("x"),
        },
      })
      await db().mcpServer.update({
        where: { id },
        data: { oauthTokensId: tokens.id, oauthConnectedAt: new Date() },
      })
      // The gateway reads its servers anew for each request.
      await connect()
      return tokens.id
    }
    await connect()
    expect(
      (await call("change_server", { server: "cloud", disconnect: true })).text,
    ).toContain("Nothing to propose")

    await signIn()
    await call("change_server", { server: "cloud", disconnect: true })
    const stale = await newest()
    const tokensId = await signIn()
    expect((await allow(stale.row.id)).isError).toBe(true)
    expect((await getServer(ctx, id)).oauthTokensId).toBe(tokensId)

    await call("change_server", { server: "cloud", disconnect: true })
    const { row, view } = await newest()
    expect(view.warning).toContain("until you connect it again")
    expect((await allow(row.id)).isError).not.toBe(true)
    expect(await getServer(ctx, id)).toMatchObject({
      oauthTokensId: null,
      oauthConnectedAt: null,
    })
    expect(await db().secret.count({ where: { id: tokensId } })).toBe(0)
  })

  it("clears the alert it showed, not a newer one or one that needs a sign-in", async () => {
    const server = await postcards()
    await connect()
    expect(
      (await call("change_server", { server: "postcards", clear_alert: true }))
        .text,
    ).toContain("Nothing to propose")

    await setServerStatus(ctx, server.id, "error", "It is down.")
    await connect()
    await call("change_server", { server: "postcards", clear_alert: true })
    const stale = await newest()
    expect(stale.view.lines.join("\n")).toContain("It is down.")
    await setServerStatus(ctx, server.id, "error", "It is worse.")
    await connect()
    expect((await allow(stale.row.id)).isError).toBe(true)

    await call("change_server", { server: "postcards", clear_alert: true })
    await allow((await newest()).row.id)
    expect(await getServer(ctx, server.id)).toMatchObject({
      status: "ok",
      statusMessage: "",
    })

    await db().mcpServer.update({
      where: { id: server.id },
      data: { authType: "oauth" },
    })
    await setServerStatus(ctx, server.id, "auth_required", "Connect it.")
    await connect()
    const refused = await call("change_server", {
      server: "postcards",
      clear_alert: true,
    })
    expect(refused.isError).toBe(true)
  })

  it("refuses read-only and disconnecting where a server has neither", async () => {
    await postcards()
    const storeId = await ensureOwnStore(ctx)
    await connect()
    const store = (await getServer(ctx, storeId)).slug

    for (const [args, says] of [
      [{ server: "postcards", read_only: true }, "no read-only setting"],
      [{ server: store, read_only: true }, "PCP's own store"],
      [{ server: "postcards", disconnect: true }, "nothing to disconnect"],
    ] as const) {
      const refused = await call("change_server", args)
      expect(refused.isError, says).toBe(true)
      expect(refused.text).toContain(says)
    }

    expect(await requests()).toBe(0)
  })

  it("asks again when an endpoint it would turn on changed meanwhile", async () => {
    const { id } = await createEndpoint(ctx, {
      name: "Pets",
      specSource: "upload",
      specText: JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Pets" },
        paths: { "/pets": { get: { operationId: "listPets" } } },
      }),
      baseUrl: "https://pets.example",
      readOnly: false,
      authType: "none",
    })
    await db().mcpServer.update({ where: { id }, data: { enabled: false } })
    await connect()
    await call("change_server", { server: "pets", enabled: true })
    const { row } = await newest()
    const { changeEndpoint } = await import("./endpoints")
    await changeEndpoint(ctx, id, {
      patches: [
        {
          op: "add",
          path: "/paths/~1pets/delete",
          value: { operationId: "deletePets" },
        },
      ],
    })

    expect((await allow(row.id)).isError).toBe(true)
    expect((await getServer(ctx, id)).enabled).toBe(false)
  })
})

describe("remove_server", () => {
  it("shows what goes and what still calls it, removes it on the yes, and keeps the secret and the answer", async () => {
    const server = await postcards()
    await setPersonalNote(ctx, "server", server.id, "Mine.")
    await saveWrapperByOwner(ctx, null, {
      name: "Greetings",
      description: "Greets.",
      tools: [
        {
          name: "greet",
          description: "Greet.",
          inputSchema: { type: "object", properties: {} },
          program: 'return await pcp.call("postcards", "send", {})',
          calls: ["postcards/send"],
        },
      ],
    })
    await connect()

    const asked = await call("remove_server", { server: "postcards" })
    expect(asked.text).toContain("Not done yet")
    const { row, view } = await newest()
    expect(row.serverId).toBeNull()
    expect(view.title).toBe("Remove Postcards from PCP?")
    expect(view.decisions[0]!.label).toBe("Remove it")
    expect(view.warning).toContain("the wrappers greetings")

    expect((await allow(row.id)).isError).not.toBe(true)
    await expect(getServer(ctx, server.id)).rejects.toThrow()
    expect(await db().secret.count({ where: { id: server.secretId } })).toBe(1)

    // The request outlives the server, so the assistant hears how it went.
    const heard = await call("check_permission", { id: row.id })
    expect(heard.text).toContain("was removed from PCP")
  })

  it("is Destructive: execute_write refuses it", async () => {
    await postcards()
    await connect()
    const refused = await client!.callTool({
      name: "execute_write",
      arguments: {
        tool: "remove_server",
        arguments: { server: "postcards", reason: "x" },
      },
    })
    expect(refused.isError).toBe(true)
    expect(await requests()).toBe(0)
  })

  it("leaves a wrapper, PCP's own store and a server out of reach alone", async () => {
    const server = await postcards()
    await saveWrapperByOwner(ctx, null, {
      name: "Greetings",
      description: "Greets.",
      tools: [
        {
          name: "greet",
          description: "Greet.",
          inputSchema: { type: "object", properties: {} },
          program: "return 1",
          calls: ["postcards/send"],
        },
      ],
    })
    const storeId = await ensureOwnStore(ctx)
    const wrapper = await db().mcpServer.findFirstOrThrow({
      where: { kind: "wrapper" },
    })
    const slugOf = async (id: string) => (await getServer(ctx, id)).slug
    await connect([storeId, wrapper.id])

    const about = async (slug: string) =>
      (await call("remove_server", { server: slug })).text

    expect(await about(await slugOf(wrapper.id))).toContain("delete_wrapper")
    expect(await about(await slugOf(storeId))).toContain(
      "the owner removes it on its page",
    )
    expect(await about(server.slug)).toContain("No server called postcards")
    expect(await requests()).toBe(0)
  })
})
