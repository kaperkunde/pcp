import { setTimeout as sleep } from "node:timers/promises"

import { endForRestart, knowsSpeaker } from "./channel"
import { VoiceError } from "./errors"
import {
  PHONE_RETURN_MS,
  PHONE_RETURN_WAIT_MS,
  RESTART_RETRY_MS,
} from "./limits"

/**
 * A call over a restart of PCP (an update, mostly). Calls are in memory only
 * (channel.ts), so as PCP stops it says so to both ends, which hold what the
 * call goes on from: the phone its turns and its session, the session its
 * voice id. PCP cannot tell a restart from a stop, nor what it is for.
 */

const STATE = Symbol.for("pcp.voice-restart")
const LOOK_EVERY_MS = 250

type State = { stopping: boolean; startedAt: number | null }

/** One per process, on globalThis: the routes are bundled apart. */
function state(): State {
  const holder = globalThis as unknown as { [STATE]?: State }
  holder[STATE] ??= { stopping: false, startedAt: null }
  return holder[STATE]
}

/**
 * At PCP's start (instrumentation.ts): from now on a stop is told to the
 * calls. Next.js has its own listener, which ends the process once every
 * request is done, so this one only makes them end.
 */
export function watchStop(): void {
  state().startedAt = Date.now()
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, noteStopping)
  }
}

export function noteStopping(): void {
  if (state().stopping) return
  state().stopping = true
  endForRestart()
}

/** Refuses what would be lost with this process; both ends try again. */
export function refuseWhileStopping(): void {
  if (state().stopping) throw restarting()
}

export const restarting = () =>
  new VoiceError(
    "paced",
    "PCP is restarting, which takes a moment. The call is not over: call this again in a few seconds, with the same voice id. If you were asking something, the answer may come as a later turn.",
    { retry_after_ms: RESTART_RETRY_MS },
  )

/**
 * Just after a start, a session may call before its phone is back: waits for
 * it, or returns null when there is nothing to wait for. A call that is over
 * stays unknown, and is refused as ever after the wait.
 */
export function phoneReturns(
  vaultId: string,
  voiceId: string,
  signal?: AbortSignal,
): Promise<void> | null {
  const { startedAt } = state()

  if (
    startedAt === null ||
    Date.now() - startedAt > PHONE_RETURN_MS ||
    knowsSpeaker(vaultId, voiceId)
  ) {
    return null
  }

  return (async () => {
    const until = Date.now() + PHONE_RETURN_WAIT_MS

    while (
      Date.now() < until &&
      !signal?.aborted &&
      !state().stopping &&
      !knowsSpeaker(vaultId, voiceId)
    ) {
      await sleep(LOOK_EVERY_MS)
    }
  })()
}

/** Tests: as a process that neither just started nor stops. */
export function forgetRestart(): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.off(signal, noteStopping)
  }
  delete (globalThis as unknown as { [STATE]?: State })[STATE]
}
