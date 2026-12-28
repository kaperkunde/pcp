import {
  MAX_VOICE_ID_CHARS,
  MAX_VOICE_MODEL_CHARS,
  MAX_VOICE_NAME_CHARS,
} from "./limits"

/**
 * The voice providers PCP knows (Settings → Voice): for each kind how the
 * phone speaks with it (its driver), what its key goes in, and for a preset
 * its address and models. Pure: no request, no secret, no database.
 *
 * Models and features as the providers' own documentation had them on
 * 27 December 2026:
 * - ElevenLabs: elevenlabs.io/docs/overview/models. The phone speaks over
 *   the text-to-speech socket (stream-input), which takes neither the v3
 *   nor the v4 models, so those are not offered.
 * - Orq: docs.orq.ai/ai-gateway/features/multimodal. It also routes OpenAI's
 *   speech models, which OpenAI ends on 6 January 2027: not offered. The
 *   ones here are what Settings shows until Orq's own list is there
 *   (orq-models.ts).
 */

export const VOICE_KINDS = [
  "elevenlabs",
  "orq",
  "openai_compatible",
  "service",
  "endpoint",
] as const

export type VoiceKind = (typeof VOICE_KINDS)[number]

/** The kinds whose key is a secret picked or typed for voice. */
export const KEYED_KINDS = ["elevenlabs", "orq", "openai_compatible"] as const
export type KeyedKind = (typeof KEYED_KINDS)[number]

export function isKeyedKind(kind: string): kind is KeyedKind {
  return (KEYED_KINDS as readonly string[]).includes(kind)
}

/** How the phone speaks: straight to the provider, or through PCP. */
export type VoiceDriver = "elevenlabs_ws" | "openai_speech" | "pcp_relay"

export type VoiceModel = {
  id: string
  label: string
  /** What the provider says of when each word is spoken. */
  timestamps: "char" | "word" | "none"
  emotion_tags: boolean
  /** ISO 639-1; empty where PCP does not know. */
  languages: string[]
}

export type VoiceOption = { id: string; name: string }

export type VoiceAuth = { header: string; prefix: string }

type KindInfo = {
  title: string
  driver: VoiceDriver
  /** A preset's address, the one PCP and the phone use. */
  baseUrl: string | null
  auth: VoiceAuth | null
  models: VoiceModel[]
  /** Only the models above: the driver takes no other. */
  closed: boolean
  defaultModel: string | null
  defaultVoice: string | null
  /** The voices of a provider PCP cannot ask. */
  voices: VoiceOption[]
}

const BEARER: VoiceAuth = { header: "Authorization", prefix: "Bearer " }

const MULTILINGUAL_V2 = (
  "en ja zh de hi fr ko pt it es id nl tr fil pl sv bg ro ar cs el fi hr " +
  "ms sk da ta uk ru"
).split(" ")
const FLASH_V2_5 = [...MULTILINGUAL_V2, "hu", "no", "vi"]

const named = (names: string): VoiceOption[] =>
  names
    .split(" ")
    .map((id) => ({ id, name: id[0]!.toUpperCase() + id.slice(1) }))

export const VOICE_KIND_INFO: Record<VoiceKind, KindInfo> = {
  elevenlabs: {
    title: "ElevenLabs",
    driver: "elevenlabs_ws",
    baseUrl: "https://api.elevenlabs.io",
    auth: { header: "xi-api-key", prefix: "" },
    models: [
      {
        id: "eleven_flash_v2_5",
        label: "Flash v2.5",
        timestamps: "char",
        emotion_tags: false,
        languages: FLASH_V2_5,
      },
      {
        id: "eleven_multilingual_v2",
        label: "Multilingual v2",
        timestamps: "char",
        emotion_tags: false,
        languages: MULTILINGUAL_V2,
      },
      {
        id: "eleven_flash_v2",
        label: "Flash v2 (English)",
        timestamps: "char",
        emotion_tags: false,
        languages: ["en"],
      },
    ],
    closed: true,
    defaultModel: "eleven_flash_v2_5",
    defaultVoice: null,
    voices: [],
  },
  orq: {
    title: "Orq",
    driver: "openai_speech",
    baseUrl: "https://api.orq.ai/v3/router",
    auth: BEARER,
    models: [
      {
        id: "elevenlabs/eleven_flash_v2_5",
        label: "ElevenLabs Flash v2.5",
        timestamps: "none",
        emotion_tags: false,
        languages: FLASH_V2_5,
      },
      {
        id: "elevenlabs/eleven_multilingual_v2",
        label: "ElevenLabs Multilingual v2",
        timestamps: "none",
        emotion_tags: false,
        languages: MULTILINGUAL_V2,
      },
    ],
    closed: false,
    defaultModel: "elevenlabs/eleven_flash_v2_5",
    defaultVoice: "sarah",
    voices: named(
      "aria roger sarah laura charlie george callum river liam charlotte " +
        "alice matilda will jessica eric chris brian daniel lily bill",
    ),
  },
  openai_compatible: {
    title: "OpenAI-compatible",
    driver: "openai_speech",
    baseUrl: null,
    auth: BEARER,
    models: [],
    closed: false,
    defaultModel: null,
    defaultVoice: null,
    voices: [],
  },
  endpoint: {
    title: "API endpoint",
    driver: "openai_speech",
    baseUrl: null,
    auth: null,
    models: [],
    closed: false,
    defaultModel: null,
    defaultVoice: null,
    voices: [],
  },
  service: {
    title: "Self-hosted",
    driver: "pcp_relay",
    baseUrl: null,
    auth: null,
    models: [],
    closed: false,
    defaultModel: null,
    defaultVoice: null,
    voices: [],
  },
}

/** The image of PCP's common item kokoro-tts, by its repository's name. */
export const KOKORO_IMAGE = "kokoro-fastapi"

/** What a Kokoro voice speaks, by the first letter of its id. */
const KOKORO_LANGUAGES: Record<string, string> = {
  a: "en",
  b: "en",
  e: "es",
  f: "fr",
  h: "hi",
  i: "it",
  j: "ja",
  p: "pt",
  z: "zh",
}

export const KOKORO_MODEL: VoiceModel = {
  id: "kokoro",
  label: "Kokoro",
  timestamps: "word",
  emotion_tags: false,
  languages: [...new Set(Object.values(KOKORO_LANGUAGES))],
}
export const KOKORO_VOICE = "af_heart"

export function kokoroLanguages(voice: string): string[] {
  const language = /^[a-z][fm]_/.test(voice)
    ? KOKORO_LANGUAGES[voice[0]!]
    : undefined
  return language ? [language] : []
}

/**
 * The models that act out PCP's tone tags (turn-text.ts), whoever routes
 * them: ElevenLabs' v3 and v4, by its models page and its prompting guide.
 * Others have cues written in another way (Gemini 3.8's <laugh>, Voxtral's
 * [emotion=happy]) and would read PCP's aloud, so they count as having none.
 */
const TAGGED_MODEL = /(^|\/)eleven_(v3|v3_conversational|v4|v4_turbo)$/

export function hasEmotionTags(model: string): boolean {
  return TAGGED_MODEL.test(model)
}

/**
 * Whose voices a routed model speaks with, by its id: all before the
 * model's own name, "togetherai/cartesia" of "togetherai/cartesia/sonic-3",
 * without the workspace a private one starts with ("mine@elevenlabs/x").
 */
export function voiceFamily(model: string): string {
  return model
    .slice(0, Math.max(0, model.lastIndexOf("/")))
    .replace(/^[^/@]*@/, "")
}

/**
 * The voices PCP keeps for a kind, and the usual one, for this model: Orq's
 * are ElevenLabs', and no other maker's model speaks with them.
 */
export function voicesFor(
  kind: VoiceKind,
  model: string | null,
): { voices: VoiceOption[]; usual: string | null } {
  const { voices, defaultVoice } = VOICE_KIND_INFO[kind]

  return kind === "orq" && model && voiceFamily(model) !== "elevenlabs"
    ? { voices: [], usual: null }
    : { voices, usual: defaultVoice }
}

/**
 * A provider's models: the preset's, and the one the owner chose beside
 * them, of which PCP knows only whether it acts out tone tags.
 */
export function modelsOf(
  kind: VoiceKind,
  chosen: string | undefined,
  { kokoro = false }: { kokoro?: boolean } = {},
): VoiceModel[] {
  const known = kokoro ? [KOKORO_MODEL] : VOICE_KIND_INFO[kind].models

  return !chosen || known.some((model) => model.id === chosen)
    ? known
    : [
        ...known,
        {
          id: chosen,
          label: chosen,
          timestamps: "none",
          emotion_tags: hasEmotionTags(chosen),
          languages: [],
        },
      ]
}

const ORQ_HOSTS = ["api.orq.ai", "my.orq.ai"]

/**
 * Orq's origin, when this is the address of its router; else null. One of
 * the owner's API endpoints there lists models and voices as the preset does.
 */
export function orqOrigin(baseUrl: string | undefined): string | null {
  if (!baseUrl || !URL.canParse(baseUrl)) return null
  const url = new URL(baseUrl)

  return url.protocol === "https:" &&
    ORQ_HOSTS.includes(url.host) &&
    url.pathname.endsWith("/router")
    ? url.origin
    : null
}

/** Whose models and voices a provider has: an API endpoint at Orq's has Orq's. */
export function listsAsOf(provider: {
  kind: VoiceKind
  baseUrl?: string
}): VoiceKind {
  return provider.kind === "endpoint" && orqOrigin(provider.baseUrl)
    ? "orq"
    : provider.kind
}

/** The path an OpenAI-compatible API speaks at, from its base address. */
export const SPEECH_PATH = "/audio/speech"

/** Characters that do not show on screen, or break a line. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}]/u

/** A name, model or voice id as typed: on one line, bounded; or null. */
export function cleanLine(input: string, max: number): string | null {
  const line = input.trim()
  return line && line.length <= max && !HIDDEN.test(line) ? line : null
}

/**
 * Voices typed by the owner, one a line: an id, or "id | name". Null when
 * a line is no voice.
 */
export function parseTypedVoices(text: string): VoiceOption[] | null {
  const voices = new Map<string, VoiceOption>()

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const bar = line.indexOf("|")
    const id = cleanLine(
      bar < 0 ? line : line.slice(0, bar),
      MAX_VOICE_ID_CHARS,
    )
    const name =
      bar < 0 ? id : cleanLine(line.slice(bar + 1), MAX_VOICE_NAME_CHARS)
    if (!id || !name) return null
    voices.set(id, { id, name: name.slice(0, MAX_VOICE_NAME_CHARS) })
  }

  return [...voices.values()]
}

/** The model a provider of this kind may be set to; null for none. */
export function checkedModel(kind: VoiceKind, input: string): string | null {
  const model = cleanLine(input, MAX_VOICE_MODEL_CHARS)
  const info = VOICE_KIND_INFO[kind]

  return model && (!info.closed || info.models.some((one) => one.id === model))
    ? model
    : null
}
