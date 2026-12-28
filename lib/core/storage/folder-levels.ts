import type { Prisma } from "@/lib/generated/prisma/client"

import type { ToolAccess } from "../constants"
import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString, keyedHash } from "../crypto"
import { db } from "../db"
import { invalid, notFound, PcpError } from "../errors"
import { newId } from "../ids"
import { collectHandleIds } from "../result-handles"
import { SERVER_META_SELECT, serverName } from "../server-meta"
import { groupIdOf } from "../token-group-rows"
import { joinRelative, splitPath } from "./paths"

/**
 * Levels per folder in a store (#238). The owner gives a folder of a store
 * a level, allowed, ask or blocked, for one token or for all tokens; the
 * token's own wins, and a folder without one takes the nearest folder above
 * it that has one (none: allowed, and the store tool's own level decides).
 * A path is matched as it is below the store's top, case and all, once
 * normalised (paths.ts: no `.`, no empty names, `..` refused; Unicode NFC),
 * and the folder's path is kept sealed (`folder_level:<id>`), found by a
 * keyed hash: never in the clear, whatever the store's mode.
 *
 * Where it counts, the stricter of a folder's level and the tool's own:
 *
 * - the gate (gateway.ts levelOf, wrappers' innerCall, permission-cover):
 *   by the paths a store tool's call names (`storeCallPlaces`; a move or
 *   delete by everything under the path too), and by the kept files a
 *   call's arguments hand on (`origins`), whatever the tool. Blocked
 *   refuses, ask asks the owner with the folders named (`FolderAsk`);
 *   their Allow once is a `FolderPass` for that call alone.
 * - the store itself (`pathGuard`, in files.ts and encrypted.ts), by the
 *   real path each name resolves to, so a link or a moved file is no way
 *   past a level: what the call may reach, what a listing or a find shows
 *   (never a blocked folder's entries, nor the folder itself) and enters.
 *   On a server whose file system takes other spellings of a name (it
 *   ignores case), the name as the server lists it is the one that counts.
 * - every opening of a kept file that came from a store (tool-results.ts
 *   openResult), as a last line: a use the gate did not pass, a read of
 *   one the owner did not allow, are refused.
 * - a file an upload link brought for a store (upstream.ts deliverUploads),
 *   when it is saved there: through the link's token's `pathGuard`, at the
 *   levels of that moment, a folder that asks only where the owner's upload
 *   page named it (`namedPass`).
 *
 * The owner's own pages (the Files pages) are not limited by any of it.
 * An assistant never sets or proposes a level: it is told only that the
 * owner is asked, and a blocked folder is never named to it.
 */

export type FolderAccess = ToolAccess

/** A store's levels for one token: the path's own level, token's own winning. */
export type StoreLevels = Map<string, FolderAccess>

const STRICTNESS: Record<FolderAccess, number> = {
  allowed: 0,
  ask: 1,
  blocked: 2,
}

export function stricter(a: FolderAccess, b: FolderAccess): FolderAccess {
  return STRICTNESS[b] > STRICTNESS[a] ? b : a
}

const ALL_TOKENS = "*"
const PATH_LABEL = "pcp folder level"

function aad(id: string): string {
  return `folder_level:${id}`
}

/**
 * A folder's path as levels match it: below the store's top, `/` between
 * names, no empty names or `.`, `..` refused, Unicode NFC; "" is the top.
 */
export function normalizeFolderPath(raw: string): string {
  return joinRelative(splitPath(raw.normalize("NFC")))
}

/** The names of a path, normalised as levels match them. */
export function folderNames(raw: string): string[] {
  return splitPath(raw.normalize("NFC"))
}

function pathKeyOf(ctx: VaultContext, storeId: string, path: string): string {
  return keyedHash(ctx.dek, PATH_LABEL, `${storeId}\n${path}`)
}

/** The key of a folder in a pass: its store and its path. */
function placeKey(storeId: string, path: string): string {
  return `${storeId}\n${path}`
}

type LevelRow = {
  id: string
  serverId: string
  tokenId: string | null
  sealed: Uint8Array
  access: string
}

function openPath(ctx: VaultContext, row: Pick<LevelRow, "id" | "sealed">) {
  return decryptString(ctx.dek, Buffer.from(row.sealed), aad(row.id))
}

function isAccess(value: string): value is FolderAccess {
  return value === "allowed" || value === "ask" || value === "blocked"
}

/**
 * Each store's levels for a token (or for all tokens alone, `tokenId`
 * null): its own where it has one, else that of the group of tokens it is in
 * (token-groups.ts), else the one for all tokens.
 */
export async function loadFolderLevels(
  ctx: VaultContext,
  tokenId: string | null,
  storeIds?: string[],
): Promise<Map<string, StoreLevels>> {
  const groupId = tokenId ? await groupIdOf(tokenId) : null
  const rows = await db().folderLevel.findMany({
    where: {
      vaultId: ctx.vaultId,
      ...(storeIds ? { serverId: { in: storeIds } } : {}),
      OR: [
        { tokenId: null },
        ...(tokenId ? [{ tokenId }] : []),
        ...(groupId ? [{ tokenId: groupId }] : []),
      ],
    },
    select: {
      id: true,
      serverId: true,
      tokenId: true,
      sealed: true,
      access: true,
    },
  })
  const byStore = new Map<string, StoreLevels>()
  // The most particular last, so it wins.
  const rank = (row: { tokenId: string | null }) =>
    row.tokenId === null ? 0 : row.tokenId === tokenId ? 2 : 1

  for (const row of rows.sort((a, b) => rank(a) - rank(b))) {
    if (!isAccess(row.access)) continue

    const path = openPath(ctx, row)
    const levels = byStore.get(row.serverId) ?? new Map()
    byStore.set(row.serverId, levels)
    levels.set(path, row.access)
  }

  return byStore
}

/** One store's levels for a token. */
export async function loadStoreLevels(
  ctx: VaultContext,
  tokenId: string | null,
  storeId: string,
): Promise<StoreLevels> {
  return (
    (await loadFolderLevels(ctx, tokenId, [storeId])).get(storeId) ?? new Map()
  )
}

/**
 * The level at a path: the nearest of it and the folders above it that has
 * one, and which folder that is (`at`, null when none has one).
 */
export function levelAt(
  levels: StoreLevels,
  names: readonly string[],
): { access: FolderAccess; at: string | null } {
  for (let length = names.length; length >= 0; length--) {
    const path = joinRelative(names.slice(0, length)).normalize("NFC")
    const found = levels.get(path)

    if (found) {
      return { access: found, at: path }
    }
  }

  return { access: "allowed", at: null }
}

/** The folders with a level strictly under a path. */
function levelsUnder(
  levels: StoreLevels,
  names: readonly string[],
): Array<{ path: string; access: FolderAccess }> {
  const base = joinRelative(names).normalize("NFC")
  const prefix = base === "" ? "" : `${base}/`

  return [...levels].flatMap(([path, access]) =>
    path !== base && path.startsWith(prefix) ? [{ path, access }] : [],
  )
}

/** What the owner allowed once for one call: folders, and kept files. */
export type FolderPass = {
  /** Store and folder (placeKey) whose ask the owner answered. */
  folders: ReadonlySet<string>
  /** Kept results the owner allowed to be used in it. */
  results: ReadonlySet<string>
}

/** A place a call asks (or is refused) because of. */
export type FolderPlace = {
  storeId: string
  /** The store's name, as the owner's page shows it. */
  store: string
  /** The folder whose level it is ("" the store's top). */
  folder: string
  access: FolderAccess
  /** A kept file that came from there: its id and its name. */
  result?: string
  file?: string
}

/**
 * The folders a call asks because of, as its request keeps them: answered
 * once (a FolderPass), or for the token's folders from now on.
 */
export type FolderAsk = { places: FolderPlace[] }

export type FolderDecision = {
  /** The strictest level of the places, allowed when none has a level. */
  access: FolderAccess
  /** The places that gave it (none when allowed). */
  places: FolderPlace[]
}

const ALLOWED: FolderDecision = { access: "allowed", places: [] }

/** The pass an Allow once of a request that asked because of folders gives. */
export function passOf(ask: FolderAsk | null | undefined): FolderPass {
  return {
    folders: new Set(
      (ask?.places ?? []).flatMap((place) =>
        place.result ? [] : [placeKey(place.storeId, place.folder)],
      ),
    ),
    results: new Set(
      (ask?.places ?? []).flatMap((place) =>
        place.result ? [place.result] : [],
      ),
    ),
  }
}

export const NO_PASS: FolderPass = { folders: new Set(), results: new Set() }

/**
 * The pass of a destination the owner was shown by its path (an upload
 * page's folder): the folders that ask on the way to it, as it is named.
 * Not what a link in it leads to, nor any other folder.
 */
export function namedPass(
  storeId: string,
  levels: StoreLevels,
  names: readonly string[],
): FolderPass {
  const folders = new Set<string>()

  for (let length = 0; length <= names.length; length++) {
    const { access, at } = levelAt(levels, names.slice(0, length))
    if (access === "ask" && at !== null) folders.add(placeKey(storeId, at))
  }

  return { folders, results: new Set() }
}

/** One path of a store tool's call, and whether what is under it counts. */
type Touched = { names: string[]; subtree: boolean }

/**
 * The paths a store tool's call touches: its path, or both a move's ends;
 * a move, a delete and a published page with everything under the path,
 * since a folder goes whole. A path that does not read (`..`) is refused before it gets here.
 */
export function storeCallPlaces(
  toolName: string,
  args: Record<string, unknown>,
): Touched[] {
  const names = (key: string) =>
    typeof args[key] === "string" ? folderNames(args[key] as string) : []

  switch (toolName) {
    case "move":
      return [
        { names: names("from"), subtree: true },
        { names: names("to"), subtree: true },
      ]
    case "delete":
    case "publish_page":
      return [{ names: names("path"), subtree: true }]
    default:
      return [{ names: names("path"), subtree: false }]
  }
}

/** The places a path's level comes from, with what is under it if asked. */
function placesOf(
  levels: StoreLevels,
  store: { id: string; name: string },
  touched: Touched,
): FolderPlace[] {
  const own = levelAt(levels, touched.names)
  const found: FolderPlace[] =
    own.access === "allowed"
      ? []
      : [
          {
            storeId: store.id,
            store: store.name,
            folder: own.at ?? "",
            access: own.access,
          },
        ]

  if (touched.subtree) {
    for (const under of levelsUnder(levels, touched.names)) {
      if (under.access !== "allowed") {
        found.push({
          storeId: store.id,
          store: store.name,
          folder: under.path,
          access: under.access,
        })
      }
    }
  }

  return found
}

/** The strictest of places, and the places that gave it. */
function decided(places: FolderPlace[]): FolderDecision {
  if (places.length === 0) return ALLOWED

  const access = places.reduce<FolderAccess>(
    (found, place) => stricter(found, place.access),
    "allowed",
  )
  const seen = new Set<string>()

  return {
    access,
    places: places.filter((place) => {
      const key = `${placeKey(place.storeId, place.folder)}\n${place.result ?? ""}`

      if (place.access !== access || seen.has(key)) return false

      seen.add(key)
      return true
    }),
  }
}

/** The decision for a store tool's call by the paths it names. */
export function decideStorePaths(
  levels: StoreLevels,
  store: { id: string; name: string },
  toolName: string,
  args: Record<string, unknown>,
): FolderDecision {
  let touched: Touched[]

  try {
    touched = storeCallPlaces(toolName, args)
  } catch {
    // A path that does not read is refused by the store itself, unrun.
    return ALLOWED
  }

  return decided(touched.flatMap((each) => placesOf(levels, store, each)))
}

// ---- Where a kept file came from -------------------------------------------

/**
 * Where a kept result's bytes came from (tool_result.origin): a store and a
 * file's path there, and whether the owner allowed this copy to be read on
 * PCP's page (`r`: an Allow once that covered its folder's ask).
 */
export type ResultOrigin = { s: string; p: string; r?: true }

function originAad(id: string): string {
  return `tool_result:${id}:origin`
}

export function sealOrigin(
  ctx: VaultContext,
  id: string,
  origins: readonly ResultOrigin[] | undefined,
): Uint8Array<ArrayBuffer> | null {
  if (!origins || origins.length === 0) return null

  return asBytes(
    encryptString(
      ctx.dek,
      JSON.stringify(uniqueOrigins(origins)),
      originAad(id),
    ),
  )
}

export function openOrigin(
  ctx: VaultContext,
  row: { id: string; origin: Uint8Array | null },
): ResultOrigin[] {
  if (!row.origin) return []

  const parsed = JSON.parse(
    decryptString(ctx.dek, Buffer.from(row.origin), originAad(row.id)),
  ) as unknown

  return Array.isArray(parsed)
    ? parsed.filter(
        (entry): entry is ResultOrigin =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as ResultOrigin).s === "string" &&
          typeof (entry as ResultOrigin).p === "string",
      )
    : []
}

/** Origins once each, a read the owner allowed kept where any copy had it. */
export function uniqueOrigins(
  origins: readonly ResultOrigin[],
): ResultOrigin[] {
  const byKey = new Map<string, ResultOrigin>()

  for (const origin of origins) {
    const key = placeKey(origin.s, origin.p)
    const known = byKey.get(key)

    byKey.set(key, {
      s: origin.s,
      p: origin.p,
      ...(origin.r || known?.r ? { r: true as const } : {}),
    })
  }

  return [...byKey.values()].slice(0, MAX_ORIGINS)
}

/** The most origins one kept result carries. */
const MAX_ORIGINS = 32

/** The origins of the token's kept results, by id (none for an unknown id). */
export async function originsOf(
  ctx: VaultContext,
  tokenId: string,
  ids: readonly string[],
): Promise<Map<string, ResultOrigin[]>> {
  if (ids.length === 0) return new Map()

  const rows = await db().toolResult.findMany({
    where: {
      id: { in: [...ids] },
      vaultId: ctx.vaultId,
      tokenId,
      origin: { not: null },
    },
    select: { id: true, origin: true },
  })

  return new Map(rows.map((row) => [row.id, openOrigin(ctx, row)]))
}

async function storeNames(
  ctx: VaultContext,
  storeIds: readonly string[],
): Promise<Map<string, string>> {
  if (storeIds.length === 0) return new Map()

  const rows = await db().mcpServer.findMany({
    where: { vaultId: ctx.vaultId, id: { in: [...storeIds] } },
    select: SERVER_META_SELECT,
  })

  return new Map(rows.map((row) => [row.id, serverName(ctx, row)]))
}

/**
 * The decision for a call that hands on kept results (`ids`: its handles,
 * attachments and [kept:] placeholders to put back), by the folders they
 * came from, at the token's levels now. A store that is gone takes its
 * levels with it.
 */
export async function decideHandles(
  ctx: VaultContext,
  tokenId: string,
  ids: readonly string[],
): Promise<FolderDecision> {
  const origins = await originsOf(ctx, tokenId, ids)

  if (origins.size === 0) return ALLOWED

  const stores = [
    ...new Set([...origins.values()].flatMap((list) => list.map((o) => o.s))),
  ]
  const levels = await loadFolderLevels(ctx, tokenId, stores)

  if (levels.size === 0) return ALLOWED

  const names = await storeNames(ctx, stores)
  const named = await resultNames(ctx, tokenId, [...origins.keys()])
  const places: FolderPlace[] = []

  for (const [id, list] of origins) {
    for (const origin of list) {
      const store = levels.get(origin.s)
      if (!store) continue

      const own = levelAt(store, folderNames(origin.p))

      if (own.access !== "allowed") {
        places.push({
          storeId: origin.s,
          store: names.get(origin.s) ?? "a store",
          folder: own.at ?? "",
          access: own.access,
          result: id,
          file: named.get(id) ?? origin.p.split("/").at(-1) ?? "",
        })
      }
    }
  }

  return decided(places)
}

async function resultNames(
  ctx: VaultContext,
  tokenId: string,
  ids: string[],
): Promise<Map<string, string>> {
  const { describeResults } = await import("../tool-results")
  const found = await describeResults(ctx, tokenId, ids)

  return new Map(
    found.flatMap((info) =>
      info.found && info.name ? [[info.id, info.name] as const] : [],
    ),
  )
}

/** The stricter of two decisions, the places of the one that won. */
export function combine(a: FolderDecision, b: FolderDecision): FolderDecision {
  if (STRICTNESS[a.access] === STRICTNESS[b.access]) {
    return { access: a.access, places: [...a.places, ...b.places] }
  }

  return STRICTNESS[a.access] > STRICTNESS[b.access] ? a : b
}

/**
 * The folders' side of a call's level (gateway.ts callResolved and
 * forwardCall, a wrapper's innerCall, permission-cover.ts): a store tool's
 * paths by the store's levels, and for any tool the kept files its
 * arguments hand on (handles, attachments, and `also`: [kept:] placeholders
 * it would put back) by where they came from.
 */
export async function decideCallFolders(
  ctx: VaultContext,
  tokenId: string,
  server: { id: string; name: string; kind: string },
  toolName: string,
  args: Record<string, unknown>,
  also: readonly string[] = [],
): Promise<FolderDecision> {
  const handles = await decideHandles(ctx, tokenId, [
    ...new Set([...collectHandleIds(args, { loose: true }), ...also]),
  ])

  if (server.kind !== "storage") return handles

  const levels = await loadStoreLevels(ctx, tokenId, server.id)

  return levels.size === 0
    ? handles
    : combine(decideStorePaths(levels, server, toolName, args), handles)
}

/** What the request log keeps of a refusal by a folder's level: no path. */
export const FOLDER_NOT_OPEN =
  "The level of a store folder does not allow this call."

/**
 * The refusal of a call a folder's level blocks: the paths it names, or
 * that it hands on a file from such a folder; never which folder, nor
 * whether anything is there.
 */
export function folderRefusal(
  decision: FolderDecision,
  args: Record<string, unknown>,
): string {
  if (decision.places.some((place) => place.result)) {
    return "This call hands on a kept file from a store folder the owner has blocked for this token, so it did not run."
  }

  const named = ["path", "from", "to"].flatMap((key) =>
    typeof args[key] === "string" ? [args[key] as string] : [],
  )

  return named.length > 0
    ? `PCP does not open ${named.join(" or ")} for this token.`
    : notOpenMessage("")
}

/** Whether a pass covers every place of a decision that asks. */
export function passCovers(
  pass: FolderPass | undefined,
  decision: FolderDecision,
): boolean {
  if (decision.access === "allowed") return true
  if (decision.access === "blocked" || !pass) return false

  return decision.places.every((place) =>
    place.result
      ? pass.results.has(place.result)
      : pass.folders.has(placeKey(place.storeId, place.folder)),
  )
}

/**
 * Whether a kept result may be opened, by the folders it came from at the
 * token's levels now (tool-results.ts openResult): `use`, handed on in a
 * call's arguments, only where every folder allows it or the owner allowed
 * this result for the call (`pass`); `read`, read out to the assistant,
 * also where the owner allowed this copy's read. Blocked never.
 */
export async function originRefusal(
  ctx: VaultContext,
  tokenId: string,
  id: string,
  origins: readonly ResultOrigin[],
  { as, pass }: { as: "use" | "read"; pass?: FolderPass },
): Promise<string | null> {
  if (origins.length === 0) return null

  const levels = await loadFolderLevels(ctx, tokenId, [
    ...new Set(origins.map((origin) => origin.s)),
  ])

  for (const origin of origins) {
    const store = levels.get(origin.s)
    if (!store) continue

    const own = levelAt(store, folderNames(origin.p))

    if (own.access === "blocked") {
      return "That kept file came from a store folder the owner has blocked for this token, so PCP does not use or read it."
    }

    if (
      own.access === "ask" &&
      !(as === "read" && origin.r) &&
      !pass?.results.has(id)
    ) {
      return as === "read"
        ? "That kept file came from a store folder the owner is asked about first, so PCP does not read it out. Pass its handle in a tool's arguments instead: the owner is asked about that call."
        : "That kept file came from a store folder the owner is asked about first: hand it on in a call made through execute_<tier> or pcp.call, which asks the owner."
    }
  }

  return null
}

// ---- What a store call reaches ----------------------------------------------

/** Why a path is not open to the token: never whether it is there. */
export function notOpenMessage(path: string): string {
  return `PCP does not open ${path === "" ? "the store's top" : path} for this token.`
}

/**
 * The store's side of a call's levels, by the real path each name comes to
 * (a link followed into the root, a folder moved): files.ts and
 * encrypted.ts call it where they resolve a path, and for what a listing or
 * a find shows. A folder the owner allowed once for the call (`pass`)
 * reaches; nothing blocked ever does.
 */
export type PathGuard = {
  /** Throws unless the call may reach this path (names below the top). */
  reach(names: readonly string[]): void
  /** reach, and everything under the path too (a move, a delete). */
  reachAll(names: readonly string[]): void
  /**
   * Whether the level here depends on how the last name is spelled: one is
   * set beside it in the same folder, and none at or under it as given.
   */
  spellingCounts(names: readonly string[]): boolean
  /** Whether a listing or a find shows an entry at this path. */
  shows(names: readonly string[]): boolean
  /** Whether a find looks inside this folder; one that asks is noted. */
  enters(names: readonly string[]): boolean
  /** Folders that ask, which a find passed over. */
  passedOver(): string[]
  /** Whether reading this file's folder took the owner's Allow once. */
  passedAt(names: readonly string[]): boolean
}

/** No levels: the owner's own pages, a store with none set. */
export const OPEN_GUARD: PathGuard = {
  reach: () => {},
  reachAll: () => {},
  spellingCounts: () => false,
  shows: () => true,
  enters: () => true,
  passedOver: () => [],
  passedAt: () => false,
}

export function pathGuard(
  storeId: string,
  levels: StoreLevels,
  pass: FolderPass = NO_PASS,
): PathGuard {
  const skipped = new Set<string>()
  const opens = (access: FolderAccess, at: string | null) =>
    access === "allowed" ||
    (access === "ask" && at !== null && pass.folders.has(placeKey(storeId, at)))

  const reach = (names: readonly string[]) => {
    const { access, at } = levelAt(levels, names)

    if (access === "blocked") {
      throw new PcpError("forbidden", notOpenMessage(joinRelative(names)))
    }

    if (!opens(access, at)) {
      throw new PcpError(
        "forbidden",
        `${joinRelative(names) || "The store's top"} is in a folder the owner is asked about first, and this call was not the one they were asked about (a link leads there, or it moved): name it by its own path, and PCP asks them.`,
      )
    }
  }

  if (levels.size === 0) {
    return OPEN_GUARD
  }

  return {
    reach,
    reachAll(names) {
      reach(names)

      for (const under of levelsUnder(levels, names)) {
        if (under.access === "blocked") {
          throw new PcpError("forbidden", notOpenMessage(joinRelative(names)))
        }

        if (!opens(under.access, under.path)) {
          throw new PcpError(
            "forbidden",
            `${joinRelative(names) || "The store's top"} holds a folder the owner is asked about first, and this call was not the one they were asked about.`,
          )
        }
      }
    },
    spellingCounts(names) {
      return (
        !levels.has(joinRelative(names).normalize("NFC")) &&
        levelsUnder(levels, names).length === 0 &&
        levelsUnder(levels, names.slice(0, -1)).length > 0
      )
    },
    shows(names) {
      return levelAt(levels, names).access !== "blocked"
    },
    enters(names) {
      const { access, at } = levelAt(levels, names)

      if (opens(access, at)) return true

      if (access === "ask") skipped.add(joinRelative(names))
      return false
    },
    passedOver: () => [...skipped].sort(),
    passedAt(names) {
      const { access, at } = levelAt(levels, names)
      return access === "ask" && opens(access, at)
    },
  }
}

// ---- The owner's levels ------------------------------------------------------

export type FolderLevelView = {
  id: string
  storeId: string
  /** The folder's path below the store's top; "" the top. */
  path: string
  /** The token it is for; null for all tokens. */
  tokenId: string | null
  access: FolderAccess
}

/** Every level of a store (or of the vault), for the owner's pages. */
export async function listFolderLevels(
  ctx: VaultContext,
  { storeId, tokenId }: { storeId?: string; tokenId?: string | null } = {},
  client: Prisma.TransactionClient = db(),
): Promise<FolderLevelView[]> {
  const rows = await client.folderLevel.findMany({
    where: {
      vaultId: ctx.vaultId,
      ...(storeId ? { serverId: storeId } : {}),
      ...(tokenId !== undefined ? { tokenId } : {}),
    },
    select: {
      id: true,
      serverId: true,
      tokenId: true,
      sealed: true,
      access: true,
    },
  })

  return rows
    .flatMap((row) =>
      isAccess(row.access)
        ? [
            {
              id: row.id,
              storeId: row.serverId,
              path: openPath(ctx, row),
              tokenId: row.tokenId,
              access: row.access,
            },
          ]
        : [],
    )
    .sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Sets (or with null clears) a folder's level for a token or for all
 * tokens: the owner's alone (their pages, their answer to a request). The
 * store must be one of the vault's stores, the token one of its tokens.
 */
export async function writeFolderLevel(
  ctx: VaultContext,
  {
    storeId,
    path: raw,
    tokenId,
    access,
  }: {
    storeId: string
    path: string
    tokenId: string | null
    access: FolderAccess | null
  },
): Promise<void> {
  if (access !== null && !isAccess(access)) {
    throw invalid("A folder's level is allowed, ask or blocked.")
  }

  const path = normalizeFolderPath(raw)
  const store = await db().mcpServer.findFirst({
    where: { id: storeId, vaultId: ctx.vaultId, kind: "storage" },
    select: { id: true },
  })

  if (!store) {
    throw notFound("That store")
  }

  if (tokenId !== null) {
    const token = await db().apiToken.findFirst({
      where: { id: tokenId, vaultId: ctx.vaultId },
      select: { id: true },
    })

    if (!token) {
      throw notFound("That token")
    }
  }

  const pathKey = pathKeyOf(ctx, storeId, path)
  const tokenKey = tokenId ?? ALL_TOKENS
  const where = {
    serverId_tokenKey_pathKey: { serverId: storeId, tokenKey, pathKey },
  }

  if (access === null) {
    await db().folderLevel.deleteMany({
      where: { vaultId: ctx.vaultId, serverId: storeId, tokenKey, pathKey },
    })
    return
  }

  const existing = await db().folderLevel.findUnique({
    where,
    select: { id: true },
  })

  if (existing) {
    await db().folderLevel.update({
      where: { id: existing.id },
      data: { access },
    })
    return
  }

  const id = newId()
  await db().folderLevel.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      serverId: storeId,
      tokenId,
      tokenKey,
      pathKey,
      sealed: asBytes(encryptString(ctx.dek, path, aad(id))),
      access,
    },
  })
}

/**
 * Gives a token (or group of tokens) the folder levels another has and it
 * lacks (token-groups.ts), each sealed again for its new row.
 */
export async function addFolderLevelsOf(
  ctx: VaultContext,
  tx: Prisma.TransactionClient,
  sourceId: string,
  targetId: string,
): Promise<void> {
  const has = new Set(
    (await tx.folderLevel.findMany({ where: { tokenId: targetId } })).map(
      (row) => row.pathKey,
    ),
  )
  const rows = await tx.folderLevel.findMany({ where: { tokenId: sourceId } })

  await tx.folderLevel.createMany({
    data: rows
      .filter((row) => !has.has(row.pathKey))
      .map((row) => {
        const id = newId()
        return {
          id,
          vaultId: ctx.vaultId,
          serverId: row.serverId,
          tokenId: targetId,
          tokenKey: targetId,
          pathKey: row.pathKey,
          sealed: asBytes(encryptString(ctx.dek, openPath(ctx, row), aad(id))),
          access: row.access,
        }
      }),
  })
}

/**
 * An answer to a request that asked because of folders, for the token:
 * Always allow or Block writes the token's own level on each folder it
 * named (a kept file's folder too); never the tool's.
 */
export async function writeFolderAsk(
  ctx: VaultContext,
  tokenId: string,
  ask: FolderAsk,
  access: FolderAccess,
): Promise<void> {
  const seen = new Set<string>()

  for (const place of ask.places) {
    const key = placeKey(place.storeId, place.folder)
    if (seen.has(key)) continue
    seen.add(key)

    try {
      await writeFolderLevel(ctx, {
        storeId: place.storeId,
        path: place.folder,
        tokenId,
        access,
      })
    } catch (error) {
      // A store removed since takes its levels with it.
      if (!(error instanceof PcpError)) throw error
    }
  }
}

/** The places of a request as the owner reads them, one line each. */
export function folderAskLines(ask: FolderAsk | null): string[] {
  if (!ask || ask.places.length === 0) return []

  const where = (place: FolderPlace) =>
    `${place.folder === "" ? "the top" : place.folder} of ${place.store}`

  return ask.places.map((place) =>
    place.result
      ? `It hands on ${place.file ? `the file ${place.file}` : "a file"}, which came from ${where(place)}: you asked to be asked before files from there are used.`
      : `It reaches ${where(place)}, which you asked to be asked about first.`,
  )
}

/** The folders a request's answers name, for their buttons. */
export function folderAskName(ask: FolderAsk): string {
  const names = [
    ...new Set(
      ask.places.map((place) =>
        place.folder === "" ? place.store : place.folder,
      ),
    ),
  ]

  return names.join(", ")
}

/**
 * A store's levels for a token as the owner's pages read them, from the
 * rows `listFolderLevels` gave (the token's own winning, as
 * `loadFolderLevels`); `tokenId` null for all tokens alone, `groupId` the
 * group of tokens it is in.
 */
export function levelsOfViews(
  views: readonly FolderLevelView[],
  storeId: string,
  tokenId: string | null,
  groupId: string | null = null,
): StoreLevels {
  const levels: StoreLevels = new Map()

  // The most particular last, so it wins.
  for (const whose of new Set([null, groupId, tokenId])) {
    for (const view of views) {
      if (view.storeId === storeId && view.tokenId === whose) {
        levels.set(view.path, view.access)
      }
    }
  }

  return levels
}

/**
 * A folder's level for a token (or all tokens), as the owner's pages show
 * it: where it was set (`at`, the folder itself or one above it; null for
 * none, which is allowed) and whether it is the token's own there.
 */
export function folderLevelFor(
  views: readonly FolderLevelView[],
  storeId: string,
  tokenId: string | null,
  path: string,
  groupId: string | null = null,
): { access: FolderAccess; at: string | null; own: boolean } {
  const found = levelAt(
    levelsOfViews(views, storeId, tokenId, groupId),
    folderNames(path),
  )
  const own =
    tokenId !== null &&
    found.at !== null &&
    views.some(
      (view) =>
        view.storeId === storeId &&
        view.tokenId === tokenId &&
        view.path === found.at,
    )

  return { ...found, own }
}
