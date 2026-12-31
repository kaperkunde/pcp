import type { ZodType } from "zod"

import { VoiceError } from "./errors"
import { FILE_ID, PROVIDER_ID, SAY_ID, SESSION_ID, VOICE_ID } from "./ids"

/** The ids in a voice route's address, checked before anything else. */

function check(value: string | undefined, shape: RegExp, field: string) {
  if (!value || !shape.test(value)) {
    throw new VoiceError("validation", `${field} is not a valid id.`, { field })
  }

  return value
}

function parsed(value: string | undefined, shape: ZodType, field: string) {
  if (!value || !shape.safeParse(value).success) {
    throw new VoiceError("validation", `${field} is not a valid id.`, { field })
  }

  return value
}

export const voiceIdOf = (value: string | undefined) =>
  check(value, VOICE_ID, "voice_id")

export const sayIdOf = (value: string | undefined) =>
  check(value, SAY_ID, "say_id")

export const fileIdOf = (value: string | undefined) =>
  check(value, FILE_ID, "file_id")

export const sessionIdOf = (value: string | undefined) =>
  parsed(value, SESSION_ID, "session_id")

export const providerIdOf = (value: string | undefined) =>
  parsed(value, PROVIDER_ID, "provider")

/** The sessions service a request names (`?provider=`), or null. */
export function providerIn(request: Request): string | null {
  const named = new URL(request.url).searchParams.get("provider")
  return named === null ? null : providerIdOf(named)
}

/** A value a request names in its address, checked, or null. */
export function fieldIn(
  request: Request,
  field: string,
  shape: ZodType<string>,
): string | null {
  const named = new URL(request.url).searchParams.get(field)
  if (named === null) return null
  const parsed = shape.safeParse(named)

  if (!parsed.success) {
    throw new VoiceError("validation", `${field} is not valid.`, { field })
  }

  return parsed.data
}
