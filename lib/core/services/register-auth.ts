import type { VaultContext } from "../context"
import { sha256Hex } from "../crypto"
import { db } from "../db"
import { siblingInstances } from "../definition-rows"
import { invalid, PcpError } from "../errors"
import { canonicalJson } from "../permission-rules"
import { findServer, type OpenServer, writeServer } from "../server-meta"
import { checkMcpHeader, type McpCredential, mcpCredentialOf } from "../servers"
import { sendsSameHeader, snapshot } from "./beside"
import type { ServiceChange } from "./changes"
import {
  generatedEnv,
  type ServiceDefinition,
  type ServiceRegisterAuth,
} from "./definition"
import { publicationFollower } from "./publication"
import {
  loadService,
  type LoadedService,
  type ServiceAccess,
  writeServiceDefinition,
} from "./services"

/**
 * The secret header the MCP server a service registered is called with
 * (`registers.auth`), added or changed on a service that is there: as the
 * owner sets it on the service's page, or agrees to it (changes.ts). The
 * header is kept only once the server's tools were read with it.
 *
 * Where nothing the container is made from changes, the container is left
 * alone (`headerOnly`): the tools are read with the new header first, and
 * then the definition and the server's credential are written together.
 * Otherwise the remake sets it (services.ts followRegisteredAuth), and is
 * taken back when the tools cannot be read.
 */

/** A header a change gives the MCP server, and what it sent when asked. */
export type RegisterAuthChange = {
  to: ServiceRegisterAuth
  /** credentialBasis of what it sent. */
  was: string
}

export const DEFAULT_AUTH_HEADER = "Authorization"
export const DEFAULT_AUTH_TEMPLATE = "Bearer {{secret}}"

function credentialBasis(server: McpCredential): string {
  return sha256Hex(canonicalJson(mcpCredentialOf(server)))
}

/** The definition with that header; refused where there is no such server. */
export function withRegisterAuth(
  definition: ServiceDefinition,
  auth: { env: string; header?: string; template?: string },
  name: string,
): ServiceDefinition {
  const { registers } = definition

  if (registers.kind !== "mcp") {
    throw invalid(
      registers.kind === "openapi"
        ? `${name} registered an API endpoint, which keeps the header it was added with: only an MCP server's can be changed here.`
        : `${name} registered no MCP server, so there is nothing to send a header to.`,
    )
  }

  return {
    ...definition,
    registers: {
      ...registers,
      auth: {
        env: auth.env,
        header: auth.header?.trim() || DEFAULT_AUTH_HEADER,
        template: auth.template?.trim() || DEFAULT_AUTH_TEMPLATE,
      },
    },
  }
}

/**
 * The change of header, checked: null when the definition names it and the
 * server sends it already. `definition` and `env` are the service's after
 * the change.
 */
export async function planRegisterAuth(
  ctx: VaultContext,
  loaded: LoadedService,
  definition: ServiceDefinition,
  env: ServiceChange["env"],
  registered: OpenServer | null,
): Promise<RegisterAuthChange | null> {
  const { name } = loaded.server
  const to =
    definition.registers.kind === "mcp" ? definition.registers.auth : undefined

  if (!to) {
    return null
  }

  if (!registered) {
    throw new PcpError(
      "state",
      `The MCP server ${name} registered is no longer in PCP, so there is nothing to send a header to.`,
    )
  }

  if (registered.authType !== "none" && registered.authType !== "header") {
    throw new PcpError(
      "state",
      `The MCP server ${name} registered signs in another way, which the owner set on its page: a header is not put in its place.`,
    )
  }

  if (definition.env.find((entry) => entry.name === to.env)?.plain) {
    throw invalid(
      `${to.env} takes a typed value, which is no secret: name a variable that takes a secret.`,
    )
  }

  await checkMcpHeader(ctx, registered, {
    headerName: to.header,
    valueTemplate: to.template,
  })

  const before =
    loaded.definition.registers.kind === "mcp"
      ? loaded.definition.registers.auth
      : undefined

  if (canonicalJson(before ?? null) !== canonicalJson(to)) {
    await requireSiblingsHaveIt(ctx, loaded, definition, to)
  } else if (sendsSameHeader({ ...loaded, definition, env }, registered)) {
    return null
  }

  return { to, was: credentialBasis(registered) }
}

/** Every other service of the definition needs a secret to send, too. */
async function requireSiblingsHaveIt(
  ctx: VaultContext,
  loaded: LoadedService,
  definition: ServiceDefinition,
  { env }: ServiceRegisterAuth,
): Promise<void> {
  if (generatedEnv(definition).some((entry) => entry.name === env)) {
    return
  }

  for (const sibling of await siblingInstances(ctx, loaded.server.id)) {
    if (
      sibling.kind === "service" &&
      !(await loadService(ctx, sibling.id)).env[env]
    ) {
      throw invalid(
        `${loaded.server.name} shares its definition with ${sibling.name}, which has no secret for ${env} to send: give it one first.`,
      )
    }
  }
}

/** Whether a change gives the container nothing it does not have already. */
export function headerOnly(
  loaded: LoadedService,
  change: Omit<ServiceChange, "basis">,
): boolean {
  const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b)

  return (
    change.auth !== undefined &&
    change.env[change.auth.to.env] !== undefined &&
    !change.definition &&
    !change.folders &&
    same(change.publish, loaded.ask) &&
    same(change.env, loaded.env) &&
    same(change.values, loaded.values)
  )
}

/** Refuses a header-only change PCP cannot try, as nothing answers. */
export function requireRunning(loaded: LoadedService): void {
  if (loaded.intent === "stopped") {
    throw new PcpError(
      "state",
      `${loaded.server.name} is stopped, so PCP cannot try the header: start it first.`,
    )
  }
}

/** The MCP server a change of header is for, as the owner was shown it. */
export async function requireSentAsShown(
  loaded: LoadedService,
  { was }: RegisterAuthChange,
): Promise<OpenServer> {
  const id = loaded.spec.registeredId
  const registered = id ? await findServer(loaded.ctx, { id }) : null

  if (!registered || credentialBasis(registered) !== was) {
    throw new PcpError(
      "state",
      `What the MCP server of ${loaded.server.name} is sent changed since this was asked, so nothing was changed. Ask again.`,
    )
  }

  return registered
}

/**
 * Gives the MCP server its header with the container left alone: `read`
 * reads the tools with it, storing nothing, and throws when that does not
 * work; then everything is written at once, if the service is still as it was.
 */
export async function giveHeader(
  loaded: LoadedService,
  auth: RegisterAuthChange,
  { identityOf }: Pick<ServiceAccess, "identityOf">,
  read: (server: OpenServer) => Promise<void>,
): Promise<void> {
  const { ctx } = loaded
  const { id, name } = loaded.server
  const { to } = auth
  requireRunning(loaded)

  const asItWas = await snapshot(id)
  const registered = await requireSentAsShown(loaded, auth)
  const { headerName, template } = await checkMcpHeader(ctx, registered, {
    headerName: to.header,
    valueTemplate: to.template,
  })
  const credential: McpCredential = {
    authType: "header",
    authHeaderName: headerName,
    authValueTemplate: template,
    authSecretId: loaded.env[to.env]!,
  }

  try {
    await read({ ...registered, ...credential })
  } catch (error) {
    throw new PcpError(
      "upstream",
      `Nothing was changed: PCP could not read the tools of ${name}'s MCP server with ${to.env}'s secret in ${to.header}. ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const definition = withRegisterAuth(loaded.definition, to, name)
  const follow = await publicationFollower(
    { ...loaded, definition },
    identityOf!,
  )

  await writeServiceDefinition(ctx, id, definition, (data) =>
    db().$transaction(async (tx) => {
      const now = await findServer(ctx, { id: registered.id }, tx)

      if (
        (await snapshot(id, tx)) !== asItWas ||
        !now ||
        credentialBasis(now) !== auth.was
      ) {
        throw new PcpError(
          "state",
          `${name} was stopped or changed meanwhile, so nothing was changed.`,
        )
      }

      await tx.serviceSpec.update({ where: { serverId: id }, data })
      await writeServer(
        ctx,
        registered.id,
        {
          ...credential,
          // Another credential can mean other tools: they are read again.
          status: "unknown",
          statusMessage: "",
          lastSyncedAt: null,
        },
        tx,
      )
      await follow(tx)
    }),
  )
}
