import { TriangleAlert } from "lucide-react"

import type {
  TokenEffect,
  TokenGroupShown,
} from "@/lib/core/token-group-changes"

/**
 * An assistant's proposal about a group of tokens (propose_token_group):
 * every token it is about, with all it gains and loses. Never folded.
 */
export function TokenGroupReview({ shown }: { shown: TokenGroupShown }) {
  return (
    <div className="flex flex-col gap-4" data-testid="token-group-review">
      {shown.moved ? (
        <p
          className="flex items-start gap-3 rounded-xl bg-warning/10 p-4 ring-1 ring-warning/30"
          role="note"
        >
          <TriangleAlert
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-warning"
          />
          <span className="min-w-0 break-words">
            Something here has changed since the assistant asked, so it cannot
            be applied. Answer Not now; the assistant can ask again.
          </span>
        </p>
      ) : null}
      {shown.effects.map((effect, index) => (
        <Effect key={index} effect={effect} />
      ))}
    </div>
  )
}

function Effect({ effect }: { effect: TokenEffect }) {
  const same =
    effect.gains.length + effect.loses.length + effect.changes.length === 0

  return (
    <section
      className="flex flex-col gap-3 rounded-xl bg-field p-4 text-sm ring-1 ring-separator"
      aria-label={effect.name}
    >
      <h3 className="font-semibold break-words">{effect.name}</h3>
      <p className="text-muted-foreground">
        {effect.change === "starts"
          ? "The group starts from its permissions. Nothing changes for it now; later changes to the group do."
          : effect.change === "leaves"
            ? "Leaves the group with the permissions it has now. Later changes to the group no longer reach it."
            : same
              ? "Joins the group. It has the same permissions already."
              : "Joins the group, and follows it from then on."}
        {effect.from ? ` It leaves the group ${effect.from}.` : null}
      </p>
      <Part title="Gains" lines={effect.gains} />
      <Part title="Loses" lines={effect.loses} />
      <Part title="Changes" lines={effect.changes} />
    </section>
  )
}

function Part({ title, lines }: { title: string; lines: string[] }) {
  return lines.length > 0 ? (
    <div className="flex flex-col gap-1">
      <h4 className="font-medium">{title}</h4>
      <ul className="list-disc pl-5" aria-label={title}>
        {lines.map((line, index) => (
          <li key={index} className="break-words">
            {line}
          </li>
        ))}
      </ul>
    </div>
  ) : null
}
