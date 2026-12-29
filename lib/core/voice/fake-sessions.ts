import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"

import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"

/**
 * Tests: a stand-in for the Claude sessions service, over MCP on the
 * loopback. Every call is recorded; what session_status shows is set by the
 * test.
 */

export type FakeSessions = {
  url: string
  calls: Array<{ tool: string; args: Record<string, unknown> }>
  /** What session_status answers, beside the session. */
  status: Record<string, unknown>
  /** start_session: whether it sees the session's id at once. */
  seesId: boolean
  failStart: boolean
  /** Whether it can delete a session, and whether archiving one fails. */
  canDelete: boolean
  failArchive: boolean
  /** Runs as start_session answers. */
  onStart: (() => void) | null
  /** How long list_sessions takes, and send_message. */
  listDelayMs: number
  sendDelayMs: number
  close(): Promise<void>
}

const loose = z.looseObject({})

export async function startFakeSessions(): Promise<FakeSessions> {
  const fake: FakeSessions = {
    url: "",
    calls: [],
    status: { state: "working", recent: [], messages: [] },
    seesId: true,
    failStart: false,
    canDelete: false,
    failArchive: false,
    onStart: null,
    listDelayMs: 0,
    sendDelayMs: 0,
    close: async () => {},
  }
  let started = 0

  const answer = (value: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
  })

  const build = () => {
    const server = new McpServer({ name: "fake-sessions", version: "1.0.0" })
    const tool = (
      name: string,
      readOnly: boolean,
      run: (args: Record<string, unknown>) => Record<string, unknown>,
    ) =>
      server.registerTool(
        name,
        {
          description: `${name} of the fake sessions service.`,
          inputSchema: loose,
          annotations: { readOnlyHint: readOnly, destructiveHint: false },
        },
        async (args) => {
          fake.calls.push({ tool: name, args })
          const delay =
            name === "list_sessions"
              ? fake.listDelayMs
              : name === "send_message"
                ? fake.sendDelayMs
                : 0
          if (delay > 0) {
            await new Promise((resolve) => {
              setTimeout(resolve, delay).unref()
            })
          }
          return answer(run(args))
        },
      )

    tool("list_sessions", true, () => ({
      sessions: [
        {
          id: "session_old",
          title: "Old",
          updated_at: "2026-01-01T00:00:00Z",
          repos: ["ada/old"],
        },
        {
          id: "session_1",
          title: "Call",
          updated_at: "2026-02-01T00:00:00Z",
          repos: ["ada/new"],
          routine_id: "routine_1",
          url: "https://claude.ai/code/session_1",
        },
      ],
    }))
    tool("session_status", true, () => ({
      session: { id: "session_1", title: "Call" },
      ...fake.status,
    }))
    tool("get_session", true, () => ({ session: { id: "session_1" } }))
    tool("start_session", false, () => {
      if (fake.failStart) throw new Error("The routine could not start.")
      started++
      fake.onStart?.()
      return {
        session_id: fake.seesId ? `session_${started}` : null,
        routine_id: "routine_1",
        url: null,
        title: "Call",
        connectors: ["PCP"],
        note: null,
      }
    })
    tool("send_message", false, () => ({ sent: true, interrupted: false }))
    tool("answer_question", false, () => ({ answered: true }))
    tool("answer_permission", false, () => ({ answered: true }))
    tool("archive_session", false, () => {
      if (fake.failArchive) throw new Error("Claude did not answer.")
      return { archived: true, already: false }
    })
    if (fake.canDelete) {
      tool("delete_session", false, () => ({ deleted: true }))
    }

    return server
  }

  const handler = createMcpHandler(build, { legacy: "stateless" })
  const read = async (request: IncomingMessage) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString("utf8")
  }
  const http = createServer(async (req, res) => {
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value)
    }
    const body = await read(req)
    const response = await handler.fetch(
      new Request(new URL(req.url ?? "/", fake.url), {
        method: req.method,
        headers,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body }),
      }),
    )
    res.statusCode = response.status
    response.headers.forEach((value, key) => res.setHeader(key, value))
    res.end(Buffer.from(await response.arrayBuffer()))
  })

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
  fake.url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`
  fake.close = () =>
    new Promise((resolve) => {
      http.closeAllConnections()
      http.close(() => resolve())
    })

  return fake
}
