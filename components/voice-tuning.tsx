"use client"

import { useActionState, useRef } from "react"

import { Card, CardContent, CardHeader, CardTitle } from "@kaperkunde/ui/card"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { SwitchRow } from "@kaperkunde/ui/switch"
import {
  changeTuningAction,
  deleteMeasuredAction,
  setMeasuringAction,
  type TuningResult,
} from "@/lib/actions/voice-tuning"

const IDLE: TuningResult = { status: "idle" }

function Status({ state }: { state: TuningResult }) {
  return (
    <>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
    </>
  )
}

/** Like the update check's switch, it moves once PCP holds the new value. */
export function MeasureCalls({ on }: { on: boolean }) {
  const [state, action, pending] = useActionState(setMeasuringAction, IDLE)
  const form = useRef<HTMLFormElement>(null)

  return (
    <List>
      <form
        ref={form}
        action={action}
        // React resets a form it sent, which would put the switch back.
        onReset={(event) => event.preventDefault()}
        aria-label="Measure my calls"
      >
        <input type="hidden" name="measure" value={on ? "off" : "on"} />
        <SwitchRow
          id="measure-calls"
          label="Measure my calls"
          description="PCP and your phone note how each turn went: how long you waited, what decided that you were done, whether you were cut off, and what became of an answer that waited. Only numbers, never what was said. They stay in this PCP, as long as your log does."
          checked={on}
          disabled={pending}
          onChange={() => form.current?.requestSubmit()}
        />
        {state.status === "error" ? (
          <FormError error={state.error} className="px-4 pb-3" />
        ) : null}
      </form>
    </List>
  )
}

/** A value as the owner reads it: seconds, percents. */
export type ShownValue = {
  name: string
  label: string
  help: string
  unit: string
  value: number
  default: number
  min: number
  max: number
}

export function TuningValues({
  title,
  values,
}: {
  title: string
  values: ShownValue[]
}) {
  const [state, action] = useActionState(changeTuningAction, IDLE)

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          action={action}
          onReset={(event) => event.preventDefault()}
          className="flex flex-col gap-4"
          aria-label={title}
        >
          {values.map((one) => (
            <Field
              key={one.name}
              label={one.unit ? `${one.label} (${one.unit})` : one.label}
              htmlFor={`tuning-${one.name}`}
              hint={`${one.help ? `${one.help} ` : ""}Default ${one.default}, from ${one.min} to ${one.max}. Empty: the default.`}
            >
              <Input
                // What an assistant changed meanwhile shows too.
                key={one.value}
                id={`tuning-${one.name}`}
                name={`value:${one.name}`}
                type="number"
                step="any"
                min={one.min}
                max={one.max}
                defaultValue={one.value}
              />
            </Field>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <SubmitButton variant="secondary">Save</SubmitButton>
            <Status state={state} />
          </div>
        </form>
      </CardContent>
    </Card>
  )
}

export function DeleteMeasured({ turns }: { turns: number }) {
  const [state, action] = useActionState(deleteMeasuredAction, IDLE)

  return (
    <form
      action={action}
      className="flex flex-col items-center gap-2"
      aria-label="Measured calls"
      onSubmit={(event) => {
        if (!window.confirm("Delete everything PCP measured of your calls?")) {
          event.preventDefault()
        }
      }}
    >
      {turns > 0 ? (
        <>
          <SubmitButton variant="destructive" pendingText="Deleting…">
            Delete what was measured
          </SubmitButton>
          <p className="text-center text-[13px] text-muted-foreground">
            The numbers of {turns === 1 ? "1 turn" : `${turns} turns`} go. The
            values above stay as they are.
          </p>
        </>
      ) : null}
      <Status state={state} />
    </form>
  )
}
