"use server"

import { revalidatePath } from "next/cache"
import { after } from "next/server"

import { AgentError, chatModel } from "@/lib/core/agent/client"
import {
  AGENT_OWN_TOOLS,
  AGENT_PROVIDERS,
  checkAgentConnection,
  checkAgentTools,
  defaultReviewFeature,
  readAgentConfig,
  reviewsOn,
  writeAgentConfig,
  type AgentProvider,
  type AgentToolPick,
} from "@/lib/core/agent/config"
import {
  AGENT_MAX_STEPS,
  AGENT_MAX_TIMEOUT_MS,
  AGENT_MIN_STEPS,
  AGENT_MIN_TIMEOUT_MS,
  AGENT_TEST_TIMEOUT_MS,
} from "@/lib/core/agent/limits"
import { grantReviewTools } from "@/lib/core/agent/grant"
import {
  saveReviewRule,
  setRequestToolReview,
} from "@/lib/core/agent/request-rule"
import { writeToolRule } from "@/lib/core/agent/tool-rules"
import {
  applyReview,
  readReview,
  reviewRequest,
  reviewUnderWay,
  type ReviewShown,
} from "@/lib/core/agent/review"
import { db } from "@/lib/core/db"
import { invalid } from "@/lib/core/errors"
import { OWN_SERVER_ID } from "@/lib/core/program-tools"
import { aiAgentProvider } from "@/lib/core/upstream"
import { type ActionState, field, guarded } from "@/lib/server/action-state"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"

/**
 * Settings → AI agent (#237, lib/core/agent/): the connection, its test,
 * the review feature's switch, tools and limits, and what a request's page
 * asks of its review. The vault's own setting; the key is one of the
 * owner's secrets, read only in upstream.ts.
 */

export type AgentResult = ActionState<{ message?: string }>

function readProvider(formData: FormData): AgentProvider {
  const provider = field(formData, "provider") as AgentProvider

  if (!AGENT_PROVIDERS.includes(provider)) {
    throw invalid("Choose a provider.")
  }

  return provider
}

/** Sends one short request: the connection works, or why it does not. */
async function tryAgent(
  config: Parameters<typeof aiAgentProvider>[1],
  ctx: Awaited<ReturnType<typeof requireContext>>,
): Promise<void> {
  try {
    const model = chatModel(await aiAgentProvider(ctx, config))
    await model.complete(
      [
        {
          role: "user",
          content: "This is PCP checking the connection. Answer with one word.",
        },
      ],
      [],
      AbortSignal.timeout(AGENT_TEST_TIMEOUT_MS),
    )
  } catch (error) {
    throw invalid(
      error instanceof AgentError
        ? error.message
        : "The agent's API did not answer.",
    )
  }
}

export async function saveAgentConnectionAction(
  _previous: AgentResult,
  formData: FormData,
): Promise<AgentResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const existing = await readAgentConfig(ctx)
    const connection = await checkAgentConnection(ctx, {
      provider: readProvider(formData),
      url: field(formData, "url"),
      model: field(formData, "model"),
      secretId: field(formData, "secretId") || null,
    })
    const config = {
      ...connection,
      features: existing?.features ?? {
        reviewRequests: defaultReviewFeature(),
      },
    }

    await tryAgent(config, ctx)
    await writeAgentConfig(ctx, config)
    return {
      message: existing
        ? "Saved. The agent answered."
        : "Saved. The agent answered, and it now reviews every permission request.",
    }
  })

  revalidatePath("/settings")
  revalidatePath("/settings/agent")
  return result
}

export async function testAgentAction(): Promise<AgentResult> {
  const ctx = await requireContext()

  return guarded(async () => {
    const config = await readAgentConfig(ctx)

    if (!config) {
      throw invalid("Set up the agent first.")
    }

    await tryAgent(config, ctx)
    return { message: "The agent answered." }
  })
}

export async function saveReviewFeatureAction(
  _previous: AgentResult,
  formData: FormData,
): Promise<AgentResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const config = await readAgentConfig(ctx)

    if (!config) {
      throw invalid("Set up the agent first.")
    }

    const steps = Number(field(formData, "maxSteps"))
    const seconds = Number(field(formData, "timeoutSeconds"))

    if (
      !Number.isInteger(steps) ||
      steps < AGENT_MIN_STEPS ||
      steps > AGENT_MAX_STEPS
    ) {
      throw invalid(
        `Choose between ${AGENT_MIN_STEPS} and ${AGENT_MAX_STEPS} steps.`,
      )
    }

    const timeoutMs = Math.round(seconds * 1000)

    if (
      !Number.isFinite(seconds) ||
      timeoutMs < AGENT_MIN_TIMEOUT_MS ||
      timeoutMs > AGENT_MAX_TIMEOUT_MS
    ) {
      throw invalid(
        `Choose between ${AGENT_MIN_TIMEOUT_MS / 1000} and ${AGENT_MAX_TIMEOUT_MS / 1000} seconds.`,
      )
    }

    const picks: AgentToolPick[] = formData
      .getAll("tool")
      .flatMap((value) => {
        if (typeof value !== "string") return []
        const slash = value.indexOf("/")
        return slash > 0
          ? [{ serverId: value.slice(0, slash), tool: value.slice(slash + 1) }]
          : []
      })
      .filter(
        (pick) =>
          pick.serverId !== OWN_SERVER_ID ||
          (AGENT_OWN_TOOLS as readonly string[]).includes(pick.tool),
      )

    await writeAgentConfig(ctx, {
      ...config,
      features: {
        reviewRequests: {
          on: field(formData, "on") === "on",
          tools: await checkAgentTools(ctx, picks),
          maxSteps: steps,
          timeoutMs,
        },
      },
    })
    return { message: "Saved." }
  })

  revalidatePath("/settings")
  revalidatePath("/settings/agent")
  return result
}

export async function clearAgentAction(): Promise<AgentResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await writeAgentConfig(ctx, null)
    return {
      message:
        "Removed. Requests are no longer reviewed, and tools at Agent approves ask you.",
    }
  })

  revalidatePath("/settings")
  revalidatePath("/settings/agent")
  return result
}

/** A request's review as its page shows it, and whether it still waits. */
export type ReviewState = { review: ReviewShown | null; pending: boolean }

export async function reviewStateAction(id: string): Promise<ReviewState> {
  const ctx = await requireContext()
  const [review, row] = await Promise.all([
    readReview(ctx, id),
    db().permissionRequest.findFirst({
      where: { id, vaultId: ctx.vaultId },
      select: { status: true, expiresAt: true },
    }),
  ])

  return {
    review,
    pending:
      row !== null &&
      row.status === "pending" &&
      row.expiresAt.getTime() > Date.now(),
  }
}

/** The owner's Try again: the review runs again once this answer is sent. */
export async function retryReviewAction(id: string): Promise<ReviewState> {
  const ctx = await requireContext()

  if (reviewsOn(await readAgentConfig(ctx)) && !reviewUnderWay(ctx, id)) {
    const publicUrl = await publicUrlFor(ctx)
    after(() => reviewRequest(ctx, id, { publicUrl, force: true }))
  }

  const state = await reviewStateAction(id)

  return {
    ...state,
    review: state.review
      ? { ...state.review, status: "running", failure: null, review: null }
      : null,
  }
}

/** What the owner's save of tools on a request's page answers (#251). */
export type GrantResult = ActionState<{ state: ReviewState; added: number }>

/**
 * The owner gives their agent tools on a request's page (#251): the ones
 * it asked for, or any other it could be given for this request, ticked
 * there. They join its tools (as on Settings → AI agent), and the request
 * is reviewed again with them once this answer is sent.
 */
export async function grantReviewToolsAction(
  id: string,
  keys: string[],
): Promise<GrantResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const added = await grantReviewTools(
      ctx,
      id,
      keys.filter((key): key is string => typeof key === "string"),
    )

    if (!reviewUnderWay(ctx, id)) {
      const publicUrl = await publicUrlFor(ctx)
      after(() => reviewRequest(ctx, id, { publicUrl, force: true }))
    }

    const state = await reviewStateAction(id)
    return {
      added: added.length,
      state: {
        ...state,
        review: state.review
          ? {
              ...state.review,
              status: "running" as const,
              failure: null,
              stopped: null,
              review: null,
            }
          : null,
      },
    }
  })

  revalidatePath("/settings/agent")
  return result
}

/** What the owner's save of a tool's rule on a request's page answers. */
export type RuleResult = ActionState<{ state: ReviewState }>

/**
 * The owner's save of a tool call's rule on its request's page (#252):
 * the tool's instructions to their agent as they left them in the box (a
 * review may have filled it in), and with `agentApproves` the asking
 * token's own level for the tool at Agent approves. While the request
 * waits, a decision the agent already made under these instructions is
 * taken as it is when the owner lets it approve (review.ts applyReview);
 * otherwise the request is reviewed again with them once this answer is
 * sent, so a call now at Agent approves may be approved by it.
 */
export async function saveReviewRuleAction(
  id: string,
  instructions: string,
  agentApproves: boolean,
): Promise<RuleResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const publicUrl = await publicUrlFor(ctx)
    const { pending } = await saveReviewRule(ctx, id, {
      instructions: typeof instructions === "string" ? instructions : "",
      agentApproves: agentApproves === true,
      publicUrl,
    })
    const again =
      pending &&
      reviewsOn(await readAgentConfig(ctx)) &&
      !reviewUnderWay(ctx, id) &&
      !(agentApproves === true && (await applyReview(ctx, id, { publicUrl })))

    if (again) {
      after(() => reviewRequest(ctx, id, { publicUrl, force: true }))
    }

    const state = await reviewStateAction(id)
    return {
      state:
        again && state.review
          ? {
              ...state,
              review: {
                ...state.review,
                status: "running" as const,
                failure: null,
                stopped: null,
                review: null,
              },
            }
          : state,
    }
  })

  revalidatePath("/settings/agent")
  revalidatePath("/tokens", "layout")
  return result
}

/**
 * The owner's rule for their agent and one tool, from a token's page or
 * Settings → AI agent: its instructions (#252; empty clears them) and
 * whether it reviews the tool's calls (#254), each only when given.
 */
export async function saveToolRuleAction(
  serverId: string,
  tool: string,
  change: { instructions?: string; review?: boolean },
): Promise<ActionState> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    await writeToolRule(ctx, String(serverId), String(tool), {
      ...(typeof change?.instructions === "string"
        ? { instructions: change.instructions }
        : {}),
      ...(typeof change?.review === "boolean" ? { review: change.review } : {}),
    })
    return {}
  })

  revalidatePath("/settings/agent")
  revalidatePath("/tokens", "layout")
  return result
}

/**
 * The owner's switch for their agent's reviews of a request's tool, on
 * its page (#254): off at once, asking nothing, whether a review runs or
 * not (one under way then never approves: permission-cover.ts
 * agentCovers); on by the same press, and then, while the request waits,
 * it is reviewed once this answer is sent.
 */
export async function setRequestToolReviewAction(
  id: string,
  review: boolean,
): Promise<RuleResult> {
  const ctx = await requireContext()

  const result = await guarded(async () => {
    const publicUrl = await publicUrlFor(ctx)
    const { pending } = await setRequestToolReview(ctx, id, {
      review: review === true,
      publicUrl,
    })
    const again =
      review === true &&
      pending &&
      reviewsOn(await readAgentConfig(ctx)) &&
      !reviewUnderWay(ctx, id)

    if (again) {
      after(() => reviewRequest(ctx, id, { publicUrl, force: true }))
    }

    const state = await reviewStateAction(id)
    return {
      state: again
        ? {
            ...state,
            review: {
              ...(state.review ?? {
                stale: false,
                startedAt: new Date(),
                finishedAt: null,
                stats: null,
              }),
              status: "running" as const,
              failure: null,
              stopped: null,
              review: null,
            },
          }
        : state,
    }
  })

  revalidatePath("/settings/agent")
  revalidatePath("/tokens", "layout")
  return result
}
