import { z } from "zod"

import { cleanSpoken } from "./turn-text"

/**
 * Whether a sessions service has an environment for a repository and branch,
 * read off its own list_environments and nothing else. One that starts a
 * session only in an environment set up for the repository says so
 * (`bound_to_repos`) and names each one's `repo` and `branch`, null for any;
 * it picks the one that fits by itself, so a start needs no id. An answer
 * that says nothing of it, or was cut short, is "unknown": never ready, and
 * never a reason to refuse a start.
 */

const NAMED = { id: z.string(), name: z.string(), kind: z.string() }
const LISTED = z.discriminatedUnion("bound_to_repos", [
  z.object({
    bound_to_repos: z.literal(false),
    environments: z.array(z.object(NAMED)),
  }),
  z.object({
    bound_to_repos: z.literal(true),
    environments: z.array(
      z.object({
        ...NAMED,
        repo: z.string().nullable(),
        branch: z.string().nullable(),
      }),
    ),
  }),
])

export type FittingEnvironment = { id: string; name: string; kind: string }

export type EnvironmentFit =
  /** The environment it runs in; null: the service's own choice, or none. */
  | { state: "ready"; environment: FittingEnvironment | null }
  | { state: "unknown" }
  | {
      state: "blocked"
      code:
        | "no_environment"
        | "choose_environment"
        | "environment_gone"
        | "environment_mismatch"
      /** What there is to choose from, for choose_environment. */
      environments: FittingEnvironment[]
    }

export type EnvironmentAsk = {
  /** Null: a session without one. */
  repo: string | null
  /** Null: the service's default, which nobody said. */
  branch: string | null
  /** The one the phone chose, or null. */
  environmentId: string | null
}

const UNKNOWN: EnvironmentFit = { state: "unknown" }

export function environmentFit(
  answer: unknown,
  { repo, branch, environmentId }: EnvironmentAsk,
  /** Whether the answer is every environment there is. */
  complete: boolean,
): EnvironmentFit {
  const parsed = LISTED.safeParse(answer)
  if (!parsed.success) return UNKNOWN

  const { data } = parsed
  const blocked = (
    code: Extract<EnvironmentFit, { state: "blocked" }>["code"],
    environments: FittingEnvironment[] = [],
  ): EnvironmentFit => ({ state: "blocked", code, environments })
  /** To show: a service's words are untrusted text. */
  const plain = ({ id, name, kind }: FittingEnvironment) => ({
    id,
    name: cleanSpoken(name).slice(0, 200) || id,
    kind: cleanSpoken(kind).slice(0, 100),
  })

  if (
    environmentId !== null &&
    !data.environments.some(({ id }) => id === environmentId)
  ) {
    return complete ? blocked("environment_gone") : UNKNOWN
  }

  if (!data.bound_to_repos) {
    const chosen = data.environments.find(({ id }) => id === environmentId)
    return { state: "ready", environment: chosen ? plain(chosen) : null }
  }

  const ofRepo = data.environments.filter(
    (each) =>
      (environmentId === null || each.id === environmentId) &&
      // GitHub's names are the same in any case; a branch's are not.
      (each.repo === null || each.repo.toLowerCase() === repo?.toLowerCase()),
  )
  const fitting = ofRepo.filter(
    (each) => each.branch === null || each.branch === branch,
  )

  if (environmentId !== null && fitting.length > 0) {
    return { state: "ready", environment: plain(fitting[0]!) }
  }

  // Which branch it would be, or what else there is, nobody said.
  if (
    (branch === null && ofRepo.some((each) => each.branch !== null)) ||
    (environmentId === null && !complete)
  ) {
    return UNKNOWN
  }

  if (environmentId !== null) return blocked("environment_mismatch")
  if (fitting.length === 0) return blocked("no_environment")

  return fitting.length === 1
    ? { state: "ready", environment: plain(fitting[0]!) }
    : blocked("choose_environment", fitting.map(plain))
}
