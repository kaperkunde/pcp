import { AsyncLocalStorage } from "node:async_hooks"
import { createHash, randomBytes } from "node:crypto"

import type { CallToolResult } from "@modelcontextprotocol/server"

import type { VaultContext } from "../context"
import { canonicalJson } from "../permission-rules"
import { keepResult, openResult } from "../tool-results"
import { withLeadText } from "../tools/serve"
import {
  CHECK_CALL_WAIT_MS,
  DUPLICATE_CALL_MS,
  EARLY_CALL_KEEP_MS,
  EARLY_CALL_MIN_MS,
  MAX_EARLY_CALLS,
} from "./limits"

/**
 * Calls that answer before they are done. A session reads what the owner
 * says on a voice call only between two calls, and its sessions service
 * cannot move a call to an MCP server aside. So when their words went to a
 * busy session (voice/background.ts), PCP answers the calls that session has
 * open here: the work goes on untouched, and check_call hands over how it
 * ended.
 *
 * In memory: the open calls, by token and client conversation, and of each
 * that answered early an id, its state and a hash of what was called. Its
 * answer, as the client would have had it (masked), is a kept result of the
 * token's own (tool-results.ts: encrypted, gone after a day). A restart ends
 * the work and forgets the id, as it does a program's run.
 *
 * A program's run and the checks that wait for the owner can answer early by
 * themselves, and lose nothing by it: they follow the release instead.
 */

type Scope = { ctx: VaultContext; tokenId: string }

type OpenCall = {
  vaultId: string
  tokenId: string
  /** The client conversation it came from (clients/sessions.ts). */
  session: string | null
  release: () => void
}

type EarlyState = "running" | "finished" | "failed" | "asked"

type EarlyCall = {
  id: string
  vaultId: string
  tokenId: string
  /** What was called, for a call that changes things; null for any other. */
  key: string | null
  state: EarlyState
  startedAt: number
  endedAt: number | null
  /** Its kept answer; `whole` when it is the client's answer as JSON. */
  result: { id: string; whole: boolean } | null
  /** check_call handed its answer over. */
  collected: boolean
  ended: Promise<void>
}

type State = { open: Set<OpenCall>; early: Map<string, EarlyCall> }

const STATE = Symbol.for("pcp.calls.early")

/** On globalThis: the voice routes and /mcp are bundled apart. */
function state(): State {
  const holder = globalThis as unknown as { [STATE]?: State }
  holder[STATE] ??= { open: new Set(), early: new Map() }
  return holder[STATE]
}

/** Tests: forgets every call that answered early. */
export function forgetEarlyCalls(): void {
  state().early.clear()
}

/**
 * Has the calls this conversation has open answer now; returns how many. One
 * that only just began gets a moment to end by itself.
 */
export function releaseCalls(session: {
  vaultId: string
  tokenId: string
  session: string | null
}): number {
  const calls = [...state().open].filter(
    (call) =>
      call.vaultId === session.vaultId &&
      call.tokenId === session.tokenId &&
      call.session === session.session,
  )

  for (const call of calls) call.release()
  return calls.length
}

const released = new AsyncLocalStorage<AbortSignal>()

/** `signal`, or the release of the call this runs in, whichever is first. */
export function untilReleased(signal: AbortSignal): AbortSignal {
  const release = released.getStore()
  return release ? AbortSignal.any([signal, release]) : signal
}

/**
 * Why the answer comes now. Sessions can share a token and a connection, so
 * it never says for certain that the call is this one's.
 */
export const OWNER_SPOKE =
  "The owner just said something on their voice call. If that call is with you, it reaches you as a [voice N] message: answer that first, then go on with this. If you see no such message, just go on."

const callText = (text: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
})

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

const collect = (id: string) =>
  `call check_call with id "${id}" (through execute_read)`

/**
 * What a call does, without who makes it and what they say it is for: with
 * its session handle (clients/session-handle.ts) or without, and whatever its
 * `why` (ask-why.ts), it is the same call.
 */
function whatItDoes(args: unknown): unknown {
  if (typeof args !== "object" || args === null) return args

  const {
    session: _session,
    why: _why,
    ...rest
  } = args as Record<string, unknown>
  return rest
}

/**
 * Runs one call of an entry so that releaseCalls can have it answer early.
 */
export async function serveReleasable(
  scope: Scope,
  {
    session,
    entry,
    args,
    changes,
    yields,
    signal,
    asksOwner,
  }: {
    session: string | null
    /** The entry it came through, and what it was sent. */
    entry: string
    args: unknown
    /** It may change things: the same call is not made again meanwhile. */
    changes: boolean
    /** It answers by itself once released (untilReleased). */
    yields: boolean
    /** The request's own: the client went away. */
    signal: AbortSignal
    asksOwner: (result: CallToolResult) => boolean
  },
  /** The whole call; the signal is the request's until it is released. */
  run: (signal: AbortSignal) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const { vaultId } = scope.ctx
  const key = changes
    ? createHash("sha256")
        .update(`${entry}\n${canonicalJson(whatItDoes(args))}`)
        .digest("hex")
    : null
  const same = key && uncollected(scope, key)

  if (same) return sameCall(same)

  const startedAt = Date.now()
  const release = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const open: OpenCall = {
    vaultId,
    tokenId: scope.tokenId,
    session,
    release() {
      timer ??= setTimeout(
        () => release.abort(),
        Math.max(0, startedAt + EARLY_CALL_MIN_MS - Date.now()),
      )
    },
  }
  state().open.add(open)

  const work = new AbortController()
  const onGone = () => work.abort(signal.reason)
  if (signal.aborted) onGone()
  signal.addEventListener("abort", onGone, { once: true })

  try {
    if (yields) {
      const result = await released.run(release.signal, () => run(work.signal))
      return release.signal.aborted ? withLeadText(result, OWNER_SPOKE) : result
    }

    const answer = run(work.signal)
    const first = await Promise.race([
      answer,
      new Promise<null>((resolve) => {
        release.signal.addEventListener("abort", () => resolve(null), {
          once: true,
        })
      }),
    ])

    if (first) return first

    const call = goesOn(scope, { key, startedAt, entry, answer, asksOwner })

    return callText(
      [
        OWNER_SPOKE,
        `This call is not done yet, and nothing was stopped: it goes on in PCP as ${call.id}.`,
        `After that, ${collect(call.id)} for its result, and carry on with both. ${
          changes
            ? "Don't make this call again for it: it would happen twice."
            : "Don't make this call again for it."
        }`,
      ].join("\n\n"),
    )
  } finally {
    // From here the work no longer ends with the request.
    signal.removeEventListener("abort", onGone)
    clearTimeout(timer)
    state().open.delete(open)
  }
}

/** Remembers a call that answered early, and keeps its answer once it ends. */
function goesOn(
  scope: Scope,
  {
    key,
    startedAt,
    entry,
    answer,
    asksOwner,
  }: {
    key: string | null
    startedAt: number
    entry: string
    answer: Promise<CallToolResult>
    asksOwner: (result: CallToolResult) => boolean
  },
): EarlyCall {
  const call: EarlyCall = {
    id: `call_${randomBytes(8).toString("hex")}`,
    vaultId: scope.ctx.vaultId,
    tokenId: scope.tokenId,
    key,
    state: "running",
    startedAt,
    endedAt: null,
    result: null,
    collected: false,
    ended: Promise.resolve(),
  }
  const end = (how: EarlyState) => {
    call.state = how
    call.endedAt = Date.now()
  }

  call.ended = answer
    .then(async (result) => {
      call.result = await keepAnswer(scope, call.id, entry, result)
      end(asksOwner(result) ? "asked" : result.isError ? "failed" : "finished")
    })
    .catch((error: unknown) => {
      console.error("[calls] the answer of a call was not kept", {
        call: call.id,
        error: error instanceof Error ? error.message : "unknown",
      })
      end("failed")
    })

  forgetOld()
  state().early.set(call.id, call)
  return call
}

async function keepAnswer(
  scope: Scope,
  id: string,
  entry: string,
  result: CallToolResult,
): Promise<EarlyCall["result"]> {
  const keep = (text: string, mediaType: string, name: string) =>
    keepResult(scope.ctx, {
      tokenId: scope.tokenId,
      serverId: null,
      toolName: entry,
      text,
      mediaType,
      name,
    })
  const whole = await keep(
    JSON.stringify(result),
    "application/json",
    `${id}.json`,
  )

  if (whole.dropped === 0) return { id: whole.id, whole: true }

  // Too long to keep as it is (a large picture): what it said, then.
  const said = result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
  const { id: textId } = await keep(said, "text/plain", `${id}.txt`)
  return { id: textId, whole: false }
}

function forgetOld(now = Date.now()): void {
  const { early } = state()

  for (const [id, call] of early) {
    if (
      call.endedAt !== null &&
      (now - call.endedAt > EARLY_CALL_KEEP_MS || early.size >= MAX_EARLY_CALLS)
    ) {
      early.delete(id)
    }
  }
}

/**
 * The same call, under way or with an answer the assistant has not read. The
 * duplicate guard leaves some kinds of server out (an SSH command, say), and
 * there an answer that came early must not make it happen twice. One that
 * asked the owner is left to the permission flow, which finds its request.
 */
function uncollected({ ctx, tokenId }: Scope, key: string): EarlyCall | null {
  const now = Date.now()

  return (
    [...state().early.values()].find(
      (call) =>
        call.key === key &&
        call.vaultId === ctx.vaultId &&
        call.tokenId === tokenId &&
        !call.collected &&
        call.state !== "asked" &&
        (call.endedAt === null || now - call.endedAt < DUPLICATE_CALL_MS),
    ) ?? null
  )
}

const sameCall = ({ id, state: how, startedAt }: EarlyCall): CallToolResult =>
  callText(
    `Not run again: this same call ${
      how === "running" ? "is still running" : "has ended"
    } as ${id} (started ${seconds(Date.now() - startedAt)} ago), and its result was not read yet: ${collect(id)} for it. To make the call again on purpose all the same, pass rerun: true with a reason.`,
    true,
  )

/** check_call: how a call that answered early ended; waits for one going on. */
export async function checkCall(
  scope: Scope,
  id: string,
  {
    signal,
    waitMs = CHECK_CALL_WAIT_MS,
  }: { signal: AbortSignal; waitMs?: number },
): Promise<CallToolResult> {
  const call = state().early.get(id)

  if (
    !call ||
    call.vaultId !== scope.ctx.vaultId ||
    call.tokenId !== scope.tokenId
  ) {
    return callText(
      "PCP knows no call by that id for this token. It knows only calls it answered early, for a day, and forgets them when it restarts, which also ends one that was still going: if it may have run, check what it acts on before making it again.",
      true,
    )
  }

  await endedWithin(call.ended, waitMs, untilReleased(signal))
  const took = seconds((call.endedAt ?? Date.now()) - call.startedAt)

  if (call.state === "running") {
    return callText(
      `${call.id} is still running, ${took} after it started. Call check_call with this id again for its result; don't make the call again.`,
    )
  }

  const kept =
    call.result &&
    (await openResult(
      scope.ctx,
      { tokenId: scope.tokenId, id: call.result.id },
      new Date(),
      { as: "read" },
    ))

  if (!call.result || !kept) {
    return callText(
      `${call.id} ended ${took} after it started, but its answer is not kept (any more): check what it acts on before making it again.`,
      true,
    )
  }

  call.collected = true

  return withLeadText(
    call.result.whole
      ? (JSON.parse(kept.text()) as CallToolResult)
      : callText(
          `${kept.text()}\n\n(Its answer was too long to keep whole: only its text is here.)`,
          call.state === "failed",
        ),
    `${call.id} ended ${took} after it started. Its answer:`,
  )
}

/** Until it ended, `ms` passed or the signal aborts. */
async function endedWithin(
  ended: Promise<void>,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return

  let stop = () => {}
  const enough = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    const onStop = () => resolve()
    signal.addEventListener("abort", onStop, { once: true })
    stop = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onStop)
    }
  })

  await Promise.race([ended, enough])
  stop()
}
