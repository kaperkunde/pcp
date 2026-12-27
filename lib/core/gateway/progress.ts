import type { ServerContext } from "@modelcontextprotocol/server"

import type { RunProgress } from "../code/run"

/**
 * Progress notifications for a call that holds a run open, when the client
 * asked for them with a progressToken: elapsed seconds as the progress, so
 * it only grows. A notification that cannot be sent is dropped.
 */
export function progressFor(
  ctx: ServerContext,
): ((progress: RunProgress) => void) | undefined {
  const send = progressSender(ctx)

  return (
    send &&
    (({ runId, elapsedMs, calls }) =>
      send(
        elapsedMs,
        `${runId} is still running, ${calls} ${calls === 1 ? "call" : "calls"} so far.`,
      ))
  )
}

/** The same for any held call, with its own words. */
export function progressSender(
  ctx: ServerContext,
): ((elapsedMs: number, message: string) => void) | undefined {
  const progressToken = ctx.mcpReq._meta?.progressToken

  if (progressToken === undefined) {
    return undefined
  }

  return (elapsedMs, message) => {
    try {
      void ctx.mcpReq
        .notify({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: Math.max(1, Math.round(elapsedMs / 1000)),
            message,
          },
        })
        .catch(() => {})
    } catch {
      // The client is gone, or never listened.
    }
  }
}
