import { TriangleAlert } from "lucide-react"

import { Badge } from "@kaperkunde/ui/badge"
import {
  TOOL_TIER_HINTS,
  TOOL_TIER_LABELS,
  type ToolTier,
} from "@/lib/core/constants"
import type { RunShown } from "@/lib/core/code/declared"
import { cn } from "@/lib/utils"

const TIER_BADGE: Record<ToolTier, "secondary" | "warning" | "destructive"> = {
  read: "secondary",
  write: "warning",
  destructive: "destructive",
}

/**
 * The calls a run_<tier> program declared that ask you (#226,
 * lib/core/code/declared.ts): one row each, with its tool, tier, how many
 * calls and every argument it fixes, the others said to take any value.
 * A Destructive one is marked. Your yes covers these for one run only.
 */
export function RunReview({ shown }: { shown: RunShown }) {
  return (
    <section className="flex flex-col gap-2" data-testid="run-review">
      <h2 className="text-sm font-medium">
        {shown.entries.length === 1
          ? "The call this run asks you about"
          : `The ${shown.entries.length} calls this run asks you about`}
      </h2>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {shown.entries.map((entry) => (
          <li
            key={`${entry.name}\n${entry.args.map((arg) => `${arg.name}=${arg.value}`).join("\n")}`}
            className={cn(
              "flex flex-col gap-2 rounded-xl bg-field px-4 py-3 ring-1",
              entry.tier === "destructive"
                ? "ring-destructive/40"
                : "ring-separator",
            )}
            data-testid="run-entry"
          >
            <div className="flex flex-wrap items-center gap-2">
              {entry.tier === "destructive" ? (
                <TriangleAlert
                  aria-label="Destructive"
                  className="size-4 shrink-0 text-destructive"
                />
              ) : null}
              <span className="font-mono text-sm font-medium break-all">
                {entry.name}
              </span>
              <Badge
                variant={TIER_BADGE[entry.tier]}
                title={TOOL_TIER_HINTS[entry.tier]}
              >
                {TOOL_TIER_LABELS[entry.tier]}
              </Badge>
              <span className="text-[13px] text-muted-foreground">
                {entry.times === 1 ? "1 call" : `up to ${entry.times} calls`}
              </span>
            </div>
            <span className="text-xs text-muted-foreground">
              On {entry.serverName}
            </span>
            {entry.args.length > 0 ? (
              <dl className="m-0 grid grid-cols-[minmax(0,1fr)] gap-1 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-x-4">
                {entry.args.map((arg) => (
                  <div key={arg.name} className="contents">
                    <dt className="text-xs text-muted-foreground break-all">
                      {arg.name}
                    </dt>
                    <dd className="m-0 font-mono text-xs break-all whitespace-pre-wrap">
                      {arg.value}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <span className="text-[13px] text-muted-foreground">
              {entry.args.length > 0
                ? "Any value for the other arguments."
                : "Any arguments: the declaration fixes none."}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
