import { conversationId } from "./sessions"

/**
 * Which session of a token asked the owner something, as far as its client
 * gives PCP anything to tell by. Kept on the request (asked_by), so one
 * agent's requests are not told to another that shares its token.
 *
 * Two kinds are known: a conversation the client names itself (certain), and
 * the connection PCP gave an Mcp-Session-Id to at initialize. A connection is
 * weaker both ways: a client that connects again gets a new one in the same
 * conversation, and one app may use one for several. So a request of another
 * connection is never hidden, only told as perhaps another session's. A
 * subagent uses its parent's connection, and counts as its parent.
 *
 * The client's own word: it decides what is told to whom, never what a
 * token may do or read.
 */

/** "conversation:<hash>" or "connection:<hash>"; null when not known. */
export type Asker = string | null

/** How a request stands to the session it is told to. */
export type Whose =
  /** Its own. */
  | "own"
  /** Another conversation's, for certain. */
  | "other"
  /** Another connection's: another session's, or its own from before. */
  | "apart"
  /** One of the two gives nothing to tell by. */
  | "unknown"

const CONVERSATION = "conversation:"
const HASH_CHARS = 32

/** The asker a session's key (sessions.ts) stands for. */
export function askerOf(sessionKey: string | null | undefined): Asker {
  const named = sessionKey ? conversationId(sessionKey) : null

  return named && `${named.kind}:${named.hash.slice(0, HASH_CHARS)}`
}

export function whose(session: Asker, asker: Asker): Whose {
  if (!session || !asker) return "unknown"
  if (session === asker) return "own"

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
