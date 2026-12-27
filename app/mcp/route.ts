import { createMcpHandler, INVALID_REQUEST } from "@modelcontextprotocol/server"
import { after } from "next/server"

import { afterAnswerScope } from "@/lib/core/after-answer"
import { reviewWaiting } from "@/lib/core/agent/trigger"
import { resolveApiToken } from "@/lib/core/api-tokens"
import { clientHello, clientSeen, requestClient } from "@/lib/core/client-hello"
import { detectClient, noteClientSeen } from "@/lib/core/clients/detect"
import {
  buildGatewayServer,
  ensureCatalogue,
  loadGatewayServers,
  type GatewayScope,
} from "@/lib/core/gateway"
import { usableExitNames } from "@/lib/core/exits/use"
import { instructionMemories } from "@/lib/core/memories"
import { instructionSkills } from "@/lib/core/skills"
import { readOwnToolTiers } from "@/lib/core/tool-tiers"
import { bearerChallenge } from "@/lib/core/oauth-server/metadata"
import {
  ACCESS_TOKEN_PREFIX,
  resolveAccessToken,
} from "@/lib/core/oauth-server/tokens"
import { checkRateLimit } from "@kaperkunde/security"
import { publicUrlFor, publicUrlWithoutSession } from "@/lib/server/public-url"
import { loadResourceLimits } from "@/lib/core/resources/state"
import { runDueSyncs } from "@/lib/core/repos/sync"
import { ensureSealed } from "@/lib/core/sealing/convert"
import { catchUpVault } from "@/lib/core/vault-upkeep"
import { settleIdleBrowser } from "@/lib/core/browser/runtime"
import { deliverUploads, reconcileServices } from "@/lib/core/upstream"
import { ensureOwnStore } from "@/lib/core/storage/roots"

/**
 * The gateway endpoint: https://<pcp>/mcp
 *
 * A stateless Streamable HTTP MCP server. Every request carries a bearer
 * token: an API token, or an access token from PCP's own authorization
 * server (lib/core/oauth-server/) for an assistant that signed in. Either
 * names the vault and unwraps its key, so this one endpoint can serve any
 * number of vaults without knowing about them in advance. Without a valid
 * token the answer is 401, whose challenge points at the resource's
 * metadata: that is how a client that signs in finds out where.
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const RATE_LIMIT = { max: 240, windowMs: 60_000 }

const mcpHandler = createMcpHandler(
  async (ctx) => {
    const scope = ctx.authInfo?.extra?.scope as GatewayScope | undefined

    if (!scope) {
      throw new Error("the gateway was called without a resolved token")
    }

    // PCP's own store is always there: made on a vault's first request
    // when it is from before stores (and at setup otherwise).
    await ensureOwnStore(scope.ctx)

    const servers = await ensureCatalogue(
      scope,
      await loadGatewayServers(scope),
    )
    // run_code's description names the limits in force.
    await loadResourceLimits()

    return buildGatewayServer(scope, servers, {
      memories: scope.keepMemories
        ? await instructionMemories(scope.ctx, scope.tokenId)
        : null,
      skills: await instructionSkills(scope.ctx, scope.skillIds, scope.tokenId),
      // web_fetch's exit argument names the exits this token may use.
      exitNames: scope.webFetch
        ? await usableExitNames(scope.ctx, scope.tokenId)
        : [],
      // What PCP's own tools advertise follows the owner's tiers for them.
      ownTiers: await readOwnToolTiers(scope.ctx),
    })
  },
  {
    legacy: "stateless",
    onerror: (error) => console.error("[mcp] request error", error),
  },
)

// Stateless, in both eras: no session (Mcp-Session-Id) and no stream to
// resume (Last-Event-ID), so neither header is asked for or shown.
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers)

  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value)
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * A request refused before it reaches the MCP server: no token, too many,
 * a batch. JSON-RPC's Invalid Request, never a code in the -32000 to -32019
 * range MCP has left to older servers.
 */
function jsonRpcError(
  status: number,
  message: string,
  extra: HeadersInit = {},
) {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: INVALID_REQUEST, message },
      id: null,
    }),
    {
      status,
      headers: { "Content-Type": "application/json", ...extra },
    },
  )
}

function bearerTokenFrom(request: Request): string | null {
  const header = request.headers.get("authorization") ?? ""
  const match = header.match(/^Bearer\s+(.+)$/i)

  return match ? match[1].trim() : null
}

async function handle(request: Request): Promise<Response> {
  const token = bearerTokenFrom(request)
  const resolved = !token
    ? null
    : token.startsWith(ACCESS_TOKEN_PREFIX)
      ? await resolveAccessToken(token)
      : await resolveApiToken(token)

  if (!resolved) {
    return withCors(
      jsonRpcError(
        401,
        "This endpoint needs a PCP API token as a bearer token, or an assistant that signs in with OAuth.",
        {
          "WWW-Authenticate": bearerChallenge(
            await publicUrlWithoutSession(request),
            token !== null,
          ),
        },
      ),
    )
  }

  if (!checkRateLimit(`mcp:${resolved.tokenId}`, RATE_LIMIT).allowed) {
    return withCors(
      jsonRpcError(429, "Too many requests; slow down.", {
        "Retry-After": "30",
      }),
    )
  }

  const body = request.method === "POST" ? await request.clone().text() : ""

  // The rate limit counts requests. A JSON-RPC batch is many calls in one, so
  // it would get around it: the current protocol has no batches either.
  if (request.method === "POST") {
    if (body.trimStart().startsWith("[")) {
      return withCors(
        jsonRpcError(
          400,
          "Send one message per request; batches are not supported.",
        ),
      )
    }

    // Which app is on the other end, as it says when it connects and as its
    // requests show: the server log only, never the request log (the Log
    // page lists calls).
    const who = {
      token: resolved.tokenId,
      tokenName: resolved.tokenName.slice(0, 80),
      oauth: token?.startsWith(ACCESS_TOKEN_PREFIX) ?? false,
    }
    const hello = clientHello(body, request.headers)

    if (hello) {
      console.info("[mcp] initialize", JSON.stringify({ ...who, ...hello }))
    }

    const seen = clientSeen(resolved.tokenId, body, request.headers)

    if (seen) {
      console.info("[mcp] client", JSON.stringify({ ...who, ...seen }))
    }
  }

  // The app on the other end and the profile it is answered with
  // (lib/core/clients/): the owner's choice for the token, else what this
  // request and the token's last initialize show. The client last seen is
  // kept on the token for its Advanced page once this answer is sent.
  const client = detectClient(resolved, requestClient(body, request.headers))
  after(() => noteClientSeen(resolved.ctx, resolved, client).catch(() => {}))

  const scope: GatewayScope = {
    ...resolved,
    publicUrl: await publicUrlFor(resolved.ctx, request),
    client,
  }

  // What a call hands on to do once it has answered (an IMAP send's look
  // for its copy in Sent) runs once this answer is sent, inside this
  // request, with what the request brought.
  const later = afterAnswerScope()
  const response = await later.run(() =>
    mcpHandler.fetch(request, {
      authInfo: {
        token: "",
        clientId: resolved.tokenId,
        scopes: [],
        extra: { scope },
      },
    }),
  )
  after(() => later.drain())

  // Linked repositories due a sync are synced once this answer is sent,
  // with the key this request brought: nothing holds one in between.
  after(() => runDueSyncs(resolved.ctx, { publicUrl: scope.publicUrl }))
  // What an older PCP kept in plain text is sealed, a batch at a time;
  // and what once ran at boot (endpoints another version built, the
  // browser's tools) runs once per process, now that a key is here.
  after(() =>
    Promise.all([
      ensureSealed(resolved.ctx).catch((error) =>
        console.error("[sealing] could not seal the vault's rows", error),
      ),
      catchUpVault(resolved.ctx),
    ]),
  )
  // A browser the idle close left open for its persistent profile's
  // unsaved changes is saved and closed with this request's key (#205).
  after(() => settleIdleBrowser(resolved.ctx))
  // Services the owner left running whose container stopped are started
  // again the same way, throttled: never on a timer.
  after(() => reconcileServices(resolved.ctx, { publicUrl: scope.publicUrl }))
  // Requests the owner's AI agent has not reviewed yet (none could be
  // handed on when they were made) are reviewed the same way (#237).
  after(() => reviewWaiting(resolved.ctx, { publicUrl: scope.publicUrl }))
  // Files that arrived by an upload link for a store are saved there the
  // same way: the link holds no key that opens the store.
  after(() =>
    deliverUploads(resolved.ctx, { publicUrl: scope.publicUrl }).catch(
      (error) => console.error("[uploads] saving into a store failed", error),
    ),
  )

  return withCors(response)
}

export { handle as GET, handle as POST, handle as DELETE }

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}
