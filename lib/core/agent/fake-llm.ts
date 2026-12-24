import { createServer, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"

import type { ToolCall } from "./client"

/**
 * An OpenAI-compatible chat-completions server for tests (#237): it answers
 * each POST to /v1/chat/completions with what `script` returns for the
 * request's body, and keeps every request it got, headers included, so a
 * test can check what PCP sent. Never a real model.
 */

export type FakeRequest = {
  headers: IncomingHttpHeaders
  body: {
    model?: string
    messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>
    tools?: Array<{ function: { name: string } }>
    tool_choice?: unknown
    [key: string]: unknown
  }
}

export type FakeAnswer =
  | {
      content?: string | null
      toolCalls?: Array<Omit<ToolCall, "type">>
      /** As a provider says why it stopped: "length" when cut (#263). */
      finishReason?: string
      /** Tokens, as a provider counts them (#263). */
      usage?: { prompt_tokens: number; completion_tokens: number }
    }
  | { status: number; body?: string }
  /** The choice's message as it is, however a provider shapes it (#263). */
  | { message: unknown; finishReason?: string }

/** An answer that calls one function. */
export function callsTool(
  name: string,
  args: Record<string, unknown>,
  id = `call_${name}_${Math.random().toString(36).slice(2, 8)}`,
): FakeAnswer {
  return {
    content: null,
    toolCalls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
  }
}

/** An answer that submits a review. */
export function submits(
  recommendation: "approve" | "decline" | "needs_you",
  summary = "It reads one thing.",
): FakeAnswer {
  return callsTool("submit_review", {
    summary,
    recommendation,
    reasons: ["It matches the tool's purpose."],
    risks: [],
  })
}

export async function startFakeLlm(
  script: (request: FakeRequest, index: number) => FakeAnswer,
): Promise<{
  url: string
  requests: FakeRequest[]
  close: () => Promise<void>
}> {
  const requests: FakeRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end()
        return
      }

      const request: FakeRequest = {
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      }
      requests.push(request)
      const answer = script(request, requests.length - 1)

      if ("status" in answer) {
        res
          .writeHead(answer.status, { "Content-Type": "application/json" })
          .end(answer.body ?? "{}")
        return
      }

      if ("message" in answer) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            id: "chatcmpl-fake",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: answer.finishReason ?? "stop",
                message: answer.message,
              },
            ],
          }),
        )
        return
      }

      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          id: "chatcmpl-fake",
          object: "chat.completion",
          ...(answer.usage ? { usage: answer.usage } : {}),
          choices: [
            {
              index: 0,
              finish_reason:
                answer.finishReason ??
                (answer.toolCalls?.length ? "tool_calls" : "stop"),
              message: {
                role: "assistant",
                content: answer.content ?? null,
                ...(answer.toolCalls?.length
                  ? {
                      tool_calls: answer.toolCalls.map((call) => ({
                        ...call,
                        type: "function",
                      })),
                    }
                  : {}),
              },
            },
          ],
        }),
      )
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
