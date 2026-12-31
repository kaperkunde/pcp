import { AsyncLocalStorage } from "node:async_hooks"

import type { CallToolResult } from "@modelcontextprotocol/server"

import type { Prisma } from "@/lib/generated/prisma/client"
import type { RunAllowed } from "../code/declared"
import { MAY_HAVE_GONE_THROUGH } from "../code/runs"
import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString, keyedHash } from "../crypto"
import { db } from "../db"
import { isPcpError } from "../errors"
import { newId } from "../ids"
import { maskKeptText } from "../kept-masks"
import { turnedDown } from "../openapi/call"
import { pacedRetryAfter } from "../pacing/pace"
import { canonicalJson } from "../permission-rules"
import type { CodeCallOutcome } from "../permissions"
import { currentLogNote, type LogNote } from "../request-log"
import type { ToolTier } from "../tool-tiers"
import { errorCodeOf } from "../tools/outcome"
import { guardWindowMs, readDuplicateCalls } from "./config"
import {
  CALL_RECORD_KEEP_MS,
  MAX_INLINE_ANSWER_CHARS,
  STALE_RUNNING_MS,
  UNGUARDED_KINDS,
} from "./limits"

/**
 * The duplicate guard: a Write or Destructive call a token makes is
 * remembered for a while (`call_record`), and the same call made again
 * within that window (the same server, tool and arguments, as checked and
 * renamed) is not run: it is answered with how the first one went,
 * running, succeeded (with its answer when it was short, or the kept
 * result a long one already was), failed, or asking the owner. An assistant that means to do it twice says so (`rerun` with a
 * reason). The same tool with other arguments is only noted, and only
 * while the earlier call's outcome is unknown.
 *
 * It sits where a call is resolved, its arguments checked and before it
 * asks or runs: execute_write and execute_destructive (gateway.ts
 * callResolved), run_code's pcp.call (forwardCall) and a wrapper's calls (wrappers/run.ts innerCall); never in upstream.ts,
 * so a call the owner allowed on PCP's page is not guarded. Read tools,
 * the kinds in UNGUARDED_KINDS and tools the owner exempted are not
 * either.
 *
 * Nothing of the arguments is stored but an HMAC under a key derived from
 * the vault key (callHash), so the table confirms no guess without it; a
 * short answer is kept encrypted on the row (`call_record:<id>:answer`),
 * never as a kept result, so remembering calls never pushes out the
 * token's own results. A repeat reads it with the token's pass-only values
 * masked (kept-masks.ts), whichever way it was made.
 */

const CALL_HASH_LABEL = "pcp call record v1"

export type GuardScope = { ctx: VaultContext; tokenId: string }

export type GuardTarget = {
  server: { id: string; slug: string; kind: string }
  tool: string
  tier: ToolTier
}

/** What makes two calls the same one: server, tool and arguments. */
/**
 * The tool a record is of, as a keyed hash of its server's id and its name
 * under the vault's key (#96): compared, never read. A record from before
 * holds the name in plain text and matches nothing; it is gone within the
 * window.
 */
export function recordedTool(
  dek: Buffer,
  serverId: string,
  tool: string,
): string {
  return keyedHash(dek, "pcp call record tool", `${serverId}\n${tool}`)
}

export function callHash(
  dek: Buffer,
  serverId: string,
  tool: string,
  args: unknown,
): string {
  return keyedHash(
    dek,
    CALL_HASH_LABEL,
    `${serverId}\n${tool}\n${canonicalJson(args)}`,
  )
}

/** The record of a call under way, to end once it has its answer. */
export type CallTicket = {
  id: string
  scope: GuardScope
  serverId: string
  tool: string
}

export type GuardResult =
  /** The same call was made within the window: the answer that says how. */
  | { duplicate: string }
  /**
   * Go ahead. `ticket` is null when the call is not guarded; `warning`
   * names a call of the same tool with other arguments within the window.
   * `repeats` when the owner's yes let it past an earlier same call: the
   * calls made under it repeat too (asRerun).
   */
  | { ticket: CallTicket | null; warning: string | null; repeats?: boolean }

type CallRow = {
  id: string
  status: string
  startedAt: Date
  finishedAt: Date | null
  resultId: string | null
  requestId: string | null
  answer: Uint8Array | null
}

type Client = Prisma.TransactionClient | ReturnType<typeof db>

function answerAad(id: string): string {
  return `call_record:${id}:answer`
}

/** Said with every repeat held back: a state changed in between counts. */
export const CHANGED_SINCE =
  "If what it acts on changed since (you turned something off and on again), make it again with a reason."

/**
 * A call the assistant repeats on purpose carries that to the calls made
 * under it: a wrapper's tool called again with rerun runs its program's
 * calls again too.
 */
const confirmedRerun = new AsyncLocalStorage<true>()

/** Runs `run` as part of a repeat the assistant confirmed, when `rerun`. */
export function asRerun<T>(rerun: boolean, run: () => Promise<T>): Promise<T> {
  return rerun ? confirmedRerun.run(true, run) : run()
}

/** How long ago, in words. */
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))

  if (s < 90) {
    return `${s} ${s === 1 ? "second" : "seconds"}`
  }

  const m = Math.round(s / 60)

  return m < 90
    ? `${m} ${m === 1 ? "minute" : "minutes"}`
    : `${Math.round(m / 60)} hours`
}

/**
 * How an earlier identical call went, as the lines of the answer; null
 * when it came to nothing (an ask the owner declined, withdrawn, closed or
 * expired), so it does not stand in the way.
 */
async function earlierLines(
  client: Client,
  scope: GuardScope,
  row: CallRow,
  { asking, now }: { asking: boolean; now: Date },
): Promise<string[] | null> {
  const when = `${ago(now.getTime() - row.startedAt.getTime())} ago`

  switch (row.status) {
    case "running":
      return now.getTime() - row.startedAt.getTime() > STALE_RUNNING_MS
        ? [
            `It started ${when} and never reported back (PCP may have stopped under it), so it may have happened: check what it acts on first.`,
          ]
        : [
            `It started ${when} and is still running: its answer goes to the call that made it.`,
          ]
    case "succeeded": {
      let answer: string | null = null

      try {
        answer = row.answer
          ? decryptString(
              scope.ctx.dek,
              Buffer.from(row.answer),
              answerAad(row.id),
            )
          : null
      } catch {
        answer = null
      }

      return [
        `It succeeded ${when}.`,
        ...(answer !== null
          ? [`It answered:\n${answer}`]
          : row.resultId
            ? [
                `Its answer is kept as {"$result": "${row.resultId}"}: read_result reads it.`,
              ]
            : []),
      ]
    }
    case "failed":
      return [
        `It failed ${when}: the tool answered with an error, so most likely nothing happened; read that error before trying again.`,
      ]
    case "may_have_happened":
      return [`It failed on its way ${when}. ${MAY_HAVE_GONE_THROUGH}`]
    case "asked": {
      if (!row.requestId) {
        return null
      }

      const request = await client.permissionRequest.findFirst({
        where: {
          id: row.requestId,
          vaultId: scope.ctx.vaultId,
          tokenId: scope.tokenId,
        },
        select: {
          status: true,
          expiresAt: true,
          decidedAt: true,
          reuseUntil: true,
        },
      })
      const check = `check_permission with id "${row.requestId}"`

      if (!request) {
        return null
      }

      // A call that asks again while its request waits or runs finds that
      // request, and one the owner allowed once is answered with that run
      // while its answer is there to take (permissions.ts reuseExecuted):
      // the permission flow's own. Once that answer was taken, the next is
      // held back here rather than asking the owner again unaware.
      if (
        asking &&
        ((request.status === "pending" && request.expiresAt > now) ||
          request.status === "running" ||
          (request.status === "executed" &&
            request.reuseUntil !== null &&
            request.reuseUntil > now))
      ) {
        return null
      }

      if (request.status === "pending" && request.expiresAt > now) {
        return [
          `It asked the owner ${when} and is waiting for their answer: call ${check} for it.`,
        ]
      }

      if (request.status === "running") {
        return [
          `The owner allowed it and it is running now: call ${check} for its answer.`,
        ]
      }

      if (request.status === "executed" || request.status === "failed") {
        const ran = request.decidedAt
          ? ` ${ago(now.getTime() - request.decidedAt.getTime())} ago`
          : ""

        return [
          request.status === "executed"
            ? `The owner allowed it and it ran${ran}: call ${check} for its answer.`
            : `The owner allowed it and it failed${ran}: call ${check} for what happened.`,
        ]
      }

      return null
    }
    default:
      return null
  }
}

/**
 * Whether an earlier same call does not hold back one the owner allowed for
 * its run (#226): it ended before they said yes, so they allowed it again;
 * or it failed after that and before this run took the yes, which is only
 * still there when the tries before did nothing. One that may be running
 * now always holds it back.
 */
async function beforeTheYes(
  client: Client,
  scope: GuardScope,
  row: CallRow,
  { at, takenAt }: RunAllowed,
  now: Date,
): Promise<boolean> {
  if (row.status === "running") {
    return (
      row.startedAt < at &&
      now.getTime() - row.startedAt.getTime() > STALE_RUNNING_MS
    )
  }

  if (row.status === "asked") {
    const request = row.requestId
      ? await client.permissionRequest.findFirst({
          where: {
            id: row.requestId,
            vaultId: scope.ctx.vaultId,
            tokenId: scope.tokenId,
          },
          select: { status: true, decidedAt: true },
        })
      : null

    return (
      row.startedAt < at &&
      request?.status !== "running" &&
      !(request?.decidedAt && request.decidedAt >= at)
    )
  }

  const ended = row.finishedAt ?? row.startedAt

  return ended < at || (row.status === "failed" && ended < takenAt)
}

/**
 * Checks a call against the token's recent ones and, when it is guarded
 * and not a repeat, records it as running. `asking` is a call that will ask
 * the owner (the permission flow then finds its own earlier request).
 * `again` says how to make the call again on purpose, in the caller's
 * words (rerun on execute_*, options on pcp.call). `allowed` is the
 * owner's yes to the run it is a declared call of (beforeTheYes).
 */
export async function guardCall(
  scope: GuardScope,
  target: GuardTarget,
  args: unknown,
  {
    rerun = false,
    asking = false,
    again,
    allowed,
    now = new Date(),
  }: {
    rerun?: boolean
    asking?: boolean
    allowed?: RunAllowed
    again: string
    now?: Date
  },
): Promise<GuardResult> {
  if (target.tier === "read" || UNGUARDED_KINDS.has(target.server.kind)) {
    return { ticket: null, warning: null }
  }

  const config = await readDuplicateCalls(scope.ctx)
  const windowMs = guardWindowMs(config, target.server.id, target.tool)

  if (windowMs === null) {
    return { ticket: null, warning: null }
  }

  const argsHash = callHash(scope.ctx.dek, target.server.id, target.tool, args)
  // Under a call repeated on purpose (a wrapper's tool), its calls are too.
  rerun ||= confirmedRerun.getStore() === true
  const since = new Date(now.getTime() - windowMs)
  const id = newId()
  const name = `${target.server.slug}/${target.tool}`
  let repeats = false

  // Looked up and recorded in one transaction, which SQLite runs one at a
  // time: of two identical calls, whichever comes second finds the first,
  // whatever times they took before.
  const duplicate = await db().$transaction(async (tx) => {
    if (!rerun) {
      const earlier = await tx.callRecord.findMany({
        where: { tokenId: scope.tokenId, argsHash, startedAt: { gte: since } },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
        take: 5,
      })

      for (const row of earlier) {
        if (allowed && (await beforeTheYes(tx, scope, row, allowed, now))) {
          repeats = true
          continue
        }

        const lines = await earlierLines(tx, scope, row, { asking, now })

        if (lines) {
          return [
            `Not run again: ${name} was called with these same arguments ${ago(now.getTime() - row.startedAt.getTime())} ago (within the ${ago(windowMs)} PCP watches for repeats), so PCP did not run it a second time.`,
            ...lines,
            `${CHANGED_SINCE} ${again}`,
          ].join("\n\n")
        }
      }
    }

    await tx.callRecord.create({
      data: {
        id,
        vaultId: scope.ctx.vaultId,
        tokenId: scope.tokenId,
        serverId: target.server.id,
        toolName: recordedTool(scope.ctx.dek, target.server.id, target.tool),
        argsHash,
        tier: target.tier,
        status: "running",
        startedAt: now,
      },
    })

    return null
  })

  if (duplicate !== null) {
    // It quotes the first call's answer as the tool gave it: masked here as
    // every answer to the token is, since a program reads it as it comes.
    return {
      duplicate: await maskKeptText(scope.ctx, scope.tokenId, duplicate),
    }
  }

  const near = await db().callRecord.findFirst({
    where: {
      tokenId: scope.tokenId,
      serverId: target.server.id,
      toolName: recordedTool(scope.ctx.dek, target.server.id, target.tool),
      startedAt: { gte: since },
      argsHash: { not: argsHash },
      // Only an earlier call whose outcome PCP does not know: one that
      // answered (or failed plainly) needs no word, and a note on every
      // second call of a tool (a second email to someone else) is noise
      // that also breaks answers read as JSON.
      status: { in: ["running", "may_have_happened"] },
      id: { not: id },
    },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  })

  return {
    ticket: {
      id,
      scope,
      serverId: target.server.id,
      tool: target.tool,
    },
    warning: near
      ? `Note: you called ${name} ${ago(Math.max(0, now.getTime() - near.startedAt.getTime()))} ago with other arguments, and it is not known whether that one went through; if this is the same action, check that it did not already happen.`
      : null,
    ...(repeats ? { repeats } : {}),
  }
}

/** How a guarded call ended. */
export type CallEnd =
  | {
      status: "succeeded"
      /** What the assistant was answered, kept for a repeat to read. */
      answer?: { text: string; mediaType: string }
    }
  | { status: "failed" | "may_have_happened" }
  /** It asked the owner instead of running. */
  | { status: "asked"; requestId: string | null }
  /** Refused before anything was sent (pacing, a server to connect). */
  | { status: "nothing" }

/** How to make a call again on purpose, on execute_write/destructive. */
export const RERUN_ON_CALL =
  "If it really must happen again (a new message that only reads the same, a second payment you mean to make), call again with rerun: true and a reason saying why; otherwise use what the first call did."

/** The same, for run_code's pcp.call (and a wrapper's program). */
export const RERUN_IN_CODE =
  'If it really must happen again, pass { rerun: true, reason: "why" } in pcp.call\'s options; otherwise use what the first call did. The program sees this as an Error with code "duplicate_call".'

/** The codes of tool errors where nothing was done: forgotten. */
const NOTHING_DONE = new Set([
  "browser_busy",
  "rate_limited",
  "invalid_arguments",
  "validation",
  "forbidden",
  "duplicate_call",
])

/**
 * What the logged call's note says before it runs, to tell afterwards
 * whether the call asked the owner (a permission request, a server to
 * connect) instead of running.
 */
export function noteBefore(): {
  note: LogNote | undefined
  asked: boolean
  request: string | undefined
} {
  const note = currentLogNote()
  return { note, asked: note?.asked === true, request: note?.request }
}

function ownerEnd(before: ReturnType<typeof noteBefore>): CallEnd | null {
  const { note } = before

  if (!note?.asked || before.asked) {
    return null
  }

  return note.request && note.request !== before.request
    ? { status: "asked", requestId: note.request }
    : { status: "nothing" }
}

/** How a call that answered an MCP result ended (execute_*). */
export function endOfAnswer(
  result: CallToolResult,
  before: ReturnType<typeof noteBefore>,
): CallEnd {
  const owner = ownerEnd(before)

  if (owner) {
    return owner
  }

  if (result.isError) {
    if (pacedRetryAfter(result) !== null) {
      return { status: "nothing" }
    }

    const code = errorCodeOf(result)

    return code && NOTHING_DONE.has(code)
      ? { status: "nothing" }
      : code === "timeout" || code === "upstream"
        ? { status: "may_have_happened" }
        : { status: "failed" }
  }

  const text = (result.content ?? [])
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")

  return {
    status: "succeeded",
    answer:
      text !== ""
        ? { text, mediaType: "text/plain" }
        : result.structuredContent
          ? {
              text: JSON.stringify(result.structuredContent),
              mediaType: "application/json",
            }
          : { text: "", mediaType: "text/plain" },
  }
}

/** How a call that answered a program's value ended (pcp.call). */
export function endOfOutcome(
  outcome: CodeCallOutcome,
  before: ReturnType<typeof noteBefore>,
): CallEnd {
  if ("owner" in outcome) {
    return ownerEnd(before) ?? { status: "nothing" }
  }

  if (outcome.ok) {
    return {
      status: "succeeded",
      answer:
        typeof outcome.value === "string"
          ? { text: outcome.value, mediaType: "text/plain" }
          : {
              text: JSON.stringify(outcome.value) ?? "",
              mediaType: "application/json",
            },
    }
  }

  if (
    outcome.refused ||
    outcome.code === "paced" ||
    (outcome.code && NOTHING_DONE.has(outcome.code))
  ) {
    return { status: "nothing" }
  }

  return outcome.transit || outcome.code === "timeout"
    ? { status: "may_have_happened" }
    : { status: "failed" }
}

/**
 * Whether a program's call certainly did nothing, so the owner's yes to it
 * may be used again: PCP refused it, or its tool said no. A wrapper's error
 * may come after some of its calls went through, and a kind of server PCP
 * drives itself, or an API's own fault (5xx), may have got part of the way.
 */
export function didNothing(
  kind: string | undefined,
  outcome: Extract<CodeCallOutcome, { ok: false }>,
): boolean {
  if (outcome.refused) {
    return true
  }

  if (kind === undefined || kind === "wrapper" || outcome.transit) {
    return false
  }

  if (
    outcome.code === "paced" ||
    (outcome.code && NOTHING_DONE.has(outcome.code))
  ) {
    return true
  }

  if (
    !outcome.reported ||
    outcome.code === "timeout" ||
    outcome.code === "upstream" ||
    outcome.code === "internal"
  ) {
    return false
  }

  return kind === "mcp" || (kind === "openapi" && turnedDown(outcome.error))
}

/** How a call that threw ended. */
export function endOfThrow(error: unknown): CallEnd {
  if (isPcpError(error)) {
    return error.code === "unauthorized"
      ? { status: "nothing" }
      : error.code === "upstream"
        ? { status: "may_have_happened" }
        : { status: "failed" }
  }

  return { status: "may_have_happened" }
}

/**
 * The kept result a long answer already names: the whole answer PCP kept
 * (tool-results.ts resultNotice), else the first handle in it.
 */
export function keptResultIn(text: string): string | null {
  return (
    /PCP kept the whole answer: [\d,]+ characters as result ([\w-]{1,64})/.exec(
      text,
    )?.[1] ??
    /"\$result"\s*:\s*"([\w-]{1,64})"/.exec(text)?.[1] ??
    null
  )
}

/** Ends a guarded call's record. A failure here never fails the call. */
export async function endCall(
  ticket: CallTicket | null,
  end: CallEnd,
  now = new Date(),
): Promise<void> {
  if (!ticket) {
    return
  }

  try {
    if (end.status === "nothing") {
      await db().callRecord.deleteMany({ where: { id: ticket.id } })
      return
    }

    const text = end.status === "succeeded" ? (end.answer?.text ?? "") : ""
    // A short answer is kept on the row; a long one only by the result it
    // already was (its notice, or a handle in it). Never a new kept
    // result: those count against the token's own.
    const short = text !== "" && text.length <= MAX_INLINE_ANSWER_CHARS
    const resultId = short ? null : keptResultIn(text)

    await db().callRecord.updateMany({
      where: { id: ticket.id },
      data: {
        status: end.status,
        finishedAt: now,
        resultId,
        answer: short
          ? asBytes(
              encryptString(ticket.scope.ctx.dek, text, answerAad(ticket.id)),
            )
          : null,
        requestId: end.status === "asked" ? end.requestId : null,
      },
    })
  } catch (error) {
    console.error("[calls] could not record how a call ended", error)
  }
}

/** The cleanup's part: records past the longest window. */
export async function pruneCallRecords(now = new Date()): Promise<number> {
  const { count } = await db().callRecord.deleteMany({
    where: {
      startedAt: { lte: new Date(now.getTime() - CALL_RECORD_KEEP_MS) },
    },
  })

  return count
}
