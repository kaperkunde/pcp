import type { SendOptions } from "../openapi/transport"
import { AddressBlockedError } from "../openapi/address"
import { send } from "../openapi/transport"
import type { ChatMessage } from "./chat-context"
import { CHAT_PATH } from "./chat-kinds"
import {
  CHAT_ANSWER_TIMEOUT_MS,
  CHAT_SILENCE_MS,
  MAX_CHAT_LINE_BYTES,
  MAX_CHAT_STREAM_BYTES,
} from "./limits"

/**
 * One question to a model over OpenAI's POST /chat/completions, its answer as
 * it is written. No tool definitions go along, and of what comes back only
 * the answer's own text is read: never its reasoning, which a gateway gives
 * in a field of its own. A failure is one of a few kinds; what the gateway
 * said of it is read for that and passed on to nobody.
 */

export type ChatFailureCode =
  "rate_limited" | "refused" | "timeout" | "upstream"

export class ChatFailure extends Error {
  constructor(
    readonly code: ChatFailureCode,
    /** Asked again, it may answer. */
    readonly again: boolean,
    /** How long the gateway wants to be left alone, when it said. */
    readonly retryAfterMs: number | null = null,
    /** The chat was longer than the model reads. */
    readonly tooLong = false,
  ) {
    super(`The model did not answer (${code}).`)
  }
}

const MAX_ERROR_BYTES = 64 * 1024

/** No money or no allowance left, which some say with a 429. */
const SPENT = /insufficient|quota|budget|billing|credit|payment/i
const TOO_LONG =
  /context.{0,20}(?:length|window|size|limit)|max_tokens_too_large|maximum.{0,40}tokens|too (?:long|many tokens)|exceeds?.{0,40}(?:context|tokens)/i

function waitOf(response: Response | null, error: unknown): number | null {
  const named =
    response?.headers.get("retry-after") ??
    (error as { retry_after?: unknown } | null)?.retry_after
  const seconds =
    typeof named === "number" ? named : named ? Number(named) : Number.NaN
  const ms = Number.isNaN(seconds)
    ? typeof named === "string"
      ? Date.parse(named) - Date.now()
      : Number.NaN
    : seconds * 1_000

  return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms)) : null
}

/** What an error comes to: a status, and the body's words where there are any. */
function failureOf(
  status: number,
  body: string,
  response: Response | null = null,
): ChatFailure {
  let error: unknown = null
  try {
    const parsed = JSON.parse(body) as { error?: unknown }
    error = parsed?.error ?? parsed
  } catch {
    // The status says enough.
  }
  const wait = waitOf(response, error)

  if (status === 429) {
    return SPENT.test(body) && wait === null
      ? new ChatFailure("refused", false)
      : new ChatFailure("rate_limited", true, wait)
  }
  if (status === 408 || status === 504) {
    return new ChatFailure("timeout", true, wait)
  }
  if (status >= 500) return new ChatFailure("upstream", true, wait)
  // A redirect is not followed: the key is for this address alone.
  if (status < 400) return new ChatFailure("upstream", false)

  return new ChatFailure(
    "refused",
    false,
    null,
    (status === 400 || status === 413 || status === 422) && TOO_LONG.test(body),
  )
}

type Delta = { text: string; over: boolean }

/** The answer's own text in one chunk, or in a whole answer. */
function deltaOf(data: string): Delta {
  const nothing = { text: "", over: false }
  let chunk: {
    error?: { code?: unknown; status?: unknown }
    choices?: Array<{
      delta?: { content?: unknown }
      message?: { content?: unknown }
      finish_reason?: unknown
    }>
  } | null

  try {
    chunk = JSON.parse(data)
  } catch {
    return nothing
  }
  if (!chunk || typeof chunk !== "object") return nothing

  if (chunk.error) {
    const status = Number(chunk.error.status ?? chunk.error.code)
    throw failureOf(
      status >= 400 && status < 600
        ? status
        : /rate.?limit/i.test(data)
          ? 429
          : 500,
      data,
    )
  }

  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
  const content = choice?.delta?.content ?? choice?.message?.content

  return {
    text:
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? // In parts, of which a model that reasons has others too.
            content
              .map((part: { type?: unknown; text?: unknown } | null) =>
                part?.type === "text" && typeof part.text === "string"
                  ? part.text
                  : "",
              )
              .join("")
          : "",
    over: Boolean(choice?.finish_reason),
  }
}

async function readText(response: Response, max: number): Promise<string> {
  const decoder = new TextDecoder()
  let text = ""
  let size = 0

  for await (const bytes of response.body ?? []) {
    size += bytes.byteLength
    text += decoder.decode(bytes, { stream: true })
    if (size > max) break
  }

  return text
}

/** The lines of a stream of bytes. */
async function* linesOf(body: AsyncIterable<Uint8Array>, heard: () => void) {
  const decoder = new TextDecoder()
  let held = ""
  let size = 0

  for await (const bytes of body) {
    heard()
    size += bytes.byteLength
    held += decoder.decode(bytes, { stream: true })
    if (size > MAX_CHAT_STREAM_BYTES || held.length > MAX_CHAT_LINE_BYTES) {
      throw new ChatFailure("upstream", false)
    }
    const lines = held.split(/\r\n|\n|\r(?!$)/)
    held = lines.pop()!
    yield* lines
  }

  if (held) yield held
}

export async function* askModel({
  base,
  headers,
  sendOptions,
  model,
  messages,
  signal,
}: {
  base: string
  headers: Record<string, string>
  sendOptions: SendOptions
  model: string
  messages: ChatMessage[]
  signal: AbortSignal
}): AsyncGenerator<string> {
  const silence = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const heard = () => {
    clearTimeout(timer)
    timer = setTimeout(() => silence.abort(), CHAT_SILENCE_MS)
  }
  const late = AbortSignal.any([
    silence.signal,
    AbortSignal.timeout(CHAT_ANSWER_TIMEOUT_MS),
  ])
  heard()

  try {
    const response = await send(
      `${base.replace(/\/+$/, "")}${CHAT_PATH}`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        // Nothing but what every gateway takes: some refuse a temperature or
        // a limit on the answer by one name or the other.
        body: JSON.stringify({ model, messages, stream: true }),
        signal: AbortSignal.any([signal, late]),
      },
      sendOptions,
    )

    if (!response.ok) {
      throw failureOf(
        response.status,
        await readText(response, MAX_ERROR_BYTES),
        response,
      )
    }

    // One that does not stream answers whole.
    if (/\bjson\b/i.test(response.headers.get("content-type") ?? "")) {
      const { text } = deltaOf(await readText(response, MAX_CHAT_STREAM_BYTES))
      yield text
      return
    }

    let over = false

    for await (const line of linesOf(response.body ?? emptyBody(), heard)) {
      const data = /^data: ?(.*)$/.exec(line)?.[1]
      if (data === undefined) continue
      if (data.trim() === "[DONE]") return
      const delta = deltaOf(data)
      over ||= delta.over
      if (delta.text) yield delta.text
    }

    // It broke off: what came is no whole answer.
    if (!over) throw new ChatFailure("upstream", true)
  } catch (error) {
    if (error instanceof ChatFailure || signal.aborted) throw error
    if (late.aborted) throw new ChatFailure("timeout", false)
    throw new ChatFailure("upstream", !(error instanceof AddressBlockedError))
  } finally {
    clearTimeout(timer)
  }
}

async function* emptyBody(): AsyncGenerator<Uint8Array> {}
