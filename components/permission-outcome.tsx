import { StatusDot } from "@kaperkunde/ui/badge"
import {
  alsoAllowedLead,
  alsoAllowedLeft,
  type AlsoAllowed,
} from "@/lib/also-allowed"
import { cn } from "@/lib/utils"

/**
 * What came of a request the owner answered: the status line, what the
 * request returned (an error in red), and the reminder to tell the
 * assistant, which then carries on.
 */
export function PermissionOutcome({
  status,
  tone = "ok",
  outcome,
  outcomeIsError = false,
  also,
  tell = true,
}: {
  /** The status line ("You allowed this and it ran."). */
  status?: string | null
  tone?: "ok" | "warning" | "error" | "off"
  /** What the request returned, shown whole. */
  outcome?: string | null
  outcomeIsError?: boolean
  /** The other waiting requests the answer settled (#211). */
  also?: AlsoAllowed
  /** Whether to remind the owner to tell the assistant. */
  tell?: boolean
}) {
  return (
    <div
      className="flex flex-col gap-3 rounded-xl bg-field p-4 ring-1 ring-separator"
      data-testid="permission-outcome"
    >
      {status ? (
        <p className="flex items-center gap-2.5 font-medium">
          <StatusDot tone={tone} />
          {status}
        </p>
      ) : null}
      {outcome ? (
        <p
          className={cn(
            "break-words whitespace-pre-wrap",
            outcomeIsError ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {outcome}
        </p>
      ) : null}
      {also ? <AlsoAllowedList also={also} /> : null}
      {tell ? (
        <p className="text-[13px] text-muted-foreground">
          Tell the assistant that asked that you answered, and it carries on.
        </p>
      ) : null}
    </div>
  )
}

/**
 * The other waiting requests the answer settled because the rule it left
 * covers them, each by what it is about and the token that asked.
 */
export function AlsoAllowedList({ also }: { also: AlsoAllowed }) {
  const lead = alsoAllowedLead(also)
  const left = alsoAllowedLeft(also)

  return (
    <div className="flex flex-col gap-1.5" data-testid="also-allowed">
      {lead ? <p className="font-medium">{lead}</p> : null}
      {also.requests.length > 0 ? (
        <ul className="flex flex-col gap-1 text-[13px] text-muted-foreground">
          {also.requests.map((request, index) => (
            <li key={index} className="break-words">
              <span className="font-mono text-foreground">{request.what}</span>
              {` · ${request.tokenName}`}
            </li>
          ))}
        </ul>
      ) : null}
      {left ? (
        <p className="text-[13px] text-muted-foreground">{left}</p>
      ) : null}
    </div>
  )
}
