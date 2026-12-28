"use client"

import { useState, useTransition } from "react"

import { GroupLevelNote } from "@/components/token-group-scope"
import { Button } from "@kaperkunde/ui/button"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { removeScriptSiteAction } from "@/lib/actions/browser-scripts"
import type { ActionState } from "@/lib/server/action-state"

/**
 * The sites where you allowed or blocked this token's scripts in the
 * browser (its evaluate tool), each with a way to take it back: it asks
 * you again there.
 */
export function TokenScriptSites({
  tokenId,
  sites,
}: {
  tokenId: string
  sites: Array<{
    site: string
    access: "allowed" | "blocked"
    reach: string[]
    /** The line is its group's, not its own (token-groups.ts). */
    inGroup: boolean
  }>
}) {
  const [pending, startTransition] = useTransition()
  const [result, setResult] = useState<ActionState>({ status: "idle" })

  return (
    <ListSection
      title="Scripts in the browser"
      description="Sites where you allowed or blocked this assistant's scripts (its evaluate tool) when it asked. Anywhere else it asks you first, showing the whole script."
      footer={result.status === "error" ? result.error : undefined}
    >
      <List as="ul">
        {sites.map(({ site, access, reach, inGroup }) => (
          <ListRow
            as="li"
            key={site}
            title={<span className="break-words">{site}</span>}
            description={
              access === "allowed"
                ? `Scripts allowed${reach.length > 0 ? `; may also reach ${reach.join(", ")}` : ""}`
                : "Scripts blocked"
            }
            trailing={
              <span className="flex flex-wrap items-center justify-end gap-2">
                <GroupLevelNote
                  tokenId={tokenId}
                  target={{ kind: "script", site }}
                  label={`scripts at ${site}`}
                  own={!inGroup}
                  inGroup={inGroup ? access : null}
                />
                {inGroup ? null : (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={pending}
                    onClick={() =>
                      startTransition(async () => {
                        setResult(await removeScriptSiteAction(tokenId, site))
                      })
                    }
                  >
                    Take back
                  </Button>
                )}
              </span>
            }
          />
        ))}
      </List>
    </ListSection>
  )
}
