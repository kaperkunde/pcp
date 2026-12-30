import type { VaultContext } from "../context"
import { readCallSkills } from "./call-skills"
import { type Channel, noteCompacted } from "./channel"
import { rulesAgain } from "./session-task"

/**
 * A session on a call whose context was compacted keeps only a summary of
 * the call's rules. The sessions service says when that last happened;
 * noticed here, the rules go with the next thing the session gets, once per
 * compaction (channel.ts).
 */

/** A compaction as the service names it: when, and at which event. */
export type Compaction = { seq: number | null; at: string | null }

/**
 * The last compaction a status names: null for none, undefined from a
 * service that does not say.
 */
export function compactionIn(status: object): Compaction | null | undefined {
  if (!("last_compaction" in status)) return undefined
  const last = status.last_compaction

  if (typeof last !== "object" || last === null) return null
  const { seq, at } = last as { seq?: unknown; at?: unknown }
  const found = {
    seq: typeof seq === "number" ? seq : null,
    at: typeof at === "string" ? at : null,
  }

  return found.seq === null && found.at === null ? null : found
}

/** Whether `next` came after `known`: a slow, older answer changes nothing. */
function isLater(next: Compaction, known: Compaction): boolean {
  if (next.seq !== null && known.seq !== null) return next.seq > known.seq
  if (next.at !== null && known.at !== null) return next.at > known.at
  return false
}

/**
 * What a status says of the session of a call. The first compaction PCP sees
 * counts too: it wrote the session's first message, or it restarted and
 * cannot know whether the rules were given again since.
 */
export async function noticeCompaction(
  ctx: VaultContext,
  channel: Channel,
  sessionId: string,
  last: Compaction,
): Promise<void> {
  const isNew = () =>
    channel.sessionId === sessionId &&
    channel.call !== "ended" &&
    (channel.compacted?.sessionId !== sessionId ||
      isLater(last, channel.compacted))

  if (!isNew()) return
  const skills = (await readCallSkills(ctx)).map((skill) => skill.name)

  // Another look may have noticed it meanwhile.
  if (!isNew()) return
  noteCompacted(channel, {
    sessionId,
    ...last,
    rules: rulesAgain({
      // What PCP knows of a call whose start it forgot.
      lang: channel.lang,
      expressive: false,
      canShow: channel.canShow,
      deviceTools: [],
      ...channel.task,
      voiceId: channel.speakerId,
      skills,
    }),
  })
}
