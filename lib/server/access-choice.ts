import type { MemoryAccess } from "@/lib/core/memories"

/**
 * Who a memory or a skill is given to, as a page's select says it: `all`,
 * `group:<id>`, or a token's id.
 */
export function accessOf(value: string): MemoryAccess {
  if (value === "all") {
    return { to: "all" }
  }

  return value.startsWith("group:")
    ? { to: "group", groupId: value.slice("group:".length) }
    : { to: "token", tokenId: value }
}
