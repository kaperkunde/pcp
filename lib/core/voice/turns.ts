import { z } from "zod"

import { TURN_ID, SAY_ID } from "./ids"
import { MAX_FALLBACK_CHARS, MAX_SAY_CHARS, MAX_TURN_CHARS } from "./limits"
import { cleanSpoken } from "./turn-text"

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
  session_id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,200}$/)
    .nullable(),
  session_attached: z.boolean(),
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

/** A turn as the session sees it: each delivered once, oldest first. */
export const SESSION_TURN = z.object({
  n: z.number().int(),
  at: z.string(),
  lang: z.string(),
  heard: z.string(),
  typed: z.boolean(),
  local: z.array(z.object({ kind: z.enum(LOCAL_KINDS), text: z.string() })),
  handled_locally: z.boolean(),
  interrupted: z
    .object({ say_id: z.string(), spoken: z.string(), unspoken: z.string() })
    .nullable(),
  answer_to: z.string().nullable(),
  option: z.object({ id: z.string(), label: z.string() }).nullable(),
})

export type SessionTurn = z.infer<typeof SESSION_TURN>

/** A turn and what only its rendering says: the phone's "go ahead". */
export type KeptTurn = SessionTurn & { go_ahead: boolean }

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
      spoken: cleanSpoken(body.interrupted.spoken),
      unspoken: cleanSpoken(body.interrupted.unspoken),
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
export function sessionTurn({ go_ahead: _go, ...turn }: KeptTurn): SessionTurn {
  return turn
}
