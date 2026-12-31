import type { VaultContext } from "../context"
import { db } from "../db"
import { readServiceStatus } from "../upstream"
import { listApiTokens } from "../api-tokens"
import { byName, SECRET_META_SELECT, secretName } from "../secret-meta"
import {
  readVoiceHandoffs,
  readVoiceProviders,
  type VoiceProvider,
} from "./config"
import type { VoiceScope } from "./device-token"
import { SELF_HOSTED_STATE_TIMEOUT_MS } from "./limits"
import {
  orqOrigin,
  type VoiceDriver,
  type VoiceKind,
  type VoiceModel,
} from "./providers"
import {
  type SpeechEndpoint,
  speechEndpoints,
  type VoiceService,
  voiceServices,
  type VoiceTarget,
  voiceTarget,
} from "./target"

/**
 * The owner's voice providers as the phone sees them (GET /voice, hello)
 * and as Settings → Voice does. Keys are named, never read.
 */

export type WireProvider = {
  id: string
  kind: VoiceKind
  name: string
  driver: VoiceDriver
  base_url: string | null
  models: VoiceModel[]
  default_model: string | null
  default_voice: string | null
  key: { state: "shared" | "not_shared" | "none"; version: string | null }
  ready: boolean
}

/** What the phone that asks can do, from its request. */
export type VoiceApp = {
  /**
   * It chooses the voice itself where the owner set none in PCP
   * (`picks_voice=1`). One that does not say so is told a voice.
   */
  picksVoice: boolean
}

export function voiceAppOf(request: Request): VoiceApp {
  return {
    picksVoice: new URL(request.url).searchParams.get("picks_voice") === "1",
  }
}

function wire(
  provider: VoiceProvider,
  target: VoiceTarget,
  shareKeys: boolean,
  { picksVoice }: VoiceApp,
): WireProvider {
  const state =
    target.driver === "pcp_relay" || !target.secret
      ? "none"
      : shareKeys
        ? "shared"
        : "not_shared"

  return {
    id: provider.id,
    kind: provider.kind,
    name: provider.name,
    driver: target.driver,
    base_url: target.baseUrl,
    models: target.models,
    default_model: target.defaultModel,
    default_voice:
      target.defaultVoice ?? (picksVoice ? null : target.oldAppVoice),
    key: { state, version: state === "shared" ? target.version : null },
    ready: target.problem === null,
  }
}

export async function wireProvider(
  scope: Pick<VoiceScope, "ctx" | "shareKeys">,
  provider: VoiceProvider,
  app: VoiceApp,
): Promise<WireProvider> {
  return wire(
    provider,
    await voiceTarget(scope.ctx, provider),
    scope.shareKeys,
    app,
  )
}

async function targets(
  ctx: VaultContext,
): Promise<Array<{ provider: VoiceProvider; target: VoiceTarget }>> {
  return Promise.all(
    (await readVoiceProviders(ctx)).map(async (provider) => ({
      provider,
      target: await voiceTarget(ctx, provider),
    })),
  )
}

/** The endpoints "Use for voice" would add, or mend one that changed. */
function candidatesAmong(
  endpoints: SpeechEndpoint[],
  known: Array<{ provider: VoiceProvider; target: VoiceTarget }>,
): SpeechEndpoint[] {
  return endpoints.filter(
    (endpoint) =>
      !known.some(
        ({ provider }) =>
          provider.endpointId === endpoint.id &&
          provider.baseUrl === endpoint.baseUrl &&
          provider.secretId === endpoint.secretId,
      ),
  )
}

export async function voiceSetup(scope: VoiceScope, app: VoiceApp) {
  const { ctx, shareKeys } = scope
  const page = (path: string) => `${scope.publicUrl.replace(/\/+$/, "")}${path}`
  const [known, endpoints, services] = await Promise.all([
    targets(ctx),
    speechEndpoints(ctx),
    voiceServices(ctx),
  ])
  const chosen = known.find(({ provider }) => provider.kind === "service")
  const service =
    services.find((one) => one.id === chosen?.provider.serviceId) ??
    services.find((one) => one.kokoro)

  return {
    share_keys: shareKeys,
    providers: known.map(({ provider, target }) =>
      wire(provider, target, shareKeys, app),
    ),
    candidates: candidatesAmong(endpoints, known).map(({ id, name }) => ({
      kind: "endpoint" as const,
      name,
      url: page(`/settings/voice?use=${id}`),
    })),
    self_hosted: {
      state: service
        ? await serviceState(ctx, service, scope.publicUrl)
        : ("not_installed" as const),
      // Where the owner sets up what is left: launch it, choose it for
      // voice, or see to the one chosen.
      url: page(
        !service
          ? "/plugins/voice"
          : service.id === chosen?.provider.serviceId
            ? `/servers/${service.id}`
            : `/settings/voice?use=${service.id}`,
      ),
    },
  }
}

/** Read now, over SSH; one that does not say in time is not running. */
async function serviceState(
  ctx: VaultContext,
  service: VoiceService,
  publicUrl: string,
): Promise<"running" | "stopped"> {
  if (!service.enabled) return "stopped"
  let timer: NodeJS.Timeout | undefined

  try {
    return await Promise.race([
      readServiceStatus(ctx, service.id, { publicUrl }).then(
        ({ state, foreign }) =>
          state === "running" && !foreign ? "running" : "stopped",
        () => "stopped" as const,
      ),
      new Promise<"stopped">((resolve) => {
        timer = setTimeout(
          () => resolve("stopped"),
          SELF_HOSTED_STATE_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** What hello says of it. */
export async function voiceSummary({ ctx }: Pick<VoiceScope, "ctx">): Promise<{
  providers: number
  any_ready: boolean
}> {
  const known = await targets(ctx)

  return {
    providers: known.length,
    any_ready: known.some(({ target }) => target.problem === null),
  }
}

// ---- Settings → Voice -----------------------------------------------------------

export type VoiceOverview = {
  providers: Array<{
    id: string
    kind: VoiceKind
    name: string
    /** Orq, or an API endpoint at its address: its models are Orq's. */
    orq: boolean
    baseUrl: string | null
    /** What it speaks with that has a page: an endpoint, a service. */
    server: { id: string; name: string } | null
    secret: { id: string; name: string } | null
    models: VoiceModel[]
    /** As the owner set them; empty: PCP's own model, a voice of the app's. */
    defaultModel: string
    defaultVoice: string
    usualModel: string | null
    voices: Array<{ id: string; name: string }>
    addedByPhone: boolean
    problem: string | null
    /** Which phone last got its key, and when (ISO). */
    handedOver: Array<{ phone: string; at: string }>
  }>
  /** API endpoints "Use for voice" would add; `secret` is what phones get. */
  candidates: Array<{
    id: string
    name: string
    orq: boolean
    baseUrl: string
    secret: { id: string; name: string }
    /** Chosen before, at another address or with another key. */
    again: boolean
  }>
  services: VoiceService[]
  /** The owner's phones that get voice keys. */
  phones: Array<{ id: string; name: string; shares: boolean }>
  secrets: Array<{ id: string; name: string }>
}

export async function voiceOverview(ctx: VaultContext): Promise<VoiceOverview> {
  const [known, endpoints, services, handoffs, tokens, secrets] =
    await Promise.all([
      targets(ctx),
      speechEndpoints(ctx),
      voiceServices(ctx),
      readVoiceHandoffs(ctx),
      listApiTokens(ctx),
      db().secret.findMany({
        where: { vaultId: ctx.vaultId, kind: "text" },
        select: SECRET_META_SELECT,
      }),
    ])
  const phones = tokens.filter((token) => token.voiceDevice)
  const phoneName = new Map(phones.map((token) => [token.id, token.name]))
  const secretNames = new Map(
    secrets.map((row) => [row.id, secretName(ctx, row)]),
  )
  const chosenServices = new Set(
    known.map(({ provider }) => provider.serviceId),
  )
  const servers = new Map(
    [...endpoints, ...services].map(({ id, name }) => [id, { id, name }]),
  )

  return {
    providers: known.map(({ provider, target }) => ({
      id: provider.id,
      kind: provider.kind,
      name: provider.name,
      orq: target.listsAs === "orq",
      baseUrl: target.baseUrl,
      server:
        servers.get(provider.endpointId ?? provider.serviceId ?? "") ?? null,
      secret: target.secret,
      models: target.models,
      defaultModel: provider.defaultModel ?? "",
      defaultVoice: provider.defaultVoice ?? "",
      usualModel: target.defaultModel,
      voices: provider.voices ?? [],
      addedByPhone: provider.addedBy === "phone",
      problem: target.problem,
      handedOver: handoffs
        .filter((one) => one.providerId === provider.id)
        .map(({ tokenId, at }) => ({
          phone: phoneName.get(tokenId) ?? "a phone since removed",
          at,
        })),
    })),
    candidates: candidatesAmong(endpoints, known).map(
      ({ id, name, baseUrl, secretId }) => ({
        id,
        name,
        orq: orqOrigin(baseUrl) !== null,
        baseUrl,
        secret: { id: secretId, name: secretNames.get(secretId) ?? "" },
        again: known.some(({ provider }) => provider.endpointId === id),
      }),
    ),
    services: services.filter((one) => !chosenServices.has(one.id)),
    phones: phones
      .filter((token) => !token.revokedAt)
      .map(({ id, name, voiceKeys }) => ({ id, name, shares: voiceKeys })),
    secrets: [...secretNames].map(([id, name]) => ({ id, name })).sort(byName),
  }
}
