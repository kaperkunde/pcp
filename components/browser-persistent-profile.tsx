"use client"

import { useActionState, useEffect, useRef } from "react"

import { LocalDate } from "@/components/local-date"
import { Button } from "@kaperkunde/ui/button"
import { Card } from "@kaperkunde/ui/card"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import {
  addGoogleSignInAction,
  addPersistentSiteAction,
  forgetPersistentProfileAction,
  removePersistentSiteAction,
  saveBrowserRegionAction,
} from "@/lib/actions/browser"
import type { BrowserOverview } from "@/lib/core/browser/owner"
import type { ActionState } from "@/lib/server/action-state"

type Act = (
  run: () => Promise<ActionState>,
  options?: { confirm?: string },
) => void

/**
 * The persistent profile (#205) on the Browser page: the sites that open in
 * it, Google's sign-in in one click, what is kept of it and a way to forget
 * it. Only this page writes them.
 */
export function BrowserPersistentProfile({
  persistent,
  running,
  pending,
  act,
  onChanged,
}: {
  persistent: BrowserOverview["persistent"]
  /** The browser runs with the persistent profile now. */
  running: boolean
  pending: boolean
  act: Act
  onChanged: () => void
}) {
  const { sites, saved, overLimit, available } = persistent
  const hasGoogle = sites.some((site) => site.host === "google.com")

  return (
    <ListSection
      title="Persistent profile"
      footer="Sites listed here open in a real browser profile, as in a browser on your own computer, so a sign-in such as Google's lasts the way it does there. While the browser runs, the profile is in this machine's memory; once it closes, it is kept encrypted with your vault, saved after the assistants' actions, when you open this page and when you close the browser here. What changed since the last save is lost if PCP stops without closing it. The address an assistant or you open decides where a tab goes; a link or a redirect stays in the tab's profile. Exports never carry it, and tabs through an exit never use it."
      action={
        !hasGoogle && available ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() => act(addGoogleSignInAction)}
          >
            Add Google sign-in
          </Button>
        ) : null
      }
    >
      {!available ? (
        <Card className="p-4 text-sm text-muted-foreground">
          This machine has no folder in memory for it (a Mac, or Windows), so
          every site opens in the browser&apos;s usual sign-ins, below.
        </Card>
      ) : null}
      <List as="ul" aria-label="Persistent profile sites">
        {sites.length === 0 ? (
          <ListRow
            as="li"
            title={
              <span className="text-muted-foreground">
                No sites yet: every site opens with the sign-ins above.
              </span>
            }
          />
        ) : (
          sites.map((site) => (
            <ListRow
              as="li"
              key={site.host}
              title={site.label}
              trailing={
                <Button
                  type="button"
                  variant="plain"
                  size="sm"
                  disabled={pending}
                  aria-label={`Remove ${site.host}`}
                  onClick={() =>
                    act(() => removePersistentSiteAction(site.host))
                  }
                >
                  Remove
                </Button>
              }
            />
          ))
        )}
        <ListRow
          as="li"
          title={
            <span data-testid="browser-persistent-saved">
              {saved ? (
                <>
                  Kept: {Math.max(1, Math.round(saved.size / 1024))} KB in{" "}
                  {saved.files} files, saved <LocalDate value={saved.savedAt} />
                  .
                </>
              ) : (
                <span className="text-muted-foreground">Nothing kept yet.</span>
              )}
            </span>
          }
          description={
            overLimit
              ? "The profile grew past what PCP keeps, so its last save was refused: what is kept is older. Forget it and sign in again."
              : running
                ? "The browser is running with it now."
                : null
          }
          trailing={
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={pending || (!saved && !running)}
              onClick={() =>
                act(forgetPersistentProfileAction, {
                  confirm:
                    "Close the browser and forget the persistent profile? Its sites stay listed, signed out.",
                })
              }
            >
              Forget it
            </Button>
          }
        />
      </List>
      {available ? <AddSiteForm onAdded={onChanged} /> : null}
    </ListSection>
  )
}

/** A site to add: its name, and whether its subdomains come with it. */
function AddSiteForm({ onAdded }: { onAdded: () => void }) {
  const [state, action] = useActionState<ActionState, FormData>(
    addPersistentSiteAction,
    { status: "idle" },
  )
  const form = useRef<HTMLFormElement>(null)
  const handled = useRef<ActionState | null>(null)

  // Once per answer: the page's list follows it.
  useEffect(() => {
    if (state.status === "ok" && handled.current !== state) {
      handled.current = state
      form.current?.reset()
      onAdded()
    }
  }, [state, onAdded])

  return (
    <Card className="gap-3 p-4">
      <form ref={form} action={action} className="flex flex-col gap-2">
        <Field
          label="Add a site"
          htmlFor="browser-persistent-host"
          hint="Its name, like accounts.google.com. Saving may close the browser, its sign-ins saved, when it has to start with the profile."
        >
          <div className="flex gap-2">
            <Input
              id="browser-persistent-host"
              name="host"
              required
              maxLength={300}
              autoComplete="off"
              placeholder="accounts.google.com"
            />
            <SubmitButton variant="secondary" pendingText="Adding…">
              Add
            </SubmitButton>
          </div>
        </Field>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input type="checkbox" name="subdomains" />
          And its subdomains
        </label>
        <FormError error={state.status === "error" ? state.error : null} />
      </form>
    </Card>
  )
}

/** The browser's time zone and language: empty follows the machine. */
export function BrowserRegionForm({
  region,
}: {
  region: BrowserOverview["region"]
}) {
  const [state, action] = useActionState<
    ActionState<{ message: string }>,
    FormData
  >(saveBrowserRegionAction, { status: "idle" })

  return (
    <ListSection
      title="Time zone and language"
      footer={`What sites are told. Leave a field empty to follow this machine (now ${region.hostTimeZone}, ${region.hostLocale}), which in a container is often UTC and American English wherever you are. Saving closes the browser, its sign-ins saved.`}
    >
      <Card className="gap-3 p-4">
        <form action={action} className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Time zone"
              htmlFor="browser-time-zone"
              hint="As in the tz database, like Europe/Amsterdam."
            >
              <Input
                id="browser-time-zone"
                name="timeZone"
                maxLength={100}
                autoComplete="off"
                defaultValue={region.timeZone ?? ""}
                placeholder={region.hostTimeZone}
              />
            </Field>
            <Field
              label="Language"
              htmlFor="browser-locale"
              hint="A language and region, like nl-NL."
            >
              <Input
                id="browser-locale"
                name="locale"
                maxLength={35}
                autoComplete="off"
                defaultValue={region.locale ?? ""}
                placeholder={region.hostLocale}
              />
            </Field>
          </div>
          <div className="flex items-center gap-3">
            <SubmitButton variant="secondary" pendingText="Saving…">
              Save
            </SubmitButton>
            <FormNote message={state.status === "ok" ? state.message : null} />
          </div>
          <FormError error={state.status === "error" ? state.error : null} />
        </form>
      </Card>
    </ListSection>
  )
}
