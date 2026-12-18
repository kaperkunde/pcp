"use client"

import { ScanEye } from "lucide-react"
import Link from "next/link"
import { useActionState, useState, useTransition } from "react"

import { Button } from "@kaperkunde/ui/button"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { SecretPicker } from "@/components/secret-picker"
import { SegmentedControl } from "@kaperkunde/ui/segmented-control"
import { SettingsItem } from "@/components/settings-item"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import {
  clearImageVisionAction,
  saveImageVisionAction,
  testImageVisionAction,
  type VisionResult,
} from "@/lib/actions/image-understanding"
import type { AgentProvider } from "@/lib/core/agent/config"
import type { VisionConfig } from "@/lib/core/capabilities/vision"

const IDLE: VisionResult = { status: "idle" }

export type VisionPresets = Record<
  Exclude<AgentProvider, "custom">,
  { title: string; url: string; model: string }
>

function Status({ state }: { state: VisionResult }) {
  return (
    <>
      <FormError error={state.status === "error" ? state.error : null} />
      <FormNote message={state.status === "ok" ? state.message : null} />
    </>
  )
}

function KeyHelp({ provider }: { provider: AgentProvider }) {
  const secrets = (
    <Link href="/secrets" className="underline">
      Secrets
    </Link>
  )

  return (
    <p className="text-xs text-muted-foreground">
      {provider === "custom"
        ? "Any address that answers OpenAI's /chat/completions with pictures in a message (a model you run yourself, such as Ollama or vLLM, on your own network or elsewhere). The key is optional."
        : provider === "openrouter"
          ? "Make a key on openrouter.ai and add it under Secrets. Name a model that takes pictures as OpenRouter does."
          : provider === "anthropic"
            ? "Use an API key from the Claude Console (platform.claude.com), not a Claude subscription's sign-in."
            : "Make an API key on platform.openai.com and add it under Secrets."}{" "}
      {provider === "custom" ? null : <>Keys live under {secrets}.</>}
    </p>
  )
}

/**
 * Settings → Image understanding: the model behind describe_image. A
 * picture an assistant asks about is sent to this model's API, so the
 * choice is yours alone, and none is chosen until you do it.
 */
export function ImageUnderstandingCard({
  config,
  secrets,
  presets,
  variant = "row",
}: {
  config: VisionConfig | null
  secrets: Array<{ id: string; name: string }>
  presets: VisionPresets
  variant?: "row" | "card"
}) {
  const [state, action] = useActionState(saveImageVisionAction, IDLE)
  const [pending, startTransition] = useTransition()
  const [other, setOther] = useState<VisionResult>(IDLE)
  const [provider, setProvider] = useState<AgentProvider>(
    config?.provider ?? "openai",
  )
  const model =
    config?.provider === provider
      ? config.model
      : provider === "custom"
        ? ""
        : presets[provider].model

  return (
    <SettingsItem
      variant={variant}
      id="image-understanding"
      title="Image understanding"
      icon={ScanEye}
      state={config ? `${config.model} (${config.provider})` : "Not set up"}
      about={
        <>
          describe_image lets an assistant ask what is in a picture, or a
          question about it, and get text back (useful where it cannot see
          pictures itself, as in a voice call). The picture is sent to the model
          you choose here, and each question is billed to your account there.
          Choose a model that takes pictures.
        </>
      }
    >
      <form
        action={action}
        className="flex flex-col gap-4"
        aria-label="Image understanding model"
      >
        <SegmentedControl<AgentProvider>
          name="provider"
          legend="Provider"
          options={[
            { value: "openai", label: presets.openai.title },
            { value: "anthropic", label: presets.anthropic.title },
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
            htmlFor="vision-url"
            hint="Its base address, like https://llm.example.com/v1 or http://192.168.1.20:11434/v1."
          >
            <Input
              id="vision-url"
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
          htmlFor="vision-model"
          hint="As the provider names it; one that takes pictures."
        >
          <Input
            id="vision-model"
            name="model"
            key={provider}
            defaultValue={model}
            autoComplete="off"
          />
        </Field>

        <Field
          label={provider === "custom" ? "API key (optional)" : "API key"}
          htmlFor="vision-secret"
          hint="One of your secrets, sent as a bearer token to this address only. Never shown to an assistant."
        >
          <SecretPicker
            id="vision-secret"
            name="secretId"
            secrets={secrets}
            defaultValue={config?.secretId ?? ""}
            emptyLabel={provider === "custom" ? "None" : "Choose a secret"}
            suggestion={{
              label: "API key",
              context:
                provider === "custom"
                  ? "Image understanding"
                  : presets[provider].title,
            }}
          />
        </Field>

        <div className="flex flex-wrap items-center gap-2">
          <SubmitButton pendingText="Trying it…">
            {config ? "Save" : "Set up"}
          </SubmitButton>
          {config ? (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  startTransition(async () =>
                    setOther(await testImageVisionAction()),
                  )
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
                      "Remove the image model? describe_image then uses a tool of the token's own, or answers with a link to set one up.",
                    )
                  ) {
                    startTransition(async () =>
                      setOther(await clearImageVisionAction()),
                    )
                  }
                }}
              >
                Remove
              </Button>
            </>
          ) : null}
          <Status state={state.status === "idle" ? other : state} />
        </div>
      </form>
    </SettingsItem>
  )
}
