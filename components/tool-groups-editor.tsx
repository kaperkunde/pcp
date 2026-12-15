"use client"

import { useActionState, useState } from "react"

import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Button } from "@kaperkunde/ui/button"
import { Checkbox, Input, Textarea } from "@kaperkunde/ui/input"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import {
  removeToolGroupsAction,
  saveToolGroupsAction,
} from "@/lib/actions/tool-groups"
import type { ServerActionResult } from "@/lib/actions/servers"

/** A tool's groups as the page shows them (lib/core/tool-groups/rows.ts). */
export type ShownGrouping = {
  argument: string
  canonical: string
  label: string
  calls: string[]
  /** One group per value: each value no group decides is asked about. */
  perValue: boolean
  groups: Array<{
    id: string
    name: string
    values: Array<{ id: string; label: string | null }>
    /** Made by your answer about one value. */
    valueGroup?: boolean
  }>
}

type Draft = {
  id?: string
  name: string
  keep: Array<{ id: string; label: string | null }>
  add: string
  valueGroup?: boolean
}

const STARTER_CANONICAL = "return args.trim().toLowerCase()"
const STARTER_LABEL = "return args"

/**
 * One tool's groups (#232): the argument they are decided by, the two small
 * programs that make a value a canonical id and an id a name, the Read tools
 * those programs may call, and the groups with their values. A group's level
 * is set per token, on the token's page.
 */
export function ToolGroupsEditor({
  serverId,
  tool,
  grouping,
  argumentNames,
  readTools,
}: {
  serverId: string
  tool: string
  grouping: ShownGrouping | null
  argumentNames: string[]
  readTools: string[]
}) {
  const [open, setOpen] = useState(false)
  const [argument, setArgument] = useState(
    grouping?.argument ?? (argumentNames[0] ? `/${argumentNames[0]}` : ""),
  )
  const [canonical, setCanonical] = useState(
    grouping?.canonical ?? STARTER_CANONICAL,
  )
  const [label, setLabel] = useState(grouping?.label ?? STARTER_LABEL)
  const [calls, setCalls] = useState<string[]>(grouping?.calls ?? [])
  const [perValue, setPerValue] = useState(grouping?.perValue ?? false)
  const [groups, setGroups] = useState<Draft[]>(
    (grouping?.groups ?? []).map((group) => ({
      id: group.id,
      name: group.name,
      keep: group.values,
      add: "",
      ...(group.valueGroup ? { valueGroup: true } : {}),
    })),
  )
  const [saved, save] = useActionState<ServerActionResult, FormData>(
    saveToolGroupsAction,
    { status: "idle" },
  )
  const [removed, remove] = useActionState<ServerActionResult, FormData>(
    removeToolGroupsAction,
    { status: "idle" },
  )
  const listId = `arguments-${serverId}-${tool}`.replace(/[^\w-]/g, "_")

  const payload = JSON.stringify({
    argument,
    canonical,
    label,
    calls,
    perValue,
    groups: groups.map((group) => ({
      ...(group.id ? { id: group.id } : {}),
      name: group.name,
      keep: group.keep.map((value) => value.id),
      add: group.add
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    })),
  })

  const change = (index: number, patch: Partial<Draft>) =>
    setGroups((current) =>
      current.map((group, at) =>
        at === index ? { ...group, ...patch } : group,
      ),
    )

  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {grouping
            ? `Groups (${grouping.groups.length})`
            : "Groups by argument"}
        </Button>
      </div>
      {open ? (
        <div className="flex flex-col gap-3 rounded-lg border border-border p-3">
          <p className="text-xs leading-relaxed text-muted-foreground">
            Group the values of one argument, such as who a message goes to, and
            give each group its own level on a token&apos;s page. A call whose
            value is in no group with a level keeps the tool&apos;s level.
            Assistants are told only that the level depends on the arguments.
          </p>
          {grouping?.perValue ? (
            <p className="text-xs leading-relaxed" data-testid="per-value-mode">
              Asks about each value separately: when a call&apos;s value is in
              no group with a level, you can answer for that value alone, and
              your answer makes a group of it here.
            </p>
          ) : null}
          <form action={save} className="flex flex-col gap-3">
            <input type="hidden" name="serverId" value={serverId} />
            <input type="hidden" name="tool" value={tool} />
            <input type="hidden" name="payload" value={payload} />
            <label className="flex flex-col gap-1 text-xs">
              Argument (a JSON Pointer, such as /recipient)
              <Input
                value={argument}
                list={listId}
                onChange={(event) => setArgument(event.target.value)}
                aria-label={`Argument of ${tool} to group by`}
              />
              <datalist id={listId}>
                {argumentNames.map((name) => (
                  <option key={name} value={`/${name}`} />
                ))}
              </datalist>
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Canonical program: makes the argument&apos;s value (as{" "}
              <code>args</code>) the id the groups hold
              <Textarea
                value={canonical}
                onChange={(event) => setCanonical(event.target.value)}
                className="font-mono"
                aria-label={`Canonical program of ${tool}`}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs">
              Label program: makes an id (as <code>args</code>) a name to show
              you
              <Textarea
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                className="font-mono"
                aria-label={`Label program of ${tool}`}
              />
            </label>
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={perValue}
                onChange={(event) => setPerValue(event.target.checked)}
              />
              Ask about each value separately (for example, each person a
              message goes to)
            </label>
            {readTools.length > 0 ? (
              <fieldset className="flex flex-col gap-1 text-xs">
                <legend>Read tools of this server the programs may call</legend>
                {readTools.map((name) => (
                  <label key={name} className="flex items-center gap-2">
                    <Checkbox
                      checked={calls.includes(name)}
                      onChange={(event) =>
                        setCalls((current) =>
                          event.target.checked
                            ? [...current, name]
                            : current.filter((each) => each !== name),
                        )
                      }
                    />
                    <code>{name}</code>
                  </label>
                ))}
              </fieldset>
            ) : null}
            <div className="flex flex-col gap-3">
              {groups.map((group, index) => (
                <div
                  key={group.id ?? `new-${index}`}
                  className="flex flex-col gap-2 rounded-md bg-muted/40 p-2"
                >
                  <Input
                    value={group.name}
                    placeholder="Group name"
                    onChange={(event) =>
                      change(index, { name: event.target.value })
                    }
                    aria-label={`Name of group ${index + 1}`}
                  />
                  {group.valueGroup ? (
                    <span className="text-xs text-muted-foreground">
                      Made by your answer about one value
                    </span>
                  ) : null}
                  <ul className="flex flex-wrap gap-1.5">
                    {group.keep.map((value) => (
                      <li
                        key={value.id}
                        className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs"
                      >
                        <span>{value.label ?? value.id}</span>
                        {value.label ? (
                          <code className="text-muted-foreground">
                            {value.id}
                          </code>
                        ) : null}
                        <button
                          type="button"
                          aria-label={`Remove ${value.label ?? value.id} from ${group.name || "the group"}`}
                          className="cursor-pointer text-muted-foreground"
                          onClick={() =>
                            change(index, {
                              keep: group.keep.filter(
                                (each) => each.id !== value.id,
                              ),
                            })
                          }
                        >
                          x
                        </button>
                      </li>
                    ))}
                  </ul>
                  <Textarea
                    value={group.add}
                    placeholder="Add values, one per line"
                    onChange={(event) =>
                      change(index, { add: event.target.value })
                    }
                    aria-label={`Values to add to group ${index + 1}`}
                  />
                  <div>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setGroups((current) =>
                          current.filter((_, at) => at !== index),
                        )
                      }
                    >
                      Remove group
                    </Button>
                  </div>
                </div>
              ))}
              <div>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    setGroups((current) => [
                      ...current,
                      { name: "", keep: [], add: "" },
                    ])
                  }
                >
                  Add a group
                </Button>
              </div>
            </div>
            <FormError error={saved.status === "error" ? saved.error : null} />
            <FormNote message={saved.status === "ok" ? saved.message : null} />
            <div>
              <SubmitButton size="sm" pendingText="Saving…">
                Save groups
              </SubmitButton>
            </div>
          </form>
          {grouping ? (
            <form action={remove} className="flex flex-col gap-2">
              <input type="hidden" name="serverId" value={serverId} />
              <input type="hidden" name="tool" value={tool} />
              <FormError
                error={removed.status === "error" ? removed.error : null}
              />
              <div>
                <SubmitButton
                  size="xs"
                  variant="secondary"
                  pendingText="Removing…"
                >
                  Remove all groups
                </SubmitButton>
              </div>
            </form>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
