import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { deviceChannel } from "@/lib/core/voice/channel"
import { cleanPrompt, leaving, startChat } from "@/lib/core/voice/chat"
import { isChatGateway } from "@/lib/core/voice/chat-kinds"
import { DEVICE_GROUPS } from "@/lib/core/voice/device/catalogue"
import { VoiceError } from "@/lib/core/voice/errors"
import {
  line,
  PROVIDER_ID,
  REPO,
  SWITCH_ID,
  VOICE_ID,
} from "@/lib/core/voice/ids"
import {
  DEFAULT_LISTED_SESSIONS,
  MAX_CHAT_PROMPT_CHARS,
  MAX_LISTED_SESSIONS,
} from "@/lib/core/voice/limits"
import { providerIn } from "@/lib/core/voice/route-params"
import { tellGuests } from "@/lib/core/voice/session-join"
import { openSessions } from "@/lib/core/voice/session-providers"
import { startSession } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const START = z.object({
  voice_id: z.string().regex(VOICE_ID),
  // A plain chat has none.
  repo: REPO.nullable(),
  branch: line(200).nullable(),
  title: line(200).nullable(),
  lang: z.enum(["en", "nl"]),
  expressive: z.boolean(),
  // Left out by an app that cannot switch voices within a line.
  voice_tags: z.boolean().optional(),
  // Left out by an app that cannot show links and rich text (`show` events).
  show: z.boolean().optional(),
  // Left out by an app that says no line itself when the session is silent.
  fills_in: z.boolean().optional(),
  // Left out by an app that does not answer each turn at once by itself.
  first_line: z.boolean().optional(),
  device_tools: z.array(z.enum(DEVICE_GROUPS)),
  // The rest is left out by an app that knows of one sessions service.
  provider: PROVIDER_ID.nullish(),
  model: line(200).nullish(),
  environment_id: line(200).nullish(),
  // The app's id for this switch to a new session, on a call that has one.
  switch_id: SWITCH_ID.nullish(),
  handover: z.boolean().optional(),
  // The owner's own instructions, for a plain chat only.
  system_prompt: z.string().max(MAX_CHAT_PROMPT_CHARS).nullish(),
})

/** The open sessions, at `?provider=` or at every sessions service. */
export const GET = voiceRoute(
  { limit: { max: 30, windowMs: 60_000 } },
  (scope, _body, request) => {
    const asked = new URL(request.url).searchParams.get("limit")
    const limit = asked === null ? DEFAULT_LISTED_SESSIONS : Number(asked)

    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LISTED_SESSIONS) {
      throw new VoiceError(
        "validation",
        `limit is a number from 1 to ${MAX_LISTED_SESSIONS}.`,
        { field: "limit" },
      )
    }

    return openSessions(scope, { provider: providerIn(request), limit })
  },
)

/**
 * Starts the call's session (contract 6.4), once per voice_id, and one more
 * per switch_id, which the call then goes to.
 */
export const POST = voiceRoute({ body: START }, async (scope, body) => {
  watchApprovals()
  const { voice_id: voiceId } = body
  const channel = deviceChannel(scope.vaultId, scope.tokenId, voiceId)

  if (isChatGateway(body.provider)) {
    const { provider } = body
    const chat = leaving(scope.ctx, channel, () =>
      startChat(scope, {
        voiceId,
        provider,
        model: body.model ?? null,
        prompt: cleanPrompt(body.system_prompt),
        lang: body.lang,
        canShow: body.show,
        firstLine: body.first_line,
        switchId: body.switch_id ?? null,
        wantsHandover: body.handover,
      }),
    )

    try {
      return Response.json(await chat, { status: 201 })
    } finally {
      await tellGuests(scope, channel)
    }
  }

  const { repo } = body

  if (repo === null) {
    throw new VoiceError(
      "validation",
      "A session needs a repository: name one as owner/name.",
      { field: "repo" },
    )
  }

  const start = leaving(scope.ctx, channel, () =>
    startSession(scope, {
      voiceId,
      repo,
      branch: body.branch,
      title: body.title,
      lang: body.lang,
      expressive: body.expressive,
      voiceTags: body.voice_tags,
      canShow: body.show,
      fillsIn: body.fills_in,
      firstLine: body.first_line,
      deviceTools: body.device_tools,
      provider: body.provider,
      model: body.model,
      environmentId: body.environment_id,
      switchId: body.switch_id,
      wantsHandover: body.handover,
    }),
  )

  try {
    return Response.json(await start, { status: 201 })
  } finally {
    // The new session may have the call even where its start says it failed.
    await tellGuests(scope, channel)
  }
})
