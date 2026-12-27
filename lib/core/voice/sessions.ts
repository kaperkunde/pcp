import { checkRateLimit } from "@kaperkunde/security"

import {
  callAsToken,
  ensureCatalogue,
  loadGatewayServers,
  type GatewayScope,
  type GatewayServer,
} from "../gateway"
import { withPermission } from "../permissions"
import { loadResourceLimits } from "../resources/state"
import {
  readSignin,
  signinPageUrl,
  signinTarget,
  statusReadable,
} from "../services/signin"
import { permissionLinkIn } from "../tools/serve"
import { signinCaller } from "../upstream"
import { deviceChannel } from "./channel"
import type { VoiceScope } from "./device-token"
import { fromOutcome, VoiceError } from "./errors"
import { START_SESSION_TIMEOUT_MS } from "./limits"
import { sessionTask, type SessionTaskInput } from "./session-task"
import { cleanSpoken } from "./turn-text"

/**
 * The sessions facade (contract 6): the phone starts, reads and answers
 * Claude Code cloud sessions through the sessions service among the servers
 * its token reaches. Every call runs as the phone's token through
 * callAsToken: its levels, the validator, pacing, the request log, and a
 * level that asks answers needs_owner. What a session wrote is untrusted
 * text, shown as it is and never followed.
 */

const PROVIDER_TOOLS = ["start_session", "send_message", "session_status"]

/** What the phone needs allowed; answer_permission stays at ask. */
const ALLOWED_TOOLS = [
  ...PROVIDER_TOOLS,
  "list_sessions",
  "get_session",
  "answer_question",
]
const ASKED_TOOLS = ["answer_permission"]

export const ACCESS_LABEL = "Let this phone use Claude sessions"

/** Starting a session: looks for its id if the start did not see it yet. */
export const START_LOOKUP = { attempts: 3, delayMs: 3_000 }

/** Sessions started by one phone in an hour. */
const STARTS = { max: 6, windowMs: 60 * 60_000 }

type Step = { done: boolean; url: string | null }

export type SessionsSetup = {
  state: "ready" | "no_service" | "signed_out" | "needs_access" | "unreachable"
  server: { id: string; name: string } | null
  steps: {
    service: Step
    sign_in: Step & { who: string | null }
    access: Step
  }
}

export type StartAnswer = {
  session_id: string | null
  routine_id: string | null
  url: string | null
  title: string
  connectors: string[]
  note: string | null
}

const gatewayScope = (scope: VoiceScope): GatewayScope => ({
  ...scope.token,
  publicUrl: scope.publicUrl,
})

const base = (scope: VoiceScope) => scope.publicUrl.replace(/\/+$/, "")

/** The servers the phone's token reaches; never a phone's own tools. */
async function reached(scope: VoiceScope): Promise<GatewayServer[]> {
  const gateway = gatewayScope(scope)
  const servers = await ensureCatalogue(
    gateway,
    await loadGatewayServers(gateway),
  )
  await loadResourceLimits()

  return servers.filter((server) => server.kind !== "device")
}

function provider(servers: GatewayServer[]): GatewayServer | null {
  const candidates = servers.filter((server) =>
    PROVIDER_TOOLS.every((name) =>
      server.tools.some((tool) => tool.name === name),
    ),
  )
  const usable = (server: GatewayServer) =>
    server.tools.some(
      (tool) => tool.name === "start_session" && tool.access !== "blocked",
    )

  return candidates.find(usable) ?? candidates[0] ?? null
}

async function setupFor(
  scope: VoiceScope,
  server: GatewayServer | null,
): Promise<SessionsSetup> {
  const service = `${base(scope)}/plugins/claude_sessions`

  if (!server) {
    return {
      state: "no_service",
      server: null,
      steps: {
        service: { done: false, url: service },
        sign_in: { done: false, url: null, who: null },
        access: { done: false, url: null },
      },
    }
  }

  let signedIn = true
  let who: string | null = null
  let unreachable = false
  const target = await signinTarget(scope.ctx, server)

  if (target && (await statusReadable(scope.ctx, target))) {
    try {
      const state = await readSignin(
        scope.ctx,
        target,
        signinCaller(scope.ctx, scope.publicUrl),
      )
      signedIn = state.signedIn
      who = state.who
    } catch {
      unreachable = true
      signedIn = false
    }
  } else if (server.status === "error" || server.status === "refused") {
    unreachable = true
  }

  const access = server.tools
    .filter((tool) => ALLOWED_TOOLS.includes(tool.name))
    .every((tool) => tool.access === "allowed")

  return {
    state: unreachable
      ? "unreachable"
      : !signedIn
        ? "signed_out"
        : !access
          ? "needs_access"
          : "ready",
    server: { id: server.id, name: server.name },
    steps: {
      service: { done: true, url: service },
      sign_in: {
        done: signedIn,
        url: target ? signinPageUrl(scope.publicUrl, server.id) : null,
        who,
      },
      access: { done: access, url: null },
    },
  }
}

/** Whether the phone can start and reach sessions (hello, set-up screens). */
export async function sessionsSetup(scope: VoiceScope): Promise<SessionsSetup> {
  return setupFor(scope, provider(await reached(scope)))
}

async function requireProvider(scope: VoiceScope) {
  const servers = await reached(scope)
  const server = provider(servers)

  if (!server) {
    throw new VoiceError("setup_required", "Claude sessions are not set up.", {
      setup: await setupFor(scope, null),
    })
  }

  return { servers, server }
}

/** A request for the access of 6.1, for the phone's own token. */
export async function requestAccess(scope: VoiceScope) {
  const { server } = await requireProvider(scope)
  const levels = [
    ...ALLOWED_TOOLS.map((tool) => ({ tool, access: "allowed" as const })),
    ...ASKED_TOOLS.map((tool) => ({ tool, access: "ask" as const })),
  ]
    .filter(({ tool }) => server.tools.some((each) => each.name === tool))
    .map((level) => ({ serverId: server.id, ...level }))
  const gateway = gatewayScope(scope)
  const result = await withPermission(gateway, {
    kind: "access",
    input: { levels },
  })
  const link = permissionLinkIn(result, scope.publicUrl)

  if (!link?.request) {
    throw new VoiceError("internal", "PCP made no access request.")
  }

  return { request_id: link.request, url: link.url, label: ACCESS_LABEL }
}

/** One call of the sessions service's, as the phone's token. */
async function call(
  scope: VoiceScope,
  tool: string,
  args: Record<string, unknown>,
  options: { signal?: AbortSignal; rerun?: boolean } = {},
) {
  const { servers, server } = await requireProvider(scope)

  return callAsToken(gatewayScope(scope), servers, {
    serverId: server.id,
    tool,
    arguments: args,
    ...options,
  })
}

async function read<T>(
  scope: VoiceScope,
  tool: string,
  args: Record<string, unknown>,
): Promise<T> {
  return fromOutcome(await call(scope, tool, args)) as T
}

// ---- Repositories, starting, looking up --------------------------------------

type ListedSession = {
  id?: string
  title?: string
  updated_at?: string | null
  repo?: string | null
  repos?: string[]
  routine_id?: string | null
  url?: string | null
}

async function listed(scope: VoiceScope, limit: number) {
  const { sessions } = await read<{ sessions?: ListedSession[] }>(
    scope,
    "list_sessions",
    { limit },
  )

  return sessions ?? []
}

export async function recentRepos(scope: VoiceScope) {
  const last = new Map<string, string>()

  for (const session of await listed(scope, 100)) {
    const at = session.updated_at ?? ""

    for (const repo of session.repos ?? (session.repo ? [session.repo] : [])) {
      if (typeof repo === "string" && at >= (last.get(repo) ?? "")) {
        last.set(repo, at)
      }
    }
  }

  return {
    repos: [...last]
      .sort(([, a], [, b]) => b.localeCompare(a))
      .slice(0, 30)
      .map(([repo, at]) => ({ repo, last_used: at || null })),
  }
}

export type StartInput = SessionTaskInput & {
  repo: string
  branch: string | null
  title: string | null
}

type Start =
  | { pending: Promise<StartAnswer> }
  | { done: StartAnswer }
  /** The last try failed in the service: the next one is meant. */
  | { failed: true }

const text = (value: unknown, max = 500) =>
  typeof value === "string" ? cleanSpoken(value).slice(0, max) : null

async function doStart(
  scope: VoiceScope,
  input: StartInput,
  rerun: boolean,
): Promise<StartAnswer> {
  const outcome = await call(
    scope,
    "start_session",
    {
      repo: input.repo,
      task: sessionTask(input),
      ...(input.branch ? { branch: input.branch } : {}),
      ...(input.title ? { title: input.title } : {}),
      connectors: true,
    },
    { signal: AbortSignal.timeout(START_SESSION_TIMEOUT_MS), rerun },
  )
  const started = fromOutcome(outcome) as Record<string, unknown>
  const routineId = text(started.routine_id, 200)
  const answer: StartAnswer = {
    session_id: text(started.session_id, 200),
    routine_id: routineId,
    url: text(started.url, 2000),
    title: text(started.title, 200) ?? input.title ?? "",
    connectors: Array.isArray(started.connectors)
      ? started.connectors.filter((each) => typeof each === "string")
      : [],
    note: text(started.note),
  }

  for (
    let attempt = 0;
    !answer.session_id && routineId && attempt < START_LOOKUP.attempts;
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, START_LOOKUP.delayMs))
    const found = (await listed(scope, 20).catch(() => [])).find(
      (session) => session.routine_id === routineId,
    )

    if (found?.id) {
      answer.session_id = found.id
      answer.url ??= found.url ?? null
    }
  }

  return answer
}

/**
 * Starts the call's session, once per voice id of this phone: a repeat while
 * it is under way waits for it, one after it gets the same session, and a
 * failed one clears the way (contract 6.4). Kept with the channel.
 */
export async function startSession(
  scope: VoiceScope,
  input: StartInput,
): Promise<StartAnswer> {
  const channel = deviceChannel(scope.vaultId, scope.tokenId, input.voiceId)
  const before = channel.start as Start | undefined

  if (before && "pending" in before) return before.pending
  if (before && "done" in before) return before.done

  if (!checkRateLimit(`voice-start:${scope.tokenId}`, STARTS).allowed) {
    throw new VoiceError("paced", "That is a lot of new sessions; wait.", {
      retry_after_ms: 10 * 60_000,
    })
  }

  const pending = doStart(
    scope,
    input,
    before !== undefined && "failed" in before,
  )
  channel.start = { pending } satisfies Start

  try {
    const done = await pending
    channel.start = { done } satisfies Start
    return done
  } catch (error) {
    // Waiting on the owner is no failure: the same start asks again.
    channel.start =
      error instanceof VoiceError && error.code === "needs_owner"
        ? undefined
        : ({ failed: true } satisfies Start)
    throw error
  }
}

export async function lookupSession(
  scope: VoiceScope,
  routineId: string,
): Promise<StartAnswer> {
  const found = (await listed(scope, 50)).find(
    (session) => session.routine_id === routineId,
  )

  return {
    session_id: found?.id ?? null,
    routine_id: routineId,
    url: found?.url ?? null,
    title: text(found?.title, 200) ?? "",
    // PCP only starts sessions with the owner's connectors (a routine).
    connectors: ["PCP"],
    note: null,
  }
}

// ---- Status, questions, permission prompts ----------------------------------

type Status = {
  session?: { title?: string }
  state?: string
  recent?: Array<{ tool?: string; tools?: string[] }>
  messages?: Array<{ seq?: number; at?: string; text?: string }>
  last_text_at?: string | null
  last_event_at?: string | null
  pending_permission?: {
    request_id: string
    tool: string
    description?: string | null
    input?: string | null
  } | null
  pending_question?: {
    request_id: string
    questions: Array<{
      question: string
      multi_select?: boolean
      options?: Array<{ label: string; description?: string | null }>
    }>
  } | null
}

const STATES = [
  "working",
  "waiting",
  "needs_permission",
  "needs_answer",
  "stalled",
  "done",
  "unknown",
]

const statusOf = (scope: VoiceScope, sessionId: string, events: number) =>
  read<Status>(scope, "session_status", {
    session_id: sessionId,
    events,
    messages: events > 1 ? 3 : 0,
  })

export async function sessionView(scope: VoiceScope, sessionId: string) {
  const status = await statusOf(scope, sessionId, 10)
  const question = status.pending_question
  const permission = status.pending_permission
  const tools: string[] = []

  for (const event of status.recent ?? []) {
    for (const name of [...(event.tools ?? []), event.tool]) {
      if (typeof name === "string" && !tools.includes(name)) tools.push(name)
    }
  }

  return {
    state: STATES.includes(status.state ?? "") ? status.state : "unknown",
    title: text(status.session?.title, 200) ?? "",
    last_text_at: status.last_text_at ?? null,
    last_event_at: status.last_event_at ?? null,
    tools: tools.slice(0, 5),
    messages: (status.messages ?? []).slice(0, 3).map((message) => ({
      seq: message.seq ?? null,
      at: message.at ?? null,
      text: (message.text ?? "").replace(/[\p{Cf}\p{Co}]/gu, "").slice(0, 4000),
    })),
    question: question
      ? {
          id: question.request_id,
          items: question.questions.map((item) => ({
            question: text(item.question, 2000) ?? "",
            options: (item.options ?? []).map((option) => ({
              label: option.label,
              detail: text(option.description, 500),
            })),
            multiple: item.multi_select ?? false,
          })),
        }
      : null,
    permission: permission
      ? {
          id: permission.request_id,
          tool: text(permission.tool, 100) ?? "",
          summary: text(permission.description ?? permission.input, 500) ?? "",
        }
      : null,
  }
}

/**
 * The arguments of an answer the owner was asked about, so the same request
 * posted again after their yes makes the same call, whatever the session
 * shows by then (the call they allowed once has run). Bounded, in memory.
 */
const PENDING = new Map<string, Record<string, unknown>>()
const MAX_PENDING = 50

async function answerCall(
  scope: VoiceScope,
  key: string,
  tool: string,
  args: () => Promise<Record<string, unknown>>,
): Promise<void> {
  const full = `${scope.vaultId}\n${scope.tokenId}\n${key}`
  const sent = PENDING.get(full) ?? (await args())

  try {
    fromOutcome(await call(scope, tool, sent))
    PENDING.delete(full)
  } catch (error) {
    if (error instanceof VoiceError && error.code === "needs_owner") {
      PENDING.set(full, sent)
      for (const old of PENDING.keys()) {
        if (PENDING.size <= MAX_PENDING) break
        PENDING.delete(old)
      }
    } else {
      PENDING.delete(full)
    }

    throw error
  }
}

const gone = () =>
  new VoiceError("conflict", "The session no longer waits on that prompt.")

export async function answerQuestion(
  scope: VoiceScope,
  sessionId: string,
  input: {
    question_id: string
    answers: Array<{ labels: string[]; text: string | null }>
  },
): Promise<void> {
  await answerCall(
    scope,
    `question\n${sessionId}\n${input.question_id}\n${JSON.stringify(input.answers)}`,
    "answer_question",
    async () => {
      const { pending_question: pending } = await statusOf(scope, sessionId, 1)

      if (!pending || pending.request_id !== input.question_id) throw gone()

      if (input.answers.length !== pending.questions.length) {
        throw new VoiceError(
          "validation",
          `It asks ${pending.questions.length} questions.`,
        )
      }

      return {
        session_id: sessionId,
        request_id: input.question_id,
        answers: pending.questions.map((item, index) => {
          const given = input.answers[index]!

          return {
            question: item.question,
            ...(given.labels.length > 0 ? { choices: given.labels } : {}),
            ...(given.text ? { text: given.text } : {}),
          }
        }),
      }
    },
  )
}

export async function answerPermissionPrompt(
  scope: VoiceScope,
  sessionId: string,
  input: { permission_id: string; allow: boolean },
): Promise<void> {
  await answerCall(
    scope,
    `permission\n${sessionId}\n${input.permission_id}\n${input.allow}`,
    "answer_permission",
    async () => {
      const { pending_permission: pending } = await statusOf(
        scope,
        sessionId,
        1,
      )

      if (!pending || pending.request_id !== input.permission_id) throw gone()

      if (input.allow && pending.input == null) {
        throw new VoiceError(
          "conflict",
          "PCP cannot show what this would run, so it is answered on claude.ai.",
        )
      }

      return {
        session_id: sessionId,
        request_id: input.permission_id,
        decision: input.allow ? "allow" : "deny",
        ...(input.allow ? { expected_input: pending.input } : {}),
      }
    },
  )
}

/**
 * A turn's message to a session that is not listening (contract 5.4). A
 * message already sent, or possibly sent, is never sent again; one that
 * only waits for the owner's answer is not sent yet, and one the service
 * answered with an error is tried again. The duplicate guard says which in
 * its own words (calls/guard.ts).
 */
export async function sendTurn(
  scope: VoiceScope,
  sessionId: string,
  message: string,
): Promise<void> {
  const send = (rerun: boolean) =>
    call(scope, "send_message", { session_id: sessionId, message }, { rerun })
  let outcome = await send(false)

  if (outcome.type === "error" && outcome.code === "duplicate_call") {
    const said = outcome.message

    if (/waiting for their answer|is running now/.test(said)) {
      throw new VoiceError(
        "conflict",
        "The message still waits for your answer to its request.",
      )
    }

    if (!/answered with an error|and it failed/.test(said)) return

    outcome = await send(true)
  }

  fromOutcome(outcome)
}
