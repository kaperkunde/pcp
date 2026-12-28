import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { VOICE_ID } from "@/lib/core/voice/ids"
import { startSession } from "@/lib/core/voice/sessions"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), {
      message: "One line of visible characters.",
    })

const START = z.object({
  voice_id: z.string().regex(VOICE_ID),
  repo: z
    .string()
    .max(140)
    .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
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
  device_tools: z.array(z.enum(["time", "location", "calendar", "reminders"])),
})

/** Starts the call's session (contract 6.4), once per voice_id. */
export const POST = voiceRoute({ body: START }, async (scope, body) => {
  watchApprovals()
  const answer = await startSession(scope, {
    voiceId: body.voice_id,
    repo: body.repo,
    branch: body.branch,
    title: body.title,
    lang: body.lang,
    expressive: body.expressive,
    voiceTags: body.voice_tags,
    canShow: body.show,
    fillsIn: body.fills_in,
    deviceTools: body.device_tools,
  })

  return Response.json(answer, { status: 201 })
})
