import type { Asker } from "../clients/askers"
import type { ApprovalDetails } from "./approval-details"
import type { ApprovalFacts } from "./approval-facts"
import { newCallId } from "./ids"
import {
  MAX_APPROVAL_LABEL_CHARS,
  MAX_DEVICE_CALLS,
  MAX_DEVICE_RESULT_BYTES,
  MAX_REMEMBERED_REQUESTS,
} from "./limits"

/**
 * The live line between PCP and the owner's phone: which phone is streaming,
 * the calls of its own tools that wait for it, and who wants to hear that
 * the owner was asked something. All of it is in memory only, by vault and
 * token, as notifications are (notifications.ts): nothing here is stored,
 * exported or logged, and a restart forgets it.
 *
 * It knows no route and no database, so anything may use it: the stream
 * attaches the phone, device/dispatch.ts calls it, its answers settle here.
 */

/** Why the phone did not do it, in its own codes. */
export const DEVICE_ERROR_CODES = [
  "permission_denied",
  "not_found",
  "invalid",
  "unavailable",
  "failed",
] as const

export type DeviceErrorCode =
  | (typeof DEVICE_ERROR_CODES)[number]
  /** PCP's: no stream, no answer in time, too many waiting, given up. */
  | "device_offline"
  | "timeout"
  | "busy"
  | "cancelled"

export type DeviceAnswer =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: DeviceErrorCode; message: string } }

export type DeviceToolCall = {
  call_id: string
  tool: string
  arguments: unknown
  deadline_ms: number
}

/** The phone's open stream, as the route that serves it hands it in. */
export type DeviceSink = {
  toolCall(event: DeviceToolCall): void
  toolCancel(call_id: string): void
}

export type OwnerAsked = {
  vaultId: string
  tokenId: string
  requestId: string
  label: string
  /** What is asked, as PCP's own facts; left out when it has none. */
  details?: ApprovalDetails | null
  /** What it does, for the phone to say, from the request itself. */
  facts?: ApprovalFacts | null
  /** What it is for, in the words of the assistant that asks (ask-why.ts). */
  why?: string | null
  /** Whether a knock may answer it, and its version (knock-rules.ts). */
  knock?: boolean
  revision?: string
  url: string
  /** Until when it waits. */
  expiresAt: number
  /** Which session of the token asked, where known (clients/askers.ts). */
  asker?: Asker
  /** The connection it was asked over, where `asker` is that session's. */
  connection?: Asker
  /** The helper of that session that asked, by the name it was given. */
  helper?: string | null
}

export type RequestOutcome = "allowed" | "declined" | "withdrawn" | "expired"

export type RequestEnded = {
  vaultId: string
  requestId: string
  outcome: RequestOutcome
}

type Waiting = {
  tool: string
  arguments: unknown
  until: number
  maxResultBytes: number
  settle(answer: DeviceAnswer): void
}

type Device = { sink: DeviceSink | null; calls: Map<string, Waiting> }

type State = {
  devices: Map<string, Device>
  asked: Set<(event: OwnerAsked) => void>
  ended: Set<(event: RequestEnded) => void>
  /** The vault of each request someone was told of, oldest first. */
  requests: Map<string, string>
}

const STATE = Symbol.for("pcp.voice-link")

/** One per process, on globalThis: the routes are bundled apart. */
function state(): State {
  const holder = globalThis as unknown as { [STATE]?: State }
  holder[STATE] ??= {
    devices: new Map(),
    asked: new Set(),
    ended: new Set(),
    requests: new Map(),
  }
  return holder[STATE]
}

const keyOf = (vaultId: string, tokenId: string) => `${vaultId}:${tokenId}`

function find(vaultId: string, tokenId: string): Device | undefined {
  return state().devices.get(keyOf(vaultId, tokenId))
}

/** A phone with no stream and nothing waiting is forgotten. */
function forgetIfIdle(vaultId: string, tokenId: string): void {
  const device = find(vaultId, tokenId)

  if (device && !device.sink && device.calls.size === 0) {
    state().devices.delete(keyOf(vaultId, tokenId))
  }
}

/**
 * The phone opened its stream: its tools' calls go there from now on. A
 * newer stream takes over from an older one, whose own detach then changes
 * nothing. Returns the detach, for when the stream ends.
 */
export function attachDevice(
  vaultId: string,
  tokenId: string,
  sink: DeviceSink,
): () => void {
  const { devices } = state()
  const key = keyOf(vaultId, tokenId)
  const device = devices.get(key) ?? { sink: null, calls: new Map() }
  device.sink = sink
  devices.set(key, device)

  return () => {
    if (device.sink === sink) {
      device.sink = null
      forgetIfIdle(vaultId, tokenId)
    }
  }
}

/** Whether the phone's stream is open. */
export function deviceOnline(vaultId: string, tokenId: string): boolean {
  return Boolean(find(vaultId, tokenId)?.sink)
}

/**
 * Asks the phone to run one of its tools and waits for its answer, always
 * as a DeviceAnswer, never a throw. A call outlives a stream that drops: a
 * phone back in time finds it among pendingDeviceCalls.
 */
export function callDevice(
  vaultId: string,
  tokenId: string,
  call: {
    tool: string
    arguments: unknown
    timeoutMs: number
    /** What the phone may answer with (default MAX_DEVICE_RESULT_BYTES). */
    maxResultBytes?: number
    signal?: AbortSignal
  },
): Promise<DeviceAnswer> {
  const device = find(vaultId, tokenId)
  const sink = device?.sink

  if (!device || !sink) {
    return Promise.resolve(failure("device_offline", "The phone is offline."))
  }

  if (device.calls.size >= MAX_DEVICE_CALLS) {
    return Promise.resolve(
      failure("busy", `${MAX_DEVICE_CALLS} calls wait for the phone already.`),
    )
  }

  if (call.signal?.aborted) {
    return Promise.resolve(failure("cancelled", "The call was given up."))
  }

  const callId = newCallId()

  return new Promise((resolve) => {
    const giveUp = (answer: DeviceAnswer) => {
      const live = device.sink
      settle(answer)
      safely(() => live?.toolCancel(callId))
    }
    const timer = setTimeout(
      () => giveUp(failure("timeout", "The phone did not answer in time.")),
      call.timeoutMs,
    )
    const onAbort = () => giveUp(failure("cancelled", "The call was given up."))
    const settle = (answer: DeviceAnswer) => {
      clearTimeout(timer)
      call.signal?.removeEventListener("abort", onAbort)
      device.calls.delete(callId)
      forgetIfIdle(vaultId, tokenId)
      resolve(answer)
    }

    call.signal?.addEventListener("abort", onAbort, { once: true })
    device.calls.set(callId, {
      tool: call.tool,
      arguments: call.arguments,
      until: Date.now() + call.timeoutMs,
      maxResultBytes: call.maxResultBytes ?? MAX_DEVICE_RESULT_BYTES,
      settle,
    })
    safely(() =>
      sink.toolCall({
        call_id: callId,
        tool: call.tool,
        arguments: call.arguments,
        deadline_ms: call.timeoutMs,
      }),
    )
  })
}

/** The phone's answer; false when no such call of this phone waits. */
export function settleDeviceCall(
  vaultId: string,
  tokenId: string,
  callId: string,
  answer: DeviceAnswer,
): boolean {
  const waiting = find(vaultId, tokenId)?.calls.get(callId)
  waiting?.settle(answer)
  return waiting !== undefined
}

/** How large the answer to a call may be; a call that is over has the least. */
export function deviceResultBytes(
  vaultId: string,
  tokenId: string,
  callId: string,
): number {
  return (
    find(vaultId, tokenId)?.calls.get(callId)?.maxResultBytes ??
    MAX_DEVICE_RESULT_BYTES
  )
}

/** The calls still waiting, with the time each has left. */
export function pendingDeviceCalls(
  vaultId: string,
  tokenId: string,
): DeviceToolCall[] {
  const now = Date.now()

  return [...(find(vaultId, tokenId)?.calls ?? [])].map(([call_id, call]) => ({
    call_id,
    tool: call.tool,
    arguments: call.arguments,
    deadline_ms: Math.max(0, call.until - now),
  }))
}

/** The call is over, or the token is: nothing waits for the phone any more. */
export function cancelDeviceCalls(vaultId: string, tokenId: string): void {
  const device = find(vaultId, tokenId)

  for (const [callId, waiting] of [...(device?.calls ?? [])]) {
    const sink = device?.sink
    waiting.settle(failure("cancelled", "The phone ended the call."))
    safely(() => sink?.toolCancel(callId))
  }
}

/** Hears of every permission request made, until the returned stop. */
export function onOwnerAsked(
  listener: (event: OwnerAsked) => void,
): () => void {
  state().asked.add(listener)
  return () => void state().asked.delete(listener)
}

/** Hears of every request `onOwnerAsked` told of that is over. */
export function onRequestEnded(
  listener: (event: RequestEnded) => void,
): () => void {
  state().ended.add(listener)
  return () => void state().ended.delete(listener)
}

/** The owner was asked (permissions.ts, where a request waits for them). */
export function noteOwnerAskedFor(event: OwnerAsked): void {
  const { asked, requests } = state()
  requests.delete(event.requestId)
  requests.set(event.requestId, event.vaultId)

  for (const id of requests.keys()) {
    if (requests.size <= MAX_REMEMBERED_REQUESTS) break
    requests.delete(id)
  }

  const label = event.label.slice(0, MAX_APPROVAL_LABEL_CHARS)
  for (const listener of asked) safely(() => listener({ ...event, label }))
}

/** A request is over (whatever ends one). Said once per request. */
export function noteRequestEnded(
  requestId: string,
  outcome: RequestOutcome,
): void {
  const { ended, requests } = state()
  const vaultId = requests.get(requestId)

  if (vaultId === undefined) {
    return
  }

  requests.delete(requestId)
  for (const listener of ended) {
    safely(() => listener({ vaultId, requestId, outcome }))
  }
}

/** Tests: forget every phone, listener and request. */
export function forgetVoiceLink(): void {
  delete (globalThis as unknown as { [STATE]?: State })[STATE]
}

function failure(code: DeviceErrorCode, message: string): DeviceAnswer {
  return { ok: false, error: { code, message } }
}

/** A listener that fails never fails what it listens to. */
function safely(run: () => void): void {
  try {
    run()
  } catch (error) {
    console.error("[voice] a listener failed", error)
  }
}
