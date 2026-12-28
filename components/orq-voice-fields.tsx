"use client"

import { type ReactNode, use, useState } from "react"

import { Input, Select } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import type { OrqModel, OrqModels } from "@/lib/core/voice/orq-models"
import {
  hasEmotionTags,
  VOICE_KIND_INFO,
  voiceFamily,
  type VoiceOption,
  voicesFor,
} from "@/lib/core/voice/providers"

const ORQ = VOICE_KIND_INFO.orq
const TAGS = "acts out tone tags"

/** The choice to type one; no model or voice has a line break in it. */
const OTHER = "\n"

/**
 * One of a list, or typed under "Other". What is saved goes in a hidden
 * field, so the list itself never has to hold it.
 */
function ListOrTyped({
  id,
  name,
  label,
  typedLabel,
  value,
  onValueChange,
  hint,
  children,
}: {
  id: string
  name: string
  label: string
  typedLabel: string
  value: string
  onValueChange: (value: string) => void
  hint?: ReactNode
  /** The options, but Other. */
  children: ReactNode
}) {
  const [typing, setTyping] = useState(false)

  return (
    <>
      <input type="hidden" name={name} value={value} />
      <Field label={label} htmlFor={id} hint={hint}>
        <Select
          id={id}
          value={typing ? OTHER : value}
          onChange={({ target }) => {
            setTyping(target.value === OTHER)
            onValueChange(target.value === OTHER ? "" : target.value)
          }}
        >
          {children}
          <option value={OTHER}>Other…</option>
        </Select>
      </Field>
      {typing ? (
        <Field label={typedLabel} htmlFor={`${id}-typed`}>
          <Input
            id={`${id}-typed`}
            value={value}
            onChange={({ target }) => onValueChange(target.value)}
            autoComplete="off"
            spellCheck={false}
            required
          />
        </Field>
      ) : null}
    </>
  )
}

function described(model: OrqModel, all: OrqModel[]): string {
  const twin = all.some(
    (one) =>
      one.id !== model.id &&
      one.name === model.name &&
      one.provider === model.provider,
  )
  return [
    twin ? `${model.name} (${model.id})` : model.name,
    model.provider,
    model.price ?? "price unknown",
    ...(model.emotionTags ? [TAGS] : []),
  ].join(" · ")
}

/** Orq's models, or without its list the ones PCP knows. */
export function OrqModelField({
  id,
  value,
  onValueChange,
  saved,
  list,
}: {
  id: string
  value: string
  onValueChange: (value: string) => void
  /** Stays a choice when the list has no such model. */
  saved: string
  /** None while there is no key to ask Orq with. */
  list: OrqModels | null
}) {
  const models = list?.models ?? null
  const known = (models ?? ORQ.models).some((model) => model.id === saved)
  const off = models?.some((model) => model.id === value && !model.on)
  const group = (label: string, some: OrqModel[]) =>
    some.length > 0 ? (
      <optgroup label={label}>
        {some.map((model) => (
          <option key={model.id} value={model.id}>
            {described(model, models!)}
          </option>
        ))}
      </optgroup>
    ) : null

  return (
    <>
      <ListOrTyped
        id={id}
        name="model"
        label="Model"
        typedLabel="Name of the model, as Orq has it"
        value={value}
        onValueChange={onValueChange}
        hint={
          list
            ? list.problem
            : "Once Orq is added, you can choose from all its speech models here."
        }
      >
        {known ? null : (
          <option value={saved}>
            {[
              saved,
              ...(models ? ["not in Orq's list"] : []),
              ...(hasEmotionTags(saved) ? [TAGS] : []),
            ].join(" · ")}
          </option>
        )}
        {models ? (
          <>
            {group(
              "Turned on in your Orq workspace",
              models.filter((model) => model.on),
            )}
            {group(
              "Not turned on, by Orq's list: see its Model Garden",
              models.filter((model) => !model.on),
            )}
          </>
        ) : (
          ORQ.models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))
        )}
      </ListOrTyped>
      {off ? (
        <p className="text-sm text-destructive" role="status">
          Orq does not list this model as turned on in your workspace, so it may
          refuse to speak with it. You can turn it on in Orq&apos;s Model
          Garden.
        </p>
      ) : null}
    </>
  )
}

/**
 * The model for an API endpoint at Orq's, before it is used for voice: PCP's
 * usual one to start with, unless only others are turned on.
 */
export function OrqEndpointModel({
  id,
  models,
}: {
  id: string
  models: Promise<OrqModels>
}) {
  const list = use(models)
  const [first] = useState(() => {
    const usual = ORQ.defaultModel!
    const all = list.models ?? []
    const on = all.filter((model) => model.on)
    const among = on.length > 0 ? on : all
    return among.some((model) => model.id === usual)
      ? usual
      : (among[0]?.id ?? usual)
  })
  const [model, setModel] = useState(first)

  return (
    <OrqModelField
      id={id}
      value={model}
      onValueChange={setModel}
      saved={first}
      list={list}
    />
  )
}

type Saved = {
  /** Before the names of the fields' ids. */
  prefix: string
  model: string
  voice: string
  /** The voices the owner typed for it. */
  voices: VoiceOption[]
}

/** While Orq is asked: what is saved, so the form can be saved as it is. */
export function OrqVoiceFieldsPending({
  prefix,
  model,
  voice,
}: Omit<Saved, "voices">) {
  return (
    <>
      <input type="hidden" name="model" value={model} />
      <input type="hidden" name="voice" value={voice} />
      <Field
        label="Model"
        htmlFor={`${prefix}-model`}
        hint="Asking Orq for its models…"
      >
        <Select id={`${prefix}-model`} disabled>
          <option>{model}</option>
        </Select>
      </Field>
    </>
  )
}

/**
 * The model and voice of Orq. A voice belongs to the maker of the model it
 * was chosen for: with another's model it is not kept, and that is said.
 */
export function OrqVoiceFields({
  prefix,
  models,
  ...saved
}: Saved & { models: Promise<OrqModels> }) {
  const list = use(models)
  const [model, setModel] = useState(saved.model)
  const [chosen, setChosen] = useState({
    voice: saved.voice,
    of: voiceFamily(saved.model),
  })
  // A name still being typed says nothing yet of whose it is.
  const family = voiceFamily(model) || chosen.of
  const voice = chosen.of === family ? chosen.voice : ""
  const setVoice = (next: string) => setChosen({ voice: next, of: family })
  const { voices, usual } = voicesFor("orq", `${family}/`)
  const id = `${prefix}-voice`
  const dropped =
    chosen.voice && !voice
      ? `"${chosen.voice}" is a voice for another provider's model, so it is not kept. `
      : ""

  const options = [...voices, ...saved.voices].filter(
    (one, index, all) => all.findIndex(({ id }) => id === one.id) === index,
  )

  return (
    <>
      <OrqModelField
        id={`${prefix}-model`}
        value={model}
        onValueChange={setModel}
        saved={saved.model}
        list={list}
      />
      {voices.length > 0 ? (
        <ListOrTyped
          key="listed"
          id={id}
          name="voice"
          label="Voice (optional)"
          typedLabel="The voice's id"
          value={voice}
          onValueChange={setVoice}
          hint={`${dropped}You can also choose it in the app.`}
        >
          <option value="">
            {`PCP's choice (${voices.find((one) => one.id === usual)?.name ?? usual})`}
          </option>
          {saved.voice &&
          voiceFamily(saved.model) === family &&
          !options.some((one) => one.id === saved.voice) ? (
            <option value={saved.voice}>{saved.voice}</option>
          ) : null}
          {options.map((one) => (
            <option key={one.id} value={one.id}>
              {one.name}
            </option>
          ))}
        </ListOrTyped>
      ) : (
        <Field
          key="typed"
          label="Voice (optional)"
          htmlFor={id}
          hint={`${dropped}Its id at the model's provider: Orq has no list of them. You can also choose it in the app.`}
        >
          <Input
            id={id}
            name="voice"
            value={voice}
            onChange={({ target }) => setVoice(target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      )}
    </>
  )
}
