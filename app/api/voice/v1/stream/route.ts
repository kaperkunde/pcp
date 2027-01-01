import { db } from "@/lib/core/db"
import { accessStands } from "@/lib/core/oauth-server/tokens"
import { watchApprovals } from "@/lib/core/voice/approvals"
import {
  deviceChannel,
  emit,
  openStream,
  sweep,
  type StreamSink,
} from "@/lib/core/voice/channel"
import { resumeChat } from "@/lib/core/voice/chat"
import {
  KNOCK_COLUMNS,
  knockStateOf,
  readKnock,
} from "@/lib/core/voice/knock-trust"
import {
  STREAM_HEARTBEAT_MS,
  STREAM_TOKEN_MARGIN_MS,
} from "@/lib/core/voice/limits"
import { refuseWhileStopping } from "@/lib/core/voice/restart"
import { voiceIdOf } from "@/lib/core/voice/route-params"
import { sessionsAccessMark } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** How often the token, what the owner lets it do and its levels are read. */
const LIVENESS_MS = 5_000

/**
 * The phone's live channel (contract 5.1): server-sent events of what to
 * say, what the session holds, the phone's own tools to run and the
 * requests that wait for the owner. It ends before the access token does,
 * and at once when the token is revoked.
 */
export const GET = voiceRoute({}, async (scope, _body, request) => {
  const { searchParams } = new URL(request.url)
  const voiceId = voiceIdOf(searchParams.get("voice_id") ?? undefined)
  watchApprovals()
  const channel = deviceChannel(scope.vaultId, scope.tokenId, voiceId)
  // Said here too: a session's start is forgotten when PCP restarts.
  if (searchParams.get("show") === "1") channel.canShow = true
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let detach: (() => void) | null = null
  let timers: Array<ReturnType<typeof setTimeout>> = []
  let done = false
  let shareKeys = scope.shareKeys
  let knock = (await readKnock(scope.ctx, scope.tokenId))?.state
  let access = await sessionsAccessMark(scope)
  refuseWhileStopping()
  const resume = await resumeChat(scope, channel)

  const write = (chunk: string) => {
    if (!done) controller?.enqueue(encoder.encode(chunk))
  }
  const finish = () => {
    if (done) return
    done = true
    for (const timer of timers) clearTimeout(timer)
    timers = []
    detach?.()
    try {
      controller?.close()
    } catch {
      // Already gone.
    }
  }
  const sink: StreamSink = {
    send(event, data, id) {
      write(
        `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      )
    },
    close: finish,
  }
  const bye = (reason: "token_expiring" | "revoked") => {
    sink.send("bye", { reason })
    finish()
  }

  const check = async () => {
    const row = await db().apiToken.findFirst({
      where: {
        id: scope.tokenId,
        vaultId: scope.vaultId,
        revokedAt: null,
        voiceDevice: true,
      },
      select: { expiresAt: true, voiceKeys: true, ...KNOCK_COLUMNS },
    })

    if (!row || (row.expiresAt && row.expiresAt <= new Date())) {
      bye("revoked")
      return
    }

    // This sign-in alone ended (a newer one took its place, or a refresh
    // token was used twice): the stream does not outlive it, and whether the
    // phone may come back is its refresh's to say.
    if (!(await accessStands(scope.accessId))) {
      bye("token_expiring")
      return
    }

    if (row.voiceKeys !== shareKeys || knockStateOf(row) !== knock) {
      shareKeys = row.voiceKeys
      knock = knockStateOf(row)
      emit(channel, "config_changed", { what: "token" })
    }

    const now = await sessionsAccessMark(scope)

    if (now !== access) {
      access = now
      emit(channel, "config_changed", { what: "sessions" })
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(next) {
      controller = next
      detach = openStream(channel, sink, request.headers.get("last-event-id"), {
        tokenExpiresAt: scope.expiresAt.toISOString(),
        shareKeys: scope.shareKeys,
      })
      resume()
      timers = [
        setInterval(() => {
          write(": hb\n\n")
          channel.lastUsed = Date.now()
          sweep()
        }, STREAM_HEARTBEAT_MS),
        setInterval(() => void check().catch(() => {}), LIVENESS_MS),
        setTimeout(
          () => bye("token_expiring"),
          Math.max(
            0,
            scope.expiresAt.getTime() - Date.now() - STREAM_TOKEN_MARGIN_MS,
          ),
        ),
      ]
      request.signal.addEventListener("abort", finish)
      if (request.signal.aborted) finish()
    },
    cancel: finish,
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      // Nginx and the like would hold the events back otherwise.
      "X-Accel-Buffering": "no",
    },
  })
})
