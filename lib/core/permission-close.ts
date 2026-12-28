import type { Prisma } from "@/lib/generated/prisma/client"

import { stopReview } from "./agent/stop"
import { db } from "./db"
import { noteRequestEnded } from "./voice/link"

/**
 * How a request still waiting for the owner ends without their answer:
 * the assistant that asked took it back (`withdrawn`), or what it was about
 * went away (`closed`: the tab a hand-over named was closed, or the
 * browser). Neither runs anything or writes anything else.
 */
export type ClosedStatus = "withdrawn" | "closed"

/**
 * Closes the requests `where` picks that are still pending and unexpired,
 * in one update, so an answer racing it either wins first or finds the row
 * closed (the owner's answers claim a row the same way). Needs no key: the
 * status says what happened, and nothing is encrypted. Returns how many it
 * closed.
 */
export async function closePendingRequests(
  where: Prisma.PermissionRequestWhereInput,
  status: ClosedStatus,
  now = new Date(),
): Promise<number> {
  const closed = await db().permissionRequest.updateManyAndReturn({
    where: { ...where, status: "pending", expiresAt: { gt: now } },
    data: { status, decidedAt: now },
    select: { id: true },
  })

  for (const { id } of closed) {
    stopReview(id)
    noteRequestEnded(id, "withdrawn")
  }

  return closed.length
}

/**
 * What a request reads as when nothing recorded how its run ended: it may
 * have run, so neither the owner nor the assistant is told it did not.
 */
export const INTERRUPTED_OUTCOME =
  "PCP stopped, or could not save the outcome, before this was finished, so how it went is not known: it may have run, in whole or in part. Check what it changed before doing it again."

/**
 * Ends the requests `where` picks that are still marked running though
 * nothing runs them any more: failed, with no outcome stored, which reads
 * as INTERRUPTED_OUTCOME. PCP is one process and a run lives in it, so as
 * it starts (instrumentation.ts) that is every one of them; after that only
 * one whose outcome could not be stored. Never by age: a run may wait long
 * for its turn. Needs no key.
 */
export async function endInterruptedRuns(
  where: Prisma.PermissionRequestWhereInput = {},
  client: Prisma.TransactionClient = db(),
): Promise<number> {
  const { count } = await client.permissionRequest.updateMany({
    where: { ...where, status: "running" },
    data: { status: "failed", resultIsError: true, resultCiphertext: null },
  })

  return count
}
