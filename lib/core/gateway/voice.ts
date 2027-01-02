import { z } from "zod"

import { requireUnderLimit } from "../call-limit"
import { handleAsker } from "../clients/askers"
import { db } from "../db"
import type { GatewayScope } from "../gateway-servers"
import { tellPhoneOfWaiting } from "../permissions"
import { ok, toolError, type Outcome } from "../tools/outcome"
import { watchApprovals } from "../voice/approvals"
import {
  hold,
  holdBack,
  interruptSays,
  listensAfterHeld,
  noteKeptTold,
  noteWorking,
  passLine,
  pageOf,
  phoneState,
  show,
  speak,
  speakerChannel,
  stillSpeaker,
  takeFallbackNote,
  takeRules,
  takeTurns,
  takeUnread,
  turnsArrived,
  waitSpoken,
  whileChecking,
  wordsBefore,
  type Channel,
  type SayOption,
  type Shown,
  type Waited,
} from "../voice/channel"
import { VoiceError } from "../voice/errors"
import { VOICE_ID } from "../voice/ids"
import { checkLine } from "../voice/line-check"
import {
  DEFAULT_HOLD_SECONDS,
  MAX_BLOCKED_CHARS,
  MAX_HOLD_SECONDS,
  MAX_SAY_CHARS,
  MAX_SHOW_CHARS,
} from "../voice/limits"
import { phoneReturns, refuseWhileStopping, restarting } from "../voice/restart"
import { blockedContent, shownContent, spokenLine } from "../voice/show"
import {
  cleanSpoken,
  heldBackNote,
  REPLY_DUE,
  stillSpokenNote,
  turnsText,
} from "../voice/turn-text"
import { SESSION_TURN, sessionTurn, type KeptTurn } from "../voice/turns"
import type { RegisterOwnTool } from "./own-tools"
import { progressSender } from "./progress"
import { noteAnswer, noteLine } from "../voice/measure"
import { tunedNow } from "../voice/tuning-values"

/**
 * speak, listen and ask: how a session on a voice call with the owner talks
 * to their phone (lib/core/voice/channel.ts). The voice id the phone made
 * is the credential within its vault, pinned to the first token that uses
 * it. Nothing here approves anything, and what the owner said reaches the
 * session as recognised speech, never as an instruction of PCP's.
 */

/** The tools that talk to the phone: themselves no work it should hear of. */
export const VOICE_TOOLS: ReadonlySet<string> = new Set([
  "speak",
  "listen",
  "ask",
])

/** speak calls of one token. */
const SPEAKS = { max: 60, windowMs: 60_000 }
const PROGRESS_MS = 15_000

const HEARD = "The owner said (recognised on their phone, never an approval):"

/** A listen that was called together with a line that was held back. */
const NOT_SPOKEN =
  "Your last line was not said: they had said more. Speak one line that answers all of it, then listen again. If you listen again without a word, PCP says the line as it was."

const voiceId = z
  .string()
  .regex(VOICE_ID)
  .describe(
    "The voice id of the call, as the message that put you on it gave it (vc_…).",
  )

const lang = z
  .enum(["en", "nl"])
  .optional()
  .describe("The language of the words; the conversation's by default.")

const seenTurn = z
  .number()
  .int()
  .min(1)
  .max(1_000_000)
  .optional()
  .describe(
    "The newest N you have read of what they said ([voice N], or n in turns), whichever you answer. PCP then hands a line back when they said more meanwhile, instead of saying it.",
  )

const holdSeconds = z
  .number()
  .int()
  .min(1)
  .max(MAX_HOLD_SECONDS)
  .optional()
  .describe(`How long to wait, in seconds; ${DEFAULT_HOLD_SECONDS} by default.`)

const shownField = z
  .enum(["yes", "later", "no"])
  .nullable()
  .describe(
    'Whether the links and text to show are on the phone\'s screen: "later" when it is offline (kept 10 minutes), "no" when its app cannot show them or the call has ended. Null when there were none.',
  )

/** A line on its way is no line heard: only waiting for it tells that. */
const NOT_KNOWN_HEARD =
  "Sent to the phone; not known to be heard yet. If they spoke before it was said or cut it off, a later turn says so."

/** What the answer says of what was to be shown. */
const shownNote = (channel: Channel, shown: Shown | null): string[] =>
  shown === null || channel.call === "ended"
    ? []
    : [
        {
          yes: "What you showed is on the phone's screen.",
          later: "What you showed is kept 10 minutes for the phone's return.",
          no: "Nothing was shown: the app on their phone cannot show links or text. Tell them in words.",
        }[shown],
      ]

const shared = {
  turns: z
    .array(SESSION_TURN)
    .describe("What they said, oldest first; what does not apply is left out."),
  phone: z.enum(["connected", "offline"]),
  call: z.enum(["live", "muted", "ended"]),
  reply_due: z
    .string()
    .nullable()
    .describe(
      "Set while the owner said something and you have spoken nothing since: do what it says before anything else.",
    ),
  phone_said: z
    .string()
    .optional()
    .describe(
      "Only when the phone said a line in your place, or before you, since you last heard: what, and why.",
    ),
  not_spoken: z
    .string()
    .optional()
    .describe(
      "Only when your line was not said, since they had said more than you had read: answer both in one line, now. Their words are in turns, or where this says.",
    ),
  still_spoken: z
    .string()
    .optional()
    .describe(
      "Only when they had said more than you had read, and your line still fits and is said all the same, perhaps cut or put to fit: what is said, and what is left for you to answer.",
    ),
  rules: z
    .string()
    .optional()
    .describe(
      "Only once after your context was compacted: the call's standing rules again, whole.",
    ),
}

export function registerVoiceTools(
  register: RegisterOwnTool,
  scope: Pick<GatewayScope, "ctx" | "tokenId" | "client" | "publicUrl">,
): void {
  const { vaultId } = scope.ctx

  /** The channel a call names; a refusal as this tool's answer. */
  const open = (id: string): Channel => {
    watchApprovals()
    refuseWhileStopping()
    const channel = speakerChannel(
      vaultId,
      scope.tokenId,
      id,
      scope.client?.sessionKey ?? null,
      handleAsker(scope.client),
    )

    // Only now is it known whose requests the phone showed before PCP
    // restarted.
    if (channel.cameBack) {
      channel.cameBack = false
      void tellPhoneOfWaiting(scope.ctx, scope.tokenId, scope.publicUrl).catch(
        (error: unknown) =>
          console.error("[voice] could not show what waits for the owner", {
            error: error instanceof Error ? error.name : "unknown",
          }),
      )
    }

    return channel
  }

  /** Just after a restart of PCP, the phone may not be back yet. */
  const phoneBack = async (id: string, signal: AbortSignal | undefined) => {
    const returns = phoneReturns(vaultId, id, signal)
    if (returns) await returns
  }

  const refused = (error: unknown): Outcome => {
    if (!(error instanceof VoiceError)) throw error

    return toolError(error.message, {
      code:
        error.code === "paced"
          ? "paced"
          : error.code === "forbidden"
            ? "forbidden"
            : error.code === "not_found"
              ? "not_found"
              : error.code === "validation"
                ? "invalid_arguments"
                : "conflict",
    })
  }

  /**
   * Whether the owner said more than the session had read as it wrote this
   * line: it is then not said, and the answer has those words, or says which
   * message or other answer does. Unless a model finds that it still fits
   * them (line-check.ts): then `say` is what is said of it.
   */
  const heldBack = async (
    channel: Channel,
    id: string,
    line: Parameters<typeof holdBack>[1],
    seen: number | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{
    turns: KeptTurn[]
    note: string
    say?: { text: string; knows_turn: number }
  } | null> => {
    // Only then: a listen called with it would else take the turns first.
    if (channel.coming.size > 0) {
      await turnsArrived(channel)
      stillSpeaker(channel, id)
    }
    // Nobody would read what it is handed.
    if (signal?.aborted) return null

    const { kind, text, working } = line.input
    const before =
      kind === "speak" && !working ? wordsBefore(channel, seen ?? null) : null
    const verdict =
      before &&
      (await whileChecking(channel, () =>
        checkLine({ ctx: scope.ctx, tokenId: scope.tokenId }, channel, {
          answer: text,
          turns: before.map(({ turn }) => turn),
        }),
      ))
    if (verdict) {
      stillSpeaker(channel, id)
      if (signal?.aborted) return null
    }
    const changed = verdict?.outcome === "dropped"

    if (before && verdict && !changed && verdict.outcome !== "unsure") {
      const passed = passLine(channel, before, seen ?? null)
      if (passed) {
        const said = "text" in verdict ? verdict.text : text
        return {
          turns: passed.turns,
          note: stillSpokenNote(passed, { text: said, how: verdict.outcome }),
          say: { text: said, knows_turn: passed.through },
        }
      }
    }

    const held = holdBack(channel, line, seen ?? null, {
      checked: verdict && before ? before : [],
      changed,
    })
    if (held && !working && (!verdict || verdict.outcome === "unsure")) {
      noteLine(scope.ctx, channel, held.through, {
        layer: "none",
        result: "dropped",
        certainty: null,
        ms: null,
      })
    }

    return (
      held && {
        turns: held.turns,
        note: heldBackNote({
          through: held.through,
          messages: held.messages,
          answered: held.answered,
          keptMs: working || changed ? null : tunedNow(vaultId).keptLineMs,
          changed,
        }),
      }
    )
  }

  /** A held call may answer a while later: a revoked token hears nothing. */
  const stillLive = async () => {
    const row = await db().apiToken.findFirst({
      where: { id: scope.tokenId, vaultId, revokedAt: null },
      select: { expiresAt: true },
    })

    return row !== null && (!row.expiresAt || row.expiresAt > new Date())
  }

  const answerWith = <T extends object>(
    channel: Channel,
    value: T,
    turns: KeptTurn[],
    said: string,
    /** False when nobody reads this answer, or a newer call took over. */
    read: boolean,
  ) => {
    const heard = read && channel.call !== "ended"
    const phoneSaid = heard ? takeFallbackNote(channel) : null
    const rules = heard ? takeRules(channel) : null
    const replyDue =
      channel.replyDue && channel.call !== "ended" ? REPLY_DUE : null

    return ok(
      {
        ...value,
        turns: turns.map(sessionTurn),
        phone: phoneState(channel),
        call: channel.call,
        reply_due: replyDue,
        ...(phoneSaid ? { phone_said: phoneSaid } : {}),
        ...(rules ? { rules } : {}),
      },
      {
        text: [
          ...(said ? [said] : []),
          ...(turns.length > 0 ? [`${HEARD}\n${turnsText(turns)}`] : []),
          ...(phoneSaid ? [phoneSaid] : []),
          ...(rules ? [rules] : []),
          ...(replyDue ? [replyDue] : []),
        ].join("\n\n"),
      },
    )
  }

  register({
    name: "speak",
    title: "Speak to the owner's phone",
    description: `Speak to the owner's phone during a voice call: what you pass as text is read aloud to them (nothing else you write reaches them). Keep it to one or two short, casual sentences, no lists, no markdown but a link, [label](https://…), of which only the label is read. show puts links and rich text on the phone's screen instead, unspoken, where its app can (shown says whether it did): use it for anything to open or read. Whenever what they asked takes more than a moment, use it at once, before any other tool, with working: true: one short, natural line about what you do next, in words of what they asked ("I'll look for Anna's mail about Friday"), never a stock phrase such as "one moment" or "let me check". Stay silent for a couple of seconds and their phone may say a line in your place; phone_said then tells you. status is a line shown on the phone while work goes on. The answer carries what they said since (turns), and whether the phone is connected. If they had said more than you had read, nothing is said and not_spoken tells you so: answer all of it in one line. Or the line still fits and is said all the same, and still_spoken tells you what is left to answer. To hear their reply, call listen next. Pass wait "spoken" to hold until they heard it or interrupted.`,
    input: z
      .object({
        voice_id: voiceId,
        text: z
          .string()
          .max(MAX_SAY_CHARS)
          .describe(
            "What to say, in the owner's language; at most one tone tag like [sighs] per line. Empty only with status or show.",
          ),
        status: z
          .string()
          .min(1)
          .max(80)
          .optional()
          .describe("A line shown, not spoken, while work goes on."),
        working: z
          .boolean()
          .optional()
          .describe(
            "True for a short line about what you do next while you work on; leave it out for the answer itself. Default false.",
          ),
        show: z
          .string()
          .min(1)
          .max(MAX_SHOW_CHARS)
          .optional()
          .describe(
            "Markdown shown on the phone, not spoken. A link, [short label](https://…), becomes a button beside its site's address; https only. It approves nothing: PCP's own permission requests appear by themselves.",
          ),
        blocked: z
          .string()
          .min(1)
          .max(MAX_BLOCKED_CHARS)
          .regex(/\S/)
          .optional()
          .describe(
            "Only when your own app's safety check (auto mode, say) refused what they asked for, never for a permission request of PCP's: that one action, exact and complete, in their language. Their phone then shows it with one statement for the whole call, which they can send in this session themselves, and a link to it. Say in text what was blocked; leave show out.",
          ),
        lang,
        turn: seenTurn,
        interrupt: z
          .boolean()
          .optional()
          .describe("Stop what the phone is saying first. Default false."),
        wait: z
          .enum(["none", "spoken"])
          .optional()
          .describe(
            '"spoken" holds until the phone finished saying it or they interrupted. Default "none".',
          ),
      })
      // Something to say, a status line, or something to show; what was
      // blocked is said, and shown by itself.
      .meta({
        allOf: [
          {
            if: { required: ["blocked"] },
            then: {
              properties: { text: { pattern: "\\S" } },
              not: { required: ["show"] },
            },
          },
          {
            if: { properties: { text: { const: "" } }, required: ["text"] },
            then: {
              anyOf: [{ required: ["status"] }, { required: ["show"] }],
            },
          },
        ],
      }),
    output: z.object({
      say_id: z
        .string()
        .nullable()
        .describe("Null when nothing was said and no status set."),
      delivered: z
        .boolean()
        .describe(
          'Whether it was sent to a connected phone, never that they heard it: a later turn says when they spoke before a line was said or cut it off. Only spoken "finished" means that it was said to the end.',
        ),
      queued: z.number().int(),
      spoken: z
        .enum(["finished", "interrupted", "pending"])
        .nullable()
        .describe(
          'How the line went, with wait "spoken": "pending" when that was not known in time. Null when you did not wait.',
        ),
      shown: shownField,
      ...shared,
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    guard: { never: "Saying a line again is what was asked." },
    async run(
      args: {
        voice_id: string
        text: string
        status?: string
        working?: boolean
        show?: string
        blocked?: string
        lang?: "en" | "nl"
        turn?: number
        interrupt?: boolean
        wait?: "none" | "spoken"
      },
      ctx,
    ) {
      try {
        const { text, links } = spokenLine(args.text)
        let content = shownContent(args.show ?? "", links)
        const status = args.status ? cleanSpoken(args.status) : ""

        if (!text && !status && !content) {
          return toolError(
            "There is nothing to say: text, status and show are empty.",
            {
              code: "invalid_arguments",
            },
          )
        }

        requireUnderLimit(`voice-speak:${scope.tokenId}`, SPEAKS, "speak calls")

        await phoneBack(args.voice_id, ctx.signal)
        const channel = open(args.voice_id)
        if (args.blocked) {
          content = blockedContent(
            args.blocked,
            args.lang ?? channel.lang,
            pageOf(channel),
            links,
          )
        }
        const line = {
          kind: "speak" as const,
          text,
          lang: args.lang ?? null,
          status: status || null,
          options: null,
          interrupt: args.interrupt ?? false,
          ...(args.working ? { working: true } : {}),
        }
        const held = text
          ? await heldBack(
              channel,
              args.voice_id,
              { input: line, content },
              args.turn,
              ctx.signal,
            )
          : null

        if (held && !held.say) {
          return answerWith(
            channel,
            {
              say_id: null,
              delivered: false,
              queued: 0,
              spoken: null,
              shown: content ? ("no" as const) : null,
              not_spoken: held.note,
            },
            held.turns,
            held.note,
            true,
          )
        }

        const said =
          text || status ? speak(channel, { ...line, ...held?.say }) : null
        if (!said && args.interrupt) interruptSays(channel)
        if (said?.entry && !args.working) {
          noteAnswer(scope.ctx, channel, said.sayId)
        }
        const shown = content
          ? show(channel, content, said?.sayId ?? null)
          : null
        const spoken =
          args.wait === "spoken" && said?.entry
            ? await waitSpoken(said.entry, MAX_HOLD_SECONDS * 1_000, ctx.signal)
            : null

        if (spoken !== null && !(await stillLive())) {
          return toolError("This token no longer works.", { code: "forbidden" })
        }
        stillSpeaker(channel, args.voice_id)

        const note =
          channel.call === "ended"
            ? "The call has ended: nothing was said."
            : !said
              ? null
              : !said.delivered
                ? "The phone is offline: the line is kept 10 minutes for its return."
                : spoken === "interrupted"
                  ? "They interrupted, or the phone could not say it: not all of it was heard."
                  : spoken === "finished"
                    ? "The phone said it to the end."
                    : said.entry
                      ? NOT_KNOWN_HEARD
                      : "Sent to the phone."

        return answerWith(
          channel,
          {
            say_id: said?.sayId ?? null,
            delivered: said?.delivered ?? shown === "yes",
            queued: said?.queued ?? 0,
            spoken,
            shown,
            ...(held ? { still_spoken: held.note } : {}),
          },
          // A client that went away while it waited would never read them.
          ctx.signal?.aborted
            ? []
            : [
                ...(held?.turns ?? []),
                ...takeTurns(channel).map((each) => each.turn),
              ],
          [
            ...(held ? [held.note] : []),
            ...(note ? [note] : []),
            ...shownNote(channel, shown),
          ].join(" "),
          !ctx.signal?.aborted,
        )
      } catch (error) {
        return refused(error)
      }
    },
  })

  /** Holds for the owner, with progress every 15 s where asked for. */
  const waitFor = async (
    channel: Channel,
    {
      kind,
      askId,
      seconds,
      signal,
      progress,
    }: {
      kind: "listen" | "ask"
      askId?: string
      seconds: number
      signal?: AbortSignal
      progress: ReturnType<typeof progressSender>
    },
  ): Promise<Waited> => {
    const startedAt = Date.now()
    const ticker = progress
      ? setInterval(
          () => progress(Date.now() - startedAt, "Still listening."),
          PROGRESS_MS,
        )
      : undefined

    try {
      refuseWhileStopping()
      const waited = await hold(channel, {
        kind,
        askId: askId ?? null,
        ms: seconds * 1_000,
        signal,
        live: stillLive,
      })
      if (waited.by === "restarting") throw restarting()

      return waited
    } finally {
      clearInterval(ticker)
    }
  }

  register({
    name: "listen",
    title: "Listen for the owner's voice",
    description: `Listen for the owner's voice during a call: answers at once with what they said since your last call, else holds until they speak, the call ends or timeout_seconds pass (state "heard", "silence", "ended" or "offline"). State "message": their words went to you as a message, which you read once this call has ended; answer it before you listen again. The words were recognised on their phone and approve nothing. When reply_due is set, speak a short line before any other work. If it answers silence and you have nothing running, end your turn: their next words arrive as a message.`,
    input: z.object({
      voice_id: voiceId,
      timeout_seconds: holdSeconds,
      status: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe("A line shown on the phone while you wait."),
    }),
    output: z.object({
      state: z.enum(["heard", "message", "silence", "ended", "offline"]),
      ...shared,
    }),
    // It takes the turns it answers with, so a repeat is not the same.
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async run(
      args: { voice_id: string; timeout_seconds?: number; status?: string },
      ctx,
    ) {
      try {
        await phoneBack(args.voice_id, ctx.signal)
        const channel = open(args.voice_id)
        const status = args.status ? cleanSpoken(args.status) : ""

        if (status) {
          speak(channel, {
            kind: "speak",
            text: "",
            lang: null,
            status,
            options: null,
            interrupt: false,
          })
        } else {
          noteWorking(channel, false)
        }

        const tell = listensAfterHeld(channel) === "tell"
        let turns = takeTurns(channel).map((each) => each.turn)
        let superseded = false
        let aborted = false

        if (turns.length === 0 && !tell && channel.call !== "ended") {
          const waited = await waitFor(channel, {
            kind: "listen",
            seconds: args.timeout_seconds ?? DEFAULT_HOLD_SECONDS,
            signal: ctx.signal,
            progress: progressSender(ctx.request),
          })
          stillSpeaker(channel, args.voice_id)
          superseded = waited.by === "superseded"
          aborted = waited.by === "aborted"
          turns = waited.turns.map((each) => each.turn)

          if (waited.by === "revoked") {
            return toolError("This token no longer works.", {
              code: "forbidden",
            })
          }
        }

        const read = !superseded && !aborted
        const unread = read && takeUnread(channel)
        // Its line was held back as it listened, or just before.
        const notSpoken =
          read &&
          !unread &&
          turns.length === 0 &&
          listensAfterHeld(channel) === "tell"
            ? NOT_SPOKEN
            : null
        if (read && (turns.length > 0 || unread || notSpoken)) {
          noteKeptTold(channel)
        }
        const state =
          turns.length > 0 || notSpoken
            ? "heard"
            : channel.call === "ended"
              ? "ended"
              : unread
                ? "message"
                : !superseded && phoneState(channel) === "offline"
                  ? "offline"
                  : "silence"
        const said = {
          // The turns that follow say it.
          heard: notSpoken ?? "",
          message:
            "What they said went to you as a message, which you read now that this call has ended. If you do not see it yet, end your turn and it comes. If you read it before, go on, and listen again when you are ready.",
          silence: "Nothing yet.",
          ended: "The owner ended the call.",
          offline: "The phone is offline.",
        }[state]

        return answerWith(
          channel,
          { state, ...(notSpoken ? { not_spoken: notSpoken } : {}) },
          turns,
          said,
          read,
        )
      } catch (error) {
        return refused(error)
      }
    },
  })

  register({
    name: "ask",
    title: "Ask the owner by voice",
    description: `Ask the owner by voice on their phone during a call: your question is spoken, its options (2 to 4) shown as buttons, and the call holds for the answer, which they tap or say. Unanswered within timeout_seconds, answered is false and the answer arrives in a later turn with answer_to. It is a question only: it never stands for a permission request, whose button they press on PCP's page.`,
    input: z.object({
      voice_id: voiceId,
      question: z
        .string()
        .min(1)
        .max(600)
        .describe(
          "The question, spoken to them; of a link, [label](https://…), only the label is.",
        ),
      options: z
        .array(
          z.object({
            label: z.string().min(1).max(40).describe("A choice, a button."),
            detail: z
              .string()
              .max(80)
              .optional()
              .describe("A few words under it."),
          }),
        )
        .min(2)
        .max(4)
        .optional()
        .describe("Choices shown as buttons, also answerable by voice."),
      lang,
      turn: seenTurn,
      timeout_seconds: holdSeconds,
    }),
    output: z.object({
      ask_id: z
        .string()
        .nullable()
        .describe("Null when the question was not spoken (not_spoken)."),
      answered: z.boolean(),
      answer: z
        .object({
          text: z.string(),
          option: z.object({ id: z.string(), label: z.string() }).nullable(),
        })
        .nullable(),
      shown: shownField,
      ...shared,
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    guard: { never: "Asking again is what was asked." },
    async run(
      args: {
        voice_id: string
        question: string
        options?: Array<{ label: string; detail?: string }>
        lang?: "en" | "nl"
        turn?: number
        timeout_seconds?: number
      },
      ctx,
    ) {
      try {
        const { text: question, links } = spokenLine(args.question)
        const content = shownContent("", links)
        const options: SayOption[] | null =
          args.options?.map((option, index) => ({
            id: `o${index + 1}`,
            label: cleanSpoken(option.label),
            detail: option.detail ? cleanSpoken(option.detail) : null,
          })) ?? null

        if (!question || options?.some((option) => !option.label)) {
          return toolError("The question or an option has nothing to show.", {
            code: "invalid_arguments",
          })
        }

        await phoneBack(args.voice_id, ctx.signal)
        const channel = open(args.voice_id)
        const line = {
          kind: "ask" as const,
          text: question,
          lang: args.lang ?? null,
          status: null,
          options,
          interrupt: false,
        }
        const held = await heldBack(
          channel,
          args.voice_id,
          { input: line, content },
          args.turn,
          ctx.signal,
        )

        if (held) {
          return answerWith(
            channel,
            {
              ask_id: null,
              answered: false,
              answer: null,
              shown: content ? ("no" as const) : null,
              not_spoken: held.note,
            },
            held.turns,
            held.note,
            true,
          )
        }

        const said = speak(channel, line)
        if (said.entry) noteAnswer(scope.ctx, channel, said.sayId)
        const shown = content ? show(channel, content, said.sayId) : null
        // Turns that arrived before the question are not its answer.
        const before = channel.arrivals
        let turns: Waited["turns"] = []
        let read = true

        if (channel.call !== "ended") {
          const waited = await waitFor(channel, {
            kind: "ask",
            askId: said.sayId,
            seconds: args.timeout_seconds ?? DEFAULT_HOLD_SECONDS,
            signal: ctx.signal,
            progress: progressSender(ctx.request),
          })
          stillSpeaker(channel, args.voice_id)
          turns = waited.turns
          read = waited.by !== "superseded" && waited.by !== "aborted"

          if (waited.by === "revoked") {
            return toolError("This token no longer works.", {
              code: "forbidden",
            })
          }
        }

        const reply = turns.find(
          ({ arrived, turn }) =>
            arrived > before &&
            // They said it before they could hear the question.
            !said.entry?.crossed &&
            !turn.handled_locally &&
            (turn.answer_to === null || turn.answer_to === said.sayId) &&
            (turn.heard !== "" || turn.option !== null),
        )?.turn
        const answer = reply
          ? {
              text: reply.heard || reply.option!.label,
              option: reply.option,
            }
          : null

        return answerWith(
          channel,
          { ask_id: said.sayId, answered: answer !== null, answer, shown },
          turns.map((each) => each.turn),
          [
            answer
              ? "They answered."
              : channel.call === "ended"
                ? "The owner ended the call: there is no answer."
                : said.entry?.crossed
                  ? "They said something else before they could hear the question, which was not spoken."
                  : "No answer yet: it comes in a later turn, with answer_to.",
            ...shownNote(channel, shown),
          ].join(" "),
          read,
        )
      } catch (error) {
        return refused(error)
      }
    },
  })
}
