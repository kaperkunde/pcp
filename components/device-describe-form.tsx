"use client"

import { useActionState } from "react"

import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Input, Textarea } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { describeDeviceAction } from "@/lib/actions/devices"
import type { ActionState } from "@/lib/server/action-state"

/** Your phone's name and description, what assistants read. */
export function DeviceDescribeForm({
  id,
  name,
  description,
}: {
  id: string
  name: string
  description: string
}) {
  const [state, action] = useActionState<
    ActionState<{ message: string }>,
    FormData
  >(describeDeviceAction, { status: "idle" })

  return (
    <form action={action} className="flex flex-col gap-4">
      <input type="hidden" name="id" value={id} />
      <Field label="Name" htmlFor="device-name">
        <Input
          id="device-name"
          name="name"
          defaultValue={name}
          maxLength={80}
          required
        />
      </Field>
      <Field
        label="Description"
        htmlFor="device-description"
        hint="What assistants read when they look for a tool."
      >
        <Textarea
          id="device-description"
          name="description"
          defaultValue={description}
          maxLength={1000}
          rows={3}
        />
      </Field>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
      <div>
        <SubmitButton pendingText="Saving…">Save</SubmitButton>
      </div>
    </form>
  )
}
