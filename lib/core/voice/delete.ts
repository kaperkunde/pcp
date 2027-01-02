import type { VaultContext } from "../context"
import { db } from "../db"
import { openRequestTool } from "../level-names"
import { closePendingRequests } from "../permission-close"
import { readArgsOf, withdrawPermission } from "../permissions"
import { isChat } from "./chat-kinds"
import { deleteChats } from "./chat-store"
import { deleteChannel, type SessionRef, shownElsewhere } from "./channel"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"
import { deleteVoiceFiles } from "./files"
import { deleteMeasured } from "./measure"
import { wasJoined } from "./joined"
import { sayFarewells } from "./session-join"
import {
  asLeft,
  forgetAnswers,
  type Removal,
  removeSession,
  REMOVAL_TOOLS,
  startedSessions,
} from "./sessions"

/**
 * Deleting voice conversations for good, for the owner's phone alone
 * (POST /conversations/delete; no tool does it). First what PCP keeps: the
 * channel with its turns, lines, status and waiting words (channel.ts), the
 * plain chats (chat-store.ts), the files the owner sent along (files.ts), what was measured of
 * its turns (measure.ts), and the phone's requests that carry
 * them. Then the sessions it started, which
 * their service deletes or, where it or the host cannot, archives; what does not go is
 * named in `left` and never keeps the rest from going. A session that was
 * there before the call and was only joined stays as it is (`kept`). Any
 * phone of the owner's may delete a conversation of another one. All of it
 * can be asked again.
 */

export type DeleteInput = {
  voice_id: string
  /** The session, where the phone knows it: PCP may have forgotten. */
  session_id: string | null
  provider?: string | null
  /**
   * Every session it was at, for an app that can switch: `joined` for one
   * that it did not start, which PCP keeps whether it is said or not.
   */
  sessions?: Array<{
    session_id: string
    provider: string | null
    joined: boolean
  }>
}

type Left = {
  /** The session behind it, or a permission request (`request_id`). */
  what: "session" | "request"
  code: VoiceError["code"]
  message: string
} & Record<string, unknown>

type SessionResult = {
  session_id: string | null
  result: Removal["result"]
}

export type Deleted = {
  voice_id: string
  deleted: true
  /** Open permission requests taken back. */
  withdrawn: number
  /** The first of `sessions`, for an app that knows of one. */
  session: SessionResult
  sessions: SessionResult[]
  left: Left[]
}

export async function deleteConversations(
  scope: VoiceScope,
  inputs: DeleteInput[],
): Promise<{ conversations: Deleted[] }> {
  const once = [...new Map(inputs.map((each) => [each.voice_id, each]))]
  // Every call ends at once, before anything is waited for; a request that
  // two of them show is the last one's to take back.
  const closed = once.map(([voiceId, input]) => ({
    input,
    open: deleteChannel(scope.vaultId, voiceId),
  }))

  return {
    conversations: await Promise.all(
      closed.map(({ input, open }) => finish(scope, input, open)),
    ),
  }
}

async function finish(
  scope: VoiceScope,
  input: DeleteInput,
  open: ReturnType<typeof deleteChannel>,
): Promise<Deleted> {
  const { voice_id: voiceId } = input
  await deleteVoiceFiles(scope.ctx, voiceId)
  await deleteMeasured(scope.ctx, voiceId)
  const chats = await deleteChats(scope.ctx, voiceId)
  const started = open ? await startedSessions(scope, open.channel) : []
  const sessions = new Map<string, SessionRef & { keep: boolean }>()
  const add = (sessionId: string, provider: string | null, keep: boolean) => {
    const known = sessions.get(sessionId)
    sessions.set(sessionId, {
      sessionId,
      provider: provider ?? known?.provider ?? null,
      keep: keep || (known?.keep ?? false),
    })
  }

  if (input.session_id) add(input.session_id, input.provider ?? null, false)
  for (const each of input.sessions ?? []) {
    add(each.session_id, each.provider, each.joined)
  }
  for (const each of started) {
    if (!(each instanceof VoiceError)) add(each.sessionId, each.provider, false)
  }
  for (const id of chats) add(id, null, false)
  for (const id of open?.channel.guests ?? []) add(id, null, true)
  for (const each of sessions.values()) {
    each.keep ||= await wasJoined(scope.ctx, voiceId, each.sessionId)
  }

  const left: Left[] = []
  for (const id of sessions.keys()) forgetAnswers(scope.vaultId, id)
  let withdrawn = await forgetRequests(
    scope.ctx,
    [voiceId, ...(open ? [open.channel.speakerId] : [])].concat(
      open ? [...open.channel.left.ids] : [],
      open?.channel.next?.speakerId ?? [],
    ),
    [...sessions.keys()],
    left,
  )

  for (const { id, tokenId } of open?.shown ?? []) {
    // The owner's chats share one token: a request on a call that goes on
    // may be that call's, and a session that is kept works on.
    const why = shownElsewhere(scope.vaultId, id)
      ? "Another open conversation shows this request too."
      : open!.channel.guests.size > 0
        ? "It may be of a session that works on."
        : null

    if (why) {
      left.push({
        what: "request",
        code: "conflict",
        message: why,
        request_id: id,
      })
      continue
    }

    const taken = await withdrawPermission(
      { ctx: scope.ctx, tokenId, publicUrl: scope.publicUrl },
      id,
    )
    if (!taken.isError) withdrawn++
  }

  if (open) await sayFarewells(scope, open.channel)

  const removals = await Promise.all([
    ...[...sessions.values()].map((each): Removal | Promise<Removal> =>
      // A plain chat is PCP's own, and gone by now (chat-store.ts).
      isChat(each.sessionId)
        ? { result: "deleted", session_id: each.sessionId }
        : each.keep
          ? { result: "kept", session_id: each.sessionId }
          : removeSession(scope, each),
    ),
    ...started.flatMap((each) =>
      each instanceof VoiceError ? [asLeft(each, null)] : [],
    ),
  ])

  for (const each of removals) {
    if (each.result !== "left") continue
    const { code, message, extra } = each.error
    left.push({
      ...extra,
      what: "session",
      code,
      message,
      session_id: each.session_id,
    })
  }

  const results = removals.map(({ session_id, result }) => ({
    session_id,
    result,
  }))

  return {
    voice_id: voiceId,
    deleted: true,
    withdrawn,
    session: results[0] ?? { session_id: null, result: "none" },
    sessions: results,
    left,
  }
}

/**
 * The phones' own calls of this conversation that asked the owner: starting
 * it, a turn, an answer. Their arguments hold the owner's words, so they are
 * taken back and then deleted, answered ones too. A request to put the
 * session away stays: it is what is left to do.
 */
async function forgetRequests(
  ctx: VaultContext,
  voiceIds: string[],
  sessionIds: string[],
  left: Left[],
): Promise<number> {
  const rows = await db().permissionRequest.findMany({
    where: {
      vaultId: ctx.vaultId,
      kind: "call",
      token: { voiceDevice: true },
    },
    select: { id: true, toolName: true, toolSealed: true },
  })
  let withdrawn = 0

  for (const row of rows) {
    if (REMOVAL_TOOLS.includes(openRequestTool(ctx, row))) continue
    const args = (await readArgsOf(ctx, row.id)) as { session_id?: unknown }
    const written = JSON.stringify(args)

    if (
      !sessionIds.some((id) => args.session_id === id) &&
      !voiceIds.some((id) => written.includes(id))
    ) {
      continue
    }

    withdrawn += await closePendingRequests(
      { id: row.id, vaultId: ctx.vaultId },
      "withdrawn",
    )
    const { count } = await db().permissionRequest.deleteMany({
      where: {
        id: row.id,
        vaultId: ctx.vaultId,
        status: { not: "running" },
      },
    })

    if (count === 0) {
      left.push({
        what: "request",
        code: "conflict",
        message: "You allowed this request and it is running now.",
        request_id: row.id,
      })
    }
  }

  return withdrawn
}
