"use server"

import { revalidatePath } from "next/cache"

import { invalid } from "@/lib/core/errors"
import {
  addVoiceProvider,
  changeVoiceProvider,
  readVoiceProviders,
  removeVoiceProvider,
  renewEndpointProvider,
} from "@/lib/core/voice/config"
import { writeCallSkills } from "@/lib/core/voice/call-skills"
import { isKeyedKind, parseTypedVoices } from "@/lib/core/voice/providers"
import { speechEndpoint, voiceServices } from "@/lib/core/voice/target"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { requireContext } from "@/lib/server/session"

/**
 * Settings → Voice (lib/core/voice/config.ts): the owner's providers for
 * PCP Voice. The secret picked here is what a phone with "Share voice keys"
 * is handed: the pick is the grant, and only this page makes it.
 */

export type VoiceResult = ActionState<{ message?: string }>

function refresh() {
  revalidatePath("/settings")
  revalidatePath("/settings/voice")
}

export async function addVoiceProviderAction(
  _previous: VoiceResult,
  formData: FormData,
): Promise<VoiceResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const kind = field(formData, "kind")
    const common = {
      name: field(formData, "name"),
      defaultModel: field(formData, "model"),
      addedBy: "owner" as const,
    }

    if (kind === "service") {
      const id = field(formData, "service")
      const service = (await voiceServices(ctx)).find((one) => one.id === id)
      if (!service) throw invalid("Choose one of your services.")

      const { name } = await addVoiceProvider(ctx, {
        ...common,
        kind,
        name: common.name || service.name.slice(0, 60),
        serviceId: service.id,
      })
      return { message: `Added ${name}.` }
    }

    if (!isKeyedKind(kind)) throw invalid("Choose a provider.")
    const secretId = field(formData, "secretId")

    if (!secretId) {
      throw invalid("Choose the secret that holds the API key.")
    }

    const { name } = await addVoiceProvider(
      ctx,
      {
        ...common,
        kind,
        ...(kind === "openai_compatible"
          ? { baseUrl: field(formData, "url") }
          : {}),
      },
      async () => secretId,
    )
    return { message: `Added ${name}.` }
  })

  refresh()
  return result
}

/** "Use for voice" on an API endpoint, as the page showed it. */
export async function useEndpointForVoiceAction(
  _previous: VoiceResult,
  formData: FormData,
): Promise<VoiceResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const endpoint = await speechEndpoint(ctx, field(formData, "endpoint"))

    if (
      !endpoint ||
      endpoint.baseUrl !== field(formData, "baseUrl") ||
      endpoint.secretId !== field(formData, "secretId")
    ) {
      throw invalid(
        "That endpoint changed since this page was opened. Read it again, then press Use for voice.",
      )
    }

    const { baseUrl, secretId } = endpoint
    const was = (await readVoiceProviders(ctx)).find(
      (one) => one.endpointId === endpoint.id,
    )
    const { name } = was
      ? await renewEndpointProvider(ctx, was.id, { baseUrl, secretId })
      : await addVoiceProvider(
          ctx,
          {
            kind: "endpoint",
            name: endpoint.name.slice(0, 60),
            endpointId: endpoint.id,
            baseUrl,
            defaultModel: field(formData, "model"),
            addedBy: "owner",
          },
          async () => secretId,
        )
    return { message: `PCP Voice can use ${name}.` }
  })

  refresh()
  return result
}

export async function changeVoiceProviderAction(
  _previous: VoiceResult,
  formData: FormData,
): Promise<VoiceResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const voices = parseTypedVoices(field(formData, "voices"))

    if (!voices) {
      throw invalid(
        "One of the voices could not be read: one a line, its id, or its id | a name.",
      )
    }

    await changeVoiceProvider(ctx, field(formData, "id"), {
      name: field(formData, "name"),
      defaultModel: field(formData, "model"),
      defaultVoice: field(formData, "voice"),
      voices,
    })
    return { message: "Saved." }
  })

  refresh()
  return result
}

export async function removeVoiceProviderAction(
  _previous: VoiceResult,
  formData: FormData,
): Promise<VoiceResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await removeVoiceProvider(ctx, field(formData, "id"))
    return { message: "Removed." }
  })

  refresh()
  return result
}

/** The skills a session loads for a voice call: the ones ticked. */
export async function saveCallSkillsAction(
  _previous: VoiceResult,
  formData: FormData,
): Promise<VoiceResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await writeCallSkills(ctx, formData.getAll("skill").map(String))
    return { message: "Saved." }
  })

  refresh()
  return result
}
