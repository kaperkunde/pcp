"use server"

import { revalidatePath } from "next/cache"
import { after } from "next/server"

import { afterAnswerScope } from "@/lib/core/after-answer"
import type { VaultContext } from "@/lib/core/context"
import { notFound } from "@/lib/core/errors"
import { listOwnerNotices, type OwnerNotice } from "@/lib/core/owner-notices"
import { nextPendingRequest } from "@/lib/core/owner-queue"
import { parseDecision } from "@/lib/core/permission-rules"
import {
  applyAccessRequest,
  decidePermission,
  getPermissionView,
  listPendingRequests,
  type SettledWith,
} from "@/lib/core/permissions"
import type { AlsoAllowed } from "@/lib/also-allowed"
import { type ActionState, guarded } from "@/lib/server/action-state"
import { finishedOrRunning } from "@/lib/server/answer-wait"
import { confirmOwner } from "@/lib/server/password-attempts"
import { publicUrlFor } from "@/lib/server/public-url"
import { listOwnToolTiers } from "@/lib/core/own-tool-tiers"
import { pcpAccessFrom } from "@/lib/server/service-input"
import { requireContext, requireSession } from "@/lib/server/session"

/**
 * Where the owner goes once they answered (components/answer-queue.tsx):
 * the oldest thing still waiting, or null when nothing is. `stay` when the
 * answered request's own page still needs them (a server to connect).
 */
export type QueueStep = { next: string | null; stay: boolean }

export type DecidePermissionResult = ActionState<
  {
    message: string
    isError: boolean
    /** The request's title, to say on the next page what was answered. */
    title: string
    /**
     * The other waiting requests the answer settled, when it left a
     * standing rule that covers them (#211).
     */
    also?: AlsoAllowed
    /** What it allowed still runs; the request's page says how it ends. */
    running?: boolean
  } & QueueStep
>

/** The step after answering request `id`. */
async function stepAfter(
  ctx: VaultContext,
  id: string,
  publicUrl: string,
): Promise<QueueStep> {
  const answered = await getPermissionView(ctx, id, { publicUrl })

  if (answered?.connect) {
    return { next: null, stay: true }
  }

  return { next: await nextPendingRequest(ctx, id), stay: false }
}

/**
 * Every page shows what waits for the owner (the bell, Home's count), so an
 * answer reads them all again; the owner's page itself among them.
 */
function revalidateAnswered(): void {
  revalidatePath("/", "layout")
}

/**
 * The owner's answer on /permissions/<id> or the token page to something an
 * assistant asked for (lib/core/permissions.ts). Only the signed-in owner
 * reaches this; the answer runs the call there and then. One that takes
 * longer than a moment goes on after the answer (answer-wait.ts), so the
 * page is free meanwhile.
 */
export async function decidePermissionAction(
  id: string,
  decision: string,
  /** A new server's secret, typed in on the page; nowhere else takes it. */
  secretValue?: string,
  /** A memory to share: read it in every conversation, the page's toggle. */
  always?: boolean,
  /** "Allow for": how long, in minutes. */
  minutes?: number,
  /** A secret for the browser: the sites the owner left in. */
  origins?: string[],
  /** The request as the owner read it (PermissionView `revision`). */
  revision?: string,
  /** A proposed server at a private address: "Allow private addresses". */
  allowPrivate?: boolean,
  /**
   * A new or changed server: the levels and tiers left beside the approval
   * (PermissionView `proposedAccess`), checked against the request.
   */
  access?: Array<{ pattern: string; access?: string; tier?: string }>,
  /**
   * A secret for the browser: the login name left on the page and the
   * recipe of a password PCP makes (request_secret, rotate_secret), the
   * site or scope changes ticked and the sites as shown
   * (update_secret_sites, change_secret_scope), and the "also allows" a
   * proposal shows ticked.
   */
  browserSecret?: {
    loginName?: string
    generate?: Record<string, unknown>
    sites?: { basis?: string; keep?: string[] }
    /** A proposal naming a secret outside its scope: the ticked "also allows". */
    alsoAllow?: string[]
  },
  /**
   * A server's limits left beside the approval (PermissionView
   * `proposedLimits`), checked in core before anything is written.
   */
  limits?: Record<string, unknown>,
  /**
   * Settings left beside the approval (PermissionView `settingsChange`),
   * checked in core before anything is written.
   */
  settings?: Record<string, unknown>,
  /**
   * The access to PCP the owner gives a service (PermissionView
   * `pcpAccess`): the page's form, with their password or Touch ID's key.
   */
  pcpForm?: FormData,
): Promise<DecidePermissionResult> {
  const session = await requireSession()
  const { ctx } = session
  const publicUrl = await publicUrlFor(ctx)
  // What the call hands on to do once it has answered (an IMAP send's look
  // for its copy in Sent) runs once this answer is sent.
  const later = afterAnswerScope()
  // The run, where it outlasts this answer: what it hands on waits for it.
  let outlasting: Promise<unknown> | null = null
  after(async () => {
    try {
      await outlasting
    } catch (error) {
      console.error("[permissions] an allowed request's run failed", {
        id,
        error,
      })
    }

    await later.drain()
  })

  const result = await later.run(() =>
    guarded(async () => {
      const view = await getPermissionView(ctx, id, { publicUrl })

      if (!view) {
        throw notFound("That request")
      }

      const pcpAccess =
        pcpForm instanceof FormData ? pcpAccessFrom(pcpForm) : undefined

      if (pcpAccess) {
        // It makes an API token: the session alone is not enough.
        await confirmOwner(session, pcpForm!)
      }

      const settled: SettledWith = { requests: [], left: 0 }
      const claimed = Promise.withResolvers<void>()
      const deciding = decidePermission(
        ctx,
        id,
        parseDecision(view.kind, decision, view.decisions),
        {
          publicUrl,
          settled,
          onClaimed: claimed.resolve,
          secretValue:
            typeof secretValue === "string" ? secretValue : undefined,
          always: always === true,
          minutes: typeof minutes === "number" ? minutes : undefined,
          origins: Array.isArray(origins)
            ? origins.filter((origin) => typeof origin === "string")
            : undefined,
          revision: typeof revision === "string" ? revision : undefined,
          allowPrivate: allowPrivate === true,
          access: Array.isArray(access) ? access : undefined,
          limits:
            limits && typeof limits === "object" && !Array.isArray(limits)
              ? limits
              : undefined,
          settings:
            settings && typeof settings === "object" && !Array.isArray(settings)
              ? settings
              : undefined,
          pcpAccess,
          loginName:
            typeof browserSecret?.loginName === "string"
              ? browserSecret.loginName
              : undefined,
          // Checked in full by checkPasswordRecipe before anything is made.
          generate:
            browserSecret?.generate &&
            typeof browserSecret.generate === "object"
              ? browserSecret.generate
              : undefined,
          alsoAllow: Array.isArray(browserSecret?.alsoAllow)
            ? browserSecret.alsoAllow.filter((key) => typeof key === "string")
            : undefined,
          sites:
            browserSecret?.sites && typeof browserSecret.sites === "object"
              ? {
                  basis:
                    typeof browserSecret.sites.basis === "string"
                      ? browserSecret.sites.basis
                      : undefined,
                  keep: Array.isArray(browserSecret.sites.keep)
                    ? browserSecret.sites.keep.filter(
                        (key) => typeof key === "string",
                      )
                    : undefined,
                }
              : undefined,
        },
      )
      const ended = await finishedOrRunning(deciding, claimed.promise)

      if (ended === "running") {
        outlasting = deciding

        return {
          message:
            "PCP is still working on it. You need not wait: its page says how it ended.",
          isError: false,
          title: view.title,
          running: true,
          // What was added may need the owner next (to connect it, or to put
          // a failed launch right): its page stays open for that.
          ...(view.kind === "register" || view.kind === "service_change"
            ? { next: null, stay: true }
            : { next: await nextPendingRequest(ctx, id), stay: false }),
        }
      }

      const outcome = ended.value
      const message = outcome.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")

      return {
        message: message || "Done.",
        isError: outcome.isError === true,
        title: view.title,
        ...(settled.requests.length > 0 || settled.left > 0
          ? {
              also: {
                requests: settled.requests.map(({ what, tokenName }) => ({
                  what,
                  tokenName,
                })),
                left: settled.left,
              },
            }
          : {}),
        ...(await stepAfter(ctx, id, publicUrl)),
      }
    }),
  )

  revalidateAnswered()
  revalidatePath("/secrets")

  return result
}

/**
 * The owner saves tool levels an assistant proposed, as they left them on
 * /permissions/<id>. This is the only way a proposal is ever written.
 */
export async function saveAccessRequestAction(
  id: string,
  levels: Array<{ serverId: string; tool: string; access: string }>,
  tiers: Array<{ serverId: string | null; tool: string; tier: string }> = [],
  rules: Array<{
    serverId: string
    tool: string
    review: boolean
    instructions: string
  }> = [],
): Promise<DecidePermissionResult> {
  const ctx = await requireContext()
  const publicUrl = await publicUrlFor(ctx)

  const result = await guarded(async () => {
    const view = await getPermissionView(ctx, id, { publicUrl })

    if (!view) {
      throw notFound("That request")
    }

    const outcome = await applyAccessRequest(ctx, id, levels, {
      publicUrl,
      tiers,
      rules,
      ownNames: async () =>
        (await listOwnToolTiers(ctx)).map((tool) => tool.name),
    })
    const message = outcome.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")

    return {
      message: message || "Saved.",
      isError: outcome.isError === true,
      title: view.title,
      ...(await stepAfter(ctx, id, publicUrl)),
    }
  })

  revalidateAnswered()
  revalidatePath("/settings/agent")

  return result
}

export type PendingRequestsState = {
  total: number
  /** The oldest first, as the owner is walked through them. */
  requests: Array<{
    id: string
    title: string
    tokenName: string
    createdAt: string
    href: string
  }>
  /**
   * Not from an assistant: PCP itself needs a look (HTTPS not renewing, new
   * suggested instructions).
   */
  notices: OwnerNotice[]
}

/**
 * What is waiting for the owner, for the header's notifications: read when
 * the menu opens and every little while, so a request an assistant makes
 * shows without reloading the page.
 */
export async function pendingRequestsAction(): Promise<PendingRequestsState> {
  const ctx = await requireContext()
  const [{ total, requests }, notices] = await Promise.all([
    publicUrlFor(ctx).then((publicUrl) => listPendingRequests(ctx, publicUrl)),
    listOwnerNotices(ctx),
  ])

  return {
    total,
    requests: requests.map((request) => ({
      ...request,
      createdAt: request.createdAt.toISOString(),
    })),
    notices,
  }
}
