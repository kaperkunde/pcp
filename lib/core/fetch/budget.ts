import { hostedCaps } from "../edition"
import { getHostJson, setHostJson } from "../host-settings"
import type { PacedRefusal } from "../pacing"

/**
 * A hosted PCP's daily budget for web_fetch (`hostedCaps().webFetch`): how
 * many requests leave it and how many MB they bring back, every token's
 * together, until the next UTC day. The requests leave from pcp.gg's own
 * addresses, so no owner or assistant sets it; a self-hosted PCP has none.
 *
 * The counter lives in memory and is written through to one host setting, so
 * a restart does not start the day again. It holds the day and two numbers,
 * nothing of the vault: a hosted PCP has one vault, and the budget is what
 * the machine sends. Every redirect followed counts as a request; the bytes
 * are those of the page that came back, so fetches already under way can
 * pass the MB cap by at most their own size.
 */

export const FETCH_BUDGET_KEY = "webFetch.budget"

const MB = 1024 * 1024

type Spent = { day: string; requests: number; bytes: number }

const STORE = Symbol.for("pcp.fetch-budget")

type Store = { spent: Promise<Spent> | null; write: Promise<void> }

function store(): Store {
  const holder = globalThis as unknown as { [STORE]?: Store }
  holder[STORE] ??= { spent: null, write: Promise.resolve() }
  return holder[STORE]
}

/** Tests: forget what was read, as a restart does. */
export function forgetFetchBudget(): void {
  store().spent = null
}

function dayOf(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function msToNextDay(now: number): number {
  const next = new Date(now)
  next.setUTCHours(24, 0, 0, 0)
  return next.getTime() - now
}

async function load(): Promise<Spent> {
  const saved = await getHostJson<Partial<Spent>>(FETCH_BUDGET_KEY)

  return {
    day: typeof saved?.day === "string" ? saved.day : "",
    requests: Number.isFinite(saved?.requests) ? Number(saved!.requests) : 0,
    bytes: Number.isFinite(saved?.bytes) ? Number(saved!.bytes) : 0,
  }
}

/** Today's counter, one object for the process, started again at midnight. */
async function today(now: number): Promise<Spent> {
  const state = store()
  state.spent ??= load().catch((error: unknown) => {
    state.spent = null
    throw error
  })
  const spent = await state.spent
  const day = dayOf(now)

  if (spent.day !== day) {
    spent.day = day
    spent.requests = 0
    spent.bytes = 0
  }

  return spent
}

/** One write at a time, each of the counter as it then stands. */
async function save(spent: Spent): Promise<void> {
  const state = store()
  state.write = state.write
    .catch(() => {})
    .then(() => setHostJson(FETCH_BUDGET_KEY, { ...spent }))
  await state.write
}

function refusalOf(spent: Spent, now: number): PacedRefusal | null {
  const caps = hostedCaps()?.webFetch

  if (!caps) return null

  const used =
    spent.requests >= caps.requestsPerDay
      ? `${caps.requestsPerDay.toLocaleString("en")} requests`
      : spent.bytes >= caps.mbPerDay * MB
        ? `${caps.mbPerDay.toLocaleString("en")} MB`
        : null

  if (!used) return null

  const retryAfterMs = msToNextDay(now)
  const hours = Math.ceil(retryAfterMs / 3_600_000)

  return {
    message: `Paced: this PCP's web_fetch has used its ${used} for today, every token's together. Nothing was sent; it starts again at 00:00 UTC, in about ${hours} hour${hours === 1 ? "" : "s"}.`,
    retryAfterMs,
  }
}

/** The refusal to give when the day's budget is spent; counts nothing. */
export async function fetchBudgetRefusal(
  now = Date.now(),
): Promise<PacedRefusal | null> {
  if (!hostedCaps()) return null

  return refusalOf(await today(now), now)
}

/**
 * Counts one request about to be sent, or answers why it may not be: the
 * check and the count are one step, so requests at once cannot pass it.
 */
export async function spendFetch(
  now = Date.now(),
): Promise<PacedRefusal | null> {
  if (!hostedCaps()) return null

  const spent = await today(now)
  const refusal = refusalOf(spent, now)

  if (refusal) return refusal

  spent.requests += 1
  await save(spent)
  return null
}

/** Adds what a fetch brought back to the day's MB. */
export async function spendFetchedBytes(
  bytes: number,
  now = Date.now(),
): Promise<void> {
  if (!hostedCaps() || bytes <= 0) return

  const spent = await today(now)
  spent.bytes += bytes
  await save(spent)
}
