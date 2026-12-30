"use client"

import { KeyRound } from "lucide-react"
import { useLayoutEffect, useRef, useState, useTransition } from "react"

import { Button } from "@kaperkunde/ui/button"
import { FormError } from "@kaperkunde/ui/form-status"
import { Input, Select } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { createPickedSecretAction } from "@/lib/actions/secrets"
import { suggestSecretName } from "@/lib/secret-suggestion"
import { loginNameHints } from "@/components/secret-field-hints"
import { SecretValueInput } from "@/components/secret-input"

export type SecretOption = { id: string; name: string }

/** What the new secret is called, taken from the form it is typed in. */
export type SecretSuggestion = {
  /** What the secret is: "API key", "password". Ends the suggested name. */
  label: string
  /** A field of the same form whose text starts it: the server's name. */
  from?: string
  /** Or the words themselves, where the form holds none: a provider's name. */
  context?: string
  /** Its value has several lines: a private key. */
  lines?: boolean
}

/**
 * The one way an owner picks a secret: the choice, and beside it a button to
 * type a new one in. The new secret is saved at once, under a name suggested
 * from the form (editable first), and selected. Where a secret is picked,
 * this is the picker (the Secrets page's own Add a secret is the exception).
 * It sends the chosen id as `name`; the typed value never goes with the form.
 *
 * The panel holds no form of its own and its fields no `name`: it sits
 * inside the page's form, and Enter in it saves the secret, not the form.
 */
export function SecretPicker({
  id,
  name,
  secrets,
  value,
  defaultValue = "",
  onValueChange,
  emptyLabel = "Choose a secret…",
  required,
  disabled,
  suggestion,
  className,
}: {
  id: string
  name: string
  secrets: SecretOption[]
  /** Set, the form holds the choice; else the picker does. */
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  /** The empty choice's words: "None" where a secret is optional. */
  emptyLabel?: string
  required?: boolean
  disabled?: boolean
  suggestion: SecretSuggestion
  className?: string
}) {
  const [ownValue, setOwnValue] = useState(defaultValue)
  const [made, setMade] = useState<SecretOption[]>([])
  const [open, setOpen] = useState(false)
  const [newName, setNewName] = useState("")
  const [newValue, setNewValue] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const select = useRef<HTMLSelectElement>(null)
  const valueField = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  const shown = value ?? ownValue
  const all = [
    ...secrets,
    ...made.filter((m) => !secrets.some((s) => s.id === m.id)),
  ]

  // The value is what they came to type: the name is only suggested. Focused
  // as the panel appears, never a frame later: by then they may be in the
  // name, and the rest of it would be typed into the value.
  useLayoutEffect(() => {
    if (open) {
      valueField.current?.focus()
    }
  }, [open])

  const choose = (next: string) => {
    setOwnValue(next)
    onValueChange?.(next)
  }

  const start = () => {
    const field = suggestion.from
      ? select.current?.form?.elements.namedItem(suggestion.from)
      : null
    const context =
      suggestion.context ??
      (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
        ? field.value
        : "")

    setNewName(
      suggestSecretName(
        context,
        suggestion.label,
        all.map((secret) => secret.name),
      ),
    )
    setNewValue("")
    setError(null)
    setOpen(true)
  }

  const save = () => {
    startTransition(async () => {
      const result = await createPickedSecretAction(newName, newValue)

      if (result.status !== "ok") {
        setError(result.status === "error" ? result.error : null)
        return
      }

      setMade((previous) => [...previous, { id: result.id, name: result.name }])
      choose(result.id)
      setNewValue("")
      setError(null)
      setOpen(false)
    })
  }

  // Enter in the panel saves the secret; it never submits the page's form.
  const onEnter = (event: React.KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault()
      save()
    }
  }

  return (
    <div className={className ?? "flex flex-col gap-3"}>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          id={id}
          ref={select}
          name={name}
          value={shown}
          onChange={(event) => choose(event.target.value)}
          required={required}
          disabled={disabled}
          className="min-w-0 flex-1 basis-48"
        >
          <option value="">{emptyLabel}</option>
          {all.map((secret) => (
            <option key={secret.id} value={secret.id}>
              {secret.name}
            </option>
          ))}
        </Select>
        <Button
          type="button"
          variant="secondary"
          disabled={disabled || open}
          aria-expanded={open}
          aria-controls={`${id}-new`}
          onClick={start}
        >
          <KeyRound aria-hidden />
          Type a new secret
        </Button>
      </div>
      {open ? (
        <div
          id={`${id}-new`}
          role="group"
          aria-label="New secret"
          className="flex flex-col gap-4 rounded-lg border border-separator p-4"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="New secret's name"
              htmlFor={`${id}-new-name`}
              hint="Suggested from this form; change it if you like."
            >
              <Input
                id={`${id}-new-name`}
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                onKeyDown={onEnter}
                maxLength={100}
                {...loginNameHints}
              />
            </Field>
            <Field
              label="New secret's value"
              htmlFor={`${id}-new-value`}
              hint="Saved encrypted under Secrets, where you can rotate it later."
            >
              <SecretValueInput
                id={`${id}-new-value`}
                fieldRef={valueField}
                value={newValue}
                onValueChange={setNewValue}
                onKeyDown={onEnter}
                lines={suggestion.lines}
              />
            </Field>
          </div>
          <FormError error={error} />
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={pending} onClick={save}>
              {pending ? "Saving…" : "Save and use it"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={pending}
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
