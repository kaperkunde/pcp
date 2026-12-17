"use client"

import { Bot, LoaderCircle } from "lucide-react"
import { useRouter } from "next/navigation"
import { useEffect, useState, useTransition } from "react"

import { AgentToolPicker } from "@/components/agent-tool-picker"
import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import { FormError } from "@kaperkunde/ui/form-status"
import { Checkbox } from "@kaperkunde/ui/input"
import {
  grantReviewToolsAction,
  retryReviewAction,
  reviewStateAction,
  type ReviewState,
} from "@/lib/actions/agent"
import type { ReviewToolChoices } from "@/lib/core/agent/grant"
import type { ReviewShown } from "@/lib/core/agent/review"
import { cn } from "@/lib/utils"

const POLL_MS = 2_000

const RECOMMENDATION: Record<
  NonNullable<ReviewShown["review"]>["recommendation"],
  { label: string; variant: "default" | "destructive" | "warning" }
> = {
  approve: { label: "Recommends approving", variant: "default" },
  decline: { label: "Recommends declining", variant: "destructive" },
  needs_you: { label: "Leaves it to you", variant: "warning" },
}

/**
 * Your AI agent's review of a request (#237), above the usual answers:
 * while it runs, a line that says so (the request below can be answered
 * at once); then its summary, recommendation, reasons and risks. The page
 * asks for its state every two seconds while it runs and the tab is in
 * view, and reloads once the request stops waiting (the agent allowed it).
 * What the agent wrote is shown as plain text.
 */
export function PermissionReview({
  id,
  initial,
  pending,
  tools = null,
}: {
  id: string
  initial: ReviewShown | null
  pending: boolean
  /** What it could be given for this request, while it waits (#251). */
  tools?: ReviewToolChoices | null
}) {
  const router = useRouter()
  const [state, setState] = useState<ReviewState>({
    review: initial,
    pending,
  })
  const [retrying, startRetry] = useTransition()
  const review = state.review
  const running = review === null ? pending : review.status === "running"

  useEffect(() => {
    if (!running || !state.pending) return

    let stopped = false
    const tick = async () => {
      if (document.visibilityState !== "visible") return

      try {
        const next = await reviewStateAction(id)
        if (stopped) return
        setState(next)
        if (!next.pending) router.refresh()
      } catch {
        // The next tick tries again.
      }
    }
    const timer = window.setInterval(tick, POLL_MS)

    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [id, running, state.pending, router])

  if (review === null && !pending) {
    return null
  }

  return (
    <section
      aria-label="Your AI agent's review"
      className="flex flex-col gap-3 rounded-xl bg-secondary/50 p-4 ring-1 ring-separator"
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Bot aria-hidden className="size-4 text-muted-foreground" />
        <span className="font-semibold">Your AI agent</span>
        {running ? (
          <span
            className="flex items-center gap-1.5 text-muted-foreground"
            role="status"
          >
            <LoaderCircle aria-hidden className="size-4 animate-spin" />
            Reviewing… you can answer below without waiting.
          </span>
        ) : review?.review ? (
          <>
            <Badge
              variant={RECOMMENDATION[review.review.recommendation].variant}
            >
              {RECOMMENDATION[review.review.recommendation].label}
            </Badge>
            {review.review.approved ? (
              <Badge variant="secondary">Approved and ran it</Badge>
            ) : null}
            {review.stale ? (
              <span className="text-xs text-muted-foreground">
                Reviewed before the assistant changed the request.
              </span>
            ) : null}
          </>
        ) : null}
      </div>

      {!running && review?.review ? (
        <div className="flex flex-col gap-2 text-sm">
          <p className="break-words whitespace-pre-line">
            {review.review.summary}
          </p>
          <ReviewList title="Why" items={review.review.reasons} />
          <ReviewList title="Risks" items={review.review.risks} />
          {review.review.looked.length > 0 ? (
            <p className="text-xs text-muted-foreground">
              Looked at: {review.review.looked.join(", ")}
            </p>
          ) : null}
          {review.review.cut ? (
            <p className="text-xs text-muted-foreground">
              A limit cut its research short, so it does not approve this
              itself.
            </p>
          ) : null}
        </div>
      ) : null}

      {!running && review?.failure ? (
        <p className="text-sm text-muted-foreground" role="note">
          No review: {review.failure}
        </p>
      ) : null}

      {!running && state.pending && tools ? (
        <ReviewTools
          id={id}
          asks={review?.review?.asks ?? []}
          tools={tools}
          onGranted={setState}
        />
      ) : null}

      {!running && state.pending && (review?.failure || review?.stale) ? (
        <div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={retrying}
            onClick={() =>
              startRetry(async () => {
                const next = await retryReviewAction(id)
                setState({
                  ...next,
                  review: next.review ?? {
                    status: "running",
                    stale: false,
                    startedAt: new Date(),
                    finishedAt: null,
                    review: null,
                    failure: null,
                  },
                })
              })
            }
          >
            Review again
          </Button>
        </div>
      ) : null}
    </section>
  )
}

function ReviewList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null

  return (
    <div>
      <p className={cn("text-xs font-semibold text-muted-foreground")}>
        {title}
      </p>
      <ul className="m-0 list-disc pl-5">
        {items.map((item, index) => (
          <li key={index} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * The tools your agent asked for while it reviewed (#251), each with its
 * reason, unticked; and every other tool it could be given for this
 * request, with a search box. Nothing it asked for is given until you
 * tick it and save; what you tick joins its tools and it reviews again.
 */
function ReviewTools({
  id,
  asks,
  tools,
  onGranted,
}: {
  id: string
  asks: NonNullable<ReviewShown["review"]>["asks"]
  tools: ReviewToolChoices
  onGranted: (state: ReviewState) => void
}) {
  const [saving, startSave] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const given = new Set(tools.given)
  const open = asks.filter((ask) => !given.has(ask.key))
  const asked = new Set(open.map((ask) => ask.key))
  const servers = tools.servers
    .map((server) => ({
      ...server,
      tools: server.tools.filter(
        (tool) => !asked.has(`${server.serverId}/${tool.name}`),
      ),
    }))
    .filter((server) => server.tools.length > 0)
  const count = tools.servers.reduce(
    (sum, server) => sum + server.tools.length,
    0,
  )

  if (count === 0) {
    return null
  }

  return (
    <form
      aria-label="Your agent's tools"
      className="flex flex-col gap-3 border-t border-separator pt-3"
      onSubmit={(event) => {
        event.preventDefault()
        const keys = new FormData(event.currentTarget)
          .getAll("tool")
          .filter((value): value is string => typeof value === "string")

        startSave(async () => {
          setError(null)
          const result = await grantReviewToolsAction(id, keys)

          if (result.status === "ok") {
            onGranted(result.state)
          } else if (result.status === "error") {
            setError(result.error)
          }
        })
      }}
    >
      {open.length > 0 ? (
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="text-sm font-semibold">
            It asks to use {open.length === 1 ? "a tool" : "these tools"}
          </legend>
          <p className="text-xs text-muted-foreground">
            In its own words, which the request it read may have shaped. Tick
            what you are happy for it to use.
          </p>
          {open.map((ask) => (
            <label
              key={ask.key}
              className="flex cursor-pointer items-start gap-2 text-sm"
            >
              <Checkbox
                name="tool"
                value={ask.key}
                aria-label={ask.label}
                className="mt-0.5"
              />
              <span className="min-w-0">
                <code className="text-[13px] break-all">{ask.label}</code>
                {ask.reason ? (
                  <span className="block break-words whitespace-pre-line text-muted-foreground">
                    {ask.reason}
                  </span>
                ) : null}
              </span>
            </label>
          ))}
        </fieldset>
      ) : null}

      <details className="flex flex-col gap-2">
        <summary className="cursor-pointer text-sm font-medium">
          Its tools for this request ({tools.given.length} of {count})
        </summary>
        <div className="mt-2 flex flex-col gap-2">
          <p className="text-xs text-muted-foreground">
            Read tools the asking token may use. What you tick joins its tools
            on Settings → AI agent; what they answer is sent to your
            agent&apos;s provider.
          </p>
          <AgentToolPicker servers={servers} picked={[]} locked={tools.given} />
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" variant="secondary" disabled={saving}>
          {saving ? "Saving…" : "Give it the ticked tools and review again"}
        </Button>
        <FormError error={error} />
      </div>
    </form>
  )
}
