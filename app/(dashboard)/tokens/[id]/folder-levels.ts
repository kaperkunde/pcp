import {
  folderLevelFor,
  type FolderLevelView,
} from "@/lib/core/storage/folder-levels"

/**
 * The folder levels (#238) that count for a token, or for a group of
 * tokens, as its page lists them: its own, its group's where it has none of
 * its own, and those for all tokens where neither has one.
 */
export function countedFolderLevels(
  levels: readonly FolderLevelView[],
  stores: ReadonlyArray<{ id: string; name: string }>,
  token: { id: string; name: string; groupId: string | null },
) {
  const storeName = new Map(stores.map((store) => [store.id, store.name]))
  // Whose level counts at a folder: the first of these that has one.
  const scopes = [token.id, ...(token.groupId ? [token.groupId] : []), null]
  const levelOf = (scope: string | null, at: FolderLevelView) =>
    levels.find(
      (level) =>
        level.tokenId === scope &&
        level.storeId === at.storeId &&
        level.path === at.path,
    )

  return levels
    .filter(
      (level) =>
        storeName.has(level.storeId) &&
        level === scopes.map((scope) => levelOf(scope, level)).find(Boolean),
    )
    .map((level) => {
      const own = level.tokenId === token.id

      return {
        storeId: level.storeId,
        storeName: storeName.get(level.storeId)!,
        path: level.path,
        tokenId: level.tokenId,
        who: level.tokenId === null ? "All tokens" : token.name,
        access: level.access,
        effective: folderLevelFor(
          levels,
          level.storeId,
          token.id,
          level.path,
          token.groupId,
        ).access,
        overrides: own ? (levelOf(null, level)?.access ?? null) : null,
        fromGroup: level.tokenId !== null && !own,
        inGroup:
          own && token.groupId
            ? (levelOf(token.groupId, level)?.access ?? null)
            : null,
      }
    })
}
