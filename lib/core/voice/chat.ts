import { checkRateLimit } from "@kaperkunde/security"

import type { VaultContext } from "../context"
import { keyedHash } from "../crypto"
import { PcpError } from "../errors"
import { appendRequestLog, VOICE_CHAT_LOG_TOOL } from "../request-log"
import { chatGatewayAccess } from "../upstream"
import {
  type Channel,
  channelsOf,
  chatListens,
  type ChatSeat,
  chatTook,
  deviceChannel,
  emit,
  interruptSays,
  leaveChat,
  moveCall,
  noteTurnOf,
  noteWorking,
  optionLabel,
  type ReportedState,
  show,
  speak,
  stopChat,
  waitingSays,
} from "./channel"
import { askModel, ChatFailure, type ChatFailureCode } from "./chat-client"
import { type ChatGateway, requireChatGateway } from "./chat-config"
import { budgetFor, chatMessages, tokensOf } from "./chat-context"
import { isChat } from "./chat-kinds"
import { contextOf } from "./chat-models"
import {
  addChat,
  chatIdOf,
  type ChatRecord,
  type ChatSay,
  deleteAllChats,
  deleteChats,
  markCurrentChat,
  readChat,
  saveChat,
} from "./chat-store"
import { chatTarget } from "./chat-target"
import {
  type Piece,
  plainWords,
  sayable,
  sentences,
  withoutThinking,
} from "./chat-text"
import type { VoiceScope } from "./device-token"
import { VoiceError, voiceSetupNeeded } from "./errors"
import { voiceIdFrom } from "./ids"
import {
  CHAT_RESUME_MS,
  CHAT_RETRY_MS,
  CHAT_STARTS,
  MAX_CHAT_ANSWER_CHARS,
  MAX_CHAT_RETRY_AFTER_MS,
  MAX_SAY_CHARS,
  MAX_SHOW_CHARS,
  MAX_SHOW_LINKS,
} from "./limits"
import type { Joined } from "./session-join"
import { goTo, legFor, type StartAnswer } from "./sessions"
import type { ShownLink } from "./show"
import { cleanShown } from "./turn-text"
import { keptTurn, type KeptTurn, type TurnBody } from "./turns"

/**
 * A plain chat on a voice call: the owner talks with a model of a gateway
 * they set up (chat-config.ts), and PCP itself is the session. It takes each
 * turn, asks the model with the owner's key, and says the answer over the
 * channel as it is written. The model gets no tools, memories, files or
 * anything else of PCP's: only what was said in this chat.
 *
 * A chat is kept, encrypted, until its conversation is deleted
 * (chat-store.ts). The model later sees of an answer only what the owner
 * heard, and a failure is always told to the phone, never left as silence.
 */

// ---- Starting, and coming back ------------------------------------------------

export type ChatStart = {
  voiceId: string
  provider: string
  model: string | null
  prompt: string | null
  lang: "en" | "nl"
  canShow?: boolean
  firstLine?: boolean
  switchId: string | null
  wantsHandover?: boolean
}

async function readyGateway(
  scope: VoiceScope,
  id: string,
): Promise<ChatGateway> {
  const gateway = await requireChatGateway(scope.ctx, id)
  const { problem } = await chatTarget(scope.ctx, gateway)
  if (problem)
    throw voiceSetupNeeded(scope.publicUrl, `${gateway.name}: ${problem}`)
  return gateway
}

/**
 * Starts a chat, once per voice id and per switch, also where PCP restarted
 * in between (its id says so). The model is asked nothing yet.
 */
export function startChat(
  scope: VoiceScope,
  input: ChatStart,
): Promise<StartAnswer> {
  const channel = deviceChannel(scope.vaultId, scope.tokenId, input.voiceId)
  if (input.canShow) channel.canShow = true
  const key = input.switchId ?? ""
  const before = channel.chatStarts.get(key) as Promise<StartAnswer> | undefined
  if (before) return before

  const start = begin(scope, channel, input)
  channel.chatStarts.set(key, start)
  start.catch(() => channel.chatStarts.delete(key))
  return start
}

async function begin(
  scope: VoiceScope,
  channel: Channel,
  input: ChatStart,
): Promise<StartAnswer> {
  const { ctx } = scope
  const gateway = await readyGateway(scope, input.provider)
  const id = chatIdOf(ctx, input.voiceId, input.switchId)
  let record = (await readChat(ctx, input.voiceId, id))?.record

  if (!record) {
    const model = input.model ?? gateway.defaultModel

    if (!model) {
      throw new VoiceError(
        "validation",
        `Choose a model of ${gateway.name}, or set one under Settings → Voice.`,
        { field: "model" },
      )
    }
    if (!checkRateLimit(`voice-chat:${scope.tokenId}`, CHAT_STARTS).allowed) {
      throw new VoiceError("paced", "That is a lot of new chats; wait.", {
        retry_after_ms: 10 * 60_000,
      })
    }

    record = {
      gateway: gateway.id,
      model,
      prompt: input.prompt?.trim() || null,
      firstLine: input.firstLine === true,
      lang: input.lang,
      taken: [],
      due: null,
      entries: input.wantsHandover ? saidBefore(channel, 0) : [],
    }
    await addChat(ctx, input.voiceId, id, record)
  }

  await goThere(scope, channel, id, record)
  return {
    provider: record.gateway,
    session_id: id,
    routine_id: null,
    url: null,
    title: record.model,
    connectors: [],
    note: null,
  }
}

/** The last lines of the call so far, for a chat it goes on in. */
const saidBefore = (channel: Channel, n: number): ChatRecord["entries"] =>
  channel.said.map(({ by, text }) =>
    by === "owner"
      ? { by: "owner", id: "", n, text }
      : { by: "model", n, says: [{ id: "", text, heard: null }] },
  )

/** What names the chat as the one that speaks: no session has it. */
const speakerOf = (ctx: VaultContext, id: string) =>
  voiceIdFrom(keyedHash(ctx.dek, "pcp voice chat speaker", id))

/** Takes the call to the chat, as to a session (sessions.ts). */
async function goThere(
  scope: VoiceScope,
  channel: Channel,
  id: string,
  record: ChatRecord,
): Promise<void> {
  const leg = await legFor(scope, channel, `chat\n${id}`, () => ({
    speakerId: speakerOf(scope.ctx, id),
    provider: record.gateway,
    sessionId: null,
    guest: false,
    handover: [],
    task: null,
  }))
  await goTo(
    channel,
    leg,
    () => markCurrentChat(scope.ctx, channel.voiceId, id),
    () => id,
  )

  if (channel.deleted) {
    await deleteChats(scope.ctx, channel.voiceId)
    throw new VoiceError("not_found", "That voice conversation was deleted.")
  }

  const chat = takeSeat(channel, id, record)
  chatListens(channel, chat, true)
  await takeWaiting(scope, channel, chat)
}

/** The chat is on the call: what it took before is known to the phone. */
function takeSeat(channel: Channel, id: string, record: ChatRecord): ChatSeat {
  if (channel.chat?.id === id) return channel.chat

  channel.chat = {
    id,
    record,
    listening: false,
    run: null,
    saved: Promise.resolve(),
  }
  channel.attached = true
  for (const [turnId, n] of record.taken) {
    channel.delivered.set(turnId, n)
    channel.deliveredThrough = Math.max(channel.deliveredThrough, n)
  }
  return channel.chat
}

/** What the owner said before the chat was there. */
async function takeWaiting(
  scope: VoiceScope,
  channel: Channel,
  chat: ChatSeat,
): Promise<void> {
  const waiting = [...channel.inbox]
    .filter(([, { sending }]) => !sending)
    .sort(([, a], [, b]) => a.turn.n - b.turn.n)
  for (const [id, { turn }] of waiting)
    await take(scope, channel, chat, id, turn)
}

/** A call goes back to a chat of this conversation. */
export async function joinChat(
  scope: VoiceScope,
  input: {
    voiceId: string
    sessionId: string
    canShow?: boolean
    firstLine?: boolean
    wantsHandover: boolean
  },
): Promise<Joined> {
  const channel = deviceChannel(scope.vaultId, scope.tokenId, input.voiceId)
  if (input.canShow) channel.canShow = true
  const kept = await readChat(scope.ctx, input.voiceId, input.sessionId)
  if (!kept) throw gone()
  const here = channel.chat?.id === kept.id ? channel.chat : null
  const record = here?.record ?? kept.record

  if (!here) {
    await readyGateway(scope, record.gateway)
    record.firstLine = input.firstLine === true
    if (input.wantsHandover) {
      record.entries.push(...saidBefore(channel, lastOf(record)))
    }
    await goThere(scope, channel, kept.id, record)
  }

  return {
    provider: record.gateway,
    session_id: kept.id,
    title: record.model,
    state: "waiting",
    note: null,
  }
}

const gone = () =>
  new VoiceError("not_found", "PCP does not have this chat any more.")

const lastOf = (record: ChatRecord): number =>
  Math.max(0, ...record.entries.map(({ n }) => n))

/**
 * As a phone's stream opens: a conversation that was at a chat when PCP
 * stopped is at it again, so that `hello` says what is so. Returns what to do
 * once the stream is there: a turn that was not answered yet is, if it is
 * recent. It never keeps the stream from opening.
 */
export async function resumeChat(
  scope: VoiceScope,
  channel: Channel,
): Promise<() => void> {
  const nothing = () => {}
  if (channel.chat || channel.sessionId) return nothing

  try {
    const kept = await readChat(scope.ctx, channel.voiceId)
    if (!kept || channel.chat || channel.sessionId) return nothing
    const { id, record } = kept
    sitDown(scope.ctx, channel, id, record)
    const chat = channel.chat!
    const { due } = record
    const recent = due !== null && Date.now() - due < CHAT_RESUME_MS
    chat.listening = !recent
    if (!recent) return nothing

    return () => {
      if (channel.chat !== chat || chat.run || chat.listening) return
      const last = record.entries.at(-1)
      if (last?.by === "owner") {
        void answer(scope, channel, chat)
      } else {
        // Some of the answer was said already; the rest is lost.
        giveUp(channel, "upstream")
        rest(scope.ctx, channel, chat)
      }
    }
  } catch (error) {
    console.error("[voice] a chat could not be read back", error)
    return nothing
  }
}

/** On the call at once, with nothing said of it. */
function sitDown(
  ctx: VaultContext,
  channel: Channel,
  id: string,
  record: ChatRecord,
): ChatSeat {
  moveCall(channel, {
    key: "",
    speakerId: speakerOf(ctx, id),
    provider: record.gateway,
    sessionId: id,
    guest: false,
    handover: [],
    task: null,
    busy: false,
    asked: null,
  })
  return takeSeat(channel, id, record)
}

// ---- A turn -------------------------------------------------------------------

/**
 * A turn of the owner's where the conversation is at a chat; null where it is
 * at a session, which then gets it as ever. The answer comes by itself: this
 * waits only until the turn is kept.
 */
export async function chatTurn(
  scope: VoiceScope,
  channel: Channel,
  body: TurnBody,
): Promise<{ route: "message" | "duplicate" } | null> {
  const { ctx } = scope
  const named =
    body.session_id !== null && !channel.left.sessions.has(body.session_id)
      ? body.session_id
      : null
  const at = named ?? channel.sessionId

  if (!isChat(at)) {
    // PCP restarted since the call went from the chat to a session.
    if (named && channel.chat) {
      await leaving(ctx, channel, async () => leaveChat(channel))
    }
    return null
  }

  let { chat } = channel

  if (chat?.id !== at) {
    const kept = await readChat(ctx, channel.voiceId, at)
    if (!kept) throw gone()
    await leaving(ctx, channel, async () => {
      chat = sitDown(ctx, channel, kept.id, kept.record)
      chat.listening = true
    })
    await markCurrentChat(ctx, channel.voiceId, at)
  }

  channel.lastUsed = Date.now()
  noteTurnOf(channel, {
    ...body,
    session_id: at,
    provider: chat!.record.gateway,
  })
  const turn = keptTurn(body, (say, option) =>
    optionLabel(channel, say, option),
  )

  return {
    route: (await take(scope, channel, chat!, body.turn_id, turn, body))
      ? "message"
      : "duplicate",
  }
}

const GO_AHEAD = { en: "Go ahead.", nl: "Ga door." }

/** What the owner says to the model; "" for what is no question to it. */
function wordsOf(channel: Channel, turn: KeptTurn): string {
  if (turn.handled_locally) return ""
  return (
    turn.heard ||
    turn.option?.label ||
    (turn.go_ahead ? GO_AHEAD[channel.lang] : "")
  )
}

async function take(
  scope: VoiceScope,
  channel: Channel,
  chat: ChatSeat,
  turnId: string,
  turn: KeptTurn,
  body: Partial<Pick<TurnBody, "interrupted" | "edits">> = {},
): Promise<boolean> {
  const { record } = chat
  if (
    channel.delivered.has(turnId) ||
    record.taken.some(([id]) => id === turnId)
  ) {
    return false
  }

  const text = wordsOf(channel, turn)
  const before = { ...record }

  // Their words, or a stop, end the answer; news of the phone's does not.
  if (text || body.interrupted || body.edits) {
    stopChat(channel)
    noteHeard(channel, chat, body.interrupted ?? null)
    interruptSays(channel)
    record.due = null
  }
  if (body.edits) {
    const from = body.edits
    record.entries = record.entries.filter(({ n }) => n < from)
  }
  if (text) {
    record.lang = channel.lang
    record.due = Date.now()
    const entries = [...record.entries]
    // One that was overtaken on its way goes where it was said.
    const after = entries.findIndex(
      (entry) => entry.by === "owner" && entry.n > turn.n,
    )
    entries.splice(after === -1 ? entries.length : after, 0, {
      by: "owner",
      id: turnId,
      n: turn.n,
      text,
    })
    record.entries = entries
  }
  record.taken = [...record.taken, [turnId, turn.n]]

  try {
    if (!(await save(scope.ctx, chat))) throw gone()
  } catch (error) {
    // The phone sends it again.
    record.taken = record.taken.filter(([id]) => id !== turnId)
    record.entries = record.entries.filter(
      (entry) => entry.by !== "owner" || entry.id !== turnId,
    )
    record.due = before.due
    chatListens(channel, chat, true)
    throw error
  }

  chatTook(channel, turnId, turn)
  if (channel.chat !== chat) return true

  if (text && channel.call !== "ended") {
    void answer(scope, channel, chat)
  } else if (!chat.run) {
    rest(scope.ctx, channel, chat)
  }
  return true
}

/** Written one after the other; false where the chat was deleted. */
function save(ctx: VaultContext, chat: ChatSeat): Promise<boolean> {
  const saving = chat.saved.then(() => saveChat(ctx, chat.id, chat.record))
  chat.saved = saving.catch(() => {})
  return saving
}

const saveLater = (ctx: VaultContext, chat: ChatSeat): void => {
  save(ctx, chat).catch((error) =>
    console.error("[voice] a chat could not be saved", error),
  )
}

/** Nothing more comes of this turn: it is the owner's again. */
function rest(ctx: VaultContext, channel: Channel, chat: ChatSeat): void {
  if (chat.record.due !== null) {
    chat.record.due = null
    saveLater(ctx, chat)
  }
  noteWorking(channel, false)
  chatListens(channel, chat, true)
}

// ---- What the owner heard --------------------------------------------------------

const count = (text: string) => [...text].length

/** The lines of a chat of which PCP does not know yet how far they were heard. */
const unsettled = ({ record }: ChatSeat): ChatSay[] =>
  record.entries.flatMap((entry) =>
    entry.by === "model"
      ? entry.says.filter(({ heard }) => heard === null)
      : [],
  )

/**
 * The owner spoke, or the call ended: what had not begun is not heard any
 * more. Of the line they spoke over the turn says how far it came; another
 * that began was heard out, unless the phone says otherwise yet.
 */
function noteHeard(
  channel: Channel,
  chat: ChatSeat,
  interrupted: TurnBody["interrupted"],
): void {
  for (const say of unsettled(chat)) {
    const entry = channel.says.get(say.id)
    if (interrupted?.say_id === say.id) {
      say.heard = Math.min(count(interrupted.spoken), count(say.text))
    } else if (entry?.state === "finished") {
      say.heard = count(say.text)
    } else if (
      interrupted?.dropped.includes(say.id) ||
      entry?.state === "waiting" ||
      entry?.state === "interrupted"
    ) {
      say.heard = 0
    }
  }
}

/** The phone's playback report of a line (contract 5.3). True: it is a chat's. */
export function chatReport(
  ctx: VaultContext,
  channel: Channel,
  sayId: string,
  state: ReportedState,
  chars: number,
): boolean {
  const { chat } = channel
  const say = chat?.record.entries
    .flatMap((entry) => (entry.by === "model" ? entry.says : []))
    .find(({ id }) => id === sayId)
  if (!chat || !say) return false

  if (state !== "started") {
    const all = count(say.text)
    say.heard =
      state === "finished"
        ? all
        : state === "skipped"
          ? 0
          : Math.min(chars, all)
    saveLater(ctx, chat)
  }
  return true
}

// ---- The answer ------------------------------------------------------------------

/** What is said where an answer is only something to look at. */
const ON_SCREEN = {
  en: "I put it on your screen.",
  nl: "Ik heb het op je scherm gezet.",
}

const giveUp = (channel: Channel, code: ChatFailureCode): void =>
  emit(channel, "chat_error", { code, retry_after_ms: null })

/** In place of anything that is no answer of the model's. */
function failureFrom(error: unknown): ChatFailure {
  if (error instanceof ChatFailure) return error
  // The gateway was removed, or its key or address is not what it was.
  if (error instanceof PcpError) return new ChatFailure("refused", false)
  console.error("[voice] a chat's answer failed", error)
  return new ChatFailure("upstream", false)
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

/**
 * Asks the model and says what it answers. It is asked again a few times
 * where that may help and nothing of an answer was said yet, and the phone
 * hears of each time it did not answer. It never throws: nobody waits for it.
 */
async function answer(
  scope: VoiceScope,
  channel: Channel,
  chat: ChatSeat,
): Promise<void> {
  const { ctx } = scope
  const { record } = chat
  const run = new AbortController()
  const { signal } = run
  stopChat(channel)
  chat.run = run
  chatListens(channel, chat, false)
  noteWorking(channel, true)
  const says: ChatSay[] = []
  const reply = { by: "model" as const, n: lastOf(record), says }
  const started = Date.now()
  let gateway: ChatGateway | null = null
  let secret: string | undefined
  let failure: ChatFailure | null = null

  const keep = () => {
    if (!record.entries.includes(reply)) record.entries.push(reply)
    saveLater(ctx, chat)
  }

  try {
    gateway = await requireChatGateway(ctx, record.gateway)
    let budget = budgetFor(await contextOf(ctx, gateway, record.model))

    for (let tries = 0, shorter = 0; !signal.aborted;) {
      const messages = chatMessages(record, budget)

      try {
        const access = await chatGatewayAccess(ctx, gateway)
        secret = access.secret
        if (signal.aborted) break
        await sayAnswer(
          channel,
          askModel({ ...access, model: record.model, messages, signal }),
          { says, lang: record.lang, signal, keep },
        )
        break
      } catch (error) {
        if (signal.aborted) break
        const why = failureFrom(error)

        // It reads less than PCP thought: the same, with less of the past.
        if (why.tooLong && says.length === 0 && shorter < 4) {
          const sent = messages.reduce(
            (sum, { content }) => sum + tokensOf(content),
            0,
          )
          budget = Math.floor(Math.min(budget, sent) / 2)
          shorter++
          continue
        }

        const wait = why.retryAfterMs ?? CHAT_RETRY_MS[tries]

        if (
          !why.again ||
          says.length > 0 ||
          tries >= CHAT_RETRY_MS.length ||
          wait === undefined ||
          wait > MAX_CHAT_RETRY_AFTER_MS
        ) {
          failure = why
          break
        }

        tries++
        emit(channel, "chat_error", { code: why.code, retry_after_ms: wait })
        await pause(wait, signal)
      }
    }
  } catch (error) {
    failure = failureFrom(error)
  }

  // Whoever ended it says what comes next.
  if (!signal.aborted) {
    chat.run = null
    if (failure) giveUp(channel, failure.code)
    rest(ctx, channel, chat)
  }

  await appendRequestLog({
    vaultId: ctx.vaultId,
    dek: ctx.dek,
    tokenId: scope.tokenId,
    tool: VOICE_CHAT_LOG_TOOL,
    ok: failure === null,
    ms: Date.now() - started,
    ...(gateway ? { server: gateway.name } : {}),
    ...(secret ? { secret } : {}),
    ...(failure ? { error: failure.message } : {}),
  }).catch((error) => console.error("[voice] a chat was not logged", error))
}

/** How much goes in one line: a voice that waits for words gets them at once. */
function enough(channel: Channel): number {
  const ahead = waitingSays(channel).length
  return ahead < 2 ? 1 : ahead < 6 ? 300 : 1_000
}

/** Says an answer as it is written, whole sentences at a time. */
async function sayAnswer(
  channel: Channel,
  written: AsyncIterable<string>,
  {
    says,
    lang,
    signal,
    keep,
  }: {
    says: ChatSay[]
    lang: "en" | "nl"
    signal: AbortSignal
    keep: () => void
  },
): Promise<void> {
  const thinking = withoutThinking()
  const cut = sentences()
  let words = ""
  let links: ShownLink[] = []
  let chars = 0

  const say = () => {
    for (const text of sayable(words)) {
      const { sayId } = speak(
        channel,
        {
          kind: "speak",
          text,
          lang,
          status: null,
          options: null,
          interrupt: false,
        },
        true,
      )
      says.push({ id: sayId, text, heard: null })
    }
    if (links.length > 0) {
      show(channel, { text: null, links }, says.at(-1)?.id || null)
    }
    if (words) keep()
    words = ""
    links = []
  }

  const take = (piece: Piece) => {
    if (piece.kind === "code") {
      say()
      // No way is left in it to make a link of (show.ts).
      const code = cleanShown(piece.text)
        .slice(0, MAX_SHOW_CHARS - 10)
        .replace(/\](?=[(:])/g, "] ")
      if (!code) return
      const shown = `\`\`\`\n${code}\n\`\`\``
      if (show(channel, { text: shown, links: [] }, null) === "no") return
      says.push({ id: "", text: "", heard: 0, shown })
      keep()
      return
    }

    const plain = plainWords(piece.text)
    if (
      words.length + plain.text.length + 1 > MAX_SAY_CHARS ||
      links.length + plain.links.length > MAX_SHOW_LINKS
    ) {
      say()
    }
    words = [words, plain.text].filter(Boolean).join(" ")
    links.push(...plain.links)
    chars += plain.text.length
  }

  for await (const piece of written) {
    if (signal.aborted) return
    const { text, restart } = thinking.push(piece)

    if (restart) {
      // What was said so far was the model thinking.
      cut.clear()
      interruptSays(channel)
      says.length = 0
      words = ""
      links = []
    }

    for (const each of cut.push(text)) take(each)
    if (words && words.length >= enough(channel)) say()
    if (chars > MAX_CHAT_ANSWER_CHARS) break
  }

  if (signal.aborted) return
  for (const each of [...cut.push(thinking.end()), ...cut.end()]) take(each)
  if (!words && says.every(({ text }) => !text)) {
    if (says.length > 0) words = ON_SCREEN[lang]
    // Nothing but reasoning, or nothing at all: that is no answer.
    else throw new ChatFailure("upstream", true)
  }
  say()
}

// ---- Leaving, and the end ----------------------------------------------------------

/**
 * Around what may take the call from a chat to a session, or to another
 * chat: how far its last answer was heard is kept, and that the conversation
 * is not at it any more.
 */
export async function leaving<T>(
  ctx: VaultContext,
  channel: Channel,
  work: () => Promise<T>,
): Promise<T> {
  const was = channel.chat

  try {
    return await work()
  } finally {
    if (was && channel.chat !== was && !channel.deleted) {
      noteHeard(channel, was, null)
      was.record.due = null
      await save(ctx, was).catch((error) =>
        console.error("[voice] a chat could not be saved", error),
      )
      if (!channel.chat) await markCurrentChat(ctx, channel.voiceId, null)
    }
  }
}

/** The owner hangs up: the model stops, and the chat is kept as it is. */
export async function endChat(
  ctx: VaultContext,
  channel: Channel,
): Promise<void> {
  const { chat } = channel
  if (!chat) return
  stopChat(channel)
  noteHeard(channel, chat, null)
  chat.record.due = null
  await save(ctx, chat)
}

/** The owner deletes every chat PCP keeps (Settings → Voice). */
export async function forgetAllChats(ctx: VaultContext): Promise<number> {
  for (const channel of channelsOf(ctx.vaultId)) leaveChat(channel)
  return deleteAllChats(ctx)
}

export const cleanPrompt = (
  prompt: string | null | undefined,
): string | null => (prompt ? cleanShown(prompt) || null : null)
