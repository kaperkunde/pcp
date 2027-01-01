"use client"

import { useActionState, useState, useTransition } from "react"

import { LocalDate } from "@/components/local-date"
import {
  changeAutoUpdatesAction,
  lookForUpdateAction,
  runHeldImageAction,
  setAutoUpdatesAction,
} from "@/lib/actions/services"
import type { ServerActionResult } from "@/lib/actions/servers"
import type {
  HeldKind,
  UpdateRecord,
  UpdatesView,
} from "@/lib/core/services/auto-updates"
import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import { Disclosure } from "@kaperkunde/ui/disclosure"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox, Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"

const MONO = "block font-mono text-xs break-all"

const HELD: Record<HeldKind, string> = {
  unverified: "Not signed by your workflow",
  older: "Older than what runs",
  needs: "Asks for more",
  failed: "Did not come up",
  replaced: "",
}

const BY: Record<UpdateRecord["by"], string> = {
  automatic: "by PCP itself",
  owner: "by you",
  request: "asked by an assistant",
}

const OUTCOME: Record<UpdateRecord["outcome"], string> = {
  updated: "Updated",
  restored: "Taken back",
  failed: "Failed",
}

/**
 * What a service does with new images (lib/core/services/auto-updates.ts):
 * which ones PCP deploys without asking, the one it held for you, and the
 * updates made so far, whoever asked for them.
 */
export function ServiceUpdates({
  serviceId,
  name,
  updates,
  hasFolders,
}: {
  serviceId: string
  name: string
  updates: UpdatesView
  /** It is given folders of its SSH server, which each new image gets too. */
  hasFolders: boolean
}) {
  const { choice, held, problem, history } = updates
  const [pending, startTransition] = useTransition()
  const [result, setResult] = useState<ServerActionResult>({ status: "idle" })

  function act(
    action: () => Promise<ServerActionResult>,
    question: string | null = null,
  ) {
    if (question && !window.confirm(question)) {
      return
    }

    startTransition(async () => setResult(await action()))
  }

  if (!updates.image && history.length === 0) {
    return null
  }

  return (
    <ListSection
      id="automatic-updates"
      title={updates.image ? "Automatic updates" : "Updates"}
      description={
        updates.image
          ? `Let PCP deploy ${name}'s new images without asking you, when your own GitHub workflow built and signed them. Off, every update waits for you.`
          : undefined
      }
      data-testid="service-updates"
    >
      <List>
        {choice ? (
          <ListRow
            title={
              <span className="flex flex-wrap items-center gap-2">
                {choice.image}
                <Badge variant={choice.paused ? "warning" : "default"}>
                  {choice.paused ? "Paused" : "On"}
                </Badge>
              </span>
            }
            description={
              <>
                Built by {choice.workflow} of {choice.repository}, for{" "}
                {choice.ref}.
                {updates.checkedAt ? (
                  <>
                    {" "}
                    Looked at <LocalDate value={new Date(updates.checkedAt)} />.
                  </>
                ) : null}
                {problem ? (
                  <span className="mt-1 block whitespace-pre-wrap text-destructive">
                    The last look failed: {problem.message}
                  </span>
                ) : null}
              </>
            }
            trailing={
              <div className="flex flex-wrap justify-end gap-2">
                {choice.paused ? null : (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={pending}
                    onClick={() => act(() => lookForUpdateAction(serviceId))}
                  >
                    {pending ? "Working…" : "Look now"}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    act(() =>
                      changeAutoUpdatesAction(
                        serviceId,
                        choice.paused ? "resume" : "pause",
                      ),
                    )
                  }
                >
                  {choice.paused ? "Go on" : "Pause"}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    act(
                      () => changeAutoUpdatesAction(serviceId, "off"),
                      `Turn off ${name}'s automatic updates? Every update asks you again, and PCP forgets what you chose here.`,
                    )
                  }
                >
                  Turn off
                </Button>
              </div>
            }
          />
        ) : updates.image ? (
          <ListRow title="Off" description="Every update asks you." />
        ) : null}
        {held ? (
          <ListRow
            title={
              <span className="flex flex-wrap items-center gap-2">
                A new image PCP did not deploy
                <Badge variant="warning">{HELD[held.kind]}</Badge>
              </span>
            }
            description={
              <>
                <span className={MONO}>{held.image}</span>
                <span className="mt-1 block">{held.reason}</span>
                {held.detail ? (
                  <details className="mt-1">
                    <summary className="cursor-pointer">What was said</summary>
                    <span className="block whitespace-pre-wrap break-words">
                      {held.detail}
                    </span>
                  </details>
                ) : null}
              </>
            }
            trailing={
              <Button
                variant="secondary"
                size="sm"
                disabled={pending}
                onClick={() =>
                  act(
                    () => runHeldImageAction(serviceId, held.image),
                    `Run this image in ${name}? PCP held it: ${held.reason} Its data stays.`,
                  )
                }
              >
                Run it anyway
              </Button>
            }
            data-testid="held-image"
          />
        ) : null}
        {history.length > 0 ? (
          <Disclosure
            title="History"
            description={`The last ${history.length === 1 ? "update" : `${history.length} updates`}`}
            className="bg-field"
            contentClassName="gap-0 divide-y divide-separator p-0"
          >
            {history.map((entry) => (
              <div
                key={`${entry.at}${entry.to}`}
                className="flex flex-col gap-1 px-4 py-3 text-sm"
              >
                <span>
                  {OUTCOME[entry.outcome]} {BY[entry.by]},{" "}
                  <LocalDate value={new Date(entry.at)} />
                </span>
                <span className={MONO}>{entry.to}</span>
                <span className="text-xs text-muted-foreground">From</span>
                <span className={MONO}>{entry.from}</span>
              </div>
            ))}
          </Disclosure>
        ) : null}
      </List>
      <FormError
        className="px-1"
        error={result.status === "error" ? result.error : null}
      />
      <FormNote
        className="px-1"
        message={result.status === "ok" ? result.message : null}
      />
      {updates.image ? (
        <Disclosure
          // Closed again once it is on, and filled in with what was chosen.
          key={JSON.stringify(choice)}
          title={choice ? "Change what is trusted" : "Turn on"}
          description="The image's tag, and the repository, workflow and branch that build it"
        >
          <ChoiceForm
            serviceId={serviceId}
            name={name}
            updates={updates}
            hasFolders={hasFolders}
          />
        </Disclosure>
      ) : null}
    </ListSection>
  )
}

function ChoiceForm({
  serviceId,
  name,
  updates,
  hasFolders,
}: {
  serviceId: string
  name: string
  updates: UpdatesView
  /** It is given folders of its SSH server, which each new image gets too. */
  hasFolders: boolean
}) {
  const [result, action] = useActionState<ServerActionResult, FormData>(
    setAutoUpdatesAction,
    { status: "idle" },
  )
  const { choice } = updates
  // GitHub's own registry names an image after its repository.
  const guess = /^ghcr\.io\/([^/]+\/[^/:]+):/.exec(updates.image ?? "")?.[1]
  // Kept here, not in the form: React empties one once its action answered.
  const [values, setValues] = useState({
    image: choice?.image ?? updates.image ?? "",
    repository: choice?.repository ?? guess ?? "",
    workflow: choice?.workflow ?? "",
    ref: choice?.ref ?? "refs/heads/main",
  })
  const field = (
    key: keyof typeof values,
    label: string,
    hint: string,
    placeholder: string,
  ) => (
    <Field label={label} htmlFor={`updates-${key}`} hint={hint}>
      <Input
        id={`updates-${key}`}
        name={key}
        value={values[key]}
        onChange={(event) =>
          setValues({ ...values, [key]: event.target.value })
        }
        placeholder={placeholder}
        required
        maxLength={400}
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="off"
        className="font-mono"
      />
    </Field>
  )

  return (
    <form action={action} className="flex flex-col gap-4">
      <input type="hidden" name="id" value={serviceId} />
      <div className="grid gap-4 sm:grid-cols-2">
        {field(
          "image",
          "Image and tag",
          "The tag your releases move.",
          "ghcr.io/you/app:latest",
        )}
        {field(
          "repository",
          "GitHub repository",
          "A public one, as owner/name.",
          "you/app",
        )}
        {field(
          "workflow",
          "Workflow",
          "The file that builds and signs the image.",
          ".github/workflows/release.yml",
        )}
        {field(
          "ref",
          "Branch or tags",
          "refs/heads/main, or refs/tags/v* for every tag that starts with v.",
          "refs/heads/main",
        )}
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">
        The workflow signs each image with GitHub&apos;s
        actions/attest-build-provenance and push-to-registry: true. PCP checks
        that for every new image, on the SSH server. An image that is not signed
        so, is older, or asks for another port, volume or root waits for you,
        and one that does not come up healthy is taken back.
      </p>
      <label className="flex items-start gap-2 text-sm">
        <Checkbox name="understood" value="on" required />
        <span>
          Whoever can push to that branch or those tags decides what runs in{" "}
          {name}, without PCP asking you
          {hasFolders ? ", and works on the folders you gave it" : ""}.
        </span>
      </label>
      <FormError error={result.status === "error" ? result.error : null} />
      <div>
        <SubmitButton pendingText="Saving…">
          {choice ? "Save" : "Turn on"}
        </SubmitButton>
      </div>
    </form>
  )
}
