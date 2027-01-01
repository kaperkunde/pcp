import { readTokenClient, sealedTokenClient } from "./token-client"
import type { Prisma } from "@/lib/generated/prisma/client"

import {
  chosenProfile,
  parseClientSeen,
  type ClientSeenRecord,
} from "./clients/detect"
import { isClientProfileId, type ClientProfileId } from "./clients/profiles"
import type { VaultContext } from "./context"
import { newHkdfParams, randomSecret } from "./crypto"
import { db } from "./db"
import { SERVER_META_SELECT, serverName } from "./server-meta"
import { invalid, notFound, PcpError } from "./errors"
import { newId } from "./ids"
import { newTokenInstructions, openInstructions } from "./instructions"
import { createCredentialGrant, unlockWithCredential } from "./keys"
import { sealedTokenName, tokenName } from "./token-names"
import { parseBuiltinTools, storeBuiltinTools } from "./program-tools"
import { settleReach } from "./token-group-rows"
import { endTokenChannels } from "./voice/channel"
import { cancelDeviceCalls } from "./voice/link"

/**
 * API tokens: what an MCP client presents to /mcp as a bearer token. Each
 * one wraps its own copy of the data key (an `api_token` grant), so the
 * gateway can decrypt the secrets a call needs — and only while it holds
 * the token. Revoking a token deletes that copy.
 *
 * A token can also be made by an assistant signing in with OAuth
 * (lib/core/oauth-server/): it has no pcp_ value and an empty grant, and the
 * key travels in its OAuth credentials instead, each with a grant of its
 * own. Everything else (levels, memories, the request log) is the token's,
 * as for any other; revoking or deleting it removes those credentials too.
 */

export const TOKEN_PREFIX = "pcp_"
const DISPLAY_PREFIX_LENGTH = 12
const TOUCH_INTERVAL_MS = 5 * 60 * 1000

export type ApiTokenSummary = {
  id: string
  name: string
  prefix: string
  allowAllServers: boolean
  /** May read and change the API endpoints it set up (update_endpoint). */
  manageEndpoints: boolean
  /** May keep memories (the gateway's memory tool). */
  keepMemories: boolean
  /** May fetch web pages (the gateway's web_fetch tool). */
  webFetch: boolean
  /** May run programs that call its tools (the gateway's run_code tool). */
  runCode: boolean
  /** May propose wrappers (create_wrapper and its kin). */
  manageWrappers: boolean
  /** May move files to and from its own computer by link (share_result). */
  shareFiles: boolean
  /** "Search the web": ["web_search"] when on, else none (program-tools.ts). */
  builtinTools: string[]
  servers: Array<{ id: string; name: string }>
  expiresAt: Date | null
  revokedAt: Date | null
  createdAt: Date
  lastUsedAt: Date | null
  /** Requests from this token still waiting for the owner's answer. */
  openPermissions: number
  /** The assistant it was made for by signing in with OAuth, if it was. */
  oauthClient: { id: string; name: string } | null
  /** The owner's choice of client profile; null: detected per request. */
  clientProfile: ClientProfileId | null
  /** The client last seen using it, as detected (clients/detect.ts). */
  clientSeen: ClientSeenRecord | null
  /** The owner's phone, signed in with the voice app (lib/core/voice/). */
  voiceDevice: boolean
  /** PCP may hand this phone the voice provider's key ("Share voice keys"). */
  voiceKeys: boolean
  /** The owner trusts this phone's knocks (voice/knock-trust.ts). */
  knocks: boolean
  /** The server with this phone's own tools, once it announced itself. */
  deviceServerId: string | null
  /** A group of tokens (token-groups.ts), not a token. */
  isGroup: boolean
  /** The group it shares permissions with; null for none. */
  groupId: string | null
}

export type TokenInput = {
  name: string
  allowAllServers: boolean
  serverIds?: string[]
  /** Left alone on an update when undefined. */
  manageEndpoints?: boolean
  /** Left alone on an update when undefined. */
  keepMemories?: boolean
  /** Left alone on an update when undefined. */
  webFetch?: boolean
  /** Left alone on an update when undefined. */
  runCode?: boolean
  /** Left alone on an update when undefined. */
  manageWrappers?: boolean
  /** Left alone on an update when undefined. */
  shareFiles?: boolean
  /**
   * "Search the web": ["web_search"] when on (program-tools.ts; any other
   * name is dropped). A token that reaches no server needs it. Left alone
   * on an update when undefined.
   */
  builtinTools?: string[]
  /**
   * The client profile the owner chose (clients/profiles.ts); null detects
   * it per request. Left alone on an update when undefined.
   */
  clientProfile?: ClientProfileId | null
  expiresAt?: Date | null
}

export type ResolvedToken = {
  ctx: VaultContext
  tokenId: string
  tokenName: string
  /** null: every server in the vault. */
  serverIds: string[] | null
  /** The skills it sees (lib/core/skills.ts); null: every skill in the vault. */
  skillIds: string[] | null
  /** May read and change the endpoints it set up (get_endpoint, update_endpoint). */
  manageEndpoints: boolean
  /** May keep memories: its own, and the shared ones (memory). */
  keepMemories: boolean
  /** May fetch web pages, as its site and method levels say (web_fetch). */
  webFetch: boolean
  /** May run programs whose calls follow its tool levels (run_code). */
  runCode: boolean
  /** May read wrappers and propose new ones and changes (get_wrapper, …). */
  manageWrappers: boolean
  /**
   * May move files to and from its own computer by link (share_result,
   * receive_file), and ask the owner to upload files (create_upload_link,
   * check_upload).
   */
  shareFiles: boolean
  /** "Search the web": ["web_search"] when on, else none. */
  builtinTools: string[]
  /**
   * The owner's instructions for the assistant (lib/core/instructions.ts),
   * decrypted: given at the start of every conversation. Null for none.
   */
  instructions: string | null
  /** The owner's choice of client profile; null: detected per request. */
  clientProfile: ClientProfileId | null
  /** The name the client gave when it signed in with OAuth, if it did. */
  oauthClientName: string | null
  /** The client last seen using it (clients/detect.ts). */
  clientSeen: ClientSeenRecord | null
  /** The owner's phone (lib/core/voice/): refused at /mcp. */
  voiceDevice: boolean
  /** PCP may hand this phone the voice provider's key. */
  voiceKeys: boolean
}

function summaryInclude(now: Date) {
  return {
    servers: { include: { server: { select: SERVER_META_SELECT } } },
    _count: {
      select: {
        permissionRequests: {
          where: { status: "pending", expiresAt: { gt: now } },
        },
      },
    },
  } as const
}

type SummaryRow = {
  id: string
  plainName: string
  sealedName: Uint8Array | null
  prefix: string
  allowAllServers: boolean
  manageEndpoints: boolean
  keepMemories: boolean
  webFetch: boolean
  runCode: boolean
  manageWrappers: boolean
  shareFiles: boolean
  builtinTools: string
  expiresAt: Date | null
  revokedAt: Date | null
  createdAt: Date
  lastUsedAt: Date | null
  oauthClientId: string | null
  plainOauthClientName: string | null
  clientMeta: Uint8Array | null
  clientProfile: string | null
  plainClientSeen: string | null
  voiceDevice: boolean
  voiceKeys: boolean
  knockKey: Uint8Array | null
  deviceServerId: string | null
  isGroup: boolean
  groupId: string | null
  servers: Array<{ server: Parameters<typeof serverName>[1] }>
  _count: { permissionRequests: number }
}

function toSummary(ctx: VaultContext, row: SummaryRow): ApiTokenSummary {
  const client = readTokenClient(ctx, row)

  return {
    id: row.id,
    name: tokenName(ctx, row),
    prefix: row.prefix,
    allowAllServers: row.allowAllServers,
    manageEndpoints: row.manageEndpoints,
    keepMemories: row.keepMemories,
    webFetch: row.webFetch,
    runCode: row.runCode,
    manageWrappers: row.manageWrappers,
    shareFiles: row.shareFiles,
    builtinTools: parseBuiltinTools(row.builtinTools),
    servers: row.servers.map((link) => ({
      id: link.server.id,
      name: serverName(ctx, link.server),
    })),
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    openPermissions: row._count.permissionRequests,
    oauthClient: row.oauthClientId
      ? { id: row.oauthClientId, name: client.oauthClientName ?? "" }
      : null,
    clientProfile: chosenProfile(row.clientProfile),
    clientSeen: parseClientSeen(client.clientSeen),
    voiceDevice: row.voiceDevice,
    voiceKeys: row.voiceKeys,
    knocks: row.knockKey !== null,
    deviceServerId: row.deviceServerId,
    isGroup: row.isGroup,
    groupId: row.groupId,
  }
}

/** Every token; groups of tokens are listTokenGroups' (token-groups.ts). */
export async function listApiTokens(
  ctx: VaultContext,
): Promise<ApiTokenSummary[]> {
  const rows = await db().apiToken.findMany({
    where: { vaultId: ctx.vaultId, isGroup: false },
    include: summaryInclude(new Date()),
    orderBy: { createdAt: "desc" },
  })

  return rows.map((row) => toSummary(ctx, row))
}

export async function getApiToken(
  ctx: VaultContext,
  id: string,
): Promise<ApiTokenSummary> {
  const row = await db().apiToken.findFirst({
    where: { id, vaultId: ctx.vaultId },
    include: summaryInclude(new Date()),
  })

  if (!row) {
    throw notFound("That token")
  }

  return toSummary(ctx, row)
}

/** The token row, when it belongs to this vault. */
export async function requireToken(
  ctx: VaultContext,
  id: string,
  client: Prisma.TransactionClient | ReturnType<typeof db> = db(),
) {
  const token = await client.apiToken.findFirst({
    where: { id, vaultId: ctx.vaultId },
  })

  if (!token) {
    throw notFound("That token")
  }

  return token
}

/** A revoked token keeps its row as history; nothing about it changes. */
export async function requireLiveToken(
  ctx: VaultContext,
  id: string,
  client?: Prisma.TransactionClient,
) {
  const token = await requireToken(ctx, id, client)

  if (token.revokedAt) {
    throw new PcpError("state", "A revoked token cannot be changed.")
  }

  return token
}

/**
 * Whether an update's expiry (`undefined`: left as it is) brings back a
 * token whose expiry has passed. An expired token is refused but keeps its
 * copy of the key, so a new expiry, or none, makes it work again: that is a
 * lasting way into the vault, like a new token, and takes the owner rather
 * than a session (updateApiToken's `ownerConfirmed`).
 */
export function revivesToken(
  token: { expiresAt: Date | null },
  expiresAt: Date | null | undefined,
): boolean {
  return (
    expiresAt !== undefined &&
    token.expiresAt !== null &&
    token.expiresAt.getTime() <= Date.now()
  )
}

export const EXPIRED_TOKEN_NEEDS_OWNER =
  "This token has expired. Confirm it is you to give it a new expiry."

/** Checks a token's name, servers and expiry; returns them cleaned up. */
function checkedTokenName(input: string): string {
  const name = input.trim()

  if (!name) {
    throw invalid("Give the token a name so you can tell it apart later.")
  }

  if (name.length > 80) {
    throw invalid("Keep the token name under 80 characters.")
  }

  return name
}

async function validateTokenInput(
  ctx: VaultContext,
  input: TokenInput,
): Promise<{
  name: string
  serverIds: string[]
  builtinTools: string[] | undefined
}> {
  const name = checkedTokenName(input.name)
  const serverIds = input.allowAllServers ? [] : [...new Set(input.serverIds)]

  if (!input.allowAllServers) {
    // A token may reach no server when it searches the web: one that only
    // searches is a token (#164). The other boxes only add PCP's tools to
    // its programs, which is not a reason to make a token of its own.
    const searches = parseBuiltinTools(input.builtinTools ?? []).includes(
      "web_search",
    )

    if (serverIds.length === 0 && !searches) {
      throw invalid(
        "Pick at least one server, turn on Search the web, or allow all servers.",
      )
    }

    const known = await db().mcpServer.count({
      where: { vaultId: ctx.vaultId, id: { in: serverIds } },
    })

    if (known !== serverIds.length) {
      throw invalid("One of the chosen servers does not exist.")
    }
  }

  if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) {
    throw invalid("The expiry must be in the future.")
  }

  return {
    name,
    serverIds,
    builtinTools:
      input.builtinTools === undefined
        ? undefined
        : parseBuiltinTools(input.builtinTools),
  }
}

/**
 * A new API token's value. A random one may itself start like a longer
 * prefix (pcp_at_, an app's access token, oauth-server/tokens.ts), and /mcp,
 * which tells the kinds apart by it, would then always refuse the token:
 * such a value is drawn again.
 */
function newTokenValue(): string {
  for (;;) {
    const secret = randomSecret()

    if (!/^[a-z]+_/.test(secret)) {
      return `${TOKEN_PREFIX}${secret}`
    }
  }
}

export async function createApiToken(
  ctx: VaultContext,
  input: TokenInput,
): Promise<{ id: string; token: string }> {
  const { name, serverIds, builtinTools } = await validateTokenInput(ctx, input)

  const token = newTokenValue()
  const grant = await createCredentialGrant(
    ctx.vaultId,
    ctx.dek,
    "api_token",
    token,
  )
  const id = newId()

  await db().apiToken.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      grantId: grant.id,
      ...sealedTokenName(ctx, id, name),
      prefix: token.slice(0, DISPLAY_PREFIX_LENGTH),
      allowAllServers: input.allowAllServers,
      manageEndpoints: input.manageEndpoints ?? false,
      keepMemories: input.keepMemories ?? false,
      webFetch: input.webFetch ?? false,
      runCode: input.runCode ?? false,
      manageWrappers: input.manageWrappers ?? false,
      shareFiles: input.shareFiles ?? false,
      builtinTools: storeBuiltinTools(builtinTools ?? []),
      clientProfile: checkedProfile(input.clientProfile ?? null),
      expiresAt: input.expiresAt ?? null,
      // A copy of PCP's suggested instructions, for the owner to change.
      ...newTokenInstructions(ctx, id),
      servers: { create: serverIds.map((serverId) => ({ serverId })) },
    },
  })

  return { id, token }
}

/**
 * A token for an assistant the owner let sign in with OAuth. It gets no
 * pcp_ value: its grant is empty from the start (as a revoked token's is),
 * and what unwraps the key are the credentials the authorization server
 * issues for it. Called with the owner's key, after they confirmed.
 *
 * `voice` makes it the owner's phone (lib/core/voice/), for good: only a
 * voice sign-in passes it (oauth-server/authorize.ts), and nothing sets or
 * clears the mark afterwards.
 */
export async function createOAuthApiToken(
  ctx: VaultContext,
  input: TokenInput & {
    clientId: string
    clientName: string
    voice?: { keys: boolean }
  },
): Promise<{ id: string }> {
  const { name, serverIds, builtinTools } = await validateTokenInput(ctx, input)
  const grantId = newId()
  const id = newId()

  await db().$transaction([
    db().keyGrant.create({
      data: {
        id: grantId,
        vaultId: ctx.vaultId,
        kind: "api_token",
        kdf: "hkdf",
        kdfParams: JSON.stringify(newHkdfParams()),
        ...blankGrant(),
      },
    }),
    db().apiToken.create({
      data: {
        id,
        vaultId: ctx.vaultId,
        grantId,
        ...sealedTokenName(ctx, id, name),
        prefix: "",
        allowAllServers: input.allowAllServers,
        manageEndpoints: input.manageEndpoints ?? false,
        keepMemories: input.keepMemories ?? false,
        webFetch: input.webFetch ?? false,
        runCode: input.runCode ?? false,
        manageWrappers: input.manageWrappers ?? false,
        shareFiles: input.shareFiles ?? false,
        builtinTools: storeBuiltinTools(builtinTools ?? []),
        expiresAt: input.expiresAt ?? null,
        oauthClientId: input.clientId,
        voiceDevice: input.voice !== undefined,
        voiceKeys: input.voice?.keys ?? false,
        ...sealedTokenClient(ctx, id, {
          oauthClientName: input.clientName ?? null,
          clientSeen: null,
        }),
        ...newTokenInstructions(ctx, id),
        servers: { create: serverIds.map((serverId) => ({ serverId })) },
      },
    }),
  ])

  return { id }
}

/**
 * Changes a token after the fact: its name, the servers it reaches, what
 * else it may do, and its expiry (each optional field
 * is left alone when undefined). Its instructions are left alone too: they
 * have their own save (lib/core/instructions.ts). The token itself, and the key it unwraps,
 * stay the same. A new expiry for a token that has expired brings it back
 * (revivesToken), and is refused unless the caller has confirmed the owner
 * (`ownerConfirmed`); every other change is the session's to make.
 */
export async function updateApiToken(
  ctx: VaultContext,
  id: string,
  input: TokenInput,
  { ownerConfirmed = false }: { ownerConfirmed?: boolean } = {},
): Promise<void> {
  const token = await requireLiveToken(ctx, id)

  if (!ownerConfirmed && revivesToken(token, input.expiresAt)) {
    throw new PcpError("forbidden", EXPIRED_TOKEN_NEEDS_OWNER)
  }

  const { name, serverIds, builtinTools } = await validateTokenInput(ctx, {
    ...input,
    // Left alone: the check counts what it has now.
    builtinTools: input.builtinTools ?? parseBuiltinTools(token.builtinTools),
  })

  await db().$transaction(async (tx) => {
    // In a group, what differs from the group becomes the token's own; a
    // group's own row hands it on to its members (token-group-rows.ts).
    await settleReach(ctx, tx, id, {
      servers: { all: input.allowAllServers, ids: new Set(serverIds) },
      switches: {
        manageEndpoints: input.manageEndpoints,
        keepMemories: input.keepMemories,
        webFetch: input.webFetch,
        runCode: input.runCode,
        manageWrappers: input.manageWrappers,
        shareFiles: input.shareFiles,
        webSearch:
          input.builtinTools === undefined
            ? undefined
            : builtinTools?.includes("web_search"),
      },
    })
    await tx.apiToken.update({
      where: { id },
      data: {
        ...sealedTokenName(ctx, id, name),
        ...(input.clientProfile !== undefined
          ? { clientProfile: checkedProfile(input.clientProfile) }
          : {}),
        ...(input.expiresAt !== undefined
          ? { expiresAt: input.expiresAt }
          : {}),
      },
    })
  })
}

/** Changes a live token's name and nothing else (token-changes.ts). */
export async function renameApiToken(
  ctx: VaultContext,
  id: string,
  name: string,
): Promise<void> {
  await requireLiveToken(ctx, id)
  await db().apiToken.update({
    where: { id },
    data: sealedTokenName(ctx, id, checkedTokenName(name)),
  })
}

/** A client profile the owner chose, checked: an unknown id is refused. */
function checkedProfile(profile: string | null): ClientProfileId | null {
  if (profile !== null && !isClientProfileId(profile)) {
    throw invalid("That is not a client profile PCP knows.")
  }

  return profile
}

/**
 * Sets the client profile a token is answered with (clients/profiles.ts),
 * or null to detect it per request again. The owner's alone: nothing an
 * assistant sends reaches it.
 */
export async function setTokenClientProfile(
  ctx: VaultContext,
  id: string,
  profile: string | null,
): Promise<void> {
  await requireLiveToken(ctx, id)
  await db().apiToken.update({
    where: { id },
    data: { clientProfile: checkedProfile(profile) },
  })
}

/**
 * "Share voice keys with this phone": whether PCP may hand this phone the
 * voice provider's key. The owner's alone: written by their confirmed
 * approval of the sign-in and by the token page's switch, whose caller has
 * confirmed the owner before it turns this on. Refused for any token that
 * is not a phone.
 */
export async function setVoiceKeys(
  ctx: VaultContext,
  id: string,
  on: boolean,
): Promise<void> {
  const token = await requireLiveToken(ctx, id)

  if (!token.voiceDevice) {
    throw new PcpError(
      "forbidden",
      "Voice keys are shared with a phone only, and this token is not one.",
    )
  }

  await db().apiToken.update({ where: { id }, data: { voiceKeys: on } })
}

/**
 * The vault behind a bearer token, or null when the token is unknown,
 * revoked or expired. Callers get the data key and the servers the token
 * may reach — nothing about other vaults, which is what lets one endpoint
 * serve many of them.
 */
export async function resolveApiToken(
  token: string,
): Promise<ResolvedToken | null> {
  if (!token.startsWith(TOKEN_PREFIX)) {
    return null
  }

  const unlocked = await unlockWithCredential("api_token", token)

  if (!unlocked) {
    return null
  }

  return liveToken({ grantId: unlocked.grant.id }, unlocked.dek)
}

/**
 * The token a credential opened (an API token's grant, or an OAuth access
 * token's, oauth-server/tokens.ts), with the key it unwrapped: null when
 * the token is revoked or expired.
 */
export async function liveToken(
  where: Prisma.ApiTokenWhereUniqueInput,
  dek: Buffer,
): Promise<ResolvedToken | null> {
  const record = await db().apiToken.findUnique({
    where,
    include: {
      servers: { select: { serverId: true } },
      skills: { select: { skillId: true } },
    },
  })

  if (
    !record ||
    record.revokedAt ||
    (record.expiresAt && record.expiresAt.getTime() <= Date.now())
  ) {
    return null
  }

  if (
    !record.lastUsedAt ||
    Date.now() - record.lastUsedAt.getTime() > TOUCH_INTERVAL_MS
  ) {
    void db()
      .apiToken.update({
        where: { id: record.id },
        data: { lastUsedAt: new Date() },
      })
      .catch(() => {})
  }

  return resolved(record, dek)
}

type TokenRecord = Prisma.ApiTokenGetPayload<{
  include: {
    servers: { select: { serverId: true } }
    skills: { select: { skillId: true } }
  }
}>

function resolved(record: TokenRecord, dek: Buffer): ResolvedToken {
  const client = readTokenClient({ vaultId: record.vaultId, dek }, record)

  return {
    ctx: { vaultId: record.vaultId, dek },
    tokenId: record.id,
    tokenName: tokenName({ vaultId: record.vaultId, dek }, record),
    serverIds: record.allowAllServers
      ? null
      : record.servers.map((link) => link.serverId),
    skillIds: record.allSkills
      ? null
      : record.skills.map((link) => link.skillId),
    manageEndpoints: record.manageEndpoints,
    keepMemories: record.keepMemories,
    webFetch: record.webFetch,
    runCode: record.runCode,
    manageWrappers: record.manageWrappers,
    shareFiles: record.shareFiles,
    builtinTools: parseBuiltinTools(record.builtinTools),
    instructions: openInstructions(dek, record.id, record.instructions),
    clientProfile: chosenProfile(record.clientProfile),
    oauthClientName: client.oauthClientName,
    clientSeen: parseClientSeen(client.clientSeen),
    voiceDevice: record.voiceDevice,
    voiceKeys: record.voiceDevice && record.voiceKeys,
  }
}

/**
 * A token as the gateway would see it, for the owner's own pages (what it
 * receives at the start of a conversation): with the owner's key, whether
 * or not the token is live, and without touching it.
 */
export async function resolveTokenForOwner(
  ctx: VaultContext,
  id: string,
): Promise<ResolvedToken> {
  const record = await db().apiToken.findFirst({
    where: { id, vaultId: ctx.vaultId },
    include: {
      servers: { select: { serverId: true } },
      skills: { select: { skillId: true } },
    },
  })

  if (!record) {
    throw notFound("That token")
  }

  return resolved(record, ctx.dek)
}

/** Revoking deletes the token's copy of the key; the row stays as history. */
export async function revokeApiToken(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  const record = await db().apiToken.findFirst({
    where: { id, vaultId: ctx.vaultId, isGroup: false },
  })

  if (!record) {
    throw notFound("That token")
  }

  await revokeTokenRecord(record)
}

/**
 * Revokes a token an assistant signed in for, when the assistant itself
 * asks (RFC 7009 revocation of its refresh token): the same as the owner's
 * Revoke.
 */
export async function revokeOAuthApiToken(id: string): Promise<void> {
  const record = await db().apiToken.findUnique({ where: { id } })

  if (record) {
    await revokeTokenRecord(record)
  }
}

async function revokeTokenRecord(record: {
  id: string
  grantId: string
  revokedAt: Date | null
}): Promise<void> {
  await db().$transaction([
    db().apiToken.update({
      where: { id: record.id },
      data: { revokedAt: record.revokedAt ?? new Date(), knockKey: null },
    }),
    db().keyGrant.update({
      where: { id: record.grantId },
      data: blankGrant(),
    }),
    ...endOAuthSignIns([record.id]),
  ])
  endTokenChannels([record.id])
  await removeDeviceServers([record.id])
}

/**
 * Revokes every token the vault still has, expired ones included, so none
 * keeps a copy of the key. The answer to "someone else may hold a token".
 */
export async function revokeAllApiTokens(ctx: VaultContext): Promise<number> {
  const live = await db().apiToken.findMany({
    where: { vaultId: ctx.vaultId, revokedAt: null, isGroup: false },
    select: { id: true, grantId: true },
  })

  if (live.length === 0) {
    return 0
  }

  await db().$transaction([
    db().apiToken.updateMany({
      where: { id: { in: live.map((token) => token.id) } },
      data: { revokedAt: new Date(), knockKey: null },
    }),
    db().keyGrant.updateMany({
      where: { id: { in: live.map((token) => token.grantId) } },
      data: blankGrant(),
    }),
    ...endOAuthSignIns(live.map((token) => token.id)),
  ])
  endTokenChannels(live.map((token) => token.id))
  await removeDeviceServers(live.map((token) => token.id))

  return live.length
}

/**
 * A phone's own tools go with its token: the server they are on, and the
 * calls still waiting for the phone. Run once the tokens are revoked, after
 * which a phone cannot announce itself again (voice/device/server.ts claims
 * the server on a live token only). Needs no key: rows are deleted by id.
 */
async function removeDeviceServers(tokenIds: string[]): Promise<void> {
  const phones = await db().apiToken.findMany({
    where: { id: { in: tokenIds }, voiceDevice: true },
    select: { id: true, vaultId: true, deviceServerId: true },
  })

  if (phones.length === 0) {
    return
  }

  for (const phone of phones) {
    cancelDeviceCalls(phone.vaultId, phone.id)
  }

  const servers = phones.flatMap((phone) => phone.deviceServerId ?? [])
  await db().$transaction([
    db().apiToken.updateMany({
      where: { id: { in: phones.map((phone) => phone.id) } },
      data: { deviceServerId: null },
    }),
    db().mcpServer.deleteMany({
      where: { id: { in: servers }, kind: "device" },
    }),
  ])
}

/**
 * Deletes what an assistant that signed in with OAuth holds for these
 * tokens: every code, access token and refresh token, with the copies of
 * the key in their grants. Deleting the token row alone would leave those
 * grants behind (they hang off the grant, not the token).
 */
export function endOAuthSignIns(tokenIds: string[]) {
  return [
    db().keyGrant.deleteMany({
      where: { oauthCredential: { is: { tokenId: { in: tokenIds } } } },
    }),
    db().oAuthCredential.deleteMany({
      where: { tokenId: { in: tokenIds } },
    }),
  ] as const
}

/**
 * A revoked token's grant: the wrapped key overwritten with nothing and the
 * lookup hash gone. The row stays because the token row points at it, but
 * it can no longer open anything. A restore blanks the grants of the tokens
 * it keeps revoked the same way (lib/core/backup.ts).
 */
export function blankGrant() {
  return {
    lookupHash: null,
    wrappedDek: new Uint8Array(new ArrayBuffer(0)),
  }
}

export async function deleteApiToken(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  const record = await db().apiToken.findFirst({
    where: { id, vaultId: ctx.vaultId, isGroup: false },
  })

  if (!record) {
    throw notFound("That token")
  }

  if (record.voiceDevice) {
    // Revoked first, so the phone cannot announce itself meanwhile.
    await revokeTokenRecord(record)
  }

  await db().$transaction([
    ...endOAuthSignIns([id]),
    db().keyGrant.delete({ where: { id: record.grantId } }),
  ])
  endTokenChannels([id])
}
