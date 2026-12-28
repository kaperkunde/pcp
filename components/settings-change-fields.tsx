"use client"

import { useId } from "react"

import { Checkbox, Input, Select, Textarea } from "@kaperkunde/ui/input"
import { Field, Label } from "@kaperkunde/ui/label"
import type {
  SettingFieldShown,
  SettingsChangeShown,
  SettingValue,
} from "@/lib/core/settings-changes"

/**
 * The settings an assistant proposed (#264), filled in with its values and
 * editable beside the approval: each in its own kind of field, with what it
 * is now beside it. What it sends is checked again in core.
 */

export type SettingInputs = Record<string, string | boolean>

/** The fields as the page starts them: the assistant's values. */
export function initialSettingInputs(
  shown: SettingsChangeShown,
): SettingInputs {
  return Object.fromEntries(
    shown.fields.map((field) => [
      field.key,
      field.type === "boolean"
        ? field.value === true
        : field.value === null
          ? ""
          : String(field.value),
    ]),
  )
}

/** What the page sends: text as typed (empty for none), on and off as such. */
export function settingsFromInputs(
  shown: SettingsChangeShown,
  inputs: SettingInputs,
): Record<string, SettingValue> {
  return Object.fromEntries(
    shown.fields.map((field) => {
      const input = inputs[field.key]

      return [
        field.key,
        field.type === "boolean"
          ? input === true
          : typeof input === "string" && input.trim() !== ""
            ? input.trim()
            : null,
      ]
    }),
  )
}

function hintOf(field: SettingFieldShown): string {
  const range =
    field.min !== null && field.max !== null
      ? ` From ${field.min} to ${field.max}${field.unit ? ` ${field.unit}` : ""}.`
      : ""
  const empty =
    field.nullable && field.type !== "secret" && field.nullShown
      ? ` Empty: ${field.nullShown}.`
      : ""

  return `Now: ${field.beforeShown}.${range}${empty}`
}

export function SettingsChangeFields({
  shown,
  inputs,
  onChange,
  disabled = false,
}: {
  shown: SettingsChangeShown
  inputs: SettingInputs
  onChange: (next: SettingInputs) => void
  disabled?: boolean
}) {
  const id = useId()
  const set = (key: string, value: string | boolean) =>
    onChange({ ...inputs, [key]: value })

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {shown.fields.map((field) => {
        const fieldId = `${id}-${field.key}`
        const label = `${field.area} → ${field.label}${field.unit ? ` (${field.unit})` : ""}`
        const value = inputs[field.key]

        if (field.type === "boolean") {
          return (
            <div key={field.key} className="flex flex-col gap-1">
              <Label className="flex items-start gap-2 text-sm">
                <Checkbox
                  className="mt-0.5"
                  checked={value === true}
                  onChange={(event) => set(field.key, event.target.checked)}
                  disabled={disabled}
                />
                <span className="break-words">{label}</span>
              </Label>
              <p className="m-0 text-xs text-muted-foreground">
                {hintOf(field)}
              </p>
            </div>
          )
        }

        return (
          <Field
            key={field.key}
            label={label}
            htmlFor={fieldId}
            hint={hintOf(field)}
            className={field.type === "long_text" ? "sm:col-span-2" : undefined}
          >
            {field.type === "choice" || field.type === "secret" ? (
              <Select
                id={fieldId}
                value={typeof value === "string" ? value : ""}
                onChange={(event) => set(field.key, event.target.value)}
                disabled={disabled}
              >
                {field.type === "secret" && field.nullable ? (
                  <option value="">No key</option>
                ) : null}
                {(field.type === "choice"
                  ? field.choices
                  : shown.secrets.map((name) => ({ value: name, label: name }))
                ).map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </Select>
            ) : field.type === "long_text" ? (
              <Textarea
                id={fieldId}
                rows={10}
                value={typeof value === "string" ? value : ""}
                onChange={(event) => set(field.key, event.target.value)}
                disabled={disabled}
              />
            ) : (
              <Input
                id={fieldId}
                inputMode={field.type === "integer" ? "numeric" : undefined}
                value={typeof value === "string" ? value : ""}
                placeholder={field.nullable ? (field.nullShown ?? "") : ""}
                onChange={(event) => set(field.key, event.target.value)}
                disabled={disabled}
              />
            )}
          </Field>
        )
      })}
    </div>
  )
}
