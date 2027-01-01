/**
 * What PCP remembers of a conversation, for the few things it says once per
 * session: the reminder to call search with no arguments (or read_memory every), the instructions' key
 * rules repeated for an app that does not show them (profiles.ts), and the
 * owner's answers to the token's requests, each told once.
 *
 * /mcp keeps nothing it needs between requests. Where the client names the
 * conversation itself (ChatGPT's `openai/session` on a tool call,
 * client-hello.ts), a session is a token and that conversation. Else, where
 * it sends back the Mcp-Session-Id PCP gave its initialize, a token and that
 * connection. Otherwise it is a token and the client it came from
 * (its name, or its profile without one), begun again by an initialize; two
 * conversations of such an app on one token at once share a session, which
 * is accepted. Either is forgotten after SESSION_IDLE_MS without a request,
 * so one picked up after a long pause gets the reminder again. The id is the
 * client's own word and no credential: here it decides only what is said
 * once, never what a token may do or read. A session handle
 * (session-handle.ts) changes none of these keys but that of the answers
 * told (answersKey): they go to the session that asked. In memory only,
 * bounded, and nothing of a request's content: three flags, two times, and the ids of the
 * owner's answers told lately with when they were given.
 */

/** How long a session lasts without a request. */
export const SESSION_IDLE_MS = 30 * 60 * 1000

/** How many sessions are kept; the least recently used goes first. */
export const MAX_SESSIONS = 2_000

/**
 * How far before a look the next one starts: an answer given while a look
 * ran, written a moment after it read, is found by the next one (and one
 * already told is skipped by its id).
 */
export const ANSWERED_SLACK_MS = 60_000

/** The most told answers a session keeps the ids of. */
export const MAX_ANSWERED_TOLD = 500

type SessionState = {
  startedAt: number
  lastAt: number
  /** read_memory (or memory) every ran in it. */
  memoryRead: boolean
  /** The reminder to call search with no arguments (or read_memory every) was given. */
  reminded: boolean
  /** The instructions' key rules were repeated in an answer. */
  mirrored: boolean
  /**
   * The owner's notes search has said in this session, by server slug or
   * skill ref, with the text said: said again only when it changed.
   */
  notesTold: Map<string, string>
  /**
   * Answers to the token's requests are looked for from this time on (ms);
   * null until the session first looks.
   */
  answeredSince: number | null
  /**
   * Answers told in this session (or that it read through
   * check_permission), by request id, with when the owner gave them, kept
   * while they are at or after answeredSince so a second look skips them.
   */
  answeredTold: Map<string, number>
  /**
   * Requests told (or read through check_permission) while they were still
   * running, by id, with when the owner allowed them. They are told again
   * once they have finished, and the cursor stays at or before the oldest.
   */
  answeredRunning: Map<string, number>
}

const sessions = new Map<string, SessionState>()

/** The key of a token's session with one client. */
export function sessionKey(tokenId: string, client: string): string {
  return `${tokenId}\n${client}`
}

/**
 * The key of one conversation of a token, by the hash of the id its client
 * gave it. The client's name is left out: a tool call under the older
 * protocol does not carry it, and what PCP remembers instead changes when
 * another app uses the token, which must not start the conversation over.
 */
export function conversationKey(tokenId: string, conversation: string): string {
  return `${tokenId}\nconversation\n${conversation}`
}

/** The key of one connection of a token, by its Mcp-Session-Id's hash. */
export function connectionKey(tokenId: string, connection: string): string {
  return `${tokenId}\nconnection\n${connection}`
}

/**
 * Where the owner's answers told to a session are kept: under its handle's
 * hash when it passed one, so sessions that share a connection each hear of
 * their own, else under its key.
 */
export function answersKey(
  tokenId: string,
  client: { sessionKey: string; session?: { hash: string } },
): string {
  return client.session
    ? `${tokenId}\nsession\n${client.session.hash}`
    : client.sessionKey
}

/** The conversation or connection a key names; null for a client's alone. */
export function conversationId(
  key: string,
): { kind: "conversation" | "connection"; hash: string } | null {
  const named = /^[^\n]*\n(conversation|connection)\n([0-9a-f]{64})$/.exec(key)

  return (
    named && {
      kind: named[1] as "conversation" | "connection",
      hash: named[2]!,
    }
  )
}

function fresh(now: number): SessionState {
  return {
    startedAt: now,
    lastAt: now,
    memoryRead: false,
    reminded: false,
    mirrored: false,
    notesTold: new Map(),
    answeredSince: null,
    answeredTold: new Map(),
    answeredRunning: new Map(),
  }
}

function keep(key: string, state: SessionState) {
  // Map keeps insertion order: setting again moves it to the end.
  sessions.delete(key)
  sessions.set(key, state)

  while (sessions.size > MAX_SESSIONS) {
    sessions.delete(sessions.keys().next().value as string)
  }
}

/** The session under a key, a new one when it was idle too long. */
function current(key: string, now: number): SessionState {
  const known = sessions.get(key)
  const state =
    known && now - known.lastAt <= SESSION_IDLE_MS ? known : fresh(now)

  state.lastAt = now
  keep(key, state)
  return state
}

/** When the session under a key was first seen, as far as it is remembered. */
export function sessionStartedAt(key: string, now = Date.now()): number {
  return current(key, now).startedAt
}

/**
 * A session passes its handle for the first time: what it was told under
 * `from` counts as told under `to`, where its calls look from now on.
 */
export function continueSession(
  from: string,
  to: string,
  now = Date.now(),
): void {
  const state = sessions.get(from)

  if (!state || sessions.has(to)) {
    return
  }

  keep(to, {
    ...state,
    lastAt: now,
    notesTold: new Map(state.notesTold),
    answeredTold: new Map(state.answeredTold),
    answeredRunning: new Map(state.answeredRunning),
  })
}

/** An initialize: the client starts over, and so does its session. */
export function startSession(key: string, now = Date.now()): void {
  keep(key, fresh(now))
}

/** search with no arguments (or read_memory every) ran: no reminder in this session any more. */
export function noteMemoryRead(key: string, now = Date.now()): void {
  current(key, now).memoryRead = true
}

/**
 * Whether to remind about search with no arguments (or read_memory every) now: once per session, and
 * only while it has not run.
 */
export function takeMemoryReminder(key: string, now = Date.now()): boolean {
  const state = current(key, now)

  if (state.memoryRead || state.reminded) {
    return false
  }

  state.reminded = true
  return true
}

/** Whether the key rules are still to be repeated in this session. */
export function takeMirror(key: string, now = Date.now()): boolean {
  const state = current(key, now)

  if (state.mirrored) {
    return false
  }

  state.mirrored = true
  return true
}

/** The most owner's notes a session keeps track of having said. */
export const MAX_NOTES_TOLD = 200

/**
 * Whether the session has been told this owner's note (by server slug or
 * skill ref) already, as it reads now; saying it counts as telling. False
 * the first time and when the text changed, so the owner's edit reaches
 * an assistant that read the old one.
 */
export function noteSeen(
  key: string,
  about: string,
  note: string,
  now = Date.now(),
): boolean {
  const state = current(key, now)

  if (state.notesTold.get(about) === note) {
    return true
  }

  state.notesTold.delete(about)
  state.notesTold.set(about, note)

  while (state.notesTold.size > MAX_NOTES_TOLD) {
    state.notesTold.delete(state.notesTold.keys().next().value as string)
  }

  return false
}

/** The rules were repeated another way (search's standing rules, or read_memory every). */
export function noteMirrored(key: string, now = Date.now()): void {
  current(key, now).mirrored = true
}

/**
 * Where to look for answers to the token's requests from, and the ones
 * this session was told already (`told`; `running` are those told while
 * they still ran: skipped only while they do). A session's first look
 * starts `windowMs` back, so a conversation begun after the owner answered
 * still hears of it.
 */
export function answeredCursor(
  key: string,
  windowMs: number,
  now = Date.now(),
): { since: number; told: ReadonlySet<string>; running: ReadonlySet<string> } {
  const state = current(key, now)
  state.answeredSince ??= now - windowMs

  return {
    since: state.answeredSince,
    told: new Set(state.answeredTold.keys()),
    running: new Set(state.answeredRunning.keys()),
  }
}

/**
 * Answers the session has heard of (told in a note, or read through
 * check_permission): not told again. `at` is when the owner answered. One
 * that was still `running` is told again once it has finished.
 */
export function noteAnswersTold(
  key: string,
  answers: { id: string; at: number; running?: boolean }[],
  now = Date.now(),
): void {
  const state = current(key, now)

  for (const { id, at, running } of answers) {
    state.answeredTold.delete(id)
    state.answeredRunning.delete(id)

    if (running) {
      state.answeredRunning.set(id, at)
    } else {
      state.answeredTold.set(id, at)
    }
  }

  for (const map of [state.answeredTold, state.answeredRunning]) {
    while (map.size > MAX_ANSWERED_TOLD) {
      map.delete(map.keys().next().value as string)
    }
  }
}

/**
 * A look for answers ran at `now` and found `seen`, all told now: the next
 * look starts ANSWERED_SLACK_MS before this one (never after the oldest
 * request told while it ran, which is found again once it has finished),
 * and the ids of answers given before that are let go, since no look finds
 * them again.
 */
export function lookedForAnswers(
  key: string,
  seen: { id: string; at: number; running?: boolean }[],
  now = Date.now(),
): void {
  noteAnswersTold(key, seen, now)
  const state = current(key, now)
  state.answeredSince = Math.max(
    state.answeredSince ?? 0,
    Math.min(now - ANSWERED_SLACK_MS, ...state.answeredRunning.values()),
  )

  for (const [id, at] of state.answeredTold) {
    if (at < state.answeredSince) {
      state.answeredTold.delete(id)
    }
  }
}
