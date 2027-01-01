/**
 * What a client says about itself: when it opens a connection (MCP's
 * `initialize`), and on every request under protocol revision 2026-07-28,
 * which has no `initialize` and carries the client's info, capabilities and
 * protocol version in each request's `_meta` instead. Logged so the owner
 * can see which app is on the other end (Claude's chat, Cowork, Claude
 * Code), which is how PCP finds out what it can tell them apart by. Of the
 * headers only the names are kept, and the values of the few that label the
 * client (`LABEL_HEADERS`): never the authorization header's.
 */

import { sha256Hex } from "./crypto"

export type ClientInfo = { name?: string; title?: string; version?: string }

export type ClientHello = {
  client: ClientInfo
  protocolVersion?: string
  /** The capability names the client declares, with the names under each. */
  capabilities: Record<string, string[]>
  userAgent?: string
  /** Header names only, sorted. */
  headers: string[]
}

const MAX_TEXT = 200
const MAX_NAMES = 40

/** Headers whose values name the client, and are kept. */
const LABEL_HEADERS = ["mcp-protocol-version", "x-anthropic-client"]

const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion"
const CLIENT_INFO_META = "io.modelcontextprotocol/clientInfo"
const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities"
/**
 * ChatGPT's anonymized id of the conversation a tool call comes from. OpenAI
 * documents it for tool calls only, so an initialize or a listing has none.
 */
const CONVERSATION_META = "openai/session"
/**
 * Codex's ids on a tool call: `sessionId` at the top of `_meta`, and the same
 * in the turn's metadata, which only Codex sends. sessionId is a common name,
 * so it is read only beside that. A subagent has a thread id of its own and
 * its parent's session id, and counts as its parent.
 */
const CODEX_TURN_META = "x-codex-turn-metadata"
const CODEX_SESSION_META = "sessionId"
const CODEX_TURN_SESSION = "session_id"
/**
 * The id PCP gives a connection at initialize, which MCP has the client send
 * back on every later request (until revision 2026-07-28, which has none).
 */
export const CONNECTION_HEADER = "mcp-session-id"
/** What such an id may look like: visible ASCII, bounded. */
const CONVERSATION_ID = /^[\x21-\x7e]{1,200}$/

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, MAX_TEXT) : undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function names(value: unknown): string[] {
  return isObject(value)
    ? Object.keys(value)
        .slice(0, MAX_NAMES)
        .map((name) => name.slice(0, MAX_TEXT))
    : []
}

function clientInfo(value: unknown): ClientInfo {
  const info = isObject(value) ? value : {}

  return {
    name: text(info.name),
    title: text(info.title),
    version: text(info.version),
  }
}

function capabilities(declared: unknown): Record<string, string[]> {
  const result: Record<string, string[]> = {}

  for (const name of names(declared)) {
    result[name] = names((declared as Record<string, unknown>)[name])
  }

  return result
}

/**
 * The conversation a request's `_meta` names, as a hash (the id itself is
 * kept nowhere), or undefined without a usable id. The client's own word: it
 * picks what PCP says once (clients/sessions.ts) and which session the owner
 * allowed a tool for (allowances.ts), always within the token.
 */
function conversation(meta: Record<string, unknown>): string | undefined {
  const turn = meta[CODEX_TURN_META]

  return (
    hashedId(meta[CONVERSATION_META]) ??
    (isObject(turn)
      ? (hashedId(meta[CODEX_SESSION_META]) ??
        hashedId(turn[CODEX_TURN_SESSION]))
      : undefined)
  )
}

function hashedId(id: unknown): string | undefined {
  return typeof id === "string" && CONVERSATION_ID.test(id)
    ? sha256Hex(id)
    : undefined
}

/** The values of the headers that label the client, by name. */
function labelValues(headers: Headers): Record<string, string> {
  const labels: Record<string, string> = {}

  for (const name of LABEL_HEADERS) {
    const value = text(headers.get(name) ?? undefined)

    if (value !== undefined) {
      labels[name] = value
    }
  }

  return labels
}

function headerNames(headers: Headers): string[] {
  return [...headers.keys()].sort().slice(0, MAX_NAMES)
}

function parse(body: string): Record<string, unknown> | null {
  try {
    const message: unknown = JSON.parse(body)
    return isObject(message) ? message : null
  } catch {
    return null
  }
}

/**
 * The hello in a request's JSON-RPC body, or null when the body is not an
 * `initialize` request.
 */
export function clientHello(
  body: string,
  headers: Headers,
): ClientHello | null {
  const message = parse(body)

  if (message?.method !== "initialize") {
    return null
  }

  const params = isObject(message.params) ? message.params : {}

  return {
    client: clientInfo(params.clientInfo),
    protocolVersion: text(params.protocolVersion),
    capabilities: capabilities(params.capabilities),
    userAgent: text(headers.get("user-agent") ?? undefined),
    headers: headerNames(headers),
  }
}

/**
 * Whether the answer to a request's JSON-RPC body may carry the server's
 * instructions: `initialize` and `server/discover` do. Only the messages
 * known to never do so are ruled out, so one PCP does not know gets them.
 */
export function mayAskInstructions(body: string): boolean {
  const method = parse(body)?.method

  return !(
    method === "tools/call" ||
    method === "tools/list" ||
    method === "ping" ||
    (typeof method === "string" && method.startsWith("notifications/"))
  )
}

/**
 * What a request says about the app sending it, the first time this process
 * sees it from a token: the client named in its `_meta` (2026-07-28), the
 * capabilities and protocol version there, its user agent, the values of the
 * headers that label it, its header names, and the JSON-RPC method it
 * carried. A client that connected before PCP started (Claude's connectors
 * keep calling a stateless server without a new `initialize`) still shows up
 * this way. Null for one seen before.
 */
export type ClientSeen = {
  method?: string
  client?: ClientInfo
  protocolVersion?: string
  capabilities?: Record<string, string[]>
  /** It named its conversation (`conversation`); never the id. */
  conversation?: true
  userAgent?: string
  /** The values of `LABEL_HEADERS` the request carried. */
  labels: Record<string, string>
  headers: string[]
}

const MAX_SEEN = 1_000
const seen = new Set<string>()

export function clientSeen(
  tokenId: string,
  body: string,
  headers: Headers,
): ClientSeen | null {
  const message = parse(body)
  const params = isObject(message?.params) ? message.params : {}
  const meta = isObject(params._meta) ? params._meta : {}
  const labels = labelValues(headers)

  const described: ClientSeen = {
    method: text(message?.method),
    client:
      CLIENT_INFO_META in meta ? clientInfo(meta[CLIENT_INFO_META]) : undefined,
    protocolVersion: text(meta[PROTOCOL_VERSION_META]),
    capabilities:
      CLIENT_CAPABILITIES_META in meta
        ? capabilities(meta[CLIENT_CAPABILITIES_META])
        : undefined,
    conversation: conversation(meta) ? true : undefined,
    userAgent: text(headers.get("user-agent") ?? undefined),
    labels,
    headers: headerNames(headers),
  }
  // The same client sending another method is not new.
  const key = JSON.stringify([tokenId, { ...described, method: undefined }])

  if (seen.has(key)) {
    return null
  }

  // Forget the oldest rather than grow without end.
  if (seen.size >= MAX_SEEN) {
    seen.delete(seen.values().next().value as string)
  }

  seen.add(key)
  return described
}

/**
 * What one request says about its client, for picking its profile
 * (clients/detect.ts): the client named by initialize or, under 2026-07-28,
 * in the request's `_meta`, its user agent and the values of the headers
 * that label it. Whether it is an initialize, which starts a session, and
 * the conversation it names and the connection it came over, hashed, where
 * the client sends one. `session` is what a tool call passed as its session
 * handle, unchecked (clients/session-handle.ts). `given` is the id PCP is
 * giving this initialize.
 */
export type RequestClient = {
  initialize: boolean
  client?: ClientInfo
  conversation?: string
  connection?: string
  session?: string
  userAgent?: string
  labels: Record<string, string>
}

export function requestClient(
  body: string,
  headers: Headers,
  given: string | null = null,
): RequestClient {
  const message = parse(body)
  const params = isObject(message?.params) ? message.params : {}
  const meta = isObject(params._meta) ? params._meta : {}
  const initialize = message?.method === "initialize"
  const labels = labelValues(headers)

  const client =
    initialize && isObject(params.clientInfo)
      ? clientInfo(params.clientInfo)
      : CLIENT_INFO_META in meta
        ? clientInfo(meta[CLIENT_INFO_META])
        : undefined
  const named = conversation(meta)
  const connection = hashedId(given ?? headers.get(CONNECTION_HEADER))
  const args =
    message?.method === "tools/call" && isObject(params.arguments)
      ? params.arguments
      : {}

  return {
    initialize,
    ...(client?.name ? { client } : {}),
    ...(named ? { conversation: named } : {}),
    ...(connection ? { connection } : {}),
    ...(typeof args.session === "string" ? { session: args.session } : {}),
    userAgent: text(headers.get("user-agent") ?? undefined),
    labels,
  }
}
