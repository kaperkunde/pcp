import type { VaultContext } from "../context"
import { db } from "../db"
import { openRequestTool } from "../level-names"
import { closePendingRequests } from "../permission-close"
import { readArgsOf, withdrawPermission } from "../permissions"
import { deleteChannel, shownElsewhere } from "./channel"
import type { VoiceScope } from "./device-token"
import type { VoiceError } from "./errors"
import {
  forgetAnswers,
  type Removal,
  removeBehind,
  REMOVAL_TOOLS,
  settledStart,
} from "./sessions"

/**
 * Deleting voice conversations for good, for the owner's phone alone
 * (POST /conversations/delete; no tool does it). First what PCP keeps: the
 * channel with its turns, lines, status and waiting words (channel.ts), and
 * the phone's requests that carry them. Then the session behind it, which
 * its service deletes or, where it cannot, archives; what does not go is
 * named in `left` and never keeps the rest from going. Any phone of the
 * owner's may delete a conversation of another one. All of it can be asked
 * again.
 */

export type DeleteInput = {
  voice_id: string
  /** The session, where the phone knows it: PCP may have forgotten. */
  session_id: string | null
}

type Left = {
  /** The session behind it, or a permission request (`request_id`). */
  what: "session" | "request"
  code: VoiceError["code"]
  message: string
} & Record<string, unknown>

export type Deleted = {
  voice_id: string
  deleted: true
  /** Open permission requests taken back. */
  withdrawn: number
  session: {
    session_id: string | null
    result: Removal["result"]
  }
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
  { voice_id: voiceId, session_id: named }: DeleteInput,
  open: ReturnType<typeof deleteChannel>,
): Promise<Deleted> {
  const start = open && (await settledStart(scope, open.channel))
  const sessionId =
    named ?? (start && "session_id" in start ? start.session_id : null)
  const left: Left[] = []

  if (sessionId) forgetAnswers(scope.vaultId, sessionId)
  let withdrawn = await forgetRequests(scope.ctx, voiceId, sessionId, left)
  const speaker = open?.channel.speakerTokenId

  for (const id of speaker ? open.shown : []) {
    // The owner's chats share one token: a request on a call that goes on
    // may be that call's.
    if (shownElsewhere(scope.vaultId, id)) {
      left.push({
        what: "request",
        code: "conflict",
        message: "Another open conversation shows this request too.",
        request_id: id,
      })
      continue
    }

    const taken = await withdrawPermission(
      { ctx: scope.ctx, tokenId: speaker!, publicUrl: scope.publicUrl },
      id,
    )
    if (!taken.isError) withdrawn++
  }

  const session = await removeBehind(scope, named, start)

  if (session.result === "left") {
    const { code, message, extra } = session.error
    left.push({ ...extra, what: "session", code, message })
  }

  return {
    voice_id: voiceId,
    deleted: true,
    withdrawn,
    session: { session_id: session.session_id, result: session.result },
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
  voiceId: string,
  sessionId: string | null,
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

    if (
      !(sessionId && args.session_id === sessionId) &&
      !JSON.stringify(args).includes(voiceId)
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
