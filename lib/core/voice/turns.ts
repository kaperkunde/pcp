import { z } from "zod"

import { PROVIDER_ID, SAY_ID, SESSION_ID, TURN_ID } from "./ids"
import { MAX_FALLBACK_CHARS, MAX_SAY_CHARS, MAX_TURN_CHARS } from "./limits"
import { cleanSpoken, lastWords } from "./turn-text"

/**
 * One turn of the owner's, as the phone posts it (contract 5.4) and as the
 * session is handed it (contract 7): pure shapes, and the step between.
 */

const LOCAL_KINDS = ["backchannel", "filler", "reply", "sound"] as const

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
})

export type TurnBody = z.infer<typeof TURN_BODY>

/**
 * A line the phone said by itself because the session did not speak in time
 * after the owner's turn `turn`, posted as it is said.
 */
export const FALLBACK_BODY = z.object({
  text: z.string().min(1).max(MAX_FALLBACK_CHARS),
  at: z.string().max(40),
  turn: z.number().int().min(1).max(1_000_000),
  waited_ms: z.number().int().min(0).max(600_000),
})

export type FallbackBody = z.infer<typeof FALLBACK_BODY>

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
}

/**
 * The phone's words as PCP passes them on: control and invisible characters
 * out, and the tapped option named by the label PCP gave it.
 */
export function keptTurn(
  body: TurnBody,
  optionLabel: (sayId: string | null, optionId: string) => string | null,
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
  }
}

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
  }
}
