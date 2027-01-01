import { channelsOf } from "./channel"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"
import {
  LIST_SESSIONS_TIMEOUT_MS,
  MAX_LISTED_SESSIONS,
  MAX_SESSION_CHOICES,
} from "./limits"
import { type PcpReach, pcpReach, pcpReachRefusal } from "./pcp-reach"
import type { EnvironmentAsk, FittingEnvironment } from "./session-environment"
import {
  defaultProvider,
  environmentAt,
  environmentBlocker,
  has,
  type Left,
  type ListedSession,
  look,
  providersAmong,
  reached,
  repoRefusal,
  requireProvider,
  requireRepoOfBranch,
  setupFor,
  startTakes,
  text,
} from "./sessions"

/**
 * The sessions services the phone reaches, what each offers and the sessions
 * open at each. Looking at a list is never a request to the owner: a service
 * whose level asks or blocks is named in `left`, with what is to be set up
 * (POST /sessions/setup/access?provider=<id>). A session's words, and a
 * service's names for things, are untrusted text to show.
 */

export type SessionProvider = Awaited<ReturnType<typeof setupFor>> & {
  id: string
  name: string
  /** The one that is meant where the phone names none. */
  default: boolean
  offers: {
    models: boolean
    environments: boolean
    /**
     * A session started there gets the owner's connectors, PCP among them.
     * Without that it can speak only if PCP is set up there.
     */
    connectors: boolean
  }
  /** Whether a session there can hear and speak in a call. */
  pcp: PcpReach
}

export async function sessionProviders(
  scope: VoiceScope,
): Promise<{ providers: SessionProvider[] }> {
  const servers = await reached(scope)
  const usual = defaultProvider(servers)

  return {
    providers: await Promise.all(
      providersAmong(servers).map(async (server) => {
        const [setup, takes] = await Promise.all([
          setupFor(scope, server),
          startTakes(scope, server),
        ])

        return {
          id: server.id,
          name: server.name,
          default: server.id === usual?.id,
          ...setup,
          offers: {
            models: takes.model && has(server, "list_models"),
            environments: takes.environment && has(server, "list_environments"),
            connectors: takes.connectors,
          },
          pcp: await pcpReach(scope, server, takes.connectors),
        }
      }),
    ),
  }
}

const list = <T>(value: unknown, max: number): T[] =>
  Array.isArray(value) ? value.slice(0, max) : []

export type OpenSession = {
  provider: string
  session_id: string
  title: string
  /** The service's own word for it, to show. */
  status: string
  updated_at: string | null
  repos: string[]
  url: string | null
  /** The call of this phone that is at it now. */
  voice_id: string | null
}

/** The sessions open at one service, or at each, newest first. */
export async function openSessions(
  scope: VoiceScope,
  { provider, limit }: { provider: string | null; limit: number },
): Promise<{
  sessions: OpenSession[]
  left: Array<Left & { provider: string }>
}> {
  const servers =
    provider === null
      ? providersAmong(await reached(scope))
      : [(await requireProvider(scope, provider)).server]
  const calls = channelsOf(scope.vaultId).filter(
    (channel) =>
      channel.deviceTokenId === scope.tokenId && channel.call !== "ended",
  )
  const sessions: OpenSession[] = []
  const left: Array<Left & { provider: string }> = []

  await Promise.all(
    servers.map(async (server) => {
      const seen = await look<{ sessions?: unknown }>(
        scope,
        server,
        "list_sessions",
        { limit },
      )

      if ("left" in seen) {
        left.push({ ...seen.left, provider: server.id })
        return
      }

      for (const each of list<ListedSession>(
        seen.value.sessions,
        MAX_LISTED_SESSIONS,
      )) {
        if (typeof each?.id !== "string") continue
        const { id } = each

        sessions.push({
          provider: server.id,
          session_id: id,
          title: text(each.title, 200) ?? "",
          status: text(each.status, 40) ?? "",
          updated_at: text(each.updated_at, 40),
          repos: list<unknown>(each.repos ?? [each.repo], 20).flatMap(
            (repo) => text(repo, 200) ?? [],
          ),
          url: text(each.url, 2000),
          voice_id:
            calls.find(
              (call) =>
                call.sessionId === id &&
                (call.provider ?? server.id) === server.id,
            )?.voiceId ?? null,
        })
      }
    }),
  )

  return {
    sessions: sessions.sort((a, b) =>
      (b.updated_at ?? "").localeCompare(a.updated_at ?? ""),
    ),
    left,
  }
}

/** What a session at this service can be started with; null: no choice. */
export async function sessionChoices(scope: VoiceScope, provider: string) {
  const { server } = await requireProvider(scope, provider)
  const takes = await startTakes(scope, server)
  const [models, environments] = await Promise.all([
    takes.model && has(server, "list_models")
      ? look<{ models?: unknown }>(scope, server, "list_models", {})
      : null,
    takes.environment && has(server, "list_environments")
      ? look<{ environments?: unknown }>(scope, server, "list_environments", {})
      : null,
  ])
  type Named = { id?: unknown; label?: unknown; name?: unknown }
  const named = (from: unknown) =>
    list<Named & Record<string, unknown>>(from, MAX_SESSION_CHOICES).flatMap(
      (each) =>
        typeof each?.id === "string"
          ? [
              {
                each,
                id: each.id,
                name: text(each.label ?? each.name, 200) || each.id,
              },
            ]
          : [],
    )

  return {
    provider: server.id,
    models:
      models && "value" in models
        ? named(models.value.models).map(({ each, id, name }) => ({
            id,
            name,
            default: each.default === true,
          }))
        : null,
    environments:
      environments && "value" in environments
        ? named(environments.value.environments).map(({ each, id, name }) => ({
            id,
            name,
            kind: text(each.kind, 100),
          }))
        : null,
    left: [
      ...(models && "left" in models
        ? [{ ...models.left, what: "models" as const }]
        : []),
      ...(environments && "left" in environments
        ? [{ ...environments.left, what: "environments" as const }]
        : []),
    ],
  }
}

/** Why a session cannot start there now, and where the owner mends it. */
export type StartBlocker = {
  code: string
  message: string
  /**
   * Null: nothing to open (needs_access is asked for with setup/access,
   * needs_repo is mended by choosing one in the app).
   */
  url: string | null
  label: string | null
  /** What to choose from, sent back as `environment_id`. */
  environments: FittingEnvironment[]
}

/**
 * Whether a session on this repository and branch, or on none, can start at
 * a service, before it is started. "ready" is that nothing the service or PCP knows
 * stands in the way, "unknown" that the service does not say, which is no
 * reason not to start. It only looks: nothing is started, made or asked.
 */
export async function sessionReadiness(
  scope: VoiceScope,
  provider: string,
  ask: EnvironmentAsk,
): Promise<{
  provider: string
  repo: string | null
  /** The one a start takes, the service's default where none was named. */
  branch: string | null
  state: "ready" | "blocked" | "unknown"
  environment: FittingEnvironment | null
  blocker: StartBlocker | null
  left: Left[]
}> {
  const { server } = await requireProvider(scope, provider)
  const takes = await startTakes(scope, server)

  if (ask.environmentId !== null && !takes.environment) {
    throw new VoiceError(
      "validation",
      `${server.name} offers no choice of environment.`,
      { field: "environment_id" },
    )
  }

  requireRepoOfBranch(ask)
  const branch = ask.branch ?? (ask.repo === null ? null : takes.defaultBranch)
  const answer = {
    provider: server.id,
    repo: ask.repo,
    branch,
    environment: null,
    blocker: null,
    left: [],
  }
  const blocked = (blocker: Omit<StartBlocker, "environments">) => ({
    ...answer,
    state: "blocked" as const,
    blocker: { environments: [], ...blocker },
  })
  const noRepo = repoRefusal(server, ask.repo, takes)

  // First: nothing the owner sets up would mend it.
  if (noRepo) {
    return blocked({
      code: "needs_repo",
      message: noRepo,
      url: null,
      label: null,
    })
  }

  const { state, steps } = await setupFor(scope, server)

  if (state !== "ready") {
    return blocked({
      code: state,
      ...(state === "signed_out"
        ? {
            message: `${server.name} is signed out.`,
            url: steps.sign_in.url,
            label: "Sign in on PCP's page",
          }
        : state === "needs_access"
          ? {
              message: `This phone may not use all it needs of ${server.name} without asking.`,
              url: null,
              label: null,
            }
          : {
              message: `PCP cannot reach ${server.name}.`,
              url: steps.service.url,
              label: "Open it in PCP",
            }),
    })
  }

  const silent = pcpReachRefusal(
    server.name,
    await pcpReach(scope, server, takes.connectors),
  )

  if (silent) {
    const { url, label } = silent.extra as { url: string; label: string }
    return blocked({ code: "needs_pcp", message: silent.message, url, label })
  }

  const { fit, left } = await environmentAt(
    scope,
    server,
    { ...ask, branch },
    LIST_SESSIONS_TIMEOUT_MS,
  )

  return {
    ...answer,
    state: fit.state,
    environment: fit.state === "ready" ? fit.environment : null,
    blocker:
      fit.state === "blocked"
        ? await environmentBlocker(scope, server, { ...ask, branch }, fit)
        : null,
    left: left ? [left] : [],
  }
}
