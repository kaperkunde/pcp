"use client"

import { useActionState, useEffect, useId, useRef, useState } from "react"

import { Button } from "@kaperkunde/ui/button"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox, Input, Select } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import type { ServerActionResult } from "@/lib/actions/servers"
import { setServiceFoldersAction } from "@/lib/actions/services"
import type { ServiceFolders } from "@/lib/core/services/folders"

/** As MAX_SERVICE_FOLDERS (lib/core/services/limits.ts), checked there. */
const MAX_FOLDERS = 8

type Row = { key: number; folder: string; path: string; access: string }

/**
 * The folders of its SSH server a service is given
 * (lib/core/services/folders.ts), on the launch form and its page. What is
 * typed is checked, and looked at on the SSH server, by PCP.
 */
export function ServiceFoldersFields({
  initial,
  suggestions = [],
}: {
  initial?: ServiceFolders
  /** The storage folders PCP has on that SSH server, to pick from. */
  suggestions?: string[]
}) {
  const id = useId()
  const [rows, setRows] = useState<Row[]>(
    (initial?.folders ?? []).map((entry, key) => ({ key, ...entry })),
  )
  const [next, setNext] = useState(rows.length)
  const [asLogin, setAsLogin] = useState(initial?.runAsLogin ?? false)
  const change = (key: number, part: Partial<Row>) =>
    setRows(rows.map((row) => (row.key === key ? { ...row, ...part } : row)))

  // React resets a form once its action answered: after a refused folder the
  // choices would show, and send, something else than what was chosen.
  const marker = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const form = marker.current?.form
    const keep = (event: Event) => event.preventDefault()
    form?.addEventListener("reset", keep)
    return () => form?.removeEventListener("reset", keep)
  }, [])

  return (
    <>
      <input ref={marker} type="hidden" />
      {rows.map((row, at) => (
        <div
          key={row.key}
          role="group"
          aria-label={`Folder ${at + 1}`}
          className="flex flex-col gap-3 rounded-md border p-3"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Folder on the SSH server"
              htmlFor={`${id}-folder-${row.key}`}
            >
              <Input
                id={`${id}-folder-${row.key}`}
                name="folder.folder"
                value={row.folder}
                onChange={(event) =>
                  change(row.key, { folder: event.target.value })
                }
                list={suggestions.length > 0 ? `${id}-known` : undefined}
                placeholder="/srv/media"
                spellCheck={false}
                autoComplete="off"
                className="font-mono"
                required
              />
            </Field>
            <Field
              label="Where the service sees it"
              htmlFor={`${id}-path-${row.key}`}
            >
              <Input
                id={`${id}-path-${row.key}`}
                name="folder.path"
                value={row.path}
                onChange={(event) =>
                  change(row.key, { path: event.target.value })
                }
                placeholder="/data"
                spellCheck={false}
                autoComplete="off"
                className="font-mono"
                required
              />
            </Field>
          </div>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <Field
              label="What it may do there"
              htmlFor={`${id}-access-${row.key}`}
            >
              <Select
                id={`${id}-access-${row.key}`}
                name="folder.access"
                value={row.access}
                onChange={(event) =>
                  change(row.key, { access: event.target.value })
                }
              >
                <option value="read">Read only</option>
                <option value="write">Read, change and delete</option>
              </Select>
            </Field>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() =>
                setRows(rows.filter((each) => each.key !== row.key))
              }
            >
              Take out
            </Button>
          </div>
        </div>
      ))}
      {suggestions.length > 0 ? (
        <datalist id={`${id}-known`}>
          {suggestions.map((folder) => (
            <option key={folder} value={folder} />
          ))}
        </datalist>
      ) : null}
      {rows.length > 0 ? (
        <label className="flex items-start gap-2 text-sm">
          <Checkbox
            name="folder.runAsLogin"
            value="on"
            checked={asLogin}
            onChange={(event) => setAsLogin(event.target.checked)}
          />
          <span>
            Run as the user PCP signs in as
            <span className="block text-xs leading-relaxed text-muted-foreground">
              For a service that may not use the files otherwise: a rootless
              Podman gives a program that is not root another user than yours.
              What is in its volumes already may then not be its own.
            </span>
          </span>
        </label>
      ) : null}
      {rows.length < MAX_FOLDERS ? (
        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setRows([
                ...rows,
                { key: next, folder: "", path: "", access: "read" },
              ])
              setNext(next + 1)
            }}
          >
            Add a folder
          </Button>
        </div>
      ) : null}
    </>
  )
}

/** The same on the service's page, where saving makes its container again. */
export function ServiceFoldersCard({
  serviceId,
  name,
  host,
  folders,
  suggestions,
  stopped,
  failed,
}: {
  serviceId: string
  name: string
  /** Its SSH server's name. */
  host: string
  folders: ServiceFolders
  suggestions: string[]
  stopped: boolean
  /** Its launch failed: the folders are for its next one. */
  failed: boolean
}) {
  const [result, action] = useActionState<ServerActionResult, FormData>(
    setServiceFoldersAction,
    { status: "idle" },
  )

  return (
    <ListSection
      title="Folders"
      description={`Folders already on ${host} that ${name} works on, beside its own volumes. PCP itself changes nothing in them, and they stay when the service is updated or removed.`}
      data-testid="service-folders"
    >
      <form action={action} className="flex flex-col gap-4 px-1">
        <input type="hidden" name="id" value={serviceId} />
        <ServiceFoldersFields initial={folders} suggestions={suggestions} />
        <FormError error={result.status === "error" ? result.error : null} />
        <FormNote message={result.status === "ok" ? result.message : null} />
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton variant="secondary" pendingText="Saving…">
            Save folders
          </SubmitButton>
          <span className="text-xs text-muted-foreground">
            {failed
              ? "Used when you launch it again."
              : `Saving makes its container again, so it is away for a moment${stopped ? ", and starts it" : ""}.`}
          </span>
        </div>
      </form>
    </ListSection>
  )
}
