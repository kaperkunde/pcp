import { randomUUID } from "node:crypto"

import { checkRateLimit } from "@kaperkunde/security"

import { db } from "./db"
import { invalid, PcpError } from "./errors"
import { hiddenCharacter, withoutPresentation } from "./memories"

/**
 * Notifications between assistants of one owner: one side waits on an id,
 * the other triggers it with a short message, and the waiting call answers.
 * Nothing can wake an assistant from outside its conversation, but a call
 * that answers does, so a held call is the push.
 *
 * An id is the credential: any token of the same vault that has it may wait
 * on it or trigger it, and no other vault's can. It is triggered once, and
 * keeps its message until its day is up, so a trigger before anyone waits,
 * or an answer lost to an app's own time limit, loses nothing: waiting
 * again gives the same message.
 *
 * All of it is in memory only (as runs are, code/runs.ts), so nothing here
 * is stored, exported or cleaned up; a restart forgets every id.
 */

/** How long an id lasts, from when it was made. */
export const NOTIFICATION_TTL_MS = 24 * 60 * 60_000
/** Ids one token has at a time. */
export const MAX_NOTIFICATIONS_PER_TOKEN = 100
/** Calls one token holds open waiting at a time. */
export const MAX_WAITS_PER_TOKEN = 10
export const MAX_NOTIFICATION_CHARS = 2_000
/** Under the minute after which some apps give up on a call. */
export const DEFAULT_WAIT_SECONDS = 45
export const MAX_WAIT_SECONDS = 60 * 60
/** How often a held call sends progress, where the client asked for it. */
const PROGRESS_MS = 15_000
/** Waits and triggers of one token: enough for real use, not for guessing. */
const USES = { max: 60, windowMs: 60_000 }

export type NotificationScope = {
  vaultId: string
  tokenId: string
  tokenName: string
}

export type Sent = {
  message: string
  /** The name of the token that triggered it. */
  from: string
  at: Date
}

type Notification = {
  id: string
  vaultId: string
  /** The token that made it, for the cap. */
  tokenId: string
  until: Date
  sent: (Sent & { tokenId: string }) | null
  /** What releases each call waiting on it. */
  waiting: Set<() => void>
}

type State = {
  byId: Map<string, Notification>
  /** Calls held open, by token. */
  held: Map<string, number>
}

const STATE = Symbol.for("pcp.notifications")

/** One per process, on globalThis, as the runs are. */
function state(): State {
  const holder = globalThis as unknown as { [STATE]?: State }
  holder[STATE] ??= { byId: new Map(), held: new Map() }
  return holder[STATE]
}

function live(): Map<string, Notification> {
  const { byId } = state()
  const now = Date.now()

  for (const [id, each] of byId) {
    if (each.until.getTime() <= now) {
      byId.delete(id)
    }
  }

  return byId
}

function find(scope: NotificationScope, id: string): Notification {
  if (!checkRateLimit(`notifications:${scope.tokenId}`, USES).allowed) {
    throw new PcpError(
      "state",
      "That is a lot of notification calls in a short time. Wait a minute.",
    )
  }

  const found = live().get(id.trim().toLowerCase())

  if (!found || found.vaultId !== scope.vaultId) {
    throw new PcpError(
      "not_found",
      "PCP knows no notification by that id. An id lasts a day and is forgotten when PCP restarts: make a new one with create_notification and hand it to the other side.",
    )
  }

  return found
}

/** A new id: a piece of a UUID, short enough to read out or type. */
export function createNotification(scope: NotificationScope): {
  id: string
  until: Date
} {
  const all = live()
  const own = [...all.values()].filter(
    (each) => each.vaultId === scope.vaultId && each.tokenId === scope.tokenId,
  )

  if (own.length >= MAX_NOTIFICATIONS_PER_TOKEN) {
    throw new PcpError(
      "state",
      `This token has ${MAX_NOTIFICATIONS_PER_TOKEN} notification ids already, the most at a time. Use one of them, or wait until one's day is up.`,
    )
  }

  // The UUID's first 12 digits: 48 bits, all of them random.
  const piece = () => randomUUID().replaceAll("-", "").slice(0, 12)
  let id = `notify_${piece()}`

  while (all.has(id)) {
    id = `notify_${piece()}`
  }

  const until = new Date(Date.now() + NOTIFICATION_TTL_MS)
  all.set(id, {
    id,
    vaultId: scope.vaultId,
    tokenId: scope.tokenId,
    until,
    sent: null,
    waiting: new Set(),
  })

  return { id, until }
}

/**
 * Triggers an id, releasing every call that waits on it. The same token
 * sending the same message again changes nothing; another message is
 * refused, since whoever waited may have gone on with the first.
 */
export function sendNotification(
  scope: NotificationScope,
  id: string,
  message: string,
): { id: string; released: number } {
  const text = withoutPresentation(message).replace(/\r\n?/g, "\n").trim()

  if (!text) {
    throw invalid("A notification needs a message.")
  }

  const hidden = hiddenCharacter(text)

  if (hidden) {
    throw invalid(
      `The message has a character that does not show on screen (${hidden}). Take it out.`,
    )
  }

  const found = find(scope, id)

  if (found.sent) {
    if (found.sent.tokenId === scope.tokenId && found.sent.message === text) {
      return { id: found.id, released: 0 }
    }

    throw new PcpError(
      "state",
      "That notification was triggered already, and an id works once: this message was not sent. Use a new id for another one.",
    )
  }

  found.sent = {
    message: text,
    from: scope.tokenName,
    at: new Date(),
    tokenId: scope.tokenId,
  }

  const released = found.waiting.size

  for (const release of [...found.waiting]) {
    release()
  }

  return { id: found.id, released }
}

/**
 * Waits until the id is triggered, `ms` pass, the id's day is up or the
 * client goes away. `sent` is null when it was not triggered by then.
 */
export async function waitForNotification(
  scope: NotificationScope,
  id: string,
  {
    ms,
    signal,
    progress,
    progressMs = PROGRESS_MS,
  }: {
    ms: number
    signal?: AbortSignal
    progress?: (elapsedMs: number) => void
    progressMs?: number
  },
): Promise<{ id: string; until: Date; sent: Sent | null }> {
  const found = find(scope, id)
  const waited = found.sent === null

  if (waited) {
    await held(scope, found, { ms, signal, progress, progressMs })
  }

  const { sent } = found

  // The call may have been held for an hour: a token the owner revoked
  // meanwhile hears nothing.
  if (waited && sent && !(await tokenIsLive(scope))) {
    throw new PcpError("forbidden", "This token no longer works.")
  }

  return {
    id: found.id,
    until: found.until,
    sent: sent && { message: sent.message, from: sent.from, at: sent.at },
  }
}

async function held(
  scope: NotificationScope,
  found: Notification,
  {
    ms,
    signal,
    progress,
    progressMs,
  }: {
    ms: number
    signal?: AbortSignal
    progress?: (elapsedMs: number) => void
    progressMs: number
  },
): Promise<void> {
  const counts = state().held
  const already = counts.get(scope.tokenId) ?? 0

  if (already >= MAX_WAITS_PER_TOKEN) {
    throw new PcpError(
      "state",
      `This token has ${MAX_WAITS_PER_TOKEN} calls waiting for notifications already, the most at a time.`,
    )
  }

  if (signal?.aborted) {
    return
  }

  counts.set(scope.tokenId, already + 1)

  const startedAt = Date.now()
  const ticker = progress
    ? setInterval(() => progress(Date.now() - startedAt), progressMs)
    : undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let release = () => {}

  try {
    await new Promise<void>((resolve) => {
      release = resolve
      found.waiting.add(release)
      signal?.addEventListener("abort", release, { once: true })
      timer = setTimeout(
        release,
        Math.min(ms, found.until.getTime() - startedAt),
      )
    })
  } finally {
    clearTimeout(timer)
    clearInterval(ticker)
    signal?.removeEventListener("abort", release)
    found.waiting.delete(release)

    const left = (counts.get(scope.tokenId) ?? 1) - 1

    if (left > 0) {
      counts.set(scope.tokenId, left)
    } else {
      counts.delete(scope.tokenId)
    }
  }
}

async function tokenIsLive(scope: NotificationScope): Promise<boolean> {
  const row = await db().apiToken.findFirst({
    where: { id: scope.tokenId, vaultId: scope.vaultId, revokedAt: null },
    select: { expiresAt: true },
  })

  return row !== null && (!row.expiresAt || row.expiresAt > new Date())
}

/** Forgets every id; for tests. */
export function forgetNotifications(): void {
  const { byId, held: counts } = state()
  byId.clear()
  counts.clear()
}
