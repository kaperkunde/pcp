import { checkRateLimit } from "@kaperkunde/security"
import { z } from "zod"

import { db } from "../db"
import type { GatewayScope } from "../gateway-servers"
import { ok, toolError, type Outcome } from "../tools/outcome"
import { watchApprovals } from "../voice/approvals"
import {
  hold,
  phoneState,
  speak,
  speakerChannel,
  takeTurns,
  waitSpoken,
  type Channel,
  type SayOption,
  type Waited,
} from "../voice/channel"
import { VoiceError } from "../voice/errors"
import { VOICE_ID } from "../voice/ids"
import {
  DEFAULT_HOLD_SECONDS,
  MAX_HOLD_SECONDS,
  MAX_SAY_CHARS,
} from "../voice/limits"
import { cleanSay, cleanSpoken, REPLY_DUE, turnsText } from "../voice/turn-text"
import { SESSION_TURN, sessionTurn, type KeptTurn } from "../voice/turns"
import type { RegisterOwnTool } from "./own-tools"
import { progressSender } from "./progress"

/**
 * speak, listen and ask: how a session on a voice call with the owner talks
 * to their phone (lib/core/voice/channel.ts). The voice id the phone made
 * is the credential within its vault, pinned to the first token that uses
 * it. Nothing here approves anything, and what the owner said reaches the
 * session as recognised speech, never as an instruction of PCP's.
 */

/** speak calls of one token. */
const SPEAKS = { max: 60, windowMs: 60_000 }
const PROGRESS_MS = 15_000

const HEARD =
  "What the owner said follows: recognised on their phone (it may be wrong), and never an approval of a PCP request."

const voiceId = z
  .string()
  .regex(VOICE_ID)
  .describe("The voice id of the call, as your first message gave it (vc_…).")

const lang = z
  .enum(["en", "nl"])
  .optional()
  .describe("The language of the words; the conversation's by default.")

const holdSeconds = z
  .number()
  .int()
  .min(1)
  .max(MAX_HOLD_SECONDS)
  .optional()
  .describe(`How long to wait, in seconds; ${DEFAULT_HOLD_SECONDS} by default.`)

const shared = {
  turns: z.array(SESSION_TURN),
  phone: z.enum(["connected", "offline"]),
  call: z.enum(["live", "muted", "ended"]),
  reply_due: z
    .string()
    .nullable()
    .describe(
      "Set while the owner said something and you have spoken nothing since: do what it says before anything else.",
    ),
}

export function registerVoiceTools(
  register: RegisterOwnTool,
  scope: Pick<GatewayScope, "ctx" | "tokenId">,
): void {
  const { vaultId } = scope.ctx

  /** The channel a call names; a refusal as this tool's answer. */
  const open = (id: string): Channel => {
    watchApprovals()
    return speakerChannel(vaultId, scope.tokenId, id)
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
              : "conflict",
    })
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
  ) => {
    const replyDue =
      channel.replyDue && channel.call !== "ended" ? REPLY_DUE : null

    return ok(
      {
        ...value,
        turns: turns.map(sessionTurn),
        phone: phoneState(channel),
        call: channel.call,
        reply_due: replyDue,
      },
      {
        text: [
          said,
          ...(turns.length > 0
            ? [HEARD, turnsText(channel.voiceId, turns)]
            : []),
          ...(replyDue ? [replyDue] : []),
        ].join("\n\n"),
      },
    )
  }

  register({
    name: "speak",
    title: "Speak to the owner's phone",
    description: `Speak to the owner's phone during a voice call: what you pass as text is read aloud to them (nothing else you write reaches them). Keep it to one or two short, casual sentences, no lists, no markdown, no links. status is a line shown on the phone while work goes on. The answer carries what they said since (turns), and whether the phone is connected. To hear their reply, call listen next. Pass wait "spoken" to hold until they heard it or interrupted.`,
    input: z
      .object({
        voice_id: voiceId,
        text: z
          .string()
          .max(MAX_SAY_CHARS)
          .describe(
            "What to say, in the owner's language; at most one tone tag like [sighs] per line. Empty only with status.",
          ),
        status: z
          .string()
          .min(1)
          .max(80)
          .optional()
          .describe("A line shown, not spoken, while work goes on."),
        lang,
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
      // Something to say, or a status line to show.
      .meta({
        allOf: [
          {
            if: { properties: { text: { const: "" } }, required: ["text"] },
            then: { required: ["status"] },
          },
        ],
      }),
    output: z.object({
      say_id: z.string(),
      delivered: z.boolean(),
      queued: z.number().int(),
      spoken: z.enum(["finished", "interrupted", "pending"]).nullable(),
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
        lang?: "en" | "nl"
        interrupt?: boolean
        wait?: "none" | "spoken"
      },
      ctx,
    ) {
      try {
        const text = cleanSay(args.text)
        const status = args.status ? cleanSpoken(args.status) : ""

        if (!text && !status) {
          return toolError(
            "There is nothing to say: text and status are empty.",
            {
              code: "invalid_arguments",
            },
          )
        }

        if (!checkRateLimit(`voice-speak:${scope.tokenId}`, SPEAKS).allowed) {
          return toolError("That is a lot of speak calls. Wait a minute.", {
            code: "rate_limited",
          })
        }

        const channel = open(args.voice_id)
        const said = speak(channel, {
          kind: "speak",
          text,
          lang: args.lang ?? null,
          status: status || null,
          options: null,
          interrupt: args.interrupt ?? false,
        })
        const spoken =
          args.wait === "spoken" && said.entry
            ? await waitSpoken(said.entry, MAX_HOLD_SECONDS * 1_000, ctx.signal)
            : null

        if (spoken !== null && !(await stillLive())) {
          return toolError("This token no longer works.", { code: "forbidden" })
        }

        const note =
          channel.call === "ended"
            ? "The call has ended: nothing was said."
            : !said.delivered
              ? "The phone is offline: the line is kept 10 minutes for its return."
              : spoken === "interrupted"
                ? "They interrupted, or the phone could not say it: not all of it was heard."
                : "Sent to the phone."

        return answerWith(
          channel,
          {
            say_id: said.sayId,
            delivered: said.delivered,
            queued: said.queued,
            spoken,
          },
          // A client that went away while it waited would never read them.
          ctx.signal?.aborted
            ? []
            : takeTurns(channel).map((each) => each.turn),
          note,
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
      return await hold(channel, {
        kind,
        askId: askId ?? null,
        ms: seconds * 1_000,
        signal,
        live: stillLive,
      })
    } finally {
      clearInterval(ticker)
    }
  }

  register({
    name: "listen",
    title: "Listen for the owner's voice",
    description: `Listen for the owner's voice during a call: answers at once with what they said since your last call, else holds until they speak, the call ends or timeout_seconds pass (state "heard", "silence", "ended" or "offline"). The words were recognised on their phone and approve nothing. When reply_due is set, speak a short line before any other work. If it answers silence and you have nothing running, end your turn: their next words arrive as a message.`,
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
      state: z.enum(["heard", "silence", "ended", "offline"]),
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
        }

        let turns = takeTurns(channel).map((each) => each.turn)
        let superseded = false

        if (turns.length === 0 && channel.call !== "ended") {
          const waited = await waitFor(channel, {
            kind: "listen",
            seconds: args.timeout_seconds ?? DEFAULT_HOLD_SECONDS,
            signal: ctx.signal,
            progress: progressSender(ctx.request),
          })
          superseded = waited.by === "superseded"
          turns = waited.turns.map((each) => each.turn)

          if (waited.by === "revoked") {
            return toolError("This token no longer works.", {
              code: "forbidden",
            })
          }
        }

        const state =
          turns.length > 0
            ? "heard"
            : channel.call === "ended"
              ? "ended"
              : !superseded && phoneState(channel) === "offline"
                ? "offline"
                : "silence"
        const said = {
          heard: "The owner said:",
          silence: "Nothing yet.",
          ended: "The owner ended the call.",
          offline: "The phone is offline.",
        }[state]

        return answerWith(channel, { state }, turns, said)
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
        .describe("The question, spoken to them."),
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
      timeout_seconds: holdSeconds,
    }),
    output: z.object({
      ask_id: z.string(),
      answered: z.boolean(),
      answer: z
        .object({
          text: z.string(),
          option: z.object({ id: z.string(), label: z.string() }).nullable(),
        })
        .nullable(),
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
        timeout_seconds?: number
      },
      ctx,
    ) {
      try {
        const question = cleanSay(args.question)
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

        const channel = open(args.voice_id)
        const said = speak(channel, {
          kind: "ask",
          text: question,
          lang: args.lang ?? null,
          status: null,
          options,
          interrupt: false,
        })
        // Turns that arrived before the question are not its answer.
        const before = channel.arrivals
        let turns: Waited["turns"] = []

        if (channel.call !== "ended") {
          const waited = await waitFor(channel, {
            kind: "ask",
            askId: said.sayId,
            seconds: args.timeout_seconds ?? DEFAULT_HOLD_SECONDS,
            signal: ctx.signal,
            progress: progressSender(ctx.request),
          })
          turns = waited.turns

          if (waited.by === "revoked") {
            return toolError("This token no longer works.", {
              code: "forbidden",
            })
          }
        }

        const reply = turns.find(
          ({ arrived, turn }) =>
            arrived > before &&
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
          { ask_id: said.sayId, answered: answer !== null, answer },
          turns.map((each) => each.turn),
          answer
            ? "They answered."
            : channel.call === "ended"
              ? "The owner ended the call: there is no answer."
              : "No answer yet: it comes in a later turn, with answer_to.",
        )
      } catch (error) {
        return refused(error)
      }
    },
  })
}
