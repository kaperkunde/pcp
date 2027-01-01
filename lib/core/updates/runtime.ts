import { checkRateLimit } from "@kaperkunde/security"

import { isSetUp } from "../vault"
import { runUpdateRound } from "./check"
import { desktopInstaller, installHost } from "./install"
import {
  ASSISTANT_RECHECK_MS,
  CHECK_NOW_LIMIT,
  type UpdateChannel,
  UPDATE_FIRST_TICK_MS,
  UPDATE_TICK_MS,
} from "./limits"
import {
  clearFinishedInstall,
  getUpdateConfig,
  getUpdateStatus,
  saveUpdateConfig,
  saveUpdateStatus,
  type UpdateStatus,
} from "./state"
import { featureOn, requireFeature } from "../edition"

/**
 * The background side of the update check: one timer per process, on while
 * the owner has not turned the check off. One per process, kept on
 * globalThis because instrumentation.ts and the Server Actions are bundled
 * apart and would otherwise each have their own copy of this module.
 *
 * The timer wakes every hour and a round runs only when one is due (a day
 * after the last good check), so a restart does not ask GitHub again. It
 * asks nothing before the owner has set up PCP, so they can read what it
 * does before it does it. With the check off there is no timer and no
 * request; "Check now" still works, because the owner pressed it.
 */

type Runtime = {
  started: boolean
  interval: NodeJS.Timeout | null
  first: NodeJS.Timeout | null
  /** Rounds run one at a time. */
  chain: Promise<unknown>
  /** Stand-in for fetch (for tests). */
  fetchFn: typeof fetch | undefined
}

const RUNTIME = Symbol.for("pcp.updates")

function runtime(): Runtime {
  const holder = globalThis as unknown as { [RUNTIME]?: Runtime }

  holder[RUNTIME] ??= {
    started: false,
    interval: null,
    first: null,
    chain: Promise.resolve(),
    fetchFn: undefined,
  }

  return holder[RUNTIME]
}

function chain<T>(run: () => Promise<T>): Promise<T> {
  const state = runtime()
  const result = state.chain.then(run, run)
  state.chain = result.catch((error) =>
    console.error("[updates] background work failed", error),
  )
  return result
}

/**
 * Keeps what a round owns and leaves the rest as it is now: a round takes
 * seconds, and the owner may have asked for an install meanwhile.
 */
function withRound(fresh: UpdateStatus, round: UpdateStatus): UpdateStatus {
  return {
    ...fresh,
    lastCheckedAt: round.lastCheckedAt,
    latest: round.latest,
    lastError: round.lastError,
    failures: round.failures,
    nextAttemptAt: round.nextAttemptAt,
  }
}

async function round(force: boolean): Promise<UpdateStatus> {
  const state = runtime()
  const status = await getUpdateStatus()
  const { channel } = await getUpdateConfig()
  const next = await runUpdateRound({
    status,
    now: new Date(),
    force,
    fetchFn: state.fetchFn,
    channel,
    installer: installHost().kind === "desktop" ? desktopInstaller() : null,
  })

  if (next === status) {
    return status
  }

  const saved = withRound(await getUpdateStatus(), next)
  await saveUpdateStatus(saved)

  if (next.lastError) {
    console.error(`[updates] ${next.lastError}`)
  }

  return saved
}

/** A timer's turn: only for a PCP that is set up, with the check on (exported for tests). */
export function updateTick(): Promise<void> {
  return chain(async () => {
    if (!featureOn("updates")) {
      return
    }

    if (!(await isSetUp()) || !(await getUpdateConfig()).check) {
      return
    }

    await round(false)
  })
}

/** At boot: starts the timer unless the owner turned the check off. */
export async function startUpdates(): Promise<void> {
  const state = runtime()

  if (state.started) {
    return
  }

  state.started = true

  // pcp.gg updates a hosted PCP: no timer, no request, nothing to finish.
  if (!featureOn("updates")) {
    return
  }

  await clearFinishedInstall().catch((error) =>
    console.error("[updates] could not read the update status", error),
  )
  await reconcileUpdates().catch((error) =>
    console.error("[updates] could not start", error),
  )
}

/** Makes the process match the setting: a timer while the check is on, none otherwise. */
export function reconcileUpdates(): Promise<void> {
  return chain(async () => {
    const state = runtime()
    const check = featureOn("updates") && (await getUpdateConfig()).check

    if (check) {
      state.interval ??= setInterval(
        () => void updateTick(),
        UPDATE_TICK_MS,
      ).unref()
      state.first ??= setTimeout(
        () => {
          state.first = null
          void updateTick()
        },
        UPDATE_FIRST_TICK_MS.min +
          Math.random() * (UPDATE_FIRST_TICK_MS.max - UPDATE_FIRST_TICK_MS.min),
      ).unref()
    } else {
      if (state.interval) clearInterval(state.interval)
      if (state.first) clearTimeout(state.first)
      state.interval = null
      state.first = null
    }
  })
}

/**
 * The owner picks a channel. What the last check found was for the other
 * one, so it is forgotten, between rounds (a round out now would otherwise
 * write the old channel's answer back), and the next round is due at once.
 * An install the owner already asked for stays, and the last one's record.
 */
export function setUpdateChannel(channel: UpdateChannel): Promise<void> {
  requireFeature("updates")

  return chain(async () => {
    if ((await getUpdateConfig()).channel === channel) {
      return
    }

    await saveUpdateConfig({ channel })
    const { installRequest, lastInstall } = await getUpdateStatus()
    await saveUpdateStatus({
      ...(installRequest ? { installRequest } : {}),
      ...(lastInstall ? { lastInstall } : {}),
    })
  })
}

/**
 * The owner picks a channel, on Settings or by saving an assistant's
 * proposal: while the daily check is on, PCP asks at once what it has (it
 * counts as a Check now). Answers what that found, or null when it did not
 * ask.
 */
export async function followChannel(
  channel: UpdateChannel,
): Promise<UpdateStatus | null> {
  await setUpdateChannel(channel)

  return (await getUpdateConfig()).check &&
    checkRateLimit("updates:check-now", CHECK_NOW_LIMIT).allowed
    ? checkNow()
    : null
}

/** The owner's "Check now": asks at once, whether or not the timer is on. */
export function checkNow(): Promise<UpdateStatus> {
  requireFeature("updates")

  return chain(() => round(true))
}

/**
 * update_pcp's check, before the owner is asked: asks at once, unless the
 * last check is only just made (ASSISTANT_RECHECK_MS), and nothing while the
 * owner has checking off. Answers what is known then.
 */
export function checkForAssistant(): Promise<UpdateStatus> {
  requireFeature("updates")

  return chain(async () => {
    const status = await getUpdateStatus()
    const age = Date.now() - Date.parse(status.lastCheckedAt ?? "")

    return (age >= 0 && age < ASSISTANT_RECHECK_MS) ||
      !(await getUpdateConfig()).check
      ? status
      : round(true)
  })
}

/** Whether the timer is running (for tests). */
export function updateTimerActive(): boolean {
  return runtime().interval !== null
}

/** Resolves once the work started so far is done (for tests). */
export async function updatesIdle(): Promise<void> {
  await runtime().chain
}

/** Puts a stand-in for fetch in place, or the real one back (for tests). */
export function setUpdateFetch(fetchFn?: typeof fetch): void {
  runtime().fetchFn = fetchFn
}
