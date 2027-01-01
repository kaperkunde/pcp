import type { VaultContext } from "../context"
import { addToReach } from "../token-group-rows"
import { findServer } from "../server-meta"
import { definitionBasis } from "../definitions"
import { invalid, isPcpError, PcpError } from "../errors"
import { internalFault } from "../internal-fault"
import type { ShownText } from "../permission-rules"
import { checkPersonalNote, setPersonalNote } from "../personal-notes"
import {
  proposeToolAccess,
  settleChosenAccess,
  type AccessRule,
  type ProposedAccess,
  type ToolAccessArg,
} from "../proposed-access"
import type { PasswordRecipe } from "../constants"
import { checkPasswordRecipe, describeRecipe } from "../generate-password"
import { resolveSecretRef } from "../secret-refs"
import { createSecretNamedAfter, validateSecretName } from "../secrets"
import { getServer, normalizeNameAndDescription } from "../servers"
import { parseSshAddress } from "../ssh/hosts"
import {
  DEFAULT_PUBLISH_ADDRESS,
  isLoopback,
  parsePublish,
  parseServiceDefinition,
  registerAuth,
  type ServiceDefinition,
  type ServicePublishAsk,
} from "./definition"
import {
  checkServiceFolders,
  foldersExplained,
  foldersWords,
  type ServiceFolder,
  type ServiceFolders,
} from "./folders"
import type { PcpAccessChoice } from "./pcp-access"
import {
  KeptFailedLaunch,
  keepLaunchCarry,
  serviceOfDefinition,
  type ServiceLaunchInput,
} from "./services"

/**
 * A service an assistant proposes (register_server, kind "service"): a
 * permission request (`service_change`) that shows the owner everything
 * that would run, in full (the image by digest and where it updates from,
 * the ports and the SSH server's address they are published on, every
 * variable and the secret it takes, by name, the volumes, arguments, health
 * check and what PCP adds for it, and the SSH server), and launches nothing
 * until they agree. The owner approves what they were shown, or declines.
 *
 * Everything is checked before they are asked: the definition as the
 * owner's own launch checks it, the SSH server (one this token sees, whose
 * host key the owner pinned) and the publish address against the
 * definition: the SSH server's own 127.0.0.1 unless the assistant names an
 * address of its network, which the owner then sees. PCP reaches what it
 * registers through the SSH connection either way. Secrets are named, never sent:
 * one the vault holds as a text secret is reused; one new name at most is
 * typed in by the owner on PCP's page, and its value never reaches the
 * assistant. Another instance of a service definition the token sees
 * (`definition`) is launched on that definition only while it is as the
 * owner was shown it (definitions.ts definitionBasis).
 */

/** One variable of the proposal and the secret it takes, by name. */
export type ProposedVariable = {
  name: string
  /** The secret's name; null for none (its fixed value, or nothing). */
  secret: string | null
  /** The vault's secret it is, when it holds one by that name. */
  secretId: string | null
}

export type ServiceChangeAsk = {
  name: string
  description: string
  definition: ServiceDefinition
  /** Another instance of a service definition, as the owner was shown it. */
  instanceOf?: {
    definitionId: string
    name: string
    basis: string
    instances: string[]
  }
  host: { id: string; name: string; address: string }
  publish: ServicePublishAsk
  env: ProposedVariable[]
  /** The folders of the SSH server it is given; absent for none. */
  folders?: ServiceFolders
  /** A secret PCP does not hold yet, which the owner types in. */
  newSecret: string | null
  /**
   * The value the assistant proposed PCP make for the new secret
   * (env_secrets' `generate`), filled in on the page; never a value.
   */
  newSecretGenerate?: PasswordRecipe | null
  note: string | null
  /**
   * Levels and tiers the assistant proposed for what it registers, by name
   * pattern (proposed-access.ts): shown filled in on the page, saved only as
   * the owner leaves them, and applied once to the tools first read from
   * it. Absent from a request made before there were any.
   */
  proposedAccess?: ProposedAccess | null
}

/** register_server's arguments for a service, as the gateway took them. */
export type ServiceProposalArgs = {
  name: string
  description?: string
  /** The definition, as an object or JSON text. */
  service?: unknown
  /** The short name of a service definition's server the token sees. */
  definition?: { id: string; name: string; basis: string; instances: string[] }
  /** The SSH server, a row of kind ssh the token sees. */
  sshServerId: string
  publishAddress?: string
  publishPorts?: Array<{ container: number; host?: number }>
  envSecrets?: Array<{ name: string; secret: string; generate?: unknown }>
  /** Folders of the SSH server, and whether it runs as the login's user. */
  folders?: ServiceFolder[]
  runAsLogin?: boolean
  note?: string
  /** tool_access: levels and tiers proposed for what it registers. */
  toolAccess?: ToolAccessArg
}

/**
 * The request the owner is asked, checked as far as it can be before they
 * are: refused here with what to change, never on their page.
 */
export async function prepareServiceProposal(
  ctx: VaultContext,
  args: ServiceProposalArgs,
): Promise<ServiceChangeAsk> {
  const note = checkPersonalNote(args.note)
  let definition: ServiceDefinition
  let description: string

  if (args.definition) {
    const shared = await serviceOfDefinition(ctx, args.definition.id)
    definition = shared.definition
    description = shared.description
  } else {
    let value = args.service

    if (typeof value === "string") {
      try {
        value = JSON.parse(value)
      } catch {
        throw invalid("service is the definition as JSON: it does not parse.")
      }
    }

    definition = parseServiceDefinition(value)
    description = args.description ?? ""
  }

  // A build from a repository is the owner's alone: what it runs is made
  // on their SSH server from code, not an image anyone pinned.
  if (definition.build) {
    throw invalid(
      "This service is built from a repository on the SSH server, which only the owner sets up, on PCP's launch page (Servers, Add, Service). Propose an image pinned by digest instead, or ask them to launch it.",
    )
  }

  // An exit is the owner's alone to add (lib/core/exits/): an assistant
  // names one in its calls, never makes one.
  if (definition.registers.kind === "exit") {
    throw invalid(
      "This service would add an exit (a VPN's way out), which only the owner adds, on their SSH server's page in PCP. Ask them to add it there.",
    )
  }

  const named = normalizeNameAndDescription({ name: args.name, description })
  const host = await findServer(ctx, {
    id: args.sshServerId,
    vaultId: ctx.vaultId,
    kind: "ssh",
  })

  if (!host) {
    throw invalid("ssh_server names one of the owner's SSH servers.")
  }

  if (!host.sshHostKey) {
    throw new PcpError(
      "state",
      `PCP has not pinned ${host.name}'s host key yet, so it runs nothing there: the owner checks the server on its page first, then you can ask again.`,
    )
  }

  const address = parseSshAddress(host.url).host
  const publish = parsePublish(
    {
      address: args.publishAddress?.trim() || DEFAULT_PUBLISH_ADDRESS,
      ports: definition.ports.map(({ container }) => ({
        container,
        // Left out: PCP picks a free port when it starts the container.
        host: args.publishPorts?.find((entry) => entry.container === container)
          ?.host,
      })),
    },
    definition,
  )

  for (const entry of args.publishPorts ?? []) {
    if (!definition.ports.some((port) => port.container === entry.container)) {
      throw invalid(
        `publish_ports names port ${entry.container}, which the service does not publish.`,
      )
    }
  }

  const folders = checkServiceFolders(
    { folders: args.folders ?? [], runAsLogin: args.runAsLogin ?? false },
    definition,
  )

  const known = new Set(definition.env.map((entry) => entry.name))
  const given = new Map<string, string>()
  const generated = new Map<string, PasswordRecipe>()

  for (const entry of args.envSecrets ?? []) {
    if (!known.has(entry.name)) {
      throw invalid(`The service has no variable called ${entry.name}.`)
    }

    if (given.has(entry.name)) {
      throw invalid(`env_secrets names ${entry.name} twice.`)
    }

    given.set(entry.name, entry.secret.trim())

    if (entry.generate !== undefined) {
      generated.set(entry.name, checkPasswordRecipe(entry.generate))
    }
  }

  let newSecret: string | null = null
  let newSecretGenerate: PasswordRecipe | null = null
  const env: ProposedVariable[] = []

  for (const entry of definition.env) {
    // A value PCP makes itself (generated): nobody names or makes one for
    // it, an assistant's generate included.
    if (entry.generated !== undefined && given.has(entry.name)) {
      throw invalid(
        `${entry.name} takes a value PCP makes itself when it launches the service (generated): leave it out of env_secrets.`,
      )
    }

    if (entry.pcp !== undefined && given.has(entry.name)) {
      throw invalid(
        `${entry.name} is how the service reaches PCP: PCP fills it in when the owner gives the service access on the request's page. Leave it out of env_secrets.`,
      )
    }

    const secretName = given.get(entry.name) ?? null
    const stored = secretName
      ? await resolveSecretRef(ctx, secretName, {
          kind: "service_env",
          // The service this proposes, as register_server's consumer: one
          // outside the secret's scope is shown as also allowing it there.
          consumer: { id: null, name: named.name },
          scope: "ask",
        })
      : null
    const recipe = generated.get(entry.name) ?? null

    if (recipe && stored) {
      throw invalid(
        `${entry.name} takes "${stored.name}", which the owner already holds: generate is for a new secret only.`,
      )
    }

    if (secretName && !stored) {
      const problem = validateSecretName(secretName)

      if (problem) {
        throw invalid(`The secret for ${entry.name}: ${problem}`)
      }

      // One new secret, typed in on PCP's page; the rest the owner holds.
      if (newSecret && newSecret !== secretName) {
        throw invalid(
          `Only one new secret can be typed in on PCP's page, and "${newSecret}" is it: name secrets the owner already stored for the others (list_secrets names them), or ask them to add "${secretName}" first.`,
        )
      }

      if (recipe && newSecretGenerate && newSecret === secretName) {
        // Two variables take the same new secret: one recipe for it.
        if (JSON.stringify(recipe) !== JSON.stringify(newSecretGenerate)) {
          throw invalid(
            `"${secretName}" is made once: give it one generate, or none.`,
          )
        }
      }

      newSecret = secretName
      newSecretGenerate = recipe ?? newSecretGenerate
    }

    if (
      !secretName &&
      entry.required &&
      entry.value === undefined &&
      entry.generated === undefined
    ) {
      throw invalid(
        `The service needs ${entry.name}: name the secret it takes in env_secrets.`,
      )
    }

    env.push({
      name: entry.name,
      secret: stored?.name ?? secretName,
      secretId: stored?.id ?? null,
    })
  }

  const auth = registerAuth(definition.registers)

  // What it registers is read once it runs: its tools are named by
  // pattern. The service's own tools are the owner's to set.
  if (args.toolAccess !== undefined && definition.registers.kind === "none") {
    throw invalid(
      "tool_access is for the tools of what the service registers, and this one registers nothing: leave it out.",
    )
  }

  const proposedAccess = proposeToolAccess(args.toolAccess, {
    label: "The service",
  })

  if (
    auth &&
    !given.has(auth.env) &&
    !definition.env.some(
      (entry) => entry.name === auth.env && entry.generated !== undefined,
    )
  ) {
    throw invalid(
      `The ${definition.registers.kind === "mcp" ? "MCP server" : "endpoint"} sends ${auth.env}'s secret in ${auth.header}: name it in env_secrets.`,
    )
  }

  return {
    name: named.name,
    description: named.description,
    definition,
    ...(args.definition
      ? {
          instanceOf: {
            definitionId: args.definition.id,
            name: args.definition.name,
            basis: args.definition.basis,
            instances: args.definition.instances,
          },
        }
      : {}),
    host: { id: host.id, name: host.name, address },
    publish,
    env,
    ...(folders.folders.length > 0 ? { folders } : {}),
    newSecret,
    ...(newSecretGenerate ? { newSecretGenerate } : {}),
    note,
    ...(proposedAccess ? { proposedAccess } : {}),
  }
}

/** The definition as the owner reads it: every field, in order. */
/** The service's own tools, as the request names them. */
function ownTools(definition: ServiceDefinition): string {
  return `status, logs, start, stop, restart${definition.files ? ", put_file, get_file" : ""}`
}

function definitionText(definition: ServiceDefinition): string {
  return JSON.stringify(definition, null, 2)
}

/** What the owner reads on the request's page: all of it. */
export function describeServiceAsk(ask: ServiceChangeAsk): {
  title: string
  lines: string[]
  warning: string | null
  full: ShownText[]
} {
  const { definition, publish } = ask
  const registers = definition.registers
  const lines = [
    `Runs on your SSH server ${ask.host.name} (${ask.host.address}), with the Docker or Podman there`,
    `Image: ${definition.image}`,
    definition.source
      ? `Updates from: ${definition.source}, when you update it on its page`
      : "Updates: by hand only (it names no image to update from)",
    publish.ports.length > 0
      ? `Published on ${publish.address}: ${publish.ports.map((port) => (port.host === undefined ? `a free port PCP picks when it starts → ${port.container}` : `${port.host} → ${port.container}`)).join(", ")}${publish.address === "0.0.0.0" || publish.address === "::" ? " (every address of the SSH server: anything on its network reaches it)" : isLoopback(publish.address) ? " (the SSH server's own loopback: PCP reaches it through the SSH connection)" : " (that address of the SSH server: anything that reaches it reaches the service)"}`
      : "Publishes no port",
    ...ask.env.map((entry) => {
      const declared = definition.env.find((each) => each.name === entry.name)
      const fixed = declared?.value

      return entry.secret === null
        ? `Variable ${entry.name}: ${declared?.pcp !== undefined ? `${declared.pcp === "address" ? "PCP's own address" : "an API token of its own, which PCP makes and nobody sees"}, for what runs in it to use PCP; only if you give it access below, else not set` : declared?.generated !== undefined ? "a random value PCP makes when it launches and keeps itself; nobody types, chooses or sees it" : fixed !== undefined ? `its fixed value, ${fixed}` : "not set"}`
        : entry.secretId
          ? `Variable ${entry.name}: your secret "${entry.secret}"`
          : ask.newSecretGenerate
            ? `Variable ${entry.name}: a new secret, saved as "${entry.secret}", which the assistant proposes PCP makes (${describeRecipe(ask.newSecretGenerate)}); you can type one instead`
            : `Variable ${entry.name}: a new secret, saved as "${entry.secret}", which you enter here when you agree`
    }),
    definition.volumes.length > 0
      ? `Named volumes of its own: ${definition.volumes.map((volume) => `${volume.name} at ${volume.path}`).join(", ")}`
      : "No volumes: it keeps nothing when its container is made again",
    ...(ask.folders
      ? [
          `Folders of ${ask.host.name} it is given: ${foldersWords(ask.folders)}`,
          ...foldersExplained(ask.folders, ask.host.name),
        ]
      : []),
    ...(definition.files
      ? [
          `Files folder: ${definition.files.path}, in its volume ${definition.files.volume}: its put_file copies a file an assistant has into it, and get_file copies one out`,
        ]
      : []),
    ...(definition.args.length > 0
      ? [`Arguments: ${definition.args.join(" ")}`]
      : []),
    definition.health.kind === "http"
      ? `Health check: GET ${definition.health.path} on port ${definition.health.port}`
      : "No health check",
    registers.kind === "openapi"
      ? `PCP adds an API endpoint from ${registers.specPath} on port ${registers.port}${registers.auth ? `, sending ${registers.auth.env}'s secret in ${registers.auth.header}` : ""}`
      : registers.kind === "mcp"
        ? `PCP adds an MCP server at ${registers.path} on port ${registers.port}${registers.auth ? `, sending ${registers.auth.env}'s secret in ${registers.auth.header}` : ""}`
        : "PCP adds no server for it",
    ...(definition.signin
      ? [
          `It signs in to an account of yours: on PCP's sign-in page, PCP calls its ${definition.signin.start.tool} for the provider's address and its ${definition.signin.finish.tool} with the code you paste (as ${definition.signin.finish.argument}), whatever their tiers, on your own action only; it reads ${definition.signin.status.tool} by itself, for any token, only while that tool's tier is Read (its tiers are known once its tools are read). An assistant only gets the link to that page`,
        ]
      : []),
    ...(ask.instanceOf
      ? [
          `Another service of ${ask.instanceOf.name}, beside ${ask.instanceOf.instances.join(", ") || "(none)"}: it shares their definition, so a change to it changes every one of them`,
        ]
      : []),
    ask.proposedAccess
      ? `Its tools (${ownTools(definition)}) and what it adds ask you first, for every token, as a new server's do, except where you set a level below for what it adds`
      : `Its tools (${ownTools(definition)}) and what it adds ask you first, for every token, as a new server's do`,
    ...(ask.note
      ? [
          `Your note on it, which every assistant that sees it reads as yours:\n${ask.note}`,
        ]
      : []),
  ]
  const secrets = ask.env.filter((entry) => entry.secret !== null)

  return {
    title: `Launch the service ${ask.name} on ${ask.host.name}?`,
    lines,
    warning: `PCP will pull ${definition.image} and run it on ${ask.host.name}${secrets.length > 0 ? `, handing it ${secrets.map((entry) => `"${entry.secret}"`).join(" and ")}` : ""}${ask.folders ? `, with ${ask.folders.folders.map((entry) => entry.folder).join(" and ")} of that machine` : ""}. Only agree if you trust the image.`,
    full: [{ label: "Its definition", text: definitionText(definition) }],
  }
}

export type ServiceLauncher = (
  ctx: VaultContext,
  input: ServiceLaunchInput,
) => Promise<{
  id: string
  registeredId: string | null
  message: string
}>

/**
 * What the owner's yes gives the token that asked, once what it proposed
 * runs: a token scoped to chosen servers reaches the service and what it
 * registered, and the levels and tiers the owner left on the page are
 * written for it (or kept to apply to the tools first read). Also what a
 * kept failed service applies when it is launched again.
 */
export async function settleLaunch(
  ctx: VaultContext,
  {
    tokenId,
    serviceId,
    registeredId,
    access,
  }: {
    tokenId: string
    serviceId: string
    registeredId: string | null
    access: AccessRule[]
  },
): Promise<string> {
  for (const serverId of [serviceId, registeredId]) {
    if (serverId) {
      await addToReach(ctx, tokenId, { serverId })
    }
  }

  return registeredId
    ? await settleChosenAccess(ctx, {
        serverId: registeredId,
        tokenId,
        rules: access,
      })
    : ""
}

/**
 * The owner said yes: launches exactly what they were shown, with the
 * secret they typed in (saved under the name shown, and kept when the
 * launch fails, which the error says), and gives the token that asked what
 * it launched.
 */
export async function applyServiceChange(
  ctx: VaultContext,
  ask: ServiceChangeAsk,
  {
    tokenId,
    secretValue,
    launch,
    access = [],
    pcpAccess,
    made,
  }: {
    tokenId: string
    secretValue?: string
    launch: ServiceLauncher
    /** The levels and tiers the owner left on the page, for what it registers. */
    access?: AccessRule[]
    /** The access to PCP the owner gives it, their password confirmed. */
    pcpAccess?: PcpAccessChoice
    /** Filled in with what this launch made: the service, what it registered. */
    made?: { ids: string[] }
  },
): Promise<string> {
  if (
    ask.instanceOf &&
    (await definitionBasis(ctx, ask.instanceOf.definitionId)) !==
      ask.instanceOf.basis
  ) {
    throw new PcpError(
      "state",
      `${ask.instanceOf.name} has changed since this was asked (or is gone), so nothing was launched. The assistant can ask again.`,
    )
  }

  let saved: { id: string; name: string } | null = null
  const env: Record<string, string> = {}

  for (const entry of ask.env) {
    if (entry.secret === null) {
      continue
    }

    let id = entry.secretId

    if (!id && entry.secret === ask.newSecret) {
      if (secretValue && !saved) {
        saved = await createSecretNamedAfter(ctx, {
          base: entry.secret,
          value: secretValue,
          description: `${entry.name} of the service ${ask.name}.`,
        })
      }

      id =
        saved?.id ??
        (
          await resolveSecretRef(ctx, entry.secret, {
            kind: "service_env",
            consumer: { id: null, name: ask.name },
            scope: "ask",
          })
        )?.id ??
        null
    }

    if (!id) {
      throw invalid(`Enter the value of the secret "${entry.secret}".`)
    }

    env[entry.name] = id
  }

  let launched: Awaited<ReturnType<ServiceLauncher>>

  try {
    launched = await launch(ctx, {
      name: ask.name,
      description: ask.description,
      hostId: ask.host.id,
      ...(ask.instanceOf
        ? { definitionId: ask.instanceOf.definitionId }
        : { definition: ask.definition }),
      publish: ask.publish,
      env,
      ...(ask.folders ? { folders: ask.folders } : {}),
      ...(pcpAccess ? { pcpAccess } : {}),
      note: ask.note,
    })
  } catch (error) {
    // What the owner typed stays theirs: said so, never dropped unseen.
    // A service PCP kept is bound to it: its page, last in the error, is
    // where they go on.
    if (error instanceof KeptFailedLaunch) {
      // What the owner chose for the token goes with the service PCP kept,
      // and is applied once it is launched again.
      await keepLaunchCarry(ctx, error.serviceId, { tokenId, access }).catch(
        () => {},
      )
    }

    if (saved && !(error instanceof KeptFailedLaunch)) {
      let why: string

      if (isPcpError(error)) {
        why = error.message
      } else {
        const { reference, reason, message } = internalFault(error)
        console.error("[services] launching a proposed service failed", {
          reference,
          reason,
          error,
        })
        why = message
      }

      throw new PcpError(
        isPcpError(error) ? error.code : "upstream",
        `${why}\nThe new secret is kept in PCP as "${saved.name}": an assistant that asks again can name it, and you can choose it when you launch the service yourself, or delete it on the Secrets page.`,
      )
    }

    throw error
  }

  made?.ids.push(
    launched.id,
    ...(launched.registeredId ? [launched.registeredId] : []),
  )

  if (ask.note) {
    // launchService sets it; this keeps it when a stand-in launched.
    await setPersonalNote(ctx, "server", launched.id, ask.note).catch(() => {})
  }

  const levels = await settleLaunch(ctx, {
    tokenId,
    serviceId: launched.id,
    registeredId: launched.registeredId,
    access,
  })
  const service = await getServer(ctx, launched.id)
  const registered = launched.registeredId
    ? await getServer(ctx, launched.registeredId).catch(() => null)
    : null
  const keptAs = saved
    ? ` The new secret is saved in PCP as "${saved.name}".`
    : ""

  return `${launched.message} The service is "${service.slug}" (status, logs, start, stop, restart${service.tools.some((tool) => tool.name === "put_file") ? ", put_file, get_file" : ""})${registered ? `, and what it serves is "${registered.slug}" with ${registered.tools.length} tool${registered.tools.length === 1 ? "" : "s"}` : ""}. ${levels ? `${levels} The service's own tools ask the owner the first time they are used` : "Its tools ask the owner the first time they are used"}; search finds them.${keptAs}`
}
