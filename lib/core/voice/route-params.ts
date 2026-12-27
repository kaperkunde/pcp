import { VoiceError } from "./errors"
import { SAY_ID, VOICE_ID } from "./ids"

/** The ids in a voice route's address, checked before anything else. */

function check(value: string | undefined, shape: RegExp, field: string) {
  if (!value || !shape.test(value)) {
    throw new VoiceError("validation", `${field} is not a valid id.`, { field })
  }

  return value
}

export const voiceIdOf = (value: string | undefined) =>
  check(value, VOICE_ID, "voice_id")

export const sayIdOf = (value: string | undefined) =>
  check(value, SAY_ID, "say_id")

export const sessionIdOf = (value: string | undefined) =>
  check(value, /^[A-Za-z0-9_-]{1,200}$/, "session_id")
