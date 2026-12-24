import { z } from "zod"

import { AgentError, readChatAnswer, type ChatEndpoint } from "../agent/client"
import {
  AGENT_PRESETS,
  checkAgentConnection,
  type AiAgentConfig,
} from "../agent/config"
import { AGENT_MAX_MODEL_CHARS, AGENT_MAX_URL_CHARS } from "../agent/limits"
import type { VaultContext } from "../context"
import { discard, readCapped } from "../openapi/http"
import { send } from "../openapi/transport"
import { getSetting, setSetting } from "../settings"
import {
  MAX_VISION_IMAGE_BYTES,
  MAX_VISION_RESPONSE_BYTES,
  VISION_MAX_OUTPUT_TOKENS,
} from "./limits"

/**
 * The model describe_image asks, as the owner chose it on Settings → Image
 * understanding (or the capability's page): an OpenAI-compatible
 * chat-completions API that takes pictures, kept as the vault's setting
 * SETTING_IMAGE_VISION. Like the AI agent's connection it names one of the
 * owner's text secrets by id and holds no value: upstream.ts
 * imageVisionProvider reads the key and hands this the finished header. A
 * tool among the token's own that describes pictures is the fallback
 * (providers.ts); this is never found by words, only chosen.
 */

export const SETTING_IMAGE_VISION = "imageVision"

export type VisionConfig = Pick<
  AiAgentConfig,
  "provider" | "url" | "model" | "secretId"
>

const ConfigSchema = z.strictObject({
  provider: z.enum(["openai", "openrouter", "anthropic", "custom"]),
  url: z.string().min(1).max(AGENT_MAX_URL_CHARS).optional(),
  model: z.string().min(1).max(AGENT_MAX_MODEL_CHARS),
  secretId: z.string().min(1).max(100).nullable(),
})

/** The vault's vision model, or null for none (also for one that does not read). */
export async function readVisionConfig(
  ctx: VaultContext,
): Promise<VisionConfig | null> {
  const raw = await getSetting(ctx, SETTING_IMAGE_VISION)

  if (!raw) {
    return null
  }

  try {
    const parsed = ConfigSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** Writes the vision model (null for none). */
export async function writeVisionConfig(
  ctx: VaultContext,
  config: VisionConfig | null,
): Promise<void> {
  await setSetting(
    ctx,
    SETTING_IMAGE_VISION,
    config ? JSON.stringify(ConfigSchema.parse(config)) : null,
  )
}

/** The connection as the owner typed it, checked as the AI agent's is. */
export function checkVisionConnection(
  ctx: VaultContext,
  input: VisionConfig,
): Promise<VisionConfig> {
  return checkAgentConnection(ctx, input)
}

/** The base address a config's requests go to. */
export function visionBaseUrl(config: VisionConfig): string {
  return config.provider === "custom"
    ? (config.url ?? "")
    : AGENT_PRESETS[config.provider].url
}

/** Why a request to the vision model failed, in PCP's words only. */
export type VisionFailure =
  | "unreachable"
  | "http"
  | "timeout"
  | "bad_answer"
  | "key_gone"
  | "too_large"
  | "not_a_picture"

export class VisionError extends Error {
  readonly reason: VisionFailure

  constructor(reason: VisionFailure, status?: number) {
    super(visionFailureText(reason, status))
    this.name = "VisionError"
    this.reason = reason
  }
}

/** A failure as the owner and the assistant read it: never the provider's words. */
export function visionFailureText(
  reason: VisionFailure,
  status?: number,
): string {
  switch (reason) {
    case "unreachable":
      return "the image model's API could not be reached."
    case "http":
      return status === 401 || status === 403
        ? `the image model's API refused the key (HTTP ${status}).`
        : status === 429
          ? "the image model's API is busy or out of credit (HTTP 429)."
          : `the image model's API answered HTTP ${status ?? "?"}: the model may not take pictures.`
    case "timeout":
      return "the image model took longer than its time limit."
    case "bad_answer":
      return "the image model answered with no text PCP can read."
    case "key_gone":
      return "the image model's API key is gone or cannot be sent. The owner can choose it again on Settings → Image understanding."
    case "too_large":
      return `the picture is larger than ${MAX_VISION_IMAGE_BYTES / 1024 / 1024} MiB, more than PCP sends the image model.`
    case "not_a_picture":
      return "the file is not a picture the image model takes (PNG, JPEG, WebP or GIF)."
  }
}

const SENDABLE = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

/**
 * One question about one picture, to the owner's model: the picture as a
 * data URL in an OpenAI-shaped message. This never reads a secret (the
 * endpoint carries the finished header), follows no redirect, sends a
 * bounded body, reads a bounded answer, and never repeats what the provider
 * said: a failure is one of a few fixed reasons.
 */
export async function describeWithModel(
  endpoint: ChatEndpoint,
  picture: { bytes: Uint8Array; mediaType: string },
  question: string,
  signal: AbortSignal,
): Promise<string> {
  if (!SENDABLE.has(picture.mediaType)) {
    throw new VisionError("not_a_picture")
  }

  if (picture.bytes.byteLength > MAX_VISION_IMAGE_BYTES) {
    throw new VisionError("too_large")
  }

  const body = JSON.stringify({
    model: endpoint.model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: question },
          {
            type: "image_url",
            image_url: {
              url: `data:${picture.mediaType};base64,${Buffer.from(picture.bytes).toString("base64")}`,
            },
          },
        ],
      },
    ],
    max_tokens: VISION_MAX_OUTPUT_TOKENS,
    stream: false,
  })
  let response: Response

  try {
    response = await send(
      endpoint.url,
      {
        method: "POST",
        headers: {
          ...endpoint.headers,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body,
        signal,
      },
      endpoint.sendOptions,
    )
  } catch {
    // What the transport said may name the address: never repeated.
    throw new VisionError(signal.aborted ? "timeout" : "unreachable")
  }

  if (response.status < 200 || response.status >= 300) {
    await discard(response)
    throw new VisionError("http", response.status)
  }

  let text: string

  try {
    const { bytes, truncated } = await readCapped(
      response,
      MAX_VISION_RESPONSE_BYTES,
    )

    if (truncated) {
      throw new VisionError("bad_answer")
    }

    text = bytes.toString("utf8")
  } catch (error) {
    if (error instanceof VisionError) throw error
    throw new VisionError(signal.aborted ? "timeout" : "unreachable")
  }

  try {
    const answer = readChatAnswer(text)

    if (!answer.content?.trim()) {
      throw new VisionError("bad_answer")
    }

    return answer.content.trim()
  } catch (error) {
    if (error instanceof VisionError) throw error
    throw error instanceof AgentError ? new VisionError("bad_answer") : error
  }
}
