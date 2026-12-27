import { z } from "zod"

import type { VaultContext } from "../context"
import { orqEndpointHeader, voiceProviderHeader } from "../upstream"
import { requireVoiceProvider } from "./config"
import { VoiceError } from "./errors"
import {
  MAX_LISTED_MODELS,
  MAX_ORQ_MODELS_BYTES,
  MAX_ORQ_MODELS_READ,
  MAX_VOICE_MODEL_CHARS,
  ORQ_MODELS_KEEP_MS,
  ORQ_MODELS_TIMEOUT_MS,
} from "./limits"
import { cleanLine, hasEmotionTags } from "./providers"
import { speechEndpoint, voiceTarget } from "./target"
import { read } from "./voices"

/**
 * The speech models of Orq for Settings → Voice: its public catalog
 * (GET /v2/model-catalog, asked without the key), marked with what the
 * workspace of the provider's key has turned on (GET /v2/models). Both are
 * untrusted: read against a schema, bounded, an entry that does not read
 * left out. Kept in memory for a short while, and never needed to save.
 */

export type OrqModel = {
  id: string
  name: string
  provider: string
  /** "$40 per million characters"; null where Orq's does not read as one. */
  price: string | null
  emotionTags: boolean
  /** Turned on in the owner's Orq workspace. */
  on: boolean
}

/** Orq's models, or why there are none; it never fails. */
export type OrqModels =
  { models: OrqModel[]; problem: null } | { models: null; problem: string }

// ---- What Orq answers -----------------------------------------------------------

const Entries = z.array(z.unknown()).max(MAX_ORQ_MODELS_READ)
const CATALOG = z.object({ data: Entries })
const WORKSPACE = Entries.nullable()

const Cost = z.object({
  cost: z.number().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  per: z.number().positive(),
  unit: z.enum(["characters", "tokens", "minutes", "seconds", "requests"]),
})
const Price = z.object({
  input: Cost.optional().catch(undefined),
  output: Cost.optional().catch(undefined),
})

const CatalogModel = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.object({ id: z.string() }),
  endpoints: z.array(z.string()),
  modalities: z.object({ output: z.array(z.string()) }),
  offering_of: z.string().nullish().catch(null),
  pricing: Price.extend({
    variants: z
      .array(Price.extend({ when: z.string() }))
      .optional()
      .catch(undefined),
  })
    .nullish()
    .catch(null),
})

const WorkspaceModel = z.object({ refId: z.string(), enabled: z.boolean() })

const PROVIDERS: Record<string, string> = {
  elevenlabs: "ElevenLabs",
  "google-ai": "Google AI",
  groq: "Groq",
  mistral: "Mistral",
  tensorix: "TensorX",
  togetherai: "Together AI",
}

function each<T>(entries: unknown[], schema: z.ZodType<T>): T[] {
  return entries.flatMap((entry) => {
    const one = schema.safeParse(entry)
    return one.success ? [one.data] : []
  })
}

/** Speech out, and at the speech endpoint: not a live or transcribing one. */
function speaks(model: z.infer<typeof CatalogModel>): boolean {
  return (
    model.endpoints.includes("audio") &&
    model.modalities.output.includes("audio")
  )
}

/** OpenAI ends its speech models on 6 January 2027, whoever routes them. */
function isOpenAi(model: z.infer<typeof CatalogModel>): boolean {
  return [model.id, model.offering_of ?? ""].some((id) =>
    id.split("/").slice(0, -1).includes("openai"),
  )
}

const UNITS = {
  characters: "million characters",
  tokens: "million tokens",
  minutes: "minute",
  seconds: "second",
  requests: "request",
}

/**
 * What it costs now. Orq keeps a price that starts on a date as a variant
 * ("request_unix >= 1798761600"), also once that date is past; the ones for
 * a tier or a batch are not what the phone asks for.
 */
function priceOf(
  pricing: z.infer<typeof CatalogModel>["pricing"],
  now: number,
): string | null {
  if (!pricing) return null
  let since = 0
  let { input, output } = pricing

  for (const variant of pricing.variants ?? []) {
    const from = Number(/^request_unix >= (\d{1,12})$/.exec(variant.when)?.[1])
    if (from > since && from * 1_000 <= now) {
      since = from
      input = variant.input
      output = variant.output
    }
  }

  const amount = ({ cost, currency, per, unit }: z.infer<typeof Cost>) => {
    const each = unit === "characters" || unit === "tokens" ? 1_000_000 : 1
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
      trailingZeroDisplay: "stripIfInteger",
    }).format((cost / per) * each)
  }

  if (input && output) {
    return input.unit === output.unit
      ? `${amount(input)} in, ${amount(output)} out per ${UNITS[input.unit]}`
      : `${amount(input)} per ${UNITS[input.unit]} in, ${amount(output)} per ${UNITS[output.unit]} out`
  }

  const only = input ?? output
  return only ? `${amount(only)} per ${UNITS[only.unit]}` : null
}

function listed(
  catalog: unknown[],
  workspace: unknown[],
  now: number,
): OrqModel[] {
  const on = new Set(
    each(workspace, WorkspaceModel)
      .filter((model) => model.enabled)
      .map((model) => model.refId),
  )
  const models = new Map<string, OrqModel>()

  for (const model of each(catalog, CatalogModel)) {
    const id = cleanLine(model.id, MAX_VOICE_MODEL_CHARS)
    // An id is saved and sent as it is, so one that has to be cleaned is none.
    if (!id || id !== model.id || !speaks(model) || isOpenAi(model)) continue

    models.set(id, {
      id,
      name: cleanLine(model.name, MAX_VOICE_MODEL_CHARS) ?? id,
      provider:
        PROVIDERS[model.provider.id] ??
        cleanLine(model.provider.id, MAX_VOICE_MODEL_CHARS) ??
        id.split("/")[0]!,
      price: priceOf(model.pricing, now),
      emotionTags: hasEmotionTags(id),
      on: on.has(id),
    })
  }

  return [...models.values()]
    .sort(
      (a, b) =>
        Number(b.on) - Number(a.on) ||
        a.provider.localeCompare(b.provider) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, MAX_LISTED_MODELS)
}

// ---- Asking it ------------------------------------------------------------------

/** By vault and what is asked with. In memory only. */
const kept = new Map<
  string,
  { version: string | null; until: number; answer: Promise<OrqModels> }
>()

type Access = Awaited<ReturnType<typeof voiceProviderHeader>>

/** For a voice provider, or an API endpoint not used for voice yet. */
export async function orqModels(
  ctx: VaultContext,
  of: { provider: string } | { endpoint: string },
): Promise<OrqModels> {
  try {
    const { version, access } =
      "provider" in of
        ? await providerAccess(ctx, of.provider)
        : { version: null, access: () => endpointAccess(ctx, of.endpoint) }
    const now = Date.now()
    const key = `${ctx.vaultId}\n${"provider" in of ? of.provider : of.endpoint}`

    for (const [one, { until }] of kept) if (until <= now) kept.delete(one)
    const was = kept.get(key)
    if (was?.version === version) return await was.answer

    const answer = access().then(ask).catch(failed)
    kept.set(key, { version, until: now + ORQ_MODELS_KEEP_MS, answer })
    return await answer
  } catch (error) {
    return failed(error)
  }
}

async function providerAccess(ctx: VaultContext, id: string) {
  const provider = await requireVoiceProvider(ctx, id)
  const { version, problem } = await voiceTarget(ctx, provider)
  // A key that is gone, or an endpoint that moved since the owner chose it.
  if (problem) throw new VoiceError("setup_required", problem)

  return {
    version,
    access: () =>
      provider.kind === "endpoint"
        ? endpointAccess(ctx, provider.endpointId!)
        : voiceProviderHeader(ctx, provider),
  }
}

async function endpointAccess(ctx: VaultContext, id: string): Promise<Access> {
  const endpoint = await speechEndpoint(ctx, id)
  if (!endpoint) throw new VoiceError("not_found", "That endpoint is gone.")
  return orqEndpointHeader(ctx, endpoint)
}

function failed(error: unknown): OrqModels {
  return {
    models: null,
    problem: `Orq's list of models could not be loaded, so these are the ones PCP knows.${
      // PCP's own words, never Orq's.
      error instanceof VoiceError ? ` ${error.message}` : ""
    }`,
  }
}

async function ask({ base, headers, sendOptions }: Access): Promise<OrqModels> {
  const signal = AbortSignal.timeout(ORQ_MODELS_TIMEOUT_MS)
  const catalog = new URL("/v2/model-catalog", base)
  catalog.searchParams.set("endpoint", "audio")
  catalog.searchParams.set("output_modality", "audio")

  const [{ data }, workspace] = await Promise.all([
    read(catalog.href, { signal }, sendOptions, CATALOG),
    read(
      new URL("/v2/models", base).href,
      { headers, signal },
      sendOptions,
      WORKSPACE,
      MAX_ORQ_MODELS_BYTES,
    ),
  ])
  const models = listed(data, workspace ?? [], Date.now())

  if (models.length === 0) {
    throw new VoiceError("upstream", "It names no speech model.")
  }

  return { models, problem: null }
}
