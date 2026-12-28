"use server"

import { revalidatePath } from "next/cache"

import { describeDevice } from "@/lib/core/voice/device/server"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { requireContext } from "@/lib/server/session"

/** What assistants read of your phone: its name and description. */
export async function describeDeviceAction(
  _previous: ActionState<{ message: string }>,
  formData: FormData,
): Promise<ActionState<{ message: string }>> {
  const ctx = await requireContext()
  const id = field(formData, "id")
  const result = await guarded(async () => {
    await describeDevice(ctx, id, {
      name: field(formData, "name"),
      description: field(formData, "description"),
    })
    return { message: "Saved." }
  })
  revalidatePath("/servers")
  revalidatePath(`/servers/${id}`)
  revalidatePath("/tokens/[id]", "page")
  return result
}
