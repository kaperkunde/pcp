"use server"

import { revalidatePath } from "next/cache"

import { removePage } from "@/lib/core/pages/pages"
import { type ActionState, guarded } from "@/lib/server/action-state"
import { requireContext } from "@/lib/server/session"

/** Takes a published web page down (lib/core/pages/), from the Files page. */
export async function removePageAction(id: string): Promise<ActionState> {
  const ctx = await requireContext()
  const result = await guarded(async () => {
    await removePage(ctx, id)
    return {}
  })

  revalidatePath("/files")
  return result
}
