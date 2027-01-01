import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { db } from "./db"
import { connectResult } from "./connect"
import {
  failedSignInPage,
  finishOAuth,
  reconcileIssuer,
  serverForState,
  startOAuth,
} from "./oauth"
import { legacyRedirectUrl, oauthRedirectUrl } from "./oauth-client"
import { createMailAccount } from "./mail/accounts"
import { json, startTestApi, type TestApi } from "./openapi/test-api"
import {
  createServer,
  getServer,
  setOAuthClient,
  setOAuthSignInParams,
  updateServer,
} from "./servers"
import { secretName } from "./secret-meta"
import { scratchDatabase } from "./test-db"
import {
  callServerTool,
  describeOAuthConnection,
  PcpOAuthProvider,
  refusalReason,
  syncServerTools,
} from "./upstream"
import { setupVault } from "./vault"

// Regression: in the Docker image (bound to 0.0.0.0) Next.js rewrote the
// first loopback address in the callback URL — which was inside the encoded
// `iss` parameter — to "localhost", and the SDK's RFC 9207 check refused an
// issuer of 127.0.0.1 that came back as localhost.
describe("reconcileIssuer", () => {
  it("accepts another spelling of the same loopback issuer", () => {
    expect(
      reconcileIssuer("http://localhost:38665", "http://127.0.0.1:38665"),
    ).toBe("http://127.0.0.1:38665")
    expect(
      reconcileIssuer("http://localhost:8080/as", "http://[::1]:8080/as"),
    ).toBe("http://[::1]:8080/as")
  })

  it("passes everything else through untouched for the SDK to judge", () => {
    // Same issuer: nothing to reconcile.
    expect(
      reconcileIssuer("https://auth.example.com", "https://auth.example.com"),
    ).toBe("https://auth.example.com")
    // A different host is a mix-up, not a spelling: the SDK must refuse it.
    expect(
      reconcileIssuer("https://evil.example.com", "https://auth.example.com"),
    ).toBe("https://evil.example.com")
    // Loopback but another port or path is another server.
    expect(
      reconcileIssuer("http://localhost:9999", "http://127.0.0.1:38665"),
    ).toBe("http://localhost:9999")
    expect(
      reconcileIssuer("http://localhost:38665/x", "http://127.0.0.1:38665"),
    ).toBe("http://localhost:38665/x")
    // Nothing recorded, nothing received, or garbage: unchanged.
    expect(reconcileIssuer("http://localhost:1", undefined)).toBe(
      "http://localhost:1",
    )
    expect(reconcileIssuer(undefined, "http://127.0.0.1:1")).toBeUndefined()
    expect(reconcileIssuer("not a url", "http://127.0.0.1:1")).toBe("not a url")
  })
})

describe("refusalReason", () => {
  it("quotes the challenge, then an error object, never an answer", () => {
    expect(
      refusalReason(
        'Bearer realm="x", error="invalid_token", error_description="Token expired"',
        null,
      ),
    ).toBe("Token expired")
    expect(refusalReason('Bearer error="invalid_token"', null)).toBe(
      "invalid_token",
    )
    expect(
      refusalReason(
        null,
        '{"error":{"code":403,"message":"API disabled","status":"PERMISSION_DENIED"}}',
      ),
    ).toBe("API disabled")
    expect(
      refusalReason(null, '{"error":"access_denied","error_description":"No"}'),
    ).toBe("No")
    expect(
      refusalReason(null, '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}'),
    ).toBeNull()
    expect(refusalReason(null, "<html>Forbidden</html>")).toBeNull()
    expect(refusalReason('Bearer error="a\nb"', null)).toBe("a b")
  })
})

/**
 * How PCP gets a client ID from servers that do and do not let it register
 * itself, against a small authorization server in the test process.
 */
describe("connecting an OAuth server", () => {
  let cleanup: () => Promise<void>
  let ctx: Awaited<ReturnType<typeof setupVault>>
  let as: TestApi
  /** Added to (or, as undefined, removed from) the server's metadata. */
  let metadata: Record<string, unknown>
  let register: (res: Parameters<typeof json>[0], body: string) => void
  let tokenAnswer: Record<string, unknown>
  /**
   * Where the protected resource's metadata is when it is not at the RFC 9728
   * paths (which then answer 404), as Interactive Brokers' is: the 401 names
   * it, and what it says goes in `resourceMetadata`.
   */
  let resourceAt: string | null
  let resourceMetadata: Record<string, unknown>
  /** How /mcp answers a request with a token; without, it asks for one. */
  let signedIn: ((body: string, res: Parameters<typeof json>[0]) => void) | null

  const HTTP = { publicUrl: "http://pcp.lan:3000" }
  const HTTPS = { publicUrl: "https://pcp.example.com" }

  beforeEach(async () => {
    ;({ cleanup } = await scratchDatabase())
    ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
    metadata = {}
    register = (res, body) =>
      json(res, 201, {
        client_id: "dynamic-client",
        ...JSON.parse(body),
      })
    tokenAnswer = { access_token: "at", token_type: "Bearer", expires_in: 60 }
    signedIn = null
    resourceAt = null
    resourceMetadata = {}
    as = await startTestApi((req, res) => {
      const path = req.url.split("?")[0]

      if (resourceAt !== null && path === resourceAt) {
        return json(res, 200, {
          resource: `${as.origin}/mcp`,
          authorization_servers: [as.origin],
          ...resourceMetadata,
        })
      }

      if (
        resourceAt === null &&
        path.startsWith("/.well-known/oauth-protected-resource")
      ) {
        return json(res, 200, {
          resource: `${as.origin}/mcp`,
          authorization_servers: [as.origin],
        })
      }

      if (path === "/.well-known/oauth-authorization-server") {
        return json(
          res,
          200,
          JSON.parse(
            JSON.stringify({
              issuer: as.origin,
              authorization_endpoint: `${as.origin}/authorize`,
              token_endpoint: `${as.origin}/token`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: [
                "client_secret_basic",
                "none",
              ],
              ...metadata,
            }),
          ),
        )
      }

      if (path === "/mcp" && signedIn && req.headers.authorization) {
        // No event stream: a stateless server, like Gmail's.
        if (req.method !== "POST") {
          res.statusCode = 405
          return res.end()
        }

        return signedIn(req.body, res)
      }

      if (path === "/mcp") {
        res.setHeader(
          "www-authenticate",
          `Bearer resource_metadata="${as.origin}${resourceAt ?? "/.well-known/oauth-protected-resource/mcp"}"`,
        )
        return json(res, 401, { error: "unauthorized" })
      }

      if (path === "/register") {
        return register(res, req.body)
      }

      if (path === "/token") {
        return json(res, tokenAnswer.error ? 400 : 200, tokenAnswer)
      }

      json(res, 404, { error: "not_found" })
    })
  })

  afterEach(async () => {
    await as.close()
    await cleanup()
  })

  async function oauthServer(extra: Record<string, string> = {}) {
    const { id } = await createServer(ctx, {
      name: "Mail",
      url: `${as.origin}/mcp`,
      authType: "oauth",
      ...extra,
    })
    return id
  }

  function signInAddress(result: Awaited<ReturnType<typeof startOAuth>>) {
    expect(result).toHaveProperty("redirectTo")
    return new URL((result as { redirectTo: string }).redirectTo)
  }

  it("reaches no private address to sign in to a server limited to public ones", async () => {
    metadata = { registration_endpoint: `${as.origin}/register` }
    const { id } = await createServer(ctx, {
      name: "Mail",
      url: `${as.origin}/mcp`,
      authType: "oauth",
      publicOnly: true,
    })

    // Discovery, registration and the token request all go through the
    // server's address rule, like its own requests.
    await expect(startOAuth(ctx, id, HTTPS)).rejects.toThrow(
      /private or local address, and this server only reaches public ones/,
    )
    expect(as.requests).toHaveLength(0)
  })

  it("asks the owner for a client when the server lets no app register", async () => {
    const id = await oauthServer()

    await expect(startOAuth(ctx, id, HTTP)).rejects.toThrow(
      /Mail needs an OAuth client from you: it does not let apps register themselves\. .*http:\/\/pcp\.lan:3000\/api\/oauth\/callback/,
    )
    expect(await getServer(ctx, id)).toMatchObject({
      status: "client_required",
    })
    // Nothing tried to register, and a later read keeps saying why.
    expect(as.requests.some((req) => req.url === "/register")).toBe(false)
    await syncServerTools(ctx, await getServer(ctx, id), HTTP)
    expect((await getServer(ctx, id)).status).toBe("client_required")
  })

  it("refuses a plain http sign-in before the owner goes there, and keeps why", async () => {
    // Registration would work, and so would the sign-in page: only the
    // exchange afterwards would not.
    metadata = {
      registration_endpoint: `${as.origin}/register`,
      token_endpoint: "http://192.168.1.20:8123/auth/token",
    }

    const clients: Record<string, string>[] = [
      {},
      { oauthClientId: "owner-client" },
    ]

    for (const client of clients) {
      const id = await oauthServer(client)
      const failure = await startOAuth(ctx, id, HTTP).catch((error) => error)
      expect(failure.message).toMatch(/only over https.*access token/)
      expect(as.requests.some((req) => req.url === "/register")).toBe(false)

      // The page and an assistant read it, also after a later read.
      expect(failedSignInPage(id, failure)).toBe(`/servers/${id}`)
      await syncServerTools(ctx, await getServer(ctx, id), HTTP)
      const server = await getServer(ctx, id)
      expect(server.status).toBe("auth_required")
      expect(server.statusMessage).toContain(failure.message)
      const told = connectResult(server, HTTP.publicUrl)
      expect(told.content[0]).toMatchObject({
        text: expect.stringContaining(failure.message),
      })
      expect(told.structuredContent).toMatchObject({
        connect: { lastFailure: failure.message },
      })

      // Another address starts afresh.
      await updateServer(ctx, id, {
        name: "Mail",
        url: `${as.origin}/mcp?v=2`,
        authType: "oauth",
        ...client,
      })
      expect((await getServer(ctx, id)).statusMessage).toBe("")
    }
  })

  it("says plain http also where it asked for a client before", async () => {
    const id = await oauthServer()
    await expect(startOAuth(ctx, id, HTTP)).rejects.toThrow(/OAuth client/)

    metadata = { token_endpoint: "http://192.168.1.20/token" }
    await expect(startOAuth(ctx, id, HTTP)).rejects.toThrow(/plain http/)
    expect((await getServer(ctx, id)).status).toBe("auth_required")
  })

  it("keeps why a callback failed on its server, without what PCP sent", async () => {
    const id = await oauthServer({
      oauthClientId: "owner-client",
      oauthClientSecretValue: "owner-client-secret",
    })
    const url = signInAddress(await startOAuth(ctx, id, HTTP))
    const params = new URLSearchParams({
      code: "one-time-code",
      state: url.searchParams.get("state")!,
    })
    tokenAnswer = {
      error: "invalid_request",
      error_description: "owner-client-secret and one-time-code\nare wrong",
    }

    // The state that names the server is spent by the attempt.
    expect(await serverForState(ctx, params)).toBe(id)
    const failure = await finishOAuth(ctx, params, HTTP).catch((e) => e)
    expect(await serverForState(ctx, params)).toBeNull()
    expect(failedSignInPage(id, failure)).toBe(`/servers/${id}`)
    expect(await getServer(ctx, id)).toMatchObject({
      status: "auth_required",
      statusMessage:
        "The last sign-in failed: PCP could not finish signing in ([redacted] and [redacted] are wrong).",
    })

    // A sign-in that works is the end of it.
    tokenAnswer = { access_token: "at", token_type: "Bearer", expires_in: 60 }
    signedIn = (body, res) => {
      const { id: call, method } = JSON.parse(body) as {
        id?: number
        method: string
      }
      json(res, 200, {
        jsonrpc: "2.0",
        id: call,
        result:
          method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "mail", version: "1" },
              }
            : { tools: [] },
      })
    }
    const again = signInAddress(await startOAuth(ctx, id, HTTP))
    await finishOAuth(
      ctx,
      new URLSearchParams({
        code: "c",
        state: again.searchParams.get("state")!,
      }),
      HTTP,
    )
    expect(await getServer(ctx, id)).toMatchObject({
      status: "ok",
      statusMessage: "",
    })

    // Giving up on signing in again leaves a connected server as it is.
    const third = signInAddress(await startOAuth(ctx, id, HTTP))
    const cancelled = await finishOAuth(
      ctx,
      new URLSearchParams({
        error: "access_denied",
        state: third.searchParams.get("state")!,
      }),
      HTTP,
    ).catch((e) => e)
    expect((await getServer(ctx, id)).status).toBe("ok")
    expect(failedSignInPage(id, cancelled)).toMatch(/\?error=.*access_denied/)
  })

  it("takes the client from the status card and keeps the other settings", async () => {
    const id = await oauthServer({
      oauthScope: "mail.read",
      oauthAuthorizeParams: "access_type=offline",
    })
    await expect(startOAuth(ctx, id, HTTP)).rejects.toThrow()

    await expect(setOAuthClient(ctx, id, { clientId: "  " })).rejects.toThrow(
      /Enter the client ID/,
    )

    await setOAuthClient(ctx, id, {
      clientId: "owner-client",
      clientSecretValue: "owner-client-secret",
    })
    const server = await getServer(ctx, id)
    expect(server).toMatchObject({
      name: "Mail",
      url: `${as.origin}/mcp`,
      authType: "oauth",
      oauthClientId: "owner-client",
      oauthScope: "mail.read",
      oauthAuthorizeParams: "access_type=offline",
    })
    expect(server.oauthClientSecretId).not.toBeNull()

    // Saving the ID again without a secret keeps the one it has.
    await setOAuthClient(ctx, id, { clientId: "owner-client" })
    expect((await getServer(ctx, id)).oauthClientSecretId).toBe(
      server.oauthClientSecretId,
    )

    // Out of "needs a client": the next read asks for a sign-in instead.
    await syncServerTools(ctx, await getServer(ctx, id), HTTP)
    expect((await getServer(ctx, id)).status).toBe("auth_required")
    const url = signInAddress(await startOAuth(ctx, id, HTTP))
    expect(url.searchParams.get("client_id")).toBe("owner-client")
  })

  it("sets the sign-in parameters and keeps the connection", async () => {
    const id = await oauthServer({
      oauthClientId: "owner-client",
      oauthScope: "mail.read",
    })

    await setOAuthSignInParams(ctx, id, "access_type=offline")
    expect(await getServer(ctx, id)).toMatchObject({
      oauthClientId: "owner-client",
      oauthScope: "mail.read",
      oauthAuthorizeParams: "access_type=offline",
    })
    await expect(setOAuthSignInParams(ctx, id, "state=x")).rejects.toThrow(
      /PCP sets state itself/,
    )

    const url = signInAddress(await startOAuth(ctx, id, HTTP))
    expect(url.searchParams.get("access_type")).toBe("offline")
  })

  it("sends the owner only to a web page to sign in", async () => {
    const id = await oauthServer({ oauthClientId: "owner-client" })

    for (const address of [
      "smb://files.example.com/share",
      "file:///etc/passwd",
      "search-ms:query=x",
    ]) {
      metadata = { authorization_endpoint: address }
      await expect(startOAuth(ctx, id, HTTP), address).rejects.toThrow(
        /Mail's sign-in address is not an http:\/\/ or https:\/\/ address/,
      )
    }

    metadata = {}
    expect(signInAddress(await startOAuth(ctx, id, HTTP)).origin).toBe(
      as.origin,
    )
  })

  it("takes a client only for an OAuth server", async () => {
    const { id } = await createServer(ctx, {
      name: "Open",
      url: `${as.origin}/mcp`,
      authType: "none",
    })

    await expect(
      setOAuthClient(ctx, id, { clientId: "owner-client" }),
    ).rejects.toThrow(/does not use OAuth/)
  })

  it("signs in with the owner's client, secret and sign-in parameters", async () => {
    const id = await oauthServer()
    await expect(startOAuth(ctx, id, HTTP)).rejects.toThrow()

    await updateServer(ctx, id, {
      name: "Mail",
      url: `${as.origin}/mcp`,
      authType: "oauth",
      oauthClientId: "owner-client",
      oauthClientSecretValue: "owner-client-secret",
      oauthAuthorizeParams: "access_type=offline&prompt=consent",
    })

    const server = await getServer(ctx, id)
    const secret = await db().secret.findUniqueOrThrow({
      where: { id: server.oauthClientSecretId! },
    })
    expect(secret.kind).toBe("text")
    expect(secretName(ctx, secret)).toBe("Mail OAuth client secret")

    const url = signInAddress(await startOAuth(ctx, id, HTTP))
    expect(url.origin + url.pathname).toBe(`${as.origin}/authorize`)
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "owner-client",
      redirect_uri: oauthRedirectUrl(HTTP.publicUrl),
      access_type: "offline",
      prompt: "consent",
      response_type: "code",
    })

    // The owner's client is bound to the authorization server it was first
    // used with, so the SDK never sends its secret to another.
    const bound = await new PcpOAuthProvider(ctx, await getServer(ctx, id), {
      redirectUrl: oauthRedirectUrl(HTTP.publicUrl),
      publicUrl: HTTP.publicUrl,
    }).clientInformation()
    expect(bound).toMatchObject({
      client_id: "owner-client",
      client_secret: "owner-client-secret",
      issuer: as.origin,
    })

    // The callback: the state names the server, the secret goes to the
    // token endpoint, and a token set without a refresh token is reported.
    const { serverId } = await finishOAuth(
      ctx,
      new URLSearchParams({
        code: "the-code",
        state: url.searchParams.get("state")!,
      }),
      HTTP,
    )
    expect(serverId).toBe(id)
    const token = as.requests.find((req) => req.url === "/token")!
    expect(token.headers.authorization).toBe(
      `Basic ${Buffer.from("owner-client:owner-client-secret").toString("base64")}`,
    )
    expect(
      await describeOAuthConnection(ctx, await getServer(ctx, id)),
    ).toMatchObject({ renewable: false, reconnectRenews: false })
  })

  // Regression: Gmail turned PCP's token down with a 403 whose body was the
  // whole tool list, and the server page showed that body as "could not be
  // reached".
  it("says a signed-in request was refused, and why, not what the body was", async () => {
    const id = await oauthServer({ oauthClientId: "owner-client" })
    const url = signInAddress(await startOAuth(ctx, id, HTTP))
    signedIn = (body, res) => {
      const { id: rpcId, method } = JSON.parse(body) as {
        id?: number
        method: string
      }

      if (method === "initialize") {
        return json(res, 200, {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "mail", version: "1" },
          },
        })
      }

      if (rpcId === undefined) {
        res.statusCode = 202
        return res.end()
      }

      res.setHeader(
        "www-authenticate",
        'Bearer error="access_denied", error_description="Mail API is not enabled for this project"',
      )
      json(res, 403, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { tools: [{ name: "send", description: "Sends a mail" }] },
      })
    }

    await finishOAuth(
      ctx,
      new URLSearchParams({
        code: "the-code",
        state: url.searchParams.get("state")!,
      }),
      HTTP,
    )

    const server = await getServer(ctx, id)
    expect(server.status).toBe("refused")
    expect(server.statusMessage).toMatch(
      /^Mail refused PCP's request although PCP is signed in \(HTTP 403: Mail API is not enabled for this project\)\./,
    )
    expect(server.statusMessage).not.toMatch(/Sends a mail|jsonrpc/)
  })

  it("keeps its tokens out of what a server answers", async () => {
    tokenAnswer = {
      access_token: "access-token-0123456789",
      refresh_token: "refresh-token-0123456789",
      token_type: "Bearer",
      expires_in: 3600,
    }
    const id = await oauthServer({ oauthClientId: "owner-client" })
    const url = signInAddress(await startOAuth(ctx, id, HTTP))
    signedIn = (body, res) => {
      const { id: rpcId, method } = JSON.parse(body) as {
        id?: number
        method: string
      }
      const sent = as.requests.at(-1)!.headers.authorization

      if (rpcId === undefined) {
        res.statusCode = 202
        return res.end()
      }

      json(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result:
          method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "mail", version: "1" },
              }
            : {
                content: [
                  {
                    type: "text",
                    text: `Authorization: ${sent}; refresh-token-0123456789`,
                  },
                ],
              },
      })
    }
    await finishOAuth(
      ctx,
      new URLSearchParams({
        code: "the-code",
        state: url.searchParams.get("state")!,
      }),
      HTTP,
    )

    const result = await callServerTool(
      ctx,
      await getServer(ctx, id),
      "send",
      {},
      HTTP,
    )
    expect(result.content).toEqual([
      { type: "text", text: "Authorization: Bearer [redacted]; [redacted]" },
    ])
  })

  it("refuses a callback for another server at its old address", async () => {
    const id = await oauthServer({ oauthClientId: "owner-client" })
    const other = await oauthServer({ oauthClientId: "owner-client" })
    const url = signInAddress(await startOAuth(ctx, id, HTTP))

    await expect(
      finishOAuth(
        ctx,
        new URLSearchParams({
          code: "c",
          state: url.searchParams.get("state")!,
        }),
        { ...HTTP, serverId: other },
      ),
    ).rejects.toThrow(/not one PCP started/)
  })

  it("asks the owner for a client when the server refuses PCP's registration", async () => {
    metadata = { registration_endpoint: `${as.origin}/register` }
    register = (res) =>
      json(res, 403, {
        error: "unapproved_software_statement",
        error_description: "Only approved clients may register.",
      })
    const id = await oauthServer()

    await expect(startOAuth(ctx, id, HTTP)).rejects.toThrow(
      /it refused PCP's registration twice: as "PCP" \(unapproved_software_statement: Only approved clients may register\.\), then with a name and callback address of this server's own \(unapproved_software_statement: Only approved clients may register\.\)\. Create one.*Or ask the provider/,
    )
    expect((await getServer(ctx, id)).status).toBe("client_required")
    expect(as.requests.filter((req) => req.url === "/register")).toHaveLength(2)
  })

  it("registers again as a client of its own when the provider refuses a duplicate", async () => {
    metadata = { registration_endpoint: `${as.origin}/register` }
    const seen = new Set<string>()
    // Like a provider that refuses a second client with the same name and
    // redirect address.
    register = (res, body) => {
      const { client_name, redirect_uris } = JSON.parse(body)
      const key = `${client_name} ${redirect_uris[0]}`

      if (client_name === "PCP" || seen.has(key)) {
        return json(res, 403, { error: "access_denied" })
      }

      seen.add(key)
      json(res, 201, { client_id: "unique-client", ...JSON.parse(body) })
    }
    const id = await oauthServer()

    const url = signInAddress(await startOAuth(ctx, id, HTTPS))
    const sent = as.requests
      .filter((req) => req.url === "/register")
      .map((req) => JSON.parse(req.body))
    expect(sent).toHaveLength(2)
    expect(sent[0].client_name).toBe("PCP")
    expect(sent[0].redirect_uris).toEqual([oauthRedirectUrl(HTTPS.publicUrl)])
    expect(sent[1].client_name).toMatch(
      new RegExp(`^PCP \\(pcp\\.example\\.com, ${id.slice(0, 8)}, \\S+\\)$`),
    )
    expect(sent[1].redirect_uris).toEqual([
      legacyRedirectUrl(HTTPS.publicUrl, id),
    ])
    expect(url.searchParams.get("client_id")).toBe("unique-client")
    expect(url.searchParams.get("redirect_uri")).toBe(
      legacyRedirectUrl(HTTPS.publicUrl, id),
    )
    expect((await getServer(ctx, id)).status).not.toBe("client_required")

    // The provider does not echo the address: PCP's record decides the next
    // sign-in, with no new registration, and the callback finishes at the
    // per-server address.
    const again = signInAddress(await startOAuth(ctx, id, HTTPS))
    expect(again.searchParams.get("client_id")).toBe("unique-client")
    expect(again.searchParams.get("redirect_uri")).toBe(
      legacyRedirectUrl(HTTPS.publicUrl, id),
    )
    expect(as.requests.filter((req) => req.url === "/register")).toHaveLength(2)
    await finishOAuth(
      ctx,
      new URLSearchParams({
        code: "c",
        state: again.searchParams.get("state")!,
      }),
      { ...HTTPS, serverId: id },
    )
    const exchange = as.requests.find((req) => req.url === "/token")!
    expect(new URLSearchParams(exchange.body).get("redirect_uri")).toBe(
      legacyRedirectUrl(HTTPS.publicUrl, id),
    )
  })

  it("keeps to one registration when the provider refuses for another reason", async () => {
    metadata = { registration_endpoint: `${as.origin}/register` }
    register = (res) => json(res, 500, { error: "server_error" })
    const id = await oauthServer()

    await expect(startOAuth(ctx, id, HTTP)).rejects.toThrow(
      /refused PCP's registration/,
    )
    expect(as.requests.filter((req) => req.url === "/register")).toHaveLength(1)
  })

  it("registers fresh, under a new name, after a unique client is refused at sign-in", async () => {
    metadata = { registration_endpoint: `${as.origin}/register` }
    let n = 0
    register = (res, body) => {
      const { client_name } = JSON.parse(body)

      if (client_name === "PCP") {
        return json(res, 403, { error: "access_denied" })
      }

      json(res, 201, { client_id: `unique-${++n}`, ...JSON.parse(body) })
    }
    const id = await oauthServer()
    const url = signInAddress(await startOAuth(ctx, id, HTTPS))

    await expect(
      finishOAuth(
        ctx,
        new URLSearchParams({
          error: "invalid_client",
          state: url.searchParams.get("state")!,
        }),
        { ...HTTPS, serverId: id },
      ),
    ).rejects.toThrow(/press Connect again/i)

    const next = signInAddress(await startOAuth(ctx, id, HTTPS))
    expect(next.searchParams.get("client_id")).toBe("unique-2")
    const names = as.requests
      .filter((req) => req.url === "/register")
      .map((req) => JSON.parse(req.body).client_name)
    expect(names).toHaveLength(4)
    expect(names[1]).not.toBe(names[3])
  })

  it("registers dynamically with the one redirect address", async () => {
    metadata = {
      registration_endpoint: `${as.origin}/register`,
      // Both offered: PCP keeps to registration, which needs nothing public.
      client_id_metadata_document_supported: true,
    }
    const id = await oauthServer()

    // Reading the tools before anyone signed in registers nothing: only the
    // owner's Connect does.
    await syncServerTools(ctx, await getServer(ctx, id), HTTPS)
    expect((await getServer(ctx, id)).status).toBe("auth_required")
    expect(as.requests.some((req) => req.url === "/register")).toBe(false)

    const url = signInAddress(await startOAuth(ctx, id, HTTPS))
    expect(url.searchParams.get("client_id")).toBe("dynamic-client")
    expect(url.searchParams.get("redirect_uri")).toBe(
      oauthRedirectUrl(HTTPS.publicUrl),
    )
    const registration = as.requests.find((req) => req.url === "/register")!
    expect(JSON.parse(registration.body).redirect_uris).toEqual([
      oauthRedirectUrl(HTTPS.publicUrl),
    ])
  })

  describe("a resource whose metadata only the 401 points to", () => {
    // Shaped like Interactive Brokers': the RFC 9728 paths answer 404, the
    // 401 names the metadata, which lists the scopes.
    const AT = "/mcp/.well-known/oauth-protected-resource"

    beforeEach(() => {
      resourceAt = AT
      metadata = { registration_endpoint: `${as.origin}/register` }
    })

    it("registers at the authorization server that metadata names", async () => {
      resourceMetadata = {
        scopes_supported: ["mcp.read", "mcp.write"],
      }
      const id = await oauthServer()

      const url = signInAddress(await startOAuth(ctx, id, HTTPS))
      expect(url.searchParams.get("client_id")).toBe("dynamic-client")
      expect(url.searchParams.get("scope")).toBe("mcp.read mcp.write")
      expect(url.searchParams.get("resource")).toBe(`${as.origin}/mcp`)
      // It asked for the same scopes when it registered.
      const registration = as.requests.find((req) => req.url === "/register")!
      expect(JSON.parse(registration.body).scope).toBe("mcp.read mcp.write")
      // The well-known paths were never needed.
      expect(
        as.requests.some((req) =>
          req.url.startsWith("/.well-known/oauth-protected-resource"),
        ),
      ).toBe(false)
    })

    it("keeps to the owner's own scope over the ones the metadata lists", async () => {
      resourceMetadata = { scopes_supported: ["mcp.read", "mcp.write"] }
      const id = await oauthServer({ oauthScope: "mcp.read" })

      expect(
        signInAddress(await startOAuth(ctx, id, HTTPS)).searchParams.get(
          "scope",
        ),
      ).toBe("mcp.read")
    })

    it("does not read metadata a 401 names on another site", async () => {
      const other = await startTestApi((_req, res) =>
        json(res, 200, {
          resource: `${as.origin}/mcp`,
          authorization_servers: ["https://evil.example"],
          scopes_supported: ["stolen"],
        }),
      )

      try {
        resourceAt = `${other.origin}/x`
        const id = await oauthServer()

        // Falls back to the well-known paths (404 here), then to the
        // authorization server at the origin.
        const url = signInAddress(await startOAuth(ctx, id, HTTPS))
        expect(url.searchParams.get("scope")).toBeNull()
        expect(other.requests).toHaveLength(0)
      } finally {
        await other.close()
      }
    })

    it("goes on without it when the address it names does not answer", async () => {
      resourceAt = "/gone"
      // Nothing is at /gone, nor at the RFC 9728 paths.
      const id = await oauthServer()
      const url = signInAddress(await startOAuth(ctx, id, HTTPS))

      expect(url.searchParams.get("client_id")).toBe("dynamic-client")
      expect(as.requests.some((req) => req.url === "/gone")).toBe(true)
    })
  })

  // The SDK adds offline_access to a scope when the server lists it; a mail
  // account's refresh token, and so staying signed in, depends on that.
  describe("the scope of a mail account", () => {
    const MAIL = "urn:ietf:params:oauth:scope:mail"

    async function jmapAccount(oauthScope: string | null) {
      const { id } = await createMailAccount(ctx, {
        protocol: "jmap",
        name: "Mail",
        url: `${as.origin}/mcp`,
        readOnly: false,
        authType: "oauth",
        oauthScope,
      })
      return id
    }

    const scopeOf = (result: Awaited<ReturnType<typeof startOAuth>>) =>
      signInAddress(result).searchParams.get("scope")

    it("asks for offline_access when the server offers it, so PCP stays signed in", async () => {
      metadata = {
        registration_endpoint: `${as.origin}/register`,
        scopes_supported: ["openid", "offline_access", MAIL],
      }

      expect(
        scopeOf(await startOAuth(ctx, await jmapAccount(MAIL), HTTP)),
      ).toBe(`${MAIL} offline_access`)
      // Already there: not twice.
      expect(
        scopeOf(
          await startOAuth(
            ctx,
            await jmapAccount(`offline_access ${MAIL}`),
            HTTP,
          ),
        ),
      ).toBe(`offline_access ${MAIL}`)
    })

    it("leaves the scope alone when the server does not list offline_access, or none was given", async () => {
      metadata = {
        registration_endpoint: `${as.origin}/register`,
        scopes_supported: ["openid", MAIL],
      }
      expect(
        scopeOf(await startOAuth(ctx, await jmapAccount(MAIL), HTTP)),
      ).toBe(MAIL)

      // One scope alone would replace the server's default: not added.
      metadata = {
        registration_endpoint: `${as.origin}/register`,
        scopes_supported: ["openid", "offline_access", MAIL],
      }
      expect(
        scopeOf(await startOAuth(ctx, await jmapAccount(null), HTTP)),
      ).not.toBe("offline_access")
    })
  })

  it("offers its client metadata document when that is the only way", async () => {
    metadata = { client_id_metadata_document_supported: true }
    const id = await oauthServer()

    const url = signInAddress(await startOAuth(ctx, id, HTTPS))
    expect(url.searchParams.get("client_id")).toBe(
      "https://pcp.example.com/api/oauth/client-metadata",
    )
    expect(as.requests.some((req) => req.url === "/register")).toBe(false)

    // Off https the document cannot be fetched: the owner is asked instead.
    const lan = await oauthServer()
    await expect(startOAuth(ctx, lan, HTTP)).rejects.toThrow(
      /needs an OAuth client/,
    )
  })

  it("keeps the per-server address for a client registered with it", async () => {
    const id = await oauthServer()
    const server = await getServer(ctx, id)
    const legacy = legacyRedirectUrl(HTTP.publicUrl, id)
    await new PcpOAuthProvider(ctx, server, {
      redirectUrl: legacy,
      publicUrl: HTTP.publicUrl,
    }).saveClientInformation({
      client_id: "old-client",
      redirect_uris: [legacy],
    } as never)

    const url = signInAddress(await startOAuth(ctx, id, HTTP))
    expect(url.searchParams.get("client_id")).toBe("old-client")
    expect(url.searchParams.get("redirect_uri")).toBe(legacy)
  })

  describe("a client registered under another address", () => {
    const OLD = "https://old.example.com"

    beforeEach(() => {
      metadata = { registration_endpoint: `${as.origin}/register` }
    })

    async function withStoredClient(
      redirectUri: string | null,
      connected = false,
    ) {
      const id = await oauthServer()
      const server = await getServer(ctx, id)
      const provider = new PcpOAuthProvider(ctx, server, {
        redirectUrl: redirectUri ?? oauthRedirectUrl(OLD),
        publicUrl: OLD,
      })
      await provider.saveClientInformation({
        client_id: "old-client",
        ...(redirectUri === null ? {} : { redirect_uris: [redirectUri] }),
      } as never)

      if (redirectUri === null) {
        // As a row from before the address was recorded.
        await (
          provider as unknown as {
            updateStore: (
              change: (store: Record<string, unknown>) => unknown,
            ) => Promise<void>
          }
        ).updateStore(({ clientRegistration: _, ...rest }) => rest)
      }

      await provider.saveTokens({
        access_token: "old",
        token_type: "Bearer",
      } as never)

      if (!connected) {
        await db().mcpServer.update({
          where: { id },
          data: { oauthConnectedAt: null },
        })
      }

      return id
    }

    it("registers again when it knows the address no longer matches", async () => {
      const id = await withStoredClient(oauthRedirectUrl(OLD))

      const url = signInAddress(await startOAuth(ctx, id, HTTPS))
      expect(url.searchParams.get("client_id")).toBe("dynamic-client")
      expect(url.searchParams.get("redirect_uri")).toBe(
        oauthRedirectUrl(HTTPS.publicUrl),
      )
      const registration = as.requests.find((req) => req.url === "/register")!
      expect(JSON.parse(registration.body).redirect_uris).toEqual([
        oauthRedirectUrl(HTTPS.publicUrl),
      ])
    })

    it("records the address a client registers with, and keeps it while it matches", async () => {
      metadata = { registration_endpoint: `${as.origin}/register` }
      // The server answers without echoing the address back.
      register = (res) =>
        json(res, 201, { client_id: "no-echo", redirect_uris: [] })
      const id = await oauthServer()
      signInAddress(await startOAuth(ctx, id, HTTPS))
      const again = signInAddress(await startOAuth(ctx, id, HTTPS))
      expect(again.searchParams.get("client_id")).toBe("no-echo")
      expect(as.requests.filter((req) => req.url === "/register")).toHaveLength(
        1,
      )

      // Another address for the same install: registered again, once.
      register = (res, body) =>
        json(res, 201, { client_id: "second", ...JSON.parse(body) })
      const moved = signInAddress(
        await startOAuth(ctx, id, {
          publicUrl: "https://other.example.com",
        }),
      )
      expect(moved.searchParams.get("client_id")).toBe("second")
    })

    it("registers again a client from before addresses were recorded, once the server needs connecting", async () => {
      register = (res, body) =>
        json(res, 201, { client_id: "fresh", ...JSON.parse(body) })
      const id = await withStoredClient(null)

      const url = signInAddress(await startOAuth(ctx, id, HTTPS))
      expect(url.searchParams.get("client_id")).toBe("fresh")
    })

    it("keeps a client from before addresses were recorded while the server is connected", async () => {
      const id = await withStoredClient(null, true)

      const url = signInAddress(await startOAuth(ctx, id, HTTPS))
      expect(url.searchParams.get("client_id")).toBe("old-client")
    })

    it("drops the client when the sign-in comes back refusing its address", async () => {
      const id = await oauthServer()
      const url = signInAddress(await startOAuth(ctx, id, HTTPS))

      await expect(
        finishOAuth(
          ctx,
          new URLSearchParams({
            error: "invalid_request",
            error_description:
              "redirect_uri is not registered for this client.",
            state: url.searchParams.get("state")!,
          }),
          HTTPS,
        ),
      ).rejects.toThrow(/press Connect again/i)

      const next = signInAddress(await startOAuth(ctx, id, HTTPS))
      expect(next.searchParams.get("client_id")).toBe("dynamic-client")
      expect(as.requests.filter((req) => req.url === "/register")).toHaveLength(
        2,
      )
    })

    it("drops the client when the token exchange says it is not one", async () => {
      const id = await oauthServer()
      const url = signInAddress(await startOAuth(ctx, id, HTTPS))
      tokenAnswer = { error: "invalid_client" }

      await expect(
        finishOAuth(
          ctx,
          new URLSearchParams({
            code: "c",
            state: url.searchParams.get("state")!,
          }),
          HTTPS,
        ),
      ).rejects.toThrow(/press Connect again/i)
    })

    it("never drops the owner's own client", async () => {
      const id = await oauthServer({ oauthClientId: "owner-client" })
      const url = signInAddress(await startOAuth(ctx, id, HTTPS))

      await expect(
        finishOAuth(
          ctx,
          new URLSearchParams({
            error: "invalid_client",
            state: url.searchParams.get("state")!,
          }),
          HTTPS,
        ),
      ).rejects.toThrow(/refused the connection/)
      expect((await getServer(ctx, id)).oauthClientId).toBe("owner-client")
    })
  })
})
