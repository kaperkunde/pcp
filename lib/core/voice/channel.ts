import { VoiceError } from "./errors"
import { newEpoch, newSayId } from "./ids"
import {
  CHANNEL_IDLE_MS,
  MAX_CHANNELS_PER_VAULT,
  MAX_INBOX_TURNS,
  MAX_REPLAY_EVENTS,
  MAX_WAITING_SAYS,
  REPLAY_WINDOW_MS,
  SAY_TTL_MS,
} from "./limits"
import {
  attachDevice,
  cancelDeviceCalls,
  pendingDeviceCalls,
  type RequestOutcome,
} from "./link"
import { turnMessage } from "./turn-text"
import { keptTurn, type KeptTurn, type TurnBody } from "./turns"

/**
 * The live channel of one voice conversation (design 2.5): what goes to the
 * phone's stream and can be sent again, what waits to be spoken, the turns
 * that wait for the session, and the one call of the session's that is held.
 *
 * In memory only, by vault and voice id, as notifications are: nothing here
 * is stored, logged or exported, and a restart forgets it (the phone then
 * sends again what was not delivered, since the epoch is new). It knows no
 * route and no database. No timer: what is over is swept inside calls.
 */

export type CallState = "live" | "muted" | "ended"

export type SayOption = { id: string; label: string; detail: string | null }

export type Say = {
  say_id: string
  kind: "speak" | "ask"
  text: string
  lang: "en" | "nl" | null
  status: string | null
  options: SayOption[] | null
  interrupt: boolean
  at: string
}

export type SayResult = "finished" | "interrupted"

export type ReportedState =
  "started" | "finished" | "interrupted" | "skipped" | "failed"

type SayEntry = {
  say: Say
  /** waiting to be spoken, started, or over (with how). */
  state: "waiting" | "started" | SayResult
  expiresAt: number
  waiters: Set<() => void>
}

export type Approval = {
  request_id: string
  label: string
  url: string
  at: string
}

type ApprovalEntry = {
  approval: Approval
  expiresAt: number
  /** The phone's own: it is told only that it ended. */
  own: boolean
}

type TurnEntry = {
  turn: KeptTurn
  /** Being sent as a message: no held call takes it meanwhile. */
  sending: boolean
  arrived: number
}

export type StreamSink = {
  send(event: string, data: unknown, id?: string): void
  /** The stream ends; said after its `bye`. */
  close(): void
}

type Held = {
  kind: "listen" | "ask"
  askId: string | null
  /** A turn, a state, or a newer call: the call answers. */
  release(by: "turn" | "ended" | "superseded" | "timeout"): void
}

export type Channel = {
  vaultId: string
  voiceId: string
  epoch: string
  deviceTokenId: string
  speakerTokenId: string | null
  attached: boolean
  seq: number
  ring: Array<{ seq: number; at: number; event: string; data: unknown }>
  says: Map<string, SayEntry>
  inbox: Map<string, TurnEntry>
  /** Turns that reached the session, by id (bounded). */
  delivered: Map<string, number>
  deliveredThrough: number
  held: Held | null
  call: CallState
  stream: StreamSink | null
  approvals: Map<string, ApprovalEntry>
  /** What the sessions facade keeps of a start (sessions.ts). */
  start?: unknown
  lastUsed: number
  arrivals: number
}

const MAX_REMEMBERED_TURNS = 500
const MAX_REMEMBERED_SAYS = 100

type State = { channels: Map<string, Channel> }

const STATE = Symbol.for("pcp.voice-channels")

function state(): State {
  const holder = globalThis as unknown as { [STATE]?: State }
  holder[STATE] ??= { channels: new Map() }
  return holder[STATE]
}

/** Tests: forget every channel. */
export function forgetChannels(): void {
  delete (globalThis as unknown as { [STATE]?: State })[STATE]
}

const keyOf = (vaultId: string, voiceId: string) => `${vaultId}\n${voiceId}`

/** Ends what has run out: says, approvals, idle channels. */
export function sweep(now = Date.now()): void {
  const { channels } = state()

  for (const [key, channel] of channels) {
    expireSays(channel, now)
    expireApprovals(channel, now)

    if (
      !channel.stream &&
      !channel.held &&
      now - channel.lastUsed > CHANNEL_IDLE_MS
    ) {
      channels.delete(key)
    }
  }
}

export function channelsOf(vaultId: string): Channel[] {
  return [...state().channels.values()].filter((c) => c.vaultId === vaultId)
}

function find(vaultId: string, voiceId: string): Channel | undefined {
  sweep()
  return state().channels.get(keyOf(vaultId, voiceId))
}

function create(vaultId: string, voiceId: string, deviceTokenId: string) {
  const mine = channelsOf(vaultId)

  if (mine.length >= MAX_CHANNELS_PER_VAULT) {
    const idle = mine
      .filter((each) => !each.stream && !each.held)
      .sort((a, b) => a.lastUsed - b.lastUsed)[0]

    if (!idle) {
      throw new VoiceError("paced", "Too many voice conversations are open.", {
        retry_after_ms: 60_000,
      })
    }

    state().channels.delete(keyOf(vaultId, idle.voiceId))
  }

  const channel: Channel = {
    vaultId,
    voiceId,
    epoch: newEpoch(),
    deviceTokenId,
    speakerTokenId: null,
    attached: false,
    seq: 0,
    ring: [],
    says: new Map(),
    inbox: new Map(),
    delivered: new Map(),
    deliveredThrough: 0,
    held: null,
    call: "live",
    stream: null,
    approvals: new Map(),
    lastUsed: Date.now(),
    arrivals: 0,
  }
  state().channels.set(keyOf(vaultId, voiceId), channel)

  return channel
}

/**
 * The phone's side of a voice id: made by it the first time, and only its
 * own afterwards.
 */
export function deviceChannel(
  vaultId: string,
  tokenId: string,
  voiceId: string,
  { create: make = true }: { create?: boolean } = {},
): Channel {
  let channel = find(vaultId, voiceId)

  if (channel && channel.deviceTokenId !== tokenId) {
    throw new VoiceError("conflict", "That voice id is open on another phone.")
  }

  if (!channel) {
    if (!make) {
      throw new VoiceError("not_found", "No such voice conversation is open.")
    }

    channel = create(vaultId, voiceId, tokenId)
  }

  channel.lastUsed = Date.now()
  return channel
}

/**
 * The session's side: any token of the vault that names a voice id the
 * phone opened, pinned to the first one that does.
 */
export function speakerChannel(
  vaultId: string,
  tokenId: string,
  voiceId: string,
): Channel {
  const channel = find(vaultId, voiceId)

  if (!channel) {
    throw new VoiceError(
      "not_found",
      "No call with that voice id is open on the owner's phone (the call may be over, or PCP restarted).",
    )
  }

  if (channel.speakerTokenId && channel.speakerTokenId !== tokenId) {
    throw new VoiceError(
      "forbidden",
      "This voice id belongs to another assistant's conversation.",
    )
  }

  channel.speakerTokenId = tokenId
  channel.attached = true
  channel.lastUsed = Date.now()

  return channel
}

// ---- Events ---------------------------------------------------------------

const eventId = (channel: Channel, seq: number) => `${channel.epoch}:${seq}`

/** An event of the channel: kept for replay, sent if the phone listens. */
export function emit(channel: Channel, event: string, data: unknown): void {
  const seq = ++channel.seq
  const now = Date.now()
  channel.ring.push({ seq, at: now, event, data })

  while (
    channel.ring.length > MAX_REPLAY_EVENTS ||
    (channel.ring.length > 0 && now - channel.ring[0]!.at > REPLAY_WINDOW_MS)
  ) {
    channel.ring.shift()
  }

  channel.stream?.send(event, data, eventId(channel, seq))
}

/** Whether the events after `lastEventId` are all still here to send. */
function replayFrom(channel: Channel, lastEventId: string | null) {
  const [epoch, seqText] = (lastEventId ?? "").split(":")
  const seq = Number(seqText)

  if (epoch !== channel.epoch || !Number.isInteger(seq) || seq > channel.seq) {
    return null
  }

  const now = Date.now()
  const after = channel.ring.filter(
    (each) => each.seq > seq && now - each.at <= REPLAY_WINDOW_MS,
  )

  return after.length === channel.seq - seq ? after : null
}

export type HelloExtra = { tokenExpiresAt: string; shareKeys: boolean }

/**
 * The phone's stream: an older one of the device ends with `bye`, then
 * `hello`, then what was missed (or a `snapshot`). Returns the detach.
 */
export function openStream(
  channel: Channel,
  sink: StreamSink,
  lastEventId: string | null,
  extra: HelloExtra,
): () => void {
  for (const each of channelsOf(channel.vaultId)) {
    if (each.deviceTokenId === channel.deviceTokenId && each.stream) {
      const old = each.stream
      each.stream = null
      old.send("bye", { reason: "replaced" })
      old.close()
    }
  }

  const replay = replayFrom(channel, lastEventId)
  channel.stream = sink
  channel.lastUsed = Date.now()
  const detachDevice = attachDevice(channel.vaultId, channel.deviceTokenId, {
    toolCall: (call) => emit(channel, "tool_call", call),
    toolCancel: (call_id) => emit(channel, "tool_cancel", { call_id }),
  })

  sink.send("hello", {
    protocol: 1,
    voice_id: channel.voiceId,
    epoch: channel.epoch,
    replayed: replay !== null,
    attached: channel.attached,
    listen_held: channel.held !== null,
    token_expires_at: extra.tokenExpiresAt,
    share_keys: extra.shareKeys,
  })

  if (replay) {
    for (const each of replay) {
      sink.send(each.event, each.data, eventId(channel, each.seq))
    }
  } else {
    sink.send(
      "snapshot",
      {
        says: waitingSays(channel).map((entry) => entry.say),
        tool_calls: pendingDeviceCalls(channel.vaultId, channel.deviceTokenId),
        approvals: [...channel.approvals.values()]
          .filter((each) => !each.own)
          .map((each) => each.approval),
        delivered_through: channel.deliveredThrough,
      },
      eventId(channel, channel.seq),
    )
  }

  return () => {
    detachDevice()

    if (channel.stream === sink) {
      channel.stream = null
      channel.lastUsed = Date.now()
    }
  }
}

// ---- Says -----------------------------------------------------------------

const isOver = (entry: SayEntry) =>
  entry.state === "finished" || entry.state === "interrupted"

export function waitingSays(channel: Channel): SayEntry[] {
  return [...channel.says.values()].filter((entry) => !isOver(entry))
}

function endSay(entry: SayEntry, state: SayResult): void {
  if (isOver(entry)) return
  entry.state = state
  for (const wake of [...entry.waiters]) wake()
  entry.waiters.clear()
}

function expireSays(channel: Channel, now: number): void {
  const gone = waitingSays(channel).filter((entry) => entry.expiresAt <= now)

  if (gone.length === 0) return

  for (const entry of gone) endSay(entry, "interrupted")
  emit(channel, "say_cancel", {
    say_ids: gone.map((entry) => entry.say.say_id),
    reason: "expired",
  })
}

function keepSay(channel: Channel, entry: SayEntry): void {
  channel.says.set(entry.say.say_id, entry)

  for (const [id, each] of channel.says) {
    if (channel.says.size <= MAX_REMEMBERED_SAYS) break
    if (isOver(each)) channel.says.delete(id)
  }
}

export type SayInput = Omit<Say, "say_id" | "at">

export type Spoken = {
  sayId: string
  delivered: boolean
  queued: number
  entry: SayEntry | null
}

/**
 * Something to say or show: kept for a phone that is away (SAY_TTL_MS). A
 * line with no text only shows, and waits for nothing.
 */
export function speak(channel: Channel, input: SayInput): Spoken {
  const say: Say = {
    say_id: newSayId(),
    at: new Date().toISOString(),
    ...input,
  }

  if (channel.call === "ended") {
    return { sayId: say.say_id, delivered: false, queued: 0, entry: null }
  }

  if (input.interrupt) {
    const dropped = waitingSays(channel)

    if (dropped.length > 0) {
      emit(channel, "say_cancel", {
        say_ids: dropped.map((entry) => entry.say.say_id),
        reason: "interrupt",
      })
      for (const entry of dropped) endSay(entry, "interrupted")
    }
  }

  const ahead = waitingSays(channel)

  if (say.text !== "" && ahead.length >= MAX_WAITING_SAYS) {
    throw new VoiceError(
      "paced",
      `${MAX_WAITING_SAYS} lines wait to be said already.`,
      { retry_after_ms: 10_000 },
    )
  }

  let entry: SayEntry | null = null

  if (say.text !== "") {
    entry = {
      say,
      state: "waiting",
      expiresAt: Date.now() + SAY_TTL_MS,
      waiters: new Set(),
    }
    keepSay(channel, entry)
  }

  emit(channel, "say", say)

  return {
    sayId: say.say_id,
    delivered: channel.stream !== null,
    queued: ahead.length,
    entry,
  }
}

/** Waits until the phone finished or was interrupted; at most `ms`. */
export function waitSpoken(
  entry: SayEntry,
  ms: number,
  signal?: AbortSignal,
): Promise<SayResult | "pending"> {
  const outcome = () =>
    isOver(entry) ? (entry.state as SayResult) : ("pending" as const)

  if (isOver(entry) || signal?.aborted) {
    return Promise.resolve(outcome())
  }

  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      entry.waiters.delete(done)
      signal?.removeEventListener("abort", done)
      resolve(outcome())
    }
    const timer = setTimeout(done, ms)
    entry.waiters.add(done)
    signal?.addEventListener("abort", done, { once: true })
  })
}

/** The phone's playback report. */
export function reportSay(
  channel: Channel,
  sayId: string,
  report: ReportedState,
): void {
  const entry = channel.says.get(sayId)

  if (!entry) {
    throw new VoiceError("not_found", "No such line of this conversation.")
  }

  if (report === "started") {
    if (entry.state === "waiting") entry.state = "started"
    return
  }

  endSay(entry, report === "finished" ? "finished" : "interrupted")
}

// ---- Turns ----------------------------------------------------------------

export type TurnRoute = "listen" | "message" | "inbox" | "duplicate"

export type PostedTurn =
  | { route: "listen" | "inbox" | "duplicate" }
  | { route: "message"; sessionId: string; message: string }

function optionLabel(
  channel: Channel,
  sayId: string | null,
  optionId: string,
): string | null {
  const entries = sayId
    ? [channel.says.get(sayId)]
    : [...channel.says.values()].reverse()

  for (const entry of entries) {
    const found = entry?.say.options?.find((each) => each.id === optionId)
    if (found) return found.label
  }

  return null
}

/** Every turn with a number up to this has reached the session. */
function noteThrough(channel: Channel): void {
  const waiting = Math.min(
    ...[...channel.inbox.values()].map((each) => each.turn.n),
  )
  const reached = Math.max(
    0,
    ...[...channel.delivered.values()].filter((n) => n < waiting),
  )

  if (reached > channel.deliveredThrough) {
    channel.deliveredThrough = reached
    emit(channel, "turns_delivered", { through: reached })
  }
}

function markDelivered(channel: Channel, turnId: string, n: number): void {
  channel.inbox.delete(turnId)
  channel.delivered.set(turnId, n)

  for (const id of channel.delivered.keys()) {
    if (channel.delivered.size <= MAX_REMEMBERED_TURNS) break
    channel.delivered.delete(id)
  }
}

/** The turns that wait, oldest first, now the session's. */
export function takeTurns(channel: Channel): TurnEntry[] {
  const taken = [...channel.inbox.entries()]
    .filter(([, entry]) => !entry.sending)
    .sort(([, a], [, b]) => a.turn.n - b.turn.n)

  for (const [id, entry] of taken) markDelivered(channel, id, entry.turn.n)
  if (taken.length > 0) noteThrough(channel)

  return taken.map(([, entry]) => entry)
}

/**
 * One turn of the owner's, routed (contract 5.4): to a held call, else kept
 * (a turn the phone answered itself, or one before the session is there),
 * else to be sent to the session, which the caller does and then says how
 * it went (turnSent, turnNotSent). A turn id seen before changes nothing,
 * except one that could not be sent and is posted again.
 */
export function postTurn(channel: Channel, body: TurnBody): PostedTurn {
  channel.lastUsed = Date.now()
  const interrupted = body.interrupted

  if (channel.delivered.has(body.turn_id)) {
    return { route: "duplicate" }
  }

  const known = channel.inbox.get(body.turn_id)

  if (known?.sending) {
    return { route: "duplicate" }
  }

  if (!known && channel.inbox.size >= MAX_INBOX_TURNS) {
    throw new VoiceError("paced", "Too many turns wait for the session.", {
      retry_after_ms: 10_000,
    })
  }

  if (interrupted) {
    for (const id of [interrupted.say_id, ...interrupted.dropped]) {
      const entry = channel.says.get(id)
      if (entry) endSay(entry, "interrupted")
    }
  }

  const entry: TurnEntry = known ?? {
    turn: keptTurn(body, (say, option) => optionLabel(channel, say, option)),
    sending: false,
    arrived: ++channel.arrivals,
  }
  channel.inbox.set(body.turn_id, entry)

  if (channel.held) {
    channel.held.release("turn")
    return { route: "listen" }
  }

  if (
    !body.handled_locally &&
    body.session_id &&
    (body.session_attached || channel.attached)
  ) {
    entry.sending = true

    return {
      route: "message",
      sessionId: body.session_id,
      message: turnMessage(channel.voiceId, entry.turn),
    }
  }

  return known ? { route: "duplicate" } : { route: "inbox" }
}

/** The message with the turn went to the session. */
export function turnSent(channel: Channel, turnId: string): void {
  const entry = channel.inbox.get(turnId)

  if (entry) {
    markDelivered(channel, turnId, entry.turn.n)
    noteThrough(channel)
  }
}

/** It did not: the turn waits again. */
export function turnNotSent(channel: Channel, turnId: string): void {
  const entry = channel.inbox.get(turnId)

  if (entry) {
    entry.sending = false
    channel.held?.release("turn")
  }
}

// ---- The held call ----------------------------------------------------------

export type Waited = {
  /** Why the call answers. */
  by: "turn" | "ended" | "superseded" | "timeout"
  turns: TurnEntry[]
}

/**
 * Holds the session's call until a turn arrives, the call ends, a newer one
 * takes over, `ms` pass or the client goes away. A newer call releases this
 * one with no turns.
 */
export function hold(
  channel: Channel,
  {
    kind,
    askId = null,
    ms,
    signal,
  }: {
    kind: "listen" | "ask"
    askId?: string | null
    ms: number
    signal?: AbortSignal
  },
): Promise<Waited> {
  channel.held?.release("superseded")

  if (signal?.aborted) {
    return Promise.resolve({ by: "timeout", turns: [] })
  }

  return new Promise((resolve) => {
    const held: Held = {
      kind,
      askId,
      release(by) {
        if (channel.held !== held) return
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        channel.held = null
        channel.lastUsed = Date.now()
        const turns = by === "turn" || by === "ended" ? takeTurns(channel) : []
        emit(channel, "listen_state", { held: false })
        resolve({ by, turns })
      },
    }
    // A client gone gets nothing: its turns stay for the next call.
    const onAbort = () => held.release("timeout")
    const timer = setTimeout(() => held.release("timeout"), ms)

    channel.held = held
    signal?.addEventListener("abort", onAbort, { once: true })
    emit(channel, "listen_state", { held: true })
  })
}

// ---- The call's state -------------------------------------------------------

export function setCallState(channel: Channel, next: CallState): void {
  channel.call = next
  channel.lastUsed = Date.now()

  if (next !== "ended") return

  for (const entry of waitingSays(channel)) endSay(entry, "interrupted")
  channel.held?.release("ended")
  cancelDeviceCalls(channel.vaultId, channel.deviceTokenId)
}

export const phoneState = (channel: Channel): "connected" | "offline" =>
  channel.stream ? "connected" : "offline"

/** The owner's voice settings changed: every phone of the vault asks again. */
export function noteConfigChanged(vaultId: string, what: "voice"): void {
  for (const channel of channelsOf(vaultId)) {
    emit(channel, "config_changed", { what })
  }
}

// ---- Permission requests ----------------------------------------------------

/**
 * A request waits for the owner: shown on the phone when it is the pinned
 * session's; the phone's own is only remembered, to say when it ends.
 */
export function noteApproval(
  vaultId: string,
  tokenId: string,
  approval: Approval,
  expiresAt: number,
): void {
  for (const channel of channelsOf(vaultId)) {
    const speaker = channel.speakerTokenId === tokenId

    if (!speaker && channel.deviceTokenId !== tokenId) continue
    if (channel.approvals.has(approval.request_id)) continue

    channel.approvals.set(approval.request_id, {
      approval,
      expiresAt,
      own: !speaker,
    })
    if (speaker) emit(channel, "approval", approval)
  }
}

export function noteApprovalEnded(
  vaultId: string,
  requestId: string,
  outcome: RequestOutcome,
): void {
  for (const channel of channelsOf(vaultId)) {
    if (channel.approvals.delete(requestId)) {
      emit(channel, "approval_done", { request_id: requestId, outcome })
    }
  }
}

function expireApprovals(channel: Channel, now: number): void {
  for (const [id, entry] of channel.approvals) {
    if (entry.expiresAt <= now) {
      channel.approvals.delete(id)
      emit(channel, "approval_done", { request_id: id, outcome: "expired" })
    }
  }
}
