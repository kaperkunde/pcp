import { pcpAccessState } from "../services/pcp-access"
import { serviceBehind } from "../services/services"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"

/**
 * Whether a session at a sessions service can use PCP, which is how it
 * hears and speaks in a call: one that cannot is a silent call. PCP knows it
 * of a service it runs itself (services/pcp-access.ts); of any other, and of
 * one whose definition does not say its sessions want PCP, it cannot tell.
 */

export type PcpReach = {
  /** "unknown": PCP cannot tell; the owner may have set it up by hand. */
  state: "ready" | "needs_access" | "unknown"
  /** Where the owner gives it access, for a service of PCP's own. */
  url: string | null
}

export async function pcpReach(
  scope: VoiceScope,
  server: { id: string },
  /** A session there gets the owner's connectors (sessions.ts startTakes). */
  connectors: boolean,
): Promise<PcpReach> {
  if (connectors) {
    return { state: "ready", url: null }
  }

  const service = await serviceBehind(scope.ctx, server.id)

  if (!service) {
    return { state: "unknown", url: null }
  }

  const { variables, token } = await pcpAccessState(service)

  if (token?.live) {
    return { state: "ready", url: null }
  }

  return {
    state: variables || token ? "needs_access" : "unknown",
    url: `${scope.publicUrl.replace(/\/+$/, "")}/servers/${service.server.id}#pcp-access`,
  }
}

const words = (name: string) =>
  `Sessions at ${name} have no access to PCP, so they cannot hear or speak in a call.`

/** Why a call to a session there would stay silent, with the way to fix it. */
export const pcpReachRefusal = (
  name: string,
  reach: PcpReach,
): VoiceError | null =>
  reach.state === "needs_access"
    ? new VoiceError("needs_owner", words(name), {
        url: reach.url,
        label: "Give it access in PCP",
        request_id: null,
        kind: "setup",
      })
    : null

export function requirePcpReach(name: string, reach: PcpReach): void {
  const refusal = pcpReachRefusal(name, reach)
  if (refusal) throw refusal
}

/** What a start says where PCP cannot tell but could set it up; else null. */
export function pcpReachNote(name: string, reach: PcpReach): string | null {
  return reach.state === "unknown" && reach.url
    ? `If this session stays silent, ${name} has no access to PCP: give it access at ${reach.url}`
    : null
}
