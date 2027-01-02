import { checkRateLimit } from "@kaperkunde/security"

import { BACKGROUND_TOOL } from "../constants"
import { keyedHash, sha256Hex } from "../crypto"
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
import { serviceBehind } from "../services/services"
import {
  readSignin,
  signinPageUrl,
  signinTarget,
  statusReadable,
} from "../services/signin"
import { inputSchemasOf } from "../tool-rows"
import { permissionLinkIn } from "../tools/serve"
import { signinCaller } from "../upstream"
import { readCallSkills } from "./call-skills"
import {
  type Channel,
  channelsOf,
  deviceChannel,
  type Leg,
  moveCall,
  notePage,
  noteTurnOf,
  type SessionRef,
} from "./channel"
import { readChatGateways } from "./chat-config"
import { chatTarget } from "./chat-target"
import { compactionIn, noticeCompaction } from "./compaction"
import type { VoiceScope } from "./device-token"
import { asVoiceError, fromOutcome, VoiceError } from "./errors"
import { voiceIdFrom } from "./ids"
import {
  COMPACTION_CHECK_EVERY_MS,
  COMPACTION_CHECK_WAIT_MS,
  DELETE_SESSION_TIMEOUT_MS,
  DELETE_START_WAIT_MS,
  LIST_SESSIONS_TIMEOUT_MS,
  MAX_APPROVAL_LABEL_CHARS,
  MAX_LISTED_ENVIRONMENTS,
  REFUSED_LOOK_WAIT_MS,
  START_LOOK_TIMEOUT_MS,
  START_SESSION_TIMEOUT_MS,
} from "./limits"
import { pcpReach, pcpReachNote, requirePcpReach } from "./pcp-reach"
import {
  type EnvironmentAsk,
  environmentFit,
  type EnvironmentFit,
  environmentName,
  MADE_ENVIRONMENT,
  takesStart,
} from "./session-environment"
import { sessionTask, type SessionTaskInput } from "./session-task"
import { cleanSpoken } from "./turn-text"
import type { TurnBody } from "./turns"

/**
 * The sessions facade (contract 6): the phone starts, reads and answers
 * coding sessions through the sessions services among the servers its token
 * reaches: Claude Code's, or any other with the same tools (the Agent
 * Sessions protocol, `@kaperkunde/agent-sessions`). It names one by the
 * server's id (`provider`); without it, it is the first (session-providers.ts
 * lists them all). Every call runs as the phone's token through
 * callAsToken: its levels, the validator, pacing, the request log, and a
 * level that asks answers needs_owner. What a session wrote is untrusted
 * text, shown as it is and never followed.
 */

/** A server with these runs sessions, whoever made it. */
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

/**
 * Asked for with the rest, and not part of "ready" either: where the level
 * asks, the owner is asked as they rename.
 */
const RENAME_TOOL = "rename_session"

/** What a session may be started with, asked for with the rest as well. */
const CHOICE_TOOLS = ["list_models", "list_environments"]

export const accessLabel = (server: string): string =>
  `Let this phone use ${server}`.slice(0, MAX_APPROVAL_LABEL_CHARS)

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
  /** The server that runs it. */
  provider: string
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
export async function reached(scope: VoiceScope): Promise<GatewayServer[]> {
  const gateway = gatewayScope(scope)
  const servers = await ensureCatalogue(
    gateway,
    await loadGatewayServers(gateway),
  )
  await loadResourceLimits()

  return servers.filter((server) => server.kind !== "device")
}

/** Every server that runs sessions. */
export const providersAmong = (servers: GatewayServer[]): GatewayServer[] =>
  servers.filter((server) =>
    PROVIDER_TOOLS.every((name) =>
      server.tools.some((tool) => tool.name === name),
    ),
  )

/** The one that is meant where the phone names none. */
export function defaultProvider(servers: GatewayServer[]) {
  const candidates = providersAmong(servers)
  const usable = (server: GatewayServer) =>
    server.tools.some(
      (tool) => tool.name === "start_session" && tool.access !== "blocked",
    )

  return candidates.find(usable) ?? candidates[0] ?? null
}

export async function setupFor(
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
export async function sessionsSetup(
  scope: VoiceScope,
  provider: string | null = null,
): Promise<SessionsSetup> {
  return setupFor(
    scope,
    provider === null
      ? defaultProvider(await reached(scope))
      : (await requireProvider(scope, provider)).server,
  )
}

/** The server of that id, else the default one. */
export async function requireProvider(
  scope: VoiceScope,
  id: string | null = null,
) {
  const servers = await reached(scope)
  const server =
    id === null
      ? defaultProvider(servers)
      : providersAmong(servers).find((each) => each.id === id)

  if (!server) {
    throw id === null
      ? new VoiceError("setup_required", "No sessions service is set up.", {
          setup: await setupFor(scope, null),
        })
      : new VoiceError(
          "not_found",
          "This phone reaches no such sessions service.",
        )
  }

  return { servers, server }
}

/** Whether the phone may run a tool with no request to the owner. */
export const runsFreely = (server: GatewayServer, name: string): boolean =>
  server.tools.some(
    (tool) => tool.name === name && tool.access === "allowed" && !tool.grouping,
  )

/** Whether its sessions can be renamed from the phone, asked about or not. */
export const renames = (server: GatewayServer): boolean =>
  server.tools.some(
    (tool) => tool.name === RENAME_TOOL && tool.access !== "blocked",
  )

export const has = (server: GatewayServer, name: string): boolean =>
  server.tools.some((tool) => tool.name === name)

/** The server of a session on one of this phone's calls, where PCP knows. */
const providerOf = (scope: VoiceScope, sessionId: string): string | null =>
  channelsOf(scope.vaultId).find(
    (channel) =>
      channel.deviceTokenId === scope.tokenId &&
      channel.sessionId === sessionId,
  )?.provider ?? null

/**
 * What decides whether the phone can use sessions, as one value to compare:
 * the servers there are and the levels that apply to its tools. The stream
 * looks at it, so a phone that was told to set something up hears that the
 * owner did (`config_changed`, "sessions").
 */
export async function sessionsAccessMark({
  ctx,
  vaultId,
  tokenId,
}: Pick<VoiceScope, "ctx" | "vaultId" | "tokenId">): Promise<string> {
  const level = { serverId: true, toolName: true, access: true } as const
  const [servers, own, shared, services, chats] = await Promise.all([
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
    // A service given access to PCP, or it taken away (pcp-reach.ts).
    db().serviceSpec.findMany({
      where: { server: { vaultId } },
      select: { serverId: true, env: true },
      orderBy: { serverId: "asc" },
    }),
    readChatGateways(ctx).then((gateways) =>
      Promise.all(
        gateways.map(async (gateway) => [
          gateway,
          (await chatTarget(ctx, gateway)).problem,
        ]),
      ),
    ),
  ])

  return sha256Hex(JSON.stringify([servers, own, shared, services, chats]))
}

/**
 * A request for the access of 6.1, for the phone's own token. Moving work to
 * the background starts at allowed on a phone; it is named here for one
 * whose owner set another level.
 */
export async function requestAccess(
  scope: VoiceScope,
  provider: string | null = null,
) {
  const { server } = await requireProvider(scope, provider)
  const levels = [
    ...[
      ...ALLOWED_TOOLS,
      ...REMOVAL_TOOLS,
      RENAME_TOOL,
      ...CHOICE_TOOLS,
      BACKGROUND_TOOL,
    ].map((tool) => ({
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

  return {
    request_id: link.request,
    url: link.url,
    label: accessLabel(server.name),
  }
}

/** One call of a sessions service's, as the phone's token. */
async function call(
  scope: VoiceScope,
  provider: string | null,
  tool: string,
  args: Record<string, unknown>,
  options: { rerun?: boolean } = {},
) {
  const { servers, server } = await requireProvider(scope, provider)

  return callAsToken(gatewayScope(scope), servers, {
    serverId: server.id,
    tool,
    arguments: args,
    ...options,
  })
}

export async function read<T>(
  scope: VoiceScope,
  provider: string | null,
  tool: string,
  args: Record<string, unknown>,
): Promise<T> {
  return fromOutcome(await call(scope, provider, tool, args)) as T
}

/**
 * A call that changes something, made once: the same one again is not run
 * again. `done` false says that it ran before, so its answer is not at hand
 * (the duplicate guard says which in its own words, calls/guard.ts). One
 * that may have gone through counts as done, one that only waits for the
 * owner or still runs is a conflict, and one the service answered with an
 * error is tried again.
 */
export async function callOnce(
  scope: VoiceScope,
  provider: string | null,
  tool: string,
  args: Record<string, unknown>,
  { rerun = false }: { rerun?: boolean } = {},
): Promise<{ done: true; value: object } | { done: false }> {
  let outcome = await call(scope, provider, tool, args, { rerun })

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

    outcome = await call(scope, provider, tool, args, { rerun: true })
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
export const askedRequest = (error: unknown): string | null =>
  error instanceof VoiceError && error.code === "needs_owner"
    ? ((error.extra as { request_id?: string | null }).request_id ?? null)
    : null

// ---- Repositories, starting, looking up --------------------------------------

export type ListedSession = {
  id?: string
  title?: string
  status?: string
  updated_at?: string | null
  repo?: string | null
  repos?: string[]
  /** What it was started through, under its old name and its new one. */
  routine_id?: string | null
  launch_id?: string | null
  url?: string | null
}

async function listed(
  scope: VoiceScope,
  provider: string | null,
  limit: number,
) {
  const { sessions } = await read<{ sessions?: ListedSession[] }>(
    scope,
    provider,
    "list_sessions",
    { limit },
  )

  return sessions ?? []
}

const launchOf = (session: ListedSession) =>
  session.launch_id ?? session.routine_id

export async function recentRepos(
  scope: VoiceScope,
  provider: string | null = null,
) {
  const last = new Map<string, string>()

  for (const session of await listed(scope, provider, 100)) {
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
  /** Null: a session without one, where the service can start that. */
  repo: string | null
  branch: string | null
  title: string | null
  /** Null and left out: the default one, as every app before could. */
  provider?: string | null
  /** What the service offers (session-providers.ts), its own choice if null. */
  model?: string | null
  environmentId?: string | null
  /**
   * The phone's id for a switch to a new session during the call: the same
   * one again is the same start. Without it the start is the call's first.
   */
  switchId?: string | null
}

/** How far a start is with the environment it runs in. */
type Setup = {
  /** The owner is asked about making it, and not yet about the start. */
  making: boolean
  /** The one the start names though the phone chose none, or null. */
  environment: string | null
}

type Start =
  | { pending: Promise<StartAnswer> }
  /** `speakerId`: the voice id that session speaks with. */
  | { done: StartAnswer; speakerId: string }
  /** It waits for the owner's answer to this request. */
  | ({ asked: string; provider: string } & Setup)
  /** The last try failed in the service: the next one is meant. */
  | { failed: true }

export const text = (value: unknown, max = 500) =>
  typeof value === "string" ? cleanSpoken(value).slice(0, max) : null

type InputSchema = {
  properties?: Record<
    string,
    { const?: unknown; enum?: unknown[]; default?: unknown; maxItems?: number }
  >
  required?: unknown
  additionalProperties?: unknown
}

async function inputSchemaOf(
  scope: VoiceScope,
  server: GatewayServer,
  tool: string,
): Promise<InputSchema> {
  const { id } = server.tools.find((each) => each.name === tool)!

  return JSON.parse(
    (await inputSchemasOf(scope.ctx, [id])).get(id) ?? "{}",
  ) as InputSchema
}

/** What a service's start_session takes beyond the core, and must have. */
export async function startTakes(
  scope: VoiceScope,
  server: GatewayServer,
): Promise<{
  connectors: boolean
  model: boolean
  environment: boolean
  /** It starts no session without a repository. */
  needsRepo: boolean
  /** The branch a start without one is on, where the service says. */
  defaultBranch: string | null
}> {
  const schema = await inputSchemaOf(scope, server, "start_session")
  const { connectors, model, environment_id, branch } = schema.properties ?? {}

  return {
    // One that gives a session none takes only false here, or no such thing.
    connectors: connectors
      ? connectors.const !== false && (connectors.enum?.includes(true) ?? true)
      : schema.additionalProperties !== false,
    model: model !== undefined,
    environment: environment_id !== undefined,
    needsRepo:
      Array.isArray(schema.required) && schema.required.includes("repo"),
    defaultBranch: typeof branch?.default === "string" ? branch.default : null,
  }
}

/** Why this service starts no session without a repository, or null. */
export const repoRefusal = (
  server: GatewayServer,
  repo: string | null,
  { needsRepo }: { needsRepo: boolean },
): string | null =>
  repo === null && needsRepo
    ? `${server.name} starts a session only on a repository: choose one.`
    : null

/** A branch is one of a repository: without that, PCP refuses it. */
export function requireRepoOfBranch({
  repo,
  branch,
}: {
  repo: string | null
  branch: string | null
}): void {
  if (repo === null && branch) {
    throw new VoiceError(
      "validation",
      "A branch needs its repository: choose one, or leave the branch out.",
      { field: "branch" },
    )
  }
}

export type Left = { code: VoiceError["code"]; message: string } & Record<
  string,
  unknown
>

/** A reading tool's answer, or why there is none; never a throw or a request. */
export async function look<T>(
  scope: VoiceScope,
  server: GatewayServer,
  tool: string,
  args: Record<string, unknown>,
  waitMs = LIST_SESSIONS_TIMEOUT_MS,
): Promise<{ value: T } | { left: Left }> {
  try {
    if (!runsFreely(server, tool)) {
      throw new VoiceError(
        "setup_required",
        `This phone may not use ${tool} of ${server.name} without asking.`,
        { setup: await setupFor(scope, server) },
      )
    }

    const value = await within(
      read<T>(scope, server.id, tool, args),
      waitMs,
      null,
    )

    if (value === null) {
      throw new VoiceError("timeout", `${server.name} did not answer yet.`)
    }

    return { value }
  } catch (error) {
    const known = asVoiceError(error)
    if (!known) console.error(`[voice] ${tool} failed`, error)
    const { code, message, extra } =
      known ?? new VoiceError("internal", "PCP could not read this.")

    return { left: { ...extra, code, message } }
  }
}

/** What a service says of an environment for a start; it changes nothing. */
export async function environmentAt(
  scope: VoiceScope,
  server: GatewayServer,
  ask: EnvironmentAsk,
  waitMs: number,
): Promise<{ fit: EnvironmentFit; left: Left | null }> {
  // Without a repository there is none to fit: the service has its own.
  if (
    (ask.repo === null && ask.environmentId === null) ||
    !(await startTakes(scope, server)).environment
  ) {
    return {
      fit: { state: "ready", environment: null, named: false },
      left: null,
    }
  }

  if (!has(server, "list_environments")) {
    return { fit: { state: "unknown" }, left: null }
  }

  const { properties } = await inputSchemaOf(scope, server, "list_environments")
  const limited = properties?.limit !== undefined
  const seen = await look<unknown>(
    scope,
    server,
    "list_environments",
    limited ? { limit: MAX_LISTED_ENVIRONMENTS } : {},
    waitMs,
  )

  if ("left" in seen) return { fit: { state: "unknown" }, left: seen.left }

  return { fit: environmentFit(seen.value, ask), left: null }
}

export type EnvironmentToMake = {
  name: string
  repos: string[]
  default_hosts: boolean
  allowed_hosts: string[]
}

/**
 * What PCP asks the service's own create_environment for, as the owner reads
 * it in the request; null where the service makes none that holds a
 * repository. It takes no branch: one it makes is on the repository's default,
 * so only a start that names no branch has one made. Its network is always
 * said: the service's default hosts and no other.
 */
export async function environmentToMake(
  scope: VoiceScope,
  server: GatewayServer,
  repo: string | null,
): Promise<EnvironmentToMake | null> {
  const tool = server.tools.find(({ name }) => name === "create_environment")
  if (repo === null || !tool || tool.access === "blocked") return null

  const { properties } = await inputSchemaOf(scope, server, tool.name)
  const { name, repos, default_hosts, allowed_hosts } = properties ?? {}

  return name && repos && repos.maxItems !== 0 && default_hosts && allowed_hosts
    ? {
        name: environmentName(repo),
        repos: [repo],
        default_hosts: true,
        allowed_hosts: [],
      }
    : null
}

/**
 * Has the service make an environment, at the phone's own level for its tool:
 * one that asks is a request to the owner. Asking twice makes one, so a repeat
 * is always meant; what came of the owner's yes (`asked`) is taken first, so
 * that a failure is told and not asked about again.
 */
async function makeEnvironment(
  scope: VoiceScope,
  server: GatewayServer,
  make: EnvironmentToMake,
  ask: EnvironmentAsk,
  asked: string | null,
): Promise<{ environment: string | null; note: string | null }> {
  const answer =
    (asked && (await allowedRun(scope, asked, START_SESSION_TIMEOUT_MS))) ||
    fromOutcome(
      await call(scope, server.id, "create_environment", make, { rerun: true }),
    )
  const made = MADE_ENVIRONMENT.safeParse(answer)

  if (!made.success) {
    throw new VoiceError(
      "upstream",
      `${server.name} did not say which environment it made.`,
    )
  }

  const { environment, note } = made.data

  // One of that name that was there, or a service that made something else.
  if (takesStart(environment, ask) === "no") {
    throw blockedBy(
      await environmentBlocker(scope, server, ask, {
        state: "blocked",
        code: "environment_mismatch",
        environments: [],
      }),
    )
  }

  return {
    environment:
      environment.automatic === "match" || environment.automatic === "fallback"
        ? null
        : environment.id,
    note: text(note),
  }
}

/** A start with no environment for it, in words, and where to mend it. */
export async function environmentBlocker(
  scope: VoiceScope,
  server: GatewayServer,
  { repo, branch }: EnvironmentAsk,
  { code, environments }: Extract<EnvironmentFit, { state: "blocked" }>,
) {
  const where =
    repo === null
      ? "a session without a repository"
      : branch
        ? `${repo} on ${branch}`
        : repo
  const service = await serviceBehind(scope.ctx, server.id)

  return {
    code,
    message: {
      no_environment: `${server.name} has no environment for ${where}, and ${
        code === "no_environment" &&
        (await environmentToMake(scope, server, repo))
          ? "PCP can have one made on the repository's default branch only: leave the branch out for that, or add one for this branch"
          : "PCP cannot make one there. Add it"
      } to ${server.name}, then try again.`,
      choose_environment:
        environments.length === 1
          ? `${server.name} uses its environment for ${where} only when it is chosen: choose it.`
          : `${server.name} has more than one environment for ${where}: choose one.`,
      environment_gone: `${server.name} no longer has the chosen environment.`,
      environment_mismatch: `The chosen environment of ${server.name} is not for ${where}.`,
    }[code],
    url: `${base(scope)}/servers/${service?.server.id ?? server.id}`,
    label: "Open it in PCP",
    environments,
  }
}

const blockedBy = (
  blocker: Awaited<ReturnType<typeof environmentBlocker>>,
): VoiceError =>
  new VoiceError("needs_owner", blocker.message, {
    url: blocker.url,
    label: blocker.label,
    request_id: null,
    kind: "setup",
    blocker,
  })

/**
 * The environment a start names though the phone chose none, and the one to
 * have made first. Refuses a start the service would refuse, before anything
 * is sent: as what the owner has to mend, never as a failed start, so a start
 * made before PCP restarted stays guarded. A start names an environment only
 * where the service would not come to it by itself, and always the same one,
 * so the same start stays the same call.
 */
async function requireEnvironment(
  scope: VoiceScope,
  server: GatewayServer,
  input: StartInput,
  /** The owner was asked about making one for this start. */
  making: boolean,
): Promise<{
  ask: EnvironmentAsk
  environment: string | null
  make: EnvironmentToMake | null
}> {
  const { environment, defaultBranch } = await startTakes(scope, server)
  const ask = {
    repo: input.repo,
    branch: input.branch ?? (input.repo === null ? null : defaultBranch),
    environmentId: input.environmentId ?? null,
  }
  const none = { ask, environment: null, make: null }

  if (!environment || !runsFreely(server, "list_environments")) return none

  const { fit } = await environmentAt(scope, server, ask, START_LOOK_TIMEOUT_MS)

  if (fit.state === "ready") {
    return { ...none, environment: fit.named ? fit.environment!.id : null }
  }

  const missing = fit.state === "blocked" && fit.code === "no_environment"

  // A list that cannot be read now does not take back what was asked for.
  if (
    !input.branch &&
    !input.environmentId &&
    (missing || (making && fit.state === "unknown"))
  ) {
    const make = await environmentToMake(scope, server, input.repo)
    if (make) return { ...none, make }
  }

  if (fit.state === "blocked") {
    throw blockedBy(await environmentBlocker(scope, server, ask, fit))
  }

  return none
}

async function doStart(
  scope: VoiceScope,
  input: StartInput,
  server: GatewayServer,
  before: Start | undefined,
): Promise<StartAnswer> {
  // One deadline for the start and the looks for its id. The start itself is
  // never given up here: it ends at its server's own time limit (gate/), and
  // a repeat meanwhile waits for it.
  const until = Date.now() + START_SESSION_TIMEOUT_MS
  // At the server they were asked about, whichever the phone names now.
  let provider = server.id
  let started: object | null = null

  if (before && "asked" in before) {
    started = await allowedRun(scope, before.asked, START_SESSION_TIMEOUT_MS)
    if (started) provider = before.provider
  }

  if (!started) {
    const takes = await startTakes(scope, server)
    const noRepo = repoRefusal(server, input.repo, takes)

    if (noRepo) throw new VoiceError("validation", noRepo, { field: "repo" })
    requireRepoOfBranch(input)

    if (
      (input.model && !takes.model) ||
      (input.environmentId && !takes.environment)
    ) {
      throw new VoiceError(
        "validation",
        `${server.name} offers no choice of ${input.model && !takes.model ? "model" : "environment"}.`,
      )
    }

    const once = await callOnce(
      scope,
      server.id,
      "start_session",
      {
        // Left out, never null: that is how a service takes a start without.
        ...(input.repo === null ? {} : { repo: input.repo }),
        task: sessionTask(input),
        ...(input.branch ? { branch: input.branch } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.environmentId ? { environment_id: input.environmentId } : {}),
        ...(takes.connectors ? { connectors: true } : {}),
      },
      { rerun: before !== undefined && "failed" in before },
    )

    if (!once.done) {
      // Before PCP restarted: another start would be a second session.
      throw new VoiceError("conflict", "This call's session started already.")
    }

    started = once.value
  }

  return startAnswer(
    scope,
    input,
    provider,
    started as Record<string, unknown>,
    until,
  )
}

/** What `work` came to, or `otherwise` once `ms` passed. */
export async function within<T, O>(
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
  provider: string,
  started: Record<string, unknown>,
  until: number,
): Promise<StartAnswer> {
  const routineId = text(started.launch_id ?? started.routine_id, 200)
  const answer: StartAnswer = {
    provider,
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
      listed(scope, provider, 20).catch(() => []),
      until - Date.now(),
      [],
    )
    const found = sessions.find((session) => launchOf(session) === routineId)

    if (found?.id) {
      answer.session_id = found.id
      answer.url ??= found.url ?? null
    }
  }

  return answer
}

/**
 * The way to the session a call goes to next: the one kept for the same ask,
 * else a new one, in place of one that waits for the owner and is not wanted
 * any more. One that is on its way is never given up.
 */
export async function legFor(
  scope: VoiceScope,
  channel: Channel,
  key: string,
  make: () => Omit<Leg, "key" | "busy" | "asked">,
): Promise<Leg> {
  const { next } = channel
  if (next?.key === key) return next

  if (next?.busy) {
    throw new VoiceError(
      "conflict",
      "The call is going to another session already; wait for that.",
    )
  }

  const leg = { ...make(), key, busy: false, asked: null }
  channel.next = leg

  if (next?.asked) {
    await closePendingRequests(
      { id: next.asked, vaultId: scope.vaultId },
      "withdrawn",
    )
  }

  return leg
}

/** Goes there: `work` tells the session, and the call is at it from then on. */
export async function goTo<T>(
  channel: Channel,
  leg: Leg,
  work: () => Promise<T>,
  sessionOf: (done: T) => string | null,
): Promise<T> {
  leg.busy = true

  try {
    const done = await work()
    leg.sessionId = sessionOf(done)
    if (!channel.deleted) moveCall(channel, leg)
    channel.next = null
    return done
  } catch (error) {
    leg.asked = askedRequest(error)
    // It spoke already: the call is there, whatever became of the message.
    if (leg.sessionId && leg.sessionId === channel.sessionId) {
      channel.next = null
    }
    throw error
  } finally {
    leg.busy = false
  }
}

/**
 * Starts a session for the call, once per voice id of this phone, and once
 * more per switch it names: a repeat while it is under way waits for it, one
 * after it gets the same session, and a failed one clears the way (contract
 * 6.4). Kept with the channel. The call goes to a session that a switch
 * started once it is there; the one before stays on it until then.
 */
export async function startSession(
  scope: VoiceScope,
  input: StartInput & { wantsHandover?: boolean },
): Promise<StartAnswer> {
  const channel = deviceChannel(scope.vaultId, scope.tokenId, input.voiceId)
  const key = input.switchId ?? ""
  const before = channel.starts.get(key) as Start | undefined
  if (input.canShow) channel.canShow = true

  if (before && "pending" in before) return before.pending
  if (before && "done" in before) return before.done

  if (!checkRateLimit(`voice-start:${scope.tokenId}`, STARTS).allowed) {
    throw new VoiceError("paced", "That is a lot of new sessions; wait.", {
      retry_after_ms: 10 * 60_000,
    })
  }

  let speakerId = input.voiceId
  const asked = before && "asked" in before ? before : null
  // One that only waits for its environment has sent no start yet.
  const sent = asked?.making ? undefined : before
  const setup: Setup = {
    making: false,
    environment: asked?.environment ?? null,
  }
  const pending = (async () => {
    const { server } = await requireProvider(scope, input.provider)
    const { connectors } = await startTakes(scope, server)
    const reach = await pcpReach(scope, server, connectors)
    // One the owner already allowed may have started: it is looked at first.
    let needed: Awaited<ReturnType<typeof requireEnvironment>> | null = null
    const making = asked?.making === true && asked.provider === server.id
    if (!asked || asked.making) {
      requirePcpReach(server.name, reach)
      needed = await requireEnvironment(scope, server, input, making)
      setup.environment = needed.environment
    }
    const skills = (await readCallSkills(scope.ctx)).map(({ name }) => name)
    const leg = await legFor(
      scope,
      channel,
      `start\n${server.id}\n${key}`,
      () => ({
        // The same for a start made again, at another server or after PCP
        // restarted: what the owner allowed may be under way with it.
        speakerId: input.switchId
          ? voiceIdFrom(
              keyedHash(
                scope.ctx.dek,
                "pcp voice switch",
                `${input.voiceId}\n${input.switchId}`,
              ),
            )
          : input.voiceId,
        provider: server.id,
        sessionId: null,
        guest: false,
        handover: input.wantsHandover ? channel.said : [],
        task: null,
      }),
    )
    speakerId = leg.speakerId
    leg.task = {
      ...input,
      skills,
      voiceId: leg.speakerId,
      handover: leg.handover,
    }
    if (leg.speakerId === channel.speakerId) channel.task = leg.task

    return goTo(
      channel,
      leg,
      async () => {
        let madeNote: string | null = null

        if (needed?.make) {
          setup.making = true
          const made = await makeEnvironment(
            scope,
            server,
            needed.make,
            needed.ask,
            making ? asked!.asked : null,
          )
          setup.making = false
          setup.environment = made.environment
          madeNote = made.note

          // It took a while: nothing is started for a call that is gone.
          if (channel.deleted) {
            throw new VoiceError(
              "not_found",
              "That voice conversation was deleted.",
            )
          }
        }

        const done = await doStart(
          scope,
          {
            ...input,
            ...leg.task,
            environmentId: input.environmentId || setup.environment,
          },
          server,
          sent,
        )
        const notes = [
          madeNote,
          done.note,
          done.provider === server.id ? pcpReachNote(server.name, reach) : null,
        ].filter(Boolean)

        return { ...done, note: notes.length > 0 ? notes.join(" ") : null }
      },
      (done) => {
        leg.provider = done.provider
        return done.session_id
      },
    )
  })()
  channel.starts.set(key, { pending } satisfies Start)

  try {
    const done = await pending
    channel.starts.set(key, { done, speakerId } satisfies Start)
    notePage(channel, done.session_id, done.url)

    if (channel.deleted) {
      if (channel.removeLate) await removeStarted(scope, done)
      throw new VoiceError("not_found", "That voice conversation was deleted.")
    }

    return done
  } catch (error) {
    const after = afterFailure(
      error,
      channel.next?.provider ?? null,
      before,
      setup,
    )
    if (after) channel.starts.set(key, after)
    else channel.starts.delete(key)
    const request = askedRequest(error)

    if (channel.removeLate && request) {
      await closePendingRequests(
        { id: request, vaultId: scope.vaultId },
        "withdrawn",
      )
    }

    throw error
  }
}

/** What a start that threw leaves for the next one. */
function afterFailure(
  error: unknown,
  provider: string | null,
  before: Start | undefined,
  setup: Setup,
): Start | undefined {
  const code = error instanceof VoiceError ? error.code : null
  const asked = askedRequest(error)

  // Waiting on the owner is no failure: the same start looks at what came
  // of their answer first.
  if (asked && provider) return { asked, provider, ...setup }
  if (code === "needs_owner") return undefined
  // PCP refused a field itself and sent nothing: what was before still holds.
  if (error instanceof VoiceError && code === "validation") {
    if ("field" in error.extra) return before
  }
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
  /** It was there before the call: not the conversation's to put away. */
  | { result: "kept"; session_id: string }
  /** PCP knows of no session behind the conversation. */
  | { result: "none"; session_id: null }

export const asLeft = (error: unknown, session_id: string | null): Removal => {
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
 * Sessions whose host refused to delete them, until they are archived: a
 * repeat goes on with archiving, where the owner may have been asked about
 * both and would else be asked about deleting again. Bounded, in memory.
 */
const UNDELETABLE = new Set<string>()
const MAX_UNDELETABLE = 50

/**
 * Deletes a session where its service can, else archives it, at the phone's
 * own levels; never a throw. Doing it twice changes nothing, so a repeat is
 * always meant, and one the owner just allowed answers with that run. One
 * that its host will not delete is archived instead; one that is still at
 * work is left as it is, never interrupted or archived, with a code that the
 * app tries again on. Only the service's own `true` counts as deleted or
 * archived, and only its own `false` with `not_supported` leads on to
 * archiving: an answer that says neither leaves the session where it is.
 */
export async function removeSession(
  scope: VoiceScope,
  { sessionId, provider }: SessionRef,
): Promise<Removal> {
  const run = async (): Promise<Removal> => {
    const { server } = await requireProvider(scope, provider)
    const named = (name: string) =>
      server.tools.find((tool) => tool.name === name)
    const put = async (tool: string) =>
      fromOutcome(
        await call(
          scope,
          server.id,
          tool,
          { session_id: sessionId },
          { rerun: true },
        ),
      ) as { archived?: unknown; deleted?: unknown; reason?: unknown }
    const kept = () =>
      new VoiceError("upstream", "The sessions service kept the session.")
    const unclear = (done: "deleted" | "archived") =>
      new VoiceError(
        "upstream",
        `The sessions service did not say whether it ${done} the session.`,
      )

    const deletes = named("delete_session")
    const archives = named("archive_session")
    const key = `${scope.vaultId}\n${server.id}\n${sessionId}`

    if (!deletes && !archives) {
      throw new VoiceError(
        "upstream",
        "The sessions service can neither delete nor archive a session.",
      )
    }

    if (
      deletes &&
      !(archives && UNDELETABLE.has(key)) &&
      (deletes.access !== "blocked" ||
        !archives ||
        archives.access === "blocked")
    ) {
      const { deleted, reason } = await put(deletes.name)

      if (deleted === true) {
        return { result: "deleted", session_id: sessionId }
      }
      if (deleted !== false) throw unclear("deleted")
      if (reason === "running") {
        throw new VoiceError(
          "conflict",
          "The session is still running, so it was not deleted. Delete it again once it is done.",
        )
      }
      if (reason !== "not_supported") throw kept()
      if (!archives) {
        // Not a code the app tries again on: the answer stays the same.
        throw new VoiceError(
          "forbidden",
          "The session's host cannot delete it, and the sessions service cannot archive it.",
        )
      }

      for (const old of UNDELETABLE) {
        if (UNDELETABLE.size < MAX_UNDELETABLE) break
        UNDELETABLE.delete(old)
      }
      UNDELETABLE.add(key)
    }

    const { archived } = await put(archives!.name)

    if (archived === false) throw kept()
    if (archived !== true) throw unclear("archived")
    UNDELETABLE.delete(key)

    return { result: "archived", session_id: sessionId }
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
async function sessionStarted(
  scope: VoiceScope,
  { provider, session_id: seen, routine_id: routine }: StartAnswer,
): Promise<SessionRef> {
  const sessionId =
    seen ??
    (routine && (await lookupSession(scope, routine, provider)).session_id)

  if (!sessionId) {
    throw new VoiceError("not_found", "PCP does not see the session yet.")
  }

  return { sessionId, provider }
}

async function removeStarted(
  scope: VoiceScope,
  started: StartAnswer,
): Promise<Removal> {
  try {
    return await removeSession(scope, await sessionStarted(scope, started))
  } catch (error) {
    return asLeft(error, started.session_id)
  }
}

/**
 * The sessions a deleted conversation started, waited for a while: they are
 * known by it when the phone does not name them. A start that takes longer
 * puts its session away itself. An error is one that PCP could not get at.
 */
export function startedSessions(
  scope: VoiceScope,
  channel: Channel,
): Promise<Array<SessionRef | VoiceError>> {
  return Promise.all(
    [...channel.starts.values()].map(async (start) => {
      try {
        const came = await settledStart(scope, channel, start as Start)
        if (came === null || came instanceof VoiceError) return came
        if (!came.session_id && !came.routine_id) return null
        return await sessionStarted(scope, came)
      } catch (error) {
        const known = asVoiceError(error)
        if (!known) throw error
        return known
      }
    }),
  ).then((all) => all.filter((each) => each !== null))
}

async function settledStart(
  scope: VoiceScope,
  channel: Channel,
  start: Start,
): Promise<StartAnswer | VoiceError | null> {
  if ("failed" in start) return null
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
    provider: start.provider,
    session_id: text(value.session_id, 200),
    routine_id: text(value.launch_id ?? value.routine_id, 200),
    url: null,
    title: "",
    connectors: [],
    note: null,
  }
}

/** Forgets the owner's answers to this session that wait for a yes. */
export function forgetAnswers(vaultId: string, sessionId: string): void {
  for (const key of PENDING.keys()) {
    const [vault, , , session] = key.split("\n")
    if (vault === vaultId && session === sessionId) PENDING.delete(key)
  }
}

/** The calls of this phone whose start came to that session know it now. */
function noteFound(
  scope: VoiceScope,
  provider: string,
  routineId: string,
  id: string,
  url: string | null | undefined,
): void {
  for (const channel of channelsOf(scope.vaultId)) {
    if (channel.deviceTokenId !== scope.tokenId) continue

    for (const start of channel.starts.values() as Iterable<Start>) {
      if (
        !("done" in start) ||
        start.done.routine_id !== routineId ||
        start.done.provider !== provider
      ) {
        continue
      }

      notePage(channel, id, text(url, 2000))
      // As a start that saw it: it may speak before the owner's first turn.
      if (channel.speakerId === start.speakerId) channel.sessionId ??= id
    }
  }
}

/** The session of a start that had not seen it yet, noted on its call. */
export async function lookupSession(
  scope: VoiceScope,
  routineId: string,
  named: string | null = null,
): Promise<StartAnswer> {
  const { server } = await requireProvider(scope, named)
  const found = (await listed(scope, server.id, 50)).find(
    (session) => launchOf(session) === routineId,
  )
  if (found?.id) noteFound(scope, server.id, routineId, found.id, found.url)

  return {
    provider: server.id,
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

export type Status = {
  session?: { title?: string; url?: string | null }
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
  /** What it waits on that its service cannot show or answer. */
  pending_note?: string | null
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
export async function statusOf(
  scope: VoiceScope,
  sessionId: string,
  events: number,
  provider: string | null = providerOf(scope, sessionId),
): Promise<Status> {
  const calls = channelsOf(scope.vaultId).filter(
    (channel) =>
      channel.deviceTokenId === scope.tokenId &&
      channel.sessionId === sessionId,
  )
  for (const channel of calls) channel.statusReadAt = Date.now()
  const turnsBefore = calls.map((channel) => channel.arrivals)

  const status = await read<Status>(scope, provider, "session_status", {
    session_id: sessionId,
    events,
    messages: events > 1 ? 3 : 0,
  })
  const last = compactionIn(status)

  for (const [index, channel] of calls.entries()) {
    if (last === undefined) {
      // A service that does not say is not asked again for this call.
      channel.statusReadAt = Number.POSITIVE_INFINITY
    } else if (last) {
      await noticeCompaction(scope.ctx, channel, sessionId, last)
    }

    notePage(channel, sessionId, text(status.session?.url, 2000))
    // Not where the owner spoke meanwhile: it may be at work by now.
    channel.settled =
      channel.sessionId === sessionId &&
      channel.arrivals === turnsBefore[index] &&
      (status.state === "waiting" || status.state === "done")
  }

  return status
}

/**
 * As a turn arrives: whether its session's context was compacted since, so
 * that the rules go with this turn. Asked only where the phone's level
 * allows it outright (never a request to the owner for it) and nothing read
 * the status lately. A turn does not wait for it where a held call takes it,
 * or where the session was idle and did nothing since (`settled`): should there
 * be rules after all, they go with the next answer. It never fails the turn.
 */
export async function checkCompaction(
  scope: VoiceScope,
  channel: Channel,
  body: Pick<TurnBody, "session_id" | "provider" | "lang" | "handled_locally">,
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
    const look = lookForCompaction(scope, sessionId, channel.provider).catch(
      () => undefined,
    )
    const check = within(look, COMPACTION_CHECK_WAIT_MS, undefined).then(() => {
      channel.statusCheck = null
    })
    channel.statusCheck = check
  }

  if (!channel.held && !channel.settled) await channel.statusCheck
}

async function lookForCompaction(
  scope: VoiceScope,
  sessionId: string,
  provider: string | null,
): Promise<void> {
  const { server } = await requireProvider(scope, provider)

  if (runsFreely(server, "session_status")) {
    await statusOf(scope, sessionId, 1, server.id)
  }
}

export async function sessionView(
  scope: VoiceScope,
  sessionId: string,
  provider: string | null = providerOf(scope, sessionId),
) {
  const status = await statusOf(scope, sessionId, 10, provider)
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

const pendingKey = (scope: VoiceScope, key: string) =>
  `${scope.vaultId}\n${scope.tokenId}\n${key}`

export async function answerCall(
  scope: VoiceScope,
  provider: string | null,
  key: string,
  tool: string,
  args: () => Promise<Record<string, unknown>>,
  options: { rerun?: boolean } = {},
): Promise<void> {
  const full = pendingKey(scope, key)
  const waiting = PENDING.get(full)
  const sent = waiting?.args ?? (await args())

  try {
    if (
      !waiting?.request ||
      !(await allowedRun(scope, waiting.request, ALLOWED_RUN_WAIT_MS))
    ) {
      await callOnce(scope, provider, tool, sent, options)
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
  provider: string | null = providerOf(scope, sessionId),
): Promise<void> {
  await answerCall(
    scope,
    provider,
    `question\n${sessionId}\n${input.question_id}\n${JSON.stringify(input.answers)}`,
    "answer_question",
    async () => {
      const { pending_question: pending } = await statusOf(
        scope,
        sessionId,
        1,
        provider,
      )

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
  provider: string | null = providerOf(scope, sessionId),
): Promise<void> {
  await answerCall(
    scope,
    provider,
    `permission\n${sessionId}\n${input.permission_id}\n${input.allow}`,
    "answer_permission",
    async () => {
      const { pending_permission: pending } = await statusOf(
        scope,
        sessionId,
        1,
        provider,
      )

      if (!pending || pending.request_id !== input.permission_id) throw gone()

      if (input.allow && pending.input == null) {
        throw new VoiceError(
          "conflict",
          "PCP cannot show what this would run, so it is answered where the session runs.",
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
 * The owner gives a session another title. At the phone's level for it, as
 * its other calls: one that asks is a request on PCP's page, and the same
 * rename posted again takes what their yes ran. A title it had before is set
 * again (`rerun`): the duplicate guard would take that for a repeat.
 */
export async function renameSession(
  scope: VoiceScope,
  sessionId: string,
  title: string,
  named: string | null = providerOf(scope, sessionId),
): Promise<void> {
  const { server } = await requireProvider(scope, named)

  if (!has(server, RENAME_TOOL)) {
    throw new VoiceError("not_found", `${server.name} cannot rename a session.`)
  }

  const key = `rename\n${server.id}\n${sessionId}`
  const full = pendingKey(scope, key)
  // What was asked about another title says nothing of this one.
  if (PENDING.get(full)?.args.title !== title) PENDING.delete(full)

  await answerCall(
    scope,
    server.id,
    key,
    RENAME_TOOL,
    async () => ({ session_id: sessionId, title }),
    { rerun: true },
  )
}

/**
 * A turn's message to a session that is not listening (contract 5.4). A
 * message already sent, or possibly sent, is never sent again; one that
 * only waits for the owner's answer is not sent yet, and one the service
 * answered with an error is tried again (callOnce). Where the session takes
 * none, the error says so (`telling`) and the turn waits for its next listen.
 */
export async function sendTurn(
  scope: VoiceScope,
  sessionId: string,
  message: string,
  provider: string | null = null,
): Promise<void> {
  await telling(scope, sessionId, provider, async () => {
    await callOnce(scope, provider, "send_message", {
      session_id: sessionId,
      message,
    })
  })
}

/** The service said no to the message itself (the protocol's own codes). */
const REFUSED = ["refused", "unsupported"]
/** States in which a message that failed is not worth waiting for. */
const UNREACHED = ["unknown", "stalled", "done"]

/**
 * Sends a session a message. Where it failed because the session takes none,
 * that is the error: `takes_no_messages`, with the session's page, its state
 * and what its service says of it. The service's refusal decides, never the
 * state alone: a session whose state nobody can tell may well take one.
 */
export async function telling(
  scope: VoiceScope,
  sessionId: string,
  provider: string | null,
  send: () => Promise<void>,
): Promise<void> {
  try {
    await send()
  } catch (error) {
    throw await whyNotTold(scope, sessionId, provider, error)
  }
}

async function whyNotTold(
  scope: VoiceScope,
  sessionId: string,
  provider: string | null,
  error: unknown,
): Promise<unknown> {
  if (!(error instanceof VoiceError) || error.code !== "upstream") return error

  const { server } = await requireProvider(scope, provider)
  const seen = await look<Status>(
    scope,
    server,
    "session_status",
    { session_id: sessionId, events: 1, messages: 0 },
    REFUSED_LOOK_WAIT_MS,
  )
  const status = "value" in seen ? seen.value : null
  const state = text(status?.state, 40)
  const refused = REFUSED.includes(error.serviceCode ?? "")

  if (!refused && !UNREACHED.includes(state ?? "")) return error

  return new VoiceError(
    "takes_no_messages",
    "The session takes no messages now.",
    {
      session_id: sessionId,
      url: await pageFor(scope, server, sessionId, status?.session?.url),
      state: state && STATES.includes(state) ? state : "unknown",
      // Untrusted words, for the owner to read.
      note: text(status?.pending_note) || text(error.message) || null,
    },
  )
}

/** Where the owner opens a session: not every service says it in its status. */
async function pageFor(
  scope: VoiceScope,
  server: GatewayServer,
  sessionId: string,
  said: unknown,
): Promise<string | null> {
  const calls = channelsOf(scope.vaultId).filter(
    (channel) => channel.deviceTokenId === scope.tokenId,
  )
  let url =
    text(said, 2000) ||
    (calls.map(({ pages }) => pages.get(sessionId)).find(Boolean) ?? null)

  if (!url && has(server, "get_session")) {
    const seen = await look<{ session?: { url?: unknown } }>(
      scope,
      server,
      "get_session",
      { session_id: sessionId },
      REFUSED_LOOK_WAIT_MS,
    )
    url = "value" in seen ? text(seen.value.session?.url, 2000) : null

    for (const channel of calls) {
      if (channel.sessionId === sessionId) notePage(channel, sessionId, url)
    }
  }

  return url && /^https:\/\//i.test(url) ? url : null
}
