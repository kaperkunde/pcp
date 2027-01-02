import { afterAnswer } from "../after-answer"
import { freeForWords } from "./background"
import { readCallSkills } from "./call-skills"
import {
  type Channel,
  deviceChannel,
  type Leg,
  notePage,
  setCallState,
  takeFarewells,
} from "./channel"
import { compactionIn } from "./compaction"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"
import { newVoiceId } from "./ids"
import { noteJoined } from "./joined"
import { pcpReach, requirePcpReach } from "./pcp-reach"
import { joinTask, leftTask, type SessionTaskInput } from "./session-task"
import {
  answerCall,
  callOnce,
  goTo,
  legFor,
  requireProvider,
  runsFreely,
  startTakes,
  statusOf,
  telling,
  text,
} from "./sessions"
import { tunedNow } from "./tuning-values"

/**
 * A call goes to a session that is there already, at any of the sessions
 * services: as it begins, or from another session during it. The session is
 * told with a message, never interrupted, and goes on with its work beside
 * the call; once the call leaves it, it is told that too. What the call left
 * keeps running, and its requests to the owner stay on the phone.
 */

export type JoinInput = SessionTaskInput & {
  provider: string | null
  sessionId: string
  /** Tell it what was said in the call so far. */
  wantsHandover: boolean
}

export type Joined = {
  provider: string
  session_id: string
  title: string
  /** What it was doing as the call came. */
  state: string
  /** What its service says it waits on, untrusted; null for nothing. */
  note: string | null
}

/** Whether this call's own start made that session. */
const startedHere = (channel: Channel, sessionId: string): boolean =>
  [...channel.starts.values()].some(
    (start) =>
      (start as { done?: { session_id: string | null } }).done?.session_id ===
      sessionId,
  )

export async function joinSession(
  scope: VoiceScope,
  input: JoinInput,
): Promise<Joined> {
  const { sessionId } = input
  const channel = deviceChannel(scope.vaultId, scope.tokenId, input.voiceId)
  if (input.canShow) channel.canShow = true
  const { server } = await requireProvider(scope, input.provider)
  const status = await statusOf(scope, sessionId, 1, server.id)
  notePage(channel, sessionId, text(status.session?.url, 2000))
  const answer: Joined = {
    provider: server.id,
    session_id: sessionId,
    title: text(status.session?.title, 200) ?? "",
    state: text(status.state, 40) ?? "unknown",
    note: text(status.pending_note) || null,
  }

  // Asked again, or the session the call is at: it knows.
  if (
    channel.sessionId === sessionId &&
    channel.call !== "ended" &&
    (channel.joined || startedHere(channel, sessionId))
  ) {
    if (channel.next?.sessionId === sessionId) channel.next = null
    return answer
  }

  if (status.state === "done") {
    throw new VoiceError("conflict", "That session is archived or over.")
  }

  const { connectors } = await startTakes(scope, server)
  requirePcpReach(server.name, await pcpReach(scope, server, connectors))
  const skills = (await readCallSkills(scope.ctx)).map(({ name }) => name)
  const leg = await legFor(
    scope,
    channel,
    `join\n${server.id}\n${sessionId}`,
    (): Omit<Leg, "key" | "busy" | "asked"> => ({
      // Never the phone's own id: a session before this one may have that.
      speakerId: newVoiceId(),
      provider: server.id,
      sessionId,
      guest: !startedHere(channel, sessionId),
      handover: input.wantsHandover ? channel.said : [],
      task: null,
      compacted: compactionIn(status) ?? null,
    }),
  )

  if (leg.busy) {
    throw new VoiceError("conflict", "The call is on its way there already.")
  }

  leg.task = {
    ...input,
    skills,
    // The same for a join made again, which the owner may have allowed.
    fallbackMs: leg.task?.fallbackMs ?? tunedNow(scope.vaultId).fallbackMs,
    voiceId: leg.speakerId,
    handover: leg.handover,
  }

  const wasOver = channel.call === "ended"

  try {
    await goTo(
      channel,
      leg,
      async () => {
        if (leg.guest) await noteJoined(scope.ctx, input.voiceId, sessionId)
        await telling(scope, sessionId, server.id, () =>
          answerCall(
            scope,
            server.id,
            `join\n${sessionId}\n${leg.speakerId}`,
            "send_message",
            async () => ({
              session_id: sessionId,
              message: joinTask(leg.task!),
            }),
          ),
        )
      },
      () => sessionId,
    )
    // They hung up meanwhile: it is told so, as any session is.
    if (!wasOver && !channel.deleted && channel.call === "ended") {
      setCallState(channel, "ended")
    }
    freeForWords(scope, channel, sessionId)
  } finally {
    // It may have spoken, and so taken the call, before this failed.
    await tellGuests(scope, channel)
  }

  if (channel.deleted) {
    if (channel.speakerId !== leg.speakerId) {
      channel.farewells.push({
        sessionId,
        provider: server.id,
        speakerId: leg.speakerId,
      })
    }
    await sayFarewells(scope, channel)
    throw new VoiceError("not_found", "That voice conversation was deleted.")
  }

  return answer
}

/** Tells the guests the call left, once the phone has its answer. */
export async function tellGuests(
  scope: VoiceScope,
  channel: Channel,
): Promise<void> {
  if (channel.farewells.length === 0) return
  const tell = () => sayFarewells(scope, channel)
  if (!afterAnswer(tell)) await tell()
}

/**
 * Only where the phone may write to a session without asking: a goodbye is
 * no reason to ask the owner anything, and a session that is not told hears
 * it from PCP the next time it speaks. It never fails what it follows.
 */
export async function sayFarewells(
  scope: VoiceScope,
  channel: Channel,
): Promise<void> {
  await Promise.all(
    takeFarewells(channel).map(async ({ sessionId, provider, speakerId }) => {
      try {
        const { server } = await requireProvider(scope, provider)
        if (!runsFreely(server, "send_message")) return
        await callOnce(
          scope,
          server.id,
          "send_message",
          { session_id: sessionId, message: leftTask(speakerId) },
          { rerun: true },
        )
      } catch (error) {
        console.error("[voice] a session was not told the call left it", error)
      }
    }),
  )
}
