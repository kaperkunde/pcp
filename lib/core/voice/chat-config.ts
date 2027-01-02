import { z } from "zod"

import type { VaultContext } from "../context"
import { invalid, notFound, PcpError } from "../errors"
import { newId } from "../ids"
import { getSetting, setSetting } from "../settings"
import {
  CHAT_GATEWAY_ID,
  CHAT_KIND_INFO,
  CHAT_KINDS,
  CHAT_PATH,
  type ChatKind,
} from "./chat-kinds"
import {
  checkKeyUrl,
  checkName,
  inTurn,
  listOf,
  parsed,
  requireTextSecret,
} from "./config"
import {
  MAX_CHAT_GATEWAYS,
  MAX_CHAT_MODEL_CHARS,
  MAX_VOICE_NAME_CHARS,
  MAX_VOICE_URL_CHARS,
} from "./limits"
import { cleanLine } from "./providers"

/**
 * The owner's chat gateways (Settings → Voice → Chats), the vault's sealed
 * setting `voiceChats`, by the rules of the voice providers beside it
 * (config.ts): it holds ids and no secret, only the owner puts one here, and
 * an address is never changed afterwards. Apart from theirs because a key
 * here is never one a phone may be handed: PCP asks the model itself
 * (chat.ts), and the value is read in upstream.ts alone.
 */

const SETTING_CHATS = "voiceChats"

export type ChatGateway = {
  /** "cg_…" */
  id: string
  kind: ChatKind
  name: string
  /**
   * openai_compatible: the address the owner typed. endpoint: the address
   * the endpoint had when they pressed "Use for chats"; one that moved since
   * asks for that press again.
   */
  baseUrl?: string
  /** The text secret that is the key; an endpoint's as it was then. */
  secretId: string
  endpointId?: string
  defaultModel?: string
  addedAt: string
}

const Id = z.string().min(1).max(100)

const GatewaySchema = z.object({
  id: z.string().regex(CHAT_GATEWAY_ID),
  kind: z.enum(CHAT_KINDS),
  name: z.string().min(1).max(MAX_VOICE_NAME_CHARS),
  baseUrl: z.string().min(1).max(MAX_VOICE_URL_CHARS).optional(),
  secretId: Id,
  endpointId: Id.optional(),
  defaultModel: z.string().min(1).max(MAX_CHAT_MODEL_CHARS).optional(),
  addedAt: z.string().max(40),
})

/** The vault's gateways; one that does not read as one counts as none. */
export async function readChatGateways(
  ctx: VaultContext,
): Promise<ChatGateway[]> {
  const value = parsed(await getSetting(ctx, SETTING_CHATS)) as {
    gateways?: unknown
  } | null

  return listOf(value?.gateways, GatewaySchema).slice(0, MAX_CHAT_GATEWAYS)
}

export async function requireChatGateway(
  ctx: VaultContext,
  id: string,
): Promise<ChatGateway> {
  const gateway = (await readChatGateways(ctx)).find((one) => one.id === id)
  if (!gateway) throw notFound("That chat gateway")
  return gateway
}

async function changeGateways<T>(
  ctx: VaultContext,
  change: (
    gateways: ChatGateway[],
  ) => Promise<{ gateways: ChatGateway[]; answer: T }>,
): Promise<T> {
  return inTurn(ctx, async () => {
    const { gateways, answer } = await change(await readChatGateways(ctx))
    await setSetting(
      ctx,
      SETTING_CHATS,
      gateways.length > 0
        ? JSON.stringify({
            gateways: gateways.map((one) => GatewaySchema.parse(one)),
          })
        : null,
    )
    return answer
  })
}

export function checkModel(input: string): string {
  const model = cleanLine(input, MAX_CHAT_MODEL_CHARS)
  if (!model) {
    throw invalid(
      `Keep the model under ${MAX_CHAT_MODEL_CHARS} characters, on one line.`,
    )
  }
  return model
}

/** An address PCP will send a key to, by the rules of a voice provider's. */
export const checkChatUrl = (input: string): string =>
  checkKeyUrl(input, { path: CHAT_PATH, sender: "PCP" })

export type NewChatGateway = {
  kind: ChatKind
  name?: string
  /** openai_compatible as typed; endpoint as chat-target.ts found it. */
  baseUrl?: string
  secretId: string
  endpointId?: string
  defaultModel?: string
}

export async function addChatGateway(
  ctx: VaultContext,
  input: NewChatGateway,
): Promise<ChatGateway> {
  return changeGateways(ctx, async (gateways) => {
    const { kind } = input
    const gateway: ChatGateway = {
      id: `cg_${newId()}`,
      kind,
      name: checkName(input.name || CHAT_KIND_INFO[kind].title),
      ...(kind === "openai_compatible"
        ? { baseUrl: checkChatUrl(input.baseUrl ?? "") }
        : kind === "endpoint"
          ? { baseUrl: input.baseUrl, endpointId: input.endpointId }
          : {}),
      secretId: input.secretId,
      ...(input.defaultModel
        ? { defaultModel: checkModel(input.defaultModel) }
        : {}),
      addedAt: new Date().toISOString(),
    }

    if (!gateway.secretId) {
      throw invalid("Choose the secret that holds the API key.")
    }

    if (
      gateways.some(
        (one) => one.name.toLowerCase() === gateway.name.toLowerCase(),
      )
    ) {
      throw new PcpError(
        "conflict",
        `You have a chat gateway called ${gateway.name} already. Give this one another name: your phone shows it.`,
      )
    }

    if (gateways.length >= MAX_CHAT_GATEWAYS) {
      throw new PcpError(
        "conflict",
        `PCP keeps at most ${MAX_CHAT_GATEWAYS} chat gateways. Remove one under Settings → Voice first.`,
      )
    }

    await requireTextSecret(ctx, gateway.secretId)
    return { gateways: [...gateways, gateway], answer: gateway }
  })
}

function changed(
  ctx: VaultContext,
  id: string,
  change: (was: ChatGateway, others: ChatGateway[]) => ChatGateway,
): Promise<ChatGateway> {
  return changeGateways(ctx, async (gateways) => {
    const was = gateways.find((one) => one.id === id)
    if (!was) throw notFound("That chat gateway")
    const answer = change(
      was,
      gateways.filter((one) => one.id !== id),
    )

    return {
      gateways: gateways.map((one) => (one.id === id ? answer : one)),
      answer,
    }
  })
}

/**
 * "Use for chats" pressed again on an endpoint that moved or got another key
 * since: the gateway it was stays, with what the owner just saw.
 */
export async function renewEndpointGateway(
  ctx: VaultContext,
  id: string,
  now: { baseUrl: string; secretId: string },
): Promise<ChatGateway> {
  await requireTextSecret(ctx, now.secretId)

  return changed(ctx, id, (was) => {
    if (was.kind !== "endpoint") throw notFound("That chat gateway")
    return { ...was, ...now }
  })
}

/** Never its kind, address or key: those are another gateway. */
export async function changeChatGateway(
  ctx: VaultContext,
  id: string,
  input: { name: string; defaultModel: string },
): Promise<ChatGateway> {
  return changed(ctx, id, ({ defaultModel: _was, ...rest }, others) => {
    const name = checkName(input.name)
    if (others.some((one) => one.name.toLowerCase() === name.toLowerCase())) {
      throw new PcpError("conflict", `Another chat gateway is called ${name}.`)
    }

    return {
      ...rest,
      name,
      ...(input.defaultModel
        ? { defaultModel: checkModel(input.defaultModel) }
        : {}),
    }
  })
}

/** The default model alone (an assistant's change, settings-server.ts). */
export async function chooseChatModel(
  ctx: VaultContext,
  id: string,
  model: string | null,
): Promise<{ was: ChatGateway; now: ChatGateway }> {
  let before: ChatGateway | null = null
  const now = await changed(ctx, id, (was) => {
    before = was
    const { defaultModel: _was, ...rest } = was
    return model === null ? rest : { ...rest, defaultModel: checkModel(model) }
  })

  return { was: before!, now }
}

/** Its secret stays under Secrets, and its chats stay with their text. */
export async function removeChatGateway(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  await changeGateways(ctx, async (gateways) => {
    if (!gateways.some((one) => one.id === id)) {
      throw notFound("That chat gateway")
    }
    return {
      gateways: gateways.filter((one) => one.id !== id),
      answer: undefined,
    }
  })
}
