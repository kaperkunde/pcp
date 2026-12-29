import { z } from "zod"

import { createApiToken, deleteApiToken, revokeApiToken } from "../api-tokens"
import type { VaultContext } from "../context"
import { db } from "../db"
import { siblingInstances } from "../definition-rows"
import { invalid } from "../errors"
import { sealedLevelName } from "../level-names"
import { deleteManagedSecret } from "../secrets"
import { isDeviceKind, isLogKind, isSupportKind, isVoiceKind } from "../servers"
import { TOKEN_NAME_SELECT, tokenName } from "../token-names"
import { accessKey, loadToolAccess } from "../tool-access"
import { loadToolTiers } from "../tool-tiers"
import { TOOL_NAME_SELECT, toolName } from "../tool-rows"
import {
  parseServiceDefinition,
  pcpEnv,
  type ServiceDefinition,
  type ServiceEnvBindings,
} from "./definition"
import { newGeneratedSecret } from "./generated"
import { MAX_PCP_ADDRESS_CHARS } from "./limits"
import type { LoadedService } from "./services"

/**
 * A service's own access to PCP: what runs in it (an agent's sessions) uses
 * PCP as an assistant of its own. Its definition names two variables
 * (`pcp`): PCP's MCP address and a token. The token is an API token PCP
 * makes for that service alone, with a name of its own, so the owner sees
 * it, sets its levels and revokes it as any assistant's. Its value is a
 * managed `generated` secret bound to the variable (generated.ts): never
 * shown, never copied by hand, and it reaches the container as every secret
 * does.
 *
 * Only the owner gives it, and with their password or Touch ID, as every
 * new token: whatever hands a PcpAccessChoice in (the launch form, a
 * service's page, the page of a request) has confirmed them first
 * (confirmOwner). An assistant proposes that a service gets access, never
 * what its token reaches, and never sees it.
 *
 * What the owner starts from: every server, reading tools allowed and
 * everything else at ask. The voice tools (speak, listen, ask) are PCP's
 * own, which every token has.
 */

/** What a service keeps of its access, sealed with its own values. */
export type PcpAccess = {
  tokenId: string
  /** The managed secret that holds the token. */
  secretId: string
  /** PCP's MCP address, as the owner approved it. */
  url: string
}

export function readPcpAccess(json: string | undefined): PcpAccess | null {
  try {
    const value = JSON.parse(json || "null") as Partial<PcpAccess> | null

    return typeof value?.tokenId === "string" &&
      typeof value.secretId === "string" &&
      typeof value.url === "string"
      ? { tokenId: value.tokenId, secretId: value.secretId, url: value.url }
      : null
  } catch {
    return null
  }
}

export function sealedPcpAccess(access: PcpAccess | null): string {
  return access ? JSON.stringify(access) : ""
}

const flag = z.boolean().default(false)

const ChoiceSchema = z.strictObject({
  url: z.string().trim().max(MAX_PCP_ADDRESS_CHARS),
  /** The token's name; empty: named after the service. */
  name: z.string().trim().max(80).default(""),
  allowAllServers: z.boolean(),
  serverIds: z.array(z.string()).max(1000).default([]),
  /** The reading tools of those servers run without asking. */
  readAllowed: z.boolean(),
  keepMemories: flag,
  webFetch: flag,
  runCode: flag,
  shareFiles: flag,
  manageEndpoints: flag,
  manageWrappers: flag,
  builtinTools: z.array(z.string()).max(10).default([]),
})

/** The owner's choices for a service's token, given with their password. */
export type PcpAccessChoice = z.output<typeof ChoiceSchema>

export function checkPcpAccess(value: unknown): PcpAccessChoice {
  const parsed = ChoiceSchema.safeParse(value)

  if (!parsed.success) {
    throw invalid("The service's access to PCP is not filled in right.")
  }

  let url: URL | null = null

  try {
    url = new URL(parsed.data.url)
  } catch {
    // Said below.
  }

  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw invalid(
      "PCP's address is the one its assistants connect to, like https://pcp.example.com/mcp.",
    )
  }

  if (
    !parsed.data.allowAllServers &&
    parsed.data.serverIds.length === 0 &&
    !parsed.data.builtinTools.includes("web_search")
  ) {
    throw invalid("Pick at least one server, or let it reach every server.")
  }

  return { ...parsed.data, url: url.href }
}

/** The name a service's token gets when the owner gives none. */
export function pcpTokenName(service: string): string {
  return `${service.slice(0, 70)} sessions`
}

/** The service's name without what its own server adds to it. */
export function serviceShortName(loaded: LoadedService): string {
  return loaded.server.name.replace(/ service$/, "")
}

/**
 * Makes the token with its levels, and the secret that holds it. Nothing is
 * left when a part fails. The caller binds the secret, and drops both
 * (dropPcpAccess) when the service does not come up with them.
 */
export async function makePcpAccess(
  ctx: VaultContext,
  {
    service,
    variable,
    choice,
  }: { service: string; variable: string; choice: PcpAccessChoice },
): Promise<PcpAccess> {
  const { url, name, readAllowed, ...reach } = choice
  const { id: tokenId, token } = await createApiToken(ctx, {
    ...reach,
    name: name || pcpTokenName(service),
  })

  try {
    if (readAllowed) {
      await allowReading(ctx, tokenId, choice)
    }

    const secretId = await newGeneratedSecret(ctx, {
      service,
      variable,
      value: token,
    })

    return { tokenId, secretId, url }
  } catch (error) {
    await deleteApiToken(ctx, tokenId).catch(() => {})
    throw error
  }
}

/** Takes back what makePcpAccess made for a service that did not come up. */
export async function dropPcpAccess(
  ctx: VaultContext,
  access: PcpAccess | null,
): Promise<void> {
  if (access) {
    await deleteApiToken(ctx, access.tokenId).catch(() => {})
    await deleteManagedSecret(ctx, access.secretId).catch(() => {})
  }
}

/** Ends a service's token; one the owner deleted since is gone already. */
export async function revokePcpAccess(
  ctx: VaultContext,
  access: PcpAccess | null,
): Promise<void> {
  if (
    access &&
    (await db().apiToken.count({
      where: { id: access.tokenId, vaultId: ctx.vaultId },
    })) > 0
  ) {
    await revokeApiToken(ctx, access.tokenId)
  }
}

/**
 * "Allowed" as the token's own level for every Read tool of the servers it
 * reaches now. A tool with a level for all tokens keeps that one, and the
 * servers of PCP's own (its log, reports, voice, a phone's tools) theirs.
 */
async function allowReading(
  ctx: VaultContext,
  tokenId: string,
  { allowAllServers, serverIds }: PcpAccessChoice,
): Promise<void> {
  const rows = await db().mcpServer.findMany({
    where: {
      vaultId: ctx.vaultId,
      ...(allowAllServers ? {} : { id: { in: serverIds } }),
    },
    select: { id: true, kind: true, tools: { select: TOOL_NAME_SELECT } },
  })
  const servers = rows
    .filter(
      ({ kind }) =>
        !isLogKind(kind) &&
        !isSupportKind(kind) &&
        !isVoiceKind(kind) &&
        !isDeviceKind(kind),
    )
    .map(({ id, tools }) => ({
      id,
      tools: tools.map((tool) => ({ name: toolName(ctx, tool) })),
    }))
  const [tiers, { shared }] = await Promise.all([
    loadToolTiers(ctx, servers),
    loadToolAccess(ctx, tokenId),
  ])
  const data = servers.flatMap(({ id: serverId, tools }) =>
    tools.flatMap(({ name }) => {
      const key = accessKey(serverId, name)

      if (tiers.get(key)?.tier !== "read" || shared.has(key)) {
        return []
      }

      const level = sealedLevelName(
        ctx,
        "api_token_tool_access",
        `${tokenId}:${serverId}`,
        serverId,
        name,
      )

      return [
        {
          tokenId,
          serverId,
          toolName: level.key,
          sealed: level.sealed,
          access: "allowed",
        },
      ]
    }),
  )

  if (data.length > 0) {
    await db().apiTokenToolAccess.createMany({ data })
  }
}

// ---- The two variables --------------------------------------------------------

/** What a service that does not say uses, unless the owner names others. */
export const DEFAULT_PCP_ENV = {
  address: "PCP_MCP_URL",
  token: "PCP_MCP_TOKEN",
} as const

export type PcpVariables = { address: string; token: string }

/**
 * The definition with these two variables as PCP's: the ones it names
 * already, or others, added or taken over from the secret and typed value
 * the owner gave them by hand. Its other services share the definition, so
 * one they may have filled in by hand is not taken over from under them.
 */
export async function definitionWithPcp(
  loaded: LoadedService,
  variables: PcpVariables,
): Promise<ServiceDefinition> {
  const { definition } = loaded
  const now = pcpEnv(definition)

  if (now?.address === variables.address && now.token === variables.token) {
    return definition
  }

  const uses = new Map<string, "address" | "token">([
    [variables.address, "address"],
    [variables.token, "token"],
  ])
  const taken = definition.env.filter(
    (entry) => entry.pcp === undefined && uses.has(entry.name),
  )

  if (
    taken.length > 0 &&
    (await siblingInstances(loaded.ctx, loaded.server.id)).some(
      (sibling) => sibling.kind === "service",
    )
  ) {
    throw invalid(
      `${loaded.server.name} shares its definition with another service, which may use ${taken.map((entry) => entry.name).join(" and ")} as it is now: take those out of its variables first, or detach it.`,
    )
  }

  return parseServiceDefinition({
    ...definition,
    env: [
      ...definition.env.filter(
        (entry) => entry.pcp === undefined && !uses.has(entry.name),
      ),
      ...[...uses].map(([name, pcp]) => ({
        name,
        pcp,
        description:
          definition.env.find((entry) => entry.name === name)?.description ??
          "",
      })),
    ],
  })
}

/**
 * The two variables take what PCP fills in and nothing else: no secret of
 * the owner's and none an assistant names. `was` is what they take now.
 */
export function checkPcpBindings(
  definition: ServiceDefinition,
  env: ServiceEnvBindings,
  was: ServiceEnvBindings = {},
): void {
  for (const entry of definition.env) {
    if (entry.pcp !== undefined && env[entry.name] !== was[entry.name]) {
      throw invalid(
        `${entry.name} is how the service reaches PCP: PCP fills it in once the owner gives the service access, so no secret is chosen for it.`,
      )
    }
  }
}

/**
 * A definition that came to call its token's variable something else (an
 * edit, a linked repository's change): the token goes to that one from the
 * next remake on. `loaded` takes it in place.
 */
export async function followPcpVariable(loaded: LoadedService): Promise<void> {
  const variables = pcpEnv(loaded.definition)
  const { access } = loaded

  if (
    !access ||
    !variables ||
    loaded.env[variables.token] === access.secretId
  ) {
    return
  }

  loaded.env = {
    ...Object.fromEntries(
      Object.entries(loaded.env).filter(([, id]) => id !== access.secretId),
    ),
    [variables.token]: access.secretId,
  }
  await db().serviceSpec.update({
    where: { serverId: loaded.server.id },
    data: { env: JSON.stringify(loaded.env) },
  })
}

/**
 * What a permission request offers the owner to give beside their yes: a
 * service to launch whose definition names the two variables (optional), or
 * a service there is that is to get access (`required`: the request is
 * nothing else). They choose what the token reaches and confirm it with
 * their password; what an assistant sends holds neither.
 */
export type PcpAccessOffer = {
  /** What the token is called unless the owner names it. */
  tokenName: string
  variables: PcpVariables
  required: boolean
}

// ---- What there is now --------------------------------------------------------

export type PcpAccessState = {
  /** The variables its definition names for PCP; null: it names none. */
  variables: PcpVariables | null
  /** The token it was given; null: none. */
  token: {
    id: string
    /** Null once it was deleted. */
    name: string | null
    /** Neither revoked, expired nor deleted. */
    live: boolean
  } | null
  url: string | null
}

export async function pcpAccessState(
  loaded: Pick<LoadedService, "ctx" | "definition" | "access">,
): Promise<PcpAccessState> {
  const { ctx, access } = loaded
  const row = access
    ? await db().apiToken.findFirst({
        where: { id: access.tokenId, vaultId: ctx.vaultId },
        select: { ...TOKEN_NAME_SELECT, revokedAt: true, expiresAt: true },
      })
    : null

  return {
    variables: pcpEnv(loaded.definition),
    token: access
      ? {
          id: access.tokenId,
          name: row ? tokenName(ctx, row) : null,
          live:
            row !== null &&
            row.revokedAt === null &&
            (row.expiresAt === null || row.expiresAt > new Date()),
        }
      : null,
    url: access?.url ?? null,
  }
}
