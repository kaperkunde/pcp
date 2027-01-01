import { z } from "zod"

import { watchApprovals } from "@/lib/core/voice/approvals"
import { askForKnocks } from "@/lib/core/voice/knock"
import { endKnockTrust } from "@/lib/core/voice/knock-trust"
import { KNOCK_TRUST_RATE } from "@/lib/core/voice/limits"
import { voiceRoute } from "@/lib/server/voice-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** The phone asks the owner, on PCP's page, to trust its knocks. */
export const PUT = voiceRoute(
  {
    body: z.object({ public_key: z.string().max(200) }),
    limit: KNOCK_TRUST_RATE,
  },
  async (scope, { public_key }) => {
    watchApprovals()
    return askForKnocks(scope, public_key)
  },
)

/** The phone gives that up. */
export const DELETE = voiceRoute({ limit: KNOCK_TRUST_RATE }, (scope) =>
  endKnockTrust(scope.ctx, scope.tokenId),
)
