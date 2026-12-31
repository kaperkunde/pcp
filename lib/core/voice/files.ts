import type { VaultContext } from "../context"
import { keyedHash } from "../crypto"
import { db } from "../db"
import { sentMediaType } from "../file-links"
import { bareType } from "../media-types"
import { loadResourceLimits } from "../resources/state"
import { keepBytes, resultName } from "../tool-results"
import { deviceChannel } from "./channel"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"
import { voiceCallMark } from "./file-marks"
import { MAX_FILE_NAME_CHARS, MAX_VOICE_FILE_BYTES } from "./limits"
import { cleanSpoken } from "./turn-text"
import type { TurnBody, TurnFile } from "./turns"

/**
 * Photos and files the owner sends along from their phone. Each is a kept
 * result (tool-results.ts), encrypted and gone after a day: the phone stores
 * it first and then posts the turn that names it, and the session gets a
 * handle. Its id comes from the conversation's and the phone's own id for it
 * under the vault's key, so the same file sent again is the same result, also
 * after PCP restarted, and nobody can guess one.
 */

/** Shaped as every other result's id. */
function resultIdOf(ctx: VaultContext, voiceId: string, fileId: string) {
  return keyedHash(ctx.dek, "pcp voice file", `${voiceId}\n${fileId}`)
    .slice(0, 32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")
}

/** The largest file a phone may send. */
export async function voiceFileBytes(): Promise<number> {
  const { fileBytes } = await loadResourceLimits()
  return Math.min(MAX_VOICE_FILE_BYTES, fileBytes)
}

/** A name that is only ever shown: no longer than one line of a turn. */
const shownName = (name: string) =>
  cleanSpoken([...cleanSpoken(name)].slice(0, MAX_FILE_NAME_CHARS).join(""))

const MEDIA_TYPE = /^[a-z0-9][\w.+-]*\/[a-z0-9][\w.+-]*$/

/** Keeps a file for the session of this conversation; again, it is a no-op. */
export async function keepVoiceFile(
  scope: VoiceScope,
  voiceId: string,
  fileId: string,
  file: { bytes: Buffer; contentType: string | null; name: string },
): Promise<void> {
  const { ctx, tokenId } = scope
  const channel = deviceChannel(ctx.vaultId, tokenId, voiceId)

  if (file.bytes.length === 0) {
    throw new VoiceError("validation", "The file is empty.")
  }

  const id = resultIdOf(ctx, voiceId, fileId)
  const known = () =>
    db().toolResult.count({ where: { id, expiresAt: { gt: new Date() } } })

  if ((await known()) > 0) return

  // One that ran out and is not cleaned up yet still holds the id.
  await db().toolResult.deleteMany({
    where: { id, expiresAt: { lte: new Date() } },
  })

  const name = shownName(file.name) || null

  try {
    await keepBytes(ctx, {
      id,
      voiceCall: voiceCallMark(ctx, voiceId),
      tokenId,
      serverId: null,
      toolName: "voice",
      bytes: file.bytes,
      mediaType: sentMediaType({
        asked: "",
        contentType: MEDIA_TYPE.test(bareType(file.contentType ?? ""))
          ? file.contentType
          : null,
        name,
        bytes: file.bytes,
      }),
      name,
    })
  } catch (error) {
    // Sent twice at once: the other one kept it.
    if ((await known()) === 0) throw error
  }

  // The owner deleted the conversation while the file was on its way.
  if (channel.deleted) {
    await deleteVoiceFiles(ctx, voiceId)
    throw new VoiceError("not_found", "That voice conversation was deleted.")
  }
}

/** The files a turn names, as the session gets them, in the phone's order. */
export async function turnFiles(
  ctx: VaultContext,
  voiceId: string,
  files: NonNullable<TurnBody["files"]>,
): Promise<TurnFile[]> {
  if (files.length === 0) return []

  const ids = files.map((file) => resultIdOf(ctx, voiceId, file.file_id))
  const rows = await db().toolResult.findMany({
    where: {
      id: { in: ids },
      vaultId: ctx.vaultId,
      expiresAt: { gt: new Date() },
    },
    select: {
      id: true,
      plainName: true,
      sealedName: true,
      mediaType: true,
      length: true,
      expiresAt: true,
    },
  })
  const byId = new Map(rows.map((row) => [row.id, row]))

  return files.map((file, index) => {
    const row = byId.get(ids[index]!)
    const name = (row && resultName(ctx, row)) || shownName(file.name) || "file"

    // Gone, as after a day: the turn still counts, and says so.
    return row
      ? {
          name,
          type: bareType(row.mediaType),
          size: row.length,
          file: { $result: row.id },
          readableUntil: row.expiresAt.toISOString(),
        }
      : { name }
  })
}

/** Whoever holds them by now: they go with the conversation. */
export async function deleteVoiceFiles(
  ctx: VaultContext,
  voiceId: string,
): Promise<void> {
  await db().toolResult.deleteMany({
    where: { vaultId: ctx.vaultId, voiceCall: voiceCallMark(ctx, voiceId) },
  })
}
