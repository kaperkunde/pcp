import "server-only"

import { checkRateLimit, type RateLimit } from "@kaperkunde/security"
import { after } from "next/server"
import type { z } from "zod"

import { afterAnswerScope } from "@/lib/core/after-answer"
import { resolveApiToken } from "@/lib/core/api-tokens"
import { bearerChallenge } from "@/lib/core/oauth-server/metadata"
import {
  ACCESS_TOKEN_PREFIX,
  resolveAccessToken,
} from "@/lib/core/oauth-server/tokens"
import { readCapped } from "@/lib/core/openapi/http"
import { voiceScope, type VoiceScope } from "@/lib/core/voice/device-token"
import { asVoiceError, VoiceError } from "@/lib/core/voice/errors"
import {
  MAX_VOICE_BODY_BYTES,
  VOICE_MIN_PROTOCOL,
  VOICE_PROTOCOL,
  VOICE_PROTOCOL_HEADER,
  VOICE_RATE,
} from "@/lib/core/voice/limits"
import { publicUrlFor, publicUrlWithoutSession } from "@/lib/server/public-url"
import { requestUpkeep } from "@/lib/server/upkeep"

/**
 * The one way into the voice app's API (app/api/voice/v1/): every route is
 * made here, so none can forget a check. In order: the access token of a
 * live token, one that is the owner's phone (never an assistant's, never a
 * session or a cookie), the protocol it speaks, how often it asks, and its
 * body within its size and shape. What a route throws as a VoiceError or a
 * PcpError is answered in the API's codes; anything else is PCP's fault and
 * says no more than that.
 */

type Params = Record<string, string>

type RouteContext = { params: Promise<Params> }

export function voiceRoute<B = undefined>(
  {
    body: schema,
    limit,
    maxBytes = MAX_VOICE_BODY_BYTES,
  }: {
    body?: z.ZodType<B>
    limit?: RateLimit
    /** A number, or what this phone's request may hold. */
    maxBytes?: number | ((scope: VoiceScope, params: Params) => number)
  },
  handler: (
    scope: VoiceScope,
    body: B,
    request: Request,
    params: Params,
  ) => Promise<Response | object | void>,
): (request: Request, context: RouteContext) => Promise<Response> {
  return async (request, context) => {
    try {
      // Next hands a route without parameters none at all.
      const params = (await context.params) ?? {}
      const scope = await phoneOf(request)
      checkProtocol(request)
      checkRate(`voice:${scope.tokenId}`, VOICE_RATE)

      if (limit) {
        checkRate(`voice:${scope.tokenId}:${routeOf(request, params)}`, limit)
      }

      const body = schema
        ? await jsonBody(
            request,
            schema,
            typeof maxBytes === "function" ? maxBytes(scope, params) : maxBytes,
          )
        : (undefined as B)
      // As /mcp does: what a call hands on to do once it has answered.
      const later = afterAnswerScope()
      const answer = await later.run(() =>
        handler(scope, body, request, params),
      )
      after(() => later.drain())
      requestUpkeep(scope.ctx, scope.publicUrl)

      return answered(answer)
    } catch (error) {
      return refusal(error, request)
    }
  }
}

function bearer(request: Request): string | null {
  const match = (request.headers.get("authorization") ?? "").match(
    /^Bearer\s+(.+)$/i,
  )
  return match ? match[1].trim() : null
}

async function phoneOf(request: Request): Promise<VoiceScope> {
  const token = bearer(request)

  if (token?.startsWith(ACCESS_TOKEN_PREFIX)) {
    const resolved = await resolveAccessToken(token)

    if (resolved) {
      const scope = voiceScope(
        resolved,
        await publicUrlFor(resolved.ctx, request),
      )
      if (scope) return scope
      throw notAPhone()
    }
  } else if (token && (await resolveApiToken(token))) {
    // An API token never is one: only a sign-in on the consent page makes it.
    throw notAPhone()
  }

  throw new VoiceError(
    "unauthorized",
    "This needs the access token of a phone signed in to PCP.",
  )
}

function notAPhone(): VoiceError {
  return new VoiceError(
    "not_voice_device",
    "This token is an assistant's, not a phone's.",
  )
}

function checkProtocol(request: Request): void {
  const spoken = Number(request.headers.get(VOICE_PROTOCOL_HEADER) ?? NaN)

  if (
    !Number.isInteger(spoken) ||
    spoken < VOICE_MIN_PROTOCOL ||
    spoken > VOICE_PROTOCOL
  ) {
    throw new VoiceError(
      "protocol_unsupported",
      `Send ${VOICE_PROTOCOL_HEADER} with a protocol PCP speaks.`,
      { min: VOICE_MIN_PROTOCOL, max: VOICE_PROTOCOL },
    )
  }
}

function checkRate(key: string, limit: RateLimit): void {
  if (!checkRateLimit(key, limit).allowed) {
    throw new VoiceError("paced", "Too many requests; slow down.", {
      retry_after_ms: Math.min(limit.windowMs, 30_000),
    })
  }
}

/** The route itself, its parameters by name: one limit for all their values. */
function routeOf(request: Request, params: Params): string {
  const names = new Map(
    Object.entries(params).map(([name, value]) => [value, `[${name}]`]),
  )
  const path = new URL(request.url).pathname
    .split("/")
    .map((part) => names.get(decoded(part)) ?? part)
    .join("/")

  return `${request.method} ${path}`
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

async function jsonBody<B>(
  request: Request,
  schema: z.ZodType<B>,
  maxBytes: number,
): Promise<B> {
  const bytes = await cappedBody(request, maxBytes)
  let value: unknown

  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch {
    throw new VoiceError("validation", "The body is not valid JSON.")
  }

  const parsed = schema.safeParse(value)

  if (!parsed.success) {
    const [issue] = parsed.error.issues
    const field = issue.path.join(".")

    throw new VoiceError(
      "validation",
      field ? `${field}: ${issue.message}` : issue.message,
      field ? { field } : {},
    )
  }

  return parsed.data
}

/** A request's body, whatever it is, refused once it is over `maxBytes`. */
export async function cappedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0")
  const tooLarge = () =>
    new VoiceError("too_large", `The body is over ${maxBytes} bytes.`)

  if (declared > maxBytes) throw tooLarge()

  // The header only refuses early: what arrives is counted.
  const { bytes, truncated } = await readCapped(request, maxBytes)

  if (truncated) throw tooLarge()

  return bytes
}

function withHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set("Cache-Control", "no-store")
  headers.set(VOICE_PROTOCOL_HEADER, String(VOICE_PROTOCOL))

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function answered(answer: Response | object | void): Response {
  return withHeaders(
    answer instanceof Response
      ? answer
      : answer === undefined
        ? new Response(null, { status: 204 })
        : Response.json(answer),
  )
}

async function refusal(error: unknown, request: Request): Promise<Response> {
  let known = asVoiceError(error)

  if (!known) {
    console.error("[voice] request error", error)
    known = new VoiceError("internal", "PCP could not answer this request.")
  }

  const response = Response.json(known, { status: known.status })

  if (known.code === "unauthorized") {
    response.headers.set(
      "WWW-Authenticate",
      bearerChallenge(
        await publicUrlWithoutSession(request),
        bearer(request) !== null,
      ),
    )
  }

  if (known.code === "paced") {
    const { retry_after_ms: wait } = known.extra as { retry_after_ms?: number }
    response.headers.set("Retry-After", String(Math.ceil((wait ?? 0) / 1_000)))
  }

  return withHeaders(response)
}
