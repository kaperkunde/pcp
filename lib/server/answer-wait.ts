/**
 * How long the owner's answer to a request waits for what it runs. Next
 * sends a page's Server Actions one at a time, so while this one is on its
 * way nothing else on the page is answered: a run that takes longer goes on
 * without it, and the request's page says how it ended.
 */
export const ANSWER_WAIT_MS = 1_500

/**
 * What `work` came to, or "running" once it holds its request (`claimed`)
 * and has not ended `waitMs` later. Before it is claimed the answer may
 * still be refused with something to put right, so that is always waited
 * for. `work` goes on either way; the caller keeps it (`after`).
 */
export async function finishedOrRunning<T>(
  work: Promise<T>,
  claimed: Promise<void>,
  waitMs = ANSWER_WAIT_MS,
): Promise<{ value: T } | "running"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = claimed.then(
    () =>
      new Promise<"running">((resolve) => {
        timer = setTimeout(() => resolve("running"), waitMs)
      }),
  )

  try {
    return await Promise.race([work.then((value) => ({ value })), waited])
  } finally {
    clearTimeout(timer)
  }
}
