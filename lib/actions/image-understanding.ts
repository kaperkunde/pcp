"use server"

import { revalidatePath } from "next/cache"

import { AGENT_PROVIDERS, type AgentProvider } from "@/lib/core/agent/config"
import { VISION_TEST_TIMEOUT_MS } from "@/lib/core/capabilities/limits"
import {
  checkVisionConnection,
  describeWithModel,
  readVisionConfig,
  VisionError,
  writeVisionConfig,
  type VisionConfig,
} from "@/lib/core/capabilities/vision"
import { invalid } from "@/lib/core/errors"
import { imageVisionProvider } from "@/lib/core/upstream"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { requireContext } from "@/lib/server/session"

/**
 * Settings → Image understanding (lib/core/capabilities/vision.ts): the
 * model describe_image asks. The vault's own setting; the key is one of the
 * owner's secrets, read only in upstream.ts. Saving tries the model once
 * with a one-pixel picture, so a model that takes no pictures says so here.
 */

export type VisionResult = ActionState<{ message?: string }>

/** A 1x1 PNG: enough to learn whether the model takes a picture at all. */
const TEST_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)

async function tryVision(
  ctx: Awaited<ReturnType<typeof requireContext>>,
  config: VisionConfig,
): Promise<void> {
  try {
    await describeWithModel(
      await imageVisionProvider(ctx, config),
      { bytes: TEST_PNG, mediaType: "image/png" },
      "This is PCP checking the connection. Answer with one word.",
      AbortSignal.timeout(VISION_TEST_TIMEOUT_MS),
    )
  } catch (error) {
    throw invalid(
      error instanceof VisionError
        ? `The model did not answer: ${error.message}`
        : "The image model's API did not answer.",
    )
  }
}

export async function saveImageVisionAction(
  _previous: VisionResult,
  formData: FormData,
): Promise<VisionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const provider = field(formData, "provider") as AgentProvider

    if (!AGENT_PROVIDERS.includes(provider)) {
      throw invalid("Choose a provider.")
    }

    const config = await checkVisionConnection(ctx, {
      provider,
      url: field(formData, "url"),
      model: field(formData, "model"),
      secretId: field(formData, "secretId") || null,
    })

    await tryVision(ctx, config)
    await writeVisionConfig(ctx, config)
    return {
      message: "Saved. The model answered, and describe_image now asks it.",
    }
  })

  revalidatePath("/settings")
  revalidatePath("/plugins/describe_image")
  return result
}

export async function testImageVisionAction(): Promise<VisionResult> {
  const ctx = await requireContext()

  return guarded(async () => {
    const config = await readVisionConfig(ctx)

    if (!config) {
      throw invalid("Choose the model first.")
    }

    await tryVision(ctx, config)
    return { message: "The model answered." }
  })
}

export async function clearImageVisionAction(): Promise<VisionResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await writeVisionConfig(ctx, null)
    return { message: "Removed." }
  })

  revalidatePath("/settings")
  revalidatePath("/plugins/describe_image")
  return result
}
