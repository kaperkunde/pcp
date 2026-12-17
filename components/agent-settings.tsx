"use client"

import Link from "next/link"
import { useActionState, useState, useTransition } from "react"

import { Button } from "@kaperkunde/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@kaperkunde/ui/card"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox, Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { SecretPicker } from "@/components/secret-picker"
import { SegmentedControl } from "@kaperkunde/ui/segmented-control"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { Switch } from "@kaperkunde/ui/switch"
import {
  clearAgentAction,
  saveAgentConnectionAction,
  saveReviewFeatureAction,
  testAgentAction,
  type AgentResult,
} from "@/lib/actions/agent"
import type {
  AgentProvider,
  AgentToolPick,
  AiAgentConfig,
} from "@/lib/core/agent/config"
import type { AgentToolChoice } from "@/lib/core/agent/overview"

const IDLE: AgentResult = { status: "idle" }

export type AgentPresets = Record<
  Exclude<AgentProvider, "custom">,
  { title: string; url: string; model: string }
>

export type AgentBounds = {
  minSteps: number
  maxSteps: number
  minSeconds: number
  maxSeconds: number
}

function Status({ state }: { state: AgentResult }) {
  return (
    <>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
    </>
  )
}

/** Where each preset's key comes from, in a line. */
function KeyHelp({ provider }: { provider: AgentProvider }) {
  const secrets = (
    <Link href="/secrets" className="underline">
      Secrets
    </Link>
  )

  switch (provider) {
    case "openai":
      return (
        <p className="text-xs text-muted-foreground">
          Make an API key on platform.openai.com and add it under {secrets}.
        </p>
      )
    case "openrouter":
      return (
        <p className="text-xs text-muted-foreground">
          Make a key on openrouter.ai and add it under {secrets}. Name the model
          as OpenRouter does, like anthropic/claude-sonnet-5-5.
        </p>
      )
    case "anthropic":
      return (
        <p className="text-xs text-muted-foreground">
          Anthropic&apos;s OpenAI-compatible API. Use an API key from the Claude
          Console (platform.claude.com), added under {secrets}. A Claude
          subscription&apos;s sign-in (such as <code>claude setup-token</code>)
          is for Anthropic&apos;s own apps and does not work here. Max, Ultra
          and Team plans include monthly API credits you can claim for a Console
          organization in claude.ai&apos;s billing settings.
        </p>
      )
    case "custom":
      return (
        <p className="text-xs text-muted-foreground">
          Any address that answers OpenAI&apos;s /chat/completions with tool
          calls: a model you run yourself (Ollama, vLLM, LM Studio), on your own
          network or elsewhere. The key is optional.
        </p>
      )
  }
}

/** The connection: provider, address, model and key, tried once on save. */
export function AgentConnectionForm({
  config,
  secrets,
  presets,
}: {
  config: AiAgentConfig | null
  secrets: Array<{ id: string; name: string }>
  presets: AgentPresets
}) {
  const [state, action] = useActionState(saveAgentConnectionAction, IDLE)
  const [provider, setProvider] = useState<AgentProvider>(
    config?.provider ?? "anthropic",
  )
  const model =
    config?.provider === provider
      ? config.model
      : provider === "custom"
        ? ""
        : presets[provider].model

  return (
    <form
      action={action}
      className="flex flex-col gap-4"
      aria-label="AI agent connection"
    >
      <SegmentedControl<AgentProvider>
        name="provider"
        legend="Provider"
        options={[
          { value: "anthropic", label: presets.anthropic.title },
          { value: "openai", label: presets.openai.title },
          { value: "openrouter", label: presets.openrouter.title },
          { value: "custom", label: "Custom" },
        ]}
        value={provider}
        onValueChange={setProvider}
      />
      <KeyHelp provider={provider} />

      {provider === "custom" ? (
        <Field
          label="Address"
          htmlFor="agent-url"
          hint="Its base address, like https://llm.example.com/v1 or http://192.168.1.20:11434/v1."
        >
          <Input
            id="agent-url"
            name="url"
            defaultValue={config?.provider === "custom" ? config.url : ""}
            placeholder="https://llm.example.com/v1"
            autoComplete="off"
          />
        </Field>
      ) : (
        <p className="text-sm text-muted-foreground">
          Address: <code>{presets[provider].url}</code>
        </p>
      )}

      <Field
        label="Model"
        htmlFor="agent-model"
        hint="As the provider names it. A model that calls tools well reviews best."
      >
        <Input
          id="agent-model"
          name="model"
          key={provider}
          defaultValue={model}
          autoComplete="off"
        />
      </Field>

      <Field
        label={provider === "custom" ? "API key (optional)" : "API key"}
        htmlFor="agent-secret"
        hint="One of your secrets, sent as a bearer token to this address only. Never shown to an assistant."
      >
        <SecretPicker
          id="agent-secret"
          name="secretId"
          secrets={secrets}
          defaultValue={config?.secretId ?? ""}
          emptyLabel={provider === "custom" ? "None" : "Choose a secret"}
          suggestion={{
            label: "API key",
            context:
              provider === "custom" ? "AI agent" : presets[provider].title,
          }}
        />
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <SubmitButton pendingText="Trying it…">
          {config ? "Save" : "Set up"}
        </SubmitButton>
        <Status state={state} />
      </div>
    </form>
  )
}

/** Test and Remove, once the agent is set up. */
export function AgentConnectionActions() {
  const [pending, startTransition] = useTransition()
  const [state, setState] = useState<AgentResult>(IDLE)

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="secondary"
        disabled={pending}
        onClick={() =>
          startTransition(async () => setState(await testAgentAction()))
        }
      >
        {pending ? "Testing…" : "Test"}
      </Button>
      <Button
        type="button"
        variant="plain"
        disabled={pending}
        onClick={() => {
          if (
            window.confirm(
              "Remove the AI agent? Requests are no longer reviewed, and tools at Agent approves ask you.",
            )
          ) {
            startTransition(async () => setState(await clearAgentAction()))
          }
        }}
      >
        Remove
      </Button>
      <Status state={state} />
    </div>
  )
}

/** Feature 1: review permission requests, its tools and its limits. */
export function ReviewFeatureForm({
  config,
  servers,
  webSearch,
  gone,
  bounds,
}: {
  config: AiAgentConfig
  servers: AgentToolChoice[]
  webSearch: boolean
  gone: number
  bounds: AgentBounds
}) {
  const [state, action] = useActionState(saveReviewFeatureAction, IDLE)
  const feature = config.features.reviewRequests
  const picked = new Set(
    feature.tools.map((pick: AgentToolPick) => `${pick.serverId}/${pick.tool}`),
  )

  return (
    <form
      action={action}
      className="flex flex-col gap-5"
      aria-label="Review permission requests"
    >
      <label className="flex cursor-pointer items-start gap-3">
        <Switch
          name="on"
          defaultChecked={feature.on}
          aria-describedby="agent-review-about"
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">Review permission requests</span>
          <span
            id="agent-review-about"
            className="text-sm text-muted-foreground"
          >
            Every request an assistant makes is sent to your agent, with what
            its page shows you. Its summary, recommendation, reasons and risks
            appear on the request&apos;s page. While this is on, a tool can be
            set to Agent approves on a token&apos;s page: your agent may then
            run a call of it once, when it recommends approving, and you are
            asked otherwise. Proposals always wait for you.
          </span>
        </span>
      </label>

      <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
        <legend className="text-[15px] text-foreground">
          Tools it may use while it reviews
        </legend>
        <p className="text-xs text-muted-foreground">
          Only Read tools: they look things up and change nothing. Each call
          goes through PCP, paced and logged, and what it answers is sent to
          your agent&apos;s provider. A tool you move to Write or Destructive
          later is not run, and on a token&apos;s request it uses only the tools
          that token may use itself. What it reads, the assistant&apos;s request
          included, can shape the arguments it sends, so pick tools whose
          arguments do not send your data out (a search of your own mail is
          fine; a lookup on someone else&apos;s site carries what it searches
          for).
          {gone > 0
            ? ` ${gone} you picked before ${gone === 1 ? "is" : "are"} no longer a Read tool and ${gone === 1 ? "is" : "are"} left out.`
            : null}
        </p>
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <Checkbox
            name="tool"
            value="pcp/web_search"
            defaultChecked={picked.has("pcp/web_search")}
            disabled={!webSearch}
          />
          <span>
            PCP&apos;s web search
            <span className="block text-xs text-muted-foreground">
              {webSearch ? (
                "Its queries go to your web search provider."
              ) : (
                <>
                  Set up web search on{" "}
                  <Link href="/settings#web-search" className="underline">
                    Settings
                  </Link>{" "}
                  first.
                </>
              )}
            </span>
          </span>
        </label>
        {servers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            None of your servers has a Read tool yet.
          </p>
        ) : (
          servers.map((server) => (
            <details
              key={server.serverId}
              className="rounded-lg bg-secondary/40 px-3 py-2"
              open={server.tools.some((tool) =>
                picked.has(`${server.serverId}/${tool.name}`),
              )}
            >
              <summary className="cursor-pointer text-sm font-medium">
                {server.serverName}{" "}
                <code className="text-xs text-muted-foreground">
                  {server.slug}
                </code>
                {server.enabled ? null : (
                  <span className="text-xs text-muted-foreground">
                    {" "}
                    · switched off
                  </span>
                )}
              </summary>
              <div className="mt-2 flex flex-col gap-1.5">
                {server.tools.map((tool) => (
                  <label
                    key={tool.name}
                    className="flex cursor-pointer items-center gap-2 text-sm"
                  >
                    <Checkbox
                      name="tool"
                      value={`${server.serverId}/${tool.name}`}
                      defaultChecked={picked.has(
                        `${server.serverId}/${tool.name}`,
                      )}
                      aria-label={`${server.slug}/${tool.name}`}
                    />
                    <code className="text-[13px] break-all">{tool.name}</code>
                    {tool.title ? (
                      <span className="text-xs text-muted-foreground">
                        {tool.title}
                      </span>
                    ) : null}
                  </label>
                ))}
              </div>
            </details>
          ))
        )}
      </fieldset>

      <div className="flex flex-wrap gap-4">
        <Field
          label="Steps"
          htmlFor="agent-steps"
          hint={`Turns it may take, ${bounds.minSteps} to ${bounds.maxSteps}.`}
        >
          <Input
            id="agent-steps"
            name="maxSteps"
            type="number"
            min={bounds.minSteps}
            max={bounds.maxSteps}
            defaultValue={feature.maxSteps}
            className="w-28"
          />
        </Field>
        <Field
          label="Time limit (seconds)"
          htmlFor="agent-seconds"
          hint={`${bounds.minSeconds} to ${bounds.maxSeconds}.`}
        >
          <Input
            id="agent-seconds"
            name="timeoutSeconds"
            type="number"
            min={bounds.minSeconds}
            max={bounds.maxSeconds}
            defaultValue={Math.round(feature.timeoutMs / 1000)}
            className="w-28"
          />
        </Field>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <SubmitButton variant="secondary" pendingText="Saving…">
          Save
        </SubmitButton>
        <Status state={state} />
      </div>
    </form>
  )
}

/** The page's sections, each a card. */
export function AgentSection({
  title,
  children,
}: {
  title: string
  children: React.ReactNode
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">{children}</CardContent>
    </Card>
  )
}
