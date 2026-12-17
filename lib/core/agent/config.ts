import { z } from "zod"

import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid } from "../errors"
import { OWN_SERVER_ID } from "../program-tools"
import { byName, SECRET_META_SELECT, secretName } from "../secret-meta"
import { getSetting, setSetting } from "../settings"
import {
  AGENT_DEFAULT_STEPS,
  AGENT_DEFAULT_TIMEOUT_MS,
  AGENT_LEGACY_DEFAULT_TIMEOUT_MS,
  AGENT_MAX_MODEL_CHARS,
  AGENT_MAX_STEPS,
  AGENT_MAX_TIMEOUT_MS,
  AGENT_MAX_TOOLS,
  AGENT_MAX_URL_CHARS,
  AGENT_MIN_STEPS,
  AGENT_MIN_TIMEOUT_MS,
} from "./limits"

/**
 * The owner's own AI agent (#237, Settings → AI agent): an OpenAI-compatible
 * chat-completions API, kept as the vault's setting SETTING_AI_AGENT. It
 * names the owner's secret by id and holds no value: upstream.ts
 * aiAgentProvider reads the key when a review or the page's test sends
 * something. Its features each have a switch; the first reviews permission
 * requests, with the Read tools the owner picked for it.
 */

export const SETTING_AI_AGENT = "aiAgent"

export const AGENT_PROVIDERS = [
  "openai",
  "openrouter",
  "anthropic",
  "custom",
] as const

export type AgentProvider = (typeof AGENT_PROVIDERS)[number]

/**
 * The presets' addresses. Anthropic's is its OpenAI-compatible endpoint,
 * which takes an API key from the Claude Console; never a Claude
 * subscription's sign-in token, which Anthropic's terms keep for its own
 * apps.
 */
export const AGENT_PRESETS: Record<
  Exclude<AgentProvider, "custom">,
  { title: string; url: string; model: string }
> = {
  openai: {
    title: "OpenAI",
    url: "https://api.openai.com/v1",
    model: "gpt-5-mini",
  },
  openrouter: {
    title: "OpenRouter",
    url: "https://openrouter.ai/api/v1",
    model: "",
  },
  anthropic: {
    title: "Anthropic",
    url: "https://api.anthropic.com/v1",
    model: "claude-sonnet-5-5",
  },
}

/** A tool the agent may call: one of the owner's, or PCP's own web_search. */
export type AgentToolPick = { serverId: string; tool: string }

/** PCP's own tools the agent may be given (by `serverId` OWN_SERVER_ID). */
export const AGENT_OWN_TOOLS = ["web_search"] as const

export type ReviewFeature = {
  on: boolean
  tools: AgentToolPick[]
  maxSteps: number
  timeoutMs: number
}

export type AiAgentConfig = {
  provider: AgentProvider
  /** Custom only: the base address the owner typed. */
  url?: string
  model: string
  /** A text secret: the API key. Null only for a custom address that takes none. */
  secretId: string | null
  features: { reviewRequests: ReviewFeature }
}

const Id = z.string().min(1).max(100)

const ConfigSchema = z.strictObject({
  provider: z.enum(AGENT_PROVIDERS),
  url: z.string().min(1).max(AGENT_MAX_URL_CHARS).optional(),
  model: z.string().min(1).max(AGENT_MAX_MODEL_CHARS),
  secretId: Id.nullable(),
  features: z.strictObject({
    reviewRequests: z.strictObject({
      on: z.boolean(),
      tools: z
        .array(
          z.strictObject({ serverId: Id, tool: z.string().min(1).max(200) }),
        )
        .max(AGENT_MAX_TOOLS),
      maxSteps: z.number().int().min(AGENT_MIN_STEPS).max(AGENT_MAX_STEPS),
      timeoutMs: z
        .number()
        .int()
        .min(AGENT_MIN_TIMEOUT_MS)
        .max(AGENT_MAX_TIMEOUT_MS),
    }),
  }),
})

/** The vault's agent, or null for none (also for a value that does not read). */
export async function readAgentConfig(
  ctx: VaultContext,
): Promise<AiAgentConfig | null> {
  const raw = await getSetting(ctx, SETTING_AI_AGENT)

  if (!raw) {
    return null
  }

  try {
    const parsed = ConfigSchema.safeParse(JSON.parse(raw))

    if (!parsed.success) {
      return null
    }

    // 60 seconds was the default the form first saved, not a choice (it
    // made reviews of slow models fail): it reads as today's default.
    const feature = parsed.data.features.reviewRequests

    if (feature.timeoutMs === AGENT_LEGACY_DEFAULT_TIMEOUT_MS) {
      feature.timeoutMs = AGENT_DEFAULT_TIMEOUT_MS
    }

    return parsed.data
  } catch {
    return null
  }
}

/** Whether permission requests are reviewed: an agent set up, the feature on. */
export function reviewsOn(
  config: AiAgentConfig | null,
): config is AiAgentConfig {
  return config?.features.reviewRequests.on === true
}

/** The chat-completions address a base address stands for. */
export function chatCompletionsUrl(base: string): string {
  const url = new URL(base)
  const path = url.pathname.replace(/\/+$/, "")

  url.pathname = path.endsWith("/chat/completions")
    ? path
    : `${path}/chat/completions`
  url.search = ""
  url.hash = ""
  return url.toString()
}

/** The base address the agent's requests go to. */
export function agentBaseUrl(config: AiAgentConfig): string {
  return config.provider === "custom"
    ? (config.url ?? "")
    : AGENT_PRESETS[config.provider].url
}

/** An address the owner typed, as http(s) with no credentials in it. */
export function checkAgentUrl(input: string): string {
  const trimmed = input.trim()
  let url: URL

  try {
    url = new URL(trimmed)
  } catch {
    throw invalid(
      "Enter the API's full base address, like https://llm.example.com/v1.",
    )
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("The address must start with http:// or https://.")
  }

  if (url.username || url.password) {
    throw invalid(
      "Leave the user name and password out of the address: choose a secret instead.",
    )
  }

  if (url.search || url.hash) {
    throw invalid("Leave query strings and fragments out of the address.")
  }

  if (trimmed.length > AGENT_MAX_URL_CHARS) {
    throw invalid(`Keep the address under ${AGENT_MAX_URL_CHARS} characters.`)
  }

  return trimmed.replace(/\/+$/, "")
}

/** The feature's settings as a first save makes them: on, no tools. */
export function defaultReviewFeature(): ReviewFeature {
  return {
    on: true,
    tools: [],
    maxSteps: AGENT_DEFAULT_STEPS,
    timeoutMs: AGENT_DEFAULT_TIMEOUT_MS,
  }
}

/**
 * The connection as the owner set it on the agent's page, checked: a
 * preset or an http(s) address, a model, a text secret of the vault
 * (required but for a custom address). Throws a message for the owner.
 */
export async function checkAgentConnection(
  ctx: VaultContext,
  input: Pick<AiAgentConfig, "provider" | "url" | "model" | "secretId">,
): Promise<Pick<AiAgentConfig, "provider" | "url" | "model" | "secretId">> {
  if (!AGENT_PROVIDERS.includes(input.provider)) {
    throw invalid("Choose a provider.")
  }

  const model = input.model.trim()

  if (!model) {
    throw invalid("Enter the model, as the provider names it.")
  }

  if (model.length > AGENT_MAX_MODEL_CHARS) {
    throw invalid(`Keep the model under ${AGENT_MAX_MODEL_CHARS} characters.`)
  }

  if (input.secretId) {
    const row = await db().secret.findFirst({
      where: { id: input.secretId, vaultId: ctx.vaultId },
      select: { kind: true },
    })

    if (row?.kind !== "text") {
      throw invalid("Choose the API key from your secrets.")
    }
  } else if (input.provider !== "custom") {
    throw invalid("Choose the secret that holds your API key.")
  }

  if (input.provider === "custom") {
    const url = checkAgentUrl(input.url ?? "")
    chatCompletionsUrl(url)
    return { provider: "custom", url, model, secretId: input.secretId }
  }

  return { provider: input.provider, model, secretId: input.secretId }
}

/**
 * The tools the owner ticked, checked against the vault: servers of its
 * own, or PCP's web_search; at most AGENT_MAX_TOOLS. Whether each is Read
 * is checked again at every call (tools.ts): a pick is never a promise.
 */
export async function checkAgentTools(
  ctx: VaultContext,
  picks: AgentToolPick[],
): Promise<AgentToolPick[]> {
  const unique = [
    ...new Map(
      picks.map((pick) => [`${pick.serverId}/${pick.tool}`, pick]),
    ).values(),
  ]

  if (unique.length > AGENT_MAX_TOOLS) {
    throw invalid(`Pick at most ${AGENT_MAX_TOOLS} tools.`)
  }

  const serverIds = [
    ...new Set(
      unique.map((pick) => pick.serverId).filter((id) => id !== OWN_SERVER_ID),
    ),
  ]
  const known = new Set(
    (
      await db().mcpServer.findMany({
        where: { vaultId: ctx.vaultId, id: { in: serverIds } },
        select: { id: true },
      })
    ).map((row) => row.id),
  )

  return unique.filter((pick) =>
    pick.serverId === OWN_SERVER_ID
      ? (AGENT_OWN_TOOLS as readonly string[]).includes(pick.tool)
      : known.has(pick.serverId),
  )
}

/** Writes the agent (null for none). */
export async function writeAgentConfig(
  ctx: VaultContext,
  config: AiAgentConfig | null,
): Promise<void> {
  await setSetting(
    ctx,
    SETTING_AI_AGENT,
    config ? JSON.stringify(ConfigSchema.parse(config)) : null,
  )
}

/** The vault's text secrets, to choose an API key from. */
export async function agentSecretChoices(
  ctx: VaultContext,
): Promise<Array<{ id: string; name: string }>> {
  const rows = await db().secret.findMany({
    where: { vaultId: ctx.vaultId, kind: "text" },
    select: SECRET_META_SELECT,
  })

  return rows
    .map((row) => ({ id: row.id, name: secretName(ctx, row) }))
    .sort(byName)
}
