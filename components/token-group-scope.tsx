"use client"

import { createContext, useContext, useState, useTransition } from "react"

import { Button } from "@kaperkunde/ui/button"
import { FormError } from "@kaperkunde/ui/form-status"
import {
  followGroupLevelAction,
  shareWithGroupAction,
} from "@/lib/actions/token-groups"
import type { LevelTarget } from "@/lib/core/token-groups"
import type { ActionState } from "@/lib/server/action-state"

/**
 * Whose permissions a page shows: a group's, those of a token in a group,
 * or (null) those of a token on its own. The rows that set a level are the
 * same for all three; what differs reads it from here.
 */
type GroupScope = "group" | "member" | null

const Scope = createContext<GroupScope>(null)

export function TokenGroupScope({
  scope,
  children,
}: {
  scope: GroupScope
  children: React.ReactNode
}) {
  return <Scope.Provider value={scope}>{children}</Scope.Provider>
}

export function useGroupScope(): GroupScope {
  return useContext(Scope)
}

/**
 * Beside a level of a token in a group: where it comes from. One it follows
 * says so; its own can go back to the group's, or be shared with the group,
 * as a memory is. Nothing for any other token.
 */
export function GroupLevelNote({
  tokenId,
  target,
  label,
  own,
  inGroup,
  canShare = true,
}: {
  tokenId: string
  target: LevelTarget
  /** What the level is of, read out by a screen reader. */
  label: string
  /** The token has a level of its own there. */
  own: boolean
  /** The group's level in words; null where the group has none. */
  inGroup: string | null
  /** False where its own is no level to share: a site that goes by method. */
  canShare?: boolean
}) {
  const scope = useGroupScope()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  if (scope !== "member" || (!own && inGroup === null)) {
    return null
  }

  if (!own) {
    return <span className="text-xs text-muted-foreground">from its group</span>
  }

  function run(
    action: (tokenId: string, target: LevelTarget) => Promise<ActionState>,
  ) {
    startTransition(async () => {
      const result = await action(tokenId, target)
      setError(result.status === "error" ? result.error : null)
    })
  }

  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span>Its own{inGroup ? ` (its group: ${inGroup})` : ""}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={pending}
        onClick={() => run(followGroupLevelAction)}
        aria-label={`Use the group's level for ${label}`}
      >
        Use the group&apos;s
      </Button>
      {canShare ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={() => run(shareWithGroupAction)}
          aria-label={`Share the level for ${label} with the group`}
        >
          Share with the group
        </Button>
      ) : null}
      <FormError error={error} className="basis-full" />
    </span>
  )
}
