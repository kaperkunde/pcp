"use client"

import Link from "next/link"
import { Suspense, use, useActionState, useState } from "react"

import { Badge } from "@kaperkunde/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@kaperkunde/ui/card"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Input, Select } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { ListRow } from "@kaperkunde/ui/list"
import { SegmentedControl } from "@kaperkunde/ui/segmented-control"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { SecretPicker } from "@/components/secret-picker"
import {
  addChatGatewayAction,
  changeChatGatewayAction,
  changeLinesAction,
  type ChatResult,
  deleteChatsAction,
  removeChatGatewayAction,
  useEndpointForChatsAction as addEndpoint,
} from "@/lib/actions/voice-chats"
import { CHAT_KIND_INFO, type KeyedChatKind } from "@/lib/core/voice/chat-kinds"
import { MAX_BAR, MIN_BAR } from "@/lib/core/voice/line-bars"
import type { ChatOverview } from "@/lib/core/voice/chat-settings"

const IDLE: ChatResult = { status: "idle" }

/** A gateway's models, which arrive after the page; null where it gave none. */
export type OfferedModels = Promise<Array<{ id: string; name: string }> | null>

function Status({ state }: { state: ChatResult }) {
  return (
    <>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
    </>
  )
}

function Offered({ id, models }: { id: string; models: OfferedModels }) {
  return (
    <datalist id={id}>
      {(use(models) ?? []).map((model) => (
        <option key={model.id} value={model.id}>
          {model.name}
        </option>
      ))}
    </datalist>
  )
}

function ModelField({
  id,
  value = "",
  models = null,
}: {
  id: string
  value?: string
  models?: OfferedModels | null
}) {
  return (
    <Field
      label="Model (optional)"
      htmlFor={id}
      hint="What a chat starts with, as the gateway names it. Empty: you choose one in the app."
    >
      <Input
        id={id}
        name="model"
        defaultValue={value}
        list={models ? `${id}-offered` : undefined}
        autoComplete="off"
        spellCheck={false}
      />
      {models ? (
        <Suspense>
          <Offered id={`${id}-offered`} models={models} />
        </Suspense>
      ) : null}
    </Field>
  )
}

/** A gateway the owner has: where its chats go, their model, its removal. */
export function ChatGatewayCard({
  gateway,
  models,
}: {
  gateway: ChatOverview["gateways"][number]
  models: OfferedModels | null
}) {
  const [state, action] = useActionState(changeChatGatewayAction, IDLE)
  const [removal, remove] = useActionState(removeChatGatewayAction, IDLE)
  const field = (name: string) => `chat-${gateway.id}-${name}`

  return (
    <Card data-testid="chat-gateway">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {gateway.name}
          <Badge variant="secondary">Chats</Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="text-sm break-words text-muted-foreground">
          {gateway.secret ? (
            <span className="block">
              Its key is your secret{" "}
              <Link href="/secrets" className="underline">
                {gateway.secret.name}
              </Link>
              {gateway.baseUrl ? `, which PCP sends to ${gateway.baseUrl}` : ""}
            </span>
          ) : null}
          {gateway.server ? (
            <span className="block">
              From your API endpoint{" "}
              <Link
                href={`/servers/${gateway.server.id}`}
                className="underline"
              >
                {gateway.server.name}
              </Link>
            </span>
          ) : null}
        </div>
        {gateway.problem ? (
          <p className="text-sm text-destructive" role="alert">
            {gateway.problem}
          </p>
        ) : null}

        <form
          action={action}
          // What is there is what was saved, or refused.
          onReset={(event) => event.preventDefault()}
          className="flex flex-col gap-4"
          aria-label={gateway.name}
        >
          <input type="hidden" name="id" value={gateway.id} />
          <Field label="Name" htmlFor={field("name")}>
            <Input
              id={field("name")}
              name="name"
              defaultValue={gateway.name}
              autoComplete="off"
              required
            />
          </Field>
          <ModelField
            id={field("model")}
            value={gateway.defaultModel}
            models={models}
          />
          <div className="flex flex-wrap items-center gap-2">
            <SubmitButton variant="secondary">Save</SubmitButton>
            <Status state={state} />
          </div>
        </form>

        <form
          action={remove}
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            if (
              !window.confirm(
                `Remove ${gateway.name}? Its chats stay on your phone but get no answer any more. Its secret stays under Secrets.`,
              )
            ) {
              event.preventDefault()
            }
          }}
        >
          <input type="hidden" name="id" value={gateway.id} />
          <SubmitButton variant="plain" pendingText="Removing…">
            Remove
          </SubmitButton>
          <Status state={removal} />
        </form>
      </CardContent>
    </Card>
  )
}

/** An API endpoint the owner has that can chat: used only by this press. */
export function UseEndpointForChats({
  candidate,
}: {
  candidate: ChatOverview["candidates"][number]
}) {
  const [state, action] = useActionState(addEndpoint, IDLE)

  return (
    <ListRow
      as="li"
      data-testid="chat-candidate"
      title={candidate.name}
      description={
        <span className="break-words">
          Answers at {candidate.baseUrl}, with your secret &ldquo;
          {candidate.secret.name}&rdquo;
        </span>
      }
    >
      <form
        action={action}
        onReset={(event) => event.preventDefault()}
        className="flex basis-full flex-wrap items-end gap-2"
        aria-label={`Use ${candidate.name} for chats`}
      >
        <input type="hidden" name="endpoint" value={candidate.id} />
        <input type="hidden" name="baseUrl" value={candidate.baseUrl} />
        <input type="hidden" name="secretId" value={candidate.secret.id} />
        {candidate.again ? null : (
          <ModelField id={`chat-endpoint-${candidate.id}`} />
        )}
        <SubmitButton variant="secondary">Use for chats</SubmitButton>
        <Status state={state} />
      </form>
    </ListRow>
  )
}

const CHOICES: Array<{ value: KeyedChatKind; label: string }> = [
  { value: "orq", label: "Orq" },
  { value: "featherless", label: "Featherless" },
  { value: "openai_compatible", label: "Another" },
]

const ABOUT: Record<KeyedChatKind, string> = {
  orq: "Orq's router, with the models of many makers. Make an API key in your Orq workspace.",
  featherless:
    "Open models, by the month. Make an API key in your Featherless account.",
  openai_compatible:
    "Any provider that answers OpenAI's /chat/completions, at a public https address.",
}

export function AddChatGateway({
  secrets,
}: {
  secrets: ChatOverview["secrets"]
}) {
  const [state, action] = useActionState(addChatGatewayAction, IDLE)
  const [kind, setKind] = useState<KeyedChatKind>("orq")

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add a chat gateway</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          action={action}
          // As on the voice provider's form: a refusal keeps what was typed.
          onReset={(event) => {
            if (state.status === "error") event.preventDefault()
            else setKind("orq")
          }}
          className="flex flex-col gap-4"
          aria-label="Add a chat gateway"
        >
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            For plain chats in the app: you talk with a model alone, which has
            no tools, memories or anything else of yours. PCP asks the model
            itself, so your phone never gets this key.
          </p>
          <SegmentedControl<KeyedChatKind>
            name="kind"
            legend="Gateway"
            options={CHOICES}
            value={kind}
            onValueChange={setKind}
          />
          <p className="text-xs text-muted-foreground">{ABOUT[kind]}</p>
          <Field
            label={kind === "openai_compatible" ? "Name" : "Name (optional)"}
            htmlFor="chat-name"
            hint="What the app calls it."
          >
            <Input
              id="chat-name"
              name="name"
              autoComplete="off"
              placeholder={CHAT_KIND_INFO[kind].title}
            />
          </Field>
          {kind === "openai_compatible" ? (
            <Field
              label="Address"
              htmlFor="chat-url"
              hint="Up to /chat/completions, like https://api.example.com/v1. It cannot be changed later: your key goes there."
            >
              <Input
                id="chat-url"
                name="url"
                placeholder="https://api.example.com/v1"
                autoComplete="off"
                required
              />
            </Field>
          ) : null}
          <ModelField id="chat-model" />
          <Field
            label="API key"
            htmlFor="chat-secret"
            hint="One of your secrets. PCP sends it to this gateway only; no phone or assistant gets it."
          >
            <SecretPicker
              id="chat-secret"
              name="secretId"
              key={kind}
              secrets={secrets}
              suggestion={{
                label: "chat key",
                context: CHAT_KIND_INFO[kind].title,
              }}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <SubmitButton>Add</SubmitButton>
            <Status state={state} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

const OUTCOMES: Record<string, string> = {
  kept: "said as it was",
  trimmed: "said shorter",
  adapted: "said a little differently",
  dropped: "not said",
  unsure: "not certain",
  timeout: "too late",
  failed: "failed",
}

function Outcomes({
  outcomes,
}: {
  outcomes: Promise<Partial<Record<string, number>>>
}) {
  const counts = Object.entries(use(outcomes))

  return (
    <p className="text-xs text-muted-foreground">
      {counts.length === 0
        ? "Nothing was checked yet."
        : `The last checks: ${counts.map(([outcome, times]) => `${times} ${OUTCOMES[outcome] ?? outcome}`).join(", ")}.`}
    </p>
  )
}

const percent = (bar: number) => String(Math.round(bar * 100))

/** Who decides about an answer that waits while the owner says more. */
export function LineCheck({
  lines,
  gateways,
  outcomes,
}: {
  lines: ChatOverview["lines"]
  gateways: Array<{ id: string; name: string }>
  outcomes: Promise<Partial<Record<string, number>>> | null
}) {
  const [state, action] = useActionState(changeLinesAction, IDLE)
  const bounds = {
    type: "number",
    min: MIN_BAR * 100,
    max: MAX_BAR * 100,
    required: true,
  } as const
  const chosen = gateways.some(({ id }) => id === lines.check?.gatewayId)
    ? lines.check!.gatewayId
    : ""

  return (
    <Card>
      <CardHeader>
        <CardTitle>When you add something in a call</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          action={action}
          onReset={(event) => event.preventDefault()}
          className="flex flex-col gap-4"
          aria-label="When you add something in a call"
        >
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            If you say more while an answer waits, your phone decides whether
            that answer is still right. Where it is not certain, a small, fast
            model can: it gets the waiting answer and what you said before and
            after it, and lets it be said, shortens it, or gives it back to the
            assistant. Without one, the assistant answers anew.
          </p>
          <Field label="Ask a model at" htmlFor="lines-gateway">
            <Select
              id="lines-gateway"
              name="gateway"
              defaultValue={chosen}
              key={chosen}
            >
              <option value="">No model</option>
              {gateways.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Fast model"
            htmlFor="lines-model"
            hint="As the gateway names it. One that answers in under a second: a later answer is not waited for."
          >
            <Input
              id="lines-model"
              name="model"
              defaultValue={lines.check?.model ?? ""}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field
            label="Your phone decides from (%)"
            htmlFor="lines-phone-bar"
            hint="How certain it has to be."
          >
            <Input
              id="lines-phone-bar"
              name="phoneBar"
              defaultValue={percent(lines.phoneBar)}
              {...bounds}
            />
          </Field>
          <Field label="The model decides from (%)" htmlFor="lines-model-bar">
            <Input
              id="lines-model-bar"
              name="modelBar"
              defaultValue={percent(lines.modelBar)}
              {...bounds}
            />
          </Field>
          {outcomes ? (
            <Suspense>
              <Outcomes outcomes={outcomes} />
            </Suspense>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <SubmitButton variant="secondary">Save</SubmitButton>
            <Status state={state} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

/** What PCP keeps of the chats, for when the phone that had them is gone. */
export function KeptChats({ kept }: { kept: number }) {
  const [state, action] = useActionState(deleteChatsAction, IDLE)

  return (
    <form
      action={action}
      className="flex flex-wrap items-center gap-2 px-1"
      aria-label="Kept chats"
      onSubmit={(event) => {
        if (
          !window.confirm(
            "Delete every plain chat PCP keeps? None of them can go on after this. What your phone keeps itself stays there.",
          )
        ) {
          event.preventDefault()
        }
      }}
    >
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        {kept === 0
          ? "PCP keeps no plain chats."
          : `PCP keeps ${kept === 1 ? "1 plain chat" : `${kept} plain chats`}, encrypted, until you delete the conversation on your phone.`}
      </p>
      {kept > 0 ? (
        <SubmitButton variant="plain" pendingText="Deleting…">
          Delete all chats
        </SubmitButton>
      ) : null}
      <Status state={state} />
    </form>
  )
}
