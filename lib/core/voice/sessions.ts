import { checkRateLimit } from "@kaperkunde/security"

import { sha256Hex } from "../crypto"
import { db } from "../db"
import {
  callAsToken,
  ensureCatalogue,
  loadGatewayServers,
  type GatewayScope,
  type GatewayServer,
} from "../gateway"
import { closePendingRequests } from "../permission-close"
import { answeredCall, withPermission } from "../permissions"
import { loadResourceLimits } from "../resources/state"
import {
  readSignin,
  signinPageUrl,
  signinTarget,
  statusReadable,
} from "../services/signin"
import { permissionLinkIn } from "../tools/serve"
import { signinCaller } from "../upstream"
import { readCallSkills } from "./call-skills"
import { type Channel, channelsOf, deviceChannel, noteTurnOf } from "./channel"
import { compactionIn, noticeCompaction } from "./compaction"
import type { VoiceScope } from "./device-token"
import { asVoiceError, fromOutcome, VoiceError } from "./errors"
import {
  COMPACTION_CHECK_EVERY_MS,
  COMPACTION_CHECK_WAIT_MS,
  DELETE_SESSION_TIMEOUT_MS,
  DELETE_START_WAIT_MS,
  START_SESSION_TIMEOUT_MS,
} from "./limits"
import { sessionTask, type SessionTaskInput } from "./session-task"
import { cleanSpoken } from "./turn-text"
import type { TurnBody } from "./turns"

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

/**
 * What puts a session away as the owner deletes its conversation, best
 * first. Asked for with the rest, but not part of "ready": a phone without
 * it works, and is asked about it at the first deletion.
 */
export const REMOVAL_TOOLS = ["delete_session", "archive_session"]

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
  const service = server
    ? `${base(scope)}/servers/${server.id}`
    : `${base(scope)}/servers`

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

/**
 * What decides whether the phone can use sessions, as one value to compare:
 * the servers there are and the levels that apply to its tools. The stream
 * looks at it, so a phone that was told to set something up hears that the
 * owner did (`config_changed`, "sessions").
 */
export async function sessionsAccessMark({
  vaultId,
  tokenId,
}: Pick<VoiceScope, "vaultId" | "tokenId">): Promise<string> {
  const level = { serverId: true, toolName: true, access: true } as const
  const [servers, own, shared] = await Promise.all([
    db().mcpServer.findMany({
      where: { vaultId, kind: { not: "device" } },
      select: { id: true, enabled: true, _count: { select: { tools: true } } },
      orderBy: { id: "asc" },
    }),
    db().apiTokenToolAccess.findMany({
      where: { tokenId },
      select: level,
      orderBy: [{ serverId: "asc" }, { toolName: "asc" }],
    }),
    db().vaultToolAccess.findMany({
      where: { vaultId },
      select: level,
      orderBy: [{ serverId: "asc" }, { toolName: "asc" }],
    }),
  ])

  return sha256Hex(JSON.stringify([servers, own, shared]))
}

/** A request for the access of 6.1, for the phone's own token. */
export async function requestAccess(scope: VoiceScope) {
  const { server } = await requireProvider(scope)
  const levels = [
    ...[...ALLOWED_TOOLS, ...REMOVAL_TOOLS].map((tool) => ({
      tool,
      access: "allowed" as const,
    })),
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
  options: { rerun?: boolean } = {},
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

/**
 * A call that changes something, made once: the same one again is not run
 * again. `done` false says that it ran before, so its answer is not at hand
 * (the duplicate guard says which in its own words, calls/guard.ts). One
 * that may have gone through counts as done, one that only waits for the
 * owner or still runs is a conflict, and one the service answered with an
 * error is tried again.
 */
async function callOnce(
  scope: VoiceScope,
  tool: string,
  args: Record<string, unknown>,
  { rerun = false }: { rerun?: boolean } = {},
): Promise<{ done: true; value: object } | { done: false }> {
  let outcome = await call(scope, tool, args, { rerun })

  if (outcome.type === "error" && outcome.code === "duplicate_call") {
    const said = outcome.message

    if (/waiting for their answer|is running now/.test(said)) {
      throw new VoiceError(
        "conflict",
        "The same call still waits for your answer to its request.",
      )
    }

    if (!/answered with an error|and it failed/.test(said)) {
      return { done: false }
    }

    outcome = await call(scope, tool, args, { rerun: true })
  }

  return { done: true, value: fromOutcome(outcome) }
}

/**
 * How the call went that the owner was asked about, once they answered:
 * its yes ran it, so the phone's retry takes that answer and runs nothing.
 * Null when it did not run: the retry is made as any call.
 */
async function allowedRun(
  scope: VoiceScope,
  requestId: string,
  waitMs: number,
): Promise<object | null> {
  const ran = await answeredCall(gatewayScope(scope), requestId, waitMs)

  if (ran === "running") {
    throw new VoiceError("timeout", "What you allowed is still running.")
  }

  if (ran && !ran.ok) {
    throw new VoiceError("upstream", ran.error)
  }

  return ran && answerOf(ran.value)
}

/**
 * An allowed run's answer as an object. A run allowed for good is kept as
 * the text an assistant reads: the service's JSON, with PCP's own line
 * around it.
 */
function answerOf(value: unknown): object {
  if (typeof value === "object" && value !== null) return value

  const said = String(value)

  try {
    const parsed: unknown = JSON.parse(
      said.slice(said.indexOf("{"), said.lastIndexOf("}") + 1),
    )
    return typeof parsed === "object" && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

/** The request a call waits on, when that is why it did not run. */
const askedRequest = (error: unknown): string | null =>
  error instanceof VoiceError && error.code === "needs_owner"
    ? ((error.extra as { request_id?: string | null }).request_id ?? null)
    : null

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
  /** It waits for the owner's answer to this request. */
  | { asked: string }
  /** The last try failed in the service: the next one is meant. */
  | { failed: true }

const text = (value: unknown, max = 500) =>
  typeof value === "string" ? cleanSpoken(value).slice(0, max) : null

async function doStart(
  scope: VoiceScope,
  input: StartInput,
  before: Start | undefined,
): Promise<StartAnswer> {
  // One deadline for the start and the looks for its id. The start itself is
  // never given up here: it ends at its server's own time limit (gate/), and
  // a repeat meanwhile waits for it.
  const until = Date.now() + START_SESSION_TIMEOUT_MS
  let started =
    before && "asked" in before
      ? await allowedRun(scope, before.asked, START_SESSION_TIMEOUT_MS)
      : null

  if (!started) {
    const once = await callOnce(
      scope,
      "start_session",
      {
        repo: input.repo,
        task: sessionTask(input),
        ...(input.branch ? { branch: input.branch } : {}),
        ...(input.title ? { title: input.title } : {}),
        connectors: true,
      },
      { rerun: before !== undefined && "failed" in before },
    )

    if (!once.done) {
      // Before PCP restarted: another start would be a second session.
      throw new VoiceError("conflict", "This call's session started already.")
    }

    started = once.value
  }

  return startAnswer(scope, input, started as Record<string, unknown>, until)
}

/** What `work` came to, or `otherwise` once `ms` passed. */
async function within<T, O>(
  work: Promise<T>,
  ms: number,
  otherwise: O,
): Promise<T | O> {
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      work,
      new Promise<O>((resolve) => {
        timer = setTimeout(() => resolve(otherwise), Math.max(0, ms))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function startAnswer(
  scope: VoiceScope,
  input: StartInput,
  started: Record<string, unknown>,
  until: number,
): Promise<StartAnswer> {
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
    !answer.session_id &&
    routineId &&
    Date.now() + START_LOOKUP.delayMs < until &&
    attempt < START_LOOKUP.attempts;
    attempt++
  ) {
    await new Promise((resolve) => setTimeout(resolve, START_LOOKUP.delayMs))
    const sessions = await within(
      listed(scope, 20).catch(() => []),
      until - Date.now(),
      [],
    )
    const found = sessions.find((session) => session.routine_id === routineId)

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
  if (input.canShow) channel.canShow = true

  if (before && "pending" in before) return before.pending
  if (before && "done" in before) return before.done

  if (!checkRateLimit(`voice-start:${scope.tokenId}`, STARTS).allowed) {
    throw new VoiceError("paced", "That is a lot of new sessions; wait.", {
      retry_after_ms: 10 * 60_000,
    })
  }

  const pending = (async () => {
    const skills = (await readCallSkills(scope.ctx)).map(({ name }) => name)
    channel.task = { ...input, skills }
    return doStart(scope, { ...input, skills }, before)
  })()
  channel.start = { pending } satisfies Start

  try {
    const done = await pending
    channel.start = { done } satisfies Start
    channel.sessionId ??= done.session_id

    if (channel.deleted) {
      if (channel.removeLate) await removeStarted(scope, done)
      throw new VoiceError("not_found", "That voice conversation was deleted.")
    }

    return done
  } catch (error) {
    channel.start = afterFailure(error, before)
    const asked = askedRequest(error)

    if (channel.removeLate && asked) {
      await closePendingRequests(
        { id: asked, vaultId: scope.vaultId },
        "withdrawn",
      )
    }

    throw error
  }
}

/** What a start that threw leaves for the next one. */
function afterFailure(
  error: unknown,
  before: Start | undefined,
): Start | undefined {
  const code = error instanceof VoiceError ? error.code : null
  const asked = askedRequest(error)

  // Waiting on the owner is no failure: the same start looks at what came
  // of their answer first.
  if (asked) return { asked }
  if (code === "needs_owner") return undefined
  // What they allowed still runs, or it started before: never another one.
  if (code === "timeout" && before && "asked" in before) return before
  if (code === "conflict") return before

  return { failed: true }
}

// ---- Putting a session away --------------------------------------------------

export type Removal =
  | { result: "deleted" | "archived"; session_id: string }
  /** It is still there, and why. */
  | { result: "left"; session_id: string | null; error: VoiceError }
  /** PCP knows of no session behind the conversation. */
  | { result: "none"; session_id: null }

const asLeft = (error: unknown, session_id: string | null): Removal => {
  const known = asVoiceError(error)

  if (!known) console.error("[voice] putting a session away failed", error)

  return {
    result: "left",
    session_id,
    error:
      known ??
      new VoiceError("internal", "PCP could not put the session away."),
  }
}

/**
 * Deletes a session where its service can, else archives it, at the phone's
 * own levels; never a throw. Doing it twice changes nothing, so a repeat is
 * always meant, and one the owner just allowed answers with that run.
 */
export async function removeSession(
  scope: VoiceScope,
  sessionId: string,
): Promise<Removal> {
  const run = async (): Promise<Removal> => {
    const { server } = await requireProvider(scope)
    const has = REMOVAL_TOOLS.flatMap((name) =>
      server.tools.filter((tool) => tool.name === name),
    )
    const tool = has.find((each) => each.access !== "blocked") ?? has[0]

    if (!tool) {
      throw new VoiceError(
        "upstream",
        "The sessions service can neither delete nor archive a session.",
      )
    }

    const said = fromOutcome(
      await call(scope, tool.name, { session_id: sessionId }, { rerun: true }),
    ) as { archived?: unknown; deleted?: unknown }
    const deletes = tool.name === "delete_session"

    if ((deletes ? said.deleted : said.archived) === false) {
      throw new VoiceError("upstream", "The sessions service kept the session.")
    }

    return {
      result: deletes ? "deleted" : "archived",
      session_id: sessionId,
    }
  }

  try {
    return await within(
      run(),
      DELETE_SESSION_TIMEOUT_MS,
      asLeft(
        new VoiceError("timeout", "The sessions service did not answer yet."),
        sessionId,
      ),
    )
  } catch (error) {
    return asLeft(error, sessionId)
  }
}

/** The session a start came to; looked up when the start did not see it. */
async function removeStarted(
  scope: VoiceScope,
  { session_id: seen, routine_id: routine }: StartAnswer,
): Promise<Removal> {
  try {
    const id =
      seen ?? (routine && (await lookupSession(scope, routine)).session_id)

    return id
      ? await removeSession(scope, id)
      : asLeft(
          new VoiceError("not_found", "PCP does not see the session yet."),
          null,
        )
  } catch (error) {
    return asLeft(error, seen)
  }
}

/**
 * What the start of a deleted conversation came to, waited for a while: the
 * session is known by it when the phone does not name one. A start that
 * takes longer puts its session away itself.
 */
export async function settledStart(
  scope: VoiceScope,
  channel: Channel,
): Promise<StartAnswer | VoiceError | null> {
  const start = channel.start as Start | undefined

  if (!start || "failed" in start) return null
  if ("done" in start) return start.done

  const late = new VoiceError(
    "timeout",
    "The session is still starting; PCP puts it away once it has.",
  )

  if ("pending" in start) {
    const came = await within(
      start.pending.catch(() => null),
      DELETE_START_WAIT_MS,
      late,
    )
    if (came === late) channel.removeLate = true
    return came
  }

  // The owner's yes may have started it with the phone away.
  const ran = await answeredCall(
    { ...gatewayScope(scope), tokenId: channel.deviceTokenId },
    start.asked,
    DELETE_START_WAIT_MS,
  )

  if (ran === "running") {
    return new VoiceError(
      "timeout",
      "The session you allowed is still starting; delete it again in a minute.",
    )
  }

  if (!ran?.ok) return null
  const value = answerOf(ran.value) as Record<string, unknown>

  return {
    session_id: text(value.session_id, 200),
    routine_id: text(value.routine_id, 200),
    url: null,
    title: "",
    connectors: [],
    note: null,
  }
}

/** Puts away the session a phone named, else the one its start came to. */
export async function removeBehind(
  scope: VoiceScope,
  named: string | null,
  start: StartAnswer | VoiceError | null,
): Promise<Removal> {
  if (named) return removeSession(scope, named)
  if (start instanceof VoiceError) return asLeft(start, null)
  if (start && (start.session_id || start.routine_id)) {
    return removeStarted(scope, start)
  }

  return { result: "none", session_id: null }
}

/** Forgets the owner's answers to this session that wait for a yes. */
export function forgetAnswers(vaultId: string, sessionId: string): void {
  for (const key of PENDING.keys()) {
    const [vault, , , session] = key.split("\n")
    if (vault === vaultId && session === sessionId) PENDING.delete(key)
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

/** Its status, and to its call whether its context was compacted since. */
async function statusOf(
  scope: VoiceScope,
  sessionId: string,
  events: number,
): Promise<Status> {
  const calls = channelsOf(scope.vaultId).filter(
    (channel) =>
      channel.deviceTokenId === scope.tokenId &&
      channel.sessionId === sessionId,
  )
  for (const channel of calls) channel.statusReadAt = Date.now()

  const status = await read<Status>(scope, "session_status", {
    session_id: sessionId,
    events,
    messages: events > 1 ? 3 : 0,
  })
  const last = compactionIn(status)

  for (const channel of calls) {
    if (last === undefined) {
      // A service that does not say is not asked again for this call.
      channel.statusReadAt = Number.POSITIVE_INFINITY
    } else if (last) {
      await noticeCompaction(scope.ctx, channel, sessionId, last)
    }
  }

  return status
}

/**
 * As a turn arrives: whether its session's context was compacted since, so
 * that the rules go with this turn. Asked only where the phone's level
 * allows it outright (never a request to the owner for it) and nothing read
 * the status lately. A turn that a held call takes does not wait for it: the
 * rules then go with the next answer. It never fails the turn.
 */
export async function checkCompaction(
  scope: VoiceScope,
  channel: Channel,
  body: Pick<TurnBody, "session_id" | "lang" | "handled_locally">,
): Promise<void> {
  noteTurnOf(channel, body)
  const { sessionId } = channel

  if (!sessionId || body.handled_locally || channel.call === "ended") {
    return
  }

  if (
    !channel.statusCheck &&
    Date.now() - channel.statusReadAt >= COMPACTION_CHECK_EVERY_MS
  ) {
    channel.statusReadAt = Date.now()
    const look = lookForCompaction(scope, sessionId).catch(() => undefined)
    const check = within(look, COMPACTION_CHECK_WAIT_MS, undefined).then(() => {
      channel.statusCheck = null
    })
    channel.statusCheck = check
  }

  if (!channel.held) await channel.statusCheck
}

async function lookForCompaction(
  scope: VoiceScope,
  sessionId: string,
): Promise<void> {
  const { server } = await requireProvider(scope)
  const tool = server.tools.find((one) => one.name === "session_status")

  if (tool?.access === "allowed" && !tool.grouping) {
    await statusOf(scope, sessionId, 1)
  }
}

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
 * An answer the owner was asked about: its arguments, so the same request
 * posted again makes the same call whatever the session shows by then, and
 * PCP's request, so one their yes ran is not made again. Bounded, in memory.
 */
const PENDING = new Map<
  string,
  { args: Record<string, unknown>; request: string | null }
>()
const MAX_PENDING = 50
/** How long a repeat waits for what the owner just allowed. */
const ALLOWED_RUN_WAIT_MS = 20_000

async function answerCall(
  scope: VoiceScope,
  key: string,
  tool: string,
  args: () => Promise<Record<string, unknown>>,
): Promise<void> {
  const full = `${scope.vaultId}\n${scope.tokenId}\n${key}`
  const waiting = PENDING.get(full)
  const sent = waiting?.args ?? (await args())

  try {
    if (
      !waiting?.request ||
      !(await allowedRun(scope, waiting.request, ALLOWED_RUN_WAIT_MS))
    ) {
      await callOnce(scope, tool, sent)
    }
    PENDING.delete(full)
  } catch (error) {
    if (error instanceof VoiceError && error.code === "needs_owner") {
      PENDING.set(full, { args: sent, request: askedRequest(error) })
      for (const old of PENDING.keys()) {
        if (PENDING.size <= MAX_PENDING) break
        PENDING.delete(old)
      }
    } else if (!["conflict", "timeout"].includes((error as VoiceError).code)) {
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
 * answered with an error is tried again (callOnce).
 */
export async function sendTurn(
  scope: VoiceScope,
  sessionId: string,
  message: string,
): Promise<void> {
  await callOnce(scope, "send_message", { session_id: sessionId, message })
}
