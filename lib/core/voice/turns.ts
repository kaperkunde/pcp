import { z } from "zod"

import { FILE_ID, PROVIDER_ID, SAY_ID, SESSION_ID, TURN_ID } from "./ids"
import {
  MAX_FALLBACK_CHARS,
  MAX_MEASURED_MS,
  MAX_SAY_CHARS,
  MAX_TURN_CHARS,
  MAX_TURN_FILES,
} from "./limits"
import { cleanSpoken, lastWords } from "./turn-text"

/**
 * One turn of the owner's, as the phone posts it (contract 5.4) and as the
 * session is handed it (contract 7): pure shapes, and the step between.
 */

const LOCAL_KINDS = ["backchannel", "filler", "reply", "sound"] as const

/**
 * Why the phone spoke before the session did: it had said nothing for a while,
 * or the phone answers every turn at once with a short line of its own.
 */
const FALLBACK_REASONS = ["assistant_silent", "first_line"] as const

export type FallbackReason = (typeof FALLBACK_REASONS)[number]

/** Words as long as a say's, and a little over for how a phone counts. */
const part = z.string().max(MAX_SAY_CHARS * 2)

export const TURN_BODY = z.object({
  turn_id: z.string().regex(TURN_ID),
  n: z.number().int().min(1).max(1_000_000),
  at: z.string().max(40),
  lang: z.string().min(2).max(12),
  heard: z.string().max(MAX_TURN_CHARS),
  typed: z.boolean(),
  go_ahead: z.boolean(),
  local: z
    .array(
      z.object({
        kind: z.enum(LOCAL_KINDS),
        text: z.string().max(500),
        at: z.string().max(40),
        // Said in the session's place (channel.ts noteFallback). Read
        // leniently: a report PCP does not know must not cost the turn.
        fallback: z
          .object({
            reason: z.enum(FALLBACK_REASONS).catch("assistant_silent"),
            waited_ms: z.number().min(0).catch(0),
          })
          .nullish()
          .catch(null),
      }),
    )
    .max(50),
  handled_locally: z.boolean(),
  interrupted: z
    .object({
      say_id: z.string().regex(SAY_ID),
      spoken: part,
      unspoken: part,
      dropped: z.array(z.string().regex(SAY_ID)).max(50),
    })
    .nullable(),
  answer_to: z.string().regex(SAY_ID).nullable(),
  option_id: z.string().max(20).nullable(),
  session_id: SESSION_ID.nullable(),
  session_attached: z.boolean(),
  // Which server runs that session; left out by an app that knows of one.
  provider: PROVIDER_ID.nullish(),
  // The `n` of the turn this one takes the place of: only a plain chat takes
  // that back (chat.ts).
  edits: z.number().int().min(1).max(1_000_000).nullish(),
  // What the phone itself made of these words for the lines that wait: that
  // they change nothing, or that they do. It counts from the owner's bar for
  // it on (line-config.ts). Read leniently, as `fallback` is.
  waiting: z
    .object({
      verdict: z.enum(["keep", "drop"]),
      certainty: z.number().min(0).max(1),
      /** How long it took to decide. */
      ms: z.number().min(0).max(MAX_MEASURED_MS).nullish().catch(null),
    })
    .nullish()
    .catch(null),
  // What the owner sent along, each stored before this (files.ts).
  files: z
    .array(
      z.object({
        file_id: z.string().regex(FILE_ID),
        name: z.string().max(1_000),
      }),
    )
    .max(MAX_TURN_FILES)
    .nullish(),
})

export type TurnBody = z.infer<typeof TURN_BODY>

/**
 * A line the phone said by itself before the session spoke after the owner's
 * turn `turn`, posted as it is said.
 */
export const FALLBACK_BODY = z.object({
  text: z.string().min(1).max(MAX_FALLBACK_CHARS),
  at: z.string().max(40),
  turn: z.number().int().min(1).max(1_000_000),
  waited_ms: z.number().int().min(0).max(600_000),
  reason: z.enum(FALLBACK_REASONS).optional(),
})

export type FallbackBody = z.infer<typeof FALLBACK_BODY>

/** A file the owner sent along, as a handle; none when PCP has it no more. */
const TURN_FILE = z.object({
  name: z.string(),
  type: z.string().optional(),
  size: z.number().optional(),
  file: z.object({ $result: z.string() }).optional(),
  readableUntil: z.string().optional(),
})

export type TurnFile = z.infer<typeof TURN_FILE>

/**
 * A turn as the session sees it: each delivered once, oldest first. What is
 * empty, false or null is left out, since every answer stays in its context.
 */
export const SESSION_TURN = z.object({
  n: z.number().int(),
  at: z.string(),
  lang: z.string(),
  heard: z.string(),
  typed: z.literal(true).optional(),
  local: z
    .array(z.object({ kind: z.enum(LOCAL_KINDS), text: z.string() }))
    .optional(),
  handled_locally: z.literal(true).optional(),
  interrupted: z
    .object({ say_id: z.string(), spoken: z.string() })
    .optional()
    .describe("They cut that line off: the last words of it they heard."),
  answer_to: z.string().optional(),
  option: z.object({ id: z.string(), label: z.string() }).optional(),
  files: z
    .array(TURN_FILE)
    .optional()
    .describe(
      "What they sent along: pass file as it is where a tool of PCP's takes a file (view_image shows you a picture). One without file is gone: ask for it again.",
    ),
  not_said: z
    .array(z.string())
    .optional()
    .describe(
      "How lines of yours began that they did not hear, since they spoke first: answer both in one line.",
    ),
  changes_nothing: z
    .literal(true)
    .optional()
    .describe(
      "Their phone is certain that this changes nothing of what you were saying: your lines go on.",
    ),
  still_said: z
    .array(
      z.object({
        text: z.string(),
        how: z.enum(["kept", "trimmed", "adapted"]),
      }),
    )
    .optional()
    .describe(
      "Lines of yours they had not heard as they said this, which still fit and are said all the same: how each began, or all of it where PCP cut it shorter (trimmed) or put it a little differently (adapted). Do not say them again.",
    ),
})

export type SessionTurn = z.infer<typeof SESSION_TURN>

/** A turn as PCP keeps it until the session has it. */
export type KeptTurn = {
  n: number
  at: string
  lang: string
  heard: string
  typed: boolean
  go_ahead: boolean
  local: Array<{ kind: (typeof LOCAL_KINDS)[number]; text: string }>
  handled_locally: boolean
  /** `spoken`: the end of what was heard; the session wrote the line. */
  interrupted: { say_id: string; spoken: string } | null
  answer_to: string | null
  option: { id: string; label: string } | null
  files?: TurnFile[]
  /** The start of each line taken back, since they spoke before it began. */
  not_said?: string[]
  /** And of each that is said all the same, since it still fits. */
  still_said?: StillSaid[]
  /** The phone is certain that these words change no line that waits. */
  changes_nothing?: true
  /** And that they do: no model need be asked. */
  changes_something?: true
}

export type StillSaid = {
  text: string
  how: "kept" | "trimmed" | "adapted"
}

/**
 * The phone's words as PCP passes them on: control and invisible characters
 * out, and the tapped option named by the label PCP gave it.
 */
export function keptTurn(
  body: TurnBody,
  optionLabel: (sayId: string | null, optionId: string) => string | null,
  files: TurnFile[] = [],
): KeptTurn {
  const label =
    body.option_id !== null ? optionLabel(body.answer_to, body.option_id) : null

  return {
    n: body.n,
    at: body.at,
    lang: body.lang,
    heard: cleanSpoken(body.heard),
    typed: body.typed,
    local: body.local.map(({ kind, text }) => ({
      kind,
      text: cleanSpoken(text),
    })),
    handled_locally: body.handled_locally,
    interrupted: body.interrupted && {
      say_id: body.interrupted.say_id,
      spoken: lastWords(cleanSpoken(body.interrupted.spoken)),
    },
    answer_to: body.answer_to,
    option:
      body.option_id !== null && label !== null
        ? { id: body.option_id, label }
        : null,
    go_ahead: body.go_ahead,
    ...(body.waiting?.verdict === "keep" ? { changes_nothing: true } : {}),
    ...(body.waiting?.verdict === "drop" ? { changes_something: true } : {}),
    ...(files.length > 0 ? { files } : {}),
  }
}

/** What the phone made of it counts only from the owner's bar on. */
export const withBar = (body: TurnBody, bar: number): TurnBody =>
  body.waiting && body.waiting.certainty < bar
    ? { ...body, waiting: null }
    : body

/** A turn as the session's structured answer has it. */
export function sessionTurn(turn: KeptTurn): SessionTurn {
  return {
    n: turn.n,
    at: turn.at,
    lang: turn.lang,
    heard: turn.heard,
    ...(turn.typed ? { typed: true } : {}),
    ...(turn.local.length > 0 ? { local: turn.local } : {}),
    ...(turn.handled_locally ? { handled_locally: true } : {}),
    ...(turn.interrupted ? { interrupted: turn.interrupted } : {}),
    ...(turn.answer_to ? { answer_to: turn.answer_to } : {}),
    ...(turn.option ? { option: turn.option } : {}),
    ...(turn.files ? { files: turn.files } : {}),
    ...(turn.not_said ? { not_said: turn.not_said } : {}),
    ...(turn.changes_nothing ? { changes_nothing: true } : {}),
    ...(turn.still_said ? { still_said: turn.still_said } : {}),
  }
}
