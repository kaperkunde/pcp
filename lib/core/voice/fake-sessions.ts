import { createServer, type IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"

import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"

/**
 * Tests: a stand-in for the Claude sessions service, over MCP on the
 * loopback; `choices` makes it another maker's, which publishes a closed
 * start_session with a model and an environment and no connectors, as the
 * Agent Sessions protocol lets a service without them. Every call is recorded; what session_status shows is set by the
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
  /**
   * What delete_session and archive_session answer: an object as the Agent
   * Sessions protocol has it (or not, for a service that breaks it), a string
   * as text alone.
   */
  deletion: Record<string, unknown> | string
  archival: Record<string, unknown> | string
  canArchive: boolean
  failArchive: boolean
  /** Whether rename_session fails; only the one with `choices` has it. */
  failRename: boolean
  /** Runs as start_session answers. */
  onStart: (() => void) | null
  /** How long list_sessions takes, session_status and send_message. */
  listDelayMs: number
  statusDelayMs: number
  sendDelayMs: number
  /** send_message fails after the message arrived. */
  failSend: boolean
  /** send_message refuses with these words: the session takes none. */
  refuseSend: string | null
  /** The session's page, as get_session alone says it. */
  page: string | null
  /** background_work: whether it has it, fails, and what it answers. */
  canBackground: boolean
  failBackground: boolean
  moved: boolean | null
  /** list_environments: what it answers, and whether it fails. */
  environments: Record<string, unknown>
  failEnvironments: boolean
  /** create_environment: whether it has it, takes repos, and runs. */
  canMake: boolean | "no_repos"
  onMake: ((args: Record<string, unknown>) => Record<string, unknown>) | null
  close(): Promise<void>
}

const loose = z.looseObject({})

/** start_session as a service publishes that gives a session no connectors. */
const chosen = z.strictObject({
  repo: z.string(),
  task: z.string(),
  branch: z.string().default("main"),
  title: z.string().optional(),
  model: z.string().optional(),
  environment_id: z.string().optional(),
  connectors: z.literal(false).optional(),
})

/** The same where a session can start without a repository. */
const chosenFreely = chosen.extend({
  repo: z.string().optional(),
  branch: z.string().optional(),
})

/** create_environment as the protocol publishes it, as far as PCP uses it. */
const makes = (repos: number) =>
  z.strictObject({
    name: z.string().max(100),
    default_hosts: z.boolean().default(true),
    allowed_hosts: z.array(z.string()).default([]),
    repos: z.array(z.string()).max(repos).default([]),
  })

export async function startFakeSessions({
  choices = false,
  repoOptional = false,
}: { choices?: boolean; repoOptional?: boolean } = {}): Promise<FakeSessions> {
  const fake: FakeSessions = {
    url: "",
    calls: [],
    status: { state: "working", recent: [], messages: [] },
    seesId: true,
    failStart: false,
    canDelete: false,
    deletion: { deleted: true, already: false },
    archival: { archived: true, already: false },
    canArchive: true,
    failArchive: false,
    failRename: false,
    onStart: null,
    listDelayMs: 0,
    statusDelayMs: 0,
    sendDelayMs: 0,
    failSend: false,
    refuseSend: null,
    page: null,
    canBackground: false,
    failBackground: false,
    moved: true,
    environments: {
      environments: [{ id: "env_1", name: "Default", kind: "cloud" }],
    },
    failEnvironments: false,
    canMake: false,
    onMake: null,
    close: async () => {},
  }
  let started = 0

  const answer = (value: Record<string, unknown> | string) =>
    typeof value === "string"
      ? { content: [{ type: "text" as const, text: value }] }
      : {
          content: [{ type: "text" as const, text: JSON.stringify(value) }],
          structuredContent: value,
        }

  const build = () => {
    const server = new McpServer({ name: "fake-sessions", version: "1.0.0" })
    const tool = (
      name: string,
      readOnly: boolean,
      run: (args: Record<string, unknown>) => Record<string, unknown> | string,
    ) =>
      server.registerTool(
        name,
        {
          description: `${name} of the fake sessions service.`,
          inputSchema: (choices && name === "start_session"
            ? repoOptional
              ? chosenFreely
              : chosen
            : choices && name === "list_environments"
              ? z.strictObject({
                  limit: z.number().int().min(1).max(100).default(50),
                })
              : name === "create_environment"
                ? makes(fake.canMake === "no_repos" ? 0 : 50)
                : loose) as typeof loose,
          annotations: { readOnlyHint: readOnly, destructiveHint: false },
        },
        async (args) => {
          fake.calls.push({ tool: name, args })
          const delay =
            name === "list_sessions"
              ? fake.listDelayMs
              : name === "send_message"
                ? fake.sendDelayMs
                : name === "session_status"
                  ? fake.statusDelayMs
                  : 0
          if (delay > 0) {
            await new Promise((resolve) => {
              setTimeout(resolve, delay).unref()
            })
          }
          if (name === "send_message" && fake.refuseSend !== null) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: fake.refuseSend }],
              _meta: { "gg.pcp/error": { code: "refused" } },
            }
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
    tool("get_session", true, () => ({
      session: { id: "session_1", url: fake.page },
    }))
    tool("start_session", false, () => {
      if (fake.failStart) throw new Error("The routine could not start.")
      started++
      fake.onStart?.()
      return {
        session_id: fake.seesId ? `session_${started}` : null,
        [choices ? "launch_id" : "routine_id"]: "routine_1",
        url: null,
        title: "Call",
        connectors: ["PCP"],
        note: null,
      }
    })
    tool("send_message", false, () => {
      if (fake.failSend) throw new Error("The service did not answer.")
      return { sent: true, interrupted: false }
    })
    if (choices) {
      tool("rename_session", false, (args) => {
        if (fake.failRename) throw new Error("The service did not answer.")
        return { title: args.title }
      })
      tool("list_models", true, () => ({
        models: [
          { id: "small", label: "Small", default: true },
          { id: "large", label: "Large", default: false },
        ],
      }))
      tool("list_environments", true, () => {
        if (fake.failEnvironments) throw new Error("Access denied.")
        return fake.environments
      })
      if (fake.canMake) {
        tool("create_environment", false, (args) => {
          if (!fake.onMake) throw new Error("GitHub is not connected.")
          return fake.onMake(args)
        })
      }
    }
    tool("answer_question", false, () => ({ answered: true }))
    tool("answer_permission", false, () => ({ answered: true }))
    if (fake.canArchive) {
      tool("archive_session", false, () => {
        if (fake.failArchive) throw new Error("Claude did not answer.")
        return fake.archival
      })
    }
    if (fake.canBackground) {
      tool("background_work", false, () => {
        if (fake.failBackground) throw new Error("Claude did not answer.")
        return { sent: true, acknowledged: true, moved: fake.moved }
      })
    }
    if (fake.canDelete) {
      tool("delete_session", false, () => fake.deletion)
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
