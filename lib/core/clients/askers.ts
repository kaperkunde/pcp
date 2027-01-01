import type { KnownSession } from "./session-handle"
import { conversationId } from "./sessions"

/**
 * Which session of a token asked the owner something, as far as its client
 * gives PCP anything to tell by. Kept on the request (asked_by), so one
 * agent's requests are not told to another that shares its token.
 *
 * Three kinds are known: a conversation the client names itself (certain), a
 * session PCP gave a handle to (session-handle.ts), which the assistant
 * passes back, and the connection PCP gave an Mcp-Session-Id to at
 * initialize. A handle is one session's for certain, over a reconnect too,
 * but a session that lost its handle gets another. A connection is
 * weaker both ways: a client that connects again gets a new one in the same
 * conversation, and one app may use one for several. So a request of another
 * connection is never hidden, only told as perhaps another session's. A
 * subagent uses its parent's connection, and counts as its parent; one that
 * has a connection or handle of its own counts as its parent once it passes
 * the helper handle that one made for it (session-handle.ts), and its requests
 * keep which helper asked.
 *
 * It decides what is told to whom. It decides what a token may do in one
 * place only, "Allow for this session" (allowances.ts), which lifts an ask
 * for the session the owner gave it to: never for a connection, which PCP
 * neither checks nor requires (isOneSession).
 */

/**
 * "conversation:<hash>", "session:<hash>" or "connection:<hash>"; null when
 * not known.
 */
export type Asker = string | null

/** How a request stands to the session it is told to. */
export type Whose =
  /** Its own. */
  | "own"
  /** Another conversation's, for certain. */
  | "other"
  /** Another connection's or handle's: another session's, or its own from before. */
  | "apart"
  /** One of the two gives nothing to tell by. */
  | "unknown"

const CONVERSATION = "conversation:"
const SESSION = "session:"
const CONNECTION = "connection:"
const HASH_CHARS = 32

/** The asker a session's key (sessions.ts) stands for. */
export function askerOf(sessionKey: string | null | undefined): Asker {
  const named = sessionKey ? conversationId(sessionKey) : null

  return named && `${named.kind}:${named.hash.slice(0, HASH_CHARS)}`
}

/** What a request's client says of its session (detect.ts). */
export type AskingClient = {
  sessionKey: string
  /** The session handle the request passed, where it passed one. */
  session?: KnownSession
}

/**
 * The session a request's handle stands for, a helper's the one it helps;
 * null where it passed none.
 */
export function handleAsker(client: AskingClient | undefined): Asker {
  const session = client?.session

  return session
    ? (session.helper?.of ?? `${SESSION}${session.hash.slice(0, HASH_CHARS)}`)
    : null
}

/** Which helper of its session a request comes from; undefined for none. */
export function helperOf(
  client: AskingClient | undefined,
): AskingHelper | undefined {
  const session = client?.session

  return session?.helper
    ? { id: session.hash.slice(0, HASH_CHARS), name: session.helper.name }
    : undefined
}

/** A helper as a request keeps it: its handle's hash, and its name. */
export type AskingHelper = { id: string; name: string }

/**
 * The asker of a request, by the surest thing it shows: the conversation its
 * client names (detect.ts then reads no handle but a helper's, which goes
 * first), its handle, its connection.
 */
export function askerOfClient(client: AskingClient | undefined): Asker {
  return handleAsker(client) ?? askerOf(client?.sessionKey)
}

/** Whether an asker is one session and no other: what a grant may be given to. */
export function isOneSession(asker: Asker | undefined): asker is string {
  return Boolean(asker?.startsWith(CONVERSATION) || asker?.startsWith(SESSION))
}

/**
 * How a request stands to the client a call comes from: its own by the
 * handle or by the connection, as a session may have asked before it had
 * its handle, or left it out. To a session all its helpers ask is its own;
 * to a helper only what it asked itself is, and the rest is another's.
 */
export function whoseOfClient(
  client: AskingClient,
  asker: Asker,
  /** The helper that asked, where one did. */
  by?: AskingHelper | null,
): Whose {
  const helper = helperOf(client)

  if (helper) {
    const found = whose(askerOfClient(client), asker)
    return found === "own" && by?.id !== helper.id ? "apart" : found
  }

  return whose(askerOf(client.sessionKey), asker) === "own"
    ? "own"
    : whose(askerOfClient(client), asker)
}

/**
 * The same where each side may be known by more than one thing (its handle
 * and its connection): one that fits makes it its own, then what tells them
 * apart counts, the surest first.
 */
export function whoseOfAny(session: Asker[], askers: Asker[]): Whose {
  const found = session.flatMap((one) => askers.map((by) => whose(one, by)))

  return (
    (["own", "other", "apart"] as const).find((each) => found.includes(each)) ??
    "unknown"
  )
}

export function whose(session: Asker, asker: Asker): Whose {
  if (!session || !asker) return "unknown"
  if (session === asker) return "own"

  // One went by a handle and the other by its connection: nothing to compare.
  if (
    [session, asker].some((each) => each.startsWith(SESSION)) &&
    [session, asker].some((each) => each.startsWith(CONNECTION))
  ) {
    return "unknown"
  }

  return session.startsWith(CONVERSATION) && asker.startsWith(CONVERSATION)
    ? "other"
    : "apart"
}

/** What a session is called on the owner's screen: the same for all it asks. */
export function askerCode(asker: Asker): string | null {
  return asker
    ? asker
        .slice(asker.indexOf(":") + 1)
        .slice(0, 4)
        .toUpperCase()
    : null
}

/** The rows that may be this session's: all but another conversation's. */
export function maybeAskedBy(session: Asker) {
  return session?.startsWith(CONVERSATION)
    ? {
        OR: [
          { askedBy: null },
          { askedBy: session },
          { NOT: { askedBy: { startsWith: CONVERSATION } } },
        ],
      }
    : {}
}
