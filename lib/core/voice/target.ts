import type { VaultContext } from "../context"
import { keyedHash } from "../crypto"
import { db } from "../db"
import { PcpError } from "../errors"
import { readCallPlan } from "../openapi/plan"
import { SECRET_META_SELECT, secretName } from "../secret-meta"
import { openServer, SERVER_META_SELECT, serverName } from "../server-meta"
import { SECRET_PLACEHOLDER } from "../constants"
import { readServiceDefinition } from "../services/definition"
import { openServiceSpec, SERVICE_SPEC_SELECT } from "../spec-rows"
import { openTool, TOOL_SCHEMA_SELECT } from "../tool-rows"
import { checkKeyUrl, type VoiceProvider } from "./config"
import {
  isKeyedKind,
  KOKORO_IMAGE,
  listsAsOf,
  modelsOf,
  OLD_APP_VOICES,
  SPEECH_PATH,
  VOICE_KIND_INFO,
  voicesFor,
  type VoiceAuth,
  type VoiceDriver,
  type VoiceKind,
  type VoiceModel,
} from "./providers"

/**
 * What a voice provider of the setting comes to now: where it speaks, how
 * its key is sent, which secret that is and whether it can speak. Read from
 * the vault's rows on each use, so a provider whose secret, endpoint or
 * service is gone says so. Never a secret's value: only upstream.ts reads one.
 */
export type VoiceTarget = {
  driver: VoiceDriver
  /** Whose models and voices it has: an API endpoint at Orq's has Orq's. */
  listsAs: VoiceKind
  /** Where the phone sends the key; null for one PCP passes on. */
  baseUrl: string | null
  auth: VoiceAuth | null
  secret: { id: string; name: string } | null
  /** Another value, another version; says nothing of the value. */
  version: string | null
  models: VoiceModel[]
  defaultModel: string | null
  /** The owner's; null when they set none, and the app chooses. */
  defaultVoice: string | null
  /** The voice then, for an app that cannot choose one (setup.ts). */
  oldAppVoice: string | null
  /** Why it cannot speak, in the owner's words; null when it can. */
  problem: string | null
}

const VERSION_LABEL = "voice-key-version"

/** A text secret of the vault, with the version of its value. */
export async function keyOf(
  ctx: VaultContext,
  id: string | undefined,
): Promise<{ id: string; name: string; version: string } | null> {
  if (!id) return null
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId },
    select: { ...SECRET_META_SELECT, kind: true, ciphertext: true },
  })

  return row?.kind === "text"
    ? {
        id: row.id,
        name: secretName(ctx, row),
        // The stored form's hash: nothing is decrypted to tell a new value.
        version: keyedHash(
          ctx.dek,
          VERSION_LABEL,
          `${row.id}\n${Buffer.from(row.ciphertext).toString("base64")}`,
        ).slice(0, 32),
      }
    : null
}

export async function voiceTarget(
  ctx: VaultContext,
  provider: VoiceProvider,
): Promise<VoiceTarget> {
  const info = VOICE_KIND_INFO[provider.kind]
  const listsAs = listsAsOf(provider)
  const at = (over: Partial<VoiceTarget>): VoiceTarget => {
    const models = over.models ?? modelsOf(listsAs, provider.defaultModel)
    const defaultModel =
      provider.defaultModel ??
      VOICE_KIND_INFO[listsAs].defaultModel ??
      models[0]?.id ??
      null
    return {
      driver: info.driver,
      listsAs,
      baseUrl: null,
      auth: null,
      secret: null,
      version: null,
      problem: null,
      models,
      defaultModel,
      defaultVoice: provider.defaultVoice ?? null,
      oldAppVoice:
        listsAs === "orq" && voicesFor(listsAs, defaultModel).length > 0
          ? OLD_APP_VOICES.orq
          : null,
      ...over,
    }
  }

  if (provider.kind === "service") {
    const service = (await voiceServices(ctx)).find(
      (one) => one.id === provider.serviceId,
    )
    const models = modelsOf("service", provider.defaultModel, {
      kokoro: service?.kokoro,
    })
    return at({
      models,
      oldAppVoice: service?.kokoro ? OLD_APP_VOICES.kokoro : null,
      problem: !service
        ? "Its service is gone."
        : !service.enabled
          ? "Its service is turned off."
          : null,
    })
  }

  const key = await keyOf(ctx, provider.secretId)
  const speaks = {
    secret: key && { id: key.id, name: key.name },
    version: key?.version ?? null,
  }
  let problem = key ? null : "Its secret is gone."

  if (isKeyedKind(provider.kind)) {
    const baseUrl = info.baseUrl ?? provider.baseUrl ?? null
    const target = at({ ...speaks, baseUrl, auth: info.auth })
    if (!problem && !target.defaultModel) problem = "Choose its model."
    return { ...target, problem }
  }

  const endpoint = provider.endpointId
    ? await speechEndpoint(ctx, provider.endpointId)
    : null

  if (!endpoint) {
    problem = "Its API endpoint is gone, off, or has no speech operation."
  } else if (
    // The owner said yes to this key at this address, and to no other.
    endpoint.secretId !== provider.secretId ||
    endpoint.baseUrl !== provider.baseUrl
  ) {
    problem =
      "Its address or key changed since you chose it: press Use for voice again."
  } else if (!provider.defaultModel && listsAs !== "orq") {
    problem ??= "Choose its model."
  }

  return at({
    ...speaks,
    baseUrl: endpoint?.baseUrl ?? null,
    auth: endpoint?.auth ?? null,
    problem,
  })
}

// ---- API endpoints that can speak ---------------------------------------------

/** An API endpoint a phone could speak with, its key named, never read. */
export type SpeechEndpoint = {
  id: string
  name: string
  baseUrl: string
  auth: VoiceAuth
  secretId: string
}

/**
 * The owner's API endpoints with an operation POST …/audio/speech whose
 * sign-in is one text secret in one header. Not one a service registered
 * (only PCP reaches it), one with an address a phone cannot reach from
 * anywhere, or one that signs in another way: a phone holds one key.
 */
export const speechEndpoints = (
  ctx: VaultContext,
  id?: string,
): Promise<SpeechEndpoint[]> =>
  endpointsWith(ctx, { path: SPEECH_PATH, sender: "your phone" }, id)

/** The same for an operation that ends in `path` (chat-target.ts too). */
export async function endpointsWith(
  ctx: VaultContext,
  operation: Parameters<typeof checkKeyUrl>[1],
  id?: string,
): Promise<SpeechEndpoint[]> {
  const rows = await db().mcpServer.findMany({
    where: {
      vaultId: ctx.vaultId,
      kind: "openapi",
      enabled: true,
      authType: "header",
      authSecretId: { not: null },
      ...(id ? { id } : {}),
    },
    select: {
      ...SERVER_META_SELECT,
      authSecretId: true,
      authSecret: { select: { kind: true } },
      tools: { select: TOOL_SCHEMA_SELECT },
      _count: { select: { authHeaders: true } },
    },
  })
  const registered = new Set(
    (
      await db().serviceSpec.findMany({
        where: { registeredId: { in: rows.map((row) => row.id) } },
        select: { registeredId: true },
      })
    ).map((spec) => spec.registeredId),
  )

  return rows.flatMap((row) => {
    if (
      row.authSecret?.kind !== "text" ||
      row._count.authHeaders > 0 ||
      registered.has(row.id)
    ) {
      return []
    }

    const server = openServer(ctx, row)
    const template = server.authValueTemplate ?? SECRET_PLACEHOLDER
    const prefix = template.slice(0, -SECRET_PLACEHOLDER.length)

    if (
      !template.endsWith(SECRET_PLACEHOLDER) ||
      prefix.includes(SECRET_PLACEHOLDER)
    ) {
      return []
    }

    const path = row.tools
      .map((tool) => readCallPlan(openTool(ctx, tool).operation))
      .find(
        (plan) =>
          plan?.method === "POST" &&
          plan.path.endsWith(operation.path) &&
          !plan.path.includes("{"),
      )?.path

    if (!path) return []

    try {
      return [
        {
          id: row.id,
          name: server.name,
          baseUrl: checkKeyUrl(
            `${server.url.replace(/\/+$/, "")}${path}`,
            operation,
          ),
          auth: { header: server.authHeaderName ?? "Authorization", prefix },
          secretId: row.authSecretId!,
        },
      ]
    } catch (error) {
      if (error instanceof PcpError) return []
      throw error
    }
  })
}

export async function speechEndpoint(
  ctx: VaultContext,
  id: string,
): Promise<SpeechEndpoint | null> {
  return (await speechEndpoints(ctx, id))[0] ?? null
}

// ---- Services that can speak --------------------------------------------------

export type VoiceService = {
  id: string
  name: string
  enabled: boolean
  /** Runs PCP's common item for it, by its image. */
  kokoro: boolean
}

/** The vault's services, those that run Kokoro first. */
export async function voiceServices(
  ctx: VaultContext,
): Promise<VoiceService[]> {
  const rows = await db().mcpServer.findMany({
    where: { vaultId: ctx.vaultId, kind: "service" },
    select: {
      ...SERVER_META_SELECT,
      enabled: true,
      serviceSpec: { select: SERVICE_SPEC_SELECT },
    },
  })

  return rows
    .map(({ serviceSpec, ...row }) => ({
      id: row.id,
      name: serverName(ctx, row),
      enabled: row.enabled,
      kokoro: serviceSpec ? runsKokoro(ctx, serviceSpec) : false,
    }))
    .sort(
      (a, b) =>
        Number(b.kokoro) - Number(a.kokoro) || a.name.localeCompare(b.name),
    )
}

function runsKokoro(
  ctx: VaultContext,
  spec: Parameters<typeof openServiceSpec>[1],
): boolean {
  try {
    const { image, source } = readServiceDefinition(
      openServiceSpec(ctx, spec).definition,
    )
    return [image, source].some((name) =>
      name?.split(/[:@]/)[0]!.split("/").at(-1)!.startsWith(KOKORO_IMAGE),
    )
  } catch {
    return false
  }
}
