"use client"

import Link from "next/link"
import { type ReactNode, Suspense, useActionState, useState } from "react"

import { Badge } from "@kaperkunde/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@kaperkunde/ui/card"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox, Input, Select, Textarea } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { ListRow } from "@kaperkunde/ui/list"
import { SegmentedControl } from "@kaperkunde/ui/segmented-control"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import {
  OrqEndpointModel,
  OrqModelField,
  OrqVoiceFields,
  OrqVoiceFieldsPending,
} from "@/components/orq-voice-fields"
import { SecretPicker } from "@/components/secret-picker"
import {
  addVoiceProviderAction,
  changeVoiceProviderAction,
  removeVoiceProviderAction,
  saveCallSkillsAction,
  useEndpointForVoiceAction as addEndpoint,
  type VoiceResult,
} from "@/lib/actions/voice"
import type { OrqModels } from "@/lib/core/voice/orq-models"
import {
  type KeyedKind,
  VOICE_KIND_INFO,
  type VoiceModel,
} from "@/lib/core/voice/providers"
import type { VoiceOverview } from "@/lib/core/voice/setup"

const IDLE: VoiceResult = { status: "idle" }

type Provider = VoiceOverview["providers"][number]

function Status({ state }: { state: VoiceResult }) {
  return (
    <>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
    </>
  )
}

/** One of the known models, or a typed one where the provider takes any. */
function ModelField({
  id,
  models,
  closed,
  value,
  usual,
}: {
  id: string
  models: VoiceModel[]
  closed: boolean
  value: string
  usual: string | null
}) {
  if (closed) {
    return (
      <Field label="Model" htmlFor={id}>
        <Select id={id} name="model" defaultValue={value || (usual ?? "")}>
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))}
        </Select>
      </Field>
    )
  }

  return (
    <Field
      label="Model"
      htmlFor={id}
      hint={
        usual
          ? `As the provider names it. Empty: ${usual}.`
          : "As the provider names it."
      }
    >
      <Input
        id={id}
        name="model"
        defaultValue={value}
        list={`${id}-known`}
        autoComplete="off"
        spellCheck={false}
      />
      <datalist id={`${id}-known`}>
        {models.map((model) => (
          <option key={model.id} value={model.id}>
            {model.label}
          </option>
        ))}
      </datalist>
    </Field>
  )
}

/** A provider the owner has: what it is, what it speaks with, its removal. */
export function VoiceProviderCard({
  provider,
  orqModels,
  handedOver,
}: {
  provider: Provider
  /** Orq's own list, for Orq: it arrives after the page. */
  orqModels: Promise<OrqModels> | null
  handedOver: ReactNode
}) {
  const [state, action] = useActionState(changeVoiceProviderAction, IDLE)
  const [removal, remove] = useActionState(removeVoiceProviderAction, IDLE)
  const info = VOICE_KIND_INFO[provider.kind]
  // PCP asks ElevenLabs and a service for their voices itself.
  const listsVoices =
    provider.kind === "elevenlabs" || provider.kind === "service"
  const field = (name: string) => `voice-${provider.id}-${name}`
  const orq = {
    prefix: `voice-${provider.id}`,
    model: provider.usualModel ?? "",
    voice: provider.defaultVoice,
    voices: provider.voices,
  }

  return (
    <Card data-testid="voice-provider">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {provider.name}
          {provider.name === info.title ? null : (
            <Badge variant="secondary">{info.title}</Badge>
          )}
          {provider.addedByPhone ? (
            <Badge variant="outline">Added on your phone</Badge>
          ) : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="text-sm break-words text-muted-foreground">
          {provider.secret ? (
            <span className="block">
              Its key is your secret{" "}
              <Link href="/secrets" className="underline">
                {provider.secret.name}
              </Link>
              {provider.baseUrl ? `, sent to ${provider.baseUrl}` : ""}
            </span>
          ) : null}
          {provider.server ? (
            <span className="block">
              {provider.kind === "service"
                ? "Speaks through PCP, from your service "
                : "From your API endpoint "}
              <Link
                href={`/servers/${provider.server.id}`}
                className="underline"
              >
                {provider.server.name}
              </Link>
            </span>
          ) : null}
          {handedOver}
        </div>
        {provider.problem ? (
          <p className="text-sm text-destructive" role="alert">
            {provider.problem}
          </p>
        ) : null}

        <form
          action={action}
          // React resets a form once its action is done, which would put a
          // list back to its first choice; what is there is what was saved,
          // or refused.
          onReset={(event) => event.preventDefault()}
          className="flex flex-col gap-4"
          aria-label={provider.name}
        >
          <input type="hidden" name="id" value={provider.id} />
          <Field label="Name" htmlFor={field("name")}>
            <Input
              id={field("name")}
              name="name"
              defaultValue={provider.name}
              autoComplete="off"
              required
            />
          </Field>
          {orqModels ? (
            <Suspense fallback={<OrqVoiceFieldsPending {...orq} />}>
              <OrqVoiceFields {...orq} models={orqModels} />
            </Suspense>
          ) : (
            <>
              <ModelField
                id={field("model")}
                models={provider.models}
                closed={info.closed}
                value={provider.defaultModel}
                usual={provider.usualModel}
              />
              <Field
                label="Voice (optional)"
                htmlFor={field("voice")}
                hint={
                  provider.usualVoice && !provider.defaultVoice
                    ? `Its id at the provider; you can also choose it in the app. Empty: ${provider.usualVoice}.`
                    : "Its id at the provider; you can also choose it in the app."
                }
              >
                <Input
                  id={field("voice")}
                  name="voice"
                  defaultValue={provider.defaultVoice}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
            </>
          )}
          {listsVoices ? null : (
            <Field
              label="Voices to choose from (optional)"
              htmlFor={field("voices")}
              hint="PCP cannot ask this provider for its voices. One a line: its id, or its id | a name."
            >
              <Textarea
                id={field("voices")}
                name="voices"
                rows={3}
                defaultValue={provider.voices
                  .map(({ id, name }) => (id === name ? id : `${id} | ${name}`))
                  .join("\n")}
                spellCheck={false}
              />
            </Field>
          )}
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
                `Remove ${provider.name}? Its secret stays under Secrets, and a phone that has the key keeps its copy.`,
              )
            ) {
              event.preventDefault()
            }
          }}
        >
          <input type="hidden" name="id" value={provider.id} />
          <SubmitButton variant="plain" pendingText="Removing…">
            Remove
          </SubmitButton>
          <Status state={removal} />
        </form>
      </CardContent>
    </Card>
  )
}

/** An API endpoint the owner has that can speak: used only by this press. */
export function UseEndpointForVoice({
  candidate,
  orqModels,
  asked,
}: {
  candidate: VoiceOverview["candidates"][number]
  /** For one at Orq's address: its list, which arrives after the page. */
  orqModels: Promise<OrqModels> | null
  asked: boolean
}) {
  const [state, action] = useActionState(addEndpoint, IDLE)
  const model = `voice-endpoint-${candidate.id}`

  return (
    <ListRow
      as="li"
      data-testid="voice-candidate"
      title={
        <span className="flex flex-wrap items-center gap-2">
          {candidate.name}
          {asked ? <Badge>Asked for by your phone</Badge> : null}
        </span>
      }
      description={
        <span className="break-words">
          Speaks at {candidate.baseUrl} with your secret &ldquo;
          {candidate.secret.name}&rdquo;, which your phones get
        </span>
      }
    >
      <form
        action={action}
        // As on a provider's card: what was chosen stays after a refusal.
        onReset={(event) => event.preventDefault()}
        className="flex basis-full flex-wrap items-end gap-2"
        aria-label={`Use ${candidate.name} for voice`}
      >
        <input type="hidden" name="endpoint" value={candidate.id} />
        <input type="hidden" name="baseUrl" value={candidate.baseUrl} />
        <input type="hidden" name="secretId" value={candidate.secret.id} />
        {candidate.again ? null : orqModels ? (
          <div className="flex min-w-0 basis-full flex-col gap-2">
            <Suspense
              fallback={
                <OrqVoiceFieldsPending
                  prefix={`voice-endpoint-${candidate.id}`}
                  model={ORQ_MODEL}
                  voice=""
                />
              }
            >
              <OrqEndpointModel id={model} models={orqModels} />
            </Suspense>
          </div>
        ) : (
          <Field label="Model" htmlFor={model}>
            <Input
              id={model}
              name="model"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </Field>
        )}
        <SubmitButton variant="secondary">Use for voice</SubmitButton>
        <Status state={state} />
      </form>
    </ListRow>
  )
}

const ORQ_MODEL = VOICE_KIND_INFO.orq.defaultModel!

type Choice = KeyedKind | "service"

const CHOICES: Array<{ value: Choice; label: string }> = [
  { value: "elevenlabs", label: "ElevenLabs" },
  { value: "orq", label: "Orq" },
  { value: "openai_compatible", label: "Another" },
  { value: "service", label: "As a service" },
]

const ABOUT: Record<Choice, string> = {
  elevenlabs:
    "Make an API key on elevenlabs.io; one limited to text to speech and reading voices is enough.",
  orq: "Orq's router, with ElevenLabs' voices among others. Make an API key in your Orq workspace.",
  openai_compatible:
    "Any provider that answers OpenAI's /audio/speech with sound as PCM, at a public https address.",
  service:
    "A voice you run yourself, reached through its SSH server and never from outside. No key.",
}

export function AddVoiceProvider({
  services,
  secrets,
  wantedService,
}: {
  services: VoiceOverview["services"]
  secrets: VoiceOverview["secrets"]
  /** The service the phone asked for (`?use=`), chosen to start with. */
  wantedService?: string
}) {
  const [state, action] = useActionState(addVoiceProviderAction, IDLE)
  const first: Choice = wantedService ? "service" : "elevenlabs"
  const [kind, setKind] = useState<Choice>(first)
  const [orqModel, setOrqModel] = useState(ORQ_MODEL)
  const info = VOICE_KIND_INFO[kind]

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add a voice provider</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          action={action}
          // React resets a form once its action is done, which would put the
          // provider back to the first one under another's fields. A refusal
          // keeps what was typed; a provider added starts over.
          onReset={(event) => {
            if (state.status === "error") event.preventDefault()
            else setKind(first)
          }}
          className="flex flex-col gap-4"
          aria-label="Add a voice provider"
        >
          <SegmentedControl<Choice>
            name="kind"
            legend="Provider"
            options={CHOICES}
            value={kind}
            onValueChange={setKind}
          />
          <p className="text-xs text-muted-foreground">{ABOUT[kind]}</p>

          {kind === "service" ? (
            <Field
              label="Service"
              htmlFor="voice-service"
              hint={
                <>
                  Launch Kokoro from{" "}
                  <Link href="/plugins/voice" className="underline">
                    PCP&apos;s common items
                  </Link>
                  , then choose it here.
                </>
              }
            >
              {services.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  You have no service to choose yet.
                </p>
              ) : (
                <Select
                  id="voice-service"
                  name="service"
                  defaultValue={
                    wantedService ?? services.find((one) => one.kokoro)?.id
                  }
                >
                  <option value="">Choose a service</option>
                  {services.map((service) => (
                    <option key={service.id} value={service.id}>
                      {service.name}
                      {service.kokoro ? " (Kokoro)" : ""}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : (
            <>
              {kind === "openai_compatible" ? (
                <>
                  <Field label="Name" htmlFor="voice-name">
                    <Input id="voice-name" name="name" autoComplete="off" />
                  </Field>
                  <Field
                    label="Address"
                    htmlFor="voice-url"
                    hint="Up to /audio/speech, like https://api.example.com/v1. It cannot be changed later: your key goes there."
                  >
                    <Input
                      id="voice-url"
                      name="url"
                      placeholder="https://api.example.com/v1"
                      autoComplete="off"
                      required
                    />
                  </Field>
                </>
              ) : null}
              {kind === "orq" ? (
                <OrqModelField
                  id="voice-model"
                  value={orqModel}
                  onValueChange={setOrqModel}
                  saved={ORQ_MODEL}
                  list={null}
                />
              ) : (
                <ModelField
                  key={kind}
                  id="voice-model"
                  models={info.models}
                  closed={info.closed}
                  value=""
                  usual={info.defaultModel}
                />
              )}
              <Field
                label="API key"
                htmlFor="voice-secret"
                hint="One of your secrets. The phones you share voice keys with are handed its value; an assistant never is."
              >
                <SecretPicker
                  id="voice-secret"
                  name="secretId"
                  key={kind}
                  secrets={secrets}
                  suggestion={{ label: "voice key", context: info.title }}
                />
              </Field>
            </>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <SubmitButton>Add</SubmitButton>
            <Status state={state} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

/** The skills a session follows on every voice call, among the shared ones. */
export function CallSkills({
  skills,
  chosen,
}: {
  skills: Array<{ id: string; name: string; description: string }>
  chosen: string[]
}) {
  const [state, action] = useActionState(saveCallSkillsAction, IDLE)

  return (
    <Card>
      <CardHeader>
        <CardTitle>Skills for voice calls</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          A session is told to load these as a call starts, and again when its
          context was compacted during the call. It can only load a skill that
          its assistant sees.
        </p>
        {skills.length === 0 ? (
          <p className="text-sm">
            You have no skills yet. Add one under{" "}
            <Link href="/skills" className="underline">
              Skills
            </Link>
            .
          </p>
        ) : (
          <form
            action={action}
            // A refusal keeps the boxes as they were ticked.
            onReset={(event) => event.preventDefault()}
            className="flex flex-col gap-4"
            aria-label="Skills for voice calls"
          >
            <div className="flex flex-col gap-2">
              {skills.map((skill) => (
                <label
                  key={skill.id}
                  className="flex cursor-pointer items-start gap-2 text-sm"
                >
                  <Checkbox
                    name="skill"
                    value={skill.id}
                    defaultChecked={chosen.includes(skill.id)}
                    aria-label={skill.name}
                  />
                  <span className="min-w-0">
                    {skill.name}
                    <span className="line-clamp-2 text-[13px] text-muted-foreground">
                      {skill.description}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <Status state={state} />
            <div>
              <SubmitButton>Save</SubmitButton>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  )
}
