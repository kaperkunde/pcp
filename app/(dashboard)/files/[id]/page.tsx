import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"

import { PageColumn } from "@kaperkunde/ui/page"
import { PageHeader } from "@kaperkunde/ui/page"
import { StoreFolderLevels } from "@/components/folder-levels"
import { StorageBrowser } from "@/components/storage-browser"
import { StorageCard } from "@/components/storage-card"
import { ButtonLink, buttonVariants } from "@kaperkunde/ui/button"
import { Card } from "@kaperkunde/ui/card"
import { IconTile } from "@/components/ui/icon-tile"
import { listApiTokens } from "@/lib/core/api-tokens"
import { listTokenGroups } from "@/lib/core/token-groups"
import { isPcpError } from "@/lib/core/errors"
import {
  PAGE_UPLOAD_BYTES,
  previewOfName,
  TEXT_PREVIEW_BYTES,
  TEXT_SHOW_ALL_BYTES,
} from "@/lib/core/storage/browse"
import type { Listing } from "@/lib/core/storage/files"
import {
  folderLevelFor,
  listFolderLevels,
} from "@/lib/core/storage/folder-levels"
import { loadStorageRoot, storageRootView } from "@/lib/core/storage/roots"
import { withStorageFolder } from "@/lib/core/upstream"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "Files" }

/**
 * A store's file browser: one folder at a time (`?path=`), read when the
 * page loads (over SFTP for a storage folder, from the data folder for
 * PCP's own, decrypted in this request for an encrypted one), with
 * previews, download, upload, a new folder, rename or move and delete.
 * Every path is confined to the store as an assistant's is
 * (lib/core/storage/files.ts). Under the files, the store itself: where it
 * is and its conversion either way.
 */
export default async function StoreFilesPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireContext()
  const { id } = await params
  const query = await searchParams
  const path = typeof query.path === "string" ? query.path : ""

  const loaded = await loadStorageRoot(ctx, id).catch((error) => {
    if (isPcpError(error)) notFound()
    throw error
  })
  const view = storageRootView(loaded)
  const local = view.backend === "local"

  let listing: Listing | null = null
  let problem: string | null = null

  try {
    listing = await withStorageFolder(
      ctx,
      id,
      { publicUrl: await publicUrlFor(ctx) },
      (folder) => folder.list(path),
    )
  } catch (error) {
    if (!isPcpError(error) && !(error instanceof Error)) throw error
    problem = error.message.split("\n")[0]!
  }

  // Levels per folder (#238): this folder's, for all tokens and for each
  // token with one in this store, and every level the store has.
  const [assistants, groups, levels] = await Promise.all([
    listApiTokens(ctx),
    listTokenGroups(ctx),
    listFolderLevels(ctx, { storeId: id }),
  ])
  // A group of assistants has levels as a token does (token-groups.ts).
  const tokens = [
    ...assistants
      .filter((token) => token.revokedAt === null)
      .map(({ id, name }) => ({ id, name })),
    ...groups.map(({ id, name }) => ({ id, name: `${name} (group)` })),
  ]
  const groupOf = new Map(assistants.map((token) => [token.id, token.groupId]))
  const tokenName = new Map(
    [...assistants, ...tokens].map((token) => [token.id, token.name]),
  )
  const shownPath = listing?.path ?? ""
  const withLevels = [
    ...new Set(
      levels.flatMap((level) => (level.tokenId ? [level.tokenId] : [])),
    ),
  ].filter((tokenId) => tokenName.has(tokenId))
  const here = [
    { who: "All tokens", ...folderLevelFor(levels, id, null, shownPath) },
    ...withLevels.map((tokenId) => ({
      who: tokenName.get(tokenId)!,
      ...folderLevelFor(
        levels,
        id,
        tokenId,
        shownPath,
        groupOf.get(tokenId) ?? null,
      ),
    })),
  ].map(({ who, access, at }) => ({ who, access, at }))

  const crumbs = (listing?.path ?? "").split("/").filter(Boolean)
  const base = `/files/${id}`

  return (
    <PageColumn width="narrow">
      <PageHeader
        back={{ href: "/files", label: "Files" }}
        icon={<IconTile kind="storage" size="lg" />}
        title={loaded.server.name}
        description={
          <>
            {local ? (
              "PCP's own store, in its data folder on this machine"
            ) : (
              <>
                <code>{loaded.root.path}</code> on{" "}
                {loaded.host?.name ?? "an SSH server no longer in PCP"}
              </>
            )}
            {view.mode === "encrypted" ? ", encrypted" : ", plain"}
            {loaded.server.readOnly
              ? ". Read-only in PCP: you can look and download here."
              : "."}
          </>
        }
        action={
          <span className="flex flex-wrap items-center gap-2">
            {local ? (
              // A plain link: Next's would prefetch, and make, the zip.
              <a
                href={`/api/storage/${encodeURIComponent(id)}/zip`}
                download={`${loaded.server.name}.zip`}
                className={buttonVariants({ variant: "secondary", size: "sm" })}
              >
                Download all files
              </a>
            ) : null}
            <ButtonLink href={`/servers/${id}`} variant="secondary" size="sm">
              Settings
            </ButtonLink>
          </span>
        }
      />
      <nav
        aria-label="Folder"
        className="flex flex-wrap items-center gap-1 px-1 text-sm"
      >
        <Link href={base} className="text-primary hover:underline">
          Top
        </Link>
        {crumbs.map((name, index) => (
          <span key={index} className="flex items-center gap-1">
            <span className="text-muted-foreground">/</span>
            <Link
              href={`${base}?${new URLSearchParams({ path: crumbs.slice(0, index + 1).join("/") })}`}
              className="text-primary hover:underline"
              aria-current={index === crumbs.length - 1 ? "page" : undefined}
            >
              {name}
            </Link>
          </span>
        ))}
      </nav>
      {listing ? (
        <StorageBrowser
          storeId={id}
          path={listing.path}
          entries={listing.entries.map((entry) => ({
            ...entry,
            preview: entry.type === "file" ? previewOfName(entry.name) : null,
          }))}
          truncated={listing.truncated === true}
          readOnly={loaded.server.readOnly}
          limits={{
            uploadBytes: PAGE_UPLOAD_BYTES,
            textPreviewBytes: TEXT_PREVIEW_BYTES,
            textShowAllBytes: TEXT_SHOW_ALL_BYTES,
          }}
        />
      ) : (
        <Card className="p-5 text-sm text-destructive" role="alert">
          {problem}
        </Card>
      )}
      {listing ? (
        <StoreFolderLevels
          storeId={id}
          path={shownPath}
          tokens={tokens}
          here={here}
          levels={levels.map((level) => ({
            storeId: id,
            storeName: loaded.server.name,
            path: level.path,
            tokenId: level.tokenId,
            who:
              level.tokenId === null
                ? "All tokens"
                : (tokenName.get(level.tokenId) ?? "A token"),
            access: level.access,
          }))}
        />
      ) : null}
      <StorageCard view={view} browse={false} />
    </PageColumn>
  )
}
