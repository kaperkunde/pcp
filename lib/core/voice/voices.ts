import { z } from "zod"

import type { SendInit, SendOptions } from "../openapi/transport"
import { send } from "../openapi/transport"
import { readCapped } from "../openapi/http"
import { voiceProviderHeader, voiceService } from "../upstream"
import { requireVoiceProvider } from "./config"
import type { VoiceScope } from "./device-token"
import { VoiceError, voiceSetupNeeded } from "./errors"
import {
  MAX_LISTED_VOICES,
  MAX_VOICE_LIST_BYTES,
  VOICE_LIST_TIMEOUT_MS,
} from "./limits"
import { kokoroLanguages, voicesFor } from "./providers"
import { voiceTarget } from "./target"

/**
 * The voices of a provider (GET /voice/providers/{id}/voices): asked by PCP
 * where the provider has a list and PCP may ask it (ElevenLabs, a
 * self-hosted voice), else the ones kept with it. An answer is untrusted:
 * read against a schema, bounded, and its words never quoted in an error.
 */

export type ListedVoice = {
  id: string
  name: string
  description: string | null
  languages: string[]
  preview_url: string | null
}

export type VoiceList = { voices: ListedVoice[]; complete: boolean }

export async function listVoices(
  scope: Pick<VoiceScope, "ctx" | "publicUrl">,
  providerId: string,
): Promise<VoiceList> {
  const { ctx, publicUrl } = scope
  const provider = await requireVoiceProvider(ctx, providerId)
  const target = await voiceTarget(ctx, provider)

  if (provider.kind === "elevenlabs" || provider.kind === "service") {
    if (target.problem) throw voiceSetupNeeded(publicUrl, target.problem)
    const signal = AbortSignal.timeout(VOICE_LIST_TIMEOUT_MS)

    if (provider.kind === "elevenlabs") {
      const { base, headers, sendOptions } = await voiceProviderHeader(
        ctx,
        provider,
      )
      return elevenLabsVoices(base, { headers, signal }, sendOptions)
    }

    const service = await voiceService(ctx, provider, publicUrl)
    const ask = () =>
      read(
        `${service.origin}/v1/audio/voices`,
        { signal },
        { dial: service.dial },
        SERVICE_VOICES,
      )
    const answer = await ask().catch(async (error: unknown) => {
      if (isUnreached(error) && (await service.wake())) return ask()
      throw error
    })

    return {
      voices: answer.voices.slice(0, MAX_LISTED_VOICES).map((voice) => {
        const { id, name } =
          typeof voice === "string" ? { id: voice, name: undefined } : voice
        return {
          id,
          name: name && name !== id ? name : spokenName(id),
          description: null,
          languages: kokoroLanguages(id),
          preview_url: null,
        }
      }),
      complete: answer.voices.length <= MAX_LISTED_VOICES,
    }
  }

  const kept =
    provider.voices ?? voicesFor(target.listsAs, target.defaultModel).voices
  const usual = target.defaultVoice

  return {
    voices: [
      ...(usual && !kept.some((voice) => voice.id === usual)
        ? [{ id: usual, name: usual }]
        : []),
      ...kept,
    ].map(({ id, name }) => ({
      id,
      name,
      description: null,
      languages: [],
      preview_url: null,
    })),
    complete: false,
  }
}

/** "af_heart" reads as "Heart". */
function spokenName(id: string): string {
  const word = id.replace(/^[a-z]{2}_/, "").replace(/_/g, " ")
  return word ? word[0]!.toUpperCase() + word.slice(1) : id
}

// ---- ElevenLabs -----------------------------------------------------------------

const Id = z.string().min(1).max(200)

const SERVICE_VOICES = z.object({
  voices: z
    .array(
      z.union([Id, z.object({ id: Id, name: z.string().max(200).nullish() })]),
    )
    .max(5_000),
})

const ELEVENLABS_VOICES = z.object({
  voices: z.array(
    z.object({
      voice_id: Id,
      name: z.string().min(1),
      description: z.string().nullish(),
      labels: z.record(z.string(), z.unknown()).nullish(),
      preview_url: z.string().nullish(),
      verified_languages: z
        .array(z.object({ language: z.string() }))
        .nullish()
        .catch(null),
    }),
  ),
  has_more: z.boolean().catch(false),
  next_page_token: z.string().max(2_000).nullish(),
})

const PAGE_SIZE = 100

async function elevenLabsVoices(
  base: string,
  init: SendInit,
  options: SendOptions,
): Promise<VoiceList> {
  const voices: ListedVoice[] = []
  let next: string | null = null

  do {
    const url = new URL("/v2/voices", base)
    url.searchParams.set("page_size", String(PAGE_SIZE))
    if (next) url.searchParams.set("next_page_token", next)
    const page: z.infer<typeof ELEVENLABS_VOICES> = await read(
      url.href,
      init,
      options,
      ELEVENLABS_VOICES,
    )

    for (const voice of page.voices) {
      const spoken = [
        voice.labels?.language,
        ...(voice.verified_languages ?? []).map((one) => one.language),
      ]
      voices.push({
        id: voice.voice_id,
        name: voice.name.slice(0, 100),
        description: voice.description?.slice(0, 300) || null,
        languages: [
          ...new Set(
            spoken.filter(
              (one): one is string =>
                typeof one === "string" && /^[a-z]{2,3}$/.test(one),
            ),
          ),
        ],
        preview_url: voice.preview_url?.startsWith("https://")
          ? voice.preview_url.slice(0, 1_000)
          : null,
      })
    }

    next =
      page.has_more && page.voices.length > 0
        ? (page.next_page_token ?? null)
        : null
  } while (next && voices.length < MAX_LISTED_VOICES)

  return { voices, complete: next === null }
}

// ---- One bounded question ---------------------------------------------------------

class Unreached extends VoiceError {}

function isUnreached(error: unknown): boolean {
  return error instanceof Unreached
}

/** Also orq-models.ts's: every list PCP asks a voice provider for. */
export async function read<T>(
  url: string,
  init: SendInit,
  options: SendOptions,
  schema: z.ZodType<T>,
  maxBytes = MAX_VOICE_LIST_BYTES,
): Promise<T> {
  const failed = (message: string) => new VoiceError("upstream", message)
  let body: Buffer

  try {
    const response = await send(url, init, options)

    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw failed(
        response.status === 401 || response.status === 403
          ? "The voice provider refused the key."
          : `The voice provider answered HTTP ${response.status}.`,
      )
    }

    const { bytes, truncated } = await readCapped(response, maxBytes)
    if (truncated) throw failed("The voice provider's list is too long.")
    body = bytes
  } catch (error) {
    if (error instanceof VoiceError) throw error
    // The socket's own words could name the address; the phone needs none.
    throw init.signal?.aborted
      ? new VoiceError("timeout", "The voice provider did not answer in time.")
      : new Unreached("upstream", "The voice provider could not be reached.")
  }

  try {
    return schema.parse(JSON.parse(body.toString("utf8")))
  } catch {
    throw failed("The voice provider's list could not be read.")
  }
}
