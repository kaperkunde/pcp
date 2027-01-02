import { z } from "zod"

import { sha256Hex } from "../crypto"
import { cleanSpoken } from "./turn-text"

/**
 * Whether a sessions service has an environment for a repository and branch,
 * read off its own list_environments and nothing else: the `bindings` and
 * `automatic` of the Agent Sessions protocol (`environments.bindings`). A
 * service that does not say them, or whose list is not complete, is
 * "unknown": never ready, and never a reason to refuse a start or to make an
 * environment.
 */

const LISTED_ENVIRONMENT = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  /** One has to fit. Empty: it takes no repository. Null: not known. */
  bindings: z
    .array(
      z.object({
        /** Null: any. */
        repo: z.string().nullable(),
        /** Null: any, or with default_branch_only the repository's default. */
        branch: z.string().nullable(),
        default_branch_only: z.boolean(),
      }),
    )
    .nullish(),
  /** How a start that names no environment comes to it. Null: not known. */
  automatic: z.enum(["match", "fallback", "never"]).nullish(),
})
const LISTED = z.object({
  environments: z.array(LISTED_ENVIRONMENT),
  /** Whether that is every environment there is. */
  complete: z.boolean().optional(),
})

/** What create_environment answers. */
export const MADE_ENVIRONMENT = z.object({
  environment: LISTED_ENVIRONMENT,
  note: z.string().nullish(),
})

type ListedEnvironment = z.infer<typeof LISTED_ENVIRONMENT>

export type FittingEnvironment = { id: string; name: string; kind: string }

export type EnvironmentFit =
  /**
   * The environment it runs in; null: the service's own choice, or none.
   * `named`: the service does not come to it by itself, so a start names it.
   */
  | { state: "ready"; environment: FittingEnvironment | null; named: boolean }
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

/** The longest name create_environment takes. */
const MAX_NAME_CHARS = 100

/**
 * What PCP calls the environment it has made for a repository. Always the
 * same, so that the next start finds it and names it, and is the same call.
 */
export function environmentName(repo: string): string {
  const name = `PCP ${repo.toLowerCase()}`

  return name.length <= MAX_NAME_CHARS
    ? name
    : `${name.slice(0, MAX_NAME_CHARS - 9)}-${sha256Hex(name).slice(0, 8)}`
}

/** Whether an environment takes a start; "unsaid": the service does not say. */
export function takesStart(
  { bindings }: ListedEnvironment,
  { repo, branch }: EnvironmentAsk,
): "yes" | "no" | "unsaid" {
  if (!bindings) return "unsaid"
  // Without a repository: any but one that is tied to some.
  if (repo === null) {
    return bindings.length === 0 || bindings.some((each) => each.repo === null)
      ? "yes"
      : "no"
  }

  const each = bindings
    // GitHub's names are the same in any case; a branch's are not.
    .filter(
      (binding) =>
        binding.repo === null ||
        binding.repo.toLowerCase() === repo.toLowerCase(),
    )
    .map((binding) => {
      if (binding.branch !== null) {
        if (branch === null) return "unsaid"
        return binding.branch === branch ? "yes" : "no"
      }
      // Which branch is the repository's default, nobody said.
      return binding.default_branch_only && branch !== null ? "unsaid" : "yes"
    })

  return each.includes("yes")
    ? "yes"
    : each.includes("unsaid")
      ? "unsaid"
      : "no"
}

export function environmentFit(
  answer: unknown,
  ask: EnvironmentAsk,
): EnvironmentFit {
  const parsed = LISTED.safeParse(answer)
  if (!parsed.success) return UNKNOWN

  const { environments, complete } = parsed.data
  /** To show: a service's words are untrusted text. */
  const plain = ({ id, name, kind }: ListedEnvironment) => ({
    id,
    name: cleanSpoken(name).slice(0, 200) || id,
    kind: cleanSpoken(kind).slice(0, 100),
  })
  const ready = (environment: ListedEnvironment, named = false) => ({
    state: "ready" as const,
    environment: plain(environment),
    named,
  })
  const blocked = (
    code: Extract<EnvironmentFit, { state: "blocked" }>["code"],
    from: ListedEnvironment[] = [],
  ): EnvironmentFit => ({
    state: "blocked",
    code,
    environments: from.map(plain),
  })

  if (ask.environmentId !== null) {
    const chosen = environments.find(({ id }) => id === ask.environmentId)
    if (!chosen) return complete ? blocked("environment_gone") : UNKNOWN
    const takes = takesStart(chosen, ask)

    return takes === "yes"
      ? ready(chosen)
      : takes === "no"
        ? blocked("environment_mismatch")
        : UNKNOWN
  }

  if (!complete) return UNKNOWN

  const fitting = environments
    .map((each) => ({ each, takes: takesStart(each, ask) }))
    .filter(({ takes }) => takes !== "no")
  const by = (automatic: ListedEnvironment["automatic"]) =>
    fitting.filter(({ each }) => (each.automatic ?? null) === automatic)
  const unsaid = (some: typeof fitting) =>
    some.some(({ takes }) => takes === "unsaid")

  const matches = by("match")
  if (unsaid(matches) || by(null).length > 0) return UNKNOWN
  if (matches.length === 1) return ready(matches[0]!.each)
  if (matches.length > 1) {
    return blocked(
      "choose_environment",
      matches.map(({ each }) => each),
    )
  }

  const never = by("never")
  // The one the owner had PCP make for it: on the repository's default
  // branch, so a start that names no branch is what it was made for.
  const own = never.find(
    ({ each, takes }) =>
      ask.repo !== null &&
      each.name === environmentName(ask.repo) &&
      each.bindings &&
      (takes === "yes" || ask.branch === null),
  )
  if (own) return ready(own.each, true)

  const fallbacks = by("fallback")
  if (unsaid(fallbacks)) return UNKNOWN
  if (fallbacks.length > 0) {
    return fallbacks.length === 1
      ? ready(fallbacks[0]!.each)
      : { state: "ready", environment: null, named: false }
  }

  return never.length > 0
    ? blocked(
        "choose_environment",
        never.map(({ each }) => each),
      )
    : blocked("no_environment")
}
