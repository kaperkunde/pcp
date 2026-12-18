import { discard, readCapped } from "../openapi/http"
import { send, type SendOptions } from "../openapi/transport"
import {
  AGENT_MAX_OUTPUT_TOKENS,
  AGENT_MAX_REQUEST_BYTES,
  AGENT_MAX_RESPONSE_BYTES,
} from "./limits"

/**
 * One chat-completions request to the owner's agent (#237): its HTTP call,
 * given its finished headers by upstream.ts (aiAgentProvider), which is
 * where the key is read. This never reads a secret, follows no redirect,
 * sends a bounded body, reads a bounded answer, does not stream, and never
 * repeats what the provider said: a failure is one of a few fixed reasons,
 * so neither the key nor the provider's own text reaches a page or a log.
 */

export type ToolCall = {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string }

export type ChatTool = {
  type: "function"
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export type ChatAnswer = {
  content: string | null
  toolCalls: ToolCall[]
  /** Why the provider stopped: "length" when the output limit cut it (#263). */
  finishReason?: string | null
  /** Tokens, as the provider counted them, when it says (#263). */
  usage?: { promptTokens: number; completionTokens: number }
}

/** Why a request to the agent failed, in PCP's words only. */
export type AgentFailure =
  | "unreachable"
  | "http"
  | "timeout"
  | "bad_answer"
  | "key_gone"
  | "too_large"
  | "limit"
  | "no_review"

export class AgentError extends Error {
  readonly reason: AgentFailure
  /** The provider's HTTP status, for "http". */
  readonly status?: number

  constructor(reason: AgentFailure, status?: number) {
    super(agentFailureText(reason, status))
    this.name = "AgentError"
    this.reason = reason
    if (status !== undefined) this.status = status
  }
}

/** A failure as the owner reads it. Never the provider's own words. */
export function agentFailureText(
  reason: AgentFailure,
  status?: number,
): string {
  switch (reason) {
    case "unreachable":
      return "The agent's API could not be reached."
    case "http":
      return status === 401 || status === 403
        ? `The agent's API refused the key (HTTP ${status}).`
        : status === 429
          ? "The agent's API is busy or out of credit (HTTP 429)."
          : `The agent's API answered HTTP ${status ?? "?"}.`
    case "timeout":
      return "The agent took longer than its time limit."
    case "bad_answer":
      return "The agent answered with something PCP cannot read."
    case "key_gone":
      return "The agent's API key is gone or cannot be sent. Choose it again on Settings → AI agent."
    case "too_large":
      return "The request was too large to send to the agent."
    case "limit":
      return "Your agent had reached its limit of reviews (for this token this hour, or at once), so it did not review this one. Decide as usual; Review again works once it is under the limit."
    case "no_review":
      return "The agent used up its steps without giving a review."
  }
}

/** Where a request goes and how: built by upstream.ts, faked in tests. */
export type ChatEndpoint = {
  /** The /chat/completions address. */
  url: string
  model: string
  headers: Record<string, string>
  /** Which addresses it may reach (public only, or anywhere but PCP's own). */
  sendOptions: SendOptions
}

/** What a review talks to: one turn at a time. */
export type ChatModel = {
  complete(
    messages: ChatMessage[],
    tools: ChatTool[],
    signal: AbortSignal,
  ): Promise<ChatAnswer>
}

export function chatModel(endpoint: ChatEndpoint): ChatModel {
  return {
    complete: (messages, tools, signal) =>
      requestChat(endpoint, messages, tools, signal),
  }
}

export async function requestChat(
  endpoint: ChatEndpoint,
  messages: ChatMessage[],
  tools: ChatTool[],
  signal: AbortSignal,
): Promise<ChatAnswer> {
  // No tool_choice that forces a call, and no temperature: some providers
  // (Anthropic's compatible endpoint, for its newer models) refuse either.
  const body = JSON.stringify({
    model: endpoint.model,
    messages,
    ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
    max_tokens: AGENT_MAX_OUTPUT_TOKENS,
    stream: false,
  })

  if (Buffer.byteLength(body) > AGENT_MAX_REQUEST_BYTES) {
    throw new AgentError("too_large")
  }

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
    throw new AgentError(signal.aborted ? "timeout" : "unreachable")
  }

  if (response.status < 200 || response.status >= 300) {
    await discard(response)
    throw new AgentError("http", response.status)
  }

  let text: string

  try {
    const { bytes, truncated } = await readCapped(
      response,
      AGENT_MAX_RESPONSE_BYTES,
    )

    if (truncated) {
      throw new AgentError("bad_answer")
    }

    text = bytes.toString("utf8")
  } catch (error) {
    if (error instanceof AgentError) throw error
    throw new AgentError(signal.aborted ? "timeout" : "unreachable")
  }

  return readChatAnswer(text)
}

/** The first choice's message of an OpenAI-shaped answer, checked. */
export function readChatAnswer(text: string): ChatAnswer {
  let parsed: unknown

  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AgentError("bad_answer")
  }

  const choice = (
    parsed as {
      choices?: Array<{ message?: unknown; finish_reason?: unknown }>
    } | null
  )?.choices?.[0]
  const message = choice?.message as
    { content?: unknown; tool_calls?: unknown } | undefined

  if (!message || typeof message !== "object") {
    throw new AgentError("bad_answer")
  }

  const content =
    typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .flatMap((part: unknown) =>
              part &&
              typeof part === "object" &&
              typeof (part as { text?: unknown }).text === "string"
                ? [(part as { text: string }).text]
                : [],
            )
            .join("\n")
        : null
  const toolCalls: ToolCall[] = []

  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls)) {
      throw new AgentError("bad_answer")
    }

    for (const [index, call] of (message.tool_calls as unknown[]).entries()) {
      const fn = (
        call as { function?: { name?: unknown; arguments?: unknown } }
      )?.function
      // Some providers leave the id out (#263): one is made up, as the
      // answer that goes back to it only has to match within this turn.
      const given = (call as { id?: unknown })?.id
      const id =
        typeof given === "string" && given !== "" ? given : `call_${index}`

      if (
        !fn ||
        typeof fn.name !== "string" ||
        (typeof fn.arguments !== "string" &&
          (typeof fn.arguments !== "object" || fn.arguments === null))
      ) {
        throw new AgentError("bad_answer")
      }

      toolCalls.push({
        id: id.slice(0, 200),
        type: "function",
        function: {
          name: fn.name.slice(0, 200),
          arguments:
            typeof fn.arguments === "string"
              ? fn.arguments
              : JSON.stringify(fn.arguments),
        },
      })
    }
  }

  const usage = (
    parsed as {
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }
    }
  ).usage
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : 0

  return {
    content: content || null,
    toolCalls,
    finishReason:
      typeof choice?.finish_reason === "string"
        ? choice.finish_reason.slice(0, 40)
        : null,
    ...(usage && typeof usage === "object"
      ? {
          usage: {
            promptTokens: count(usage.prompt_tokens),
            completionTokens: count(usage.completion_tokens),
          },
        }
      : {}),
  }
}
