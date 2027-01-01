import { isIP } from "node:net"
import { z } from "zod"

import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, notFound, PcpError } from "../errors"
import { newId } from "../ids"
import { isPublicAddress } from "../openapi/address"
import { getSetting, setSetting } from "../settings"
import {
  MAX_REMEMBERED_HANDOFFS,
  MAX_TYPED_VOICES,
  MAX_VOICE_ID_CHARS,
  MAX_VOICE_MODEL_CHARS,
  MAX_VOICE_NAME_CHARS,
  MAX_VOICE_PROVIDERS,
  MAX_VOICE_URL_CHARS,
} from "./limits"
import {
  checkedModel,
  cleanLine,
  isKeyedKind,
  listsAsOf,
  SPEECH_PATH,
  VOICE_KIND_INFO,
  VOICE_KINDS,
  voiceFamily,
  type VoiceKind,
  type VoiceOption,
} from "./providers"

/**
 * The owner's voice providers (Settings → Voice), the vault's sealed
 * setting `voice`. It holds no secret, only ids; what a provider's key and
 * address are now is target.ts's to work out, and the value is read in
 * upstream.ts alone.
 *
 * The secret of a provider is one the phone may be handed, so only the
 * owner puts one here: their pick on Settings → Voice, their press on an
 * API endpoint of theirs, or a key they typed in the app (handoff.ts),
 * which is a new secret. An address is never changed afterwards, so a key
 * never goes with another address than the owner saw beside it.
 */

export const SETTING_VOICE = "voice"
const SETTING_HANDOFFS = "voiceHandoffs"

export type VoiceProvider = {
  /** "vp_…" */
  id: string
  kind: VoiceKind
  name: string
  /**
   * openai_compatible: the address the owner typed. endpoint: the speech
   * address the endpoint had when they pressed "Use for voice"; one that
   * moved since asks for that press again.
   */
  baseUrl?: string
  /** The text secret that is the key; an endpoint's as it was then. */
  secretId?: string
  serviceId?: string
  endpointId?: string
  defaultModel?: string
  defaultVoice?: string
  /** Typed by the owner, where PCP cannot ask the provider. */
  voices?: VoiceOption[]
  addedBy: "owner" | "phone"
  addedByToken?: string
  addedAt: string
}

const Id = z.string().min(1).max(100)

const ProviderSchema = z.object({
  id: z.string().regex(/^vp_[A-Za-z0-9_-]{1,100}$/),
  kind: z.enum(VOICE_KINDS),
  name: z.string().min(1).max(MAX_VOICE_NAME_CHARS),
  baseUrl: z.string().min(1).max(MAX_VOICE_URL_CHARS).optional(),
  secretId: Id.optional(),
  serviceId: Id.optional(),
  endpointId: Id.optional(),
  defaultModel: z.string().min(1).max(MAX_VOICE_MODEL_CHARS).optional(),
  defaultVoice: z.string().min(1).max(MAX_VOICE_ID_CHARS).optional(),
  voices: z
    .array(
      z.object({
        id: z.string().min(1).max(MAX_VOICE_ID_CHARS),
        name: z.string().min(1).max(MAX_VOICE_NAME_CHARS),
      }),
    )
    .max(MAX_TYPED_VOICES)
    .optional(),
  addedBy: z.enum(["owner", "phone"]),
  addedByToken: Id.optional(),
  addedAt: z.string().max(40),
})

/** The vault's providers; one that does not read as one counts as none. */
export async function readVoiceProviders(
  ctx: VaultContext,
): Promise<VoiceProvider[]> {
  const value = parsed(await getSetting(ctx, SETTING_VOICE)) as {
    providers?: unknown
  } | null

  return listOf(value?.providers, ProviderSchema).slice(0, MAX_VOICE_PROVIDERS)
}

export function parsed(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

export function listOf<T>(value: unknown, schema: z.ZodType<T>): T[] {
  return Array.isArray(value)
    ? value.flatMap((each) => {
        const read = schema.safeParse(each)
        return read.success ? [read.data] : []
      })
    : []
}

/** One provider of the setting; refused by id when it has none such. */
export async function requireVoiceProvider(
  ctx: VaultContext,
  id: string,
): Promise<VoiceProvider> {
  const provider = (await readVoiceProviders(ctx)).find((one) => one.id === id)
  if (!provider) throw notFound("That voice provider")
  return provider
}

// ---- Who wants to hear of a change ------------------------------------------

type Shared = {
  listeners: Set<(vaultId: string) => void>
  /** Changes of one vault's setting, one after the other. */
  writing: Map<string, Promise<unknown>>
}

// On globalThis: pages and routes are bundled apart.
const SHARED = Symbol.for("pcp.voice-config")

function shared(): Shared {
  const holder = globalThis as unknown as { [SHARED]?: Shared }
  holder[SHARED] ??= { listeners: new Set(), writing: new Map() }
  return holder[SHARED]
}

/**
 * Hears that what GET /voice answers may have changed: a provider added,
 * changed or removed, or a new value in a provider's secret. In memory, for
 * the open streams (`config_changed {what: "voice"}`). Returns how to stop.
 */
export function onVoiceConfigChanged(
  listener: (vaultId: string) => void,
): () => void {
  shared().listeners.add(listener)
  return () => shared().listeners.delete(listener)
}

export function voiceConfigChanged(vaultId: string): void {
  for (const listener of [...shared().listeners]) {
    try {
      listener(vaultId)
    } catch {
      // A stream that ended is no reason to fail the owner's change.
    }
  }
}

/** Runs one vault's changes in turn: each reads what the last one wrote. */
export async function inTurn<T>(
  ctx: VaultContext,
  run: () => Promise<T>,
): Promise<T> {
  const { writing } = shared()
  const before = writing.get(ctx.vaultId) ?? Promise.resolve()
  const mine = before.then(run, run)
  const settled = mine.catch(() => {})
  writing.set(ctx.vaultId, settled)

  try {
    return await mine
  } finally {
    if (writing.get(ctx.vaultId) === settled) writing.delete(ctx.vaultId)
  }
}

async function changeProviders<T>(
  ctx: VaultContext,
  change: (
    providers: VoiceProvider[],
  ) => Promise<{ providers: VoiceProvider[]; answer: T }>,
): Promise<T> {
  const answer = await inTurn(ctx, async () => {
    const { providers, answer } = await change(await readVoiceProviders(ctx))
    await setSetting(
      ctx,
      SETTING_VOICE,
      providers.length > 0
        ? JSON.stringify({
            providers: providers.map((one) => ProviderSchema.parse(one)),
          })
        : null,
    )
    return answer
  })
  voiceConfigChanged(ctx.vaultId)
  return answer
}

// ---- Changing it --------------------------------------------------------------

/** Names that only mean something on the network they are typed on. */
const LOCAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|arpa)$/

/**
 * An address the phone will send a key to: https, with no login in it, on
 * the public internet. PCP never requests it, so it looks nothing up.
 */
export const checkVoiceUrl = (input: string): string =>
  checkKeyUrl(input, { path: SPEECH_PATH, sender: "your phone" })

/**
 * The base of an address that `sender` sends one of the owner's keys to;
 * `path` is the operation's own end, which is taken off.
 */
export function checkKeyUrl(
  input: string,
  { path: operation, sender }: { path: string; sender: "your phone" | "PCP" },
): string {
  const trimmed = input.trim()
  let url: URL

  try {
    url = new URL(trimmed)
  } catch {
    throw invalid(
      "Enter the provider's full address, like https://api.example.com/v1.",
    )
  }

  if (url.protocol !== "https:") {
    throw invalid(
      `The address must start with https://: ${sender} sends the key there.`,
    )
  }

  if (url.username || url.password) {
    throw invalid("Leave the user name and password out of the address.")
  }

  if (url.search || url.hash) {
    throw invalid("Leave query strings and fragments out of the address.")
  }

  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "")

  if (
    isIP(host)
      ? !isPublicAddress(host)
      : !host.includes(".") || LOCAL_NAME.test(host)
  ) {
    throw invalid(
      sender === "PCP"
        ? "The address must be one on the public internet, not one on your own network."
        : "The address must be one your phone reaches from anywhere, not one on your own network.",
    )
  }

  const whole = url.pathname.replace(/\/+$/, "")
  const path = whole.endsWith(operation)
    ? whole.slice(0, -operation.length)
    : whole
  const base = `${url.origin}${path}`

  if (base.length > MAX_VOICE_URL_CHARS) {
    throw invalid(`Keep the address under ${MAX_VOICE_URL_CHARS} characters.`)
  }

  return base
}

export function checkName(input: string): string {
  const name = cleanLine(input, MAX_VOICE_NAME_CHARS)
  if (!name) {
    throw invalid(
      `Enter a name of at most ${MAX_VOICE_NAME_CHARS} characters, on one line.`,
    )
  }
  return name
}

function checkModel(kind: VoiceKind, input: string): string {
  const model = checkedModel(kind, input)
  if (!model) {
    throw invalid(
      VOICE_KIND_INFO[kind].closed
        ? `Choose one of ${VOICE_KIND_INFO[kind].title}'s models in the list: your phone's connection takes no other.`
        : `Keep the model under ${MAX_VOICE_MODEL_CHARS} characters, on one line.`,
    )
  }
  return model
}

function checkVoice(input: string): string {
  const voice = cleanLine(input, MAX_VOICE_ID_CHARS)
  if (!voice) {
    throw invalid(
      `Keep the voice's id under ${MAX_VOICE_ID_CHARS} characters, on one line.`,
    )
  }
  return voice
}

export type NewVoiceProvider = {
  kind: VoiceKind
  name?: string
  /** openai_compatible as typed; endpoint as target.ts found it. */
  baseUrl?: string
  secretId?: string
  serviceId?: string
  endpointId?: string
  defaultModel?: string
  defaultVoice?: string
  addedBy: "owner" | "phone"
  addedByToken?: string
}

/** What makes two providers the same: their kind and where they speak. */
function sameSpeaker(a: VoiceProvider, b: VoiceProvider): boolean {
  return (
    a.kind === b.kind &&
    (a.kind === "endpoint" || a.baseUrl === b.baseUrl) &&
    a.serviceId === b.serviceId &&
    a.endpointId === b.endpointId
  )
}

/** Checks a new provider without its key, as far as it can be: no write. */
function prepared(
  input: Omit<NewVoiceProvider, "secretId">,
  existing: VoiceProvider[],
): VoiceProvider {
  const { kind } = input
  const info = VOICE_KIND_INFO[kind]
  const provider: VoiceProvider = {
    id: `vp_${newId()}`,
    kind,
    name: checkName(input.name || info.title),
    ...(kind === "openai_compatible"
      ? { baseUrl: checkVoiceUrl(input.baseUrl ?? "") }
      : kind === "endpoint" && input.baseUrl
        ? { baseUrl: input.baseUrl }
        : {}),
    ...(kind === "service" ? { serviceId: input.serviceId } : {}),
    ...(kind === "endpoint" ? { endpointId: input.endpointId } : {}),
    ...(input.defaultModel
      ? { defaultModel: checkModel(kind, input.defaultModel) }
      : {}),
    ...(input.defaultVoice
      ? { defaultVoice: checkVoice(input.defaultVoice) }
      : {}),
    addedBy: input.addedBy,
    ...(input.addedByToken ? { addedByToken: input.addedByToken } : {}),
    addedAt: new Date().toISOString(),
  }

  if (existing.some((one) => sameSpeaker(one, provider))) {
    throw new PcpError(
      "conflict",
      `${info.title} is one of your voice providers already. Change it under Settings → Voice.`,
    )
  }

  if (existing.length >= MAX_VOICE_PROVIDERS) {
    throw new PcpError(
      "conflict",
      `PCP keeps at most ${MAX_VOICE_PROVIDERS} voice providers. Remove one under Settings → Voice first.`,
    )
  }

  return provider
}

/**
 * "Use for voice" pressed again on an endpoint that moved or got another
 * key since: the provider it was stays, with the address and key the owner
 * just saw.
 */
export async function renewEndpointProvider(
  ctx: VaultContext,
  id: string,
  now: { baseUrl: string; secretId: string },
): Promise<VoiceProvider> {
  await requireTextSecret(ctx, now.secretId)

  return changeProviders(ctx, async (providers) => {
    const was = providers.find((one) => one.id === id)
    if (was?.kind !== "endpoint") throw notFound("That voice provider")
    const answer: VoiceProvider = { ...was, ...now }

    return {
      providers: providers.map((one) => (one.id === id ? answer : one)),
      answer,
    }
  })
}

/**
 * Adds a provider. `secret` answers the key's id once everything else was
 * checked, so a typed key becomes a secret only for a provider that is
 * added with it; `undo` takes it back when the setting could not be written.
 */
export async function addVoiceProvider(
  ctx: VaultContext,
  input: Omit<NewVoiceProvider, "secretId">,
  secret?: (provider: VoiceProvider) => Promise<string>,
  undo?: (secretId: string) => Promise<void>,
): Promise<VoiceProvider> {
  let made: string | null = null

  try {
    return await changeProviders(ctx, async (providers) => {
      const provider = prepared(input, providers)

      if (secret) {
        made = await secret(provider)
        await requireTextSecret(ctx, made)
        provider.secretId = made
      } else if (isKeyedKind(input.kind) || input.kind === "endpoint") {
        throw invalid("Choose the secret that holds the API key.")
      }

      return { providers: [...providers, provider], answer: provider }
    })
  } catch (error) {
    if (made && undo) await undo(made).catch(() => {})
    throw error
  }
}

/** Only one of the owner's text secrets is ever a voice key, or a chat's. */
export async function requireTextSecret(
  ctx: VaultContext,
  secretId: string,
): Promise<void> {
  const row = await db().secret.findFirst({
    where: { id: secretId, vaultId: ctx.vaultId },
    select: { kind: true },
  })

  if (row?.kind !== "text") {
    throw invalid("Choose the API key from your secrets.")
  }
}

/** Never its kind, address or key: those are another provider. */
export type VoiceProviderChange = {
  name: string
  defaultModel: string
  defaultVoice: string
  voices: VoiceOption[]
}

export async function changeVoiceProvider(
  ctx: VaultContext,
  id: string,
  input: VoiceProviderChange,
): Promise<VoiceProvider> {
  return changeProviders(ctx, async (providers) => {
    const was = providers.find((one) => one.id === id)
    if (!was) throw notFound("That voice provider")

    if (input.voices.length > MAX_TYPED_VOICES) {
      throw invalid(`Keep the list to ${MAX_TYPED_VOICES} voices.`)
    }

    const { defaultModel, defaultVoice, voices, ...rest } = was
    void defaultModel
    void defaultVoice
    void voices
    const answer: VoiceProvider = {
      ...rest,
      name: checkName(input.name),
      ...(input.defaultModel
        ? { defaultModel: checkModel(was.kind, input.defaultModel) }
        : {}),
      ...(input.defaultVoice
        ? { defaultVoice: checkVoice(input.defaultVoice) }
        : {}),
      ...(input.voices.length > 0 ? { voices: input.voices } : {}),
    }

    return {
      providers: providers.map((one) => (one.id === id ? answer : one)),
      answer,
    }
  })
}

/** Null: PCP's own model, a voice of the app's; left out, it stays as it is. */
export type VoiceChoice = { model?: string | null; voice?: string | null }

/**
 * The model, the voice or both of a provider that is there, and nothing
 * else of it (an assistant's change, settings-server.ts), by the checks of
 * the page's own save. As there, a voice does not stay with another maker's
 * model at Orq's: it could not speak with it.
 */
export async function chooseVoice(
  ctx: VaultContext,
  id: string,
  { model, voice }: VoiceChoice,
): Promise<{ was: VoiceProvider; now: VoiceProvider; voiceDropped: boolean }> {
  return changeProviders(ctx, async (providers) => {
    const was = providers.find((one) => one.id === id)
    if (!was) throw notFound("That voice provider")

    const now: VoiceProvider = { ...was }
    if (model === null) delete now.defaultModel
    else if (model !== undefined) now.defaultModel = checkModel(was.kind, model)
    if (voice === null) delete now.defaultVoice
    else if (voice !== undefined) now.defaultVoice = checkVoice(voice)

    const voiceDropped =
      voice === undefined &&
      was.defaultVoice !== undefined &&
      makerOf(was) !== makerOf(now)
    if (voiceDropped) delete now.defaultVoice

    return {
      providers: providers.map((one) => (one.id === id ? now : one)),
      answer: { was, now, voiceDropped },
    }
  })
}

/** Whose voices an Orq provider's model speaks with; one maker elsewhere. */
function makerOf(provider: VoiceProvider): string {
  const listsAs = listsAsOf(provider)
  return listsAs === "orq"
    ? voiceFamily(
        provider.defaultModel ?? VOICE_KIND_INFO[listsAs].defaultModel ?? "",
      )
    : ""
}

/** Its secret stays under Secrets: the owner's, and maybe used elsewhere. */
export async function removeVoiceProvider(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  await changeProviders(ctx, async (providers) => {
    if (!providers.some((one) => one.id === id)) {
      throw notFound("That voice provider")
    }
    return {
      providers: providers.filter((one) => one.id !== id),
      answer: undefined,
    }
  })
}

// ---- When a key was handed over -----------------------------------------------

export type VoiceHandoff = { providerId: string; tokenId: string; at: string }

const HandoffSchema = z.object({ providerId: Id, tokenId: Id, at: z.string() })

/** The last time each phone was handed each provider's key, newest first. */
export async function readVoiceHandoffs(
  ctx: VaultContext,
): Promise<VoiceHandoff[]> {
  return listOf(parsed(await getSetting(ctx, SETTING_HANDOFFS)), HandoffSchema)
}

export async function noteVoiceHandoff(
  ctx: VaultContext,
  handoff: VoiceHandoff,
): Promise<void> {
  await inTurn(ctx, async () => {
    const kept = (await readVoiceHandoffs(ctx)).filter(
      (one) =>
        one.providerId !== handoff.providerId ||
        one.tokenId !== handoff.tokenId,
    )
    await setSetting(
      ctx,
      SETTING_HANDOFFS,
      JSON.stringify([handoff, ...kept].slice(0, MAX_REMEMBERED_HANDOFFS)),
    )
  })
}
