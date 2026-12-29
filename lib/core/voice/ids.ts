import { randomBytes } from "node:crypto"

/**
 * The ids of a voice conversation: letters and digits that read out and
 * type without mistakes (no i, l, o or u), five random bits each. The phone
 * makes voice and turn ids, PCP the rest.
 */

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"
const CHARS = "[0-9a-hjkmnp-tv-z]"

export const VOICE_ID = new RegExp(`^vc_${CHARS}{26}$`)
export const TURN_ID = new RegExp(`^t_${CHARS}{16}$`)
export const SAY_ID = new RegExp(`^say_${CHARS}{12}$`)
export const CALL_ID = new RegExp(`^dc_${CHARS}{16}$`)

function random(length: number): string {
  // 32 characters: every byte's low five bits pick one, evenly.
  return Array.from(randomBytes(length), (byte) => ALPHABET[byte & 31]).join("")
}

export const newSayId = () => `say_${random(12)}`
export const newShowId = () => `show_${random(12)}`
export const newCallId = () => `dc_${random(16)}`
export const newEpoch = () => random(8)
/** The phone's to make; here for tests that play it (fake-phone.ts). */
export const newVoiceId = () => `vc_${random(26)}`
export const newTurnId = () => `t_${random(16)}`
