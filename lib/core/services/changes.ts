import type { VaultContext } from "../context"
import { sha256Hex } from "../crypto"
import { db } from "../db"
import { siblingInstances } from "../definition-rows"
import { invalid, PcpError } from "../errors"
import { canonicalJson, type ShownText } from "../permission-rules"
import { SECRET_META_SELECT, secretName } from "../secret-meta"
import { resolveSecretRef } from "../secret-refs"
import { findServer, type OpenServer } from "../server-meta"
import { checkReason } from "../sign-in-changes"
import {
  checkEnvBindings,
  checkPlainValues,
  generatedEnv,
  isLoopback,
  parsePublish,
  parseServiceDefinition,
  pcpEnv,
  registerAuth,
  volumeOnHost,
  type ServiceDefinition,
  type ServiceDefinitionInput,
  type ServiceEnvBindings,
  type ServicePlainValues,
  type ServicePublish,
  type ServicePublishAsk,
} from "./definition"
import {
  checkServiceFolders,
  foldersExplained,
  foldersWords,
  sealedFolders,
  type ServiceFolder,
  type ServiceFolders,
} from "./folders"
import { sealedServiceOwn } from "./own-values"
import { updatesForAssistant, type AutomaticUpdatesArg } from "./auto-updates"
import {
  checkPcpBindings,
  DEFAULT_PCP_ENV,
  definitionWithPcp,
  pcpAccessState,
  sealedPcpAccess,
  type PcpAccess,
  type PcpVariables,
} from "./pcp-access"
import {
  headerOnly,
  planRegisterAuth,
  type RegisterAuthChange,
  requireRunning,
  withRegisterAuth,
} from "./register-auth"
import { isPublished, publicAuthWords, publicPort } from "./publication"
import {
  checkServiceSecrets,
  failedWords,
  loadService,
  ownPart,
  publishedWords,
  runsBeside,
  statusWords,
  writeServiceDefinition,
  type LoadedService,
  type ServiceStatus,
} from "./services"

/**
 * A change an assistant proposes to a service that runs (`change_service`):
 * the SSH server's ports it is published on, the secrets and typed values
 * its variables take, the folders of its SSH server it is given
 * (folders.ts), and of its definition the container's ports, its
 * variables, its volumes and the secret header its MCP server is called with
 * (register-auth.ts). A `service_change` request that always asks,
 * shows each of them now and after, and writes and remakes only that, only
 * while the service is as it was when the owner was asked (`basis`).
 *
 * Never its image (the service's own `update`), what else it registers, its
 * health check, its arguments, the address it is published on or its SSH
 * server; never an exit's service, and never one whose launch failed, which
 * the owner changes on its page. Secrets are named, stored ones only.
 *
 * A remake that does not come up healthy is taken back (upstream.ts
 * changeService): the service has no page of its own to undo a port or a
 * volume on, so what ran before is made again.
 */

/** The parts of the definition a change may name, each whole. */
type DefinitionPart = Pick<ServiceDefinition, "ports" | "env" | "volumes">

/** What the service is after the change, as it is written. */
export type ServiceChange = {
  /** serviceBasis when the owner was asked. */
  basis: string
  /** Null: the definition stays. */
  definition: DefinitionPart | null
  publish: ServicePublishAsk
  env: ServiceEnvBindings
  values: ServicePlainValues
  /** Absent: the ones it has stay. */
  folders?: ServiceFolders
  /** Absent: what its MCP server is sent stays as it is. */
  auth?: RegisterAuthChange
}

export type ServiceSettingsAsk = {
  action: "change"
  /** The service's own server. */
  serviceId: string
  name: string
  slug: string
  change: ServiceChange
  /** The secrets newly bound, and what comes to send each. */
  binds: Array<{
    secretId: string
    consumers: Array<{ id: string; name: string }>
  }>
  /** What the owner reads, as the service was when asked. */
  shown: {
    title: string
    lines: string[]
    /** The lines the assistant is not told. */
    ownerOnly: string[]
    warning: string
    full: ShownText[] | null
  }
}

export function isServiceSettings(input: unknown): input is ServiceSettingsAsk {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as { action?: unknown }).action === "change"
  )
}

/**
 * A service's own access to PCP, given or taken away (pcp-access.ts): asked
 * on its own, beside no other change. What the token reaches is not here:
 * the owner chooses it on the page, and confirms it with their password.
 */
export type ServiceAccessAsk = {
  action: "access"
  serviceId: string
  name: string
  slug: string
  give: boolean
  /** The variables that take PCP's address and the token. */
  variables: PcpVariables
  /** serviceBasis when the owner was asked. */
  basis: string
  shown: ServiceSettingsAsk["shown"]
}

export function isServiceAccess(input: unknown): input is ServiceAccessAsk {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as { action?: unknown }).action === "access"
  )
}

/**
 * A service's public address (publication.ts), given or taken away: asked
 * on its own, beside no other change.
 */
export type ServicePublicAsk = {
  action: "public"
  serviceId: string
  name: string
  slug: string
  give: boolean
  /** serviceBasis when the owner was asked. */
  basis: string
  shown: ServiceSettingsAsk["shown"]
}

export function isServicePublic(input: unknown): input is ServicePublicAsk {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as { action?: unknown }).action === "public"
  )
}

/** change_service's arguments. */
export type ServiceSettingsArgs = {
  server: string
  publish_ports?: Array<{ container: number; host?: number }>
  env_secrets?: Array<{ name: string; secret: string | null }>
  values?: Array<{ name: string; value: string | null }>
  container_ports?: number[]
  variables?: ServiceDefinitionInput["env"]
  volumes?: ServiceDefinitionInput["volumes"]
  folders?: ServiceFolder[]
  run_as_login?: boolean
  pcp_access?: boolean
  public_address?: boolean
  automatic_updates?: AutomaticUpdatesArg
  mcp_auth?: { env: string; header?: string; template?: string }
  reason: string
}

/** Everything a change is made against, as one hash. */
export function serviceBasis(loaded: LoadedService): string {
  return sha256Hex(
    canonicalJson({
      definition: loaded.definition,
      publish: loaded.ask,
      env: loaded.env,
      values: loaded.values,
      registered: loaded.spec.registeredId,
      host: loaded.host?.id ?? null,
      // Left out when there are none, as a request from before has it.
      ...(loaded.folders.folders.length > 0 ? { folders: loaded.folders } : {}),
    }),
  )
}

/** Refuses a service an assistant changes nothing of. */
export function requireChangeable(loaded: LoadedService): void {
  if (loaded.failure) {
    throw new PcpError("state", failedWords(loaded))
  }

  if (loaded.definition.registers.kind === "exit") {
    throw invalid(
      `${loaded.server.name} runs an exit, which only the owner changes, on its page in PCP.`,
    )
  }

  if (!loaded.host) {
    throw new PcpError(
      "state",
      `${loaded.server.name}'s SSH server is no longer in PCP, so its container cannot be made again.`,
    )
  }
}

/** The ports as they would be asked for: those named changed, the rest kept. */
function publishAfter(
  loaded: LoadedService,
  definition: ServiceDefinition,
  given: ServiceSettingsArgs["publish_ports"] = [],
): ServicePublishAsk {
  const named = new Map<number, number | undefined>()

  for (const entry of given) {
    if (!definition.ports.some((port) => port.container === entry.container)) {
      throw invalid(
        `publish_ports names port ${entry.container}, which the service does not have.`,
      )
    }

    if (named.has(entry.container)) {
      throw invalid(`publish_ports names port ${entry.container} twice.`)
    }

    named.set(entry.container, entry.host)
  }

  const hosts = new Set(
    [...named.values()].filter((host) => host !== undefined),
  )
  const kept = new Map(
    loaded.ask.ports
      .filter(
        (entry) =>
          // Left to PCP, and it picks already: the one it has stays.
          (!named.has(entry.container) ||
            (named.get(entry.container) === undefined && entry.auto)) &&
          // A port PCP picked gives way to one that is named.
          !(entry.auto && entry.host !== undefined && hosts.has(entry.host)),
      )
      .map((entry) => [entry.container, entry]),
  )
  const checked = parsePublish(
    {
      address: loaded.ask.address,
      ports: definition.ports.map(({ container }) => ({
        container,
        host: kept.has(container)
          ? kept.get(container)!.host
          : named.get(container),
      })),
    },
    definition,
  )

  return {
    address: checked.address,
    ports: checked.ports.map((entry) =>
      kept.get(entry.container)?.auto ? { ...entry, auto: true } : entry,
    ),
  }
}

function portsWords(publish: ServicePublishAsk): string {
  if (publish.ports.length === 0) {
    return "no port"
  }

  const ports = publish.ports
    .map((port) =>
      port.host === undefined
        ? `a free port PCP picks → ${port.container}`
        : `${port.host} → ${port.container}${port.auto ? " (picked by PCP)" : ""}`,
    )
    .join(", ")

  return `${ports}, on ${publish.address}`
}

/** What a definition says of a variable, in words. */
function declaredWords(entry: ServiceDefinition["env"][number]): string {
  return [
    entry.pcp !== undefined
      ? `PCP's own ${entry.pcp === "address" ? "address" : "token for it"}, set once you give it access to PCP`
      : entry.generated !== undefined
        ? "a random value PCP makes and keeps itself"
        : entry.value !== undefined
          ? `the fixed value ${entry.value}`
          : entry.plain
            ? "a value typed for it, no secret"
            : "a secret of yours",
    entry.required ? "required" : "not required",
    ...(entry.description ? [`"${entry.description}"`] : []),
  ].join(", ")
}

/** What a service must be given for a variable; null when it runs without. */
function neededValue(
  entry: ServiceDefinition["env"][number],
): "secret" | "typed" | null {
  return !entry.required ||
    entry.value !== undefined ||
    entry.generated !== undefined
    ? null
    : entry.plain
      ? "typed"
      : "secret"
}

function volumesWords(volumes: ServiceDefinition["volumes"]): string {
  return volumes.length > 0
    ? volumes.map((volume) => `${volume.name} at ${volume.path}`).join(", ")
    : "none"
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)

/**
 * The request the owner is asked, checked as far as it can be before they
 * are; null when nothing would change.
 */
export async function prepareServiceSettings(
  ctx: VaultContext,
  serviceId: string,
  args: ServiceSettingsArgs,
  /** Finds a secret env_secrets names; the owner's page names it by id. */
  findSecret: (
    given: string,
    consumer: { id: string; name: string },
  ) => Promise<{ id: string; name: string } | null> = (given, consumer) =>
    resolveSecretRef(ctx, given, {
      kind: "service_env",
      consumer,
      scope: "ask",
    }),
): Promise<ServiceSettingsAsk | null> {
  const reason = checkReason(args.reason)
  const loaded = await loadService(ctx, serviceId)
  requireChangeable(loaded)

  const { name, slug } = loaded.server
  const before = loaded.definition
  const definition = parseServiceDefinition({
    ...(args.mcp_auth ? withRegisterAuth(before, args.mcp_auth, name) : before),
    ...(args.container_ports
      ? { ports: args.container_ports.map((container) => ({ container })) }
      : {}),
    ...(args.variables ? { env: args.variables } : {}),
    ...(args.volumes ? { volumes: args.volumes } : {}),
  })

  // The token it uses PCP with stays where it is.
  if (loaded.access && !same(pcpEnv(before), pcpEnv(definition))) {
    throw invalid(
      `${name} uses PCP through ${Object.values(pcpEnv(before) ?? {}).join(" and ")}: keep both in variables as they are, or propose taking its access away first (pcp_access false).`,
    )
  }

  const siblings = (await siblingInstances(ctx, serviceId)).filter(
    (sibling) => sibling.kind === "service",
  )

  // Another service of the definition has no port of its SSH server for a
  // new one, and could not be made again.
  if (
    siblings.length > 0 &&
    definition.ports.some(
      (port) => !before.ports.some((had) => had.container === port.container),
    )
  ) {
    throw invalid(
      `${name} shares its definition with ${siblings.map((each) => each.name).join(", ")}, which publish${siblings.length === 1 ? "es" : ""} no such port and could not be made again with it: a port is added only to a service that shares its definition with none.`,
    )
  }

  // Nor a value for a variable that needs one from now on.
  const unmet = definition.env.filter((entry) => {
    const needs = neededValue(entry)
    const had = before.env.find((each) => each.name === entry.name)

    return needs !== null && (!had || neededValue(had) !== needs)
  })

  if (siblings.length > 0 && unmet.length > 0) {
    throw invalid(
      `${name} shares its definition with ${siblings.map((each) => each.name).join(", ")}, which ${siblings.length === 1 ? "has" : "have"} no value for ${unmet.map((entry) => entry.name).join(", ")} and could not be made again: make ${unmet.length === 1 ? "it" : "each"} not required.`,
    )
  }

  const given = args.folders ?? loaded.folders.folders
  const folders = checkServiceFolders(
    {
      folders: given,
      runAsLogin:
        args.run_as_login ?? (given.length > 0 && loaded.folders.runAsLogin),
    },
    definition,
  )

  // Nor a volume where one of them has a folder of its own.
  if (args.volumes) {
    for (const sibling of siblings) {
      const other = await loadService(ctx, sibling.id)

      try {
        checkServiceFolders(other.folders, definition)
      } catch {
        throw invalid(
          `${name} shares its definition with ${sibling.name}, which has a folder of its SSH server where one of these volumes would be and could not be made again with it: mount the volume elsewhere.`,
        )
      }
    }
  }

  const publish = publishAfter(loaded, definition, args.publish_ports)
  const declared = new Map(definition.env.map((entry) => [entry.name, entry]))
  // What a variable that is gone, or typed no more, had goes with it.
  const env: ServiceEnvBindings = Object.fromEntries(
    Object.entries(loaded.env).filter(
      ([variable, secretId]) =>
        declared.has(variable) &&
        (declared.get(variable)!.pcp === undefined ||
          secretId === loaded.access?.secretId),
    ),
  )
  const values: ServicePlainValues = Object.fromEntries(
    Object.entries(loaded.values).filter(
      ([variable]) => declared.get(variable)?.plain,
    ),
  )
  const named = new Set<string>()
  const once = (what: string, variable: string) => {
    if (named.has(`${what} ${variable}`)) {
      throw invalid(`${what} names ${variable} twice.`)
    }

    named.add(`${what} ${variable}`)

    if (!declared.has(variable)) {
      throw invalid(`The service has no variable called ${variable}.`)
    }
  }
  const secretNames = new Map<string, string>()

  for (const entry of args.env_secrets ?? []) {
    once("env_secrets", entry.name)

    if (declared.get(entry.name)!.generated !== undefined) {
      throw invalid(
        `${entry.name} takes a value PCP makes itself (generated): leave it out of env_secrets.`,
      )
    }

    if (declared.get(entry.name)!.pcp !== undefined) {
      throw invalid(
        `${entry.name} is how the service reaches PCP, which PCP fills in itself: leave it out of env_secrets, and propose the access with pcp_access.`,
      )
    }

    if (entry.secret === null) {
      delete env[entry.name]
      continue
    }

    const secret = await findSecret(entry.secret, { id: serviceId, name })

    if (!secret) {
      throw invalid(
        `The owner has no text secret called "${entry.secret.trim()}" for ${entry.name}: ask for it with request_secret first, then name it here.`,
      )
    }

    env[entry.name] = secret.id
    secretNames.set(secret.id, secret.name)
  }

  for (const entry of args.values ?? []) {
    once("values", entry.name)

    if (entry.value === null) {
      delete values[entry.name]
    } else {
      values[entry.name] = entry.value
    }
  }

  const checkedValues = checkPlainValues(values, definition)
  const checkedEnv = checkEnvBindings(env, definition, checkedValues)
  checkPcpBindings(definition, checkedEnv, env)
  await checkServiceSecrets(ctx, checkedEnv, loaded.env)

  const auth = registerAuth(definition.registers)

  // An API endpoint keeps the secret it was added with (services.ts
  // followRegisteredAuth), so the two would no longer agree.
  if (
    auth &&
    definition.registers.kind === "openapi" &&
    checkedEnv[auth.env] !== loaded.env[auth.env]
  ) {
    throw invalid(
      `${auth.env}'s secret is also the one the API endpoint it registered sends, which stays: propose a new value for that secret (rotate_secret) instead.`,
    )
  }

  const registered = loaded.spec.registeredId
    ? await findServer(ctx, { id: loaded.spec.registeredId })
    : null
  const header = args.mcp_auth
    ? await planRegisterAuth(ctx, loaded, definition, checkedEnv, registered)
    : null
  const part = ({ ports, env, volumes }: ServiceDefinition) => ({
    ports,
    env,
    volumes,
  })

  const change: ServiceChange = {
    basis: serviceBasis(loaded),
    definition: same(part(definition), part(before)) ? null : part(definition),
    publish,
    env: checkedEnv,
    values: checkedValues,
    ...(same(folders, loaded.folders) ? {} : { folders }),
    ...(header ? { auth: header } : {}),
  }

  if (
    !change.definition &&
    same(publish, loaded.ask) &&
    same(checkedEnv, loaded.env) &&
    same(checkedValues, loaded.values) &&
    !change.folders &&
    !change.auth
  ) {
    return null
  }

  if (headerOnly(loaded, change)) {
    requireRunning(loaded)
  }

  const made = new Set(generatedEnv(definition).map((entry) => entry.name))
  const bound = Object.entries(checkedEnv).filter(
    ([variable, secretId]) =>
      loaded.env[variable] !== secretId ||
      // Bound already, and now sent by the MCP server too.
      (change.auth?.to.env === variable && !made.has(variable)),
  )

  return {
    action: "change",
    serviceId,
    name,
    slug,
    change,
    binds: bound.map(([variable, secretId]) => ({
      secretId,
      consumers: [
        { id: serviceId, name },
        // The MCP server it registered sends the same secret.
        ...(auth?.env === variable && registered
          ? [{ id: registered.id, name: registered.name }]
          : []),
      ],
    })),
    shown: await showChange(ctx, loaded, definition, change, {
      siblings: siblings.map((each) => each.name),
      registered,
      secretNames,
      reason,
    }),
  }
}

/**
 * The request to give a service access to PCP, or to take it away; null
 * when it is that way already.
 */
export async function prepareServiceAccess(
  ctx: VaultContext,
  serviceId: string,
  { pcp_access: give, reason: said, server: _, ...rest }: ServiceSettingsArgs,
): Promise<ServiceAccessAsk | null> {
  if (Object.values(rest).some((value) => value !== undefined)) {
    throw invalid(
      "pcp_access is asked on its own: propose the other changes in a call of their own.",
    )
  }

  const reason = checkReason(said)
  const loaded = await loadService(ctx, serviceId)
  requireChangeable(loaded)
  const { name, slug } = loaded.server
  const { token } = await pcpAccessState(loaded)

  if (give ? token?.live : !token) {
    return null
  }

  const variables = pcpEnv(loaded.definition) ?? { ...DEFAULT_PCP_ENV }
  const host = loaded.host!.name
  const lines = give
    ? [
        `Runs on your SSH server ${host}`,
        `What runs in it can use PCP as an assistant of its own, with an API token PCP makes for it alone: you choose below what it reaches, and see and revoke it under Assistants`,
        `${variables.address} takes PCP's address and ${variables.token} the token, which PCP keeps as a secret and shows to nobody`,
      ]
    : [
        `Runs on your SSH server ${host}`,
        `Its token is revoked, so what runs in it can use PCP no more; ${variables.address} and ${variables.token} are left unset`,
      ]

  if (give) {
    // Refused here, not on the owner's page.
    const after = await definitionWithPcp(loaded, variables)
    const taken = [variables.address, variables.token].filter(
      (variable) => loaded.env[variable] || loaded.values[variable],
    )

    if (!same(after, loaded.definition) && taken.length > 0) {
      lines.push(
        `What ${taken.join(" and ")} take${taken.length === 1 ? "s" : ""} now is replaced`,
      )
    }
  }

  if (loaded.intent === "running" || give) {
    lines.push(
      `Its container is made again, so it is away for a moment${give ? ". If it does not come up healthy, PCP puts back what it had" : ""}`,
    )
  }

  if (give && loaded.intent === "stopped") {
    lines.push("You stopped it: this starts it again")
  }

  lines.push(`The assistant says: ${reason}`)

  return {
    action: "access",
    serviceId,
    name,
    slug,
    give: give === true,
    variables,
    basis: serviceBasis(loaded),
    shown: {
      title: give
        ? `Give ${name} access to PCP?`
        : `Take ${name}'s access to PCP away?`,
      lines,
      ownerOnly: [],
      warning: give
        ? `Whatever runs in ${name} can use PCP with the levels you set. Only agree if you trust what it runs.`
        : `PCP will revoke ${name}'s token.`,
      full: null,
    },
  }
}

/**
 * The request to give a service a public address, or to take it away; null
 * when it is that way already.
 */
export async function prepareServicePublic(
  ctx: VaultContext,
  serviceId: string,
  {
    public_address: give,
    reason: said,
    server: _,
    ...rest
  }: ServiceSettingsArgs,
): Promise<ServicePublicAsk | null> {
  if (Object.values(rest).some((value) => value !== undefined)) {
    throw invalid(
      "public_address is asked on its own: propose the other changes in a call of their own.",
    )
  }

  const reason = checkReason(said)
  const loaded = await loadService(ctx, serviceId)
  const { name, slug } = loaded.server

  if ((await isPublished(serviceId)) === give) {
    return null
  }

  if (give) {
    requireChangeable(loaded)
  }

  const port = publicPort(loaded.definition)

  if (give && port === null) {
    throw invalid(
      `${name} publishes no port, so there is nothing to reach at a public address.`,
    )
  }

  const lines = give
    ? [
        `Runs on your SSH server ${loaded.host!.name}, which needs no port of its own open for this`,
        `PCP gives it an address of its own on PCP, long and random. Everything the service answers on its port ${port} is reached there, its own admin pages too if it has any, and nothing else on that machine`,
        "PCP only passes requests on: your levels do not apply, you are not asked, and the calls are not in PCP's log",
        publicAuthWords(loaded.definition),
        "The assistant is given the address once you agree. You find it on the service's page, where you can turn it off at any time",
      ]
    : [
        "Its address stops working at once, for everyone who uses it, and what is open through it is ended",
        "The service keeps running, and your assistants still reach it through PCP. Turned on again, it gets another address",
      ]

  return {
    action: "public",
    serviceId,
    name,
    slug,
    give: give === true,
    basis: serviceBasis(loaded),
    shown: {
      title: give
        ? `Make ${name} reachable from outside?`
        : `Turn off ${name}'s public address?`,
      lines: [...lines, `The assistant says: ${reason}`],
      ownerOnly: [],
      warning: give
        ? `Anyone who has the address can use ${name}, as far as the service itself lets them.`
        : `Whoever uses ${name} at its public address loses it.`,
      full: null,
    },
  }
}

/** Everything the change does, each part now and after. */
async function showChange(
  ctx: VaultContext,
  loaded: LoadedService,
  definition: ServiceDefinition,
  change: ServiceChange,
  {
    siblings,
    registered,
    secretNames,
    reason,
  }: {
    siblings: string[]
    registered: OpenServer | null
    secretNames: Map<string, string>
    reason: string
  },
): Promise<ServiceSettingsAsk["shown"]> {
  const { name } = loaded.server
  const host = loaded.host!.name
  const before = loaded.definition
  const lines: string[] = [`Runs on your SSH server ${host}`]
  const ownerOnly: string[] = []
  const tellOwner = (line: string) => {
    lines.push(line)
    ownerOnly.push(line)
  }

  const rows = await db().secret.findMany({
    where: {
      vaultId: ctx.vaultId,
      id: {
        in: [
          ...Object.values(loaded.env),
          ...(registered?.authSecretId ? [registered.authSecretId] : []),
        ],
      },
    },
    select: { ...SECRET_META_SELECT, kind: true },
  })

  for (const row of rows) {
    secretNames.set(
      row.id,
      row.kind === "generated" ? "" : secretName(ctx, row),
    )
  }

  const secretWords = (id: string | undefined) =>
    id === undefined
      ? "no secret"
      : secretNames.get(id)
        ? `your secret "${secretNames.get(id)}"`
        : "the value PCP made for it"

  if (!same(change.publish, loaded.ask)) {
    lines.push(
      `Published now: ${portsWords(loaded.ask)}`,
      `Published after: ${portsWords(change.publish)}${
        isLoopback(change.publish.address)
          ? " (the SSH server's own loopback)"
          : " (its network reaches these ports, not only that machine)"
      }`,
    )
  }

  const was = new Map(before.env.map((entry) => [entry.name, entry]))
  const is = new Map(definition.env.map((entry) => [entry.name, entry]))

  for (const variable of new Set([...was.keys(), ...is.keys()])) {
    const had = was.get(variable)
    const has = is.get(variable)

    if (!has) {
      lines.push(`Variable ${variable}: taken out`)
      continue
    }

    if (!had) {
      lines.push(`Variable ${variable}: new, ${declaredWords(has)}`)
    } else if (!same(had, has)) {
      lines.push(
        `Variable ${variable} now: ${declaredWords(had)}`,
        `Variable ${variable} after: ${declaredWords(has)}`,
      )
    }

    if (change.env[variable] !== loaded.env[variable]) {
      if (had) {
        tellOwner(`${variable} takes now: ${secretWords(loaded.env[variable])}`)
      }

      lines.push(
        `${variable} takes after: ${secretWords(change.env[variable])}`,
      )
    }

    if (change.values[variable] !== loaded.values[variable]) {
      if (had) {
        tellOwner(
          `The value typed for ${variable} now: ${loaded.values[variable] ?? "none"}`,
        )
      }

      lines.push(
        `The value typed for ${variable} after: ${change.values[variable] ?? "none"}`,
      )
    }
  }

  if (!same(before.volumes, definition.volumes)) {
    const gone = before.volumes.filter(
      (volume) => !definition.volumes.some((each) => each.name === volume.name),
    )

    lines.push(
      `Volumes now: ${volumesWords(before.volumes)}`,
      `Volumes after: ${volumesWords(definition.volumes)}`,
      ...(gone.length > 0
        ? [
            `The service no longer sees what is in ${gone.map((volume) => volume.name).join(", ")}. PCP deletes none of it: it stays on ${host} as ${gone.map((volume) => volumeOnHost(loaded.spec.containerName, volume.name)).join(", ")}`,
          ]
        : []),
    )
  }

  const { folders } = change

  if (folders) {
    lines.push(
      `Folders of ${host} now: ${foldersWords(loaded.folders)}`,
      `Folders of ${host} after: ${foldersWords(folders)}`,
      ...foldersExplained(folders, host),
      ...(folders.runAsLogin !== loaded.folders.runAsLogin
        ? [
            "It runs as another user than before, who may not be able to use what is in its volumes",
          ]
        : []),
    )
  }

  const { auth } = change
  const alone = headerOnly(loaded, change)

  if (auth && registered && definition.registers.kind === "mcp") {
    const { port, path } = definition.registers

    tellOwner(
      `PCP sends its MCP server now: ${
        registered.authType === "header"
          ? `${secretWords(registered.authSecretId ?? undefined)}, in ${registered.authHeaderName} as ${registered.authValueTemplate}`
          : "no secret"
      }`,
    )
    lines.push(
      `PCP sends its MCP server after: what ${auth.to.env} takes, in ${auth.to.header} as ${auth.to.template}, with every call to ${path} on its port ${port}`,
    )

    if (change.env[auth.to.env] === loaded.env[auth.to.env]) {
      tellOwner(`${auth.to.env} takes: ${secretWords(loaded.env[auth.to.env])}`)
    }
  }

  if (!same(definition, before) && siblings.length > 0) {
    tellOwner(
      `It shares its definition with ${siblings.join(", ")}: ${[
        ...(change.definition ? ["the variables and volumes"] : []),
        ...(auth ? ["the header"] : []),
      ].join(
        " and ",
      )} above change${change.definition ? "" : "s"} there too, once each is made again`,
    )
  }

  if (registered) {
    tellOwner(
      `${registered.name}, which it registered, keeps its tools and their levels; its address follows the port`,
    )
  }

  if (loaded.intent === "stopped" && !alone) {
    lines.push("You stopped it: this change starts it again")
  }

  lines.push(
    alone
      ? "Its container is not made again. PCP reads its tools with the header first, and changes nothing if that does not work"
      : `Its container is made again, so it is away for a moment. If it does not come up healthy${auth ? ", or its tools cannot be read with the header" : ""}, PCP puts back what it had and makes it again from that`,
    `The assistant says: ${reason}`,
  )

  return {
    title: alone
      ? `Change how PCP signs in to ${name}?`
      : `Change how ${name} runs?`,
    lines,
    ownerOnly,
    warning: alone
      ? `PCP will send what ${auth!.to.env} takes to ${name} with every call.`
      : `PCP will make ${name}'s container again on ${host}, from the same image, with what is shown here.`,
    full: !same(definition, before)
      ? [
          {
            label: "Its definition after",
            text: JSON.stringify(definition, null, 2),
          },
          {
            label: "Its definition now",
            text: JSON.stringify(before, null, 2),
          },
        ]
      : null,
  }
}

/** Refuses a change of a service that is no longer as the owner was shown it. */
export function requireBasis(loaded: LoadedService, basis: string): void {
  requireChangeable(loaded)

  if (serviceBasis(loaded) !== basis) {
    throw new PcpError(
      "state",
      `${loaded.server.name} changed since this was asked, so nothing was changed. The assistant can ask again.`,
    )
  }
}

/** Writes a service's definition and own part; its container is made next. */
export async function writeServiceChange(
  loaded: LoadedService,
  change: Omit<ServiceChange, "basis">,
): Promise<void> {
  const { ctx } = loaded
  const id = loaded.server.id

  await checkServiceSecrets(ctx, change.env, loaded.env)

  if (change.definition || change.auth) {
    const definition = { ...loaded.definition, ...change.definition }

    await writeServiceDefinition(
      ctx,
      id,
      change.auth
        ? withRegisterAuth(definition, change.auth.to, loaded.server.name)
        : definition,
    )
  }

  await db().serviceSpec.update({
    where: { serverId: id },
    data: {
      env: JSON.stringify(change.env),
      ...sealedServiceOwn(
        ctx,
        id,
        ownPart(loaded, {
          publish: JSON.stringify(change.publish),
          values: JSON.stringify(change.values),
          folders: sealedFolders(change.folders ?? loaded.folders),
        }),
      ),
    },
  })
}

/**
 * Writes what a service has of its access to PCP (pcp-access.ts): the
 * definition that names the variables, and the token, or none of either.
 */
export async function writePcpAccess(
  loaded: LoadedService,
  definition: ServiceDefinition,
  access: PcpAccess | null,
): Promise<void> {
  const { ctx } = loaded
  const id = loaded.server.id
  const token = pcpEnv(definition)?.token
  // Never the token from before, nor what was bound to them by hand.
  const env = Object.fromEntries(
    Object.entries(loaded.env).filter(
      ([variable, secretId]) =>
        secretId !== loaded.access?.secretId &&
        definition.env.find((entry) => entry.name === variable)?.pcp ===
          undefined,
    ),
  )
  const values = Object.fromEntries(
    Object.entries(loaded.values).filter(
      ([variable]) =>
        definition.env.find((entry) => entry.name === variable)?.plain,
    ),
  )

  if (!same(definition, loaded.definition)) {
    await writeServiceDefinition(ctx, id, definition)
  }

  await db().serviceSpec.update({
    where: { serverId: id },
    data: {
      env: JSON.stringify(
        access && token ? { ...env, [token]: access.secretId } : env,
      ),
      ...sealedServiceOwn(
        ctx,
        id,
        ownPart(loaded, {
          values: JSON.stringify(values),
          access: sealedPcpAccess(access),
        }),
      ),
    },
  })
}

/** Writes the folders a service is given; its container is made next. */
export async function writeServiceFolders(
  loaded: LoadedService,
  folders: ServiceFolders,
): Promise<void> {
  const { id } = loaded.server

  await db().serviceSpec.update({
    where: { serverId: id },
    data: sealedServiceOwn(
      loaded.ctx,
      id,
      ownPart(loaded, { folders: sealedFolders(folders) }),
    ),
  })
}

/** Puts a service's rows back as they were loaded before a change. */
export async function restoreService(before: LoadedService): Promise<void> {
  await writeServiceDefinition(before.ctx, before.server.id, before.definition)
  await db().serviceSpec.update({
    where: { serverId: before.server.id },
    data: {
      env: JSON.stringify(before.env),
      ...sealedServiceOwn(before.ctx, before.server.id, ownPart(before)),
    },
  })
}

/** Makes the change and the container again (upstream.ts changeService). */
export type ServiceChanger = (
  ctx: VaultContext,
  id: string,
  change: ServiceChange,
) => Promise<{
  status: ServiceStatus
  publish: ServicePublish
  /** False: only its MCP server's header changed (register-auth.ts). */
  remade: boolean
}>

/**
 * The secret header of a service's MCP server as the owner sets it on the
 * service's page: a variable the service has, or a new one that takes a
 * secret, and the secret it takes, by id (left out: the one it has). Null
 * when that is how it is.
 */
export async function ownRegisterAuth(
  ctx: VaultContext,
  id: string,
  {
    secretId,
    ...auth
  }: { env: string; header?: string; template?: string; secretId?: string },
): Promise<ServiceChange | null> {
  const { server, definition } = await loadService(ctx, id)
  const env = auth.env.trim()
  const known = definition.env.find((entry) => entry.name === env)
  const ask = await prepareServiceSettings(
    ctx,
    id,
    {
      server: server.slug,
      mcp_auth: { ...auth, env },
      ...(known
        ? {}
        : { variables: [...definition.env, { name: env, required: true }] }),
      ...(secretId && known?.generated === undefined
        ? { env_secrets: [{ name: env, secret: secretId }] }
        : {}),
      reason: "Set on the service's page.",
    },
    async (given) => {
      const row = await db().secret.findFirst({
        where: { id: given, vaultId: ctx.vaultId, kind: "text" },
        select: SECRET_META_SELECT,
      })

      return row && { id: row.id, name: secretName(ctx, row) }
    },
  )

  return ask?.change ?? null
}

/** The owner said yes: exactly what they were shown. */
export async function applyServiceSettings(
  ctx: VaultContext,
  ask: ServiceSettingsAsk,
  { change }: { change: ServiceChanger },
): Promise<string> {
  const { status, publish, remade } = await change(
    ctx,
    ask.serviceId,
    ask.change,
  )

  return [
    remade
      ? `${ask.name} (${ask.slug}) was changed and its container made again.`
      : `${ask.name} (${ask.slug}) is called with its secret from now on; its container was left as it is.`,
    statusWords(ask.name, status),
    publishedWords(publish),
    status.note ?? "",
  ]
    .filter(Boolean)
    .join(" ")
}

/**
 * A service as an assistant reads it before it proposes a change: its
 * definition's ports, variables and volumes, and its folders, as change_service takes them,
 * and where it is published. A typed value is only said to be set, and a
 * secret's name is only for a token that may list them.
 */
export async function serviceForAssistant(
  ctx: VaultContext,
  id: string,
  { secretNames }: { secretNames: boolean },
) {
  const loaded = await loadService(ctx, id)
  const rows = secretNames
    ? await db().secret.findMany({
        where: {
          vaultId: ctx.vaultId,
          id: { in: Object.values(loaded.env) },
          kind: "text",
        },
        select: SECRET_META_SELECT,
      })
    : []
  const names = new Map(rows.map((row) => [row.id, secretName(ctx, row)]))
  const { definition } = loaded

  return {
    service: loaded.server.slug,
    name: loaded.server.name,
    ssh_server: loaded.host?.slug ?? null,
    image: definition.image ?? null,
    published: {
      address: loaded.ask.address,
      ports: loaded.ask.ports.map((port) => ({
        container: port.container,
        host: port.host ?? null,
        picked_by_pcp: port.auto === true || port.host === undefined,
      })),
    },
    container_ports: definition.ports.map((port) => port.container),
    variables: definition.env,
    volumes: definition.volumes,
    // The secret header its MCP server is called with, by its variable.
    ...(definition.registers.kind === "mcp"
      ? { mcp_auth: definition.registers.auth ?? null }
      : {}),
    folders: loaded.folders.folders,
    run_as_login: loaded.folders.runAsLogin,
    // Whether what runs in it can use PCP; never its token.
    pcp_access: (await pcpAccessState(loaded)).token?.live === true,
    // Whether it has one; the address itself is a way past the levels.
    public_address: await isPublished(id),
    // Whether it serves on while it is updated (beside.ts).
    serves_during_update: runsBeside(loaded),
    // What PCP updates by itself, and what it did.
    ...(await updatesForAssistant(loaded)),
    bound: definition.env.map((entry) => ({
      name: entry.name,
      takes: loaded.env[entry.name]
        ? ("secret" as const)
        : entry.pcp === "address" && loaded.access
          ? ("pcp_address" as const)
          : loaded.values[entry.name]
            ? ("typed_value" as const)
            : entry.value !== undefined
              ? ("fixed_value" as const)
              : ("nothing" as const),
      ...(names.has(loaded.env[entry.name] ?? "")
        ? { secret: names.get(loaded.env[entry.name]!)! }
        : {}),
    })),
  }
}
