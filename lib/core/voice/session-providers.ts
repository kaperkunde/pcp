import type { GatewayServer } from "../gateway"
import { channelsOf } from "./channel"
import type { VoiceScope } from "./device-token"
import { asVoiceError, VoiceError } from "./errors"
import {
  LIST_SESSIONS_TIMEOUT_MS,
  MAX_LISTED_SESSIONS,
  MAX_SESSION_CHOICES,
} from "./limits"
import { type PcpReach, pcpReach } from "./pcp-reach"
import {
  defaultProvider,
  type ListedSession,
  providersAmong,
  reached,
  read,
  requireProvider,
  runsFreely,
  setupFor,
  startTakes,
  text,
  within,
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

const has = (server: GatewayServer, name: string) =>
  server.tools.some((tool) => tool.name === name)

type Left = { code: VoiceError["code"]; message: string } & Record<
  string,
  unknown
>

/** A reading tool's answer, or why there is none; never a throw or a request. */
async function look<T>(
  scope: VoiceScope,
  server: GatewayServer,
  tool: string,
  args: Record<string, unknown>,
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
      LIST_SESSIONS_TIMEOUT_MS,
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
