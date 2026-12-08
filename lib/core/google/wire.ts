/**
 * Google's tool lists, read as the 2026-07-28 revision expects them. Pure.
 *
 * That revision makes a tool list a cacheable result: `ttlMs` and
 * `cacheScope` are required, and the MCP client refuses a list without them,
 * which would leave every Google server with no tools. Google documents its
 * calls' results in that revision but not its lists, so a list that comes
 * without them is read as the revision reads an absent hint: `ttlMs` 0 (stale
 * at once, never served from a cache) and `cacheScope` "private" (never
 * shared across sign-ins). Only those two fields of a result holding `tools`,
 * and only where absent; nothing else of an answer is touched.
 */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** A JSON-RPC message from a Google server, its tool list's hints filled in. */
export function withListDefaults<T>(message: T): T {
  if (!isObject(message) || !isObject(message.result)) {
    return message
  }

  const result = message.result

  if (
    !Array.isArray(result.tools) ||
    (result.ttlMs !== undefined && result.cacheScope !== undefined)
  ) {
    return message
  }

  return {
    ...message,
    result: {
      ...result,
      ttlMs: result.ttlMs ?? 0,
      cacheScope: result.cacheScope ?? "private",
    },
  }
}
