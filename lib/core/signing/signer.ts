import { createHmac, randomBytes } from "node:crypto"

import type { CallToolResult } from "@modelcontextprotocol/client"

import { PcpError } from "../errors"
import { AddressBlockedError } from "../openapi/address"
import type { CallOutcome } from "../openapi/call"
import { USER_AGENT } from "../openapi/limits"
import type { BuiltRequest } from "../openapi/request"
import type { SendOptions } from "../openapi/transport"
import { PublicOnlyRefusal } from "../public-only"
import { withThrottle } from "../throttle-signal"
import {
  tokenTiming,
  type JwtConfig,
  type JwtValues,
  type Recipe,
  type SigningConfig,
  type TokenStep,
} from "./config"
import { jwtSource, tokenFetch, type TokenRequestHeard } from "./jwt"
import {
  JWT_RENEW_EARLY_MS,
  MAX_TOKEN_CHARS,
  MAX_TOKEN_LIFETIME_S,
  MIN_TOKEN_CHARS,
  MIN_TOKEN_LIFETIME_S,
} from "./limits"
import { oauthNonce, signOAuth1 } from "./oauth1"
import { newNonce, recipeHeaders } from "./recipe"
import { sigV4Headers } from "./sigv4"
import { forgetToken, tokenFor, type Obtained } from "./token"

/**
 * What signs an API endpoint's requests (#228), built by upstream.ts from
 * the endpoint's signing configuration and the owner's secrets it decrypted
 * there. endpoints.ts hands it each request as it will be sent and gets the
 * headers back, so the call itself never holds a secret, only the finished
 * headers, as with every other credential. A recipe's token step is sent
 * through the same way the call is (`send`, the endpoint's own transport
 * and address rules), and its token is kept in memory only (token.ts).
 */

export type SigningKeys = {
  /** The key id: an access key, a client id, a consumer key. */
  keyId: string
  /** The secret the HMAC is made with; for a JWT, the private key. */
  secret: string
  /** AWS: the session token; OAuth 1.0a: the token. Empty for none. */
  token: string
  /** OAuth 1.0a: the token's secret. Empty for none. */
  tokenSecret: string
  /** A JWT's key id, issuer and the like: no secrets. */
  jwt?: JwtValues
}

/** Sends a request the signer makes itself: the token call. */
export type TokenSender = (request: BuiltRequest) => Promise<CallOutcome>

/** How an answer reads to the signer. */
export type Judged = {
  /** The token is no good: forget it, sign again, send once more. */
  renew: boolean
  /** The API refused the request's time. */
  clock: boolean
  /** The API's own result code, when the recipe says where it is. */
  code: string | null
}

export type RequestSigner = {
  /** The headers that sign this request, as it will be sent. */
  sign(
    request: BuiltRequest,
    send: TokenSender,
  ): Promise<Record<string, string>>
  /** Every value to keep out of what an API answers: the keys, the token. */
  redact(): string[]
  judge(outcome: CallOutcome): Judged
  /** Forgets the token this signer last signed with (after `renew`). */
  forget(): void
}

/** A token request the API refused: the key pair, the clock or the answer. */
export class TokenRefused extends PcpError {
  readonly refused: boolean

  constructor(message: string, refused: boolean) {
    super("upstream", message)
    this.refused = refused
  }
}

const PROCESS_KEY = randomBytes(32)

/**
 * Where a token is kept: the endpoint and a fingerprint of everything it
 * was got with (keyed under a random key of this process, so the
 * fingerprint says nothing of the secret).
 */
function cacheKey(
  serverId: string,
  baseUrl: string,
  keys: SigningKeys,
  how: Recipe | JwtConfig,
): string {
  const fingerprint = createHmac("sha256", PROCESS_KEY)
    .update(
      [baseUrl, keys.keyId, keys.secret, JSON.stringify([how, keys.jwt])].join(
        "\0",
      ),
    )
    .digest("hex")

  return `${serverId}:${fingerprint}`
}

function bodyBytes(body: BuiltRequest["body"]): Buffer {
  if (body === undefined) {
    return Buffer.alloc(0)
  }

  return typeof body === "string"
    ? Buffer.from(body, "utf8")
    : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
}

const MAX_SCANNED_ANSWER = 64 * 1024

/**
 * An answer's JSON, as the call passed it on: its structured content, or
 * its text (after the status line of an error). Undefined when it has none.
 */
export function answerJson(result: CallToolResult): unknown {
  if (result.structuredContent !== undefined) {
    return result.structuredContent
  }

  const block = result.content?.[0]
  const text =
    block?.type === "text" ? block.text.slice(0, MAX_SCANNED_ANSWER) : ""

  for (const candidate of [text, text.slice(text.indexOf("\n") + 1)]) {
    try {
      return JSON.parse(candidate)
    } catch {
      // Not JSON: the next way of reading it, or none.
    }
  }

  return undefined
}

/** The value at a dotted path in a JSON value. */
export function valueAt(value: unknown, path: string): unknown {
  let node = value

  for (const segment of path.split(".")) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) {
      return undefined
    }

    node = Object.hasOwn(node, segment)
      ? (node as Record<string, unknown>)[segment]
      : undefined
  }

  return node
}

/** An API's own result code at `path`, as text; null when there is none. */
function codeAt(json: unknown, path: string | undefined): string | null {
  if (!path) {
    return null
  }

  const code = valueAt(json, path)

  if (typeof code === "string" && code.length <= 64) {
    return code
  }

  return typeof code === "number" && Number.isInteger(code)
    ? String(code)
    : null
}

/** The token call, built as an operation's request is: under the base URL. */
function tokenRequest(step: TokenStep, baseUrl: string): BuiltRequest {
  const base = new URL(baseUrl)
  const url = new URL(base.origin)
  url.pathname = `${base.pathname.replace(/\/+$/, "")}${step.path}`
  url.search = new URLSearchParams(step.query ?? {}).toString()
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": USER_AGENT,
  }

  if (step.body !== undefined) {
    headers["content-type"] = step.content_type ?? "application/json"
  }

  for (const header of step.headers ?? []) {
    headers[header.name.toLowerCase()] = header.value
  }

  return {
    url: url.toString(),
    method: step.method,
    headers,
    ...(step.body !== undefined ? { body: step.body } : {}),
  }
}

/** Lower-case names, as buildRequest's headers have them. */
function lowered(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  )
}

const CLOCK_WORDS =
  "the clock of the machine PCP runs on is too far from the API's. Check that it keeps its time in sync (NTP)"

/** What an assistant is told when the API refused a request's time. */
export function clockMessage(name: string, code: string | null): string {
  return `${name} refused the request's time${code ? ` (${code})` : ""}: ${CLOCK_WORDS}; nothing was changed.`
}

/**
 * Signs in with a JWT made with the owner's private key: the same bearer
 * token for every call until shortly before it ends, and a new one once the
 * API answers 401.
 */
function jwtSigner(
  config: JwtConfig,
  keys: SigningKeys,
  endpoint: SignedEndpoint,
  now: () => number,
  reach: Pick<SendOptions, "dial"> | undefined,
): RequestSigner {
  const key = cacheKey(endpoint.id, endpoint.url, keys, config)
  const got = new Set<string>()
  let last: string | null = null

  const obtain = async (): Promise<Obtained> => {
    const heard: TokenRequestHeard = {}
    const answer = await jwtSource(
      config,
      keys.jwt ?? {},
      keys.secret,
      endpoint.url,
      tokenFetch(endpoint, reach, heard),
    ).token()

    if (!answer.ok) {
      if (heard.error instanceof AddressBlockedError) {
        throw new PublicOnlyRefusal(heard.error.message)
      }

      const limited = answer.code === "RATE_LIMITED"
      const refused = !limited && answer.code !== "UNAVAILABLE"

      throw withThrottle(
        new TokenRefused(
          `PCP could not sign in to ${endpoint.name}: ${answer.message}${refused ? " Check the private key and what goes with it on its page in PCP." : ""}`,
          refused,
        ),
        heard.throttle ??
          (limited ? { reason: "Too many token requests" } : null),
      )
    }

    const { token: value, expiresAt } = answer

    return {
      value,
      // One that does not say when it ends is not kept.
      refreshAt:
        expiresAt === null
          ? 0
          : expiresAt - Math.min(JWT_RENEW_EARLY_MS, (expiresAt - now()) / 2),
    }
  }

  return {
    async sign() {
      last = await tokenFor(key, now(), obtain)
      got.add(last)

      return { authorization: `Bearer ${last}` }
    },
    redact: () => [keys.secret, ...got],
    judge: (outcome) => ({
      renew: outcome.status === 401,
      clock: false,
      code: null,
    }),
    forget() {
      if (last !== null) {
        forgetToken(key, last)
      }
    },
  }
}

type SignedEndpoint = {
  id: string
  name: string
  url: string
  publicOnly: boolean
}

/**
 * Builds the signer for one endpoint's calls. `name` words its messages;
 * `now` and `nonce` are for tests. `reach` is a service's way in, for a
 * token asked of the API itself.
 */
export function makeSigner(
  config: SigningConfig,
  keys: SigningKeys,
  endpoint: SignedEndpoint,
  {
    now = Date.now,
    nonce,
    reach,
  }: {
    now?: () => number
    nonce?: () => string
    reach?: Pick<SendOptions, "dial">
  } = {},
): RequestSigner {
  if (config.scheme === "jwt") {
    return jwtSigner(config.jwt, keys, endpoint, now, reach)
  }

  const secrets = [keys.keyId, keys.secret, keys.token, keys.tokenSecret]
  const got: string[] = []
  let last: string | null = null

  if (config.scheme === "aws-sigv4") {
    return {
      async sign(request) {
        return sigV4Headers(
          { ...request, body: bodyBytes(request.body) },
          {
            accessKeyId: keys.keyId,
            secretAccessKey: keys.secret,
            sessionToken: keys.token,
          },
          config,
          now(),
        )
      },
      redact: () => secrets.filter(Boolean),
      judge: () => ({ renew: false, clock: false, code: null }),
      forget() {},
    }
  }

  if (config.scheme === "oauth1-hmac-sha1") {
    return {
      async sign(request) {
        const { authorization } = signOAuth1({
          method: request.method,
          url: request.url,
          ...(typeof request.body === "string" ? { body: request.body } : {}),
          contentType: request.headers["content-type"] ?? "",
          consumerKey: keys.keyId,
          consumerSecret: keys.secret,
          token: keys.token,
          tokenSecret: keys.tokenSecret,
          timestamp: String(Math.floor(now() / 1000)),
          nonce: nonce?.() ?? oauthNonce(),
          ...(config.realm !== undefined ? { realm: config.realm } : {}),
          version: true,
        })

        return { authorization }
      },
      redact: () => secrets.filter(Boolean),
      judge: () => ({ renew: false, clock: false, code: null }),
      forget() {},
    }
  }

  const recipe = config.recipe
  const step = recipe.token
  const key = cacheKey(endpoint.id, endpoint.url, keys, recipe)
  const nextNonce = () => nonce?.() ?? newNonce(recipe)

  const obtain = async (send: TokenSender): Promise<Obtained> => {
    const request = tokenRequest(step!, endpoint.url)
    const signed = recipeHeaders(
      recipe,
      request,
      { keyId: keys.keyId, secret: keys.secret, token: "" },
      {
        now: now(),
        nonce: nextNonce(),
        ...(step!.body_hash_literal !== undefined
          ? { bodyHashLiteral: step!.body_hash_literal }
          : {}),
      },
    )
    const outcome = await send({
      ...request,
      headers: { ...request.headers, ...lowered(signed) },
    })
    const json = answerJson(outcome.result)
    const code = codeAt(json, recipe.answers?.code_path)

    if (code !== null && recipe.answers?.clock_codes?.includes(code)) {
      throw new TokenRefused(clockMessage(endpoint.name, code), false)
    }

    const raw = valueAt(json, step!.token_path)
    const said = `HTTP ${outcome.status}${code !== null ? `, code ${code}` : ""}`

    if (
      typeof raw !== "string" ||
      raw.length < MIN_TOKEN_CHARS ||
      raw.length > MAX_TOKEN_CHARS ||
      !/^[\x21-\x7e]+( [\x21-\x7e]+)?$/.test(raw)
    ) {
      const refused =
        outcome.status === 401 ||
        outcome.status === 403 ||
        (outcome.status >= 200 && outcome.status < 300)

      throw new TokenRefused(
        refused
          ? `${endpoint.name} refused PCP's token request (${said}): check the key id and the secret it signs with on its page in PCP, and that they belong to this address.`
          : `${endpoint.name} answered PCP's token request without a token (${said}).`,
        refused,
      )
    }

    const prefix = step!.token_prefix ?? ""
    const value = prefix && !raw.startsWith(prefix) ? `${prefix}${raw}` : raw
    const timing = tokenTiming(step!)
    const answered = Number(
      step!.lifetime_path ? valueAt(json, step!.lifetime_path) : NaN,
    )
    const inSeconds = step!.lifetime_unit === "ms" ? answered / 1000 : answered
    const lifetime =
      Number.isFinite(inSeconds) &&
      inSeconds >= MIN_TOKEN_LIFETIME_S &&
      inSeconds <= MAX_TOKEN_LIFETIME_S
        ? inSeconds
        : timing.lifetimeS
    const refreshIn = Math.max(lifetime - timing.refreshEarlyS, lifetime / 2)
    got.push(raw, value)

    return { value, refreshAt: now() + refreshIn * 1000 }
  }

  return {
    async sign(request, send) {
      let token = ""

      if (step) {
        token = await tokenFor(key, now(), () => obtain(send))
        last = token
        // A token another call got is kept out of this call's answer too.
        got.push(token, token.replace(/^\S+ /, ""))
      }

      return recipeHeaders(
        recipe,
        request,
        { keyId: keys.keyId, secret: keys.secret, token },
        { now: now(), nonce: nextNonce() },
      )
    },
    redact: () => [...secrets, ...got].filter(Boolean),
    judge(outcome) {
      const answers = recipe.answers
      const code = codeAt(answerJson(outcome.result), answers?.code_path)

      return {
        renew:
          Boolean(step) &&
          ((answers?.renew_statuses ?? []).includes(outcome.status) ||
            (code !== null && (answers?.renew_codes ?? []).includes(code))),
        clock: code !== null && (answers?.clock_codes ?? []).includes(code),
        code,
      }
    },
    forget() {
      if (last !== null) {
        forgetToken(key, last)
      }
    },
  }
}

/** The answer's own code, for a clock refusal's message. */
export function answerCode(
  config: SigningConfig,
  result: CallToolResult,
): string | null {
  return config.scheme === "recipe"
    ? codeAt(answerJson(result), config.recipe.answers?.code_path)
    : null
}
