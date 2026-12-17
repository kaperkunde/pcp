import { afterAnswer } from "../after-answer"
import type { VaultContext } from "../context"
import { db } from "../db"
import { readAgentConfig, reviewsOn } from "./config"
import {
  AGENT_CATCH_UP_BATCH,
  AGENT_CATCH_UP_EVERY_MS,
  AGENT_MAX_ATTEMPTS,
  AGENT_STALE_MARGIN_MS,
} from "./limits"
import { reviewRequest, type ReviewShown } from "./review"
import { unreviewedRequests } from "./tool-rules"

/**
 * When the owner's AI agent reviews a request (#237): never on a timer.
 * The request that made or changed it hands the review on to run once its
 * own answer has gone (after-answer.ts), with the key it holds; a request
 * made with no such scope open is left to the next look, from /mcp or the
 * owner's pages (`reviewWaiting`, through Next's after()), or to the
 * request's own page.
 */

/**
 * Hands the request's review on to run after this answer, when the agent
 * reviews requests; with `now`, starts it at once (a call at Agent
 * approves, whose answer waits a little for it), the scope's drain still
 * waiting for it before the request ends. The review under way when it
 * started now (in a box: an async function's promise would be flattened);
 * null otherwise.
 */
export async function startReview(
  ctx: VaultContext,
  requestId: string,
  { publicUrl, now = false }: { publicUrl: string; now?: boolean },
): Promise<{ review: Promise<ReviewShown | null> } | null> {
  if (!reviewsOn(await readAgentConfig(ctx))) {
    return null
  }

  let started: Promise<ReviewShown | null> | null = null
  const handed = afterAnswer(async () => {
    started ??= reviewRequest(ctx, requestId, { publicUrl })
    await started
  })

  if (!handed || !now) {
    return null
  }

  started = reviewRequest(ctx, requestId, { publicUrl })
  return { review: started }
}

/** When each vault last looked for requests to review, in memory. */
const lastLook = new Map<string, number>()

/** Forgets the looks, for tests. */
export function forgetReviewLooks(): void {
  lastLook.clear()
}

/**
 * Reviews a few waiting requests that have no review of their current
 * version, or one that ran past its time: at most AGENT_CATCH_UP_BATCH,
 * newest first, at most once every AGENT_CATCH_UP_EVERY_MS per vault. Run
 * through after() from /mcp and the owner's pages. Never throws.
 */
export async function reviewWaiting(
  ctx: VaultContext,
  { publicUrl, now = Date.now() }: { publicUrl: string; now?: number },
): Promise<number> {
  try {
    if ((lastLook.get(ctx.vaultId) ?? 0) > now - AGENT_CATCH_UP_EVERY_MS) {
      return 0
    }

    lastLook.set(ctx.vaultId, now)
    const config = await readAgentConfig(ctx)

    if (!reviewsOn(config)) {
      return 0
    }

    const staleBefore = new Date(
      now - config.features.reviewRequests.timeoutMs - AGENT_STALE_MARGIN_MS,
    )
    const waiting = await db().permissionRequest.findMany({
      where: {
        vaultId: ctx.vaultId,
        status: "pending",
        expiresAt: { gt: new Date(now) },
      },
      select: {
        id: true,
        kind: true,
        serverId: true,
        toolName: true,
        toolSealed: true,
        argsHash: true,
        review: {
          select: {
            revision: true,
            status: true,
            startedAt: true,
            attempts: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    })
    // A call of a tool the owner turned auto-review off for (#254) is
    // left alone, and leaves room in the batch for the rest.
    const skipped = await unreviewedRequests(ctx, waiting)
    const due = waiting
      .filter(({ id }) => !skipped.has(id))
      .filter(
        ({ argsHash, review }) =>
          !review ||
          review.revision !== argsHash ||
          (review.status === "running" &&
            review.startedAt < staleBefore &&
            review.attempts < AGENT_MAX_ATTEMPTS),
      )
      .slice(0, AGENT_CATCH_UP_BATCH)

    for (const { id } of due) {
      await reviewRequest(ctx, id, { publicUrl })
    }

    return due.length
  } catch (error) {
    console.error("[agent] looking for requests to review failed", {
      error: error instanceof Error ? error.message : "unknown",
    })
    return 0
  }
}
