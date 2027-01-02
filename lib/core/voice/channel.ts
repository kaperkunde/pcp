import { type Asker, askerOf, whoseOfAny } from "../clients/askers"
import { linkLabel } from "../owner-link"
import type { ApprovalDetails } from "./approval-details"
import type { ApprovalFacts } from "./approval-facts"
import type { ChatRecord } from "./chat-store"
import { VoiceError } from "./errors"
import { newEpoch, newSayId, newShowId } from "./ids"
import {
  BYE_FLUSH_MS,
  CHANNEL_IDLE_MS,
  MAX_ACTIVITY_TOOLS,
  MAX_CHANNELS_PER_VAULT,
  MAX_HANDOVER_CHARS,
  MAX_HANDOVER_LINES,
  MAX_INBOX_TURNS,
  MAX_KEPT_FALLBACKS,
  MAX_KEPT_SHOWS,
  MAX_REMEMBERED_DELETED,
  MAX_REMEMBERED_SENT,
  MAX_REPLAY_EVENTS,
  MAX_SHORT_TURN_MESSAGES,
  MAX_WAITING_SAYS,
  REPLAY_WINDOW_MS,
  SAY_TTL_MS,
} from "./limits"
import {
  attachDevice,
  cancelDeviceCalls,
  type DeviceToolCall,
  pendingDeviceCalls,
  type RequestOutcome,
} from "./link"
import type { CheckedLines } from "./line-check"
import type { SessionTaskInput } from "./session-task"
import type { ShownContent } from "./show"
import {
  changesAnswer,
  type HandedOver,
  cleanSpoken,
  fallbackNote,
  firstWords,
  type FallbackLine,
  type SaidLine,
  saidLateNote,
  stillSays,
  tellsOfLine,
  turnMessage,
  wantsReply,
  withoutStillSaid,
} from "./turn-text"
import { tunedNow } from "./tuning-values"
import {
  type FallbackBody,
  keptTurn,
  type KeptTurn,
  type TurnBody,
  type TurnFile,
} from "./turns"

/**
 * The live channel of one voice conversation (design 2.5): what goes to the
 * phone's stream and can be sent again, what waits to be spoken, the turns
 * that wait for the session, and the one call of the session's that is held.
 *
 * In memory only, by vault and voice id, as notifications are: nothing here
 * is stored, logged or exported, and a restart forgets it (the phone then
 * sends again what was not delivered, since the epoch is new). It knows no
 * route and no database. What is over is swept inside calls; the only timers
 * are those of a held call and of a line that is kept (`Kept`).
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
  /** A short line while the session works on: more is to come. */
  working?: boolean
  /**
   * The newest turn this line was checked against (line-check.ts): written
   * before the session read it, and right after it all the same, so the phone
   * says it at once.
   */
  knows_turn?: number
  at: string
}

export type SayResult = "finished" | "interrupted"

export type ReportedState =
  "started" | "finished" | "interrupted" | "skipped" | "failed"

/** Links and text on the phone's screen, never spoken. */
export type Show = ShownContent & {
  show_id: string
  /** The line it came with; null when it came alone. */
  say_id: string | null
  at: string
}

/** On the phone's screen, kept for its return, or not shown at all. */
export type Shown = "yes" | "later" | "no"

type SayEntry = {
  say: Say
  /** waiting to be spoken, started, or over (with how). */
  state: "waiting" | "started" | SayResult
  sentAt: number
  expiresAt: number
  waiters: Set<() => void>
  /** Taken back unheard, since the owner spoke before it began. */
  crossed?: boolean
}

export type Approval = {
  request_id: string
  label: string
  /** Left out when PCP has none: the phone then says the label. */
  details?: ApprovalDetails
  /**
   * What the request does, said first: PCP's sentences, made from the request
   * itself, with any text it carries in quotes (approval-facts.ts).
   */
  facts?: ApprovalFacts
  /**
   * What the assistant that asks says it is for: its words, not PCP's, for
   * the phone to give as such. Left out when it said nothing.
   */
  why?: string
  /**
   * Whether a knock on a trusted phone may answer it, once the phone read
   * `facts` out to the end (knock-rules.ts). Says nothing of whether this
   * phone is trusted: `hello` does.
   */
  knock: boolean
  /** The version of all this; what a knock signs. */
  revision: string
  url: string
  at: string
  asker: ApprovalAsker
  /**
   * The helper the call's own session gave the work to, by the name it gave it
   * (clients/session-handle.ts): left out where the session asked itself, and
   * with any other `asker`.
   */
  helper?: string
}

/**
 * Who asked: the session on the call, another one, or one PCP cannot tell
 * from it. The label says the last two, and only "session" is the call's own.
 */
export type ApprovalAsker = "session" | "another" | "unknown"

type ApprovalEntry = {
  approval: Approval
  /** When PCP first had this revision for the phone. */
  revisedAt: number
  expiresAt: number
  /** The phone's own: it is told only that it ended. */
  own: boolean
  /** Whose request it is. */
  tokenId: string
}

type TurnEntry = {
  turn: KeptTurn
  /** Being sent as a message: no held call takes it meanwhile. */
  sending: boolean
  arrived: number
  /** The message it was sent as: the same words again when it is retried. */
  message?: { text: string; full: boolean; sessionId: string }
  /** A line was held back for it, whose answer named the message (holdBack). */
  named?: true
}

/** A line of the phone's own, and whether the session heard of it. */
type Fallback = FallbackLine & {
  at: string
  /** "sending": in a message on its way, with this turn. */
  told: "no" | "yes" | { sending: string }
}

/**
 * The session's last compaction PCP knows of, and the call's rules, which it
 * is given again once for it (compaction.ts).
 */
type Compacted = {
  sessionId: string
  seq: number | null
  at: string | null
  rules: string
  /** As a fallback's: "sending" in a message on its way, with this turn. */
  told: "no" | "yes" | { sending: string }
}

/** A line that was not said, and what was to be shown with it. */
type KeptLine = { input: SayInput; content: ShownContent | null }

/**
 * What the session wrote without having read the owner's newest words. It was
 * told so and is to make one answer of both; should it say nothing, these are
 * said after all (keptLineMs). Its next line takes their place.
 */
type Kept = {
  lines: KeptLine[]
  at: number
  /** The newest turn it was handed with them. */
  through: number
  /** A listen told it, so it knows even if the two calls went out together. */
  told: boolean
  timer: ReturnType<typeof setTimeout>
}

/** A session of the owner's, at the server (its id in PCP) that runs it. */
export type SessionRef = { sessionId: string; provider: string | null }

/**
 * A session the call is about to go to (session-join.ts, sessions.ts). It is
 * told `speakerId`, a voice id of its own, so that the one before it cannot
 * go on speaking, whatever tokens the two have. Kept until it is there: a
 * request made again after the owner's yes is the same to the letter.
 */
export type Leg = {
  /** What was asked for: the same again is the same leg. */
  key: string
  speakerId: string
  provider: string
  /** Null for one that is only starting. */
  sessionId: string | null
  /** The session was there before the call: it is not the call's to delete. */
  guest: boolean
  /** The last words of the call so far, where the phone asked for that. */
  handover: SaidLine[]
  task: SessionTaskInput | null
  /** The last compaction from before the call, which needs no rules. */
  compacted?: { seq: number | null; at: string | null } | null
  /** On its way now: another cannot take its place. */
  busy: boolean
  /** The permission request it waits on. */
  asked: string | null
}

/**
 * What PCP knows of what the session does, for a phone that has to say
 * something in its place: whether it is at work, the last status it gave,
 * and the tools it called through PCP lately, newest first.
 */
export type Activity = {
  working: boolean
  status: { text: string; at: string } | null
  /** `server` null: one of PCP's own tools. */
  tools: Array<{ server: string | null; tool: string; at: string }>
  /** What it was waiting on goes on in the background, while it works. */
  background: boolean
  at: string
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
  release(by: ReleasedBy): void
}

/** Why a held call answers. */
type ReleasedBy =
  | "turn"
  | "ended"
  | "superseded"
  | "timeout"
  /** The owner took the call to another session. */
  | "moved"
  /** The client went away: nobody would read what it is handed. */
  | "aborted"
  /** The session's token no longer works. */
  | "revoked"
  /** PCP stops, to be started again: what was said waits with the phone. */
  | "restarting"

/**
 * A plain chat on the call (chat.ts): PCP itself is its session, so it takes
 * each turn at once and holds no call.
 */
export type ChatSeat = {
  id: string
  record: ChatRecord
  /** It waits for the owner's next words, as a held listen would. */
  listening: boolean
  /** Ends what the model is at. */
  run: AbortController | null
  /** What is still to be written of it, in order. */
  saved: Promise<unknown>
}

export type Channel = {
  vaultId: string
  voiceId: string
  epoch: string
  deviceTokenId: string
  /** The voice id its session speaks with: the phone's own, or a leg's. */
  speakerId: string
  speakerTokenId: string | null
  /** The client conversation it last came from, where PCP can tell. */
  speakerSession: string | null
  /** The session handle it last passed, as an asker: holds over a reconnect. */
  speakerHandle: Asker
  attached: boolean
  seq: number
  ring: Array<{ seq: number; at: number; event: string; data: unknown }>
  says: Map<string, SayEntry>
  /** The app said that it can show links and text (`show`). */
  canShow: boolean
  /** What was shown lately, for a snapshot: the phone knows it by its id. */
  shows: Array<{ show: Show; expiresAt: number }>
  /** Where each session of the call is shown, by its id, as its service said. */
  pages: Map<string, string>
  inbox: Map<string, TurnEntry>
  /** Turns that reached the session, by id (bounded). */
  delivered: Map<string, number>
  deliveredThrough: number
  /** Turns on their way in, before they are in the inbox (noteComing). */
  coming: Set<Promise<void>>
  /**
   * Turns that went to the session since its last line and that change what
   * it would say, when, and whether it went as a message.
   */
  fresh: Map<string, { turn: KeptTurn; asMessage: boolean; at: number }>
  kept: Kept | null
  /** Kept lines that were said after all, which it was not told yet. */
  saidLate: Array<{ entry: SayEntry; text: string }>
  /**
   * The newest turn, whose answer and its first sound are timed (measure.ts):
   * since when, and the line that answers it once there is one.
   */
  measuring: { n: number; since: number; sayId: string | null } | null
  /** How many lines the session has said (speak, ask). */
  lines: number
  /** The last words sent to it as a message (background.ts). */
  unheard: object | null
  /**
   * When a turn last went to the session as a message that it may not have
   * read: it reads none while a call of its own is held. Null once it spoke
   * after it, or a listen said so.
   */
  unreadSince: number | null
  /** The session has words of the owner's and has said nothing since. */
  replyDue: boolean
  /** The last turn that asked for a reply, and the last the phone covered. */
  replyDueTurn: number
  coveredTurn: number
  fallbacks: Fallback[]
  /**
   * The turn messages that reached the session: which one, how many short
   * ones since one said how to answer, and whether it spoke after the last.
   */
  messaged: { sessionId: string; short: number; answered: boolean } | null
  /** The session of the call, once PCP knows it, and which server runs it. */
  sessionId: string | null
  provider: string | null
  /** It was there before the call (Leg), and whether it knows it is on it. */
  guest: boolean
  joined: boolean
  next: Leg | null
  /** What the call moved away from: voice ids, sessions, their tokens. */
  left: {
    ids: Set<string>
    sessions: Set<string>
    tokens: Set<string>
    /** Those of them PCP can tell apart by what their client sent. */
    askers: Set<string>
  }
  /** Every session of the call that was there before it. */
  guests: Set<string>
  /** Guests the call left that did not hear of it (session-join.ts). */
  farewells: Array<SessionRef & { speakerId: string }>
  /** The last things said, by either: only for a handover. */
  said: SaidLine[]
  /** The language the owner speaks, as their last turn had it. */
  lang: "en" | "nl"
  /** What its first message was written from; null when PCP forgot it. */
  task: SessionTaskInput | null
  compacted: Compacted | null
  /**
   * Its status said that it was idle, and it got and did nothing since that
   * PCP knows of: its context cannot have been compacted unseen.
   */
  settled: boolean
  /** When its status was last read or asked for (sessions.ts). */
  statusReadAt: number
  /** The look a turn waits for: one that arrives meanwhile stays behind it. */
  statusCheck: Promise<void> | null
  activity: Activity
  held: Held | null
  /** The chat the call is at, in place of a session. */
  chat: ChatSeat | null
  /** Each start of a chat, as `starts` has a session's. */
  chatStarts: Map<string, Promise<unknown>>
  call: CallState
  stream: StreamSink | null
  /**
   * The phone had this call open before PCP knew of it (it restarted): what
   * its session still waits on the owner for is yet to be shown there.
   */
  cameBack: boolean
  approvals: Map<string, ApprovalEntry>
  /** What the sessions facade keeps of each start (sessions.ts). */
  starts: Map<string, unknown>
  /** The owner deleted it: a start still under way ends with nothing. */
  deleted?: boolean
  /** Nobody waits for that start any more: it puts its session away itself. */
  removeLate?: boolean
  lastUsed: number
  arrivals: number
}

const MAX_REMEMBERED_TURNS = 500
const MAX_REMEMBERED_SAYS = 100

type State = {
  channels: Map<string, Channel>
  /** The conversations the owner deleted, oldest first (bounded). */
  deleted: Set<string>
  /** The requests each phone was sent, oldest first (bounded). */
  sent: Set<string>
}

const STATE = Symbol.for("pcp.voice-channels")

function state(): State {
  const holder = globalThis as unknown as { [STATE]?: State }
  holder[STATE] ??= { channels: new Map(), deleted: new Set(), sent: new Set() }
  return holder[STATE]
}

/** Tests: forget every channel, and the lines that wait to be said on one. */
export function forgetChannels(): void {
  for (const channel of state().channels.values()) dropKept(channel)
  delete (globalThis as unknown as { [STATE]?: State })[STATE]
}

const keyOf = (vaultId: string, voiceId: string) => `${vaultId}\n${voiceId}`

/** Adds the newest, and drops the oldest over `max`. */
function remember(set: Set<string>, key: string, max: number): void {
  set.delete(key)
  set.add(key)
  for (const old of set) {
    if (set.size <= max) break
    set.delete(old)
  }
}

/** Ends what has run out: says, approvals, idle channels. */
export function sweep(now = Date.now()): void {
  const { channels } = state()

  for (const [key, channel] of channels) {
    expireSays(channel, now)
    expireApprovals(channel, now)
    channel.shows = channel.shows.filter((each) => each.expiresAt > now)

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

const idleActivity = (): Activity => ({
  working: false,
  status: null,
  tools: [],
  background: false,
  at: new Date().toISOString(),
})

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
    speakerId: voiceId,
    speakerTokenId: null,
    speakerSession: null,
    speakerHandle: null,
    attached: false,
    seq: 0,
    ring: [],
    says: new Map(),
    canShow: false,
    pages: new Map(),
    shows: [],
    inbox: new Map(),
    delivered: new Map(),
    deliveredThrough: 0,
    coming: new Set(),
    fresh: new Map(),
    kept: null,
    saidLate: [],
    lines: 0,
    measuring: null,
    unheard: null,
    unreadSince: null,
    replyDue: false,
    replyDueTurn: 0,
    coveredTurn: 0,
    fallbacks: [],
    messaged: null,
    sessionId: null,
    provider: null,
    guest: false,
    joined: false,
    next: null,
    left: {
      ids: new Set(),
      sessions: new Set(),
      tokens: new Set(),
      askers: new Set(),
    },
    guests: new Set(),
    farewells: [],
    said: [],
    starts: new Map(),
    lang: "en",
    task: null,
    compacted: null,
    settled: false,
    statusReadAt: 0,
    statusCheck: null,
    activity: idleActivity(),
    held: null,
    chat: null,
    chatStarts: new Map(),
    call: "live",
    stream: null,
    cameBack: false,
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
    if (state().deleted.has(keyOf(vaultId, voiceId))) {
      throw new VoiceError("not_found", "That voice conversation was deleted.")
    }

    if (!make) {
      throw new VoiceError("not_found", "No such voice conversation is open.")
    }

    channel = create(vaultId, voiceId, tokenId)
  }

  channel.lastUsed = Date.now()
  return channel
}

/** The refusal of a session that the call went away from. */
const moved = () =>
  new VoiceError(
    "conflict",
    "The owner took this call to another session, so nothing more was said or heard here. Go on with your work and write as text again; do not call speak, listen or ask with this voice id any more.",
  )

/** After a wait: whether the call is still the one that session speaks in. */
export function stillSpeaker(channel: Channel, speakerId: string): void {
  if (channel.speakerId !== speakerId) throw moved()
}

/**
 * The session's side: any token of the vault that names the voice id its
 * session was given, pinned to the first one that does. A session that
 * speaks before PCP heard that its message arrived is on the call then.
 */
export function speakerChannel(
  vaultId: string,
  tokenId: string,
  voiceId: string,
  session: string | null = null,
  handle: Asker = null,
): Channel {
  sweep()
  const all = channelsOf(vaultId)
  const coming = all.find(({ next }) => next?.speakerId === voiceId)
  if (coming) moveCall(coming, coming.next!)
  const channel = all.find((each) => each.speakerId === voiceId)

  if (!channel) {
    if (all.some(({ left }) => left.ids.has(voiceId))) throw moved()

    throw new VoiceError(
      "not_found",
      "No call with that voice id is open on the owner's phone (the call may be over, or PCP restarted). If it is still on, their next words reach you as a message that says how to answer.",
    )
  }

  if (channel.speakerTokenId && channel.speakerTokenId !== tokenId) {
    throw new VoiceError(
      "forbidden",
      "This voice id belongs to another assistant's conversation.",
    )
  }

  channel.speakerTokenId = tokenId
  channel.speakerSession = session
  // Left out once, it is still the same session's: the voice id says so.
  channel.speakerHandle = handle ?? channel.speakerHandle
  channel.attached = true
  channel.settled = false
  channel.lastUsed = Date.now()

  return channel
}

// ---- From one session to another ---------------------------------------------

/** What was said last, for a handover: memory only, bounded. */
function noteSaid(channel: Channel, by: SaidLine["by"], text: string): void {
  if (!text) return
  channel.said = [
    ...channel.said,
    { by, text: [...text].slice(0, MAX_HANDOVER_CHARS).join("") },
  ].slice(-MAX_HANDOVER_LINES)
}

/** The call ends for its session: a guest that waits on nothing is told. */
function leaveSession(channel: Channel): void {
  if (!channel.guest) return

  if (channel.joined && channel.sessionId && !channel.held) {
    channel.farewells.push({
      sessionId: channel.sessionId,
      provider: channel.provider,
      speakerId: channel.speakerId,
    })
  }

  // Should the owner go on with it, their words say how to answer again.
  channel.joined = false
  channel.messaged = null
}

/**
 * The call goes to this session: at its first word, or once its message
 * arrived, whichever is first. The session before it keeps running, off the
 * call, and its requests to the owner stay on the phone. Words the owner said
 * that no session has yet go to the new one.
 */
export function moveCall(channel: Channel, leg: Leg): void {
  if (channel.chat && channel.chat.id !== leg.sessionId) leaveChat(channel)

  if (channel.speakerId !== leg.speakerId) {
    const { left } = channel
    leaveSession(channel)
    channel.held?.release("moved")
    interruptSays(channel)
    forgetLines(channel)
    left.ids.add(channel.speakerId)
    left.ids.delete(leg.speakerId)
    if (channel.sessionId) left.sessions.add(channel.sessionId)
    if (channel.speakerTokenId) left.tokens.add(channel.speakerTokenId)
    for (const asker of speakerAskers(channel)) {
      if (asker) left.askers.add(asker)
    }

    channel.speakerId = leg.speakerId
    channel.speakerTokenId = null
    channel.speakerSession = null
    channel.speakerHandle = null
    // A session that is there takes messages; a new one says when it is.
    channel.attached = leg.guest
    channel.sessionId = null
    channel.messaged = null
    channel.unreadSince = null
    channel.replyDue = false
    channel.settled = false
    channel.statusReadAt = 0
    channel.statusCheck = null
    channel.task = leg.task
    channel.compacted =
      leg.compacted && leg.sessionId
        ? {
            ...leg.compacted,
            sessionId: leg.sessionId,
            rules: "",
            told: "yes",
          }
        : null
    channel.activity = idleActivity()
    channel.stream?.send("activity", channel.activity)
  }

  channel.provider = leg.provider
  channel.guest = leg.guest
  channel.joined = true

  if (leg.sessionId) {
    channel.sessionId = leg.sessionId
    channel.left.sessions.delete(leg.sessionId)
    if (leg.guest) channel.guests.add(leg.sessionId)
  }
}

/** The model stops, and nothing more of its answer is said. */
export function stopChat(channel: Channel): void {
  const { chat } = channel
  chat?.run?.abort()
  if (chat) chat.run = null
}

/** Whether a chat waits for the owner, as a held listen says of a session. */
export function chatListens(
  channel: Channel,
  chat: ChatSeat,
  listening: boolean,
): void {
  if (channel.chat !== chat || chat.listening === listening) return
  chat.listening = listening
  emit(channel, "listen_state", { held: listening })
}

/** The call is at a session, or another chat, now: it goes on there. */
export function leaveChat(channel: Channel): void {
  const { chat } = channel
  if (!chat) return
  stopChat(channel)
  chatListens(channel, chat, false)
  channel.chat = null
}

/** The chat has the turn: the phone need not keep it any longer. */
export function chatTook(
  channel: Channel,
  turnId: string,
  turn: KeptTurn,
): void {
  markDelivered(channel, turnId, turn)
  channel.fresh.delete(turnId)
  noteThrough(channel)
}

/** Where the owner opens a session, once its service said so. */
export function notePage(
  channel: Channel,
  sessionId: string | null,
  url: string | null | undefined,
): void {
  if (sessionId && url) channel.pages.set(sessionId, url)
}

/** The page of the session the call is at; null when PCP does not know it. */
export const pageOf = ({ sessionId, pages }: Channel): string | null =>
  (sessionId && pages.get(sessionId)) || null

/** The guests to tell that the call left them, each once. */
export const takeFarewells = (channel: Channel): Channel["farewells"] =>
  channel.farewells.splice(0)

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

  if (lastEventId && !lastEventId.startsWith(`${channel.epoch}:`)) {
    channel.cameBack = true
  }

  const replay = replayFrom(channel, lastEventId)
  channel.stream = sink
  channel.lastUsed = Date.now()
  const waiting = new Map(
    pendingDeviceCalls(channel.vaultId, channel.deviceTokenId).map((call) => [
      call.call_id,
      call,
    ]),
  )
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
    listen_held: channel.held !== null || channel.chat?.listening === true,
    token_expires_at: extra.tokenExpiresAt,
    share_keys: extra.shareKeys,
    activity: channel.activity,
  })

  if (replay) {
    for (const each of replay) {
      if (each.event !== "tool_call") {
        sink.send(each.event, each.data, eventId(channel, each.seq))
        continue
      }

      // A call given up while the phone was away must not run now: its
      // caller was told so. One that still waits has less time left.
      const { call_id: callId } = each.data as DeviceToolCall
      const call = waiting.get(callId)

      if (call) {
        waiting.delete(callId)
        sink.send(each.event, call, eventId(channel, each.seq))
      }
    }

    // Sent before what this stream missed, or over another conversation's:
    // the phone knows a call it has by its id.
    for (const call of waiting.values()) sink.send("tool_call", call)
  } else {
    sink.send(
      "snapshot",
      {
        says: waitingSays(channel).map((entry) => entry.say),
        ...(channel.canShow
          ? {
              shows: channel.shows
                .filter((each) => each.expiresAt > Date.now())
                .map((each) => each.show),
            }
          : {}),
        tool_calls: [...waiting.values()],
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

// ---- What the session does --------------------------------------------------

/**
 * The state of the moment, not something that happened: it is not replayed
 * (a stream's `hello` has it as it is then) and takes no event id.
 */
function noteActivity(
  channel: Channel,
  change: Partial<Omit<Activity, "at">>,
): void {
  if (channel.call === "ended") return
  if (
    change.status === undefined &&
    change.tools === undefined &&
    change.background === undefined &&
    change.working === channel.activity.working
  ) {
    return
  }

  const next = { ...channel.activity, ...change }
  channel.activity = {
    ...next,
    background: next.background && next.working,
    at: new Date().toISOString(),
  }
  channel.stream?.send("activity", channel.activity)
}

/** It waits for the owner now, or goes on with something as it listens. */
export const noteWorking = (channel: Channel, working: boolean): void =>
  noteActivity(channel, { working })

/** What it waited on was moved to the background, where it goes on. */
export const noteBackground = (channel: Channel): void =>
  noteActivity(channel, { working: true, background: true })

/**
 * A tool call of a session's starts (gateway.ts), by name only: for the
 * conversations pinned to its token, and of those the ones its client
 * conversation speaks in. The owner's chats share a token, so where their
 * client is the same too PCP cannot tell them apart.
 */
export function noteToolCall(
  vaultId: string,
  tokenId: string,
  session: string | null,
  { server, tool }: { server: string | null; tool: string },
): void {
  for (const channel of channelsOf(vaultId)) {
    if (
      channel.speakerTokenId !== tokenId ||
      channel.speakerSession !== session
    ) {
      continue
    }

    channel.settled = false
    const named = {
      server: server === null ? null : cleanSpoken(server),
      tool: cleanSpoken(tool),
    }
    noteActivity(channel, {
      working: true,
      tools: [
        { ...named, at: new Date().toISOString() },
        ...channel.activity.tools.filter(
          (each) => each.server !== named.server || each.tool !== named.tool,
        ),
      ].slice(0, MAX_ACTIVITY_TOOLS),
    })
  }
}

// ---- The phone's own lines ---------------------------------------------------

/**
 * The phone said a line itself, since the session had not spoken in time.
 * The session hears of it with whatever it gets next (takeFallbackNote, or
 * the next turn's message); nothing is released or sent for it. The owner
 * heard something, so no line is due for that turn any more. Posted again,
 * it changes nothing.
 */
export function noteFallback(channel: Channel, body: FallbackBody): void {
  channel.lastUsed = Date.now()
  const text = cleanSpoken(body.text)

  if (!text || channel.call === "ended" || saidBefore(channel, text, body.at)) {
    return
  }

  channel.fallbacks = [
    ...channel.fallbacks,
    {
      text,
      at: body.at,
      reason: body.reason ?? "assistant_silent",
      waitedMs: body.waited_ms,
      reached: ![...channel.inbox.values()].some(
        ({ turn }) => turn.n <= body.turn && wantsReply(turn),
      ),
      told: "no" as const,
    },
  ].slice(-MAX_KEPT_FALLBACKS)
  channel.coveredTurn = Math.max(channel.coveredTurn, body.turn)
  if (channel.replyDueTurn <= channel.coveredTurn) channel.replyDue = false
}

const saidBefore = (channel: Channel, text: string, at: string): boolean =>
  channel.fallbacks.some((each) => each.text === text && each.at === at)

/**
 * The same, as the app reports it: in a turn's `local`, most often of a turn
 * without words that is there only for that. Its words are told apart, with
 * why, so what is returned is the turn's other lines.
 */
function takeFallbacks(channel: Channel, body: TurnBody): TurnBody["local"] {
  for (const { text, at, fallback } of body.local) {
    if (!fallback) continue
    noteFallback(channel, {
      text,
      at,
      // With words or files of the owner's, it was said before them.
      turn: body.heard === "" && !body.files?.length ? body.n : body.n - 1,
      waited_ms: fallback.waited_ms,
      reason: fallback.reason,
    })
  }

  return body.local.filter(
    ({ text, at }) => !saidBefore(channel, cleanSpoken(text), at),
  )
}

const untold = (channel: Channel): Fallback[] =>
  channel.fallbacks.filter((each) => each.told === "no")

/**
 * What the session has not heard of the phone's own lines, and of its own
 * that were said late, once.
 */
export function takeFallbackNote(channel: Channel): string | null {
  const lines = untold(channel)
  const late = channel.saidLate.splice(0)

  for (const line of lines) line.told = "yes"
  const notes = [
    ...(late.length > 0 ? [saidLateNote(late.map(({ text }) => text))] : []),
    ...(lines.length > 0 ? [fallbackNote(lines)] : []),
  ]
  return notes.length > 0 ? notes.join(" ") : null
}

/** The note a message carried reached the session with it, or did not. */
function settleFallbacks(
  channel: Channel,
  turnId: string,
  told: "yes" | "no",
): void {
  for (const line of channel.fallbacks) {
    if (typeof line.told === "object" && line.told.sending === turnId) {
      line.told = told
    }
  }
}

// ---- The rules, after a compaction ------------------------------------------

/** The session's context was compacted: its rules are due, once. */
export function noteCompacted(
  channel: Channel,
  compacted: Omit<Compacted, "told">,
): void {
  channel.compacted = { ...compacted, told: "no" }
}

const rulesDue = ({ compacted }: Channel, sessionId: string | null) =>
  compacted?.told === "no" && compacted.sessionId === sessionId
    ? compacted
    : null

/** The call's rules where they are due, for an answer that is read. */
export function takeRules(channel: Channel): string | null {
  const due = rulesDue(channel, channel.sessionId)
  if (!due) return null

  due.told = "yes"
  return due.rules
}

/** The rules a message carried reached the session with it, or did not. */
function settleRules(
  { compacted }: Channel,
  turnId: string,
  told: "yes" | "no",
): void {
  if (
    typeof compacted?.told === "object" &&
    compacted.told.sending === turnId
  ) {
    compacted.told = told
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

/** Stops what is being said, and takes back what waits to be. */
export function interruptSays(channel: Channel): void {
  const dropped = waitingSays(channel)
  if (dropped.length === 0) return

  emit(channel, "say_cancel", {
    say_ids: dropped.map((entry) => entry.say.say_id),
    reason: "interrupt",
  })
  for (const entry of dropped) endSay(entry, "interrupted")
}

/** Makes a line of it, which then only has to be sent. */
function lineUp(
  channel: Channel,
  say: Say,
): { entry: SayEntry | null; queued: number } {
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
      sentAt: Date.now(),
      expiresAt: Date.now() + SAY_TTL_MS,
      waiters: new Set(),
    }
    keepSay(channel, entry)
    noteSaid(channel, "session", say.text)
  }

  return { entry, queued: ahead.length }
}

/**
 * Something to say, or a status: kept for a phone that is away (SAY_TTL_MS). A
 * line with no text only shows, and waits for nothing.
 */
export function speak(
  channel: Channel,
  input: SayInput,
  /** More of the same answer comes: it is at work still (chat.ts). */
  more = false,
): Spoken {
  const say: Say = {
    say_id: newSayId(),
    at: new Date().toISOString(),
    ...input,
  }

  if (channel.call === "ended") {
    return { sayId: say.say_id, delivered: false, queued: 0, entry: null }
  }

  if (input.interrupt) interruptSays(channel)

  const { entry, queued } = lineUp(channel, say)

  if (entry) {
    channel.lines++
    // A status is only shown: the owner still heard nothing.
    channel.replyDue = false
    if (channel.messaged) channel.messaged.answered = true
    if (
      channel.unreadSince !== null &&
      Date.now() - channel.unreadSince >=
        tunedNow(channel.vaultId).messageReadMs
    ) {
      channel.unreadSince = null
    }
  }

  // A line with no more to come is the answer: what follows says otherwise.
  const status = say.status ? { text: say.status, at: say.at } : null
  noteActivity(channel, {
    working:
      say.kind === "speak" && (more || status !== null || say.working === true),
    ...(status ? { status } : {}),
  })
  emit(channel, "say", say)

  return {
    sayId: say.say_id,
    delivered: channel.stream !== null,
    queued,
    entry,
  }
}

// ---- Lines written before the owner's newest words --------------------------

/**
 * A turn is on its way in: a line of the session's waits to see it, since
 * what PCP asks first (checkCompaction) can take a moment. Returns what to
 * call once it was posted.
 */
export function noteComing(channel: Channel, body: TurnBody): () => void {
  const files = body.files?.map(({ name }) => ({ name }))
  if (!changesAnswer(keptTurn(body, () => null, files))) return () => {}

  let arrived = () => {}
  const coming = new Promise<void>((resolve) => {
    arrived = resolve
  })
  channel.coming.add(coming)

  return () => {
    channel.coming.delete(coming)
    arrived()
  }
}

/** Until the turns that are on their way in are here. */
export async function turnsArrived(channel: Channel): Promise<void> {
  await Promise.all(channel.coming)
}

/**
 * The turns the session cannot have read when it wrote a line. `seen` is the
 * newest it says it read. Without that, one in the inbox is unread, and so is
 * one that only just went, as a message (messageReadMs) or in the
 * answer of a call made together with this one (calledTogetherMs).
 */
function unreadTurns(channel: Channel, seen: number | null): Unread[] {
  const inbox = [...channel.inbox].filter(
    ([, { turn, message, sending, named }]) =>
      changesAnswer(turn) &&
      !named &&
      // On its way to a session the call has left: none of this one's.
      !(sending && message?.sessionId !== channel.sessionId) &&
      !(message && seen !== null && seen >= turn.n),
  )
  const now = Date.now()
  const justSent =
    channel.unreadSince !== null &&
    now - channel.unreadSince < tunedNow(channel.vaultId).messageReadMs
  const fresh = [...channel.fresh].filter(([, { turn, asMessage, at }]) =>
    seen !== null
      ? turn.n > seen
      : asMessage
        ? justSent
        : now - at < tunedNow(channel.vaultId).calledTogetherMs,
  )

  return [
    ...inbox.map(([id, { turn, sending }]) => ({
      id,
      n: turn.n,
      turn,
      by: sending ? ("message" as const) : null,
    })),
    ...fresh.map(([id, { turn, asMessage }]) => ({
      id,
      n: turn.n,
      turn,
      by: asMessage ? ("message" as const) : ("answer" as const),
    })),
  ]
}

/** How an unread turn went to the session; null for one that still waits. */
export type Unread = {
  id: string
  n: number
  turn: KeptTurn
  by: "message" | "answer" | null
}

/**
 * The turns a line was written without, for a model to say whether it still
 * fits (line-check.ts). Null where that is no question for it: nothing was
 * said, or not in words alone.
 */
export function wordsBefore(
  channel: Channel,
  seen: number | null,
): Unread[] | null {
  if (channel.call === "ended") return null
  const unread = unreadTurns(channel, seen)
  return unread.length > 0 && unread.every(({ turn }) => isOnlyWords(turn))
    ? unread
    : null
}

const isOnlyWords = (turn: KeptTurn): boolean =>
  turn.heard !== "" &&
  !turn.option &&
  !turn.answer_to &&
  !turn.go_ahead &&
  !turn.files &&
  !turn.changes_something

/** What the owner had said before these turns: what a waiting line answers. */
export const ownerAskedBefore = (
  channel: Channel,
  turns: KeptTurn[],
): string | null =>
  channel.said.findLast(
    ({ by, text }) =>
      by === "owner" && !turns.some(({ heard }) => heard.startsWith(text)),
  )?.text ?? null

/** A line is being asked about: those written after it wait their turn. */
export async function whileChecking<T>(
  channel: Channel,
  work: () => Promise<T>,
): Promise<T> {
  const checking = work()
  const settled = checking.then(
    () => {},
    () => {},
  )
  channel.coming.add(settled)
  try {
    return await checking
  } finally {
    channel.coming.delete(settled)
  }
}

/** What came of it, for the log of the call that the phone keeps. */
export function noteLineCheck(
  channel: Channel,
  check: {
    turn: number
    outcome: string
    certainty: number | null
    bar: number | null
    ms: number
    was: string
    now: string | null
  },
): void {
  emit(channel, "line_check", { ...check, at: new Date().toISOString() })
}

/** Where a turn that was unread a moment ago is now. */
function whereNow(channel: Channel, was: Unread): Unread {
  const waiting = channel.inbox.get(was.id)
  if (waiting) return { ...was, by: waiting.sending ? "message" : null }
  const fresh = channel.fresh.get(was.id)
  if (fresh) return { ...was, by: fresh.asMessage ? "message" : "answer" }
  return { ...was, by: was.by ?? "answer" }
}

/** Hands the session what it had not read: the words, or where they went. */
function handOver(
  channel: Channel,
  unread: Unread[],
  since = 0,
): HandedOver & { sending: boolean } {
  const went = (by: Unread["by"]) =>
    unread
      .filter((each) => each.by === by)
      .map(({ n }) => n)
      .sort((a, b) => a - b)
  const messages = went("message")
  const answered = went("answer")
  const turns = takeTurns(channel).map((each) => each.turn)
  const sending = [...channel.inbox.values()].filter((each) => each.sending)

  for (const entry of sending) {
    if (messages.includes(entry.turn.n)) entry.named = true
  }
  channel.fresh.clear()
  // A message it has yet to read keeps a listen from holding (takeUnread).
  if (unread.length > 0 && messages.length === 0) {
    channel.unreadSince = null
    channel.unheard = null
  }

  return {
    turns,
    messages,
    answered,
    through: Math.max(
      since,
      ...turns.map(({ n }) => n),
      ...messages,
      ...answered,
    ),
    sending: sending.length > 0,
  }
}

/** A line goes: it takes the place of any that waited for it. */
function takePlace(channel: Channel): void {
  dropKept(channel)
  channel.fresh.clear()

  // Said late but not begun: this one takes its place too.
  const late = channel.saidLate.filter(({ entry }) => entry.state === "waiting")
  if (late.length > 0) {
    takeBack(
      channel,
      late.map(({ entry }) => entry),
    )
  }
}

/** The owner heard an answer after these words: no line is due for them. */
function coverTurn(channel: Channel, n: number): void {
  channel.coveredTurn = Math.max(channel.coveredTurn, n)
  if (channel.replyDueTurn <= channel.coveredTurn) channel.replyDue = false
}

/**
 * A line that still fits what the owner said since it was written: it may go,
 * and the session gets their words with that. Null when they said more while
 * it was being asked about, which nobody checked it against.
 */
export function passLine(
  channel: Channel,
  checked: Unread[],
  seen: number | null,
): HandedOver | null {
  const known = new Set(checked.map(({ id }) => id))
  if (unreadTurns(channel, seen).some(({ id }) => !known.has(id))) return null

  takePlace(channel)
  const { sending: _sending, ...handed } = handOver(
    channel,
    checked.map((each) => whereNow(channel, each)),
  )
  coverTurn(channel, handed.through)
  return handed
}

/**
 * Whether a line is not to be said, since the owner said more than the
 * session had read when it wrote it. It then gets those words, or hears which
 * message or other answer has them, so that each turn's words reach it once.
 * The line is kept for when it says nothing. Null: the line may go, and takes the
 * place of one that was kept. Each turn holds back only what was written
 * before the session got it, so a session is never held up twice by one.
 */
export function holdBack(
  channel: Channel,
  line: KeptLine,
  seen: number | null = null,
  /** A model was asked about it: after which turns, and if they change it. */
  {
    checked = [],
    changed = false,
  }: { checked?: Unread[]; changed?: boolean } = {},
): HandedOver | null {
  if (channel.call === "ended") return null

  const { kept } = channel
  const now = unreadTurns(channel, seen)
  const unread = [
    ...now,
    ...checked
      .filter(({ id }) => !now.some((each) => each.id === id))
      .map((each) => whereNow(channel, each)),
  ]
  // Written together with the one that was just held back.
  const together =
    kept !== null &&
    Date.now() - kept.at < tunedNow(channel.vaultId).messageReadMs &&
    !(seen !== null && seen >= kept.through)

  if (unread.length === 0 && !together) {
    takePlace(channel)
    return null
  }

  const { sending, ...handed } = handOver(channel, unread, kept?.through)
  // One that is wrong by now is not said after all either.
  keep(channel, changed ? [] : [line], { through: handed.through, together })
  // Called together with this one: its answer would keep the session from it.
  // While a message is on its way, that it went (or did not) ends the listen.
  if (channel.held?.kind === "listen" && !sending) {
    channel.held.release("turn")
  }

  return handed
}

/** Keeps lines for when the session says nothing (sayKept). */
function keep(
  channel: Channel,
  lines: KeptLine[],
  { through, together }: { through: number; together: boolean },
): void {
  const { kept } = channel
  // What it is about to do is of the moment; an answer is not lost to it.
  const answers = lines.filter(({ input }) => !input.working)

  if (kept) clearTimeout(kept.timer)
  const timer = setTimeout(
    () => sayKept(channel),
    tunedNow(channel.vaultId).keptLineMs,
  )
  timer.unref()

  channel.kept = {
    lines:
      together || answers.length === 0
        ? [...(kept?.lines ?? []), ...answers].slice(-MAX_WAITING_SAYS)
        : answers,
    at: together && kept ? kept.at : Date.now(),
    through,
    told: false,
    timer,
  }
}

function dropKept(channel: Channel): void {
  if (!channel.kept) return
  clearTimeout(channel.kept.timer)
  channel.kept = null
}

/** The session, or the call, is another: nothing of its lines goes on. */
function forgetLines(channel: Channel): void {
  dropKept(channel)
  channel.fresh.clear()
  channel.saidLate = []
}

/**
 * Nothing came in their place, so the owner hears them as they were. It is
 * no line of the session's: that still owes them a reply.
 */
export function sayKept(channel: Channel): void {
  const { kept } = channel
  if (!kept) return

  dropKept(channel)
  if (channel.call === "ended") return

  for (const { input, content } of kept.lines) {
    if (waitingSays(channel).length >= MAX_WAITING_SAYS) return
    const say: Say = {
      say_id: newSayId(),
      at: new Date().toISOString(),
      ...input,
      status: null,
      interrupt: false,
    }
    const { entry } = lineUp(channel, say)
    emit(channel, "say", say)
    if (content) show(channel, content, say.say_id)
    channel.saidLate.push({ entry: entry!, text: say.text })
  }
}

/** Lines that were sent and are not to be begun any more. */
function takeBack(channel: Channel, entries: SayEntry[]): void {
  emit(channel, "say_cancel", {
    say_ids: entries.map((entry) => entry.say.say_id),
    reason: "interrupt",
  })
  for (const entry of entries) endSay(entry, "interrupted")
  channel.saidLate = channel.saidLate.filter(
    ({ entry }) => !entries.includes(entry),
  )
}

/**
 * Lines the owner had not begun to hear when they spoke, which are taken back
 * so that the first thing they hear next answers them; the turn tells the
 * session. Some were on their way to the phone as the turn was on its way
 * here: it had none to hold when they spoke. Those are kept for when the
 * session says nothing. Others the phone holds, and would say first
 * (stillSays): those only the session says again. One that began, or that the
 * phone tells of in another way, is left to it. `checked`: what a model found
 * they come to after these words (line-check.ts): said all the same, or wrong
 * by now and not kept.
 */
function takeBackCrossed(
  channel: Channel,
  turn: KeptTurn,
  checked: CheckedLines | null,
): void {
  const { held, crossed, back } = crossedBy(channel, turn)
  if (back.length === 0) return

  // What the model was asked about is still all there, and not begun.
  const verdict =
    checked?.sayIds.every((id) => back.some(({ say }) => say.say_id === id)) &&
    checked.verdict.outcome !== "unsure"
      ? checked.verdict
      : null
  const asked = back.filter(
    ({ say }) => verdict && checked!.sayIds.includes(say.say_id),
  )
  const fits = verdict !== null && verdict.outcome !== "dropped"
  const lost = fits ? back.filter((entry) => !asked.includes(entry)) : back

  for (const entry of back) entry.crossed = true
  takeBack(channel, back)
  if (lost.length > 0) {
    turn.not_said = lost.map(({ say }) => firstWords(say.text))
  }
  if (held.length > 0) {
    turn.local = withoutStillSaid(
      turn,
      held.map(({ say }) => say.text),
    )
  }

  // Sent anew, as the phone takes an older one for no answer to the turn.
  if (fits) {
    const text = "text" in verdict ? verdict.text : null
    const inputs = asked.map(({ say }) => withoutId(say))
    for (const input of text ? [{ ...inputs.at(-1)!, text }] : inputs) {
      const say: Say = {
        say_id: newSayId(),
        at: new Date().toISOString(),
        ...input,
        status: null,
        interrupt: false,
        knows_turn: turn.n,
      }
      lineUp(channel, say)
      emit(channel, "say", say)
    }
    turn.still_said = text
      ? [{ text, how: verdict.outcome }]
      : inputs.map((input) => ({ text: firstWords(input.text), how: "kept" }))
    coverTurn(channel, turn.n)
  }

  const kept = crossed.filter((entry) => !asked.includes(entry))
  if (kept.length === 0) return

  keep(
    channel,
    // What came with them is on the screen already.
    kept.map(({ say }) => ({ input: withoutId(say), content: null })),
    { through: turn.n, together: true },
  )
}

/** The lines a turn on its way in takes back that a model can say more of. */
export function crossingLines(channel: Channel, turn: KeptTurn): Say[] {
  if (channel.call === "ended" || !isOnlyWords(turn)) return []
  return crossedBy(channel, turn)
    .back.map(({ say }) => say)
    .filter(({ kind, working }) => kind === "speak" && !working)
}

function crossedBy(channel: Channel, turn: KeptTurn) {
  if (!changesAnswer(turn)) return { held: [], crossed: [], back: [] }

  const now = Date.now()
  const waiting = waitingSays(channel).filter(
    ({ state, say }) => state === "waiting" && turn.answer_to !== say.say_id,
  )
  const held = waiting.filter(({ say }) => stillSays(turn, say.text))
  const crossed = waiting.filter(
    ({ sentAt, say }) =>
      now - sentAt < tunedNow(channel.vaultId).crossedLineMs &&
      !tellsOfLine(turn, say.text),
  )
  const back = waiting.filter(
    (entry) => held.includes(entry) || crossed.includes(entry),
  )
  return { held, crossed, back }
}

function withoutId(say: Say): SayInput {
  const { say_id: _id, at: _at, ...input } = say
  return input
}

/**
 * A listen of a session whose line was held back, before it said another:
 * "tell" where it may have been called together with that line, so that it
 * answers at once. When it knows and listens all the same, it leaves the line
 * as it is, which is said now. While a message of the owner's is on its way
 * to it, the listen waits for that as ever.
 */
export function listensAfterHeld(channel: Channel): "tell" | null {
  const { kept, inbox } = channel
  if (!kept || [...inbox.values()].some((entry) => entry.sending)) return null

  if (!kept.told) return "tell"
  if (unreadTurns(channel, null).length === 0) sayKept(channel)
  return null
}

/** An answer that is read told the session that its line was not said. */
export function noteKeptTold(channel: Channel): void {
  if (channel.kept) channel.kept.told = true
}

/**
 * Something to look at. It is no line: it waits for nothing, no interruption
 * takes it back, and the owner heard nothing, so a reply stays due. Only for
 * an app that said it can show it, since an older one would drop it unseen.
 */
export function show(
  channel: Channel,
  content: ShownContent,
  sayId: string | null,
): Shown {
  if (!channel.canShow || channel.call === "ended") return "no"

  const shown: Show = {
    show_id: newShowId(),
    say_id: sayId,
    ...content,
    at: new Date().toISOString(),
  }
  channel.shows = [
    ...channel.shows,
    { show: shown, expiresAt: Date.now() + SAY_TTL_MS },
  ].slice(-MAX_KEPT_SHOWS)
  emit(channel, "show", shown)

  return channel.stream ? "yes" : "later"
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

export function optionLabel(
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

function markDelivered(
  channel: Channel,
  turnId: string,
  turn: KeptTurn,
  asMessage = false,
): void {
  channel.inbox.delete(turnId)
  channel.delivered.set(turnId, turn.n)
  if (changesAnswer(turn)) {
    channel.fresh.set(turnId, { turn, asMessage, at: Date.now() })
  }

  for (const id of channel.fresh.keys()) {
    if (channel.fresh.size <= MAX_INBOX_TURNS) break
    channel.fresh.delete(id)
  }

  noteSaid(channel, "owner", turn.heard || (turn.option?.label ?? ""))

  if (wantsReply(turn)) {
    channel.replyDueTurn = Math.max(channel.replyDueTurn, turn.n)
    if (turn.n > channel.coveredTurn) channel.replyDue = true
    noteWorking(channel, true)
  }

  for (const id of channel.delivered.keys()) {
    if (channel.delivered.size <= MAX_REMEMBERED_TURNS) break
    channel.delivered.delete(id)
  }
}

/**
 * The turns that wait, oldest first, now the session's: never one on its way
 * to it as a message, which it would then have twice.
 */
export function takeTurns(channel: Channel): TurnEntry[] {
  const taken = [...channel.inbox.entries()]
    .filter(([, entry]) => !entry.sending)
    .sort(([, a], [, b]) => a.turn.n - b.turn.n)

  for (const [id, entry] of taken) {
    settleFallbacks(channel, id, "no")
    settleRules(channel, id, "no")
    markDelivered(channel, id, entry.turn)
  }
  if (taken.length > 0) noteThrough(channel)

  return taken.map(([, entry]) => entry)
}

/**
 * Whether a message must say how to answer: the first one a session gets
 * (PCP may have restarted, or its first message may be an older one), one
 * after a short one it did not speak after, and one every so often.
 */
function needsFull({ messaged }: Channel, sessionId: string): boolean {
  return (
    messaged === null ||
    messaged.sessionId !== sessionId ||
    messaged.short >= MAX_SHORT_TURN_MESSAGES ||
    (messaged.short > 0 && !messaged.answered)
  )
}

/** A message reached the session: what the next one may leave out. */
function noteMessaged(channel: Channel, entry: TurnEntry): void {
  if (!entry.message) return
  const { full, sessionId } = entry.message

  channel.messaged = {
    sessionId,
    short: full ? 0 : (channel.messaged?.short ?? 0) + 1,
    answered: wantsReply(entry.turn)
      ? false
      : (channel.messaged?.answered ?? true),
  }
}

/** A turn posted for a session the call left since is for the one it is at. */
const isLate = (channel: Channel, sessionId: string | null): boolean =>
  sessionId !== null && channel.left.sessions.has(sessionId)

/** Which session a turn is for, and the language it is in. */
export function noteTurnOf(
  channel: Channel,
  {
    session_id,
    provider,
    lang,
  }: Pick<TurnBody, "session_id" | "provider" | "lang">,
): void {
  if (session_id !== null && !isLate(channel, session_id)) {
    // Another session than PCP knew, at a server the phone does not name:
    // the default one, as for an app that knows of one.
    const other = channel.sessionId !== null && channel.sessionId !== session_id
    if (provider || other) channel.provider = provider ?? null
    channel.sessionId = session_id
  }
  channel.lang = lang.toLowerCase().startsWith("nl") ? "nl" : "en"
}

/**
 * One turn of the owner's, routed (contract 5.4): to a held call, else kept
 * (a turn the phone answered itself, or one before the session is there),
 * else to be sent to the session, which the caller does and then says how
 * it went (turnSent, turnNotSent). A turn id seen before changes nothing,
 * except one that could not be sent and is posted again. A turn that only
 * reports what the phone said in the session's place ends no held call.
 * `files`: what the owner sent along with it, looked up (files.ts).
 */
export function postTurn(
  channel: Channel,
  body: TurnBody,
  files: TurnFile[] = [],
  checked: CheckedLines | null = null,
  /** Told of a turn that is new, once its lines are taken back. */
  taken?: (turn: KeptTurn) => void,
): PostedTurn {
  channel.lastUsed = Date.now()
  const interrupted = body.interrupted
  noteTurnOf(channel, body)
  const late = isLate(channel, body.session_id)
  const sessionId = late ? channel.sessionId : body.session_id

  if (channel.delivered.has(body.turn_id)) {
    return { route: "duplicate" }
  }

  const known = channel.inbox.get(body.turn_id)

  if (known?.sending) {
    return { route: "duplicate" }
  }

  const local = takeFallbacks(channel, body)
  const turn = keptTurn(
    { ...body, local },
    (say, option) => optionLabel(channel, say, option),
    files,
  )

  if (
    !known &&
    local.length < body.local.length &&
    local.length === 0 &&
    body.handled_locally &&
    !turn.heard &&
    !turn.interrupted &&
    !turn.option &&
    !turn.files
  ) {
    markDelivered(channel, body.turn_id, turn)
    noteThrough(channel)
    return { route: "inbox" }
  }

  const asMessage =
    !body.handled_locally &&
    sessionId !== null &&
    ((body.session_attached && !late) || channel.attached)

  // A turn that goes to the session now is what makes it empty a full
  // inbox (small talk the phone answered itself): it has room of its own.
  if (
    !known &&
    channel.inbox.size >= MAX_INBOX_TURNS * (asMessage || channel.held ? 2 : 1)
  ) {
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
    turn,
    sending: false,
    arrived: ++channel.arrivals,
  }
  channel.inbox.set(body.turn_id, entry)
  if (!known) {
    takeBackCrossed(channel, turn, checked)
    taken?.(turn)
  }

  if (channel.held) {
    channel.held.release("turn")
    return { route: "listen" }
  }

  if (asMessage) {
    entry.sending = true

    // Kept, since a retry with other words would count as another message.
    if (entry.message?.sessionId !== sessionId) {
      const lines = untold(channel)
      for (const line of lines) line.told = { sending: body.turn_id }
      const due = rulesDue(channel, sessionId)
      if (due) due.told = { sending: body.turn_id }
      const full = due !== null || needsFull(channel, sessionId)
      entry.message = {
        text: turnMessage(channel.speakerId, entry.turn, {
          note: lines.length > 0 ? fallbackNote(lines) : null,
          full,
          rules: due?.rules,
        }),
        full,
        sessionId,
      }
    }

    return {
      route: "message",
      sessionId,
      message: entry.message.text,
    }
  }

  return known ? { route: "duplicate" } : { route: "inbox" }
}

/**
 * The message with the turn went to the session, which reads it once it is
 * in no call: a listen that opened meanwhile answers now. False when the turn
 * is not waiting any more.
 */
export function turnSent(channel: Channel, turnId: string): boolean {
  const entry = channel.inbox.get(turnId)

  if (entry) {
    channel.settled = false
    settleFallbacks(channel, turnId, "yes")
    settleRules(channel, turnId, "yes")
    noteMessaged(channel, entry)
    const here = entry.message?.sessionId === channel.sessionId
    if (here) channel.joined = true
    markDelivered(channel, turnId, entry.turn, true)
    // It holds no line back: it did already, or went to another session.
    if (entry.named || !here) channel.fresh.delete(turnId)
    noteThrough(channel)

    if (here) {
      channel.unreadSince = Date.now()
      if (channel.held?.kind === "listen") channel.held.release("turn")
    }
  }

  return entry !== undefined
}

/**
 * Whether words of the owner's wait for the session as a message, for a
 * listen that answers with it. Said once: a session that read them and keeps
 * quiet, as it may be asked to, can listen again.
 */
export function takeUnread(channel: Channel): boolean {
  if (channel.unreadSince === null) return false

  channel.unreadSince = null
  // It is not listening after all: it has something to answer.
  if (channel.replyDue) noteWorking(channel, true)
  return true
}

/** It did not: the turn waits again. */
export function turnNotSent(channel: Channel, turnId: string): void {
  const entry = channel.inbox.get(turnId)

  if (entry) {
    entry.sending = false
    delete entry.named
    channel.held?.release("turn")
  }
}

// ---- The held call ----------------------------------------------------------

export type Waited = {
  /** Why the call answers. */
  by: ReleasedBy
  turns: TurnEntry[]
}

/**
 * Holds the session's call until a turn arrives, the call ends, a newer one
 * takes over, `ms` pass or the client goes away. A newer call releases this
 * one with no turns, and a client that went away takes none: they wait for
 * the next call. A listen also answers, with no turns, for words that went as
 * a message (takeUnread); while one is being sent it waits to hear whether it
 * went, and takes the turn if it did not.
 *
 * `live` says whether the session's token still works, asked before any
 * turn is taken: turns handed to a call that may not answer them would be
 * marked delivered and lost. The call stays held meanwhile, so a turn that
 * arrives then is its too.
 */
export function hold(
  channel: Channel,
  {
    kind,
    askId = null,
    ms,
    signal,
    live,
  }: {
    kind: "listen" | "ask"
    askId?: string | null
    ms: number
    signal?: AbortSignal
    live?: () => Promise<boolean>
  },
): Promise<Waited> {
  channel.held?.release("superseded")

  if (signal?.aborted) {
    return Promise.resolve({ by: "aborted", turns: [] })
  }

  return new Promise((resolve) => {
    const held: Held = {
      kind,
      askId,
      release(by) {
        if (channel.held !== held) return

        if (
          by === "superseded" ||
          by === "moved" ||
          by === "aborted" ||
          by === "revoked" ||
          by === "restarting"
        ) {
          settle(by, false)
        } else if (!live) {
          settle(by, true)
        } else if (!checking) {
          checking = true
          void live().then(
            (works) => settle(works ? by : "revoked", works),
            () => settle("aborted", false),
          )
        }
      },
    }
    let checking = false
    const settle = (by: ReleasedBy, take: boolean) => {
      if (channel.held !== held) return
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      channel.held = null
      channel.lastUsed = Date.now()
      const turns = take ? takeTurns(channel) : []
      emit(channel, "listen_state", { held: false })
      resolve({ by, turns })
    }
    const onAbort = () => held.release("aborted")
    const timer = setTimeout(() => held.release("timeout"), ms)

    channel.held = held
    signal?.addEventListener("abort", onAbort, { once: true })
    emit(channel, "listen_state", { held: true })

    // Turns the call this one took over from had not taken yet, or a message
    // this one keeps the session from reading. An ask holds on: they came
    // before its question.
    if (
      kind === "listen" &&
      (channel.unreadSince !== null ||
        [...channel.inbox.values()].some((entry) => !entry.sending))
    ) {
      held.release("turn")
    }
  })
}

// ---- The call's state -------------------------------------------------------

export function setCallState(channel: Channel, next: CallState): void {
  channel.call = next
  channel.lastUsed = Date.now()

  if (next !== "ended") return

  leaveSession(channel)
  forgetLines(channel)
  stopChat(channel)
  if (channel.chat) chatListens(channel, channel.chat, true)
  for (const entry of waitingSays(channel)) endSay(entry, "interrupted")
  channel.held?.release("ended")

  // An older conversation that ends late leaves the calls of the one the
  // phone is in now.
  if (
    channel.stream ||
    !channelsOf(channel.vaultId).some(
      (each) => each.deviceTokenId === channel.deviceTokenId && each.stream,
    )
  ) {
    cancelDeviceCalls(channel.vaultId, channel.deviceTokenId)
  }
}

/**
 * A token was revoked or deleted (api-tokens.ts): a phone's conversations
 * end and are forgotten with all they hold, and a session's held call
 * answers at once, with nothing. The pin stays: no other token takes the
 * place of a revoked one.
 */
export function endTokenChannels(tokenIds: string[]): void {
  const ended = new Set(tokenIds)
  const { channels } = state()

  for (const [key, channel] of channels) {
    if (ended.has(channel.deviceTokenId)) {
      drop(key, channel, "revoked")
    } else if (channel.speakerTokenId && ended.has(channel.speakerTokenId)) {
      channel.held?.release("revoked")
    }
  }
}

/** The vault was deleted or replaced: nothing of its conversations stays. */
export function endVaultChannels(vaultId: string): void {
  for (const [key, channel] of state().channels) {
    if (channel.vaultId === vaultId) drop(key, channel, "revoked")
  }
}

/**
 * PCP stops (restart.ts): each session's held call answers, and each phone is
 * told before its stream ends, so that it can say so and wait. Nothing here
 * ends a call: the phone opens it again once PCP is back.
 */
export function endForRestart(): void {
  for (const channel of state().channels.values()) {
    channel.held?.release("restarting")
    // What it was asked is asked again as the phone comes back.
    stopChat(channel)

    for (const { waiters } of channel.says.values()) {
      for (const wake of [...waiters]) wake()
    }

    const { stream } = channel
    channel.stream = null

    if (stream) {
      stream.send("bye", { reason: "shutdown" })
      // PCP exits once nothing is open, so the word gets a moment to leave.
      setTimeout(() => stream.close(), BYE_FLUSH_MS)
    }
  }
}

/** Whether PCP knows that voice id of a session's, also as one it left. */
export const knowsSpeaker = (vaultId: string, voiceId: string): boolean =>
  channelsOf(vaultId).some(
    ({ speakerId, next, left }) =>
      speakerId === voiceId ||
      next?.speakerId === voiceId ||
      left.ids.has(voiceId),
  )

/**
 * The owner deleted the conversation, from any of their phones: a call that
 * is on ends, all the channel holds goes, and its id opens nothing again (a
 * late request of the phone's would else make it anew). Returns the channel
 * as it was named, and the requests of its session shown on it, for what is
 * kept elsewhere (delete.ts); null when none was open.
 */
export function deleteChannel(
  vaultId: string,
  voiceId: string,
): {
  channel: Channel
  shown: Array<{ id: string; tokenId: string }>
} | null {
  const key = keyOf(vaultId, voiceId)
  const channel = find(vaultId, voiceId)

  remember(state().deleted, key, MAX_REMEMBERED_DELETED)

  if (!channel) return null

  const shown = [...channel.approvals.values()]
    .filter((each) => !each.own)
    .map(({ approval, tokenId }) => ({ id: approval.request_id, tokenId }))

  // Before the held call answers: it is handed no words of a deleted call.
  channel.deleted = true
  channel.inbox.clear()
  drop(key, channel, "deleted")
  channel.approvals.clear()
  channel.says.clear()
  channel.shows = []
  channel.delivered.clear()
  channel.ring = []
  channel.replyDue = false
  channel.fallbacks = []
  channel.messaged = null
  channel.task = null
  channel.compacted = null
  channel.said = []
  channel.activity = idleActivity()

  return { channel, shown }
}

/** Whether a conversation that is still open shows this session's request. */
export const shownElsewhere = (vaultId: string, requestId: string): boolean =>
  channelsOf(vaultId).some(
    ({ approvals }) => approvals.get(requestId)?.own === false,
  )

function drop(
  key: string,
  channel: Channel,
  reason: "revoked" | "deleted",
): void {
  state().channels.delete(key)
  const { stream } = channel
  channel.stream = null

  if (stream) {
    stream.send("bye", { reason })
    stream.close()
  }

  setCallState(channel, "ended")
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
 * session's, or one's the call left, which works on; the phone's own is only
 * remembered, to say when it ends. One another conversation on the same token
 * asked is not this call's, and one that may be another session's says so.
 */
export function noteApproval(
  vaultId: string,
  tokenId: string,
  asked: Omit<Approval, "asker">,
  expiresAt: number,
  /** All PCP knows the session that asked by: its handle, its connection. */
  askedBy: Asker[] = [],
): void {
  for (const channel of channelsOf(vaultId)) {
    const asker = approvalAsker(channel, tokenId, askedBy)
    const speaker = asker !== null

    if (!speaker && channel.deviceTokenId !== tokenId) continue
    const approval = shownApproval(asked, asker ?? "session")

    if (speaker) {
      remember(
        state().sent,
        sentKey(vaultId, channel.deviceTokenId, approval.request_id),
        MAX_REMEMBERED_SENT,
      )
    }

    const known = channel.approvals.get(approval.request_id)

    if (known) {
      // Asked again, or added to: it may wait longer now.
      known.expiresAt = expiresAt

      // A change folded into it may ask something else (a deletion, say):
      // the phone never goes on saying what was asked before.
      if (!sameAsked(known.approval, approval)) {
        if (known.approval.revision !== approval.revision) {
          known.revisedAt = Date.now()
        }
        known.approval = { ...approval, at: known.approval.at }
        if (!known.own) emit(channel, "approval", known.approval)
      }

      continue
    }

    channel.approvals.set(approval.request_id, {
      approval,
      revisedAt: Date.now(),
      expiresAt,
      own: !speaker,
      tokenId,
    })
    if (speaker) emit(channel, "approval", approval)
  }
}

const sentKey = (vaultId: string, deviceTokenId: string, requestId: string) =>
  `${vaultId}\n${deviceTokenId}\n${requestId}`

/**
 * Whether this phone was sent that request as an `approval`, also once it is
 * over or its conversation is: what it may decline (decline.ts).
 */
export const sentToPhone = (
  vaultId: string,
  deviceTokenId: string,
  requestId: string,
): boolean => state().sent.has(sentKey(vaultId, deviceTokenId, requestId))

/**
 * A waiting request as this phone was last sent it, and when; null for one
 * it was not sent, one of its own, or one that is over (knock.ts).
 */
export function approvalOnPhone(
  vaultId: string,
  deviceTokenId: string,
  requestId: string,
): { approval: Approval; revisedAt: number } | null {
  for (const channel of channelsOf(vaultId)) {
    const entry = channel.approvals.get(requestId)

    if (
      entry &&
      !entry.own &&
      channel.deviceTokenId === deviceTokenId &&
      entry.expiresAt > Date.now()
    ) {
      return entry
    }
  }

  return null
}

/** What PCP knows the session on the call by. */
const speakerAskers = ({ speakerHandle, speakerSession }: Channel): Asker[] => [
  speakerHandle,
  askerOf(speakerSession),
]

/** Who asked, as this call sees it; null when it is none of its sessions. */
function approvalAsker(
  channel: Channel,
  tokenId: string,
  askedBy: Asker[],
): ApprovalAsker | null {
  const { speakerTokenId, left } = channel

  const wasLeft = askedBy.some((by) => by !== null && left.askers.has(by))

  if (speakerTokenId !== tokenId) {
    if (!left.tokens.has(tokenId)) return null
    // The session the call went to may share the token, and not speak yet.
    return speakerTokenId || wasLeft ? "another" : "unknown"
  }

  switch (whoseOfAny(speakerAskers(channel), askedBy)) {
    case "own":
      return "session"
    case "apart":
      return "another"
    case "unknown":
      return "unknown"
    case "other":
      return wasLeft ? "another" : null
  }
}

/**
 * Another session's goes without details: the phone would word those as the
 * call's own, and without them it says the label.
 */
function shownApproval(
  { details, helper, ...asked }: Omit<Approval, "asker">,
  asker: ApprovalAsker,
): Approval {
  const lead = {
    session: "",
    another: "Another session: ",
    unknown: "Maybe another session: ",
  }[asker]

  return {
    ...asked,
    label: linkLabel(`${lead}${asked.label}`),
    ...(details && asker !== "another" ? { details } : {}),
    ...(helper && asker === "session" ? { helper } : {}),
    asker,
  }
}

const sameAsked = (a: Approval, b: Approval): boolean =>
  a.asker === b.asker &&
  a.helper === b.helper &&
  a.label === b.label &&
  a.why === b.why &&
  a.knock === b.knock &&
  a.revision === b.revision &&
  JSON.stringify(a.facts) === JSON.stringify(b.facts) &&
  JSON.stringify(a.details) === JSON.stringify(b.details)

export function noteApprovalEnded(
  vaultId: string,
  requestId: string,
  outcome: RequestOutcome,
): void {
  for (const channel of channelsOf(vaultId)) {
    const entry = channel.approvals.get(requestId)

    if (entry) {
      channel.approvals.delete(requestId)
      emit(channel, "approval_done", approvalDone(entry, outcome))
    }
  }
}

const approvalDone = (
  { approval, own }: ApprovalEntry,
  outcome: RequestOutcome,
) => ({
  request_id: approval.request_id,
  outcome,
  ...(own ? {} : { asker: approval.asker }),
})

function expireApprovals(channel: Channel, now: number): void {
  for (const [id, entry] of channel.approvals) {
    if (entry.expiresAt <= now) {
      channel.approvals.delete(id)
      emit(channel, "approval_done", approvalDone(entry, "expired"))
    }
  }
}
