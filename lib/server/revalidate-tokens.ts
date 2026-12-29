import { revalidatePath } from "next/cache"

/**
 * Every page that shows a token's permissions: a level for all tokens shows
 * on each, and a group's (lib/core/token-groups.ts) on every member's.
 */
export function revalidateTokenPages(): void {
  revalidatePath("/tokens")
  revalidatePath("/tokens/[id]", "page")
  revalidatePath("/tokens/[id]/advanced", "page")
  revalidatePath("/tokens/groups/[id]", "page")
}
