import type { VaultContext } from "../context"
import { invalid } from "../errors"
import { getSetting, setSetting } from "../settings"
import { type SkillEntry, skillsFor } from "../skills"
import { MAX_CALL_SKILLS } from "./limits"

/**
 * The skills the owner chose for voice calls: the shared ones a session is
 * told to load as a call starts, and again once its context was compacted.
 * Kept by id, so a renamed skill stays chosen and a deleted one is gone.
 */

const VOICE_SKILLS = "voiceSkills"

const sharedSkills = (ctx: VaultContext): Promise<SkillEntry[]> =>
  skillsFor(ctx, null, null)

/** The chosen skills that are still there, in the owner's order. */
export async function readCallSkills(
  ctx: VaultContext,
): Promise<Array<{ id: string; name: string }>> {
  const stored = await getSetting(ctx, VOICE_SKILLS)
  if (!stored) return []

  const ids = JSON.parse(stored) as string[]
  const skills = await sharedSkills(ctx)

  return ids.flatMap((id) => {
    const found = skills.find((skill) => skill.id === id)
    return found ? [{ id, name: found.name }] : []
  })
}

/** Writes the owner's choice: shared skills only, at most a few. */
export async function writeCallSkills(
  ctx: VaultContext,
  skillIds: string[],
): Promise<void> {
  const ids = [...new Set(skillIds)]

  if (ids.length > MAX_CALL_SKILLS) {
    throw invalid(`Choose at most ${MAX_CALL_SKILLS} skills for voice calls.`)
  }

  const skills = await sharedSkills(ctx)

  if (!ids.every((id) => skills.some((skill) => skill.id === id))) {
    throw invalid("One of those skills is not there any more. Choose again.")
  }

  await setSetting(ctx, VOICE_SKILLS, ids.length ? JSON.stringify(ids) : null)
}
