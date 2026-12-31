import type { CallToolResult } from "@modelcontextprotocol/server"

import type { VaultContext } from "./context"
import {
  asBytes,
  decrypt,
  decryptString,
  encrypt,
  encryptString,
} from "./crypto"
import { db } from "./db"
import { hostedCaps } from "./edition"
import { invalid, notFound, PassOnlyError, PcpError } from "./errors"
import { newId } from "./ids"
import { bareType, charsetOf, decodeText, isTextType } from "./media-types"
import { loadResourceLimits, resourceLimits } from "./resources/state"
import { openLinkName } from "./link-names"
import {
  openOrigin,
  originRefusal,
  sealOrigin,
  type FolderPass,
  type ResultOrigin,
} from "./storage/folder-levels"
import {
  openFromText,
  openText,
  sealText,
  sealToText,
  type Sealed,
} from "./sealed"
import { mayTakeVoiceFile } from "./voice/file-marks"

/**
 * Answers too long to hand to an assistant in one piece, and files that move
 * between tools. A tool's text, or a file's bytes, is kept whole for a day,
 * encrypted under the vault's data key. A long answer gives the assistant its
 * first page with a notice naming the result; read_result reads the rest a
 * slice at a time, and a handle ({"$result": id}) stands for the content in
 * the arguments of any later call, so it never has to pass through the
 * assistant. Only the token whose call produced a result can read or use
 * it, and nothing kept here is ever logged.
 *
 * Offsets and lengths of a text count UTF-16 code units, as JavaScript
 * strings do; those of bytes count bytes.
 */

/** The most an answer, or one read_result slice, carries. */
export const RESULT_PAGE_CHARS = 60_000
/*
 * The most kept of one text (past it the rest is dropped and said so) and
 * of one file (a larger one is refused, not cut), and what one token's
 * results hold together, follow the machine and the owner's settings
 * (lib/core/resources/): `resourceLimits()`.
 */
/**
 * Per token: the oldest results go first once this or the size limit is
 * passed. Texts count their characters and files their bytes. The row cap
 * allows for an answer that makes a handle of each of many fields.
 */
export const MAX_KEPT_RESULTS_PER_TOKEN = 300
/** What the cleanup leaves of a hosted PCP's total (`pruneKeptTotal`). */
const KEPT_TOTAL_LOW_SHARE = 0.8
export const RESULT_TTL_MS = 24 * 60 * 60_000
const MAX_NAME_CHARS = 255
const MAX_MEDIA_TYPE_CHARS = 200

/** Any media type; parameters (a charset) are allowed. */
export type ResultMediaType = string
export type ResultKind = "text" | "bytes"

export type KeptResult = {
  id: string
  kind: ResultKind
  mediaType: string
  name: string | null
  /** What was kept: characters of a text, bytes of a file. */
  length: number
  expiresAt: Date
  /** Characters past the most kept of one text that were not kept. */
  dropped: number
}

/** Keeps one long text for the token a call was made with. */
export type ResultKeeper = (input: {
  text: string
  mediaType: ResultMediaType
  name?: string | null
  serverId: string | null
  toolName: string
  /** A part keep named: put in arguments only, never read out (#149). */
  passOnly?: boolean
  /** The store folders it came from (#238). */
  origin?: ResultOrigin[]
}) => Promise<KeptResult>

/** Keeps one file's bytes for the token a call was made with. */
export type BytesKeeper = (input: {
  bytes: Buffer
  mediaType: ResultMediaType
  name: string | null
  serverId: string | null
  toolName: string
  passOnly?: boolean
  /** The store folders it came from (#238). */
  origin?: ResultOrigin[]
}) => Promise<KeptResult>

export type Keepers = { text: ResultKeeper; bytes: BytesKeeper }

function aad(id: string): string {
  return `tool_result:${id}`
}

/**
 * A kept file's name is sealed under the vault's key as
 * "tool_result:<id>:name" (#96); a row from before holds it in plain text
 * and nothing sealed.
 */
function nameAad(id: string): string {
  return `tool_result:${id}:name`
}

/** What a row stores for its name. */
export function sealedResultName(
  ctx: VaultContext,
  id: string,
  name: string | null,
): { plainName: null; sealedName: Sealed | null } {
  return {
    plainName: null,
    sealedName: name === null ? null : sealText(ctx.dek, nameAad(id), name),
  }
}

/**
 * The tool a result came from, sealed in its text column (#96) as
 * "tool_result:<id>:tool"; a row from before holds it in plain text.
 */
function toolAad(id: string): string {
  return `tool_result:${id}:tool`
}

/** What a row stores for the tool it came from. */
export function sealedResultTool(
  ctx: VaultContext,
  id: string,
  toolName: string,
): string {
  return sealToText(ctx.dek, toolAad(id), toolName.slice(0, 200))
}

/** The tool a row came from, opened (or as it was, from before). */
export function resultTool(
  ctx: VaultContext,
  row: { id: string; toolName: string },
): string {
  return openFromText(ctx.dek, toolAad(row.id), row.toolName)
}

/** A row's name, opened (or as it was, from before). */
export function resultName(
  ctx: VaultContext,
  row: { id: string; plainName: string | null; sealedName: Uint8Array | null },
): string | null {
  return row.sealedName
    ? openText(ctx.dek, nameAad(row.id), row.sealedName, "")
    : row.plainName
}

/** A file name without control characters or a path, or null. */
function cleanName(name: string | null | undefined): string | null {
  const clean = (name ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .split(/[\\/]/)
    .pop()!
    .trim()
    .slice(0, MAX_NAME_CHARS)

  return clean === "" ? null : clean
}

/** An index that does not split a surrogate pair. */
function safeCut(text: string, index: number): number {
  if (index <= 0 || index >= text.length) {
    return Math.max(0, Math.min(index, text.length))
  }

  const before = text.charCodeAt(index - 1)
  return before >= 0xd800 && before <= 0xdbff ? index - 1 : index
}

const MB = 1024 * 1024

/**
 * A hosted PCP's kept results, every token's together, may hold this much
 * (`hostedCaps().keptTotalMb`): what would pass it is not kept, and the
 * cleanup removes the oldest to make room (`pruneKeptTotal`).
 */
export class KeptFullError extends PcpError {
  constructor(capMb: number) {
    super(
      "state",
      `PCP's kept results are full (${NUMBER.format(capMb)} MB, every token's together), so this was not kept. Older results are removed within a day: ask again later, or for less at a time.`,
    )
    this.name = "KeptFullError"
  }
}

/** Refuses what would take the vault's kept results past the total. */
async function checkKeptTotal(
  vaultId: string,
  adding: number,
  now: Date,
): Promise<void> {
  const capMb = hostedCaps()?.keptTotalMb

  if (capMb === undefined) return

  const held = await db().toolResult.aggregate({
    where: { vaultId, expiresAt: { gt: now } },
    _sum: { length: true },
  })

  if ((held._sum.length ?? 0) + adding > capMb * MB) {
    throw new KeptFullError(capMb)
  }
}

/**
 * Past 80% of a hosted PCP's total, the oldest kept results are removed
 * until there is room again; the cleanup runs it.
 */
export async function pruneKeptTotal(now = new Date()): Promise<number> {
  const capMb = hostedCaps()?.keptTotalMb

  if (capMb === undefined) return 0

  const low = capMb * MB * KEPT_TOTAL_LOW_SHARE
  const held = await db().toolResult.groupBy({
    by: ["vaultId"],
    where: { expiresAt: { gt: now } },
    _sum: { length: true },
  })
  let removed = 0

  for (const vault of held) {
    let total = vault._sum.length ?? 0

    if (total <= low) continue

    const rows = await db().toolResult.findMany({
      where: { vaultId: vault.vaultId },
      select: { id: true, length: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })
    const gone: string[] = []

    for (const row of rows) {
      if (total <= low) break
      gone.push(row.id)
      total -= row.length
    }

    const { count } = await db().toolResult.deleteMany({
      where: { id: { in: gone } },
    })
    removed += count
  }

  return removed
}

async function store(
  ctx: VaultContext,
  input: {
    tokenId: string
    serverId: string | null
    toolName: string
    kind: ResultKind
    mediaType: string
    name: string | null
    length: number
    ciphertext: (id: string) => Buffer
    /** The id a handle already names (an upload by link); a new one otherwise. */
    id?: string
    passOnly?: boolean
    origin?: ResultOrigin[]
    voiceCall?: string
  },
  now: Date,
): Promise<{ id: string; expiresAt: Date }> {
  const id = input.id ?? newId()
  const expiresAt = new Date(now.getTime() + RESULT_TTL_MS)

  await checkKeptTotal(ctx.vaultId, input.length, now)

  await db().toolResult.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      tokenId: input.tokenId,
      serverId: input.serverId,
      toolName: sealedResultTool(ctx, id, input.toolName),
      kind: input.kind,
      ...sealedResultName(ctx, id, input.name),
      mediaType: input.mediaType.slice(0, MAX_MEDIA_TYPE_CHARS),
      length: input.length,
      ciphertext: asBytes(input.ciphertext(id)),
      passOnly: input.passOnly === true,
      origin: sealOrigin(ctx, id, input.origin),
      voiceCall: input.voiceCall ?? null,
      createdAt: now,
      expiresAt,
    },
  })

  await enforceTokenLimits(input.tokenId, now)

  return { id, expiresAt }
}

export async function keepResult(
  ctx: VaultContext,
  input: {
    tokenId: string
    serverId: string | null
    toolName: string
    text: string
    mediaType: ResultMediaType
    name?: string | null
    passOnly?: boolean
    origin?: ResultOrigin[]
  },
  now = new Date(),
): Promise<KeptResult> {
  const { textChars } = await loadResourceLimits()
  const end = safeCut(input.text, textChars)
  const text = input.text.slice(0, end)
  const name = cleanName(input.name)
  const mediaType = input.mediaType.slice(0, MAX_MEDIA_TYPE_CHARS)
  const { id, expiresAt } = await store(
    ctx,
    {
      tokenId: input.tokenId,
      serverId: input.serverId,
      toolName: input.toolName,
      kind: "text",
      mediaType,
      name,
      length: text.length,
      ciphertext: (id) => encryptString(ctx.dek, text, aad(id)),
      passOnly: input.passOnly,
      origin: input.origin,
    },
    now,
  )

  return {
    id,
    kind: "text",
    mediaType,
    name,
    length: text.length,
    expiresAt,
    dropped: input.text.length - text.length,
  }
}

/**
 * Keeps a file's bytes. One over the largest file (resourceLimits()) is
 * refused, not cut: half a PDF is no use to anyone.
 */
export async function keepBytes(
  ctx: VaultContext,
  input: {
    tokenId: string
    serverId: string | null
    toolName: string
    bytes: Buffer
    mediaType: ResultMediaType
    name: string | null
    passOnly?: boolean
    origin?: ResultOrigin[]
    /** A file of a voice conversation (voice/files.ts): its id and mark. */
    id?: string
    voiceCall?: string
  },
  now = new Date(),
): Promise<KeptResult> {
  const { fileBytes } = await loadResourceLimits()

  if (input.bytes.length > fileBytes) {
    throw invalid(
      `That is ${NUMBER.format(input.bytes.length)} bytes, more than PCP keeps of one file (${NUMBER.format(fileBytes)}). The owner can raise that in PCP's settings, under Resources.`,
    )
  }

  const name = cleanName(input.name)
  const mediaType = input.mediaType.slice(0, MAX_MEDIA_TYPE_CHARS)
  const { id, expiresAt } = await store(
    ctx,
    {
      tokenId: input.tokenId,
      serverId: input.serverId,
      toolName: input.toolName,
      kind: "bytes",
      mediaType,
      name,
      length: input.bytes.length,
      ciphertext: (id) => encrypt(ctx.dek, input.bytes, aad(id)),
      passOnly: input.passOnly,
      origin: input.origin,
      id: input.id,
      voiceCall: input.voiceCall,
    },
    now,
  )

  return {
    id,
    kind: "bytes",
    mediaType,
    name,
    length: input.bytes.length,
    expiresAt,
    dropped: 0,
  }
}

/** Drops expired results, then the token's oldest past its caps. */
async function enforceTokenLimits(tokenId: string, now: Date): Promise<void> {
  await db().toolResult.deleteMany({
    where: { tokenId, expiresAt: { lte: now } },
  })

  const rows = await db().toolResult.findMany({
    where: { tokenId },
    select: { id: true, length: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  })
  const { keptBytesPerToken } = resourceLimits()
  const over: string[] = []
  let total = 0

  rows.forEach((row, index) => {
    total += row.length

    if (
      index >= MAX_KEPT_RESULTS_PER_TOKEN ||
      (index > 0 && total > keptBytesPerToken)
    ) {
      over.push(row.id)
    }
  })

  if (over.length > 0) {
    await db().toolResult.deleteMany({ where: { id: { in: over } } })
  }
}

export function resultKeeper(
  ctx: VaultContext,
  tokenId: string,
  from?: () => ResultOrigin[],
): ResultKeeper {
  return (input) =>
    keepResult(ctx, {
      tokenId,
      ...input,
      origin: withOrigins(input.origin, from),
    })
}

/**
 * The token's keepers. `from`: the store folders of the kept files the
 * call was handed (an opener's `origins`), which what it keeps carries on
 * (#238): a file made from one stays under its folder's level.
 */
export function resultKeepers(
  ctx: VaultContext,
  tokenId: string,
  from?: () => ResultOrigin[],
): Keepers {
  return {
    text: resultKeeper(ctx, tokenId, from),
    bytes: (input) =>
      keepBytes(ctx, {
        tokenId,
        ...input,
        origin: withOrigins(input.origin, from),
      }),
  }
}

function withOrigins(
  own: ResultOrigin[] | undefined,
  from: (() => ResultOrigin[]) | undefined,
): ResultOrigin[] | undefined {
  const carried = from?.() ?? []
  const all = [...(own ?? []), ...carried]

  return all.length > 0 ? all : undefined
}

/**
 * What an answer shows in place of a kept value, and what a later call names
 * to use it: {"$result": id, ...}. Text carries its length and the start of
 * it (`preview`, when the caller has one); a file carries its size.
 */
export type ResultHandle = {
  $result: string
  type: string
  length?: number
  size?: number
  name?: string
  preview?: string
  readableUntil: string
}

export function handleOf(kept: KeptResult, preview?: string): ResultHandle {
  return {
    $result: kept.id,
    type: kept.mediaType,
    ...(kept.kind === "bytes"
      ? { size: kept.length }
      : { length: kept.length }),
    ...(kept.name ? { name: kept.name } : {}),
    ...(preview ? { preview } : {}),
    readableUntil: kept.expiresAt.toISOString(),
  }
}

/**
 * Files that arrived through an upload link (lib/core/file-links.ts, or an
 * upload page's, lib/core/upload-links.ts) whose
 * handles name these ids, kept now as the token's results under those ids.
 * The link holds the file under a key of its own, which only the vault's
 * key unwraps: so it becomes a result the first time the token, holding the
 * vault's key, uses its handle. Each is taken once, in a transaction that
 * removes the link (or marks it taken, for one a store gets as well), so
 * two calls at once keep it once.
 */
async function claimUploads(
  ctx: VaultContext,
  tokenId: string,
  ids: string[],
  now: Date,
): Promise<void> {
  const links = await db().fileLink.findMany({
    where: {
      vaultId: ctx.vaultId,
      tokenId,
      kind: "upload",
      resultId: { in: ids },
      receivedAt: { not: null },
      claimedAt: null,
      expiresAt: { gt: now },
    },
  })

  for (const link of links) {
    if (!link.wrappedKey || !link.ciphertext) {
      continue
    }

    const key = decrypt(
      ctx.dek,
      Buffer.from(link.wrappedKey),
      `file_link_key:${link.id}`,
    )
    const bytes = decrypt(
      key,
      Buffer.from(link.ciphertext),
      `file_link:${link.id}`,
    )
    // Before the link is taken, so it waits for room.
    await checkKeptTotal(ctx.vaultId, bytes.length, now)
    const claimed = await db().$transaction(async (tx) => {
      // One that goes to a store too stays until its day is up, saying
      // where it went (store-uploads.ts); its bytes go once it is there.
      const { count } = link.storeId
        ? await tx.fileLink.updateMany({
            where: { id: link.id, claimedAt: null },
            data: {
              claimedAt: now,
              ...(link.deliveredAt ? { ciphertext: null } : {}),
            },
          })
        : await tx.fileLink.deleteMany({
            where: { id: link.id },
          })

      if (count === 0) {
        return false
      }

      await tx.toolResult.create({
        data: {
          id: link.resultId,
          vaultId: ctx.vaultId,
          tokenId,
          serverId: null,
          // An upload page's file, or a receive_file link's.
          toolName: sealedResultTool(
            ctx,
            link.resultId,
            link.uploadLinkId ? "create_upload_link" : "receive_file",
          ),
          kind: "bytes",
          ...sealedResultName(
            ctx,
            link.resultId,
            cleanName(openLinkName(key, link)),
          ),
          mediaType: link.mediaType.slice(0, MAX_MEDIA_TYPE_CHARS),
          length: bytes.length,
          ciphertext: asBytes(encrypt(ctx.dek, bytes, aad(link.resultId))),
          createdAt: now,
          expiresAt: new Date(now.getTime() + RESULT_TTL_MS),
        },
      })
      return true
    })

    if (claimed) {
      await enforceTokenLimits(tokenId, now)
    }
  }
}

/**
 * Files the owner sent along in a voice conversation (voice/files.ts) whose
 * handles name these ids. The phone's token keeps them, since no session may
 * be on the call yet: each becomes the result of the first token of that
 * conversation that uses its handle. The bytes stay as they are, under the
 * vault's key.
 */
async function claimVoiceFiles(
  ctx: VaultContext,
  tokenId: string,
  ids: string[],
  now: Date,
): Promise<void> {
  const rows = await db().toolResult.findMany({
    where: {
      id: { in: ids },
      vaultId: ctx.vaultId,
      voiceCall: { not: null },
      token: { voiceDevice: true, revokedAt: null },
      expiresAt: { gt: now },
    },
    select: { id: true, tokenId: true, voiceCall: true },
  })

  for (const row of rows) {
    if (!mayTakeVoiceFile(ctx, tokenId, row.voiceCall!)) continue

    const { count } = await db().toolResult.updateMany({
      where: { id: row.id, tokenId: row.tokenId },
      data: { tokenId },
    })
    if (count > 0) await enforceTokenLimits(tokenId, now)
  }
}

/** A kept result, opened for use as an argument or an attachment. */
export type OpenedResult = {
  id: string
  kind: ResultKind
  mediaType: string
  name: string | null
  /** Characters of a text, bytes of a file. */
  length: number
  /**
   * A part keep named (#149): only what puts it in a tool's arguments
   * (resultOpener) and the owner's page open it; every reader refuses it
   * (`refusePassOnly`).
   */
  passOnly: boolean
  /** The store folders it came from (#238); none for most. */
  origin: ResultOrigin[]
  /** The text; a file that is not a text type refuses. */
  text(): string
  /** The bytes; a text as UTF-8. */
  bytes(): Buffer
}

export type ResultOpener = (id: string) => Promise<OpenedResult | null>

/**
 * What a kept result is opened for, by the levels of the store folders it
 * came from (#238, storage/folder-levels.ts originRefusal): `use`, handed
 * on in a call's arguments (the default, the strictest: every folder allows
 * it, or the owner allowed it for this call, `pass`); `read`, read out to
 * the assistant (read_result, view_image, pcp.read, a link), which an
 * Allow once of the get_file that kept it also covers; `owner`, for the
 * owner's own page, a value they agreed to, and PCP's own masks.
 */
export type OpenAs =
  { as: "use"; pass?: FolderPass } | { as: "read" } | { as: "owner" }

/**
 * A kept result for the token that kept it; another token's, another
 * vault's, an expired one and an unknown id are all null. One from a store
 * folder whose level does not let it be opened as asked (`open`) is
 * refused, before it is decrypted.
 */
export async function openResult(
  ctx: VaultContext,
  input: { tokenId: string; id: string },
  now = new Date(),
  open: OpenAs = { as: "use" },
): Promise<OpenedResult | null> {
  // An id left out would match every row to Prisma: none is none.
  if (typeof input.id !== "string" || input.id === "") {
    return null
  }

  const find = () =>
    db().toolResult.findFirst({
      where: {
        id: input.id,
        vaultId: ctx.vaultId,
        tokenId: input.tokenId,
        expiresAt: { gt: now },
      },
    })
  let row = await find()

  if (!row) {
    await claimUploads(ctx, input.tokenId, [input.id], now)
    await claimVoiceFiles(ctx, input.tokenId, [input.id], now)
    row = await find()
  }

  if (!row) {
    return null
  }

  const origin = openOrigin(ctx, row)

  if (open.as !== "owner") {
    const refused = await originRefusal(ctx, input.tokenId, row.id, origin, {
      as: open.as,
      ...(open.as === "use" && open.pass ? { pass: open.pass } : {}),
    })

    if (refused) {
      throw new PcpError("forbidden", refused)
    }
  }

  const base = {
    id: row.id,
    kind: row.kind as ResultKind,
    mediaType: row.mediaType,
    name: resultName(ctx, row),
    length: row.length,
    passOnly: row.passOnly,
    origin,
  }

  if (row.kind === "bytes") {
    const bytes = decrypt(ctx.dek, Buffer.from(row.ciphertext), aad(row.id))

    return {
      ...base,
      text: () => {
        if (!isTextType(row.mediaType)) {
          throw invalid(
            `Result ${row.id} is ${bareType(row.mediaType)}, not text: pass it as base64 instead.`,
          )
        }

        return decodeText(bytes, charsetOf(row.mediaType))
      },
      bytes: () => bytes,
    }
  }

  const text = decryptString(ctx.dek, Buffer.from(row.ciphertext), aad(row.id))

  return { ...base, text: () => text, bytes: () => Buffer.from(text, "utf8") }
}

/**
 * Refuses to read out a result that holds a part keep named (#149): every
 * reader calls it (read_result, the pcp://results resource, pcp.read and
 * its kin, view_image, links, a capability's input); only what puts a
 * handle in a tool's arguments and the owner's page do not.
 */
export function refusePassOnly(result: { id: string; passOnly: boolean }) {
  if (result.passOnly) {
    throw new PassOnlyError(result.id)
  }
}

/** An opener that also says the store folders of what it opened (#238). */
export type TrackedOpener = ResultOpener & {
  /** The folders of every result it opened, for what the call keeps. */
  origins: () => ResultOrigin[]
}

/**
 * The opener a call's handles are put in its arguments with, for the
 * token: `use` (above), with what the owner allowed for the call (`pass`).
 */
export function resultOpener(
  ctx: VaultContext,
  tokenId: string,
  { pass }: { pass?: FolderPass } = {},
): TrackedOpener {
  const seen: ResultOrigin[] = []
  const opener = async (id: string) => {
    const opened = await openResult(ctx, { tokenId, id }, new Date(), {
      as: "use",
      ...(pass ? { pass } : {}),
    })

    if (opened) {
      // A copy the owner allowed for this call may be read out after.
      const allowed = pass?.results.has(id) === true
      seen.push(
        ...opened.origin.map((origin) =>
          allowed ? { ...origin, r: true as const } : origin,
        ),
      )
    }

    return opened
  }

  return Object.assign(opener, { origins: () => [...seen] })
}

export type ResultInfo =
  | { id: string; found: false }
  | {
      id: string
      found: true
      kind: ResultKind
      mediaType: string
      name: string | null
      length: number
      serverId: string | null
      toolName: string
      createdAt: Date
      expiresAt: Date
      /** A part keep named: never read out (`refusePassOnly`). */
      passOnly: boolean
    }

/** What is known of each id for the token, in the order given; no content. */
export async function describeResults(
  ctx: VaultContext,
  tokenId: string,
  ids: string[],
  now = new Date(),
): Promise<ResultInfo[]> {
  if (ids.length === 0) {
    return []
  }

  const query = () =>
    db().toolResult.findMany({
      where: {
        id: { in: ids },
        vaultId: ctx.vaultId,
        tokenId,
        expiresAt: { gt: now },
      },
      select: {
        id: true,
        kind: true,
        mediaType: true,
        plainName: true,
        sealedName: true,
        length: true,
        serverId: true,
        toolName: true,
        createdAt: true,
        expiresAt: true,
        passOnly: true,
      },
    })
  let rows = await query()

  if (rows.length < ids.length) {
    const found = new Set(rows.map((row) => row.id))
    const missing = ids.filter((id) => !found.has(id))
    await claimVoiceFiles(ctx, tokenId, missing, now)
    await claimUploads(ctx, tokenId, missing, now).catch((error: unknown) => {
      // No room for it yet: it reads as not found until there is.
      if (!(error instanceof KeptFullError)) throw error
    })
    rows = await query()
  }

  const byId = new Map(rows.map((row) => [row.id, row]))

  return ids.map((id): ResultInfo => {
    const row = byId.get(id)

    if (!row) {
      return { id, found: false }
    }

    const { plainName: _plain, sealedName: _sealed, ...rest } = row
    return {
      ...rest,
      toolName: resultTool(ctx, row),
      name: resultName(ctx, row),
      found: true,
      kind: row.kind as ResultKind,
    }
  })
}

export type ResultSlice = {
  id: string
  kind: ResultKind
  name: string | null
  /** Where the slice starts. */
  offset: number
  text: string
  total: number
  mediaType: string
  expiresAt: Date
  /** With find: where the text was found, or null when it was not. */
  foundAt: number | null
  /** A file that is not text: no slice is given, only what it is. */
  binary: boolean
}

/**
 * One slice of a kept result. Another token's result, another vault's, and
 * an expired one all read as not found. A file of a text type is decoded and
 * read like a text; any other file is described, not shown.
 */
export async function readResult(
  ctx: VaultContext,
  input: {
    tokenId: string
    id: string
    offset?: number
    length?: number
    find?: string
  },
  now = new Date(),
): Promise<ResultSlice> {
  const opened = await openResult(ctx, input, now, { as: "read" })

  if (!opened) {
    throw notFound("That result")
  }

  refusePassOnly(opened)

  const row = await db().toolResult.findFirst({
    where: { id: opened.id },
    select: { expiresAt: true },
  })
  const expiresAt = row?.expiresAt ?? now
  const common = {
    id: opened.id,
    kind: opened.kind,
    name: opened.name,
    mediaType: opened.mediaType,
    expiresAt,
  }

  if (opened.kind === "bytes" && !isTextType(opened.mediaType)) {
    return {
      ...common,
      offset: 0,
      text: "",
      total: opened.length,
      foundAt: null,
      binary: true,
    }
  }

  const text = opened.text()
  const length = Math.min(
    Math.max(1, Math.floor(input.length ?? RESULT_PAGE_CHARS)),
    RESULT_PAGE_CHARS,
  )
  let start = Math.min(Math.max(0, Math.floor(input.offset ?? 0)), text.length)
  let foundAt: number | null = null

  if (input.find !== undefined) {
    const at = text.indexOf(input.find, start)

    if (at === -1) {
      return {
        ...common,
        offset: start,
        text: "",
        total: text.length,
        foundAt: null,
        binary: false,
      }
    }

    foundAt = at
    start = at
  }

  const end = safeCut(text, start + length)

  return {
    ...common,
    offset: start,
    text: text.slice(start, end > start ? end : start + length),
    total: text.length,
    foundAt,
    binary: false,
  }
}

/** Results past their day; run at boot beside the other prunes. */
export async function pruneToolResults(now = new Date()): Promise<number> {
  const { count } = await db().toolResult.deleteMany({
    where: { expiresAt: { lte: now } },
  })

  return count
}

const NUMBER = new Intl.NumberFormat("en-US")

/** The line that follows a long answer's shortened text. */
export function resultNotice(kept: KeptResult): string {
  const dropped =
    kept.dropped > 0
      ? ` Only its first ${NUMBER.format(kept.length)} characters were kept; the last ${NUMBER.format(kept.dropped)} are gone.`
      : ""

  return `… (PCP kept the whole answer: ${NUMBER.format(kept.length)} characters as result ${kept.id}, readable until ${kept.expiresAt.toISOString()}. What is above is shortened; call read_result with that id to read the whole of it, from any offset or from where a text appears.${dropped})`
}

/** The line that follows a shortened answer PCP had no room to keep. */
export function notKeptNotice(error: KeptFullError): string {
  return `… (PCP did not keep the whole answer. ${error.message} What is above is all there is of it.)`
}

/** The notices in a result's text, so a shortened copy can keep them. */
export function resultNotices(texts: string[]): string[] {
  return texts.flatMap(
    (text) =>
      text.match(
        /… \(PCP kept the whole answer: [^\n]*\)|… \(PCP did not keep the whole answer\. [^\n]*\)|PCP kept \d+ values? of this answer as results[^\n]*/g,
      ) ?? [],
  )
}

function mediaTypeOf(text: string): ResultMediaType {
  const start = text.trimStart()[0]

  if (start === "{" || start === "[") {
    try {
      JSON.parse(text)
      return "application/json"
    } catch {
      // Text that only looks like JSON.
    }
  }

  return "text/plain"
}

function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n\n")
}

function fits(result: CallToolResult): boolean {
  return (
    (result.content ?? []).every(
      (block) =>
        block.type !== "text" || block.text.length <= RESULT_PAGE_CHARS,
    ) &&
    (result.structuredContent === undefined ||
      (JSON.stringify(result.structuredContent)?.length ?? 0) <=
        RESULT_PAGE_CHARS)
  )
}

/**
 * An upstream answer as an assistant receives it: `shown`, already shaped to
 * fit (lib/core/answers.ts previews or cuts what is too long). When that
 * left something out, the whole answer (`whole`, shaped the same way but not
 * cut) is kept for the token and a notice after `shown` names it, so the
 * assistant can read the rest with read_result instead of losing it.
 */
export async function keepWholeAnswer(
  {
    raw,
    shown,
    whole,
  }: {
    /** What the upstream answered. */
    raw: CallToolResult
    shown: CallToolResult
    /** The answer shaped as asked, but not cut: made only when needed. */
    whole: () => CallToolResult
  },
  keep: ResultKeeper,
  context: { serverId: string | null; toolName: string },
): Promise<CallToolResult> {
  if (fits(raw)) {
    return shown
  }

  const text = textOf(whole())

  if (text.length <= RESULT_PAGE_CHARS) {
    return shown
  }

  let notice: string

  try {
    notice = resultNotice(
      await keep({ ...context, text, mediaType: mediaTypeOf(text) }),
    )
  } catch (error) {
    if (!(error instanceof KeptFullError)) throw error
    notice = notKeptNotice(error)
  }

  return {
    ...shown,
    content: [...(shown.content ?? []), { type: "text", text: notice }],
  }
}
