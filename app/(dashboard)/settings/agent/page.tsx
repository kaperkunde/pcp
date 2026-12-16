import type { Metadata } from "next"

import {
  AgentConnectionActions,
  AgentConnectionForm,
  AgentSection,
  ReviewFeatureForm,
} from "@/components/agent-settings"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import { AGENT_PRESETS } from "@/lib/core/agent/config"
import {
  AGENT_MAX_STEPS,
  AGENT_MAX_TIMEOUT_MS,
  AGENT_MIN_STEPS,
  AGENT_MIN_TIMEOUT_MS,
} from "@/lib/core/agent/limits"
import { agentOverview } from "@/lib/core/agent/overview"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "AI agent" }

export const dynamic = "force-dynamic"

/**
 * Settings → AI agent (#237): your own model, through any OpenAI-compatible
 * chat-completions API, and what it does for you. Its first feature
 * reviews permission requests; more come as features beside it.
 */
export default async function AgentSettingsPage() {
  const ctx = await requireContext()
  const overview = await agentOverview(ctx)
  const config = overview.config

  return (
    <PageColumn width="narrow">
      <PageHeader
        back={{ href: "/settings", label: "Settings" }}
        title="AI agent"
        description="Connect a model of your own through any OpenAI-compatible API. It works for you inside PCP, with what you allow it here; an assistant never talks to it."
      />

      <AgentSection title="Connection">
        <AgentConnectionForm
          config={config}
          secrets={overview.secrets}
          presets={AGENT_PRESETS}
        />
        {config ? <AgentConnectionActions /> : null}
      </AgentSection>

      {config ? (
        <AgentSection title="Features">
          <ReviewFeatureForm
            config={config}
            servers={overview.servers}
            webSearch={overview.webSearch}
            gone={overview.gone}
            bounds={{
              minSteps: AGENT_MIN_STEPS,
              maxSteps: AGENT_MAX_STEPS,
              minSeconds: AGENT_MIN_TIMEOUT_MS / 1000,
              maxSeconds: AGENT_MAX_TIMEOUT_MS / 1000,
            }}
          />
        </AgentSection>
      ) : null}
    </PageColumn>
  )
}
