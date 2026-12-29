"use client"

import { useActionState, useState, useTransition } from "react"

import Link from "next/link"

import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { Badge } from "@kaperkunde/ui/badge"
import { Button, ButtonLink } from "@kaperkunde/ui/button"
import { Input } from "@kaperkunde/ui/input"
import { List, ListSection } from "@kaperkunde/ui/list"
import { useFeature } from "@/components/features-context"
import {
  createExitAction,
  deleteExitAction,
  updateExitAction,
} from "@/lib/actions/exits"
import type { ExitView } from "@/lib/core/exits/exits"
import type { ActionState } from "@/lib/server/action-state"

const rowClassName =
  "flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5"

/**
 * The exits that leave from this SSH server: web fetch and the browser can
 * send a request or open a tab from here instead of from PCP's own address,
 * for the tokens you allow on their pages. You add, rename and remove them;
 * an assistant only names one.
 */
export function ExitsCard({
  serverId,
  exits,
}: {
  serverId: string
  exits: ExitView[]
}) {
  // A hosted PCP reaches no private address, through an exit either.
  const privateAllowed = useFeature("privateAddresses")

  return (
    <ListSection
      title="Exits"
      description={
        <>
          An exit lets web fetch and the browser go out from this server instead
          of from PCP&apos;s own address: sites see this server&apos;s address.
          PCP opens a connection through SSH to each site it checked (never to
          this server itself or
          {privateAllowed
            ? ", unless you allow private addresses for a token, "
            : " "}
          its network) and looks names up over HTTPS from here. The server must
          allow TCP forwarding for the login (<code>AllowTcpForwarding</code>;
          PCP&apos;s key without <code>restrict</code> or{" "}
          <code>no-port-forwarding</code>). Each token may use an exit only once
          you allow it on the token&apos;s page. A VPN exit goes out through a
          VPN container PCP runs here instead (gluetun, from PCP&apos;s common
          items, or one of yours), its proxy on this server&apos;s loopback
          only.
        </>
      }
      data-testid="ssh-exits"
    >
      <List as="ul">
        {exits.map((exit) => (
          <ExitRow key={exit.id} serverId={serverId} exit={exit} />
        ))}
        <li>
          <AddExitForm serverId={serverId} />
        </li>
        <li className={rowClassName}>
          <span className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">
            Or out through a VPN: PCP runs its client here with Docker or
            Podman, and adds its proxy as an exit.
          </span>
          <ButtonLink
            href={`/servers/services/new?${new URLSearchParams({ exit: "1", host: serverId })}`}
            variant="secondary"
            size="sm"
          >
            Add a VPN exit
          </ButtonLink>
        </li>
      </List>
    </ListSection>
  )
}

function ExitRow({ serverId, exit }: { serverId: string; exit: ExitView }) {
  const [editing, setEditing] = useState(false)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  if (editing) {
    return (
      <li>
        <EditExitForm
          serverId={serverId}
          exit={exit}
          onDone={() => setEditing(false)}
        />
      </li>
    )
  }

  const service = exit.kind === "service" ? exit.service : null

  return (
    <li className={rowClassName}>
      <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <code className="text-[13px]">{exit.name}</code>
          {exit.kind === "service" ? (
            <Badge variant="secondary">VPN</Badge>
          ) : null}
        </span>
        <span className="text-xs text-muted-foreground">
          {exit.label || "No label"}
        </span>
        {exit.kind === "service" && exit.serviceId ? (
          <span className="text-xs text-muted-foreground">
            Through{" "}
            <Link
              href={`/servers/${exit.serviceId}`}
              className="underline underline-offset-2"
            >
              {service?.name ?? "its service"}
            </Link>
            {service ? `: ${serviceState(service)}` : ""}
          </span>
        ) : null}
      </span>
      <Button
        variant="secondary"
        size="sm"
        disabled={pending}
        onClick={() => setEditing(true)}
      >
        Edit
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={pending}
        onClick={() => {
          if (
            !window.confirm(
              `Remove the exit ${exit.name}? Every token's level for it goes too.`,
            )
          ) {
            return
          }

          // A VPN exit's service can go with it, or keep running (its
          // proxy stays on this server's loopback only).
          const withService =
            exit.kind === "service" &&
            window.confirm(
              `Also remove ${service?.name ?? "its service"}? PCP removes its container from this server. Cancel keeps it running.`,
            )

          startTransition(async () => {
            const result = await deleteExitAction(serverId, exit.id, {
              service: withService,
            })
            setError(result.status === "error" ? result.error : null)
          })
        }}
      >
        Remove
      </Button>
      <FormError error={error} className="basis-full" />
    </li>
  )
}

/** A VPN service's state as it was last read (nothing polls it). */
function serviceState(service: { status: string; statusMessage: string }) {
  if (service.status === "ok") return "running when last checked"
  if (service.status === "error") {
    return service.statusMessage || "not running when last checked"
  }
  return "not checked yet"
}

function ExitFields({
  idPrefix,
  name = "",
  label = "",
}: {
  idPrefix: string
  name?: string
  label?: string
}) {
  return (
    <>
      <label htmlFor={`${idPrefix}-name`} className="sr-only">
        Name
      </label>
      <Input
        id={`${idPrefix}-name`}
        name="name"
        required
        maxLength={40}
        pattern="[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
        defaultValue={name}
        placeholder="Name, like us-vps"
        autoComplete="off"
        className="min-w-0 flex-1 basis-32"
      />
      <label htmlFor={`${idPrefix}-label`} className="sr-only">
        Where it comes out
      </label>
      <Input
        id={`${idPrefix}-label`}
        name="label"
        maxLength={80}
        defaultValue={label}
        placeholder="Where it comes out, like US — home VPS"
        autoComplete="off"
        className="min-w-0 flex-1 basis-48"
      />
    </>
  )
}

function AddExitForm({ serverId }: { serverId: string }) {
  const [state, action] = useActionState<ActionState, FormData>(
    createExitAction.bind(null, serverId),
    { status: "idle" },
  )

  return (
    <form action={action} className={rowClassName}>
      <ExitFields idPrefix={`exit-new-${serverId}`} />
      <SubmitButton size="sm" pendingText="Adding…">
        Add exit
      </SubmitButton>
      <FormError
        error={state.status === "error" ? state.error : null}
        className="basis-full"
      />
      <FormNote
        message={state.status === "ok" ? "Added." : null}
        className="basis-full"
      />
    </form>
  )
}

function EditExitForm({
  serverId,
  exit,
  onDone,
}: {
  serverId: string
  exit: ExitView
  onDone: () => void
}) {
  const [state, action] = useActionState<ActionState, FormData>(
    async (previous: ActionState, formData: FormData) => {
      const result = await updateExitAction(
        serverId,
        exit.id,
        previous,
        formData,
      )
      if (result.status === "ok") onDone()
      return result
    },
    { status: "idle" },
  )

  return (
    <form action={action} className={rowClassName}>
      <ExitFields
        idPrefix={`exit-${exit.id}`}
        name={exit.name}
        label={exit.label}
      />
      <SubmitButton size="sm" pendingText="Saving…">
        Save
      </SubmitButton>
      <Button variant="secondary" size="sm" type="button" onClick={onDone}>
        Cancel
      </Button>
      <FormError
        error={state.status === "error" ? state.error : null}
        className="basis-full"
      />
    </form>
  )
}
