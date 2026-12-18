"use server"

import { revalidatePath } from "next/cache"

import { invalid } from "@/lib/core/errors"
import {
  writeFolderLevel,
  type FolderAccess,
} from "@/lib/core/storage/folder-levels"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { requireContext } from "@/lib/server/session"

/**
 * Levels per folder in a store (#238, lib/core/storage/folder-levels.ts):
 * the owner's alone, from a store's file browser or an assistant's page.
 * Nothing an assistant sends sets one.
 */

export type FolderLevelResult = ActionState<{ message?: string }>

function accessOf(raw: string): FolderAccess | null {
  if (raw === "" || raw === "inherit") return null
  if (raw === "allowed" || raw === "ask" || raw === "blocked") return raw

  throw invalid("Pick allow, ask first, block, or as the folder above.")
}

function revalidate(storeId: string, tokenId: string | null) {
  revalidatePath(`/files/${storeId}`)
  if (tokenId) revalidatePath(`/tokens/${tokenId}`)
  else revalidatePath("/tokens/[id]", "page")
}

const SAVED = (access: FolderAccess | null) =>
  access === null ? "Level removed." : "Level saved."

/** From a store's file browser: the folder shown, for a token or all. */
export async function setFolderLevelAction(
  storeId: string,
  path: string,
  _previous: FolderLevelResult,
  formData: FormData,
): Promise<FolderLevelResult> {
  const ctx = await requireContext()
  const tokenId = field(formData, "token") || null
  const result = await guarded(async () => {
    const access = accessOf(field(formData, "access"))
    await writeFolderLevel(ctx, { storeId, path, tokenId, access })
    return { message: SAVED(access) }
  })

  revalidate(storeId, tokenId)
  return result
}

/** From an assistant's page: a store and a folder in it, for that token. */
export async function setTokenFolderLevelAction(
  tokenId: string,
  _previous: FolderLevelResult,
  formData: FormData,
): Promise<FolderLevelResult> {
  const ctx = await requireContext()
  const storeId = field(formData, "store")
  const result = await guarded(async () => {
    if (!storeId) throw invalid("Pick a store.")

    const access = accessOf(field(formData, "access"))
    await writeFolderLevel(ctx, {
      storeId,
      path: field(formData, "path")
        .trim()
        .replace(/^\/+|\/+$/g, ""),
      tokenId,
      access,
    })
    return { message: SAVED(access) }
  })

  if (storeId) revalidate(storeId, tokenId)
  return result
}

/** Removes one level (a token's own, or for all tokens with null). */
export async function removeFolderLevelAction(
  storeId: string,
  path: string,
  tokenId: string | null,
): Promise<FolderLevelResult> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await writeFolderLevel(ctx, { storeId, path, tokenId, access: null })
    return { message: SAVED(null) }
  })

  revalidate(storeId, tokenId)
  return result
}
