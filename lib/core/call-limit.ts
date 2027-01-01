import { checkRateLimit, type RateLimit } from "@kaperkunde/security"

import { RateLimitedError } from "./errors"

/**
 * Counts one call of a kind a token may make only so often, and answers the
 * refusal once it has made too many: one that says in words and as
 * `retryAfterMs` how long until PCP takes the next (tools/outcome.ts), or
 * null. `what` is what there were a lot of, as in "memory changes".
 */
export function overLimit(
  key: string,
  limit: RateLimit,
  what: string,
): RateLimitedError | null {
  const { allowed, retryAfterMs } = checkRateLimit(key, limit)

  return allowed ? null : new RateLimitedError(what, retryAfterMs)
}

/** overLimit, thrown: how one of PCP's own tools refuses. */
export function requireUnderLimit(
  key: string,
  limit: RateLimit,
  what: string,
): void {
  const over = overLimit(key, limit, what)

  if (over) {
    throw over
  }
}
