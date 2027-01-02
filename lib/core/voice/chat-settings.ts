import { checkRateLimit } from "@kaperkunde/security"
import type { CallToolResult } from "@modelcontextprotocol/server"

import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, PcpError } from "../errors"
import { byName, SECRET_META_SELECT, secretName } from "../secret-meta"
import {
  type ChatGateway,
  chooseChatModel,
  readChatGateways,
} from "./chat-config"
import { CHAT_KIND_INFO, type ChatKind } from "./chat-kinds"
import { chatModels } from "./chat-models"
import { countChats } from "./chat-store"
import { chatEndpoints, chatTarget } from "./chat-target"
import { asVoiceError } from "./errors"
import { CHAT_LIST_RATE } from "./limits"
import { lineOutcomes } from "./line-check"
import {
  changeLineBars,
  type LineSettings,
  readLineSettings,
} from "./line-config"
import type { BarsChanged, ChatChanged, ChatsListed } from "./settings-tools"

/**
 * The chat gateways as Settings → Voice shows them, and as an assistant's two
 * tools read them and change the model of one (settings-server.ts). Keys are
 * named, never read, and no chat's words are here.
 */

export type ChatOverview = {
  gateways: Array<{
    id: string
    kind: ChatKind
    title: string
    name: string
    baseUrl: string | null
    /** The API endpoint it is. */
    server: { id: string; name: string } | null
    secret: { id: string; name: string } | null
    defaultModel: string
    problem: string | null
  }>
  /** API endpoints "Use for chats" would add, or mend one that changed. */
  candidates: Array<{
    id: string
    name: string
    baseUrl: string
    secret: { id: string; name: string }
    again: boolean
  }>
  secrets: Array<{ id: string; name: string }>
  /** How many chats PCP keeps. */
  kept: number
  /** Who decides about a line that waits (line-config.ts). */
  lines: LineSettings
}

export async function chatOverview(ctx: VaultContext): Promise<ChatOverview> {
  const [gateways, endpoints, rows, kept, lines] = await Promise.all([
    readChatGateways(ctx),
    chatEndpoints(ctx),
    db().secret.findMany({
      where: { vaultId: ctx.vaultId, kind: "text" },
      select: SECRET_META_SELECT,
    }),
    countChats(ctx),
    readLineSettings(ctx),
  ])
  const names = new Map(rows.map((row) => [row.id, secretName(ctx, row)]))

  return {
    gateways: await Promise.all(
      gateways.map(async (gateway) => {
        const { baseUrl, secret, problem } = await chatTarget(ctx, gateway)
        const endpoint = endpoints.find((one) => one.id === gateway.endpointId)

        return {
          id: gateway.id,
          kind: gateway.kind,
          title: CHAT_KIND_INFO[gateway.kind].title,
          name: gateway.name,
          baseUrl,
          server: endpoint ? { id: endpoint.id, name: endpoint.name } : null,
          secret,
          defaultModel: gateway.defaultModel ?? "",
          problem,
        }
      }),
    ),
    candidates: endpoints
      .filter(
        (endpoint) =>
          !gateways.some(
            (one) =>
              one.endpointId === endpoint.id &&
              one.baseUrl === endpoint.baseUrl &&
              one.secretId === endpoint.secretId,
          ),
      )
      .map(({ id, name, baseUrl, secretId }) => ({
        id,
        name,
        baseUrl,
        secret: { id: secretId, name: names.get(secretId) ?? "" },
        again: gateways.some((one) => one.endpointId === id),
      })),
    secrets: [...names].map(([id, name]) => ({ id, name })).sort(byName),
    kept,
    lines,
  }
}

// ---- An assistant's two tools ------------------------------------------------

function answer(value: object, text: string): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: value as Record<string, unknown>,
  }
}

/** A gateway by its id or its name, which only one has. */
async function named(ctx: VaultContext, given: string): Promise<ChatGateway> {
  const gateways = await readChatGateways(ctx)
  const wanted = given.toLowerCase()
  const found =
    gateways.find((one) => one.id === given) ??
    gateways.find((one) => one.name.toLowerCase() === wanted)
  if (found) return found

  const known = gateways.map((one) => `${one.id} (${one.name})`).join(", ")
  throw new PcpError(
    "not_found",
    `There is no such chat gateway. Set up: ${known || "none"}. Only the owner adds one, on Settings → Voice.`,
  )
}

async function modelsOf(ctx: VaultContext, gateway: ChatGateway) {
  if (
    !checkRateLimit(`voice-chat-models:${ctx.vaultId}`, CHAT_LIST_RATE).allowed
  ) {
    return {
      models: [],
      models_problem: "PCP asked for these often just now. Wait a minute.",
    }
  }

  try {
    return {
      models: (await chatModels(ctx, gateway)).map(({ id, name, context }) => ({
        id,
        name,
        context_tokens: context,
      })),
      models_problem: null,
    }
  } catch (error) {
    // PCP's own words, never the gateway's.
    const known = asVoiceError(error)
    if (!known) throw error
    return { models: [], models_problem: known.message }
  }
}

export async function listChatModels(
  ctx: VaultContext,
  { gateway: asked }: { gateway?: string },
): Promise<CallToolResult> {
  const gateways = asked
    ? [await named(ctx, asked)]
    : await readChatGateways(ctx)
  const lines = await readLineSettings(ctx)
  const value: ChatsListed = {
    gateways: await Promise.all(
      gateways.map(async (gateway) => {
        const { problem } = await chatTarget(ctx, gateway)
        return {
          id: gateway.id,
          name: gateway.name,
          kind: gateway.kind,
          ready: problem === null,
          problem,
          default_model: gateway.defaultModel ?? null,
        }
      }),
    ),
    waiting_lines: {
      gateway: lines.check
        ? ((await readChatGateways(ctx)).find(
            ({ id }) => id === lines.check!.gatewayId,
          )?.name ?? null)
        : null,
      model: lines.check?.model ?? null,
      ...barsOf(lines),
      outcomes: await lineOutcomes(ctx),
    },
    ...(asked ? await modelsOf(ctx, gateways[0]!) : {}),
  }

  return answer(
    value,
    [
      ...(value.gateways.length > 0
        ? value.gateways.map(
            (one) =>
              `${one.name} (${one.id}): ${one.default_model ? `a chat starts with ${one.default_model}` : "no model set, so the owner chooses one in the app"}${one.problem ? `; not ready: ${one.problem}` : ""}.`,
          )
        : [
            "No chat gateway is set up. The owner adds one on Settings → Voice.",
          ]),
      `When the owner says more while a line of a call waits: the phone decides where it is ${lines.phoneBar} certain or more, ${
        lines.check
          ? `else ${lines.check.model} does, from ${lines.modelBar} on. The last checks: ${
              Object.entries(value.waiting_lines.outcomes)
                .map(([outcome, times]) => `${outcome} ${times}`)
                .join(", ") || "none yet"
            }.`
          : "and no model is set to decide the rest: the owner chooses one on Settings → Voice."
      }`,
      ...(value.models
        ? [
            `Models: ${value.models.map(({ id, name }) => (id === name ? id : `${id} (${name})`)).join("; ") || "none known"}. Another can be set by its id.${value.models_problem ? ` ${value.models_problem}` : ""}`,
          ]
        : []),
    ].join("\n"),
  )
}

const barsOf = ({
  phoneBar,
  modelBar,
}: Pick<LineSettings, "phoneBar" | "modelBar">) => ({
  phone_bar: phoneBar,
  model_bar: modelBar,
})

export async function changeBars(
  ctx: VaultContext,
  { phone_bar, model_bar }: { phone_bar?: number; model_bar?: number },
): Promise<CallToolResult> {
  const { was, now } = await changeLineBars(
    ctx,
    { phoneBar: phone_bar, modelBar: model_bar },
    "assistant",
  )
  const value: BarsChanged = { before: barsOf(was), after: barsOf(now) }

  return answer(
    value,
    `Certain enough was ${was.phoneBar} for the phone and ${was.modelBar} for the model; it is now ${now.phoneBar} and ${now.modelBar}.`,
  )
}

export async function changeChatModel(
  ctx: VaultContext,
  { gateway: asked, model }: { gateway: string; model: string | null },
): Promise<CallToolResult> {
  const { id } = await named(ctx, asked)
  if (model !== null && !model.trim()) throw invalid("Name a model, or null.")
  const { was, now } = await chooseChatModel(ctx, id, model)
  const value: ChatChanged = {
    gateway: { id, name: now.name },
    before: was.defaultModel ?? null,
    after: now.defaultModel ?? null,
  }
  const shown = (one: string | null) => one ?? "no model of its own"

  return answer(
    value,
    `A new chat at ${now.name} started with ${shown(value.before)}; it now starts with ${shown(value.after)}. PCP did not try the model: a wrong name shows as the first thing said in a chat gets no answer.`,
  )
}
