import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"

/**
 * A chat gateway, for the tests: answers POST …/chat/completions as the next
 * of `answers` says, piece by piece over a stream as a model writes, and
 * GET …/models with `models`.
 */

export type FakeAnswer =
  /** What it writes; a function writes the rest itself. */
  | { pieces: string[]; reasoning?: string[]; cutOff?: true }
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | { whole: string }
  | ((writer: {
      write(text: string): void
      end(): void
      closed: Promise<void>
    }) => void)

export type FakeChat = {
  url: string
  /** The bodies it was asked with, in order. */
  asked: Array<{
    model: string
    stream: boolean
    messages: Array<{ role: string; content: string }>
  }>
  /** The Authorization headers it was asked with. */
  keys: Array<string | undefined>
  answers: FakeAnswer[]
  models: unknown
  close(): Promise<void>
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  let text = ""
  for await (const chunk of request) text += String(chunk)
  return text
}

const event = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const delta = (fields: Record<string, string>, finish: string | null = null) =>
  event({ choices: [{ index: 0, delta: fields, finish_reason: finish }] })

function give(answer: FakeAnswer, response: ServerResponse): void {
  if (typeof answer !== "function" && "status" in answer) {
    response.writeHead(answer.status, {
      "Content-Type": "application/json",
      ...answer.headers,
    })
    response.end(JSON.stringify(answer.body ?? { error: { message: "no" } }))
    return
  }
  if (typeof answer !== "function" && "whole" in answer) {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(
      JSON.stringify({
        choices: [
          { message: { content: answer.whole }, finish_reason: "stop" },
        ],
      }),
    )
    return
  }

  response.writeHead(200, { "Content-Type": "text/event-stream" })
  response.write(": waiting for a place\n\n")
  const end = () => {
    response.write(delta({}, "stop"))
    response.end("data: [DONE]\n\n")
  }

  if (typeof answer === "function") {
    answer({
      write: (text) => void response.write(delta({ content: text })),
      end,
      closed: new Promise((resolve) => response.once("close", resolve)),
    })
    return
  }

  for (const text of answer.reasoning ?? []) {
    response.write(delta({ reasoning: text, reasoning_content: text }))
  }
  for (const text of answer.pieces) response.write(delta({ content: text }))
  if (answer.cutOff) response.end()
  else end()
}

export async function startFakeChat(): Promise<FakeChat> {
  const fake: Omit<FakeChat, "url" | "close"> = {
    asked: [],
    keys: [],
    answers: [],
    models: { data: [] },
  }
  const server = createServer((request, response) => {
    void (async () => {
      const text = await bodyOf(request)

      if (request.method === "GET") {
        response.writeHead(200, { "Content-Type": "application/json" })
        response.end(JSON.stringify(fake.models))
        return
      }

      fake.asked.push(JSON.parse(text))
      fake.keys.push(request.headers.authorization)
      give(fake.answers.shift() ?? { pieces: ["Fine."] }, response)
    })()
  })
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  )

  return Object.assign(fake, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  })
}
