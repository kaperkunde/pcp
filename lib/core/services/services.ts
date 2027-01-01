import { featureOn, requireFeature } from "../edition"
import type { Duplex } from "node:stream"

import type { CallToolResult } from "@modelcontextprotocol/server"

import type { ServiceSpec } from "@/lib/generated/prisma/client"

import { storeTools, type SyncResult } from "../catalogue"
import type { VaultContext } from "../context"
import { db } from "../db"
import { canonicalJson } from "../permission-rules"
import {
  contentHash,
  contentHashMatches,
  openServiceSpec,
  sealedServiceDefinition,
  SERVICE_SPEC_SELECT,
} from "../spec-rows"
import {
  definitionForNew,
  ensureDefinition,
  forgetUnusedDefinition,
  shareDescription,
  siblingInstances,
} from "../definition-rows"
import { createEndpoint } from "../endpoints"
import { invalid, isPcpError, notFound, PcpError } from "../errors"
import { OwnerNeeded } from "../browser/types"
import { forgetExitAnswers } from "../exits/dial"
import { DOH_RESOLVERS } from "../exits/doh"
import {
  checkNewExit,
  createServiceExit,
  EXIT_ABOUT_SELECT,
  openExit,
} from "../exits/exits"
import { httpConnect, socks5Connect, type ProxyAuth } from "../exits/handshake"
import { newId } from "../ids"
import { errorToolResult, jsonToolResult } from "../json-result"
import {
  argumentsResult,
  familyError,
  refusalOf,
  withNotes,
} from "../tools/family"
import { bareType, fileMediaType } from "../media-types"
import { loadResourceLimits } from "../resources/state"
import { missingResultMessage } from "../result-handles"
import { handleOf, type BytesKeeper, type ResultOpener } from "../tool-results"
import { readCapped } from "../openapi/http"
import { bytesHoldValue, makeRedactor } from "../openapi/redact"
import { send, type SendOptions } from "../openapi/transport"
import {
  linkLabel,
  linkLastText,
  markdownLink,
  nextMessageCheck,
} from "../owner-link"
import type { AccessRule } from "../proposed-access"
import { noteOwnerAsked } from "../request-log"
import type { NeedsOwner } from "../tools/outcome"
import { checkPersonalNote, setPersonalNote } from "../personal-notes"
import { writeManagedSecret } from "../secrets"
import {
  createServer,
  deleteServer,
  getServer,
  normalizeNameAndDescription,
  setMcpHeaderCredential,
  setServerStatus,
  slugify,
  uniqueSlug,
} from "../servers"
import { parseSshAddress } from "../ssh/hosts"
import {
  checkEnvBindings,
  checkPlainValues,
  COMMIT,
  generatedEnv,
  IMAGE_BY_DIGEST,
  imageRepository,
  LOCAL_IMAGE,
  EXIT_PUBLISH_ADDRESS,
  isLoopback,
  parsePublish,
  parseServiceDefinition,
  pcpEnv,
  readEnvBindings,
  readPlainValues,
  readPublish,
  readReach,
  readServiceDefinition,
  registerAuth,
  serviceOrigin,
  tunnelAddress,
  volumeOnHost,
  type ServiceDefinition,
  type ServiceEnvBindings,
  type ServicePlainValues,
  type ServicePublish,
  type ServicePublishAsk,
  readPublishAsk,
  type ServiceReach,
  mainName,
} from "./definition"
import {
  CONTAINER_NAME,
  containerAction,
  containerLogs,
  ContainerFileTooLargeError,
  copyIntoContainer,
  copyOutOfContainer,
  detectEngine,
  EngineError,
  checkFolders,
  existingVolumes,
  inspectContainer,
  buildImage,
  imagePresent,
  pullImage,
  removeContainer,
  resolveDigest,
  probeContainerFile,
  runPublished,
  runReference,
  type ContainerAction,
  type EngineFound,
  type ContainerState,
  type ServiceEngine,
  type ServiceEnv,
  type ServiceHost,
} from "./engine"
import {
  HEALTH_BODY_BYTES,
  HEALTH_INTERVAL_MS,
  HEALTH_REQUEST_TIMEOUT_MS,
  HEALTH_WAIT_MS,
  SERVICE_RECONCILE_BUDGET_MS,
  SERVICE_RECONCILE_INTERVAL_MS,
  START_ON_DEMAND_WAIT_MS,
} from "./limits"
import { fileName } from "./files"
import {
  readServiceCall,
  SERVICE_FILE_TOOLS,
  SERVICE_TOOL_NAMES,
  serviceTools,
  type ServiceCall,
} from "./tools"
import { checkUpdateImage, prepareServiceUpdate } from "./updates"
import {
  openServiceOwn,
  readServiceOwn,
  sealedServiceOwn,
  SERVICE_OWN_SELECT,
  type OpenServiceOwn,
  type ServiceOwn,
} from "./own-values"
import {
  checkPcpAccess,
  checkPcpBindings,
  pcpAccessState,
  readPcpAccess,
  sealedPcpAccess,
  type PcpAccess,
  type PcpAccessChoice,
  type PcpAccessState,
} from "./pcp-access"
import {
  checkServiceFolders,
  NO_FOLDERS,
  readServiceFolders,
  sealedFolders,
  type ServiceFolders,
} from "./folders"
import { forgetMovedPorts, livePort } from "./moved-ports"
import {
  publicationView,
  type IdentityOf,
  type PublicationView,
} from "./publication"
import { updatesView, type UpdateLook, type UpdatesView } from "./auto-updates"
import { SECRET_META_SELECT, secretName } from "../secret-meta"
import { toolTier } from "../tool-tiers"
import {
  findServer,
  openServer,
  type OpenServer,
  SERVER_META_SELECT,
  serverCreateData,
  serverName,
  writeServer,
  serverSlug,
} from "../server-meta"

/**
 * Services: containers PCP runs with the owner's own Docker or Podman, on
 * an SSH server PCP already holds, through the engine's command line over
 * SSH exec (services/engine.ts). PCP never installs an engine and never
 * reaches one's socket.
 *
 * A service is a server row of kind "service" (its tools: status, logs,
 * start, stop, restart) with a service_spec beside it: the definition its
 * instances share (image by digest, ports, variable names, volumes, health
 * check, what it registers) and the instance's own part (the SSH server,
 * the engine found there, the container's name, where its ports are
 * published, which secret each variable takes). Launching one starts the
 * container, waits for it to be healthy and registers what it serves, an
 * API endpoint or an MCP server, in the same step; anything that fails
 * takes back what was done.
 *
 * PCP reaches what a service publishes through the SSH connection (`reach`
 * "tunnel"): a direct-tcpip channel to the address its ports are bound to
 * on the SSH server, its loopback unless the owner chose its network, for
 * calls and health checks alike (serviceDial), so it works when PCP runs
 * in a container on that same machine. A service launched before reaches
 * it directly ("direct") until it is updated or made again.
 *
 * What the owner asked of it last is kept (`intendedState`): stopping it,
 * by the owner or an assistant's stop, is "stopped"; starting, restarting,
 * launching or making it again is "running". While it is "running", a
 * call to what it serves that finds its container stopped starts it in the
 * same request and tries once more (startOnDemand), and the reconcile pass
 * after a request brings it back up (reconcileServicesWith): never on a
 * timer, and never with a key kept between requests.
 *
 * Only the owner launches, changes and removes one. Nothing here reads a
 * secret: upstream.ts builds the ServiceAccess (a way to run commands on the
 * SSH server, and the variables' values) and hands it in. Status is read
 * only inside a request: the service's page, a call, check_server.
 */

export const SERVICE_URL = "pcp:service"

/** What upstream.ts hands in: the SSH server to run commands on, the values. */
export type ServiceAccess = {
  host: ServiceHost
  env: ServiceEnv
  /**
   * A connection to a port on the SSH server's own loopback, through the
   * SSH connection: how PCP reaches an exit's proxy, which is published
   * there and nowhere else.
   */
  loopback?: (port: number, signal?: AbortSignal) => Promise<Duplex>
  /**
   * A direct-tcpip channel through the SSH connection to an address and
   * port as the SSH server reaches them: how PCP reaches what a service
   * publishes, its port checked first (serviceDial).
   */
  forward?: ServiceForward
  /**
   * An exit's proxy login (registers.auth), which PCP made: handed to the
   * container among the variables, and used here for its health check.
   */
  proxyAuth?: ProxyAuth
  /** Waiting for health; tests shorten it. */
  timing?: { waitMs: number; intervalMs: number; drainMs?: number }
  /**
   * After a remake that came up healthy: reads the tools of the server the
   * service registered again, in the same request (upstream.ts builds it,
   * which holds the context and the public address). Its answer is a note
   * when the read failed; the remake worked all the same.
   */
  afterRemake?: (loaded: LoadedService) => Promise<string | null>
  /**
   * For an update that starts the new container beside the old one
   * (beside.ts): reads what the service registered from the new one,
   * storing nothing; throws when that does not work.
   */
  readTrial?: (trial: LoadedService, registered: OpenServer) => Promise<void>
  /** Channels open to a port on the SSH server, whoever opened them. */
  channelsTo?: (address: string, port: number) => number
  /** PCP's key for the SSH server, for the public address to seal. */
  identityOf?: IdentityOf
}

/** A channel through the SSH connection, as the SSH server reaches the address. */
export type ServiceForward = (
  address: string,
  port: number,
  signal?: AbortSignal,
) => Promise<Duplex>

/** What the owner asked of a service last. */
export type ServiceIntent = "running" | "stopped"

/** The user name of an exit's proxy; its password is random, per instance. */
export const EXIT_PROXY_USER = "pcp"

/** The managed secret that keeps an exit service's proxy password. */
export function proxySecretName(serviceId: string): string {
  return `proxy/${serviceId}`
}

export type LoadedService = {
  /** The request's: what opens the service's sealed values and writes them. */
  ctx: VaultContext
  server: OpenServer
  spec: OpenServiceOwn<ServiceSpec>
  definition: ServiceDefinition
  publish: ServicePublish
  /** The ports as asked: those PCP has not picked yet have no host port. */
  ask: ServicePublishAsk
  /** Why its launch failed while PCP keeps it marked failed; else null. */
  failure: string | null
  /** What a kept proposal's token gets when it is launched again. */
  carry: LaunchCarry | null
  env: ServiceEnvBindings
  /** What the owner typed for its plain variables. */
  values: ServicePlainValues
  /** The API token PCP made for it, for what runs in it to use PCP. */
  access: PcpAccess | null
  /** The folders of its SSH server the owner gave it. */
  folders: ServiceFolders
  engine: ServiceEngine
  /** How PCP reaches what it publishes. */
  reach: ServiceReach
  /** What the owner asked of it last. */
  intent: ServiceIntent
  /** The SSH server it runs on; null once that was deleted. */
  host: OpenServer | null
}

/** The service's own part as it is now, with what a change names over it. */
export function ownPart(
  loaded: LoadedService,
  over: Partial<ServiceOwn> = {},
): ServiceOwn {
  return {
    containerName: loaded.spec.containerName,
    publish: JSON.stringify(loaded.ask),
    values: JSON.stringify(loaded.values),
    failure: sealedFailure(loaded.failure, loaded.carry),
    access: sealedPcpAccess(loaded.access),
    folders: sealedFolders(loaded.folders),
    ...over,
  }
}

function engineOf(value: string): ServiceEngine {
  return value === "podman" ? "podman" : "docker"
}

/** A service of this vault, with its spec read. */
export async function loadService(
  ctx: VaultContext,
  id: string,
): Promise<LoadedService> {
  const server = await db().mcpServer.findFirst({
    where: { id, vaultId: ctx.vaultId, kind: "service" },
    include: { serviceSpec: { include: { host: true } } },
  })

  if (!server?.serviceSpec) {
    throw notFound("That service")
  }

  const { serviceSpec: spec, ...row } = server
  const { host: hostRow, ...bare } = spec
  const host = hostRow ? openServer(ctx, hostRow) : null
  const opened = openServiceSpec(ctx, spec)
  const own = openServiceOwn(ctx, bare)

  return {
    ctx,
    server: openServer(ctx, row),
    // Its hash is the keyed one, also for a row from before.
    spec: { ...own, hash: opened.hash },
    definition: readServiceDefinition(opened.definition),
    publish: readPublish(own.publish),
    ask: readPublishAsk(own.publish),
    failure: readFailure((own as { failure?: string }).failure),
    carry: readCarry((own as { failure?: string }).failure),
    env: readEnvBindings(spec.env),
    values: readPlainValues(own.values),
    access: readPcpAccess((own as { access?: string }).access),
    folders: readServiceFolders((own as { folders?: string }).folders),
    engine: engineOf(spec.engine),
    reach: readReach(spec.reach),
    intent: spec.intendedState === "stopped" ? "stopped" : "running",
    host: host && host.vaultId === ctx.vaultId ? host : null,
  }
}

/**
 * How a request reaches what a tunnelled service publishes: a channel
 * through the SSH connection to the address its ports are bound to on the
 * SSH server, for one of its published ports only, whatever the URL's host
 * (the loopback, the published address or the SSH server's own name: what
 * its server was registered with, before or since tunnels). Nothing else on
 * the SSH server is reached this way.
 */
export function serviceDial(
  publish: ServicePublish,
  sshHost: string,
  forward: ServiceForward,
  /** The service, whose ports may have moved since `publish` was read. */
  serviceId?: string,
): NonNullable<SendOptions["dial"]> {
  const target = tunnelAddress(publish)
  const names = new Set(
    ["127.0.0.1", "::1", "localhost", publish.address, target, sshHost].map(
      (name) => name.toLowerCase(),
    ),
  )
  const ports = new Set(publish.ports.map((entry) => entry.host))

  return (host, port, signal) => {
    const live = livePort(serviceId, ports, port)

    if (!names.has(host.toLowerCase()) || live === null) {
      return Promise.reject(
        new Error(
          `PCP reaches only the ports the service publishes on its SSH server, not ${host}:${port}.`,
        ),
      )
    }

    return forward(target, live, signal)
  }
}

/** The service that registered this server, if one did. */
export async function serviceBehind(
  ctx: VaultContext,
  serverId: string,
): Promise<LoadedService | null> {
  const spec = await db().serviceSpec.findFirst({
    where: { registeredId: serverId, server: { vaultId: ctx.vaultId } },
    select: { serverId: true },
  })

  return spec ? loadService(ctx, spec.serverId) : null
}

/** The services whose variables take this secret. */
export async function servicesUsingSecret(
  ctx: VaultContext,
  secretId: string,
): Promise<string[]> {
  const specs = await db().serviceSpec.findMany({
    where: { server: { vaultId: ctx.vaultId }, env: { contains: secretId } },
    select: { serverId: true, env: true },
  })

  return specs
    .filter((spec) =>
      Object.values(readEnvBindings(spec.env)).includes(secretId),
    )
    .map((spec) => spec.serverId)
}

function pageOf(serverId: string, publicUrl: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/servers/${serverId}`
}

function sshHostOf(host: OpenServer): string {
  return parseSshAddress(host.url).host
}

// ---- Launching ---------------------------------------------------------------

export type ServiceLaunchInput = {
  name: string
  description?: string
  /** The SSH server to run it on. */
  hostId: string
  /** The definition, as JSON text or a value; left out with definitionId. */
  definition?: unknown
  /** Another instance of this service definition: its definition is taken. */
  definitionId?: string | null
  publish: unknown
  /** Which secret (by id) each variable takes. */
  env: ServiceEnvBindings
  /**
   * The variables PCP bound itself, to a value it made for them
   * (secrets.ts createGeneratedSecret): those take a `generated` secret;
   * every other variable takes a text secret of the owner's.
   */
  generatedEnv?: string[]
  /** What the owner typed for the definition's plain variables. */
  values?: ServicePlainValues
  /**
   * The owner gives it access to PCP (pcp-access.ts): what its own token
   * reaches. Makes an API token, so whoever passes it confirmed the owner
   * (their password or Touch ID) first.
   */
  pcpAccess?: unknown
  /** The folders of the SSH server it is given (services/folders.ts). */
  folders?: unknown
  /** An exit's service: the exit PCP adds for it, named by the owner. */
  exit?: { name: string; label?: string } | null
  note?: string | null
}

export type PreparedLaunch = {
  /** The variables bound to a value PCP made (ServiceLaunchInput's). */
  generatedEnv: string[]
  name: string
  description: string
  note: string | null
  host: OpenServer
  definition: ServiceDefinition
  definitionId: string | null
  publish: ServicePublishAsk
  env: ServiceEnvBindings
  values: ServicePlainValues
  /** What the token of its own is to reach, checked; null: it gets none. */
  pcpAccess: PcpAccessChoice | null
  /** That token, once upstream.ts made it. */
  access: PcpAccess | null
  folders: ServiceFolders
  /** The exit PCP adds for an exit's service, checked free. */
  exit: { name: string; label: string } | null
  containerName: string
}

/** A launch whose ports are published: every host port a number. */
type ResolvedLaunch = Omit<PreparedLaunch, "publish"> & {
  publish: ServicePublish
}

/**
 * Everything about a launch that can be checked before anything connects:
 * the SSH server, the definition, where it is published, the secrets (the
 * vault's own text secrets), and that PCP can reach what it registers.
 */
export async function prepareLaunch(
  ctx: VaultContext,
  input: ServiceLaunchInput,
): Promise<PreparedLaunch> {
  requireFeature("services")
  requireFeature("ssh")

  const { name, description } = normalizeNameAndDescription(input)
  const note = checkPersonalNote(input.note)
  const host = await findServer(ctx, {
    id: input.hostId,
    vaultId: ctx.vaultId,
  })

  if (!host || host.kind !== "ssh") {
    throw invalid("Choose one of your SSH servers to run the service on.")
  }

  let definitionId: string | null = null
  let definition: ServiceDefinition

  if (input.definitionId) {
    const shared = await serviceOfDefinition(ctx, input.definitionId)
    definitionId = shared.id
    definition = shared.definition
  } else {
    let value = input.definition

    if (typeof value === "string") {
      try {
        value = JSON.parse(value)
      } catch {
        throw invalid("The service's definition is not JSON.")
      }
    }

    definition = parseServiceDefinition(value)
  }

  const publish = parsePublish(input.publish, definition)
  const values = checkPlainValues(input.values ?? {}, definition)
  const env = checkEnvBindings(input.env, definition, values)
  checkPcpBindings(definition, env)
  const folders = checkServiceFolders(input.folders ?? NO_FOLDERS, definition)
  const pcpAccess = input.pcpAccess ? checkPcpAccess(input.pcpAccess) : null

  if (pcpAccess && !pcpEnv(definition)) {
    throw invalid(
      "The service's definition does not say which variables take PCP's address and token (pcp).",
    )
  }

  const ids = [...new Set(Object.values(env))]
  const secrets = await db().secret.findMany({
    where: { vaultId: ctx.vaultId, id: { in: ids } },
    select: { ...SECRET_META_SELECT, kind: true },
  })

  const generated = new Set(input.generatedEnv ?? [])

  for (const [variable, id] of Object.entries(env)) {
    const secret = secrets.find((row) => row.id === id)

    if (!secret) {
      throw notFound("A secret chosen for the service")
    }

    // A value PCP made, only where PCP bound it; the owner's own choice
    // is one of their text secrets.
    if (secret.kind !== (generated.has(variable) ? "generated" : "text")) {
      throw invalid(
        generated.has(variable)
          ? `${variable} takes the value PCP made for it, and ${secretName(ctx, secret)} is not one.`
          : `${secretName(ctx, secret)} is not a text secret: a service's variable takes one you typed in.`,
      )
    }
  }

  let exit: PreparedLaunch["exit"] = null

  if (definition.registers.kind === "exit") {
    if (!input.exit?.name?.trim()) {
      throw invalid(
        "Name the exit PCP adds for the service: assistants name it in their calls.",
      )
    }

    exit = await checkNewExit(ctx, input.exit)
  } else if (input.exit) {
    throw invalid("Only a service whose definition registers an exit adds one.")
  }

  return {
    generatedEnv: [...generated].filter((variable) => variable in env),
    name,
    description,
    note,
    host,
    definition,
    definitionId,
    publish,
    env,
    values,
    pcpAccess,
    access: null,
    folders,
    exit,
    containerName: await containerNameFor(ctx, host.id, name),
  }
}

/**
 * A service definition of the vault, as another instance of it is launched:
 * its name, description and definition (its oldest instance's, which every
 * instance shares).
 */
export async function serviceOfDefinition(
  ctx: VaultContext,
  definitionId: string,
): Promise<{
  id: string
  name: string
  description: string
  definition: ServiceDefinition
}> {
  const shared = await definitionForNew(ctx, definitionId, "service")
  const source = await db().serviceSpec.findFirst({
    where: { server: { definitionId: shared.id, vaultId: ctx.vaultId } },
    orderBy: { createdAt: "asc" },
  })

  if (!source) {
    throw notFound("That service definition")
  }

  return {
    id: shared.id,
    name: shared.name,
    description: shared.description,
    definition: readServiceDefinition(openServiceSpec(ctx, source).definition),
  }
}

/** pcp-<name>, not taken by another of the vault's services on that host. */
async function containerNameFor(
  ctx: VaultContext,
  hostId: string,
  name: string,
): Promise<string> {
  const base = `pcp-${(slugify(name) || "service").slice(0, 50)}`
  const taken = new Set(
    (
      await db().serviceSpec.findMany({
        where: { hostId, server: { vaultId: ctx.vaultId } },
        select: SERVICE_OWN_SELECT,
      })
    ).map((spec) => readServiceOwn(ctx, spec).containerName),
  )

  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`

    if (!taken.has(candidate) && CONTAINER_NAME.test(candidate)) {
      return candidate
    }
  }
}

export type LaunchResult = {
  id: string
  /** The ports as published, PCP's own picks among them. */
  publish?: ServicePublish
  /** The API endpoint or MCP server it registered. */
  registeredId: string | null
  registeredKind: "openapi" | "mcp" | null
  /** The exit it added, for an exit's service. */
  exitId?: string | null
}

/** A failed launch PCP kept: the service's server id, for its page's link. */
export class KeptFailedLaunch extends PcpError {
  readonly serviceId: string

  constructor(code: PcpError["code"], message: string, serviceId: string) {
    super(code, message)
    this.name = "KeptFailedLaunch"
    this.serviceId = serviceId
  }
}

/**
 * What an assistant's proposal gets once its service is launched: the token
 * that asked and the levels and tiers the owner left on the page. Kept with
 * the failed service the proposal made, and applied by its relaunch.
 */
export type LaunchCarry = { tokenId: string; access: AccessRule[] }

/** The failure a service keeps, as the own part seals it. */
export function sealedFailure(
  message: string | null,
  carry: LaunchCarry | null = null,
): string {
  return message ? JSON.stringify({ message, ...(carry ? { carry } : {}) }) : ""
}

export function readFailure(json: string | undefined): string | null {
  if (!json) {
    return null
  }

  try {
    const value = JSON.parse(json) as { message?: unknown }
    return typeof value.message === "string" ? value.message : "failed"
  } catch {
    return "failed"
  }
}

export function readCarry(json: string | undefined): LaunchCarry | null {
  try {
    const value = JSON.parse(json ?? "") as { carry?: LaunchCarry }
    return value.carry &&
      typeof value.carry.tokenId === "string" &&
      Array.isArray(value.carry.access)
      ? value.carry
      : null
  } catch {
    return null
  }
}

/** Keeps what the owner chose for the token with the failed service. */
export async function keepLaunchCarry(
  ctx: VaultContext,
  id: string,
  carry: LaunchCarry,
): Promise<void> {
  const loaded = await loadService(ctx, id)

  if (!loaded.failure) {
    return
  }

  loaded.carry = carry
  await db().serviceSpec.update({
    where: { serverId: id },
    data: sealedServiceOwn(ctx, id, ownPart(loaded)),
  })
}

/**
 * The service's rows, made once the container ran (a launch that went
 * through) or once a launch failed (kept, marked failed, with no container).
 */
async function makeServiceRows(
  ctx: VaultContext,
  id: string,
  prepared: PreparedLaunch,
  found: EngineFound,
  publish: ServicePublishAsk,
  options: {
    credentialId: string | null
    failure: string | null
    rebuilt: boolean
  },
): Promise<void> {
  const slug = await uniqueSlug(
    ctx,
    `${slugify(prepared.name) || "service"}-service`,
  )
  const definitionRow = prepared.definitionId
    ? await definitionForNew(ctx, prepared.definitionId, "service")
    : null

  await db().$transaction([
    db().mcpServer.create({
      data: serverCreateData(ctx, {
        id,
        vaultId: ctx.vaultId,
        kind: "service",
        name: `${prepared.name} service`,
        slug,
        description: definitionRow?.description ?? prepared.description,
        url: SERVICE_URL,
        authType: "none",
        authSecretId: options.credentialId,
        definitionId: definitionRow?.id ?? null,
      }),
    }),
    db().serviceSpec.create({
      data: {
        serverId: id,
        ...sealedServiceDefinition(
          ctx,
          id,
          JSON.stringify(prepared.definition),
          canonicalJson(prepared.definition),
        ),
        hostId: prepared.host.id,
        engine: found.engine,
        engineVersion: found.version,
        ...sealedServiceOwn(ctx, id, {
          containerName: prepared.containerName,
          publish: JSON.stringify(publish),
          values: JSON.stringify(prepared.values),
          failure: sealedFailure(options.failure),
          access: sealedPcpAccess(prepared.access),
          folders: sealedFolders(prepared.folders),
        }),
        env: JSON.stringify(prepared.env),
        reach: "tunnel",
        // A failed service is not started by a call or the reconcile pass.
        intendedState: options.failure ? "stopped" : "running",
      },
    }),
  ])
  await ensureDefinition(ctx, id)

  // Another of a definition built here: its siblings pin the image built.
  if (options.rebuilt && definitionRow) {
    await writeServiceDefinition(ctx, id, prepared.definition)
  }

  await storeTools(
    ctx,
    id,
    serviceTools({
      service: prepared.name,
      host: prepared.host.name,
      files: prepared.definition.files?.path ?? null,
    }),
  )

  if (prepared.note) {
    await setPersonalNote(ctx, "server", id, prepared.note)
  }
}

/** What a service kept as failed is, in words an assistant and the page share. */
export function failedWords(loaded: LoadedService): string {
  return `${loaded.server.name} failed to launch and PCP kept it, marked failed, with no container (its definition and settings are saved): you change its host ports or settings on its page and launch it again, or remove it there. It does not start, stop or restart until then. Why it failed: ${(loaded.failure ?? "").slice(0, 600)}`
}

/** Where a launched service is published, and which ports PCP picked. */
export function publishedWords(publish: ServicePublish): string {
  const ports = publish.ports
    .map(
      (port) =>
        `${port.host} → ${port.container}${port.auto ? " (a free port PCP picked)" : ""}`,
    )
    .join(", ")

  return ports ? `Published on ${publish.address}: ${ports}.` : ""
}

/**
 * What a call to a service whose launch failed answers: needs_owner
 * (reason "setup"), the link to its page last, and check_server on the
 * owner's next message, as any answer that hands the owner a page.
 */
function failedAnswer(
  loaded: LoadedService,
  publicUrl: string,
): CallToolResult {
  const pageUrl = pageOf(loaded.server.id, publicUrl)
  const label = `Change ${loaded.server.name} and launch it again in PCP`
  const owner: NeedsOwner = {
    kind: "needs_owner",
    reason: "setup",
    url: pageUrl,
    label: linkLabel(label),
  }

  noteOwnerAsked()

  return {
    content: [
      {
        type: "text",
        text: `Not done yet: ${failedWords(loaded)}\n${nextMessageCheck(`check_server with server "${loaded.server.slug}"`, "it is still failed")}\n\n${linkLastText(pageUrl, label)}`,
      },
    ],
    structuredContent: owner,
  }
}

/** The words that close a failed launch's error: what PCP kept. */
const KEPT_WORDS =
  "PCP kept the service on its page, marked failed: change its host ports or settings there and launch it again."

/**
 * Starts the service and registers what it serves, in one step: finds the
 * engine, pulls the image, runs the container with the variables over
 * standard input, waits for it to be healthy, then makes the service's own
 * server and the endpoint or MCP server. A failure past that start removes
 * the container and the volumes this launch made, and keeps the service
 * (its definition and settings, no container) marked failed, so its page
 * can change a port and launch it again (`existing`: a failed service
 * launched again).
 */
export async function launchServiceOn(
  ctx: VaultContext,
  asked: PreparedLaunch,
  access: ServiceAccess,
  existing?: LoadedService,
): Promise<LaunchResult> {
  requireFeature("services")
  requireFeature("ssh")

  const { host, env } = access
  const found = await engineCall(() => detectEngine(host))
  const id = existing?.server.id ?? newId()
  let prepared: PreparedLaunch = asked
  let rebuilt = false
  let kept: string[] = []
  let madeVolumes: string[] = []
  let registeredId: string | null = null
  let made = false
  let credentialId: string | null = null
  // Whether PCP has asked the engine to make the container yet.
  let touched = false
  // Whether the error already quotes the container's lines.
  let quoted = false

  try {
    // The image: pulled by digest, or built from the repository when the SSH
    // server does not have it. Nothing is on the SSH server yet that a
    // failure here would leave (a build cleans up after itself).
    const image = await engineCall(() =>
      ensureImage(host, found.engine, asked.definition),
    )
    rebuilt = image !== asked.definition.image
    prepared = rebuilt
      ? { ...asked, definition: { ...asked.definition, image } }
      : asked
    const spec = {
      serviceId: id,
      containerName: prepared.containerName,
      definition: prepared.definition,
      publish: prepared.publish,
      folders: prepared.folders,
    }
    await engineCall(() =>
      checkFolders(host, found.engine, prepared.folders, image),
    )

    // Volumes there already (a service removed before, its data kept) stay
    // whatever happens; only the ones this launch makes are taken back.
    const volumeNames = prepared.definition.volumes.map((volume) => volume.name)
    kept = await engineCall(() =>
      existingVolumes(host, found.engine, prepared.containerName, volumeNames),
    )
    madeVolumes = volumeNames.filter((volume) => !kept.includes(volume))

    // `run --detach` makes the container and then starts it: when the
    // start fails (a port in use), the container and its volumes are
    // there, and are taken back below with everything else.
    touched = true
    const ran = await engineCall(() =>
      runPublished(host, found.engine, spec, env),
    )
    // The ports as published: the ones PCP picked are numbers from here on.
    const live: ResolvedLaunch = { ...prepared, publish: ran }

    const health = await waitHealthy(
      host,
      found.engine,
      live.containerName,
      { ...live, reach: "tunnel" },
      access,
    )

    if (!health.ok) {
      quoted = true
      throw new EngineError(
        `${live.name} did not become healthy: ${health.detail}${await logExcerpt(host, found.engine, live.containerName, env.redact)}`,
      )
    }

    // An exit's proxy password, which upstream.ts made for this container:
    // kept as the service's own managed secret, for the exit to sign in.
    if (access.proxyAuth) {
      credentialId = (
        await writeManagedSecret(ctx, {
          name: proxySecretName(id),
          description: `The password PCP made for ${live.name}'s proxy (an exit).`,
          value: access.proxyAuth.password,
          kind: "proxy_password",
        })
      ).id
    }

    if (existing) {
      await db().$transaction([
        db().serviceSpec.update({
          where: { serverId: id },
          data: {
            engine: found.engine,
            engineVersion: found.version,
            ...sealedServiceOwn(ctx, id, {
              containerName: live.containerName,
              publish: JSON.stringify(live.publish),
              values: JSON.stringify(live.values),
              failure: "",
              access: sealedPcpAccess(live.access),
              folders: sealedFolders(live.folders),
            }),
            env: JSON.stringify(live.env),
            reach: "tunnel",
            intendedState: "running",
          },
        }),
        ...(credentialId
          ? [
              db().mcpServer.update({
                where: { id },
                data: { authSecretId: credentialId },
              }),
            ]
          : []),
      ])

      if (rebuilt) {
        await writeServiceDefinition(ctx, id, live.definition)
      }
    } else {
      await makeServiceRows(ctx, id, live, found, live.publish, {
        credentialId,
        failure: null,
        rebuilt,
      })
    }

    made = true

    const registered = await register(ctx, live, id, access)
    const exitId = registered?.kind === "exit" ? registered.id : null
    registeredId =
      registered && registered.kind !== "exit" ? registered.id : null

    if (registeredId) {
      await db().serviceSpec.update({
        where: { serverId: id },
        data: { registeredId },
      })
    }

    await setServerStatus(ctx, id, "ok", "", { lastSyncedAt: new Date() })

    return {
      id,
      publish: live.publish,
      registeredId,
      registeredKind:
        registered && registered.kind !== "exit" ? registered.kind : null,
      exitId,
    }
  } catch (error) {
    // Read before the container goes: what it wrote is why, often.
    const lines =
      quoted || !touched
        ? ""
        : await logExcerpt(
            host,
            found.engine,
            prepared.containerName,
            env.redact,
          )
    const undone: string[] = []
    const name = prepared.containerName
    const volumesWord = (list: string[]) =>
      `the volume${list.length === 1 ? "" : "s"} ${list.map((volume) => volumeOnHost(name, volume)).join(", ")}`

    if (touched) {
      try {
        await removeContainer(host, found.engine, name, {
          volumes: madeVolumes,
        })
        undone.push(
          `removed the container ${name}${madeVolumes.length > 0 ? ` and ${volumesWord(madeVolumes)} it made` : ""} from ${host.name}`,
        )
      } catch (removal) {
        undone.push(
          `could not take everything back on ${host.name} (${removal instanceof Error ? removal.message : String(removal)}): remove the container ${name}${madeVolumes.length > 0 ? ` and ${volumesWord(madeVolumes)}` : ""} there by hand`,
        )
      }
    }

    if (kept.length > 0) {
      undone.push(
        `kept ${volumesWord(kept)}, which ${kept.length === 1 ? "was" : "were"} there before`,
      )
    }

    if (registeredId) {
      await deleteServer(ctx, registeredId).catch(() => {})
    }

    // The proxy password of a launch that did not go through is made again
    // by the next one.
    if (credentialId) {
      if (made || existing) {
        await db()
          .mcpServer.updateMany({
            where: { id, authSecretId: credentialId },
            data: { authSecretId: null },
          })
          .catch(() => {})
      }

      await db()
        .secret.deleteMany({
          where: { id: credentialId, kind: "proxy_password" },
        })
        .catch(() => {})
    }

    const reason = makeRedactor(env.redact).text(
      `${error instanceof Error ? error.message : String(error)}${lines}`,
    )
    const failure =
      `${reason}\n${undone.length > 0 ? `PCP ${undone.join(" and ")}. ` : ""}`.slice(
        0,
        3600,
      )
    const code = isPcpError(error) ? error.code : "upstream"

    // Before PCP asked the engine for anything (an image that cannot be
    // had, a build that is refused) nothing is there to change on a page:
    // the error says why, and nothing is kept.
    if (!touched) {
      throw new PcpError(code, reason.slice(0, 4000))
    }

    // An exit is the owner's launch alone, with the name they gave it:
    // nothing of it is kept to launch again.
    if (prepared.definition.registers.kind === "exit") {
      if (made && !existing) {
        await dropServiceRow(id)
      }

      throw new PcpError(code, `${failure}`.trim().slice(0, 4000))
    }

    // The service stays, marked failed, with what was asked and no container.
    try {
      if (made || existing) {
        await db().serviceSpec.update({
          where: { serverId: id },
          data: {
            registeredId: null,
            intendedState: "stopped",
            ...sealedServiceOwn(ctx, id, {
              containerName: prepared.containerName,
              publish: JSON.stringify(asked.publish),
              values: JSON.stringify(prepared.values),
              failure: sealedFailure(failure.trim(), existing?.carry ?? null),
              access: sealedPcpAccess(prepared.access),
              folders: sealedFolders(prepared.folders),
            }),
          },
        })
      } else {
        await makeServiceRows(ctx, id, prepared, found, asked.publish, {
          credentialId: null,
          failure: failure.trim(),
          rebuilt,
        })
      }

      await setServerStatus(
        ctx,
        id,
        "error",
        `${prepared.name} failed to launch: ${failure.trim().slice(0, 300)}`,
        { lastSyncedAt: new Date() },
      )
    } catch (keeping) {
      // Nothing could be kept: say what went wrong, and that nothing is.
      if (made && !existing) {
        await dropServiceRow(id)
      }

      throw new PcpError(
        code,
        `${failure}PCP could not keep the service (${keeping instanceof Error ? keeping.message : String(keeping)}).`.slice(
          0,
          4000,
        ),
      )
    }

    throw new KeptFailedLaunch(code, `${failure}${KEPT_WORDS}`, id)
  }
}

/** Engine failures as PcpErrors the owner's page and the gateway show. */
export async function engineCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isPcpError(error)) {
      throw error
    }

    throw new PcpError(
      "upstream",
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * The service's own rows, without touching the host: its exit goes with it
 * (a cascade), and every level set for that exit, and its proxy password.
 */
async function dropServiceRow(id: string): Promise<void> {
  const row = await db().mcpServer.findUnique({
    where: { id },
    select: { definitionId: true, authSecretId: true, vaultId: true },
  })
  const exits = await db().exit.findMany({
    where: { serviceId: id },
    select: { id: true },
  })

  if (row && exits.length > 0) {
    await db().webFetchRule.deleteMany({
      where: {
        vaultId: row.vaultId,
        kind: "exit",
        key: { in: exits.map((exit) => exit.id) },
      },
    })
  }

  await db().mcpServer.deleteMany({ where: { id } })
  exits.forEach((exit) => forgetExitAnswers(exit.id))

  if (row?.authSecretId) {
    await db().secret.deleteMany({
      where: { id: row.authSecretId, kind: "proxy_password" },
    })
  }

  await forgetUnusedDefinition(row?.definitionId ?? null)
}

/** The endpoint, MCP server or exit the service serves, made as the owner's. */
async function register(
  ctx: VaultContext,
  prepared: ResolvedLaunch,
  serviceId: string,
  access: ServiceAccess,
): Promise<{ id: string; kind: "openapi" | "mcp" | "exit" } | null> {
  const registers = prepared.definition.registers

  if (registers.kind === "none") {
    return null
  }

  if (registers.kind === "exit") {
    const { id } = await createServiceExit(ctx, {
      serverId: prepared.host.id,
      serviceId,
      name: prepared.exit!.name,
      label: prepared.exit!.label,
    })

    return { id, kind: "exit" }
  }

  // On the SSH server's side: PCP reaches it through the SSH connection
  // (upstream.ts serviceTunnel), whatever address it is published on.
  const sshHost = sshHostOf(prepared.host)
  const origin = serviceOrigin(
    prepared.publish,
    sshHost,
    registers.port,
    "tunnel",
  )!

  const auth = registerAuth(registers)
  const header = auth
    ? {
        authType: "header" as const,
        authHeaderName: auth.header,
        authValueTemplate: auth.template,
        authSecretId: prepared.env[auth.env],
        // A value PCP made for that variable, as launch checked it.
        authSecretGenerated: prepared.generatedEnv.includes(auth.env),
      }
    : { authType: "none" as const }

  if (registers.kind === "mcp") {
    const { id } = await createServer(ctx, {
      name: prepared.name,
      description: prepared.description,
      url: `${origin}${registers.path}`,
      ...header,
      // The owner's own machine: a private address is what it is.
      publicOnly: false,
    })

    return { id, kind: "mcp" }
  }

  const { id, sync } = await createEndpoint(ctx, {
    name: prepared.name,
    description: prepared.description,
    specSource: "url",
    specUrl: `${origin}${registers.specPath}`,
    baseUrl: `${origin}${registers.basePath === "/" ? "" : registers.basePath}`,
    readOnly: false,
    publicOnly: false,
    reach: { dial: serviceDial(prepared.publish, sshHost, forwardOf(access)) },
    ...header,
  })

  if (sync.status !== "ok") {
    await deleteServer(ctx, id).catch(() => {})
    throw new PcpError(
      "upstream",
      `PCP could not read the API schema the service serves: ${sync.message}`,
    )
  }

  return { id, kind: "openapi" }
}

// ---- Health and status -------------------------------------------------------

/** `checked`: a health check said so, not only that it runs. */
type Health = { ok: true; checked?: boolean } | { ok: false; detail: string }

/** The way through the SSH connection; upstream.ts always hands one in. */
function forwardOf(access: Pick<ServiceAccess, "forward">): ServiceForward {
  if (!access.forward) {
    throw new PcpError(
      "state",
      "PCP has no connection to the service's SSH server to reach it through.",
    )
  }

  return access.forward
}

/**
 * One look at the health check's address: 2xx or 3xx is healthy. With
 * `dial`, through the SSH connection (a tunnelled service), else from PCP.
 */
export async function probeHealth(
  url: string,
  dial?: SendOptions["dial"],
): Promise<Health> {
  try {
    const response = await send(
      url,
      {
        signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
        headers: { accept: "*/*" },
      },
      dial ? { dial } : {},
    )
    // Read to its end (a health answer is short), not cancelled: a body
    // cancelled under node:http (send's) can still be written to.
    await readCapped(response, HEALTH_BODY_BYTES).catch(() => {})

    return response.status >= 200 && response.status < 400
      ? { ok: true }
      : {
          ok: false,
          detail: `its health check answered HTTP ${response.status}`,
        }
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code
    const why = dial
      ? error instanceof Error
        ? error.message.slice(0, 300)
        : "no answer"
      : (cause ?? (error instanceof Error ? error.name : "no answer"))
    return {
      ok: false,
      detail: `its health check did not answer (${why})`,
    }
  }
}

/** Where a service is, as its health check and status read it. */
type Reached = {
  definition: ServiceDefinition
  publish: ServicePublish
  reach: ServiceReach
}

/**
 * One look at an exit's proxy, through the SSH connection to the SSH
 * server's loopback where it is published: healthy when it opens a
 * connection to the first DNS-over-HTTPS resolver (exits/doh.ts), the
 * first thing an exit does. A VPN that is down fails here, as a call would.
 */
export async function probeExitProxy(
  definition: ServiceDefinition,
  publish: ServicePublish,
  access: Pick<ServiceAccess, "loopback" | "proxyAuth">,
): Promise<Health> {
  const registers = definition.registers

  if (registers.kind !== "exit" || !access.loopback) {
    return { ok: false, detail: "PCP cannot reach its proxy" }
  }

  const port = publish.ports.find(
    (entry) => entry.container === registers.port,
  )?.host

  if (port === undefined || publish.address !== EXIT_PUBLISH_ADDRESS) {
    return {
      ok: false,
      detail: `its proxy is not published on ${EXIT_PUBLISH_ADDRESS}`,
    }
  }

  const resolver = DOH_RESOLVERS[0]!
  const signal = AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS)
  let socket: Duplex | null = null

  try {
    socket = await access.loopback(port, signal)
    const options = { auth: access.proxyAuth, signal }

    if (registers.protocol === "socks5") {
      await socks5Connect(socket, resolver.address, 443, options)
    } else {
      await httpConnect(socket, resolver.address, 443, options)
    }

    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      detail: `its proxy did not connect out (${(error instanceof Error ? error.message : String(error)).slice(0, 200)})`,
    }
  } finally {
    socket?.destroy()
  }
}

/**
 * The health check's address and how to reach it: through the SSH
 * connection for a tunnelled service (none without one), from PCP's machine
 * for one reached directly. Null when PCP cannot make the check itself.
 */
function healthCheck(
  service: Reached,
  sshHost: string,
  access?: Pick<ServiceAccess, "forward">,
): { url: string; dial?: SendOptions["dial"] } | null {
  const { definition, publish, reach } = service

  if (definition.health.kind !== "http") {
    return null
  }

  if (reach === "tunnel" && !access?.forward) {
    return null
  }

  const origin = serviceOrigin(publish, sshHost, definition.health.port, reach)

  if (!origin) {
    return null
  }

  return {
    url: `${origin}${definition.health.path}`,
    ...(reach === "tunnel"
      ? { dial: serviceDial(publish, sshHost, access!.forward!) }
      : {}),
  }
}

/**
 * Health as one word: the check PCP makes itself where it can reach the
 * service, else the image's own (the engine's), else "unchecked".
 */
async function healthOf(
  state: ContainerState,
  service: Reached,
  sshHost: string,
  access?: Pick<ServiceAccess, "loopback" | "proxyAuth" | "forward">,
): Promise<{ health: ServiceHealth; detail: string | null }> {
  const { definition, publish } = service

  if (state.state !== "running") {
    return { health: "unchecked", detail: null }
  }

  // An exit: the image's own check while it starts or fails, then its proxy
  // through the SSH connection, which is what a call goes through.
  if (definition.registers.kind === "exit" && access?.loopback) {
    if (
      state.engineHealth === "starting" ||
      state.engineHealth === "unhealthy"
    ) {
      return { health: state.engineHealth, detail: null }
    }

    const probe = await probeExitProxy(definition, publish, access)
    return probe.ok
      ? { health: "healthy", detail: null }
      : { health: "unhealthy", detail: probe.detail }
  }

  const check = healthCheck(service, sshHost, access)

  if (check) {
    const probe = await probeHealth(check.url, check.dial)
    return probe.ok
      ? { health: "healthy", detail: null }
      : { health: "unhealthy", detail: probe.detail }
  }

  if (
    state.engineHealth === "healthy" ||
    state.engineHealth === "unhealthy" ||
    state.engineHealth === "starting"
  ) {
    return { health: state.engineHealth, detail: null }
  }

  return { health: "unchecked", detail: null }
}

/**
 * Waits, bounded, for a container just started to be running and healthy;
 * gives up at once on one that exited.
 */
export async function waitHealthy(
  host: ServiceHost,
  engine: ServiceEngine,
  containerName: string,
  service: Reached,
  access: ServiceAccess,
): Promise<Health> {
  const { waitMs, intervalMs } = access.timing ?? {
    waitMs: HEALTH_WAIT_MS,
    intervalMs: HEALTH_INTERVAL_MS,
  }
  const deadline = Date.now() + waitMs
  const sshHost = host.address
  let last = "it did not start"

  for (;;) {
    const state = await inspectContainer(
      host,
      engine,
      containerName,
      access.env.redact,
    )

    if (state.state === "exited" || state.state === "dead") {
      return {
        ok: false,
        detail: `it exited${state.exitCode !== null ? ` with code ${state.exitCode}` : ""}${state.error ? ` (${state.error})` : ""}`,
      }
    }

    if (state.state === "missing") {
      return { ok: false, detail: "its container is gone" }
    }

    if (state.state === "running") {
      const { health, detail } = await healthOf(state, service, sshHost, access)

      if (health === "healthy" || health === "unchecked") {
        return { ok: true, checked: health === "healthy" }
      }

      last = detail ?? `the engine says it is ${health}`
    }

    if (Date.now() + intervalMs > deadline) {
      return {
        ok: false,
        detail: `${last}, after ${Math.round(waitMs / 1000)} seconds`,
      }
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/**
 * What the container wrote, for a message about why it failed: its first
 * and last lines (scrubbed), or nothing when it wrote none or cannot be
 * read. A container that was made and never started has none.
 */
export async function logExcerpt(
  host: ServiceHost,
  engine: ServiceEngine,
  containerName: string,
  redact: string[],
): Promise<string> {
  try {
    const { text } = await containerLogs(
      host,
      engine,
      containerName,
      { lines: EXCERPT_READ_LINES },
      redact,
    )
    return excerptOf(text)
  } catch {
    return ""
  }
}

/** Lines read for an excerpt, and how many of each end it shows. */
const EXCERPT_READ_LINES = 200
const EXCERPT_LINES = 10

/** The first and last lines of what a container wrote, bounded. */
export function excerptOf(text: string): string {
  const lines = text.trim() ? text.trim().split(/\r?\n/) : []

  if (lines.length === 0) {
    return ""
  }

  if (lines.length <= EXCERPT_LINES * 2) {
    return `. Its lines:\n${lines.join("\n").slice(-3000)}`
  }

  return `. Its first lines:\n${lines.slice(0, EXCERPT_LINES).join("\n").slice(0, 1500)}\n…\nIts last lines:\n${lines.slice(-EXCERPT_LINES).join("\n").slice(-1500)}`
}

export type ServiceHealth = "healthy" | "unhealthy" | "starting" | "unchecked"

export type ServiceStatus = {
  /** running | exited | created | paused | restarting | dead | missing */
  state: string
  health: ServiceHealth
  /** Why it is not healthy, or what the engine said went wrong. */
  detail: string | null
  startedAt: string | null
  exitCode: number | null
  /** The image the container runs, by digest. */
  image: string | null
  /** The image its definition names (none before a build's first). */
  definitionImage: string | null
  /** It runs the image its definition names. */
  upToDate: boolean
  /** The container by that name is not this service's (its pcp.service label). */
  foreign: boolean
  engine: ServiceEngine
  engineVersion: string
  /** Where PCP reaches it, when it can (as the SSH server does, for a tunnel). */
  url: string | null
  /** Through the SSH connection, or directly from PCP's machine. */
  reach: ServiceReach
  /**
   * What went wrong beside a remake that worked: the MCP server it
   * registered could not take the header its definition names
   * (followRegisteredAuth). Said with the status (statusWords).
   */
  note?: string
}

/**
 * The service's container. At the end of an update (beside.ts) the new one
 * takes the old one's name: when none has the name this was read with, the
 * service's other name is looked at, and kept when its own one has that.
 */
async function findContainer(
  loaded: LoadedService,
  access: Pick<ServiceAccess, "host" | "env">,
): Promise<ContainerState> {
  const look = (name: string) =>
    inspectContainer(access.host, loaded.engine, name, access.env.redact)
  const name = loaded.spec.containerName
  const state = await look(name)

  if (state.state !== "missing") {
    return state
  }

  const row = await db().serviceSpec.findUnique({
    where: { serverId: loaded.server.id },
    select: SERVICE_OWN_SELECT,
  })
  const now = row ? readServiceOwn(loaded.ctx, row).containerName : name

  for (const other of new Set([now, mainName(now)])) {
    if (other !== name) {
      const found = await look(other)

      if (found.serviceLabel === loaded.server.id) {
        loaded.spec.containerName = other
        return found
      }
    }
  }

  return state
}

/** The service's state on its SSH server now, read through the engine. */
export async function serviceStatusOn(
  loaded: LoadedService,
  access: ServiceAccess,
): Promise<ServiceStatus> {
  requireFeature("services")
  requireFeature("ssh")

  const state = await engineCall(() => findContainer(loaded, access))
  const foreign =
    state.state !== "missing" && state.serviceLabel !== loaded.server.id
  const { health, detail } = foreign
    ? { health: "unchecked" as const, detail: null }
    : await healthOf(state, loaded, access.host.address, access)
  const port =
    loaded.definition.registers.kind !== "none"
      ? loaded.definition.registers.port
      : loaded.definition.ports[0]?.container

  const status: ServiceStatus = {
    state: state.state,
    health,
    detail: detail ?? state.error,
    startedAt: state.startedAt,
    exitCode: state.exitCode,
    image: state.image,
    definitionImage: loaded.definition.image ?? null,
    upToDate: runsImage(state, loaded.definition.image),
    foreign,
    engine: loaded.engine,
    engineVersion: loaded.spec.engineVersion,
    // An exit's proxy is no address of PCP's to show: it is reached
    // through the SSH connection only. A tunnelled service's is as the SSH
    // server reaches it.
    url:
      port === undefined || loaded.definition.registers.kind === "exit"
        ? null
        : serviceOrigin(
            loaded.publish,
            access.host.address,
            port,
            loaded.reach,
          ),
    reach: loaded.reach,
  }

  await recordStatus(loaded, status)
  return status
}

/**
 * Whether the container runs the image the definition pins: by name for a
 * pulled one, by image id for one built on the SSH server.
 */
function runsImage(state: ContainerState, image: string | undefined): boolean {
  if (!image) {
    return false
  }

  if (LOCAL_IMAGE.test(image)) {
    return state.imageId === runReference(image)
  }

  return state.image === image
}

/** The status in words, for the server's row and an assistant. */
export function statusWords(name: string, status: ServiceStatus): string {
  const words = stateWords(name, status)
  return status.note ? `${words} ${status.note}` : words
}

function stateWords(name: string, status: ServiceStatus): string {
  if (status.foreign) {
    return `The container named for ${name} on its SSH server is not the one PCP started.`
  }

  if (status.state === "missing") {
    return `${name}'s container is gone from its SSH server.`
  }

  if (status.state !== "running") {
    return `${name} is ${status.state === "exited" ? "stopped" : status.state}${status.exitCode !== null && status.state === "exited" ? ` (it exited with code ${status.exitCode})` : ""}.`
  }

  if (status.health === "unhealthy") {
    return `${name} is running but unhealthy: ${status.detail ?? "its health check fails"}.`
  }

  return `${name} is running${status.health === "healthy" ? " and healthy" : ""}.`
}

/** What was read is what the service's row shows until the next look. */
async function recordStatus(
  loaded: LoadedService,
  status: ServiceStatus,
): Promise<void> {
  const fine =
    !status.foreign &&
    status.state === "running" &&
    status.health !== "unhealthy"

  await setServerStatus(
    loaded.ctx,
    loaded.server.id,
    fine ? "ok" : "error",
    fine ? "" : statusWords(loaded.server.name, status),
    { lastSyncedAt: new Date() },
  )
}

// ---- Running it --------------------------------------------------------------

/** Keeps what the owner (or an assistant's start or stop) asked of it last. */
async function recordIntent(
  loaded: LoadedService,
  intent: ServiceIntent,
): Promise<void> {
  if (loaded.intent !== intent) {
    await db().serviceSpec.update({
      where: { serverId: loaded.server.id },
      data: { intendedState: intent },
    })
    loaded.intent = intent
  }
}

/**
 * Start, stop or restart. Starting one whose container is gone makes it
 * again from the definition (the variables are in `access`); starting and
 * restarting wait for it to be healthy. What was asked is kept: a service
 * stopped here is not started again by a call or the reconcile pass.
 */
export async function serviceActionOn(
  loaded: LoadedService,
  action: ContainerAction,
  access: ServiceAccess,
): Promise<ServiceStatus> {
  requireFeature("services")
  requireFeature("ssh")

  if (loaded.failure) {
    throw new PcpError("state", failedWords(loaded))
  }

  const before = await serviceStatusOn(loaded, access)

  if (before.foreign) {
    throw new PcpError(
      "state",
      statusWords(loaded.server.name, before) +
        " PCP leaves it alone: remove or rename it on the SSH server, then start the service again.",
    )
  }

  // An engine finds a mounted folder by its path each time it starts one.
  if (
    action !== "stop" &&
    before.state !== "missing" &&
    !(action === "start" && before.state === "running")
  ) {
    await engineCall(() =>
      checkFolders(access.host, loaded.engine, loaded.folders),
    )
  }

  await recordIntent(loaded, action === "stop" ? "stopped" : "running")

  if (action === "start" && before.state === "missing") {
    return recreateServiceOn(loaded, access)
  }

  if (!(action === "start" && before.state === "running")) {
    await engineCall(() =>
      containerAction(
        access.host,
        loaded.engine,
        loaded.spec.containerName,
        action,
      ),
    )
  }

  if (action !== "stop") {
    const health = await waitHealthy(
      access.host,
      loaded.engine,
      loaded.spec.containerName,
      loaded,
      access,
    )

    if (!health.ok) {
      const status = await serviceStatusOn(loaded, access)
      throw new PcpError(
        "upstream",
        `${loaded.server.name} did not become healthy: ${health.detail}.`.concat(
          status.state === "running"
            ? ""
            : ` ${statusWords(loaded.server.name, status)}`,
        ),
      )
    }
  }

  return serviceStatusOn(loaded, access)
}

/**
 * What the service registered names the port it was published on: when a
 * remake published another, its address (an MCP server's, an endpoint's
 * base and schema) follows, the host port part only, the path kept.
 */
async function followPublishedPort(
  loaded: LoadedService,
  before: ServicePublish,
): Promise<void> {
  const registers = loaded.definition.registers
  const id = loaded.spec.registeredId

  if (!id || (registers.kind !== "mcp" && registers.kind !== "openapi")) {
    return
  }

  const registered = await findServer(loaded.ctx, { id })

  if (registered) {
    await writeServer(
      loaded.ctx,
      id,
      movedAddresses(loaded, before, registered),
    )
  }
}

/** The addresses of what the service registered, at the ports it has now. */
export function movedAddresses(
  loaded: LoadedService,
  before: ServicePublish,
  registered: Pick<OpenServer, "url" | "specUrl">,
): { url: string; specUrl?: string | null } {
  const registers = loaded.definition.registers
  const as = {
    url: registered.url,
    ...(registered.specUrl ? { specUrl: registered.specUrl } : {}),
  }

  if (registers.kind !== "mcp" && registers.kind !== "openapi") {
    return as
  }

  const now = serviceOrigin(loaded.publish, "", registers.port, "tunnel")
  // One launched before tunnels names the address it was reached at directly.
  const were = [
    serviceOrigin(before, "", registers.port, "tunnel"),
    loaded.host
      ? serviceOrigin(before, sshHostOf(loaded.host), registers.port, "direct")
      : null,
  ].filter((was): was is string => was !== null && was !== now)

  if (!now || were.length === 0) {
    return as
  }

  const swap = (address: string | null) => {
    const was = were.find(
      (each) => address === each || address?.startsWith(`${each}/`),
    )

    return address && was ? `${now}${address.slice(was.length)}` : address
  }

  return {
    url: swap(registered.url) ?? registered.url,
    ...(registered.specUrl ? { specUrl: swap(registered.specUrl) } : {}),
  }
}

/** Writes the ports as published to the service's own part. */
async function saveOwnPublish(loaded: LoadedService): Promise<void> {
  await db().serviceSpec.update({
    where: { serverId: loaded.server.id },
    data: sealedServiceOwn(loaded.ctx, loaded.server.id, ownPart(loaded)),
  })
}

/**
 * The image the service runs, had on its SSH server. One built here and
 * gone since (pruned) is built again from the same commit, and pinned.
 */
export async function haveImage(
  loaded: LoadedService,
  access: Pick<ServiceAccess, "host">,
): Promise<void> {
  const image = await engineCall(() =>
    ensureImage(access.host, loaded.engine, loaded.definition),
  )

  if (image !== loaded.definition.image) {
    loaded.definition = { ...loaded.definition, image }
    await writeServiceDefinition(
      loaded.ctx,
      loaded.server.id,
      loaded.definition,
    )
  }
}

/**
 * Refuses a service's folders that are not on its SSH server as the owner
 * gave them, or cannot be had with the image, before its container is
 * touched (engine.ts checkFolders).
 */
export async function lookAtFolders(
  loaded: Pick<LoadedService, "folders" | "engine" | "definition">,
  access: Pick<ServiceAccess, "host">,
  image = loaded.definition.image,
): Promise<void> {
  await engineCall(() =>
    checkFolders(access.host, loaded.engine, loaded.folders, image),
  )
}

/**
 * Makes the container again from the definition and the variables as they
 * are now (after a secret changed, or an update), keeping its volumes. A
 * service reached directly until now is reached through the SSH connection
 * from here on, once it is healthy that way. `published` is where it was
 * published until now, when the caller changed that (changes.ts): what it
 * registered follows from there.
 */
export async function recreateServiceOn(
  loaded: LoadedService,
  access: ServiceAccess,
  published: ServicePublish = loaded.publish,
): Promise<ServiceStatus> {
  requireFeature("services")
  requireFeature("ssh")

  if (loaded.failure) {
    throw new PcpError("state", failedWords(loaded))
  }

  const name = loaded.spec.containerName
  const reach: ServiceReach = access.forward ? "tunnel" : loaded.reach

  // The image first: when it cannot be had, the container runs on as it was.
  await haveImage(loaded, access)
  // Its definition may have changed under it, by another service of it.
  checkServiceFolders(loaded.folders, loaded.definition)
  await lookAtFolders(loaded, access)

  await engineCall(() => removeContainer(access.host, loaded.engine, name))
  await recordIntent(loaded, "running")

  try {
    // The ports PCP picked stay while they are free, and are picked again
    // when something else took them since; a port the owner chose stays
    // theirs, and a remake that finds it taken stops.
    const ran = await engineCall(() =>
      runPublished(
        access.host,
        loaded.engine,
        {
          serviceId: loaded.server.id,
          containerName: name,
          definition: loaded.definition,
          publish: loaded.ask,
          folders: loaded.folders,
        },
        access.env,
      ),
    )

    if (JSON.stringify(ran) !== JSON.stringify(published)) {
      loaded.publish = ran
      loaded.ask = ran
      forgetMovedPorts(loaded.server.id)
      await saveOwnPublish(loaded)
      await followPublishedPort(loaded, published)
    }
  } catch (error) {
    throw await failedRecreate(loaded, access, error)
  }

  const note = await followRegisteredAuth(loaded)

  const health = await waitHealthy(
    access.host,
    loaded.engine,
    name,
    { ...loaded, reach },
    access,
  )

  if (health.ok && reach !== loaded.reach) {
    await db().serviceSpec.update({
      where: { serverId: loaded.server.id },
      data: { reach },
    })
    loaded.reach = reach
  }

  // The image may serve other tools now: read them before the answer, so
  // search, list_tools and the owner's levels start from the new list. Not
  // when the registered server could not take its header (its row says so).
  const readNote =
    health.ok && !note ? ((await access.afterRemake?.(loaded)) ?? null) : null
  const status = await serviceStatusOn(loaded, access)

  if (!health.ok) {
    throw new PcpError(
      "upstream",
      `${loaded.server.name} was made again but did not become healthy: ${health.detail}${note ? ` ${note}` : ""}${await logExcerpt(access.host, loaded.engine, name, access.env.redact)}`,
    )
  }

  const notes = [note, readNote].filter(Boolean).join(" ")

  return notes ? { ...status, note: notes } : status
}

/**
 * The MCP server a service registered sends the header its definition
 * names now, with the secret bound to that variable now: a remake (an
 * update to a definition that gained `auth`, a variable bound to another
 * secret) brings one registered before in step with the container just
 * made. A definition that names no header leaves the server's credential
 * as it is (the owner may have set one), and so does a server the owner
 * moved to OAuth. An API endpoint keeps the header it was made with: its
 * header shapes its tools.
 *
 * The container is up by now, so a server that cannot take the header (one
 * of its further headers has that name) does not undo the remake: that
 * server's row says what failed and how to fix it, and the same words come
 * back as the remake's note. Null when nothing went wrong.
 */
async function followRegisteredAuth(
  loaded: LoadedService,
): Promise<string | null> {
  const registers = loaded.definition.registers
  const auth = registers.kind === "mcp" ? registers.auth : undefined
  const secretId = auth ? loaded.env[auth.env] : undefined
  const id = loaded.spec.registeredId

  if (!auth || !secretId || !id) {
    return null
  }

  try {
    await setMcpHeaderCredential(loaded.ctx, id, {
      headerName: auth.header,
      valueTemplate: auth.template,
      secretId,
    })
    return null
  } catch (error) {
    const registered = await findServer(loaded.ctx, { id })
    const note = `${loaded.server.name} was made again, but the MCP server it registered${registered ? ` (${registered.name})` : ""} could not take ${auth.env}'s secret in ${auth.header} and sends what it did before: ${error instanceof Error ? error.message : String(error)}`

    await setServerStatus(loaded.ctx, id, "error", note).catch(() => {})
    return note
  }
}

/**
 * The old container is gone and the new one did not start (a port taken
 * since, an engine that refused): the one made is taken out again (its
 * volumes, the service's data, stay), the service is marked failed on its
 * row, and the error says so and how to make it again.
 */
async function failedRecreate(
  loaded: LoadedService,
  access: ServiceAccess,
  error: unknown,
): Promise<PcpError> {
  const name = loaded.spec.containerName
  const lines = await logExcerpt(
    access.host,
    loaded.engine,
    name,
    access.env.redact,
  )
  const left = await removeContainer(access.host, loaded.engine, name).then(
    () => "",
    (removal: unknown) =>
      ` PCP could not take out the container it made (${removal instanceof Error ? removal.message : String(removal)}): remove ${name} on ${access.host.name} by hand first.`,
  )
  const reason = makeRedactor(access.env.redact).text(
    `${error instanceof Error ? error.message : String(error)}${lines}`,
  )
  const message =
    `${loaded.server.name} could not be made again: ${reason}\nIts old container is gone; its volumes and settings stay.${left} Once what stopped it is fixed (a port in use on ${access.host.name}, say), Start on its page or its start tool makes it again.`.slice(
      0,
      4000,
    )

  // The row says it first, within what a status line keeps.
  const said = makeRedactor(access.env.redact).text(
    error instanceof Error ? error.message : String(error),
  )
  await setServerStatus(
    loaded.ctx,
    loaded.server.id,
    "error",
    `${loaded.server.name} could not be made again and has no container now: Start makes it again once what stopped it is fixed. ${said}`,
    { lastSyncedAt: new Date() },
  ).catch(() => {})

  return new PcpError(isPcpError(error) ? error.code : "upstream", message)
}

/**
 * The image a definition runs, on this SSH server: pulled by its digest,
 * or for one built from a repository, the image built there, built (again)
 * when the SSH server does not have it. Answers the image to pin, which
 * differs from the definition's only after a build.
 */
export async function ensureImage(
  host: ServiceHost,
  engine: ServiceEngine,
  definition: ServiceDefinition,
): Promise<string> {
  if (definition.build) {
    if (
      definition.image &&
      (await imagePresent(host, engine, definition.image))
    ) {
      return definition.image
    }

    return buildImage(host, engine, definition.build)
  }

  if (!definition.image) {
    throw new EngineError("A service's image is pinned by digest.")
  }

  const { image } = definition

  // A digest names one image for good, so one the SSH server has is that
  // one: a registry that is away, or no longer keeps it, stops no remake
  // (and no return to the image from before).
  await pullImage(host, engine, image).catch(async (error: unknown) => {
    if (!(await imagePresent(host, engine, image).catch(() => false))) {
      throw error
    }
  })
  return image
}

/** Whether an update may run the new container beside the old one (beside.ts). */
export function runsBeside(
  loaded: Pick<
    LoadedService,
    "reach" | "failure" | "intent" | "ask" | "folders" | "definition"
  >,
  definition: ServiceDefinition = loaded.definition,
): boolean {
  const volumes = [...loaded.definition.volumes, ...definition.volumes]

  return (
    loaded.reach === "tunnel" &&
    !loaded.failure &&
    loaded.intent === "running" &&
    definition.registers.kind !== "exit" &&
    loaded.ask.ports.length > 0 &&
    loaded.ask.ports.every((port) => port.auto && port.host !== undefined) &&
    volumes.length === 0 &&
    loaded.folders.folders.every((folder) => folder.access === "read")
  )
}

/** What an update is asked for: by the owner, or as an assistant proposed it. */
export type ServiceUpdateChoice = {
  /** A digest of the same repository (an assistant's proposal, approved). */
  image?: string
  /** The definition's hash when the owner was asked: unchanged, or nothing. */
  basis?: string
  /** A service built from a repository: the commit to build. */
  commit?: string
}

/**
 * The definition an update pins, its image had on the SSH server and
 * nothing that runs touched or written yet: the newest of the definition's
 * `source` tag, or the image named (`image`, of the same repository); for
 * one built from a repository, the image built from `commit`. Without
 * either, the definition as it is, the same object. upstream.ts updateTo
 * writes it and makes the container.
 */
export async function updatedDefinition(
  loaded: LoadedService,
  access: Pick<ServiceAccess, "host">,
  choice: ServiceUpdateChoice = {},
): Promise<ServiceDefinition> {
  requireFeature("services")
  requireFeature("ssh")

  // Nothing of a service whose launch failed is changed before it runs.
  if (loaded.failure) {
    throw new PcpError("state", failedWords(loaded))
  }

  // A request asked before the vault's rows were sealed holds the plain
  // SHA-256 of the definition: it still counts.
  if (
    choice.basis !== undefined &&
    !contentHashMatches(
      loaded.ctx,
      "service",
      canonicalJson(loaded.definition),
      choice.basis,
    )
  ) {
    throw new PcpError(
      "state",
      `${loaded.server.name}'s definition changed since this was asked (it pins ${loaded.definition.image ?? "no image"} now), so nothing was updated. The assistant can ask again.`,
    )
  }

  let definition = loaded.definition

  if (definition.build) {
    if (choice.image !== undefined) {
      throw invalid(
        `${loaded.server.name} is built from a repository: it updates to a new commit.`,
      )
    }

    const commit = choice.commit?.trim() || definition.build.commit

    if (!COMMIT.test(commit)) {
      throw invalid("The commit, by its full id: 40 hex digits.")
    }

    if (commit !== definition.build.commit) {
      const build = { ...definition.build, commit }
      const image = await engineCall(() =>
        buildImage(access.host, loaded.engine, build),
      )
      definition = { ...definition, build, image }
    }
  } else if (choice.commit !== undefined) {
    throw invalid(
      `${loaded.server.name} runs an image it pulls: it has no commit to build.`,
    )
  } else if (choice.image !== undefined) {
    const image = checkUpdateImage(loaded, choice.image)

    // The image must be had before the definition (and its siblings')
    // moves to it: a digest the registry lacks leaves everything as it was.
    if (image !== definition.image) {
      await engineCall(() =>
        pullImage(access.host, loaded.engine, image),
      ).catch((error: Error) => {
        throw new PcpError(
          isPcpError(error) ? error.code : "upstream",
          `${loaded.server.name} was not updated: ${image} could not be pulled, so nothing was changed. Its definition and its running container are as they were. ${error.message}`,
        )
      })
    }

    definition = { ...definition, image }
  } else if (definition.source) {
    const source = definition.source
    const image = await engineCall(() =>
      resolveDigest(access.host, loaded.engine, source),
    )
    definition = { ...definition, image }
  }

  if (JSON.stringify(definition) === JSON.stringify(loaded.definition)) {
    return loaded.definition
  }

  // A new image that cannot have them leaves the definition as it was.
  await lookAtFolders(loaded, access, definition.image)
  return definition
}

/**
 * The image the service's container was made from, as a definition pins
 * one; null without a container of its own. It is another than the pinned
 * one after an update of another service of the definition.
 */
export async function runningImage(
  loaded: LoadedService,
  access: ServiceAccess,
): Promise<string | null> {
  const status = await serviceStatusOn(loaded, access)
  const pinned = loaded.definition.image

  if (status.state === "missing" || status.foreign || !pinned) {
    return null
  }

  // A container of an image built there names it by its id alone.
  const image = status.image?.startsWith("sha256:")
    ? `${imageRepository(pinned)}@${status.image}`
    : status.image

  return image && IMAGE_BY_DIGEST.test(image) ? image : pinned
}

/**
 * Writes a service's definition and gives every other instance of it the
 * same: what a service is, is its definition's. The instances' containers
 * run the old one until each is updated.
 */
export async function writeServiceDefinition(
  ctx: VaultContext,
  id: string,
  definition: ServiceDefinition,
  /** Writes the service's own row, with what else changes at that moment. */
  save: (
    data: ReturnType<typeof sealedServiceDefinition>,
  ) => Promise<unknown> = (data) =>
    db().serviceSpec.update({ where: { serverId: id }, data }),
): Promise<void> {
  const checked = parseServiceDefinition(definition)
  const json = JSON.stringify(checked)
  const canonical = canonicalJson(checked)

  await save(sealedServiceDefinition(ctx, id, json, canonical))

  const instances = [id]
  const hash = contentHash(ctx, "service", canonical)

  for (const sibling of await siblingInstances(ctx, id)) {
    if (sibling.kind === "service") {
      await db().serviceSpec.updateMany({
        where: { serverId: sibling.id, hash: { not: hash } },
        data: sealedServiceDefinition(ctx, sibling.id, json, canonical),
      })
      instances.push(sibling.id)
    }
  }

  // Its tools follow the definition: put_file and get_file come and go
  // with a files folder.
  for (const serverId of instances) {
    const found = await db().mcpServer.findUnique({
      where: { id: serverId },
      select: {
        ...SERVER_META_SELECT,
        serviceSpec: { select: { host: { select: SERVER_META_SELECT } } },
      },
    })

    if (found) {
      const host = found.serviceSpec?.host
      await storeTools(
        ctx,
        serverId,
        serviceTools({
          service: serverName(ctx, found).replace(/ service$/, ""),
          host: host ? serverName(ctx, host) : "its SSH server",
          files: checked.files?.path ?? null,
        }),
      )
    }
  }
}

/**
 * What a service's variables take: a text secret of the owner's, or the
 * value PCP made that the variable already takes, kept as it is; never
 * another one PCP made.
 */
export async function checkServiceSecrets(
  ctx: VaultContext,
  env: ServiceEnvBindings,
  was: ServiceEnvBindings,
): Promise<void> {
  const rows = await db().secret.findMany({
    where: {
      vaultId: ctx.vaultId,
      id: { in: [...new Set(Object.values(env))] },
    },
    select: { id: true, kind: true },
  })

  for (const [variable, secretId] of Object.entries(env)) {
    const kind = rows.find((row) => row.id === secretId)?.kind

    if (
      kind !== "text" &&
      !(kind === "generated" && was[variable] === secretId)
    ) {
      throw invalid("Choose text secrets of yours for the service's variables.")
    }
  }
}

/**
 * The owner's own save on the service's page: its name, description and
 * which secret each variable takes. A change of secrets is made on the
 * container by `recreate` (the caller's, through upstream.ts).
 */
export async function saveServiceSettings(
  ctx: VaultContext,
  id: string,
  input: {
    name: string
    description?: string
    env: ServiceEnvBindings
    /** Left out: the values typed for its plain variables stay. */
    values?: ServicePlainValues
  },
): Promise<{ envChanged: boolean }> {
  requireFeature("services")
  requireFeature("ssh")

  const loaded = await loadService(ctx, id)
  const { name, description } = normalizeNameAndDescription(input)
  const values = input.values
    ? checkPlainValues(input.values, loaded.definition)
    : loaded.values
  // A variable PCP made a value for keeps it unless a secret is chosen.
  const given = { ...input.env }

  for (const variable of [
    ...generatedEnv(loaded.definition).map((entry) => entry.name),
    // The token of its own is not chosen here either.
    ...(pcpEnv(loaded.definition) ? [pcpEnv(loaded.definition)!.token] : []),
  ]) {
    if (!given[variable] && loaded.env[variable]) {
      given[variable] = loaded.env[variable]
    }
  }

  const env = checkEnvBindings(given, loaded.definition, values)
  checkPcpBindings(loaded.definition, env, loaded.env)
  await checkServiceSecrets(ctx, env, loaded.env)

  const envChanged =
    JSON.stringify(env) !== JSON.stringify(loaded.env) ||
    JSON.stringify(values) !== JSON.stringify(loaded.values)

  await db().$transaction([
    db().serviceSpec.update({
      where: { serverId: id },
      data: {
        env: JSON.stringify(env),
        ...sealedServiceOwn(
          ctx,
          id,
          ownPart(loaded, { values: JSON.stringify(values) }),
        ),
      },
    }),
  ])
  await writeServer(ctx, id, { name, description })
  await shareDescription(ctx, id)

  return { envChanged }
}

/**
 * The owner's changes to a service whose launch failed and is kept: its
 * host ports (only while it is published on the SSH server's own loopback,
 * where a port number widens nothing), the values of its plain variables
 * and the secrets bound to its variables. Not its image, definition, the
 * container ports it publishes, its address, its variables or its SSH
 * server: those the owner approved, and a change to them is a fresh
 * proposal (or a service launched anew).
 */
export async function saveFailedService(
  ctx: VaultContext,
  id: string,
  input: {
    /** The host port of each container port; left out: PCP picks one. */
    ports?: Array<{ container: number; host?: number }>
    env?: ServiceEnvBindings
    values?: ServicePlainValues
  },
): Promise<LoadedService> {
  requireFeature("services")
  requireFeature("ssh")

  const loaded = await loadService(ctx, id)

  if (!loaded.failure) {
    throw new PcpError(
      "state",
      `${loaded.server.name} did not fail to launch: change it with its own settings.`,
    )
  }

  let ask = loaded.ask

  if (input.ports) {
    if (!isLoopback(ask.address)) {
      throw invalid(
        `${loaded.server.name} is published on ${ask.address}, not only on the SSH server's own loopback: a different port there is a different exposure, so it needs a new proposal (or launch it again yourself).`,
      )
    }

    ask = parsePublish(
      { address: ask.address, ports: input.ports },
      loaded.definition,
    )
  }

  const values = input.values
    ? checkPlainValues(input.values, loaded.definition)
    : loaded.values
  const given = { ...loaded.env, ...input.env }
  const env = checkEnvBindings(given, loaded.definition, values)
  checkPcpBindings(loaded.definition, env, loaded.env)
  await checkServiceSecrets(ctx, env, loaded.env)

  await db().serviceSpec.update({
    where: { serverId: id },
    data: {
      env: JSON.stringify(env),
      ...sealedServiceOwn(
        ctx,
        id,
        ownPart(loaded, {
          publish: JSON.stringify(ask),
          values: JSON.stringify(values),
        }),
      ),
    },
  })

  return loadService(ctx, id)
}

/**
 * Launches a service whose launch failed again, from what it keeps (its
 * ports and variables as saveFailedService left them). The same launch as
 * a new one's, on the same rows.
 */
export async function relaunchFailedOn(
  loaded: LoadedService,
  access: ServiceAccess,
): Promise<LaunchResult> {
  requireFeature("services")
  requireFeature("ssh")

  if (!loaded.failure) {
    throw new PcpError(
      "state",
      `${loaded.server.name} did not fail to launch: it is launched already.`,
    )
  }

  if (!loaded.host) {
    throw new PcpError(
      "state",
      `${loaded.server.name}'s SSH server is no longer in PCP, so it cannot be launched again: remove the service.`,
    )
  }

  const generated = await db().secret.findMany({
    where: {
      vaultId: loaded.ctx.vaultId,
      id: { in: Object.values(loaded.env) },
      kind: "generated",
    },
    select: { id: true },
  })
  const made = new Set(generated.map((row) => row.id))
  const asked: PreparedLaunch = {
    generatedEnv: Object.entries(loaded.env)
      .filter(([, secretId]) => made.has(secretId))
      .map(([variable]) => variable),
    name: loaded.server.name.replace(/ service$/, ""),
    description: loaded.server.description,
    note: null,
    host: loaded.host,
    definition: loaded.definition,
    definitionId: loaded.server.definitionId,
    publish: loaded.ask,
    env: loaded.env,
    values: loaded.values,
    pcpAccess: null,
    access: loaded.access,
    folders: loaded.folders,
    exit: null,
    containerName: loaded.spec.containerName,
  }

  return launchServiceOn(loaded.ctx, asked, access, loaded)
}

/**
 * Removes the service: its container from the SSH server (its volumes too
 * when asked), the service's own server, and, when asked, the server it
 * registered. A service whose SSH server is gone leaves its container
 * there, which the answer says.
 */
export async function removeServiceOn(
  ctx: VaultContext,
  loaded: LoadedService,
  access: ServiceAccess | null,
  {
    volumes = false,
    registered = true,
  }: { volumes?: boolean; registered?: boolean } = {},
): Promise<string> {
  requireFeature("services")
  requireFeature("ssh")

  const said: string[] = []

  if (access) {
    await engineCall(() =>
      removeContainer(access.host, loaded.engine, loaded.spec.containerName, {
        volumes: volumes
          ? loaded.definition.volumes.map((volume) => volume.name)
          : [],
      }),
    )
    said.push(
      `Removed the container ${loaded.spec.containerName}${volumes && loaded.definition.volumes.length > 0 ? " and its volumes" : ""}.`,
    )
  } else {
    said.push(
      `Its SSH server is no longer in PCP, so the container ${loaded.spec.containerName} stays there: remove it by hand.`,
    )
  }

  if (registered && loaded.spec.registeredId) {
    await deleteServer(ctx, loaded.spec.registeredId).catch(() => {})
    said.push("Removed the server it served.")
  }

  await dropServiceRow(loaded.server.id)
  return said.join(" ")
}

// ---- The gateway's side ------------------------------------------------------

/**
 * Stores the service's tools and, for the owner, reads its status. The
 * gateway's own re-read (byOwner false) connects to nothing.
 */
export async function syncServiceTools(
  loaded: LoadedService,
  access: ServiceAccess | null,
  { byOwner }: { byOwner: boolean },
): Promise<SyncResult> {
  const toolCount = await storeTools(
    loaded.ctx,
    loaded.server.id,
    serviceTools({
      service: loaded.server.name.replace(/ service$/, ""),
      host: loaded.host?.name ?? "its SSH server",
      files: loaded.definition.files?.path ?? null,
    }),
  )

  if (!byOwner || !access) {
    return {
      status: loaded.server.status === "ok" ? "ok" : "error",
      message: loaded.server.statusMessage,
      toolCount,
    }
  }

  try {
    const status = await serviceStatusOn(loaded, access)
    const fine = status.state === "running" && status.health !== "unhealthy"
    return {
      status: fine ? "ok" : "error",
      message: fine ? "" : statusWords(loaded.server.name, status),
      toolCount,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await setServerStatus(loaded.ctx, loaded.server.id, "error", message)
    return { status: "error", message, toolCount }
  }
}

/**
 * Has PCP look for a new image at once and deploy what the owner's automatic
 * updates cover (upstream.ts updateServiceNow): handed in only for a token
 * the owner allows `update` without asking.
 */
export type UpdateNow = (digest: string | undefined) => Promise<UpdateLook>

/**
 * `update`: what the owner's automatic updates cover is deployed, where the
 * call may do that (`updateNow`); anything else is a request for the owner.
 */
async function serviceUpdateCall(
  asked: LoadedService,
  digest: string | undefined,
  access: ServiceAccess,
  { publicUrl, updateNow }: { publicUrl: string; updateNow?: UpdateNow },
): Promise<CallToolResult> {
  const redact = access.env.redact
  const { id, name } = asked.server
  const failed = (message: string) =>
    errorToolResult(
      `${message}\nThe service's page: ${markdownLink(`Open ${name}'s page in PCP`, pageOf(id, publicUrl))}`,
      { redact },
    )
  const look: UpdateLook = updateNow
    ? await updateNow(digest)
    : { did: "skipped" }
  let held: Parameters<typeof prepareServiceUpdate>[3]
  let note: string | undefined

  switch (look.did) {
    case "updated":
      return jsonToolResult(
        {
          summary: `${name} now runs ${look.to}, the newest ${look.tag}: the owner's automatic updates cover it, so PCP deployed it without asking, and it came up.`,
          from: look.from,
          image: look.to,
        },
        { redact },
      )
    case "current":
      return jsonToolResult(
        {
          summary: `Nothing new: ${name} already runs the newest ${look.tag}.`,
          image: look.running,
        },
        { redact },
      )
    case "busy":
    case "too_soon":
      return familyError(
        look.did === "busy"
          ? `PCP is looking for a new image of ${name} already, so this call did nothing. get_service says what it came to.`
          : `PCP looked for a new image of ${name} less than a minute ago, so this call looked at nothing. Call again in ${Math.ceil(look.waitMs / 1000)} seconds; get_service says what was deployed or held.`,
        "state",
      )
    case "held":
      if (look.now && look.held.kind === "failed") {
        return failed(`${look.held.image} was not kept. ${look.held.reason}`)
      }

      held = {
        found: { image: look.held.image, tag: look.tag },
        reason: look.held.reason,
      }
      note = `PCP did not deploy ${look.held.image} by itself: ${
        look.held.kind === "replaced"
          ? "the owner updated to another image since."
          : look.held.reason
      }`
      break
    case "failed":
      held = {
        reason:
          "It could not check the image against what your automatic updates trust.",
      }
      note = `PCP could not check for an image the owner's automatic updates cover: ${makeRedactor(redact).text(look.message).slice(0, 500)}`
      break
    case "skipped":
  }

  let proposed: Awaited<ReturnType<typeof prepareServiceUpdate>>

  try {
    // As it is now: a look takes a while.
    proposed = await prepareServiceUpdate(
      updateNow ? await loadService(asked.ctx, id) : asked,
      access,
      digest,
      held,
    )
  } catch (error) {
    if (isPcpError(error) && error.code !== "upstream") {
      return familyError(error.message, error.code)
    }

    return failed(error instanceof Error ? error.message : String(error))
  }

  if ("already" in proposed) {
    // Its definition pins the image already (another service of it was
    // updated), but this one does not run it: nothing to ask about.
    return look.did === "held"
      ? failed(note!)
      : jsonToolResult(
          { summary: proposed.already, image: asked.definition.image },
          { redact },
        )
  }

  throw new OwnerNeeded({ kind: "service_change", input: proposed }, note)
}

/**
 * One call to a service's tool, its arguments checked before anything
 * connects. put_file reads its file from the token's kept results itself
 * (`open`), before anything connects; get_file keeps what it reads as one
 * (`keepBytes`).
 */
export async function callServiceTool(
  loaded: LoadedService,
  toolName: string,
  args: Record<string, unknown>,
  access: ServiceAccess,
  {
    publicUrl,
    open,
    keepBytes,
    updateNow,
  }: {
    publicUrl: string
    open?: ResultOpener
    keepBytes?: BytesKeeper
    updateNow?: UpdateNow
  },
): Promise<CallToolResult> {
  const read = readServiceCall(toolName, args)

  if (!read.fits) {
    return "unknown" in read
      ? familyError(
          `A service has no tool called ${toolName}; it has ${SERVICE_TOOL_NAMES.filter((name) => loaded.definition.files || !SERVICE_FILE_TOOLS.includes(name)).join(", ")}.`,
          "not_found",
        )
      : argumentsResult(`${loaded.server.slug}/${toolName}`, read.problems, {
          notes: read.notes,
        })
  }

  const { call } = read
  const redact = access.env.redact

  // A launch that failed is kept with no container: say so, and where the
  // owner changes it and launches it again.
  if (loaded.failure) {
    return failedAnswer(loaded, publicUrl)
  }

  if (call.tool === "update") {
    return serviceUpdateCall(loaded, call.digest, access, {
      publicUrl,
      updateNow,
    })
  }

  if (call.tool === "put_file" || call.tool === "get_file") {
    return serviceFileCall(loaded, call, access, {
      publicUrl,
      open,
      keepBytes,
      notes: read.notes,
    })
  }

  try {
    if (call.tool === "logs") {
      const logs = await engineCall(() =>
        containerLogs(
          access.host,
          loaded.engine,
          loaded.spec.containerName,
          { lines: call.lines, sinceMinutes: call.sinceMinutes },
          redact,
        ),
      )

      return jsonToolResult(
        {
          logs: logs.text,
          ...(logs.truncated
            ? {
                truncated:
                  "The lines were longer than PCP keeps: these are the first.",
              }
            : {}),
        },
        { redact },
      )
    }

    const status =
      call.tool === "status"
        ? await serviceStatusOn(loaded, access)
        : await serviceActionOn(loaded, call.tool, access)

    return jsonToolResult(await statusAnswer(loaded, status, publicUrl), {
      redact,
    })
  } catch (error) {
    if (isPcpError(error) && error.code !== "upstream") {
      throw error
    }

    return errorToolResult(
      `${error instanceof Error ? error.message : String(error)}\nThe service's page: ${markdownLink(`Open ${loaded.server.name}'s page in PCP`, pageOf(loaded.server.id, publicUrl))}`,
      { redact },
    )
  }
}

function bytesWords(count: number): string {
  return new Intl.NumberFormat("en").format(count)
}

/**
 * put_file and get_file: a kept file copied into the service's files
 * folder, or one copied out of it as a kept result, with the engine's own
 * `cp` (engine.ts). The name is checked, and put_file's file read, before
 * anything connects; a service without a files folder refuses.
 */
async function serviceFileCall(
  loaded: LoadedService,
  call: Extract<ServiceCall, { tool: "put_file" | "get_file" }>,
  access: ServiceAccess,
  {
    publicUrl,
    open,
    keepBytes,
    notes,
  }: {
    publicUrl: string
    open?: ResultOpener
    keepBytes?: BytesKeeper
    notes: string[]
  },
): Promise<CallToolResult> {
  const label = `${loaded.server.slug}/${call.tool}`
  const files = loaded.definition.files
  const redact = access.env.redact

  if (!files) {
    return familyError(
      `${loaded.server.name} has no files folder: its definition names none (files, a folder in one of its volumes), so PCP has nowhere to put a file or get one. The owner can add one to its definition.`,
      "not_found",
      { notes },
    )
  }

  const { fileBytes } = await loadResourceLimits()
  let upload: Buffer | null = null
  let path: string

  // Before anything connects: a name that leaves the folder, or a file
  // the token does not have, never reaches the SSH server.
  try {
    path = fileName(files, call.path).path

    if (call.tool === "put_file") {
      if (!open) {
        throw invalid(
          "put_file's file is a result PCP kept for this token, and this call cannot read it.",
        )
      }

      const opened = await open(call.resultId)

      if (!opened) {
        throw invalid(missingResultMessage())
      }

      upload = opened.bytes()

      if (upload.length > fileBytes) {
        throw invalid(
          `That file is ${bytesWords(upload.length)} bytes, more than PCP copies at once (${bytesWords(fileBytes)}). The owner can raise that in PCP's settings, under Resources.`,
        )
      }
    } else if (!keepBytes) {
      throw new PcpError(
        "state",
        "get_file answers with a kept result, which this call cannot make.",
      )
    }
  } catch (error) {
    const refused = refusalOf(error, label, notes)
    if (refused) return refused
    throw error
  }

  const { host } = access
  const container = loaded.spec.containerName

  try {
    if (call.tool === "put_file" && upload) {
      const there = await probeContainerFile(
        host,
        loaded.engine,
        container,
        files,
        path,
      )

      if (there === "folder" || (there !== "none" && !call.overwrite)) {
        return familyError(
          there === "folder"
            ? `${path} is a folder in ${loaded.server.name}: put_file puts a file, and never replaces a folder.`
            : `There is already ${there === "file" ? "a file" : "something"} at ${path} in ${loaded.server.name}: nothing changed. overwrite: true replaces it, or choose another name.`,
          "conflict",
          { notes },
        )
      }

      const placed = await copyIntoContainer(
        host,
        loaded.engine,
        container,
        files,
        path,
        upload,
      )

      return withNotes(
        jsonToolResult(
          {
            summary: `Put the file in ${loaded.server.name} at ${placed}: pass that path to its own tools.`,
            path: placed,
            size: upload.length,
            ...(there !== "none" ? { replaced: true } : {}),
          },
          { redact },
        ),
        notes,
      )
    }

    const got = await copyOutOfContainer(
      host,
      loaded.engine,
      container,
      files,
      path,
      fileBytes,
    )

    if (!got) {
      return familyError(
        `There is no file at ${path} in ${loaded.server.name}.`,
        "not_found",
        { notes },
      )
    }

    // Bytes are not text to scrub: a file that holds a value PCP handed
    // the service (a secret of the owner's) is not kept at all.
    if (bytesHoldValue(got.bytes, redact)) {
      return familyError(
        `${path} holds a secret PCP handed ${loaded.server.name}, so PCP did not keep it.`,
        "forbidden",
        { notes },
      )
    }

    const type = fileMediaType(got.name, got.bytes)
    const kept = await keepBytes!({
      bytes: got.bytes,
      mediaType: type,
      name: got.name,
      serverId: loaded.server.id,
      toolName: "get_file",
    })

    return withNotes(
      jsonToolResult(
        {
          path: got.path,
          name: got.name,
          size: got.bytes.length,
          type: bareType(type),
          result: handleOf(kept),
          note: `PCP keeps this file for you: pass {"$result": "${kept.id}"} where a tool wants it (put_file on another service, save_file in a storage folder, send_email's attachments, an API's file field), or read it in a program with pcp.read.`,
        },
        { redact },
      ),
      notes,
    )
  } catch (error) {
    if (error instanceof ContainerFileTooLargeError) {
      return familyError(
        `${error.path} is larger than PCP keeps of one file (${bytesWords(fileBytes)} bytes). The owner can raise that in PCP's settings, under Resources.`,
        "validation",
        { notes },
      )
    }

    const refused = refusalOf(error, label, notes)
    if (refused) return refused

    return errorToolResult(
      `${error instanceof Error ? error.message : String(error)}\nThe service's page: ${markdownLink(`Open ${loaded.server.name}'s page in PCP`, pageOf(loaded.server.id, publicUrl))}`,
      { redact },
    )
  }
}

async function statusAnswer(
  loaded: LoadedService,
  status: ServiceStatus,
  publicUrl: string,
) {
  const registered = loaded.spec.registeredId
    ? await db().mcpServer.findUnique({
        where: { id: loaded.spec.registeredId },
        select: { ...SERVER_META_SELECT, kind: true },
      })
    : null

  return {
    summary: statusWords(loaded.server.name, status),
    state: status.state,
    health: status.health,
    ...(status.detail ? { detail: status.detail } : {}),
    started_at: status.startedAt,
    image: status.image,
    ...(status.upToDate ? {} : { definition_image: status.definitionImage }),
    engine: `${status.engine}${status.engineVersion ? ` ${status.engineVersion}` : ""}`,
    host: loaded.host?.name ?? null,
    ...(registered
      ? {
          serves: serverSlug(loaded.ctx, registered),
          serves_kind:
            registered.kind === "openapi" ? "API endpoint" : "MCP server",
        }
      : {}),
    page: pageOf(loaded.server.id, publicUrl),
  }
}

/**
 * Why a call to a server a service registered failed, when the service is
 * the reason: it is stopped, gone or unhealthy. Null when it looks fine
 * (the failure is the server's own) or cannot be read.
 */
export async function stoppedServiceMessage(
  loaded: LoadedService,
  access: ServiceAccess | null,
  { publicUrl }: { publicUrl: string },
): Promise<string | null> {
  const where = loaded.host?.name ?? "its SSH server"
  const page = markdownLink(
    `Open ${loaded.server.name}'s page in PCP`,
    pageOf(loaded.server.id, publicUrl),
  )

  if (!access) {
    return `${loaded.server.name} runs on ${where}, which PCP cannot reach now. The owner sees it on the service's page:\n${page}`
  }

  let status: ServiceStatus

  try {
    status = await serviceStatusOn(loaded, access)
  } catch {
    return null
  }

  if (
    !status.foreign &&
    status.state === "running" &&
    status.health !== "unhealthy"
  ) {
    return null
  }

  const onPurpose =
    loaded.intent === "stopped"
      ? " It was stopped through PCP, so PCP does not start it by itself."
      : ""

  return `${statusWords(loaded.server.name, status)}${onPurpose} It runs on ${where}. ${loaded.server.slug}/start starts it, at the owner's level for that tool; the owner can also start it on the service's page:\n${page}`
}

/** States a call or the reconcile pass starts a container from. */
const STARTABLE = new Set(["exited", "created"])

export type StartOnDemand =
  { started: true; note: string } | { started: false; reason: string | null }

/** Starts under way, by service: a second call waits for the first's. */
const waking = new Map<string, Promise<StartOnDemand>>()

/**
 * After a call to what the service serves failed: when the owner left it
 * running and its container is stopped (exited, or made and never
 * started), starts it and waits, bounded, for it to be healthy, so the
 * caller can try once more. Nothing when it was stopped through PCP, is
 * running (the failure is the server's own), is gone or is another's.
 * `reason` says why a start it tried did not work.
 */
export function startOnDemand(
  loaded: LoadedService,
  access: ServiceAccess,
): Promise<StartOnDemand> {
  const under = waking.get(loaded.server.id)

  if (under) {
    return under
  }

  const run = wake(loaded, access).finally(() =>
    waking.delete(loaded.server.id),
  )
  waking.set(loaded.server.id, run)
  return run
}

async function wake(
  loaded: LoadedService,
  access: ServiceAccess,
): Promise<StartOnDemand> {
  if (loaded.intent === "stopped") {
    return { started: false, reason: null }
  }

  let before: ServiceStatus

  try {
    before = await serviceStatusOn(loaded, access)
  } catch {
    return { started: false, reason: null }
  }

  if (before.foreign || !STARTABLE.has(before.state)) {
    return { started: false, reason: null }
  }

  const was = before.state === "exited" ? "stopped" : before.state

  try {
    await serviceActionOn(loaded, "start", {
      ...access,
      timing: access.timing ?? {
        waitMs: START_ON_DEMAND_WAIT_MS,
        intervalMs: HEALTH_INTERVAL_MS,
      },
    })
  } catch (error) {
    return {
      started: false,
      reason: `${loaded.server.name} was ${was}, and PCP could not start it: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}`,
    }
  }

  return {
    started: true,
    note: `PCP started the service ${loaded.server.name} (${loaded.server.slug}), which was ${was}, for this call.`,
  }
}

export type ReconcileRun = {
  /** The services it started. */
  started: string[]
  skipped?: "busy" | "recent" | "off"
}

const reconciling = new Set<string>()
const lastReconcile = new Map<string, number>()

/**
 * Brings the vault's services the owner left running back up when their
 * container stopped (the SSH server restarted, and Podman without its
 * restart unit does not start them): after a request that holds the
 * vault's key was answered (app/mcp/route.ts, the owner's pages, through
 * Next's after()), at most once in SERVICE_RECONCILE_INTERVAL_MS, within a
 * budget. Never on a timer, never with a key kept between requests. Never
 * throws: what it finds is each service's status.
 */
export async function reconcileServicesWith(
  ctx: VaultContext,
  accessFor: (loaded: LoadedService) => Promise<ServiceAccess | null>,
  {
    now = Date.now(),
    budgetMs = SERVICE_RECONCILE_BUDGET_MS,
  }: { now?: number; budgetMs?: number } = {},
): Promise<ReconcileRun> {
  if (!featureOn("services") || !featureOn("ssh")) {
    return { started: [], skipped: "off" }
  }

  if (reconciling.has(ctx.vaultId)) {
    return { started: [], skipped: "busy" }
  }

  if (
    now - (lastReconcile.get(ctx.vaultId) ?? -Infinity) <
    SERVICE_RECONCILE_INTERVAL_MS
  ) {
    return { started: [], skipped: "recent" }
  }

  reconciling.add(ctx.vaultId)
  lastReconcile.set(ctx.vaultId, now)
  const began = Date.now()
  const started: string[] = []

  try {
    const specs = await db()
      .serviceSpec.findMany({
        where: {
          intendedState: "running",
          hostId: { not: null },
          server: { vaultId: ctx.vaultId, enabled: true },
        },
        select: { serverId: true },
        orderBy: { createdAt: "asc" },
      })
      .catch(() => [])

    for (const { serverId } of specs) {
      if (Date.now() - began > budgetMs) {
        break
      }

      try {
        const loaded = await loadService(ctx, serverId)
        const access = await accessFor(loaded)

        if (!access) {
          continue
        }

        const outcome = await startOnDemand(loaded, access)

        if (outcome.started) {
          started.push(serverId)
        } else if (outcome.reason) {
          await setServerStatus(ctx, serverId, "error", outcome.reason)
        }
      } catch {
        // One service that cannot be read leaves the others to go on.
      }
    }
  } finally {
    reconciling.delete(ctx.vaultId)
  }

  return { started }
}

/** For the server page: the services' rows of the vault, by SSH server. */
export async function servicesOnHost(
  ctx: VaultContext,
  hostId: string,
): Promise<Array<{ id: string; name: string; containerName: string }>> {
  const specs = await db().serviceSpec.findMany({
    where: { hostId, server: { vaultId: ctx.vaultId } },
    select: {
      ...SERVICE_OWN_SELECT,
      server: { select: SERVER_META_SELECT },
    },
    orderBy: { createdAt: "asc" },
  })

  return specs.map((spec) => ({
    id: spec.server.id,
    name: serverName(ctx, spec.server),
    containerName: readServiceOwn(ctx, spec).containerName,
  }))
}

/** What the service's page shows of it that is not live: nothing secret. */
export type ServiceView = {
  id: string
  /** The definition its instances share: another is launched on it. */
  definitionId: string | null
  name: string
  containerName: string
  engine: ServiceEngine
  engineVersion: string
  /** The SSH server, and the login PCP runs the engine as there. */
  host: { id: string; name: string; username: string } | null
  definition: ServiceDefinition
  publish: ServicePublish
  /** The ports as asked: a port with no host port is one PCP picks. */
  ask: ServicePublishAsk
  /** Why its launch failed, while PCP keeps it marked failed; else null. */
  failure: string | null
  /** Through the SSH connection, or directly from PCP's machine. */
  reach: ServiceReach
  /** Whether it was last started or stopped through PCP. */
  intent: ServiceIntent
  /** Variable name → the secret's name, or the value typed for a plain one. */
  env: Array<{
    name: string
    plain: boolean
    value: string | null
    secretId: string | null
    secretName: string | null
  }>
  /** Whether what runs in it can use PCP, and as which token. */
  pcp: PcpAccessState
  /** The folders of its SSH server it is given. */
  folders: ServiceFolders
  /** Updates PCP makes by itself, and the ones made so far. */
  updates: UpdatesView
  /** It serves on while an update starts the new container beside it. */
  updatesBeside: boolean
  /** Its public address, for anyone who has it; null: it has none. */
  publication: PublicationView | null
  /** The exit it added, for an exit's service. */
  exit: { id: string; name: string; label: string } | null
  registered: { id: string; name: string; slug: string; kind: string } | null
  /**
   * Each sign-in tool's tier on the server it registered (signin): PCP
   * reads the status itself only while its tool is Read.
   */
  signinTiers: { status: string; start: string; finish: string } | null
}

export async function serviceView(
  ctx: VaultContext,
  id: string,
): Promise<ServiceView> {
  const loaded = await loadService(ctx, id)
  const ids = Object.values(loaded.env)
  const secrets = await db().secret.findMany({
    where: { vaultId: ctx.vaultId, id: { in: ids } },
    select: SECRET_META_SELECT,
  })
  const registered = loaded.spec.registeredId
    ? await getServer(ctx, loaded.spec.registeredId).catch(() => null)
    : null
  const exitRow = await db().exit.findFirst({
    where: { serviceId: id, vaultId: ctx.vaultId },
    select: EXIT_ABOUT_SELECT,
  })
  const exit = exitRow
    ? {
        id: exitRow.id,
        name: openExit(ctx, exitRow).name,
        label: openExit(ctx, exitRow).label,
      }
    : null

  return {
    id,
    exit,
    pcp: await pcpAccessState(loaded),
    folders: loaded.folders,
    updates: await updatesView(loaded),
    updatesBeside: runsBeside(loaded),
    publication: await publicationView(loaded),
    definitionId: loaded.server.definitionId,
    name: loaded.server.name,
    containerName: loaded.spec.containerName,
    engine: loaded.engine,
    engineVersion: loaded.spec.engineVersion,
    host: loaded.host
      ? {
          id: loaded.host.id,
          name: loaded.host.name,
          username: loaded.host.authUsername ?? "",
        }
      : null,
    definition: loaded.definition,
    publish: loaded.publish,
    ask: loaded.ask,
    failure: loaded.failure,
    reach: loaded.reach,
    intent: loaded.intent,
    env: loaded.definition.env.map((entry) => {
      const secretId = loaded.env[entry.name] ?? null
      return {
        name: entry.name,
        plain: entry.plain,
        value: loaded.values[entry.name] ?? null,
        secretId,
        secretName: ((secret) => (secret ? secretName(ctx, secret) : null))(
          secrets.find((secret) => secret.id === secretId),
        ),
      }
    }),
    registered: registered
      ? {
          id: registered.id,
          name: registered.name,
          slug: registered.slug,
          kind: registered.kind,
        }
      : null,
    signinTiers:
      loaded.definition.signin && registered
        ? {
            status: await toolTier(
              ctx,
              registered.id,
              loaded.definition.signin.status.tool,
            ),
            start: await toolTier(
              ctx,
              registered.id,
              loaded.definition.signin.start.tool,
            ),
            finish: await toolTier(
              ctx,
              registered.id,
              loaded.definition.signin.finish.tool,
            ),
          }
        : null,
  }
}

/**
 * The vault's service definitions that add an exit (VPN containers), for
 * Add a VPN exit: another of each is launched on its definition.
 */
export async function exitServiceDefinitions(
  ctx: VaultContext,
): Promise<Array<{ definitionId: string; name: string; image: string }>> {
  const specs = await db().serviceSpec.findMany({
    where: { server: { vaultId: ctx.vaultId, definitionId: { not: null } } },
    select: {
      ...SERVICE_SPEC_SELECT,
      server: { select: { ...SERVER_META_SELECT, definitionId: true } },
    },
    orderBy: { createdAt: "asc" },
  })
  const found = new Map<string, { name: string; image: string }>()

  for (const spec of specs) {
    const id = spec.server.definitionId!

    if (found.has(id)) {
      continue
    }

    try {
      const definition = readServiceDefinition(
        openServiceSpec(ctx, spec).definition,
      )

      if (definition.registers.kind === "exit") {
        found.set(id, {
          name: serverName(ctx, spec.server).replace(/ service$/i, ""),
          image: definition.image ?? "",
        })
      }
    } catch {
      // A stored definition that no longer reads is not offered.
    }
  }

  return [...found].map(([definitionId, entry]) => ({
    definitionId,
    ...entry,
  }))
}
