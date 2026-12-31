"use client"

import { useActionState, useState, useTransition, type FormEvent } from "react"

import { Button, buttonVariants } from "@kaperkunde/ui/button"
import { Disclosure } from "@kaperkunde/ui/disclosure"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox, Input, Textarea } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List } from "@kaperkunde/ui/list"
import { SegmentedControl } from "@kaperkunde/ui/segmented-control"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { SwitchRow } from "@kaperkunde/ui/switch"
import { SecretPicker } from "@/components/secret-picker"
import {
  carryReportAction,
  discardReportAction,
  editReportAction,
  saveSupportAction,
  sendReportAction,
  writeReportAction,
  type SupportResult,
} from "@/lib/actions/support"
import type { SupportConfig } from "@/lib/core/support/config"

const IDLE: SupportResult = { status: "idle" }

function Status({ state }: { state: SupportResult }) {
  return (
    <>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
    </>
  )
}

/** The Support page's form: what it says goes nowhere yet. */
export function WriteReportForm() {
  const [state, action] = useActionState(writeReportAction, IDLE)
  const [kind, setKind] = useState<"problem" | "idea">("problem")
  const [text, setText] = useState("")

  return (
    <form
      action={action}
      className="flex flex-col gap-4"
      aria-label="Report a problem or an idea"
    >
      <SegmentedControl
        name="kind"
        legend="What it is"
        options={[
          { value: "problem", label: "A problem" },
          { value: "idea", label: "An idea" },
        ]}
        value={kind}
        onValueChange={setKind}
      />
      <Field
        label={kind === "idea" ? "Your idea" : "What went wrong"}
        htmlFor="report-text"
        hint="Leave out passwords, names and addresses. PCP takes out what it recognises, and shows you the whole report before anything is sent."
      >
        <Textarea
          id="report-text"
          name="text"
          rows={7}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={
            kind === "idea"
              ? "What you would like PCP to do, and what for."
              : "What you did, what you expected, and what happened."
          }
        />
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton pendingText="Preparing…">Read it first</SubmitButton>
        <Status state={state} />
      </div>
    </form>
  )
}

/** What the owner does with a report that waits: send it, or not. */
export function ReportActions({
  id,
  basis,
  outgoing,
  body,
  page,
  sends,
  email: filledIn,
  savedEmail,
  offered,
  carried,
  again,
}: {
  id: string
  basis: string
  outgoing: string
  body: string
  /** The support page's address. */
  page: string
  /** PCP can send it itself: with the owner's key, or to the page's app. */
  sends: "key" | "page" | null
  /** Where the link of an earlier send was mailed, or the one that is set. */
  email: string
  /** The address set for answers, or empty. */
  savedEmail: string
  /** Addresses of the owner's servers, while there is none to fill in. */
  offered: string[]
  /** The owner took it to the support page before. */
  carried: boolean
  /** Sent, but it arrives only with the link that was mailed. */
  again: boolean
}) {
  const [state, setState] = useState<SupportResult>(IDLE)
  const [copied, setCopied] = useState<boolean | null>(null)
  const [email, setEmail] = useState(filledIn)
  const [remember, setRemember] = useState(!again)
  const [pending, startTransition] = useTransition()
  const run = (action: () => Promise<SupportResult>) =>
    startTransition(async () => setState(await action()))

  const asksToRemember =
    sends === "page" && email.trim() !== "" && email.trim() !== savedEmail

  // Only where PCP cannot send it itself, or a send failed.
  // A link, so a phone and the desktop app open it as any other; the copy
  // is made in the same press, which is when a browser allows it.
  const carry = (
    <a
      href={page}
      target="_blank"
      rel="noreferrer"
      className={buttonVariants({
        variant: sends ? "secondary" : "default",
        size: "lg",
      })}
      onClick={() => {
        const copy = navigator.clipboard?.writeText(outgoing)

        if (copy) {
          copy.then(
            () => setCopied(true),
            () => setCopied(false),
          )
        } else {
          setCopied(false)
        }
        run(() => carryReportAction(id))
      }}
    >
      Copy and open the support page
    </a>
  )

  return (
    <div className="flex flex-col gap-4">
      {sends === "page" ? (
        <Field
          label={again ? "Your email address" : "Your email address (optional)"}
          htmlFor="report-email"
          hint="For answers. The support page may need one, and then mails you a link to confirm it. It goes with the report and nowhere else."
        >
          <Input
            id="report-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
      ) : null}
      {offered.length > 0 && !email ? (
        <div className="flex flex-wrap gap-2">
          {offered.map((address) => (
            <Button
              key={address}
              type="button"
              variant="secondary"
              className="max-w-full"
              onClick={() => setEmail(address)}
            >
              <span className="truncate">Use {address}</span>
            </Button>
          ))}
        </div>
      ) : null}
      {asksToRemember ? (
        <label className="flex items-start gap-2 text-sm">
          <Checkbox
            checked={remember}
            onChange={(event) => setRemember(event.target.checked)}
          />
          Remember it for the next reports, also ones an assistant sends
        </label>
      ) : null}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        {sends ? (
          <Button
            type="button"
            size="lg"
            disabled={pending}
            onClick={() =>
              run(() =>
                sendReportAction(id, basis, email, asksToRemember && remember),
              )
            }
          >
            {pending ? "Sending…" : again ? "Send again" : "Send"}
          </Button>
        ) : null}
        {again || (sends && state.status !== "error" && copied === null)
          ? null
          : carry}
        {carried || again ? null : (
          <Button
            type="button"
            variant="plain"
            size="lg"
            disabled={pending}
            onClick={() => run(() => discardReportAction(id))}
          >
            Discard
          </Button>
        )}
      </div>
      {copied === null ? null : (
        <FormNote
          message={
            copied
              ? "Copied. Paste it into the form on the support page."
              : "Your browser did not let PCP copy it. Select the text above and paste it into the form on the support page."
          }
        />
      )}
      <Status state={state} />
      {carried || again ? null : (
        <EditReport
          key={basis}
          body={body}
          pending={pending}
          onSave={(formData) => run(() => editReportAction(id, IDLE, formData))}
        />
      )}
    </div>
  )
}

/** Starts again with each saved text, so what came of it shows above it. */
function EditReport({
  body,
  pending,
  onSave,
}: {
  body: string
  pending: boolean
  onSave: (formData: FormData) => void
}) {
  return (
    <Disclosure title="Change the text" description="In your own words">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onSave(new FormData(event.currentTarget))
        }}
        className="flex flex-col gap-3"
        aria-label="Change the text"
      >
        <Field label="The report" htmlFor="report-edit">
          <Textarea id="report-edit" name="text" rows={8} defaultValue={body} />
        </Field>
        <div>
          <Button type="submit" variant="secondary" disabled={pending}>
            Save the text
          </Button>
        </div>
      </form>
    </Disclosure>
  )
}

/** Where reports go, and whether there are any. */
export function SupportSettingsForm({
  config,
  secrets,
  defaultPage,
}: {
  config: SupportConfig
  secrets: Array<{ id: string; name: string }>
  defaultPage: string
}) {
  const [state, setState] = useState<SupportResult>(IDLE)
  const [pending, startTransition] = useTransition()
  const [agent, setAgent] = useState(config.agent)

  // Sent from onSubmit rather than <form action>: React resets a form once
  // its action returns, which would lose what a refused save held and show
  // no key where one is chosen.
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formData = new FormData(event.currentTarget)
    startTransition(async () =>
      setState(await saveSupportAction(IDLE, formData)),
    )
  }

  return (
    <form
      onSubmit={save}
      className="flex flex-col gap-4"
      aria-label="Where reports go"
    >
      <List>
        <SwitchRow
          id="support-on"
          name="on"
          label="Reporting problems and ideas"
          description="Off, nobody can report anything: not you, not an assistant and not your AI agent."
          defaultChecked={config.on}
        />
        <SwitchRow
          id="support-shared"
          name="shared"
          label="Assistants handle each other's reports"
          description="Off, an assistant lists, reads, sends and discards only what its own token wrote. Never yours or your AI agent's."
          defaultChecked={config.shared}
        />
      </List>
      <Field
        label="Support page"
        htmlFor="support-page"
        hint={`The page of the app reports go to. Empty, it is PCP's own: ${defaultPage}`}
      >
        <Input
          id="support-page"
          name="page"
          defaultValue={config.page === defaultPage ? "" : config.page}
          placeholder={defaultPage}
          autoComplete="off"
        />
      </Field>
      <Field
        label="Email address for answers (optional)"
        htmlFor="support-email"
        hint="Filled in for you when you send a report, and goes with one an assistant sends. To the support page only, never with a key."
      >
        <Input
          id="support-email"
          name="email"
          type="email"
          defaultValue={config.email ?? ""}
          autoComplete="email"
        />
      </Field>
      <Field
        label="Send from PCP: address (optional)"
        htmlFor="support-direct"
        hint="A Kaido you have a key for, like https://support.example.com. PCP then sends reports there with the key, not to the support page."
      >
        <Input
          id="support-direct"
          name="directUrl"
          defaultValue={config.direct?.url ?? ""}
          placeholder="https://support.example.com"
          autoComplete="off"
        />
      </Field>
      <Field
        label="Send from PCP: key (optional)"
        htmlFor="support-secret"
        hint="One of your secrets, sent to that address only. It goes with a random ID of this PCP, never your name or email address. Where a Kaido lets the key speak for trusted accounts, a report you read and sent, or allowed an assistant to send, counts as a trusted one."
      >
        <SecretPicker
          id="support-secret"
          name="secretId"
          secrets={secrets}
          defaultValue={config.direct?.secretId ?? ""}
          emptyLabel="None"
          suggestion={{ label: "API key", context: "Support" }}
        />
      </Field>
      <div className="flex flex-col gap-2">
        <p className="text-[13px] font-medium">
          Problems your AI agent runs into
        </p>
        <SegmentedControl
          name="agent"
          legend="Problems your AI agent runs into"
          options={[
            { value: "off", label: "Off" },
            { value: "ask", label: "Ask me" },
            { value: "auto", label: "Send" },
          ]}
          value={agent}
          onValueChange={setAgent}
        />
        <p className="text-xs text-muted-foreground">
          {agent === "auto"
            ? "They go by themselves, so without the agent's own words: only what kind of problem it was, the kind of request and server, and PCP's version. This needs the address and key above."
            : agent === "ask"
              ? "They wait here until you send or discard them. The same problem is kept once, and at most five a day."
              : "Your AI agent reports nothing."}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="secondary" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
        <Status state={state} />
      </div>
    </form>
  )
}
