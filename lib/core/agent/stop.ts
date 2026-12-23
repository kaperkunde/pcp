/**
 * Stops the AI agent's review of a request that stopped waiting: what
 * ends a request (the owner's answer, the assistant taking it back, what
 * it was about going away) calls `stopReview` once its own write is done,
 * and the review under way in this process gives up its model call.
 * Nothing waits for the review and nothing here can fail. A review in
 * another process finds out itself: it reads whether its request still
 * waits before every turn and tool call (review.ts).
 *
 * On globalThis: the gateway, the Server Actions and the pages are bundled
 * apart, and an answer given in one stops a review started in another.
 */

const STOPS = Symbol.for("gg.pcp/agent-review-stops")

function stops(): Map<string, AbortController> {
  const holder = globalThis as unknown as {
    [STOPS]?: Map<string, AbortController>
  }
  return (holder[STOPS] ??= new Map())
}

/** Runs a review with the signal `stopReview` aborts. */
export async function stoppable<T>(
  requestId: string,
  run: (stop: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  stops().set(requestId, controller)

  try {
    return await run(controller.signal)
  } finally {
    // A newer review of the request may have taken the place.
    if (stops().get(requestId) === controller) {
      stops().delete(requestId)
    }
  }
}

/** Stops the request's review, if one is under way in this process. */
export function stopReview(requestId: string): void {
  stops().get(requestId)?.abort()
}
