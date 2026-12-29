import type { VaultContext } from "../context"
import { sha256Hex } from "../crypto"
import { invalid, notFound, PcpError } from "../errors"
import { resolveSecretRef } from "../secret-refs"
import { checkReason } from "../sign-in-changes"

import { checkBranch, parseRepoName, type RepoCoords } from "./github"
import {
  checkWithGitHub,
  clientFor,
  createRepo,
  deleteRepo,
  githubSignInSecret,
  linkedItemNames,
  listRepoItems,
  listRepos,
  type RepoAccess,
  type RepoItemRow,
  type RepoSignIn,
  type RepoTrust,
  type RepoView,
} from "./store"
import { syncRepo, type SyncOutcome } from "./sync"

/**
 * An assistant proposing that a GitHub repository is linked, unlinked or
 * synced now: what the owner does on Settings › Repositories, for a token
 * that may manage endpoints, as `repo_link` requests that always ask. The
 * page says which repository, what PCP may do there, which secret it sends
 * GitHub (by name) and what happens to the items; the owner's yes does only
 * that, through the same functions as their own buttons (store.ts,
 * sync.ts), and for a repository that is linked only while it and its items
 * are linked as they were shown (`basis`).
 *
 * Nothing goes to GitHub with a secret before the owner agrees: only a link
 * without a sign-in is looked at first, as anyone may. An assistant hears
 * how a sync went in numbers, since the items it does not see stay unnamed.
 */

export type RepoLinkAsk = {
  shown: {
    title: string
    lines: string[]
    warning: string | null
    /** What the owner reads and the assistant is not told. */
    ownerOnly: string[]
  }
} & (
  | {
      action: "link"
      coords: RepoCoords
      /** Null: the default branch, once the owner's sign-in reads it. */
      branch: string | null
      access: RepoAccess
      trust: RepoTrust
      signIn: RepoSignIn
      /** The text secret it signs in with; null for the other sign-ins. */
      secretId: string | null
    }
  | { action: "unlink" | "sync"; repoId: string; basis: string }
)

export type LinkRepositoryArgs = {
  repository: string
  branch?: string
  access?: RepoAccess
  trust?: RepoTrust
  sign_in?: "none" | "github" | "secret"
  secret?: string
  reason: string
}

function label(repo: RepoCoords): string {
  return `${repo.owner}/${repo.name}`
}

function plural(count: number, one: string): string {
  return `${count} ${one}${count === 1 ? "" : "s"}`
}

/** The linked repositories, as an assistant names them. */
export async function repositoriesForAssistant(ctx: VaultContext) {
  const items = await listRepoItems(ctx)

  return {
    repositories: (await listRepos(ctx)).map((repo) => {
      const own = items.filter((item) => item.repoId === repo.id)

      return {
        repository: label(repo),
        branch: repo.branch,
        access: repo.access,
        trust: repo.trust,
        sign_in: repo.signIn === "token" ? ("secret" as const) : repo.signIn,
        ...(repo.secretName ? { secret: repo.secretName } : {}),
        visibility: repo.visibility,
        items: own.length,
        two_way_items: own.filter((item) => item.bidirectional).length,
        waiting_for_owner: own.filter((item) => item.data.pending).length,
      }
    }),
  }
}

/** The request to link a repository, checked as far as it can be unasked. */
export async function proposeLink(
  ctx: VaultContext,
  args: LinkRepositoryArgs,
): Promise<RepoLinkAsk> {
  const reason = checkReason(args.reason)
  const coords = parseRepoName(args.repository)
  const access = args.access ?? "read"
  const trust = args.trust ?? "untrusted"
  const signIn = args.sign_in ?? "none"
  let branch = args.branch === undefined ? null : checkBranch(args.branch)
  let secret: { id: string; name: string } | null = null

  if (signIn === "secret") {
    secret = args.secret
      ? await resolveSecretRef(ctx, args.secret, { kind: "repo" })
      : null

    if (!secret) {
      throw invalid(
        args.secret
          ? `The owner has no text secret called "${args.secret.trim()}": ask for the GitHub token with request_secret first, then name it here.`
          : "Name the text secret that holds the GitHub token, in secret.",
      )
    }
  } else if (args.secret !== undefined) {
    throw invalid('secret goes with sign_in "secret" only.')
  }

  if (signIn === "github" && !(await githubSignInSecret(ctx))) {
    throw new PcpError(
      "state",
      "The owner has not signed in to GitHub in PCP: they do that under Settings › Repositories. Name a text secret with a GitHub token instead (sign_in secret), or ask them to sign in first.",
    )
  }

  if (signIn === "none") {
    if (access === "write") {
      throw invalid("Read and write needs a sign-in: sign_in github or secret.")
    }

    branch = (
      await checkWithGitHub(
        await clientFor(ctx, { secretId: null }),
        coords,
        branch ?? undefined,
        "read",
      )
    ).branch
  }

  if (
    branch !== null &&
    (await listRepos(ctx)).some(
      (repo) =>
        label(repo).toLowerCase() === label(coords).toLowerCase() &&
        repo.branch === branch,
    )
  ) {
    throw new PcpError(
      "conflict",
      `${label(coords)} (${branch}) is linked already.`,
    )
  }

  return {
    action: "link",
    coords,
    branch,
    access,
    trust,
    signIn: signIn === "secret" ? "token" : signIn,
    secretId: secret?.id ?? null,
    shown: {
      title: `Link the repository ${label(coords)}?`,
      lines: [
        `Repository: github.com/${label(coords)}, ${branch === null ? "its default branch" : `branch ${branch}`}`,
        access === "write"
          ? "Access: read and write. Items you push or set to sync both ways go there"
          : "Access: read only. PCP never pushes to it",
        trust === "trusted"
          ? access === "write"
            ? "Trust: trusted. A change there to an item you linked that is only text applies by itself; anything else waits for you"
            : "Trust: trusted, but read only, so every change there still waits for you"
          : "Trust: untrusted. Every change there waits for you",
        secret
          ? `Signs in with: your secret "${secret.name}", sent to GitHub`
          : signIn === "github"
            ? "Signs in with: your GitHub sign-in in PCP"
            : "Signs in with: nothing, so it has to be public",
        "Linking adds nothing to your vault and pushes nothing: you choose its items on its page",
        `The assistant says: ${reason}`,
      ],
      warning:
        trust === "trusted" && access === "write"
          ? "Whoever can push to this repository can then change the text of what you link from it without asking you."
          : null,
      ownerOnly: [],
    },
  }
}

function linkBasis(repo: RepoView, items: RepoItemRow[]): string {
  return sha256Hex(
    JSON.stringify([
      repo.branch,
      repo.access,
      repo.trust,
      repo.secretId,
      items.map((item) => [item.id, item.bidirectional]).sort(),
    ]),
  )
}

/** The linked repository an assistant names; its branch where two share it. */
async function linkedRepo(
  ctx: VaultContext,
  named: string,
  branch: string | undefined,
): Promise<RepoView> {
  const wanted = label(parseRepoName(named)).toLowerCase()
  const found = (await listRepos(ctx)).filter(
    (repo) =>
      label(repo).toLowerCase() === wanted &&
      (branch === undefined || repo.branch === branch.trim()),
  )

  if (found.length === 0) {
    throw notFound(
      `A linked repository ${named.trim()}${branch === undefined ? "" : ` (${branch.trim()})`}`,
    )
  }

  if (found.length > 1) {
    throw invalid(
      `${label(found[0]!)} is linked with ${found.length} branches: name one in branch (${found.map((repo) => repo.branch).join(", ")}).`,
    )
  }

  return found[0]!
}

/** The request to unlink a linked repository, or to sync it now. */
export async function proposeForLinked(
  ctx: VaultContext,
  action: "unlink" | "sync",
  args: { repository: string; branch?: string; reason: string },
): Promise<RepoLinkAsk> {
  const reason = checkReason(args.reason)
  const repo = await linkedRepo(ctx, args.repository, args.branch)
  const items = await listRepoItems(ctx, repo.id)

  if (action === "sync" && items.length === 0) {
    throw new PcpError(
      "state",
      `No item is linked to ${label(repo)}, so there is nothing to sync.`,
    )
  }

  const names = await linkedItemNames(ctx, items)
  const named = (some: RepoItemRow[]) =>
    some.map((item) => names.get(item.itemId) ?? "(unknown)").join(", ")
  const twoWay = items.filter((item) => item.bidirectional)
  const waiting = items.filter((item) => item.data.pending)
  const where = `Repository: github.com/${label(repo)}, branch ${repo.branch}`
  const says = `The assistant says: ${reason}`
  // Which items: the owner's to read, since the token may not see them all.
  const ownerOnly =
    items.length > 0
      ? [
          `Its items: ${named(items)}`,
          ...(action === "sync" && twoWay.length > 0
            ? [`Synced both ways: ${named(twoWay)}`]
            : []),
          ...(action === "unlink" && waiting.length > 0
            ? [`Changes waiting for you that go with it: ${named(waiting)}`]
            : []),
        ]
      : []

  return {
    action,
    repoId: repo.id,
    basis: linkBasis(repo, items),
    shown:
      action === "unlink"
        ? {
            title: `Unlink the repository ${label(repo)}?`,
            lines: [
              where,
              `${plural(items.length, "item")} linked to it: each stays in your vault as it is, and no longer syncs`,
              "Nothing is deleted on GitHub, and the secret it signs in with stays in PCP",
              ...ownerOnly,
              says,
            ],
            warning: null,
            ownerOnly,
          }
        : {
            title: `Sync the repository ${label(repo)} now?`,
            lines: [
              where,
              `${plural(items.length, "item")} linked to it, each compared with the repository now`,
              twoWay.length > 0
                ? `What you changed in ${plural(twoWay.length, "item")} set to sync both ways is pushed there, each as its own commit${repo.visibility === "private" ? "" : "; one with something that looks personal waits for you instead"}`
                : "Nothing is pushed: no item is set to sync both ways",
              repo.trust === "trusted" && repo.access === "write"
                ? "It is trusted: a change there that is only text applies by itself, and anything else waits for you"
                : "A change found there waits for you; none applies by itself",
              ...ownerOnly,
              says,
            ],
            warning: null,
            ownerOnly,
          },
  }
}

const OUTCOMES: Record<SyncOutcome, string> = {
  same: "unchanged",
  pulled: "updated from the repository",
  pushed: "pushed",
  review: "waiting for the owner's review",
  conflict: "changed on both sides, for the owner to settle",
  local: "changed in PCP and not pushed",
  missing: "no longer in the repository",
  error: "failed",
}

/** The owner said yes: exactly what they were shown. */
export async function applyRepoLink(
  ctx: VaultContext,
  ask: RepoLinkAsk,
  options: { publicUrl: string },
): Promise<string> {
  if (ask.action === "link") {
    const secretId =
      ask.signIn === "github" ? await githubSignInSecret(ctx) : ask.secretId

    if (ask.signIn !== "none" && !secretId) {
      throw new PcpError(
        "state",
        "The GitHub sign-in it would use is no longer in PCP, so nothing was linked.",
      )
    }

    await createRepo(ctx, {
      ...ask.coords,
      ...(ask.branch !== null ? { branch: ask.branch } : {}),
      access: ask.access,
      trust: ask.trust,
      secretId,
    })

    return `${label(ask.coords)} is linked. The owner chooses its items on its page under Settings › Repositories.`
  }

  const repo = (await listRepos(ctx)).find((each) => each.id === ask.repoId)

  if (
    !repo ||
    linkBasis(repo, await listRepoItems(ctx, repo.id)) !== ask.basis
  ) {
    throw new PcpError(
      "state",
      "The repository or what is linked to it changed since this was asked, so nothing was done. The assistant can ask again.",
    )
  }

  if (ask.action === "unlink") {
    await deleteRepo(ctx, repo.id)

    return `${label(repo)} is unlinked. Its items stay in the vault; nothing on GitHub changed.`
  }

  const results = await syncRepo(ctx, repo.id, options)
  const counts = (Object.keys(OUTCOMES) as SyncOutcome[]).flatMap((outcome) => {
    const count = results.filter((each) => each.outcome === outcome).length
    return count > 0 ? [`${count} ${OUTCOMES[outcome]}`] : []
  })

  return `Synced ${plural(results.length, "item")} with ${label(repo)}: ${counts.join(", ")}.`
}
