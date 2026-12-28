"use client"

import { useActionState, useState, useTransition } from "react"

import { GroupLevelNote, useGroupScope } from "@/components/token-group-scope"
import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Input, Select } from "@kaperkunde/ui/input"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import {
  removeFolderLevelAction,
  setFolderLevelAction,
  setTokenFolderLevelAction,
  type FolderLevelResult,
} from "@/lib/actions/folder-levels"

/**
 * Levels per folder in a store (#238): set on a store's file browser for
 * the folder shown, or on an assistant's page for a folder of any store.
 * A folder without one takes the nearest folder above it that has one; a
 * token's own level wins over the one for all tokens.
 */

export type FolderAccessView = "allowed" | "ask" | "blocked"

const WORDS: Record<FolderAccessView, string> = {
  allowed: "Allowed",
  ask: "Ask first",
  blocked: "Blocked",
}

const VARIANT: Record<
  FolderAccessView,
  "secondary" | "warning" | "destructive"
> = {
  allowed: "secondary",
  ask: "warning",
  blocked: "destructive",
}

function where(path: string): string {
  return path === "" ? "the top" : path
}

function LevelBadge({ access }: { access: FolderAccessView }) {
  return <Badge variant={VARIANT[access]}>{WORDS[access]}</Badge>
}

function AccessSelect({ label }: { label: string }) {
  return (
    <Select name="access" aria-label={label} defaultValue="ask">
      <option value="allowed">Allow</option>
      <option value="ask">Ask first</option>
      <option value="blocked">Block</option>
      <option value="inherit">As the folder above</option>
    </Select>
  )
}

/** One level as a page lists it. */
export type FolderLevelItem = {
  storeId: string
  storeName: string
  path: string
  tokenId: string | null
  /** Whom it is for: a token's name, or "All tokens". */
  who: string
  access: FolderAccessView
}

function RemoveButton({
  item,
  onDone,
}: {
  item: FolderLevelItem
  onDone: (result: FolderLevelResult) => void
}) {
  const [pending, startTransition] = useTransition()

  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          onDone(
            await removeFolderLevelAction(
              item.storeId,
              item.path,
              item.tokenId,
            ),
          )
        })
      }
    >
      Remove
    </Button>
  )
}

/**
 * The store's file browser: the folder shown, its level for all tokens and
 * for each token that has one (set here or from a folder above), a form to
 * set one, and every level the store has.
 */
export function StoreFolderLevels({
  storeId,
  path,
  tokens,
  here,
  levels,
}: {
  storeId: string
  path: string
  tokens: Array<{ id: string; name: string }>
  /** This folder's level, for all tokens first, then each token with one. */
  here: Array<{
    who: string
    access: FolderAccessView
    /** The folder it was set on; null for none (allowed). */
    at: string | null
  }>
  levels: FolderLevelItem[]
}) {
  const [state, action] = useActionState<FolderLevelResult, FormData>(
    setFolderLevelAction.bind(null, storeId, path),
    { status: "idle" },
  )
  const [removed, setRemoved] = useState<FolderLevelResult>({ status: "idle" })

  return (
    <ListSection
      title="Levels for assistants"
      description="Whether assistants may reach this folder and what is in it: allowed, asked about first, or blocked. Folders under it follow it unless they have their own; an assistant's own level wins over the one for all tokens. A file from a folder that asks or is blocked is asked about or refused wherever an assistant hands it on. Your own pages here are not limited."
      footer={removed.status === "error" ? removed.error : undefined}
    >
      <List as="ul" aria-label={`Levels of ${where(path)}`}>
        {here.map((entry) => (
          <ListRow
            as="li"
            key={entry.who}
            title={entry.who}
            description={
              entry.at === null
                ? "No level set here or above: the tools' own levels decide."
                : entry.at === path
                  ? "Set on this folder."
                  : `From ${where(entry.at)}.`
            }
            trailing={<LevelBadge access={entry.access} />}
          />
        ))}
      </List>
      <List>
        <form
          action={action}
          className="flex flex-wrap items-end gap-3 px-4 py-3 text-sm"
          aria-label="Set a level"
        >
          <label className="flex min-w-40 flex-1 flex-col gap-1">
            <span className="text-xs text-muted-foreground">For</span>
            <Select name="token" defaultValue="">
              <option value="">All tokens</option>
              {tokens.map((token) => (
                <option key={token.id} value={token.id}>
                  {token.name}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-40 flex-1 flex-col gap-1">
            <span className="text-xs text-muted-foreground">
              {path === "" ? "The whole store" : path}
            </span>
            <AccessSelect label="Level" />
          </label>
          <SubmitButton size="sm">Save level</SubmitButton>
          <span className="basis-full">
            <FormError error={state.status === "error" ? state.error : null} />
            <FormNote message={state.status === "ok" ? state.message : null} />
          </span>
        </form>
      </List>
      {levels.length > 0 ? (
        <List as="ul" aria-label="Levels in this store">
          {levels.map((item) => (
            <ListRow
              as="li"
              key={`${item.path}\n${item.tokenId ?? ""}`}
              title={<span className="break-words">{where(item.path)}</span>}
              description={item.who}
              trailing={
                <span className="flex items-center gap-2">
                  <LevelBadge access={item.access} />
                  <RemoveButton item={item} onDone={setRemoved} />
                </span>
              }
            />
          ))}
        </List>
      ) : null}
    </ListSection>
  )
}

/**
 * An assistant's page: every folder with a level that counts for it, with
 * the level it gets there (its own, or for all tokens), and a form to set
 * its own on a folder of any store.
 */
export function TokenFolderLevels({
  tokenId,
  stores,
  levels,
  locked,
}: {
  tokenId: string
  stores: Array<{ id: string; name: string }>
  /** Each folder with a level for it; `who` says whose wins there. */
  levels: Array<
    FolderLevelItem & {
      /** Its level there now, the folders above included. */
      effective: FolderAccessView
      /** The level for all tokens, where the token's own overrides one. */
      overrides: FolderAccessView | null
      /** The level is its group's (token-groups.ts). */
      fromGroup: boolean
      /** Its group's level there, where the token's own overrides one. */
      inGroup: FolderAccessView | null
    }
  >
  locked: boolean
}) {
  const [state, action] = useActionState<FolderLevelResult, FormData>(
    setTokenFolderLevelAction.bind(null, tokenId),
    { status: "idle" },
  )
  const [removed, setRemoved] = useState<FolderLevelResult>({ status: "idle" })
  const isGroup = useGroupScope() === "group"
  const own = isGroup ? "This group's own" : "This assistant's own"

  if (stores.length === 0) return null

  return (
    <ListSection
      title="Store folders"
      description={
        isGroup
          ? "Folders of your stores these assistants may reach, are asked about first, or are blocked from, with the folders under them. The group's level wins over the one for all tokens."
          : "Folders of your stores this assistant may reach, is asked about first, or is blocked from, with the folders under them. Its own level wins over the one for all tokens."
      }
      footer={removed.status === "error" ? removed.error : undefined}
    >
      {levels.length > 0 ? (
        <List as="ul" aria-label="Folder levels">
          {levels.map((item) => (
            <ListRow
              as="li"
              key={`${item.storeId}\n${item.path}\n${item.tokenId ?? ""}`}
              title={
                <span className="break-words">
                  {item.storeName}: {where(item.path)}
                </span>
              }
              description={
                item.tokenId === null
                  ? "For all tokens"
                  : item.fromGroup
                    ? "Its group's"
                    : item.overrides
                      ? `${own}, over ${WORDS[item.overrides].toLowerCase()} for all tokens`
                      : own
              }
              trailing={
                <span className="flex flex-wrap items-center justify-end gap-2">
                  {item.tokenId !== null && !item.fromGroup && !locked ? (
                    <GroupLevelNote
                      tokenId={tokenId}
                      target={{
                        kind: "folder",
                        storeId: item.storeId,
                        path: item.path,
                      }}
                      label={`${item.storeName}: ${where(item.path)}`}
                      own
                      inGroup={
                        item.inGroup ? WORDS[item.inGroup].toLowerCase() : null
                      }
                    />
                  ) : null}
                  <LevelBadge access={item.effective} />
                  {item.tokenId !== null && !item.fromGroup && !locked ? (
                    <RemoveButton item={item} onDone={setRemoved} />
                  ) : null}
                </span>
              }
            />
          ))}
        </List>
      ) : null}
      {locked ? null : (
        <List>
          <form
            action={action}
            className="flex flex-wrap items-end gap-3 px-4 py-3 text-sm"
            aria-label="Set a folder's level"
          >
            <label className="flex min-w-32 flex-1 flex-col gap-1">
              <span className="text-xs text-muted-foreground">Store</span>
              <Select name="store" defaultValue={stores[0]!.id}>
                {stores.map((store) => (
                  <option key={store.id} value={store.id}>
                    {store.name}
                  </option>
                ))}
              </Select>
            </label>
            <label className="flex min-w-40 flex-1 flex-col gap-1">
              <span className="text-xs text-muted-foreground">Folder</span>
              <Input name="path" placeholder="Kevin/private (empty: the top)" />
            </label>
            <label className="flex min-w-32 flex-col gap-1">
              <span className="text-xs text-muted-foreground">Level</span>
              <AccessSelect label="Level" />
            </label>
            <SubmitButton size="sm">Save level</SubmitButton>
            <span className="basis-full">
              <FormError
                error={state.status === "error" ? state.error : null}
              />
              <FormNote
                message={state.status === "ok" ? state.message : null}
              />
            </span>
          </form>
        </List>
      )}
    </ListSection>
  )
}
