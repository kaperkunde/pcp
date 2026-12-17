import type { Metadata } from "next"

import {
  AgentConnectionActions,
  AgentConnectionForm,
  AgentSection,
  ReviewFeatureForm,
} from "@/components/agent-settings"
import { AgentToolInstructions } from "@/components/agent-tool-instructions"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import { AGENT_PRESETS } from "@/lib/core/agent/config"
import {
  AGENT_MAX_INSTRUCTIONS_CHARS,
  AGENT_MAX_STEPS,
  AGENT_MAX_TIMEOUT_MS,
  AGENT_MIN_STEPS,
  AGENT_MIN_TIMEOUT_MS,
} from "@/lib/core/agent/limits"
import { agentOverview } from "@/lib/core/agent/overview"
import { listShownInstructions } from "@/lib/core/agent/tool-rules"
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
  const instructions = config ? await listShownInstructions(ctx) : []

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

      {config ? (
        <AgentSection title="Instructions per tool">
          <p className="text-sm text-muted-foreground">
            What your agent follows when it reviews a tool&apos;s calls, at Ask
            or Agent, for every token. Write them on a token&apos;s page, or on
            a request&apos;s page where your agent may suggest some; clear the
            text and save to remove them.
          </p>
          {instructions.length === 0 ? (
            <p className="text-sm text-muted-foreground">None yet.</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-3 p-0">
              {instructions.map((rule) => (
                <li key={`${rule.serverId}/${rule.tool}`}>
                  <AgentToolInstructions
                    serverId={rule.serverId}
                    tool={rule.tool}
                    label={rule.label}
                    initial={rule.instructions}
                    maxChars={AGENT_MAX_INSTRUCTIONS_CHARS}
                    title={
                      <>
                        <code className="text-[13px]">{rule.label}</code>
                        <span className="block whitespace-pre-line text-foreground">
                          {rule.instructions}
                        </span>
                      </>
                    }
                  />
                </li>
              ))}
            </ul>
          )}
        </AgentSection>
      ) : null}
    </PageColumn>
  )
}
