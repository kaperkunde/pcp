"use client"

import { Bot, LoaderCircle } from "lucide-react"
import { useRouter } from "next/navigation"
import { useEffect, useState, useTransition } from "react"

import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import {
  retryReviewAction,
  reviewStateAction,
  type ReviewState,
} from "@/lib/actions/agent"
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
}: {
  id: string
  initial: ReviewShown | null
  pending: boolean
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
