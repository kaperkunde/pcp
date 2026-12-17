import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { createEndpoint, updateEndpoint } from "./endpoints"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import {
  decidePermission,
  defaultExecutor,
  getPermissionView,
  type PermissionExecutor,
} from "./permissions"
import { readServerNote, setPersonalNote } from "./personal-notes"
import { secretNameWhere } from "./secret-meta"
import { grantSecretScope, readSecretScopes } from "./secret-scope"
import { createSecret, readSecretValue, writeManagedSecret } from "./secrets"
import { createServer, extraAuthHeaders, getServer } from "./servers"
import { entryCall } from "./test-handles"
import { scratchDatabase } from "./test-db"
import { accessKey, loadToolAccess, writeToolAccess } from "./tool-access"
import { setToolTier, toolTier } from "./tool-tiers"
import { setupVault } from "./vault"

// An assistant's proposal of a server's sign-in (#249): change_sign_in, as
// it meets it through execute_write. It always asks, shows the sign-in now
// and after with every secret by name, takes a new secret's value only on
// PCP's page, writes only what the owner was shown while the sign-in is as
// it was, and leaves the tools' levels and tiers and the note alone.

const PUBLIC_URL = "http://localhost:3000"
const OLD_KEY = "orq_live_api_0123456789abcdef"
const NEW_KEY = "orq_live_mgmt_fedcba9876543210"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
let tokenId: string
let oldKeyId: string
let synced: string[]
const executor: PermissionExecutor = {
  ...defaultExecutor,
  async syncTools(_ctx, server) {
    synced.push(server.id)
    return { status: "ok" as const, message: "", toolCount: 1 }
  },
}

function spec(extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Orq", description: "Models, keys and budgets." },
    servers: [{ url: "https://api.orq.example/v2" }],
    paths: {
      "/models": {
        get: { operationId: "listModels", summary: "List models" },
        post: {
          operationId: "enableModel",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
    ...extra,
  })
}

async function endpoint(secretId: string | null = oldKeyId) {
  const { id } = await createEndpoint(ctx, {
    name: "Orq REST API",
    specSource: "upload",
    specText: spec(),
    baseUrl: "https://api.orq.example/v2",
    readOnly: false,
    ...(secretId
      ? {
          authType: "header" as const,
          authSecretId: secretId,
          authHeaderName: "Authorization",
          authValueTemplate: "Bearer {{secret}}",
        }
      : { authType: "none" as const }),
  })

  return getServer(ctx, id)
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  ;({ id: oldKeyId } = await createSecret(ctx, {
    name: "Orq API key",
    value: OLD_KEY,
  }))
  synced = []
})

afterEach(async () => {
  await client?.close()
  await cleanup()
})

/** A token that reaches every server, connected after they were made. */
async function connect() {
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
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

async function propose(args: Record<string, unknown>) {
  const result = await client.callTool(
    entryCall("change_sign_in", { reason: "Use the management key.", ...args }),
  )
  const text = (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("")

  return { isError: result.isError === true, text }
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

function decide(id: string, options: Parameters<typeof decidePermission>[3]) {
  return decidePermission(ctx, id, "allow_once", options, executor)
}

function textOf(result: { content: unknown }): string {
  return (result.content as Array<{ text?: string }>)
    .map((part) => part.text ?? "")
    .join("")
}

describe("change_sign_in on an API endpoint", () => {
  it("asks to send another stored secret, shows it by name with its also-allow, and keeps levels, tiers and the note", async () => {
    const server = await endpoint()
    const { id: mgmtId } = await createSecret(ctx, {
      name: "Orq management key",
      value: NEW_KEY,
    })
    await connect()
    await writeToolAccess(ctx, tokenId, server.id, "listModels", "allowed")
    await writeToolAccess(ctx, tokenId, server.id, "enableModel", "blocked")
    await setToolTier(ctx, server.id, "listModels", "write")
    await setPersonalNote(ctx, "server", server.id, "Orq for Kaperkunde.")

    const asked = await propose({
      server: server.slug,
      auth_type: "header",
      secret: "Orq management key",
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("Not done yet")
    // Nothing changed yet.
    expect((await getServer(ctx, server.id)).authSecretId).toBe(oldKeyId)

    const { row, view } = await newest()
    expect(row.kind).toBe("sign_in_change")
    expect(row.serverId).toBe(server.id)
    expect(view.title).toBe("Change how PCP signs in to Orq REST API")
    expect(view.decisions[0]).toEqual({
      value: "allow_once",
      label: "Change the sign-in",
    })
    expect(view.lines).toContain(
      'Now: your secret "Orq API key" in the Authorization header as Bearer {{secret}}',
    )
    expect(view.lines).toContain(
      'After: your secret "Orq management key" in the Authorization header as Bearer {{secret}}',
    )
    expect(view.lines.join("\n")).toContain("https://api.orq.example/v2")
    expect(view.secretToEnter).toBeNull()
    expect(view.alsoAllows).toEqual([
      expect.objectContaining({
        key: `also:${mgmtId}:${server.id}`,
        consumer: "Orq REST API",
      }),
    ])

    // Not ticked: nothing is made.
    const unticked = await decide(row.id, { publicUrl: PUBLIC_URL })
    expect(unticked.isError).toBe(true)
    expect((await getServer(ctx, server.id)).authSecretId).toBe(oldKeyId)

    const done = await decide(row.id, {
      publicUrl: PUBLIC_URL,
      alsoAllow: [`also:${mgmtId}:${server.id}`],
    })

    expect(done.isError).not.toBe(true)
    const after = await getServer(ctx, server.id)
    expect(after.authSecretId).toBe(mgmtId)
    expect(after.authHeaderName).toBe("Authorization")
    expect(after.url).toBe(server.url)
    expect(after.tools.map((tool) => tool.name).sort()).toEqual([
      "enableModel",
      "listModels",
    ])

    const levels = await loadToolAccess(ctx, tokenId)
    expect(levels.own.get(accessKey(server.id, "listModels"))).toBe("allowed")
    expect(levels.own.get(accessKey(server.id, "enableModel"))).toBe("blocked")
    expect(await toolTier(ctx, server.id, "listModels")).toBe("write")
    expect(readServerNote(ctx, after)).toBe("Orq for Kaperkunde.")
    expect(
      (await readSecretScopes(ctx, [mgmtId])).get(mgmtId)?.consumers,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: server.id, granted: true }),
      ]),
    )

    // The assistant hears what changed, never a value.
    expect(textOf(done)).toContain("Orq management key")
    expect(JSON.stringify(done)).not.toContain(NEW_KEY)
    expect(JSON.stringify(done)).not.toContain(OLD_KEY)
  })

  it("asks the owner to type a new secret on PCP's page, and never takes it from the assistant", async () => {
    const server = await endpoint()
    await connect()

    const asked = await propose({
      server: server.slug,
      auth_type: "header",
      secret: "Orq workspace key",
      header_name: "X-Api-Key",
      value_template: "{{secret}}",
    })

    expect(asked.isError).toBe(false)
    const { row, view } = await newest()
    expect(view.secretToEnter).toMatchObject({
      name: "Orq workspace key",
      exists: false,
    })
    expect(view.lines).toContain(
      'After: a new secret "Orq workspace key", which you type in here in the X-Api-Key header as {{secret}}',
    )
    expect(view.alsoAllows).toEqual([])

    // A yes without the value writes nothing.
    const empty = await decide(row.id, { publicUrl: PUBLIC_URL })
    expect(empty.isError).toBe(true)
    expect((await getServer(ctx, server.id)).authSecretId).toBe(oldKeyId)

    const done = await decide(row.id, {
      publicUrl: PUBLIC_URL,
      secretValue: NEW_KEY,
    })
    expect(done.isError).not.toBe(true)

    const made = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "Orq workspace key"),
    })
    const after = await getServer(ctx, server.id)
    expect(after.authSecretId).toBe(made.id)
    expect(after.authHeaderName).toBe("X-Api-Key")
    expect(after.authValueTemplate).toBe("{{secret}}")
    expect(await readSecretValue(ctx, made.id)).toBe(NEW_KEY)
    expect(JSON.stringify(done)).not.toContain(NEW_KEY)
    // The old secret stays, for the owner to remove if they want.
    expect(await db().secret.count({ where: { id: oldKeyId } })).toBe(1)
  })

  it("changes only the header, keeping the secret it sends, and adds a further header with a stored secret", async () => {
    const server = await endpoint()
    const { id: orgId } = await createSecret(ctx, {
      name: "Orq workspace id",
      value: "ws_0123456789",
    })
    await grantSecretScope(ctx, orgId, server.id)
    await connect()

    await propose({
      server: server.slug,
      auth_type: "header",
      value_template: "Key {{secret}}",
      extra_headers: [
        { secret: "Orq workspace id", header_name: "X-Workspace" },
      ],
    })
    const { row, view } = await newest()
    expect(view.lines).toContain(
      'After: your secret "Orq API key" in the Authorization header as Key {{secret}}, and your secret "Orq workspace id" in the X-Workspace header as {{secret}}',
    )
    expect(view.alsoAllows).toEqual([])

    expect((await decide(row.id, { publicUrl: PUBLIC_URL })).isError).not.toBe(
      true,
    )
    const after = await getServer(ctx, server.id)
    expect(after.authSecretId).toBe(oldKeyId)
    expect(after.authValueTemplate).toBe("Key {{secret}}")
    expect(await extraAuthHeaders(ctx, server.id)).toEqual([
      {
        secretId: orgId,
        headerName: "X-Workspace",
        valueTemplate: "{{secret}}",
      },
    ])
  })

  it("moves to a basic login with a user name, and back to no credential", async () => {
    const server = await endpoint()
    await connect()

    await propose({
      server: server.slug,
      auth_type: "basic",
      username: "ada",
      secret: "Orq password",
    })
    const first = await newest()
    expect(first.view.secretToEnter).toMatchObject({
      name: "Orq password",
      login: "ada",
    })
    expect(
      (
        await decide(first.row.id, {
          publicUrl: PUBLIC_URL,
          secretValue: "correct horse battery staple",
        })
      ).isError,
    ).not.toBe(true)
    let after = await getServer(ctx, server.id)
    expect(after.authType).toBe("basic")
    expect(after.authUsername).toBe("ada")

    await propose({ server: server.slug, auth_type: "none" })
    const second = await newest()
    expect(second.view.lines).toContain(
      "After: No credential: PCP sends nothing to sign in",
    )
    expect(
      (await decide(second.row.id, { publicUrl: PUBLIC_URL })).isError,
    ).not.toBe(true)
    after = await getServer(ctx, server.id)
    expect(after.authType).toBe("none")
    expect(after.authSecretId).toBeNull()
  })

  it("makes nothing once the sign-in changed since it was asked", async () => {
    const server = await endpoint()
    const { id: otherId } = await createSecret(ctx, {
      name: "Orq other key",
      value: "orq_other_0123456789",
    })
    await connect()

    await propose({
      server: server.slug,
      auth_type: "header",
      secret: "Orq workspace key",
    })
    const { row } = await newest()

    // The owner switches it on its page meanwhile.
    await updateEndpoint(ctx, server.id, {
      name: server.name,
      baseUrl: server.url,
      specSource: "upload",
      readOnly: false,
      authType: "header",
      authSecretId: otherId,
      authHeaderName: "Authorization",
      authValueTemplate: "Bearer {{secret}}",
    })

    const stale = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(stale!.warning).toContain("changed since the assistant asked")

    const result = await decide(row.id, {
      publicUrl: PUBLIC_URL,
      secretValue: NEW_KEY,
    })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("changed since this was asked")
    expect((await getServer(ctx, server.id)).authSecretId).toBe(otherId)
    // The secret it would have made is not left behind.
    expect(
      await db().secret.count({
        where: secretNameWhere(ctx, "Orq workspace key"),
      }),
    ).toBe(0)
  })

  it("refuses OAuth on an endpoint whose schema has no OAuth sign-in, before asking", async () => {
    const server = await endpoint()
    await connect()

    const refused = await propose({ server: server.slug, auth_type: "oauth" })

    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("OAuth")
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("asks for OAuth where the schema has a flow, with the owner's client and its secret", async () => {
    const { id } = await createEndpoint(ctx, {
      name: "Orq OAuth",
      specSource: "upload",
      specText: spec({
        components: {
          securitySchemes: {
            oauth: {
              type: "oauth2",
              flows: {
                authorizationCode: {
                  authorizationUrl: "https://orq.example/oauth/authorize",
                  tokenUrl: "https://orq.example/oauth/token",
                  scopes: { models: "Models" },
                },
              },
            },
          },
        },
        security: [{ oauth: ["models"] }],
      }),
      baseUrl: "https://api.orq.example/v2",
      readOnly: false,
      authType: "none",
    })
    const server = await getServer(ctx, id)
    await connect()

    await propose({
      server: server.slug,
      auth_type: "oauth",
      client_id: "pcp-client",
      secret: "Orq client secret",
    })
    const { row, view } = await newest()
    expect(view.secretToEnter).toMatchObject({
      name: "Orq client secret",
      clientId: "pcp-client",
      defaultRecipe: null,
    })
    expect(
      (
        await decide(row.id, {
          publicUrl: PUBLIC_URL,
          secretValue: "client-secret-0123456789",
        })
      ).isError,
    ).not.toBe(true)
    const after = await getServer(ctx, id)
    expect(after.authType).toBe("oauth")
    expect(after.oauthClientId).toBe("pcp-client")
    expect(after.oauthClientSecretId).not.toBeNull()
    expect(after.oauthAuthorizationUrl).toBe(
      "https://orq.example/oauth/authorize",
    )
  })
})

describe("change_sign_in on an MCP server", () => {
  it("sends another secret and reads the tools again", async () => {
    const { id } = await createServer(ctx, {
      name: "Linear",
      url: "https://linear.example/mcp",
      authType: "header",
      authHeaderName: "Authorization",
      authValueTemplate: "Bearer {{secret}}",
      authSecretId: oldKeyId,
    })
    const server = await getServer(ctx, id)
    await connect()

    await propose({
      server: server.slug,
      auth_type: "header",
      secret: "Linear admin key",
    })
    const { row } = await newest()
    expect(
      (await decide(row.id, { publicUrl: PUBLIC_URL, secretValue: NEW_KEY }))
        .isError,
    ).not.toBe(true)
    expect((await getServer(ctx, id)).authSecretId).not.toBe(oldKeyId)
    expect(synced).toEqual([id])
  })

  it("refuses basic authentication, which an MCP server does not take", async () => {
    const { id } = await createServer(ctx, {
      name: "Linear",
      url: "https://linear.example/mcp",
      authType: "none",
    })
    await connect()

    const refused = await propose({
      server: (await getServer(ctx, id)).slug,
      auth_type: "basic",
      username: "ada",
      secret: "Orq API key",
    })

    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("MCP server")
    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("change_sign_in refuses before asking", () => {
  it("a server it does not see, a secret PCP keeps for itself, a sign-in it has, and arguments of another kind", async () => {
    const server = await endpoint()
    await writeManagedSecret(ctx, {
      name: "Orq OAuth sign-in",
      description: "PCP's own.",
      value: "{}",
    })
    await connect()

    const unknown = await propose({ server: "nope", auth_type: "none" })
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain("No server called nope")

    const managed = await propose({
      server: server.slug,
      auth_type: "header",
      secret: "Orq OAuth sign-in",
    })
    expect(managed.isError).toBe(true)
    expect(managed.text).toContain("PCP keeps for something else")

    const same = await propose({
      server: server.slug,
      auth_type: "header",
      secret: "Orq API key",
    })
    expect(same.isError).toBe(false)
    expect(same.text).toContain("Nothing to propose")

    const mixed = await propose({
      server: server.slug,
      auth_type: "none",
      username: "ada",
    })
    expect(mixed.isError).toBe(true)
    expect(mixed.text).toContain("username is for auth_type basic")

    const twoLines = await propose({
      server: server.slug,
      auth_type: "none",
      reason: "One.\nTwo.",
    })
    expect(twoLines.isError).toBe(true)
    expect(twoLines.text).toContain("one line")

    const unknownExtra = await propose({
      server: server.slug,
      auth_type: "header",
      extra_headers: [{ secret: "No such key", header_name: "X-Other" }],
    })
    expect(unknownExtra.isError).toBe(true)
    expect(unknownExtra.text).toContain('No secret called "No such key"')

    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("signed requests, which only the owner changes", async () => {
    const server = await endpoint()
    await db().mcpServer.update({
      where: { id: server.id },
      data: { authType: "signed" },
    })
    await connect()

    const refused = await propose({ server: server.slug, auth_type: "none" })

    expect(refused.isError).toBe(true)
    expect(refused.text).toContain("signs its requests")
    expect(await db().permissionRequest.count()).toBe(0)
  })
})
