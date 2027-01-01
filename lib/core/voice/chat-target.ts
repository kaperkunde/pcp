import type { VaultContext } from "../context"
import type { ChatGateway } from "./chat-config"
import { CHAT_KIND_INFO, CHAT_PATH } from "./chat-kinds"
import type { VoiceAuth } from "./providers"
import { endpointsWith, keyOf, type SpeechEndpoint } from "./target"

/**
 * What a chat gateway of the setting comes to now: where PCP asks it, how
 * its key is sent and whether it can answer. Read from the vault's rows on
 * each use, so one whose secret or endpoint is gone says so. Never a
 * secret's value: only upstream.ts reads one.
 */
export type ChatTarget = {
  baseUrl: string | null
  auth: VoiceAuth | null
  secret: { id: string; name: string } | null
  /** Another value of the key, another version. */
  version: string | null
  /** Why it cannot answer, in the owner's words; null when it can. */
  problem: string | null
}

export async function chatTarget(
  ctx: VaultContext,
  gateway: ChatGateway,
): Promise<ChatTarget> {
  const key = await keyOf(ctx, gateway.secretId)
  const target: ChatTarget = {
    baseUrl: CHAT_KIND_INFO[gateway.kind].baseUrl ?? gateway.baseUrl ?? null,
    auth: { header: "Authorization", prefix: "Bearer " },
    secret: key && { id: key.id, name: key.name },
    version: key?.version ?? null,
    problem: key ? null : "Its secret is gone.",
  }

  if (gateway.kind !== "endpoint") return target

  const endpoint = gateway.endpointId
    ? (await chatEndpoints(ctx, gateway.endpointId))[0]
    : undefined

  return {
    ...target,
    baseUrl: endpoint?.baseUrl ?? null,
    auth: endpoint?.auth ?? null,
    problem: !endpoint
      ? "Its API endpoint is gone, off, or has no chat operation."
      : // The owner said yes to this key at this address, and to no other.
        endpoint.secretId !== gateway.secretId ||
          endpoint.baseUrl !== gateway.baseUrl
        ? "Its address or key changed since you chose it: press Use for chats again."
        : target.problem,
  }
}

/**
 * The owner's API endpoints with an operation POST …/chat/completions whose
 * sign-in is one text secret in one header, at a public address: what the
 * voice rules ask of one that can speak (target.ts).
 */
export const chatEndpoints = (
  ctx: VaultContext,
  id?: string,
): Promise<SpeechEndpoint[]> =>
  endpointsWith(ctx, { path: CHAT_PATH, sender: "PCP" }, id)
