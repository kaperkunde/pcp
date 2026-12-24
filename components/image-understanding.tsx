import { ImageUnderstandingCard } from "@/components/image-understanding-card"
import { agentSecretChoices, AGENT_PRESETS } from "@/lib/core/agent/config"
import { readVisionConfig } from "@/lib/core/capabilities/vision"
import { requireContext } from "@/lib/server/session"

/** The model behind describe_image, loaded for Settings and the capability's page. */
export async function ImageUnderstanding({
  variant,
}: {
  variant?: "row" | "card"
}) {
  const ctx = await requireContext()
  const [config, secrets] = await Promise.all([
    readVisionConfig(ctx),
    agentSecretChoices(ctx),
  ])

  return (
    <ImageUnderstandingCard
      config={config}
      secrets={secrets}
      presets={AGENT_PRESETS}
      variant={variant}
    />
  )
}
