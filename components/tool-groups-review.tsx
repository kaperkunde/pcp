import { TriangleAlert } from "lucide-react"

import type { ToolGroupsShown } from "@/lib/core/tool-groups/admin"

type Proposed = ToolGroupsShown["proposed"]

/**
 * An assistant's proposal of groups for a tool (propose_tool_groups), read
 * whole before you answer: the argument they are decided by, both programs
 * in full, the Read tools they may call, and every group with every value,
 * beside what the tool has now. It sets no level: you give each group one on
 * a token's page. Never folded.
 */
export function ToolGroupsReview({ shown }: { shown: ToolGroupsShown }) {
  return (
    <div className="flex flex-col gap-4" data-testid="tool-groups-review">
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
            This tool&apos;s groups have changed since the assistant asked, so
            nothing here can be saved. Answer Not now; the assistant can ask
            again.
          </span>
        </p>
      ) : null}
      <Groups title="Proposed" groups={shown.proposed} />
      <Groups
        title="Now"
        groups={shown.current}
        empty="The tool has no groups yet."
      />
      {shown.valueGroups > 0 ? (
        <p className="text-sm text-muted-foreground">
          {shown.valueGroups === 1
            ? "The group your answer made for one value stays as it is."
            : `The ${shown.valueGroups} groups your answers made, one per value, stay as they are.`}
        </p>
      ) : null}
    </div>
  )
}

function Groups({
  title,
  groups,
  empty,
}: {
  title: string
  groups: Proposed | null
  empty?: string
}) {
  const box =
    "flex flex-col gap-2 rounded-xl bg-field p-4 ring-1 ring-separator"

  return (
    <section className={box} aria-label={title}>
      <h3 className="text-sm font-semibold">{title}</h3>
      {groups === null ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <>
          <Arguments argument={groups.argument} />
          <p className="text-sm">
            {groups.perValue
              ? "Asks about each value separately: you can answer for one value alone, which makes a group of it."
              : "Asks about each value separately: no."}
          </p>
          <Program label="Canonical program" code={groups.canonical} />
          <Program label="Label program" code={groups.label} />
          <p className="text-sm">
            {groups.calls.length === 0 ? (
              "The programs call no tools."
            ) : (
              <>
                The programs may call:{" "}
                {groups.calls.map((name, index) => (
                  <span key={name}>
                    {index > 0 ? ", " : null}
                    <code>{name}</code>
                  </span>
                ))}
                .
              </>
            )}
          </p>
          {groups.groups.length === 0 ? (
            <p className="text-sm text-muted-foreground">No groups.</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {groups.groups.map((group) => (
                <li key={group.name} className="flex flex-col gap-1">
                  <span className="text-sm font-medium break-words">
                    {group.name}
                  </span>
                  <span className="text-sm break-words text-muted-foreground">
                    {group.values.length === 0
                      ? "No values."
                      : group.values.join(", ")}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

/**
 * The arguments a grouping is decided by: one, or several (#246), each
 * shown, with what a list means for a call.
 */
function Arguments({ argument }: { argument: string | string[] }) {
  const pointers = typeof argument === "string" ? [argument] : argument

  return (
    <p className="text-sm" data-testid="grouping-arguments">
      {pointers.length === 1 ? "Decided by the argument " : "Decided by the "}
      {pointers.map((pointer, index) => (
        <span key={pointer}>
          {index === 0 ? null : index === pointers.length - 1 ? " and " : ", "}
          <code>{pointer}</code>
        </span>
      ))}
      {pointers.length === 1 ? "" : " arguments, every value in each"}. A
      list&apos;s items each count as a value, and a call takes the strictest
      level among all its values.
    </p>
  )
}

function Program({ label, code }: { label: string; code: string }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <pre className="m-0 overflow-x-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap">
        {code}
      </pre>
    </div>
  )
}
