import { z } from "zod"

import type { VaultContext } from "../context"
import { asBytes, decryptString, encryptString, keyedHash } from "../crypto"
import { db } from "../db"
import { MAX_KEPT_CHAT_CHARS } from "./limits"

/**
 * The plain chats as PCP keeps them (`voice_chat`): encrypted whole, found
 * by a keyed hash of the phone's voice id, until the owner deletes the
 * conversation. Only what a chat needs to go on: what was asked, and of each
 * answer what was said and how far the owner heard it.
 */

const SaySchema = z.object({
  id: z.string(),
  text: z.string(),
  /** How many of its characters were heard; null: PCP does not know yet. */
  heard: z.number().int().min(0).nullable(),
  /** Code, which is shown and never said. */
  shown: z.string().optional(),
})

const EntrySchema = z.discriminatedUnion("by", [
  z.object({
    by: z.literal("owner"),
    /** The turn's id; "" for a line from before the chat (a handover). */
    id: z.string(),
    n: z.number().int(),
    text: z.string(),
  }),
  z.object({
    by: z.literal("model"),
    /** The newest turn it answers. */
    n: z.number().int(),
    says: z.array(SaySchema),
  }),
])

const RecordSchema = z.object({
  gateway: z.string(),
  model: z.string(),
  prompt: z.string().nullable(),
  firstLine: z.boolean(),
  lang: z.enum(["en", "nl"]),
  /** The last turns taken, by id, with their number: one that comes again is known. */
  taken: z.array(z.tuple([z.string(), z.number().int()])),
  /** When the turn that still has no answer was taken. */
  due: z.number().nullable(),
  entries: z.array(EntrySchema),
})

export type ChatRecord = z.infer<typeof RecordSchema>
export type ChatSay = z.infer<typeof SaySchema>

export const MAX_TAKEN_TURNS = 100

const aad = (id: string) => `voice_chat:${id}`
const sealed = (ctx: VaultContext, id: string, record: ChatRecord) =>
  asBytes(encryptString(ctx.dek, JSON.stringify(record), aad(id)))

const voiceKey = (ctx: VaultContext, voiceId: string) =>
  keyedHash(ctx.dek, "pcp voice chats", voiceId)

/** The same chat for the same start, also after PCP restarted. */
export const chatIdOf = (
  ctx: VaultContext,
  voiceId: string,
  switchId: string | null,
): string =>
  `chat_${keyedHash(ctx.dek, "pcp voice chat", `${voiceId}\n${switchId ?? ""}`).slice(0, 40)}`

/** One chat of this conversation, or the one it is at; null when none is. */
export async function readChat(
  ctx: VaultContext,
  voiceId: string,
  id: string | null = null,
): Promise<{ id: string; record: ChatRecord } | null> {
  const row = await db().voiceChat.findFirst({
    where: {
      vaultId: ctx.vaultId,
      voiceKey: voiceKey(ctx, voiceId),
      ...(id === null ? { current: true } : { id }),
    },
    orderBy: { updatedAt: "desc" },
  })
  if (!row) return null

  return {
    id: row.id,
    record: RecordSchema.parse(
      JSON.parse(decryptString(ctx.dek, Buffer.from(row.sealed), aad(row.id))),
    ),
  }
}

export async function addChat(
  ctx: VaultContext,
  voiceId: string,
  id: string,
  record: ChatRecord,
): Promise<void> {
  await db().voiceChat.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      voiceKey: voiceKey(ctx, voiceId),
      sealed: sealed(ctx, id, record),
    },
  })
}

/** Drops the oldest of a chat that outgrew what is kept. */
function bound(record: ChatRecord): void {
  const size = (entry: ChatRecord["entries"][number]) =>
    entry.by === "owner"
      ? entry.text.length
      : entry.says.reduce(
          (sum, { text, shown }) => sum + text.length + (shown?.length ?? 0),
          0,
        )
  let chars = record.entries.reduce((sum, entry) => sum + size(entry), 0)

  while (chars > MAX_KEPT_CHAT_CHARS && record.entries.length > 1) {
    chars -= size(record.entries.shift()!)
  }
  record.taken = record.taken.slice(-MAX_TAKEN_TURNS)
}

/** Never makes one: false where the owner deleted it meanwhile. */
export async function saveChat(
  ctx: VaultContext,
  id: string,
  record: ChatRecord,
): Promise<boolean> {
  bound(record)
  const { count } = await db().voiceChat.updateMany({
    where: { id, vaultId: ctx.vaultId },
    data: { sealed: sealed(ctx, id, record) },
  })
  return count > 0
}

/** Which of its chats a conversation is at; null: none, but a session. */
export async function markCurrentChat(
  ctx: VaultContext,
  voiceId: string,
  id: string | null,
): Promise<void> {
  const where = { vaultId: ctx.vaultId, voiceKey: voiceKey(ctx, voiceId) }
  await db().$transaction([
    db().voiceChat.updateMany({
      where: { ...where, current: true, ...(id ? { id: { not: id } } : {}) },
      data: { current: false },
    }),
    ...(id
      ? [
          db().voiceChat.updateMany({
            where: { ...where, id, current: false },
            data: { current: true },
          }),
        ]
      : []),
  ])
}

/** The conversation was deleted: all its chats go. Their ids. */
export async function deleteChats(
  ctx: VaultContext,
  voiceId: string,
): Promise<string[]> {
  const where = { vaultId: ctx.vaultId, voiceKey: voiceKey(ctx, voiceId) }
  const rows = await db().voiceChat.findMany({ where, select: { id: true } })
  await db().voiceChat.deleteMany({ where })
  return rows.map(({ id }) => id)
}

export const countChats = (ctx: VaultContext): Promise<number> =>
  db().voiceChat.count({ where: { vaultId: ctx.vaultId } })

/** Every chat of the vault: a phone that is gone deletes none any more. */
export async function deleteAllChats(ctx: VaultContext): Promise<number> {
  const { count } = await db().voiceChat.deleteMany({
    where: { vaultId: ctx.vaultId },
  })
  return count
}
