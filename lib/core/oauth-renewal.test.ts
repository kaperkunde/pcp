import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken, resolveApiToken } from "./api-tokens"
import { buildGatewayServer, loadGatewayServers } from "./gateway"
import { oauthRedirectUrl } from "./oauth-client"
import { startTestApi, type TestApi } from "./openapi/test-api"
import { createServer, getServer, setServerStatus } from "./servers"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { resetRefreshes } from "./tool-refresh"
import {
  callServerTool,
  forgetOAuthTokens,
  PcpOAuthProvider,
  syncServerTools,
} from "./upstream"
import { setupVault } from "./vault"

// An OAuth server's sign-in kept through a restart, a token that runs out
// under several calls, and a mark that no longer holds: the owner is asked to
// connect again only when the provider ended the sign-in.

const PUBLIC = { publicUrl: "http://localhost:3000" }

let cleanup: () => Promise<void>
let ctx: Awaited<ReturnType<typeof setupVault>>
let api: TestApi
/** The access token and the refresh token the server takes now. */
let access: string
let refresh: string
let issued: number
let tools: string[]
/** The refresh tokens the token address was sent, in order. */
let renewals: string[]
/** How the token address answers instead of renewing, while set. */
let tokenOutage: { status: number; body: string } | null
/** Runs as a renewal arrives, before it is answered. */
let onRenewal: () => Promise<void>
/** Whether the authorization server's metadata can be read. */
let metadataUp: boolean
/** What a tool call answers with a good token, instead of its result. */
let forbidden: string | null

beforeEach(async () => {
  resetRefreshes()
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  access = "at-1"
  refresh = "rt-1"
  issued = 1
  tools = ["get_rule"]
  renewals = []
  tokenOutage = null
  onRenewal = async () => {}
  metadataUp = true
  forbidden = null
  api = await startTestApi(async (req, res) => {
    const path = req.url.split("?")[0]!
    const json = (status: number, body: unknown) => {
      res.statusCode = status
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(body))
    }

    if (path.startsWith("/.well-known/oauth-protected-resource")) {
      return json(200, {
        resource: `${api.origin}/mcp`,
        authorization_servers: [api.origin],
      })
    }

    if (path === "/.well-known/oauth-authorization-server") {
      return metadataUp
        ? json(200, {
            issuer: api.origin,
            authorization_endpoint: `${api.origin}/authorize`,
            token_endpoint: `${api.origin}/token`,
            registration_endpoint: `${api.origin}/register`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          })
        : json(404, {})
    }

    if (path === "/register") {
      return json(201, { ...JSON.parse(req.body), client_id: "another" })
    }

    if (path === "/token") {
      const sent = new URLSearchParams(req.body).get("refresh_token") ?? ""
      renewals.push(sent)
      await onRenewal()

      if (tokenOutage) {
        res.statusCode = tokenOutage.status
        return res.end(tokenOutage.body)
      }

      // Rotated: a refresh token works once.
      if (sent !== refresh) {
        return json(400, { error: "invalid_grant" })
      }

      issued += 1
      access = `at-${issued}`
      refresh = `rt-${issued}`
      return json(200, {
        access_token: access,
        refresh_token: refresh,
        token_type: "Bearer",
        expires_in: 3600,
      })
    }

    if (path !== "/mcp") {
      return json(404, {})
    }

    if (req.headers.authorization !== `Bearer ${access}`) {
      res.setHeader(
        "www-authenticate",
        `Bearer resource_metadata="${api.origin}/.well-known/oauth-protected-resource/mcp"`,
      )
      return json(401, { error: "invalid_token" })
    }

    if (req.method !== "POST") {
      return json(405, {})
    }

    const { id, method } = JSON.parse(req.body) as {
      id?: number
      method: string
    }

    if (id === undefined) {
      res.statusCode = 202
      return res.end()
    }

    if (method === "tools/call" && forbidden) {
      res.setHeader("www-authenticate", forbidden)
      return json(403, {})
    }

    return json(200, {
      jsonrpc: "2.0",
      id,
      result:
        method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "rules", version: "1" },
            }
          : method === "tools/list"
            ? {
                tools: tools.map((name) => ({
                  name,
                  inputSchema: { type: "object" },
                  annotations: { readOnlyHint: true },
                })),
              }
            : { content: [{ type: "text", text: "a rule" }] },
    })
  })
})

afterEach(async () => {
  await api.close()
  await cleanup()
})

async function signIn(id: string, tokens: Record<string, unknown>) {
  const provider = new PcpOAuthProvider(ctx, await getServer(ctx, id), {
    redirectUrl: oauthRedirectUrl(PUBLIC.publicUrl),
    publicUrl: PUBLIC.publicUrl,
  })
  await provider.saveClientInformation({
    client_id: "pcp-client",
    issuer: api.origin,
  })
  await provider.saveTokens({
    token_type: "Bearer",
    issuer: api.origin,
    ...tokens,
  } as never)
}

/** A server the owner signed in to, its tools read. */
async function connected(): Promise<string> {
  const { id } = await createServer(ctx, {
    name: "Rules",
    url: `${api.origin}/mcp`,
    authType: "oauth",
  })
  await signIn(id, {
    access_token: "at-1",
    refresh_token: "rt-1",
    expires_in: 3600,
  })
  expect(
    await syncServerTools(ctx, await getServer(ctx, id), PUBLIC),
  ).toMatchObject({ status: "ok", toolCount: 1 })
  return id
}

const call = async (id: string) =>
  callServerTool(ctx, await getServer(ctx, id), "get_rule", {}, PUBLIC)

async function checkServer(args: Record<string, unknown> = {}) {
  const { token } = await createApiToken(ctx, {
    name: "Reader",
    allowAllServers: true,
  })
  const scope = { ...(await resolveApiToken(token))!, ...PUBLIC }
  const gateway = buildGatewayServer(scope, await loadGatewayServers(scope))
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await gateway.connect(serverSide)
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)

  try {
    return await client.callTool(
      entryCall("check_server", { server: "rules", ...args }),
    )
  } finally {
    await client.close()
  }
}

describe("a call that goes through", () => {
  it("clears a sign-in mark left on a server that is signed in", async () => {
    const id = await connected()
    await setServerStatus(ctx, id, "auth_required", "needs to be connected")

    await call(id)

    expect(await getServer(ctx, id)).toMatchObject({
      status: "ok",
      statusMessage: "",
    })
  })

  it("leaves the mark on a server PCP holds no sign-in for", async () => {
    const id = await connected()
    const signedIn = await getServer(ctx, id)
    await setServerStatus(ctx, id, "auth_required", "needs to be connected")
    const marked = { ...signedIn, status: "auth_required" as const }
    // Disconnected by the owner while the call was on its way.
    await forgetOAuthTokens(ctx, await getServer(ctx, id))
    await setServerStatus(ctx, id, "auth_required", "needs to be connected")
    access = ""
    api.requests.length = 0

    await expect(
      callServerTool(ctx, marked, "get_rule", {}, PUBLIC),
    ).rejects.toMatchObject({ code: "unauthorized" })
    expect((await getServer(ctx, id)).status).toBe("auth_required")
    expect(renewals).toEqual([])
  })
})

describe("a renewal while the sign-in server is down", () => {
  it.each([
    ["answers 503", { status: 503, body: "restarting" }],
    ["is not behind its proxy yet", { status: 404, body: "404 not found" }],
  ])("keeps the sign-in when it %s", async (_, outage) => {
    const id = await connected()
    access = "gone"
    tokenOutage = outage

    await expect(call(id)).rejects.toMatchObject({
      code: "upstream",
      message: expect.stringMatching(/could not be renewed just now/),
    })
    expect(await getServer(ctx, id)).toMatchObject({
      status: "error",
      oauthConnectedAt: expect.any(Date),
    })

    // Back up: the next call renews with the token PCP kept.
    tokenOutage = null
    expect((await call(id)).isError).toBeFalsy()
    expect(renewals).toEqual(["rt-1", "rt-1"])
    expect((await getServer(ctx, id)).status).toBe("ok")
  })

  it("neither registers again nor asks for a sign-in when its metadata is gone", async () => {
    const id = await connected()
    // Its issuer is not its bare address, so without metadata it looks like
    // another authorization server.
    const server = await getServer(ctx, id)
    await new PcpOAuthProvider(ctx, server, {
      redirectUrl: "",
      publicUrl: "",
    }).saveClientInformation({
      client_id: "pcp-client",
      issuer: `${api.origin}/tenant`,
    })
    access = "gone"
    metadataUp = false

    await expect(call(id)).rejects.toMatchObject({ code: "upstream" })
    expect(api.requests.some((req) => req.url === "/register")).toBe(false)
    expect((await getServer(ctx, id)).oauthConnectedAt).not.toBeNull()
  })
})

describe("several calls as the token runs out", () => {
  it("renews once, and every call uses the new token", async () => {
    const id = await connected()
    access = "gone"

    const results = await Promise.all(Array.from({ length: 5 }, () => call(id)))

    expect(results.every((result) => !result.isError)).toBe(true)
    expect(renewals).toEqual(["rt-1"])
    expect(await getServer(ctx, id)).toMatchObject({
      status: "ok",
      oauthConnectedAt: expect.any(Date),
    })
  })

  it("keeps a sign-in the owner made while an old renewal was refused", async () => {
    const id = await connected()
    access = "gone"
    onRenewal = async () => {
      onRenewal = async () => {}
      access = "at-new"
      refresh = "rt-new"
      await signIn(id, {
        access_token: "at-new",
        refresh_token: "rt-new",
        expires_in: 3600,
      })
    }

    expect((await call(id)).isError).toBeFalsy()
    expect(renewals).toEqual(["rt-1"])
    expect((await getServer(ctx, id)).oauthConnectedAt).not.toBeNull()
  })

  it("does not bring back a sign-in the owner ended meanwhile", async () => {
    const id = await connected()
    access = "gone"
    onRenewal = async () => forgetOAuthTokens(ctx, await getServer(ctx, id))

    await expect(call(id)).rejects.toMatchObject({ code: "unauthorized" })
    expect(await getServer(ctx, id)).toMatchObject({
      oauthConnectedAt: null,
      oauthTokensId: null,
    })
  })
})

describe("a sign-in the provider ended", () => {
  it("is forgotten, and check_server gives the link", async () => {
    const id = await connected()
    access = "gone"
    refresh = "revoked"

    const result = await checkServer({ refresh: true })

    expect(result.structuredContent).toMatchObject({
      kind: "needs_owner",
      reason: "connect",
      url: `${PUBLIC.publicUrl}/servers/${id}`,
      server: { connected: false, status: "auth_required" },
    })
    expect((await getServer(ctx, id)).oauthConnectedAt).toBeNull()
  })

  it("asks for a sign-in with more scope, as before", async () => {
    const id = await connected()
    forbidden = 'Bearer error="insufficient_scope", scope="rules:write"'

    await expect(call(id)).rejects.toMatchObject({ code: "unauthorized" })
    expect(renewals).toEqual([])
    expect((await getServer(ctx, id)).status).toBe("auth_required")
  })
})

describe("check_server on a server marked as waiting for a sign-in", () => {
  it("tries the sign-in PCP holds, renews it, and reads the new tools", async () => {
    const id = await connected()
    await setServerStatus(ctx, id, "auth_required", "needs to be connected")
    access = "gone"
    tools = ["get_rule", "set_rule"]

    const result = await checkServer({ refresh: true })

    expect(result.structuredContent).toMatchObject({
      kind: "done",
      server: { connected: true, status: "ok", toolCount: 2 },
      refresh: { read: true, added: ["set_rule"] },
    })
    expect(renewals).toEqual(["rt-1"])
  })

  it("says the last contact failed, and how to try again, without refresh", async () => {
    const id = await connected()
    await setServerStatus(ctx, id, "auth_required", "It said no.")

    const result = await checkServer()

    expect(JSON.stringify(result.content)).toMatch(
      /Last contact failed: It said no\..*refresh: true/,
    )
    expect(api.requests.filter((req) => req.url === "/token")).toEqual([])
  })
})
