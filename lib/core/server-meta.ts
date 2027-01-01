import type { McpServer, Prisma } from "@/lib/generated/prisma/client"

import type { VaultContext } from "./context"
import { keyedHash } from "./crypto"
import { db } from "./db"
import { notFound } from "./errors"
import type { JwtValues } from "./signing/config"
import {
  groupSelect,
  type Opened,
  openRow,
  type PlainKey,
  readFields,
  sealFields,
  type SealedGroup,
} from "./sealed-fields"

/**
 * What a server is and where it is (#96): its name, short name (`slug`),
 * description and address, the logins and accounts it signs in with, what
 * PCP found out of it (its mail and calendar addresses, its SSH keys) and
 * what its status says, sealed as one JSON object in `meta` under the
 * vault's key as "mcp_server:<id>:meta" ("mcp_server:<id>" is the owner's
 * note). The short name is found by its keyed hash (`slugKey`, unique in
 * the vault): a lookup by name hashes the name it is given
 * (serverSlugWhere). Ids, the kind, flags and the status word stay plain.
 *
 * A row from before holds them in their plain columns (plainName,
 * plainUrl, …) and nothing in meta, until the vault's rows are converted
 * (lib/core/sealing/convert.ts). Every reader opens a row with openServer,
 * which takes either form; every writer of these values goes through
 * serverCreateData or writeServer, which seal them.
 */

export type ServerMeta = {
  name: string
  slug: string
  description: string
  url: string
  statusMessage: string
  authUsername: string | null
  /** header auth: the header to send and how the secret goes into it. */
  authHeaderName: string | null
  authValueTemplate: string | null
  oauthClientId: string | null
  oauthScope: string | null
  oauthAuthorizeParams: string | null
  oauthAuthorizationUrl: string | null
  oauthTokenUrl: string | null
  specUrl: string | null
  mailApiUrl: string | null
  mailDownloadUrl: string | null
  mailUploadUrl: string | null
  mailAccountId: string | null
  smtpUrl: string | null
  mailFrom: string | null
  sshPublicKey: string | null
  sshHostKey: string | null
  davHomeUrl: string | null
  /** device: the owner's phone, as it last announced itself. */
  device?: DeviceMeta | null
  /** signed with a JWT: whose key it is (signing/config.ts), not a secret. */
  jwtValues?: JwtValues | null
}

/**
 * The phone a server of kind "device" is (lib/core/voice/device/): what it
 * said of itself, and which groups of its tools it offers.
 */
export type DeviceMeta = {
  /** The phone's token (api_token.device_server_id points back). */
  tokenId: string
  model: string
  os: string
  appVersion: string
  /** The catalogue its app knows (voice/device/catalogue.ts). */
  catalogue: number
  /** Each group's state: only "granted" ones have tools. */
  capabilities: Record<string, string>
  /** Its app knows the session log by that name (voice/device/names.ts). */
  sessionLog?: boolean
}

export type ServerMetaKey = keyof ServerMeta

/** A further header's name and the template its value is made from. */
export type AuthHeaderValues = { headerName: string; valueTemplate: string }

/**
 * A further header's values, sealed (#96) as one JSON object under the
 * vault's key as "server_auth_header:<id>:sealed". A row from before holds
 * them in its plain columns and nothing sealed, until it is converted.
 */
export const AUTH_HEADER: SealedGroup<AuthHeaderValues, "sealed"> = {
  column: "sealed",
  idKey: "id",
  aad: (id) => `server_auth_header:${id}:sealed`,
  blank: { headerName: "", valueTemplate: "" },
}

/** The columns a reader selects to read a further header's values. */
export const AUTH_HEADER_SELECT = groupSelect(AUTH_HEADER)

const BLANK: ServerMeta = {
  name: "",
  slug: "",
  description: "",
  url: "",
  statusMessage: "",
  authUsername: null,
  authHeaderName: null,
  authValueTemplate: null,
  oauthClientId: null,
  oauthScope: null,
  oauthAuthorizeParams: null,
  oauthAuthorizationUrl: null,
  oauthTokenUrl: null,
  specUrl: null,
  mailApiUrl: null,
  mailDownloadUrl: null,
  mailUploadUrl: null,
  mailAccountId: null,
  smtpUrl: null,
  mailFrom: null,
  sshPublicKey: null,
  sshHostKey: null,
  davHomeUrl: null,
  device: null,
  jwtValues: null,
}

export const SERVER_META_KEYS = Object.keys(BLANK) as ServerMetaKey[]

export const SERVER_META: SealedGroup<ServerMeta, "meta"> = {
  column: "meta",
  idKey: "id",
  aad: (id) => `mcp_server:${id}:meta`,
  blank: BLANK,
  sealedOnly: ["device", "jwtValues"],
}

/** The columns a reader selects to read every sealed value of a server. */
export const SERVER_META_SELECT = groupSelect(SERVER_META)

/** The columns the owner's pages and most readers take: name and kind. */
export const SERVER_NAME_SELECT = {
  ...SERVER_META_SELECT,
  kind: true,
} as const

const SLUG_LABEL = "pcp server slug"

/** A short name's keyed hash under the vault's key: what slugKey holds. */
export function serverSlugKey(ctx: VaultContext, slug: string): string {
  return keyedHash(ctx.dek, SLUG_LABEL, slug)
}

/**
 * The vault's servers with one of these short names: by its hash, or a
 * row from before that holds it in plain text.
 */
export function serverSlugsWhere(
  ctx: VaultContext,
  slugs: readonly string[],
): Prisma.McpServerWhereInput {
  return {
    vaultId: ctx.vaultId,
    AND: [
      {
        OR: [
          { slugKey: { in: slugs.map((slug) => serverSlugKey(ctx, slug)) } },
          { slugKey: null, plainSlug: { in: [...slugs] } },
        ],
      },
    ],
  }
}

/** The vault's server with this short name, as serverSlugsWhere. */
export function serverSlugWhere(
  ctx: VaultContext,
  slug: string,
): Prisma.McpServerWhereInput {
  return serverSlugsWhere(ctx, [slug])
}

/** The vault's server with this short name, opened. */
export async function findServerBySlug(
  ctx: VaultContext,
  slug: string,
  client: Client = db(),
): Promise<OpenServer | null> {
  return findServer(ctx, serverSlugWhere(ctx, slug), client)
}

/** Whether another server of the vault has this short name. */
export async function serverSlugTaken(
  ctx: VaultContext,
  slug: string,
  exceptId?: string,
  client: Client = db(),
): Promise<boolean> {
  const clash = await client.mcpServer.findFirst({
    where: {
      ...serverSlugWhere(ctx, slug),
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { id: true },
  })
  return clash !== null
}

type PlainServerKey = PlainKey<ServerMetaKey>

/** A whole server row, its sealed values opened under their own names. */
export type OpenServer = Opened<McpServer, ServerMeta, "meta">

/** A row (whole or selected) with its sealed values opened. */
export function openServer<T extends { id: string; meta: Uint8Array | null }>(
  ctx: VaultContext,
  row: T,
): Opened<T, ServerMeta, "meta"> {
  return openRow(ctx.dek, SERVER_META, row)
}

/** Each row opened, as openServer. */
export function openServers<T extends { id: string; meta: Uint8Array | null }>(
  ctx: VaultContext,
  rows: T[],
): Array<Opened<T, ServerMeta, "meta">> {
  return rows.map((row) => openServer(ctx, row))
}

/** A server's name, from a row that selected SERVER_META_SELECT. */
export function serverName(
  ctx: VaultContext,
  row: Parameters<typeof readFields<ServerMeta, "meta", "id">>[2],
): string {
  return readFields(ctx.dek, SERVER_META, row).name
}

/** A server's short name, from a row that selected SERVER_META_SELECT. */
export function serverSlug(
  ctx: VaultContext,
  row: Parameters<typeof readFields<ServerMeta, "meta", "id">>[2],
): string {
  return readFields(ctx.dek, SERVER_META, row).slug
}

/**
 * By name, as the owner reads a list, then by short name: the order a
 * query once gave, whose index held the short names.
 */
export function byServerName<T extends { name: string; slug?: string }>(
  a: T,
  b: T,
): number {
  if (a.name !== b.name) {
    return a.name < b.name ? -1 : 1
  }

  const [x, y] = [a.slug ?? "", b.slug ?? ""]
  return x < y ? -1 : x > y ? 1 : 0
}

/** By short name: the order a query once gave, kept in memory now (#96). */
export function byServerSlug<T extends { slug: string }>(a: T, b: T): number {
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0
}

type Client = Prisma.TransactionClient | ReturnType<typeof db>

/** Values that are a server's sealed ones, and the rest. */
function split<T extends Record<string, unknown>>(
  data: T,
): { meta: Partial<ServerMeta>; rest: Omit<T, ServerMetaKey> } {
  const meta: Record<string, unknown> = {}
  const rest: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) {
      continue
    }

    if ((SERVER_META_KEYS as string[]).includes(key)) {
      meta[key] = value
    } else {
      rest[key] = value
    }
  }

  return {
    meta: meta as Partial<ServerMeta>,
    rest: rest as Omit<T, ServerMetaKey>,
  }
}

type NoPlain<T> = Omit<T, "meta" | PlainServerKey>

/** What a sealed row holds in its plain columns, and in meta. */
type SealedColumns = { meta: Uint8Array<ArrayBuffer>; slugKey: string } & {
  [K in ServerMetaKey as PlainKey<K>]: ServerMeta[K]
}

/** What a row stores for its sealed values: meta, the slug's hash, blanks. */
function sealedColumns(
  ctx: VaultContext,
  id: string,
  meta: ServerMeta,
): SealedColumns {
  return {
    ...(sealFields(ctx.dek, SERVER_META, id, meta) as Omit<
      SealedColumns,
      "slugKey"
    >),
    slugKey: serverSlugKey(ctx, meta.slug),
  }
}

/** What a new server row stores: its sealed values sealed, the rest as given. */
export function serverCreateData<
  T extends { id: string } & Partial<ServerMeta> &
    Pick<ServerMeta, "name" | "url" | "slug">,
>(ctx: VaultContext, data: T): NoPlain<Omit<T, ServerMetaKey>> & SealedColumns {
  const { meta, rest } = split(data)

  return {
    ...rest,
    ...sealedColumns(ctx, data.id, { ...BLANK, ...meta }),
  }
}

/** A change to a server row: any of its columns, its sealed values by name. */
export type ServerWrite = Omit<
  Prisma.McpServerUncheckedUpdateInput,
  "meta" | PlainServerKey | "id" | "slugKey"
> &
  Partial<ServerMeta>

/**
 * Writes a change to a server, sealing the values among it that are
 * sealed, in one statement with the rest. The sealed values are one JSON
 * object, so a change to some reads the others and writes them back: the
 * read and the write are one transaction (SQLite runs them one at a time),
 * so a write that came between is never lost and a status never goes out
 * without its own message. A caller that passes its transaction keeps it
 * for the whole. A row from before is sealed whole by its first such write.
 */
export async function writeServer(
  ctx: VaultContext,
  id: string,
  data: ServerWrite,
  client?: Client,
): Promise<void> {
  if (!client) {
    await db().$transaction((tx) => writeServer(ctx, id, data, tx))
    return
  }

  const { meta, rest } = split(data as Record<string, unknown>)
  let sealed: Record<string, unknown> = {}

  if (Object.keys(meta).length > 0) {
    const row = await client.mcpServer.findUnique({
      where: { id },
      select: SERVER_META_SELECT,
    })

    if (!row) {
      throw notFound("That server")
    }

    sealed = sealedColumns(ctx, id, {
      ...readFields(ctx.dek, SERVER_META, row),
      ...meta,
    })
  }

  if (Object.keys(rest).length + Object.keys(sealed).length > 0) {
    await client.mcpServer.update({
      where: { id },
      data: { ...rest, ...sealed } as Prisma.McpServerUncheckedUpdateInput,
    })
  }
}

/** writeServer, answering the row as it is now, opened. */
export async function updateServerRow(
  ctx: VaultContext,
  id: string,
  data: ServerWrite,
  client?: Client,
): Promise<OpenServer> {
  await writeServer(ctx, id, data, client)
  return openServer(
    ctx,
    await (client ?? db()).mcpServer.findUniqueOrThrow({ where: { id } }),
  )
}

/** What a server row stores for its values sealed whole: the conversion. */
export function sealedServerMeta(
  ctx: VaultContext,
  id: string,
  meta: ServerMeta,
): Omit<Prisma.McpServerUncheckedUpdateManyInput, "id"> {
  return sealedColumns(ctx, id, meta) as Omit<
    Prisma.McpServerUncheckedUpdateManyInput,
    "id"
  >
}

/** Every sealed value of a row that selected SERVER_META_SELECT, either form. */
export function readServerMeta(
  ctx: VaultContext,
  row: Parameters<typeof readFields<ServerMeta, "meta", "id">>[2],
): ServerMeta {
  return readFields(ctx.dek, SERVER_META, row)
}

/** The first server row the query finds, opened. */
export async function findServer(
  ctx: VaultContext,
  where: Prisma.McpServerWhereInput,
  client: Client = db(),
): Promise<OpenServer | null> {
  const row = await client.mcpServer.findFirst({ where })
  return row ? openServer(ctx, row) : null
}

/** The server rows the query finds, opened, oldest first. */
export async function findServers(
  ctx: VaultContext,
  where: Prisma.McpServerWhereInput,
  client: Client = db(),
): Promise<OpenServer[]> {
  return openServers(
    ctx,
    await client.mcpServer.findMany({ where, orderBy: { createdAt: "asc" } }),
  )
}

/** A server's status back to fine, its message and date taken away. */
async function clearStatus(ctx: VaultContext, id: string): Promise<void> {
  try {
    await writeServer(ctx, id, {
      status: "ok",
      statusMessage: "",
      statusAt: null,
    })
  } catch {
    console.error("[servers] could not clear a server's alert", { server: id })
  }
}

/**
 * The statuses an alert is raised in and a later success makes stale. Not
 * client_required: a call going well does not give the server a client.
 */
const STALE_AFTER_SUCCESS: string[] = ["auth_required", "refused", "error"]

/** Whether the owner signs in to it: its own OAuth, or their Google sign-in. */
export function signsInWithOAuth(server: { authType: string }): boolean {
  return server.authType === "oauth" || server.authType === "google"
}

/**
 * Whether reading a server's tools again is pointless until the owner did
 * something: gave it a client, or signed in. One marked as needing a sign-in
 * while PCP still holds one is tried with it, renewed if need be: the mark
 * may be from a moment that is over. Not an API endpoint: reading its schema
 * never uses the sign-in.
 */
export function waitsForOwner(server: {
  kind: string
  status: string
  authType: string
  oauthConnectedAt: Date | null
}): boolean {
  return (
    server.status === "client_required" ||
    (server.status === "auth_required" &&
      !(
        signsInWithOAuth(server) &&
        server.oauthConnectedAt &&
        server.kind !== "openapi"
      ))
  )
}

/**
 * A call that went well: an alert about this server is over, unless a
 * newer one landed while the call ran (another call failed meanwhile), which
 * the call's success says nothing about. Writes only while the status the
 * server was opened with is an alert, so a server that is fine costs no
 * write; the re-read and the write are one transaction.
 */
export async function clearAlertAfterSuccess(
  ctx: VaultContext,
  server: { id: string; status: string },
  startedAt: Date,
): Promise<void> {
  if (!STALE_AFTER_SUCCESS.includes(server.status)) {
    return
  }

  try {
    await db().$transaction(async (tx) => {
      const row = await tx.mcpServer.findUnique({
        where: { id: server.id },
        select: {
          status: true,
          statusAt: true,
          authType: true,
          oauthConnectedAt: true,
        },
      })

      if (
        !row ||
        !STALE_AFTER_SUCCESS.includes(row.status) ||
        (row.statusAt && row.statusAt > startedAt) ||
        // Without a sign-in, one call that needed none does not make it well.
        (row.status === "auth_required" &&
          signsInWithOAuth(row) &&
          !row.oauthConnectedAt)
      ) {
        return
      }

      await writeServer(
        ctx,
        server.id,
        { status: "ok", statusMessage: "", statusAt: null },
        tx,
      )
    })
  } catch {
    console.error("[servers] could not clear a server's alert", {
      server: server.id,
    })
  }
}

/**
 * Whether the owner can clear a server's alert: not one that only their
 * signing in, or giving it a client, takes away.
 */
export function alertClearable(server: {
  status: string
  authType: string
}): boolean {
  return (
    STALE_AFTER_SUCCESS.includes(server.status) &&
    !(server.status === "auth_required" && signsInWithOAuth(server))
  )
}

/**
 * Clears the alerts of these servers (every one of the vault's without
 * `ids`): the owner has read them, or the secret they name was changed.
 * Answers how many it cleared. A server that needs the owner to connect it
 * or give it a client keeps saying so.
 */
export async function clearAlerts(
  ctx: VaultContext,
  ids?: readonly string[],
  /** Only alerts in these statuses (a changed secret: auth_required). */
  statuses: readonly string[] = STALE_AFTER_SUCCESS,
): Promise<number> {
  const rows = await db().mcpServer.findMany({
    where: {
      vaultId: ctx.vaultId,
      status: { in: [...statuses] },
      ...(ids ? { id: { in: [...ids] } } : {}),
    },
    select: { id: true, status: true, authType: true },
  })
  const clearable = rows.filter(alertClearable)

  for (const row of clearable) {
    await clearStatus(ctx, row.id)
  }

  return clearable.length
}
