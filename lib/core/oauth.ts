import {
  auth,
  discoverOAuthServerInfo,
  OAuthError,
  RegistrationRejectedError,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/client"

import type { VaultContext } from "./context"
import { randomSecret } from "./crypto"
import { db } from "./db"
import { PcpError } from "./errors"
import {
  chooseRegistration,
  clientMetadataUrl,
  legacyRedirectUrl,
  oauthRedirectUrl,
  registrationVerdict,
  rejectsRegisteredClient,
  retriesRegistration,
} from "./oauth-client"
import { getServer, setServerStatus } from "./servers"
import { syncEndpointTools } from "./endpoints"
import {
  endpointDiscovery,
  forgetOAuthTokens,
  needsConnecting,
  serverFetch,
  unredirectedServerFetch,
  PcpOAuthProvider,
  syncServerTools,
  verifiedEndpointDiscovery,
} from "./upstream"
import { makeRedactor } from "./openapi/redact"
import type { OpenServer } from "./server-meta"
import {
  failedSignInMessage,
  PlainHttpSignIn,
  requireSecureSignIn,
  signInFailureReason,
} from "./sign-in-failure"
import {
  boundedFetch,
  challengedMetadataUrl,
  probeChallenge,
} from "./oauth-resource"

/**
 * Connecting an OAuth-protected MCP server: PCP discovers the authorization
 * server and decides how to identify itself to it (lib/core/oauth-client.ts);
 * the SDK then registers PCP when that is the way, and builds the
 * authorization URL. The browser goes there and comes back to the callback
 * route with a code, which is exchanged for tokens.
 *
 * A server that does not let PCP register itself waits for the owner
 * (status client_required): they create a client with the provider, using
 * PCP's redirect address, and give PCP its ID and secret.
 */

export type StartResult = { redirectTo: string } | { connected: true }

export async function startOAuth(
  ctx: VaultContext,
  serverId: string,
  options: { publicUrl: string },
): Promise<StartResult> {
  const server = await getServer(ctx, serverId)

  if (server.authType !== "oauth") {
    throw new PcpError("state", `${server.name} does not use OAuth.`)
  }

  try {
    return await beginSignIn(ctx, server, options)
  } catch (error) {
    await keepFailure(ctx, server.id, error)
    throw error
  }
}

/** Failures the server's status line tells already. */
const onStatusLine = new WeakSet<Error>()

/**
 * Keeps why a sign-in failed as the server's status line, for its page and
 * check_server. Only while the server waits for its sign-in: one that is
 * connected goes on working when the owner gives up on signing in again. One
 * that waits for the owner's client keeps saying so, unless no client would
 * help either.
 */
async function keepFailure(
  ctx: VaultContext,
  serverId: string,
  error: unknown,
  code?: string,
): Promise<void> {
  const server = await getServer(ctx, serverId).catch(() => null)

  if (
    !server ||
    !needsConnecting(server) ||
    (server.status === "client_required" && !(error instanceof PlainHttpSignIn))
  ) {
    return
  }

  // What PCP sent can come back in a provider's words, which reach an
  // assistant from here.
  const client = await new PcpOAuthProvider(ctx, server, {
    redirectUrl: "",
    publicUrl: "",
  })
    .clientInformation()
    .catch(() => undefined)
  const sent = [client?.client_secret, code].filter(
    (value): value is string => typeof value === "string",
  )

  await setServerStatus(
    ctx,
    server.id,
    "auth_required",
    failedSignInMessage(
      makeRedactor(sent).text(signInFailureReason(error), { truncated: true }),
    ),
  )

  if (error instanceof Error) {
    onStatusLine.add(error)
  }
}

/**
 * The page a sign-in that failed sends the owner's browser to: the server's,
 * where its status line says why, or with the reason in the address where
 * the line does not (a server that is connected, or none that PCP knows).
 */
export function failedSignInPage(
  serverId: string | null,
  error: unknown,
): string {
  const page = serverId ? `/servers/${serverId}` : "/servers"

  return error instanceof Error && onStatusLine.has(error)
    ? page
    : `${page}?error=${encodeURIComponent(signInFailureReason(error).slice(0, 300))}`
}

async function beginSignIn(
  ctx: VaultContext,
  server: Awaited<ReturnType<typeof getServer>>,
  { publicUrl }: { publicUrl: string },
): Promise<StartResult> {
  const stateId = randomSecret(24)
  const probe = new PcpOAuthProvider(ctx, server, {
    redirectUrl: oauthRedirectUrl(publicUrl),
    publicUrl,
  })
  let storedClient = await probe.storedClient()
  const fixed = endpointDiscovery(server)

  if (server.kind === "openapi" && !fixed) {
    throw new PcpError(
      "state",
      `${server.name} has no OAuth sign-in from its schema. Save its settings to read it again.`,
    )
  }

  // A client PCP registered under another address (or another client
  // metadata document) than it sends now is refused by the server, so it is
  // registered again here. One from before the address was recorded can only
  // be judged once the server needs connecting; a connected one is left.
  const held = storedClient ? await probe.registration() : null
  let recorded = held?.recorded

  if (held) {
    const verdict = registrationVerdict({
      client: held.client,
      recorded: held.recorded,
      redirectUrl: oauthRedirectUrl(publicUrl),
      legacyUrl: legacyRedirectUrl(publicUrl, server.id),
      metadataUrl: clientMetadataUrl(publicUrl),
    })

    if (
      verdict === "stale" ||
      (verdict === "unknown" && server.oauthConnectedAt === null)
    ) {
      await probe.forgetRegisteredClient()
      storedClient = undefined
      recorded = undefined
    }
  }

  // An endpoint's sign-in is the one stored from its schema, which its
  // authorization server may add to (where PCP registers itself) but never
  // change; an MCP server's is discovered. The owner's client makes either
  // unnecessary.
  let discovery: OAuthDiscoveryState | undefined
  let elsewhere: { authorization: string; token: string } | null = null

  if (fixed) {
    ;({ discovery, elsewhere } = server.oauthClientId
      ? { discovery: fixed, elsewhere: null }
      : await verifiedEndpointDiscovery(server, fixed))
  } else if (!server.oauthClientId) {
    discovery = await discover(server)
  }

  // Before a client is registered, or asked of the owner.
  if (discovery) {
    requireSecureSignIn(server, discovery)
  }

  const method = chooseRegistration({
    clientId: server.oauthClientId,
    storedClient: storedClient !== undefined,
    metadata: discovery?.authorizationServerMetadata,
    metadataUrl: clientMetadataUrl(publicUrl),
  })

  if (method === "needs-client") {
    throw await needsClient(
      ctx,
      server,
      publicUrl,
      elsewhere
        ? `it publishes its sign-in at ${elsewhere.authorization} and its tokens at ${elsewhere.token}, not the addresses this endpoint was approved with, and PCP signs in only where you approved`
        : undefined,
    )
  }

  const provider = new PcpOAuthProvider(ctx, server, {
    redirectUrl: redirectFor(storedClient, recorded, publicUrl, server.id),
    publicUrl,
    stateId,
    ...(method === "metadata-document"
      ? { clientMetadataUrl: clientMetadataUrl(publicUrl)! }
      : {}),
  })

  if (discovery) {
    // The flow uses what was just discovered rather than asking again.
    await provider.saveDiscoveryState(discovery)
  }

  let result: Awaited<ReturnType<typeof auth>>
  let signing = provider

  try {
    result = await auth(provider, {
      serverUrl: server.url,
      scope: server.oauthScope ?? undefined,
      fetchFn: serverFetch(server),
    })
  } catch (error) {
    // A registration endpoint that refuses PCP may be refusing a duplicate
    // of an earlier client (same name, same address): one more try, as a
    // client of this server's own, before the owner is asked for anything.
    if (
      error instanceof RegistrationRejectedError &&
      method === "dynamic" &&
      retriesRegistration(error.status, error.body)
    ) {
      const again = new PcpOAuthProvider(ctx, server, {
        redirectUrl: legacyRedirectUrl(publicUrl, server.id),
        publicUrl,
        stateId,
        uniqueNonce: randomSecret(3),
      })

      if (discovery) {
        await again.saveDiscoveryState(discovery)
      }

      signing = again

      try {
        result = await auth(again, {
          serverUrl: server.url,
          scope: server.oauthScope ?? undefined,
          fetchFn: serverFetch(server),
        })
      } catch (second) {
        if (second instanceof RegistrationRejectedError) {
          throw await needsClient(
            ctx,
            server,
            publicUrl,
            `it refused PCP's registration twice: as "PCP" (${refusalDetail(error)}), then with a name and callback address of this server's own (${refusalDetail(second)})`,
            "Or ask the provider to allow PCP's registration, or the callback address " +
              legacyRedirectUrl(publicUrl, server.id) +
              ".",
          )
        }

        throw await droppedClient(again, server, second)
      }
    } else if (error instanceof RegistrationRejectedError) {
      // An allow-list of clients, or a guessed /register that is not there.
      throw await needsClient(ctx, server, publicUrl, rejection(error))
    } else {
      throw await droppedClient(provider, server, error)
    }
  }

  if (result === "REDIRECT") {
    if (!signing.authorizationUrl) {
      throw new PcpError("upstream", "The server did not say where to sign in.")
    }

    return { redirectTo: signing.authorizationUrl.toString() }
  }

  await afterConnecting(ctx, server, publicUrl)

  return { connected: true }
}

async function discover(
  server: Pick<OpenServer, "url" | "kind" | "publicOnly">,
): Promise<OAuthDiscoveryState | undefined> {
  const fetchFn = serverFetch(server)

  try {
    // The address the server's own 401 names comes first (the MCP spec), then
    // the RFC 9728 paths the SDK tries. Each lookup is under the server's
    // address rule, the first without following a redirect.
    const named = challengedMetadataUrl(
      server.url,
      await probeChallenge(server.url, unredirectedServerFetch(server)),
    )

    if (named) {
      const info = await discoverOAuthServerInfo(server.url, {
        resourceMetadataUrl: named,
        fetchFn: boundedFetch(unredirectedServerFetch(server)),
      }).catch(() => undefined)

      if (info?.resourceMetadata) {
        return {
          authorizationServerUrl: String(info.authorizationServerUrl),
          resourceMetadataUrl: named.toString(),
          resourceMetadata: info.resourceMetadata,
          authorizationServerMetadata: info.authorizationServerMetadata,
        }
      }
    }
  } catch {
    // Not named, or not usable: the well-known paths next.
  }

  try {
    // Under the server's address rule, like everything else it reaches.
    const info = await discoverOAuthServerInfo(server.url, { fetchFn })

    return {
      authorizationServerUrl: String(info.authorizationServerUrl),
      resourceMetadata: info.resourceMetadata,
      authorizationServerMetadata: info.authorizationServerMetadata,
    }
  } catch {
    // The SDK's own discovery runs next and reports what is wrong.
    return undefined
  }
}

/**
 * The redirect address for this flow. A client PCP registered before there
 * was one address for the whole install only knows the per-server one; the
 * server would refuse any other.
 */
function redirectFor(
  storedClient: object | undefined,
  recorded: { redirectUri?: string } | undefined,
  publicUrl: string,
  serverId: string,
): string {
  const current = oauthRedirectUrl(publicUrl)
  const legacy = legacyRedirectUrl(publicUrl, serverId)
  const listed = (storedClient as { redirect_uris?: unknown } | undefined)
    ?.redirect_uris
  const echoed = Array.isArray(listed) ? listed : []
  // What PCP recorded wins over what the server echoed (it may echo nothing).
  const registered = recorded?.redirectUri ? [recorded.redirectUri] : echoed

  return registered.includes(legacy) && !registered.includes(current)
    ? legacy
    : current
}

/**
 * An error the authorization server gave for the client PCP registered
 * (unknown, or not registered with this redirect address): that client is
 * forgotten, so the next Connect registers afresh, and the owner is told to
 * press it. Any other error is returned as it is. The owner's own client is
 * theirs to fix, so it is kept.
 */
async function droppedClient(
  provider: PcpOAuthProvider,
  server: { name: string; oauthClientId: string | null },
  error: unknown,
  said = false,
): Promise<unknown> {
  const text = error instanceof Error ? error.message : String(error)
  const rejected =
    said ||
    (error instanceof OAuthError &&
      rejectsRegisteredClient(error.code, error.message)) ||
    // The SDK has dropped the client already and has none for the code.
    /Existing OAuth client information is required/.test(text)

  if (!rejected || server.oauthClientId) {
    return error
  }

  await provider.forgetRegisteredClient()

  return new PcpError(
    "upstream",
    `${server.name} no longer accepts the client PCP registered with it (${text.slice(0, 200)}). PCP has forgotten it: press Connect again to register afresh.`,
  )
}

function rejection(error: RegistrationRejectedError): string {
  return `it refused PCP's registration (${refusalDetail(error)})`
}

function refusalDetail(error: RegistrationRejectedError): string {
  try {
    const body = JSON.parse(error.body) as {
      error?: string
      error_description?: string
    }
    const said = [body.error, body.error_description].filter(Boolean).join(": ")

    if (said) {
      return said.slice(0, 200)
    }
  } catch {
    // Not JSON: say only the status.
  }

  return `HTTP ${error.status}`
}

/**
 * Records that the server waits for the owner's client and says what to do.
 * The message is the server page's status line and what an assistant hears.
 */
async function needsClient(
  ctx: VaultContext,
  server: { id: string; name: string },
  publicUrl: string,
  why = "it does not let apps register themselves",
  hint = "",
): Promise<PcpError> {
  const message =
    `${server.name} needs an OAuth client from you: ${why}. Create one in the provider's developer settings with ${oauthRedirectUrl(publicUrl)} as its redirect URI, then give PCP its client ID and secret on the server's page.` +
    (hint ? ` ${hint}` : "")

  await setServerStatus(ctx, server.id, "client_required", message)
  const error = new PcpError("state", message)
  onStatusLine.add(error)

  return error
}

/**
 * Handles the authorization server's redirect back to PCP. The state
 * parameter names the flow, and the flow names the server; `serverId` is
 * given by the per-server callback address older registrations use.
 */
export async function finishOAuth(
  ctx: VaultContext,
  params: URLSearchParams,
  { publicUrl, serverId }: { publicUrl: string; serverId?: string },
): Promise<{ serverId: string }> {
  const stateId = params.get("state") ?? ""
  const state = stateId
    ? await db().oAuthState.findUnique({ where: { id: stateId } })
    : null

  if (!state || (serverId !== undefined && state.serverId !== serverId)) {
    throw new PcpError(
      "state",
      "This sign-in link is not one PCP started. Try connecting again.",
    )
  }

  // Another vault's flow reads as not found, like any other server of theirs.
  const server = await getServer(ctx, state.serverId)

  try {
    return await finishSignIn(ctx, server, state, params, publicUrl)
  } catch (error) {
    await keepFailure(ctx, server.id, error, params.get("code") ?? undefined)
    throw error
  }
}

async function finishSignIn(
  ctx: VaultContext,
  server: Awaited<ReturnType<typeof getServer>>,
  state: { id: string; redirectUri: string; expiresAt: Date },
  params: URLSearchParams,
  publicUrl: string,
): Promise<{ serverId: string }> {
  const stateId = state.id

  if (state.expiresAt.getTime() < Date.now()) {
    await db().oAuthState.delete({ where: { id: stateId } })
    throw new PcpError(
      "state",
      "This sign-in took too long. Try connecting again.",
    )
  }

  const error = params.get("error")

  if (error) {
    await db().oAuthState.delete({ where: { id: stateId } })
    const description = params.get("error_description") ?? ""

    if (rejectsRegisteredClient(error, description) && !server.oauthClientId) {
      const provider = new PcpOAuthProvider(ctx, server, {
        redirectUrl: state.redirectUri,
        publicUrl,
      })

      throw await droppedClient(
        provider,
        server,
        new Error(`${error}${description ? `: ${description}` : ""}`),
        true,
      )
    }

    throw new PcpError(
      "upstream",
      `${server.name} refused the connection (${error}${description ? `: ${description.slice(0, 200)}` : ""}).`,
    )
  }

  const code = params.get("code")

  if (!code) {
    throw new PcpError("state", "The sign-in came back without a code.")
  }

  const provider = new PcpOAuthProvider(ctx, server, {
    redirectUrl: state.redirectUri,
    publicUrl,
    stateId,
  })
  const discovery = await provider.discoveryState()
  const recordedIssuer =
    discovery?.authorizationServerMetadata?.issuer ??
    discovery?.authorizationServerUrl

  try {
    const result = await auth(provider, {
      serverUrl: server.url,
      authorizationCode: code,
      iss: reconcileIssuer(params.get("iss") ?? undefined, recordedIssuer),
      scope: server.oauthScope ?? undefined,
      fetchFn: serverFetch(server),
    })

    if (result !== "AUTHORIZED") {
      throw new PcpError("upstream", "The sign-in did not complete.")
    }
  } catch (error) {
    throw await droppedClient(provider, server, error)
  } finally {
    await db().oAuthState.deleteMany({ where: { id: stateId } })
  }

  await afterConnecting(ctx, await getServer(ctx, server.id), publicUrl)

  return { serverId: server.id }
}

/**
 * A server just connected: an MCP server's tools are read now that PCP may.
 * An endpoint's tools come from its schema, not the sign-in, so they are
 * rebuilt from the copy PCP holds, which also sets its status.
 */
async function afterConnecting(
  ctx: VaultContext,
  server: Awaited<ReturnType<typeof getServer>>,
  publicUrl: string,
): Promise<void> {
  if (server.kind === "openapi") {
    await syncEndpointTools(ctx, server, { fromCopy: true })
    return
  }

  await syncServerTools(ctx, server, { publicUrl })
}

/**
 * The server a callback is for, or null. Asked before finishOAuth, which
 * spends the state that names it.
 */
export async function serverForState(
  ctx: VaultContext,
  params: URLSearchParams,
): Promise<string | null> {
  const stateId = params.get("state")
  const state = stateId
    ? await db().oAuthState.findUnique({
        where: { id: stateId },
        select: { serverId: true, server: { select: { vaultId: true } } },
      })
    : null

  return state && state.server.vaultId === ctx.vaultId ? state.serverId : null
}

const LOOPBACK_HOSTS = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i

function isLoopback(hostname: string): boolean {
  return LOOPBACK_HOSTS.test(hostname)
}

/**
 * The `iss` a callback carries, reconciled with the issuer discovery
 * recorded. Next.js rewrites the first loopback address in a request URL to
 * "localhost" — and when the server listens on every address (:: in the
 * Docker image) that first address is the encoded `iss` value itself, so an
 * authorization server on 127.0.0.1 comes back as localhost and fails RFC
 * 9207's check.
 *
 * Only two loopback spellings of the same origin and path are treated as
 * the same issuer. Anything else goes to the SDK unchanged, so a real
 * mix-up (another host, port or path) is still refused.
 */
export function reconcileIssuer(
  received: string | undefined,
  recorded: string | undefined,
): string | undefined {
  if (!received || !recorded || received === recorded) {
    return received
  }

  let a: URL
  let b: URL

  try {
    a = new URL(received)
    b = new URL(recorded)
  } catch {
    return received
  }

  const sameApartFromHost =
    a.protocol === b.protocol &&
    a.port === b.port &&
    a.pathname === b.pathname &&
    a.search === b.search

  return sameApartFromHost && isLoopback(a.hostname) && isLoopback(b.hostname)
    ? recorded
    : received
}

export async function disconnectOAuth(
  ctx: VaultContext,
  serverId: string,
): Promise<void> {
  const server = await getServer(ctx, serverId)

  if (server.authType === "google") {
    throw new PcpError(
      "state",
      "This server signs in through your Google account: disconnect Google on its page.",
    )
  }

  await forgetOAuthTokens(ctx, server)
}

export async function pruneOAuthStates(): Promise<number> {
  const now = new Date()
  const { count } = await db().oAuthState.deleteMany({
    where: { expiresAt: { lt: now } },
  })
  // The Google sign-in's unfinished flows go the same way.
  const google = await db().oAuthAccountState.deleteMany({
    where: { expiresAt: { lt: now } },
  })

  return count + google.count
}
