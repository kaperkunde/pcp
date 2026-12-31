import { randomBytes } from "node:crypto"

import { z } from "zod"

/**
 * The ids of a voice conversation: letters and digits that read out and
 * type without mistakes (no i, l, o or u), five random bits each. The phone
 * makes voice, turn and file ids, PCP the rest.
 */

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"
const CHARS = "[0-9a-hjkmnp-tv-z]"

export const VOICE_ID = new RegExp(`^vc_${CHARS}{26}$`)
export const TURN_ID = new RegExp(`^t_${CHARS}{16}$`)
export const FILE_ID = new RegExp(`^f_${CHARS}{26}$`)
export const SAY_ID = new RegExp(`^say_${CHARS}{12}$`)
export const CALL_ID = new RegExp(`^dc_${CHARS}{16}$`)
/** The phone's, for a switch during a call: any id it makes once. */
export const SWITCH_ID = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
/** A session's id, as its service names it, and the id of that server. */
export const SESSION_ID = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)
export const PROVIDER_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
/** A GitHub repository, as owner/name. */
export const REPO = z
  .string()
  .max(140)
  .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/)
export const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), {
      message: "One line of visible characters.",
    })

function random(length: number): string {
  // 32 characters: every byte's low five bits pick one, evenly.
  return Array.from(randomBytes(length), (byte) => ALPHABET[byte & 31]).join("")
}

export const newSayId = () => `say_${random(12)}`
export const newShowId = () => `show_${random(12)}`
export const newCallId = () => `dc_${random(16)}`
export const newEpoch = () => random(8)
/** The phone's to make, but for a session a call moves to (channel.ts). */
export const newVoiceId = () => `vc_${random(26)}`
/** The same one for the same hash (hex, of 26 bytes or more). */
export const voiceIdFrom = (hash: string) =>
  `vc_${Array.from(
    Buffer.from(hash, "hex").subarray(0, 26),
    (byte) => ALPHABET[byte & 31],
  ).join("")}`
/** The phone's; here for tests that play it (fake-phone.ts). */
export const newTurnId = () => `t_${random(16)}`
export const newFileId = () => `f_${random(26)}`
