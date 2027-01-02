import { z } from "zod"

import type { VaultContext } from "../context"
import { chatGatewayAccess } from "../upstream"
import { type ChatGateway } from "./chat-config"
import { chatListsAs } from "./chat-kinds"
import { chatTarget } from "./chat-target"
import { VoiceError } from "./errors"
import {
  CHAT_MODELS_KEEP_MS,
  CHAT_MODELS_TIMEOUT_MS,
  MAX_CHAT_MODEL_CHARS,
  MAX_CHAT_MODELS,
  MAX_ORQ_MODELS_BYTES,
} from "./limits"
import { cleanLine } from "./providers"
import { read } from "./voices"
import { tunedNow } from "./tuning-values"

/**
 * The models a chat gateway answers with, and how much each can read: for
 * the phone to choose from, and for how much of a chat is sent. Untrusted:
 * read against a schema, bounded, an entry that does not read left out. Kept
 * in memory for a few minutes, and never needed to chat.
 */

export type ChatModel = { id: string; name: string; context: number | null }

const List = z.object({ data: z.array(z.unknown()).max(50_000) })
const Workspace = z.array(z.unknown()).max(50_000).nullable()

const count = z.coerce
  .number()
  .int()
  .positive()
  .max(100_000_000)
  .nullish()
  .catch(null)
const words = z.string().nullish().catch(null)

/** OpenAI's own shape, and what gateways put beside it. */
const Model = z.object({
  id: z.string(),
  name: words,
  context_length: count,
  context_window: count,
  max_model_len: count,
  max_context_length: count,
  available_on_current_plan: z.boolean().nullish().catch(null),
  endpoints: z.array(z.string()).nullish().catch(null),
  modalities: z
    .object({ output: z.array(z.string()) })
    .nullish()
    .catch(null),
  architecture: z
    .object({ output_modalities: z.array(z.string()) })
    .nullish()
    .catch(null),
  features: z
    .object({ audio_output: z.unknown().optional() })
    .partial()
    .nullish()
    .catch(null),
  deprecated: z.unknown().optional(),
})

const WorkspaceModel = z.object({ refId: z.string(), enabled: z.boolean() })

function each<T>(entries: unknown[], schema: z.ZodType<T>): T[] {
  return entries.flatMap((entry) => {
    const one = schema.safeParse(entry)
    return one.success ? [one.data] : []
  })
}

/** Whether it writes text in a chat, as far as its list says. */
function chats(model: z.infer<typeof Model>): boolean {
  const out = model.modalities?.output ?? model.architecture?.output_modalities

  return (
    model.available_on_current_plan !== false &&
    model.deprecated !== true &&
    !model.features?.audio_output &&
    (!model.endpoints || model.endpoints.includes("chat")) &&
    (!out || out.includes("text")) &&
    // OpenAI's list says nothing but the id.
    !/(?:^|[/-])(?:embed|embedding|embeddings|tts|whisper|moderation|dall-e|rerank|transcribe)(?:$|[-/_])/i.test(
      model.id,
    )
  )
}

function listed(entries: unknown[], only?: ReadonlySet<string>): ChatModel[] {
  const models = new Map<string, ChatModel>()

  for (const model of each(entries, Model)) {
    const id = cleanLine(model.id, MAX_CHAT_MODEL_CHARS)
    // An id is sent as it is, so one that has to be cleaned is none.
    if (!id || id !== model.id || !chats(model)) continue
    if (only && !only.has(id)) continue
    models.set(id, {
      id,
      name: cleanLine(model.name ?? "", MAX_CHAT_MODEL_CHARS) ?? id,
      context:
        model.context_length ??
        model.context_window ??
        model.max_model_len ??
        model.max_context_length ??
        null,
    })
    if (models.size >= MAX_CHAT_MODELS) break
  }

  return [...models.values()]
}

type Access = Awaited<ReturnType<typeof chatGatewayAccess>>

async function ask(
  { base, headers, sendOptions }: Access,
  kind: ReturnType<typeof chatListsAs>,
): Promise<ChatModel[]> {
  const signal = AbortSignal.timeout(CHAT_MODELS_TIMEOUT_MS)
  const get = <T>(url: URL, schema: z.ZodType<T>, keyed = true) =>
    read(
      url.href,
      { signal, ...(keyed ? { headers } : {}) },
      sendOptions,
      schema,
      MAX_ORQ_MODELS_BYTES,
      "The chat gateway",
    )

  if (kind === "orq") {
    // As for voices (orq-models.ts): what Orq has, and of that what the
    // owner's workspace turned on. A key that may not read that has it all.
    const [{ data }, workspace] = await Promise.all([
      get(new URL("/v2/model-catalog", base), List, false),
      get(new URL("/v2/models", base), Workspace).catch(() => null),
    ])
    const on = new Set(
      each(workspace ?? [], WorkspaceModel)
        .filter(({ enabled }) => enabled)
        .map(({ refId }) => refId),
    )
    const models = on.size > 0 ? listed(data, on) : []
    return models.length > 0 ? models : listed(data)
  }

  const url = new URL(`${base.replace(/\/+$/, "")}/models`)
  if (kind === "featherless") {
    url.searchParams.set("available_on_current_plan", "true")
    url.searchParams.set("sort", "-popularity")
    url.searchParams.set("per_page", String(MAX_CHAT_MODELS))
  }
  return listed((await get(url, List)).data)
}

/** By vault and gateway, with what it was asked with. In memory only. */
const kept = new Map<
  string,
  { version: string; until: number; answer: Promise<ChatModel[]> }
>()

export async function chatModels(
  ctx: VaultContext,
  gateway: ChatGateway,
): Promise<ChatModel[]> {
  const { version, baseUrl, problem } = await chatTarget(ctx, gateway)
  if (problem || !baseUrl) {
    throw new VoiceError("setup_required", problem ?? "It has no address.")
  }

  const now = Date.now()
  for (const [one, { until }] of kept) if (until <= now) kept.delete(one)
  const key = `${ctx.vaultId}\n${gateway.id}`
  const asked = `${baseUrl}\n${version}`
  const was = kept.get(key)
  if (was?.version === asked) return was.answer

  const answer = chatGatewayAccess(ctx, gateway).then((access) =>
    ask(access, chatListsAs(baseUrl)),
  )
  kept.set(key, { version: asked, until: now + CHAT_MODELS_KEEP_MS, answer })
  // One that failed is asked again the next time.
  answer.catch(() => {
    if (kept.get(key)?.answer === answer) kept.delete(key)
  })
  return answer
}

/**
 * How much this model reads, where its gateway says so soon enough: an answer
 * waits for it. It never fails.
 */
export async function contextOf(
  ctx: VaultContext,
  gateway: ChatGateway,
  model: string,
): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined

  try {
    const models = await Promise.race([
      chatModels(ctx, gateway),
      new Promise<ChatModel[]>((resolve) => {
        timer = setTimeout(
          () => resolve([]),
          tunedNow(ctx.vaultId).chatContextMs,
        )
      }),
    ])
    return models.find(({ id }) => id === model)?.context ?? null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** Tests. */
export const forgetChatModels = (): void => kept.clear()
