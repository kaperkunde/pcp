import { AsyncLocalStorage } from "node:async_hooks"

import { z } from "zod"

/**
 * What a call is for, in the assistant's own words (`why` on every
 * execute_<tier> and run_<tier>): kept with the request the call makes, if it
 * asks the owner (permissions.ts), and shown to them apart from what PCP
 * itself knows of the call. It decides nothing: it is no part of the request's
 * hash, the duplicate guard's or a level, and no answer repeats it.
 *
 * Carried in async context, since what asks is far below the entry: a
 * tool's level, a site, a secret, a proposal of PCP's own, a program's call.
 */

/** One short sentence, which a phone can read aloud at once. */
export const MAX_WHY_CHARS = 160

export const whyInput = z
  .string()
  .min(1)
  .max(MAX_WHY_CHARS)
  .optional()
  .describe(
    'What this call is for, in one short sentence in the owner\'s language ("To invite Sam to dinner on Friday"): they read it if the call asks them. Give it whenever it may ask.',
  )

/** Whether `why` is one an entry takes, or left out. */
export function whyFits(why: unknown): boolean {
  return whyInput.safeParse(why).success
}

const current = new AsyncLocalStorage<string | null>()

/** The `why` of a call as it was sent, on one line; null when it has none. */
export function whyOf(sent: unknown): string | null {
  const why = (sent as { why?: unknown } | null | undefined)?.why

  return typeof why === "string" && whyFits(why)
    ? why.replace(/\s+/g, " ").trim() || null
    : null
}

/** Runs one call, and whatever asks the owner under it, with its `why`. */
export function withWhy<T>(
  why: string | null,
  run: () => Promise<T>,
): Promise<T> {
  return current.run(why, run)
}

/** What the call under way is for, as its assistant said; null for none. */
export function currentWhy(): string | null {
  return current.getStore() ?? null
}
