import { FileX, KeyRound } from "lucide-react"

import { LocalDate } from "@/components/local-date"
import type { RequestFile } from "@/lib/core/permission-files"

/**
 * The kept values a call asks PCP to put back in place of their
 * placeholders (#208, lib/core/permissions.ts `restoreKept`): one row each,
 * by the placeholder the assistant was shown, with the tool that kept it,
 * its type, its length and until when it is kept. Never the value, and
 * nothing to open or download: PCP keeps these from the assistant, and
 * puts them in only once the owner allows this call.
 */
export function PermissionKeptValues({ values }: { values: RequestFile[] }) {
  return (
    <section className="flex flex-col gap-2" data-testid="permission-kept">
      <h2 className="text-sm font-medium">
        {values.length === 1
          ? "The kept value PCP puts back"
          : `The ${values.length} kept values PCP puts back`}
      </h2>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {values.map((value) => (
          <li key={value.id}>
            <KeptValue value={value} />
          </li>
        ))}
      </ul>
      <p className="text-sm text-muted-foreground">
        PCP keeps these values from the assistant, and does not show them here
        either: each row says which tool made it. They go into this one call
        only.
      </p>
    </section>
  )
}

function KeptValue({ value }: { value: RequestFile }) {
  if (!value.found) {
    return (
      <div
        className="flex items-start gap-3 rounded-xl bg-field px-4 py-3 ring-1 ring-destructive/30"
        data-testid="permission-kept-value"
      >
        <FileX
          aria-hidden
          className="mt-0.5 size-5 shrink-0 text-destructive"
        />
        <span className="min-w-0 text-sm break-words">
          <span className="font-medium">[kept: {value.id}]</span>: no longer
          kept for this token, so the call will not run.
        </span>
      </div>
    )
  }

  return (
    <div
      className="flex items-start gap-3 rounded-xl bg-field px-4 py-3 ring-1 ring-separator"
      data-testid="permission-kept-value"
    >
      <KeyRound aria-hidden className="mt-0.5 size-5 shrink-0 text-primary" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-mono text-sm font-medium break-all">
          [kept: {value.id}]
        </span>
        <span className="text-xs break-words text-muted-foreground">
          {value.mediaType} · {value.size} · from {value.from} · kept until{" "}
          <LocalDate value={value.expiresAt} />
        </span>
      </div>
    </div>
  )
}
