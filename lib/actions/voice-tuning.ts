"use server"

import { revalidatePath } from "next/cache"

import { invalid } from "@/lib/core/errors"
import { deleteMeasured } from "@/lib/core/voice/measure"
import { changeTuning, readTuning, setMeasuring } from "@/lib/core/voice/tuning"
import { fromShown } from "@/lib/core/voice/tuning-values"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { requireContext } from "@/lib/server/session"

/**
 * Settings → Voice → Tuning (lib/core/voice/tuning.ts): the values a call goes
 * by, and whether calls are measured to tune them.
 */

export type TuningResult = ActionState<{ message?: string }>

async function acted(work: () => Promise<string>): Promise<TuningResult> {
  const result = await guarded(async () => ({ message: await work() }))
  revalidatePath("/settings/voice")
  revalidatePath("/settings/voice/tuning")
  return result
}

/** The values of one card, as shown; one left empty is the default again. */
export async function changeTuningAction(
  _previous: TuningResult,
  formData: FormData,
): Promise<TuningResult> {
  const ctx = await requireContext()

  return acted(async () => {
    const { values } = await readTuning(ctx)
    const wanted: Record<string, number | null> = {}
    for (const def of values) {
      if (!formData.has(`value:${def.name}`)) continue
      const typed = field(formData, `value:${def.name}`).trim()
      const value = typed ? fromShown(def, Number(typed)) : null
      if (Number.isNaN(value)) throw invalid(`${def.label}: type a number.`)
      wanted[def.name] = value
    }
    await changeTuning(ctx, wanted, "owner")
    return "Saved."
  })
}

export async function setMeasuringAction(
  _previous: TuningResult,
  formData: FormData,
): Promise<TuningResult> {
  const ctx = await requireContext()

  return acted(async () => {
    const on = field(formData, "measure") === "on"
    await setMeasuring(ctx, on)
    return on ? "Your calls are measured from now on." : "Turned off."
  })
}

export async function deleteMeasuredAction(
  _previous: TuningResult,
  _formData: FormData,
): Promise<TuningResult> {
  const ctx = await requireContext()

  return acted(async () => {
    const deleted = await deleteMeasured(ctx)
    return `Deleted the numbers of ${deleted === 1 ? "1 turn" : `${deleted} turns`}.`
  })
}
