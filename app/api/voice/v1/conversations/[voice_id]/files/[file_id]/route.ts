import { deviceChannel } from "@/lib/core/voice/channel"
import { keepVoiceFile, voiceFileBytes } from "@/lib/core/voice/files"
import { FILE_RATE } from "@/lib/core/voice/limits"
import { fileIdOf, voiceIdOf } from "@/lib/core/voice/route-params"
import { cappedBody, voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * One file the owner sends along (contract 5.9): the body is its bytes. The
 * turn that names it comes after, and the same id again is the same file.
 */
export const PUT = voiceRoute(
  { limit: FILE_RATE },
  async (scope, _body, request, params) => {
    const voiceId = voiceIdOf(params.voice_id)
    const fileId = fileIdOf(params.file_id)
    // Before the body is read: a conversation that is not this phone's.
    deviceChannel(scope.vaultId, scope.tokenId, voiceId)
    const bytes = await cappedBody(request, await voiceFileBytes())

    await keepVoiceFile(scope, voiceId, fileId, {
      bytes: Buffer.from(bytes),
      contentType: request.headers.get("content-type"),
      name: new URL(request.url).searchParams.get("name") ?? "",
    })
  },
)
