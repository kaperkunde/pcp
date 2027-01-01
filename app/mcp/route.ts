import { randomUUID } from "node:crypto"

import { createMcpHandler, INVALID_REQUEST } from "@modelcontextprotocol/server"
import { after } from "next/server"

import { afterAnswerScope } from "@/lib/core/after-answer"
import { resolveApiToken } from "@/lib/core/api-tokens"
import {
  clientHello,
  clientSeen,
  mayAskInstructions,
  CONNECTION_HEADER,
  requestClient,
} from "@/lib/core/client-hello"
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
import { ensureOwnStore } from "@/lib/core/storage/roots"
import { ensureLogServer } from "@/lib/core/log-server/server"
import { ensureSupportServer } from "@/lib/core/support/server"
import { ensureSessionLogName } from "@/lib/core/voice/device/server"
import { ensureVoiceServer } from "@/lib/core/voice/settings-server"
import { requestUpkeep } from "@/lib/server/upkeep"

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
    // So is PCP Voice's server, once the owner has a voice provider.
    await ensureVoiceServer(scope.ctx)
    // And PCP Support's, once an assistant wrote a report about PCP.
    await ensureSupportServer(scope.ctx)
    // And PCP Log's always, its own log allowed to every token at first.
    await ensureLogServer(scope.ctx)
    // A phone's session log under its new name, with the owner's levels.
    await ensureSessionLogName(scope.ctx)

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
      instructions: ctx.authInfo?.extra?.instructions !== false,
    })
  },
  {
    legacy: "stateless",
    onerror: (error) => console.error("[mcp] request error", error),
  },
)

// Stateless, in both eras: nothing is kept that a request needs, and there is
// no stream to resume (Last-Event-ID). An initialize gets an Mcp-Session-Id
// only so that sessions sharing a token can be told apart
// (lib/core/clients/askers.ts): it is never required, checked or ended.
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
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

  // The owner's phone is not an assistant (lib/core/voice/): its token works
  // on /api/voice/v1/ alone, which keeps the voice key it may be handed out
  // of reach of every MCP tool.
  if (resolved.voiceDevice) {
    return withCors(Response.json({ error: "voice_device" }, { status: 403 }))
  }

  if (!checkRateLimit(`mcp:${resolved.tokenId}`, RATE_LIMIT).allowed) {
    return withCors(
      jsonRpcError(429, "Too many requests; slow down.", {
        "Retry-After": "30",
      }),
    )
  }

  const body = request.method === "POST" ? await request.clone().text() : ""
  // The id this connection is told apart by, given with its initialize.
  let connection: string | null = null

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
      connection = randomUUID()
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
  const client = detectClient(
    resolved,
    requestClient(body, request.headers, connection),
  )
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
        extra: { scope, instructions: mayAskInstructions(body) },
      },
    }),
  )
  after(() => later.drain())

  requestUpkeep(resolved.ctx, scope.publicUrl)

  const answer = withCors(response)

  if (connection && response.ok) {
    answer.headers.set(CONNECTION_HEADER, connection)
  }

  return answer
}

export { handle as GET, handle as POST, handle as DELETE }

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}
