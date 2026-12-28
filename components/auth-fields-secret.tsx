"use client"

import { Field } from "@kaperkunde/ui/label"
import {
  SecretPicker,
  type SecretOption,
  type SecretSuggestion,
} from "@/components/secret-picker"

export type { SecretOption }

/**
 * Which of the owner's secrets a server sends (`authSecretId`): one they
 * hold, or one typed in beside the choice (SecretPicker). PCP sends it; an
 * assistant never sees it. Held in its own state unless the form holds it
 * (`value`): React resets an uncontrolled form after every action, a refused
 * one included.
 */
export function SecretChoice({
  prefix,
  label,
  secrets,
  initialId = "",
  value,
  onValueChange,
  hint,
  suggestion,
  name = "authSecretId",
  signedWith = false,
}: {
  prefix: string
  label: string
  secrets: SecretOption[]
  initialId?: string
  value?: string
  onValueChange?: (value: string) => void
  /** Under the choice, for a secret already held. */
  hint?: string
  /** What a secret typed in here is called. */
  suggestion: SecretSuggestion
  /** The form field the choice is sent as. */
  name?: string
  /** PCP signs with it and never sends it, as `hint` says. */
  signedWith?: boolean
}) {
  return (
    <Field
      label={label}
      htmlFor={`${prefix}-secret`}
      hint={`${hint ? `${hint} ` : ""}Stored encrypted; ${signedWith ? "" : "PCP sends it, "}an assistant never sees it.`}
    >
      <SecretPicker
        id={`${prefix}-secret`}
        name={name}
        secrets={secrets}
        value={value}
        defaultValue={initialId}
        onValueChange={onValueChange}
        suggestion={suggestion}
        required
      />
    </Field>
  )
}
