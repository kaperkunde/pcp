"use client"

import { Bot, LoaderCircle } from "lucide-react"
import { useRouter } from "next/navigation"
import { useEffect, useState, useTransition } from "react"

import { AgentToolPicker } from "@/components/agent-tool-picker"
import { Badge } from "@kaperkunde/ui/badge"
import { Button } from "@kaperkunde/ui/button"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox, Textarea } from "@kaperkunde/ui/input"
import {
  grantReviewToolsAction,
  retryReviewAction,
  reviewStateAction,
  saveReviewRuleAction,
  setRequestToolReviewAction,
  type ReviewState,
} from "@/lib/actions/agent"
import type { ReviewToolChoices } from "@/lib/core/agent/grant"
import type { ReviewRule } from "@/lib/core/agent/request-rule"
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
 * What the agent wrote is shown as plain text. For a tool call, below it
 * at all times, running or not, the switch for its reviews of the tool
 * (#254): Disable auto-review for this tool, at one press, which the agent
 * may also suggest; once off, the way to turn it back on. Where the agent
 * suggests always allowing the tool, a line says so and names the answer
 * below that does it: no button of its own.
 */
export function PermissionReview({
  id,
  initial,
  pending,
  waiting = pending,
  tools = null,
  rule = null,
  agentOn = false,
}: {
  id: string
  initial: ReviewShown | null
  /** A review of this version is under way or due. */
  pending: boolean
  /** The request still waits for an answer. */
  waiting?: boolean
  /** What it could be given for this request, while it waits (#251). */
  tools?: ReviewToolChoices | null
  /** The tool's instructions and level, for a tool call (#252). */
  rule?: ReviewRule | null
  /** Your agent reviews requests: Agent approves can be turned on. */
  agentOn?: boolean
}) {
  const router = useRouter()
  const [state, setState] = useState<ReviewState>({
    review: initial,
    pending: waiting,
  })
  const [retrying, startRetry] = useTransition()
  const [reviewOn, setReviewOn] = useState(rule?.review !== false)
  const review = state.review
  const running =
    reviewOn && (review === null ? pending : review.status === "running")

  const suggestsAlways =
    !running &&
    reviewOn &&
    state.pending &&
    review?.stale === false &&
    review.review?.suggestAlways === true &&
    rule?.alwaysOffered === true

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

  if (review === null && !pending && !(rule && !reviewOn && state.pending)) {
    return null
  }

  return (
    <section
      aria-label="Your AI agent's review"
      className={cn(
        "flex flex-col gap-3 rounded-xl bg-secondary/50 p-4 ring-1 ring-separator",
        running && "bg-primary/5 ring-primary/30",
      )}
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
            Reviewing this request… you can answer below without waiting.
          </span>
        ) : review?.review ? (
          <>
            {review.review.deferred ? (
              <Badge variant="warning">Hands it to you</Badge>
            ) : (
              <Badge
                variant={RECOMMENDATION[review.review.recommendation].variant}
              >
                {RECOMMENDATION[review.review.recommendation].label}
              </Badge>
            )}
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

      {!running && review?.review?.deferred ? (
        <p className="text-sm text-muted-foreground">
          It recommends nothing: decide as usual below.
        </p>
      ) : null}

      {!running && review?.review ? (
        <div className="flex flex-col gap-2 text-sm">
          <p
            className="break-words whitespace-pre-line"
            data-testid={
              review.review.deferred ? "agent-deferral-reason" : undefined
            }
          >
            {review.review.summary}
          </p>
          <ReviewList title="Why" items={review.review.reasons} />
          <ReviewList title="Risks" items={review.review.risks} />
          {review.review.looked.length > 0 ? (
            <p className="text-xs text-muted-foreground">
              Looked at: {review.review.looked.join(", ")}
            </p>
          ) : null}
          {review.review.requestCut ? (
            <p className="text-xs text-muted-foreground">
              This request is longer than your agent reads: it saw only the
              start, so it does not approve this itself. Read the end yourself.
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

      {suggestsAlways && rule ? (
        <p className="text-sm" role="note" data-testid="agent-suggests-always">
          Your agent suggests always allowing {rule.label}: it judges that no
          call of it does harm. The request it read may have shaped that. If you
          agree, answer <strong>Always allow</strong> below, and{" "}
          {rule.tokenName} uses it without asking you. Nothing changes until you
          do.
        </p>
      ) : null}

      {!running && review?.failure ? (
        <p className="text-sm text-muted-foreground" role="note">
          No review: {review.failure}
        </p>
      ) : null}

      {!running && review?.stopped ? (
        <p className="text-sm text-muted-foreground" role="note">
          {review.stopped}
        </p>
      ) : null}

      {!running && review?.stats ? (
        <p className="text-xs text-muted-foreground">
          {statsLine(review.stats)}
        </p>
      ) : null}

      {!running && rule && (review?.review || rule.instructions) ? (
        <ReviewRuleForm
          key={`${review?.finishedAt ? String(review.finishedAt) : ""}:${rule.level}:${reviewOn}`}
          id={id}
          rule={rule}
          agentOn={agentOn && reviewOn}
          pending={state.pending}
          review={review?.review ?? null}
          onSaved={setState}
        />
      ) : null}

      {!running && reviewOn && state.pending && tools ? (
        <ReviewTools
          id={id}
          asks={review?.review?.asks ?? []}
          tools={tools}
          onGranted={setState}
        />
      ) : null}

      {!running &&
      reviewOn &&
      agentOn &&
      state.pending &&
      (review?.failure ||
        review?.stale ||
        (review?.review?.deferred && review.review.deferred !== "agent")) ? (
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
                    stopped: null,
                    stats: null,
                  },
                })
              })
            }
          >
            Review again
          </Button>
        </div>
      ) : null}

      {rule ? (
        <ReviewSwitch
          id={id}
          label={rule.label}
          on={reviewOn}
          suggested={
            reviewOn &&
            !running &&
            !suggestsAlways &&
            review?.review?.suggestOff === true
          }
          pending={state.pending}
          onSwitched={(on, next) => {
            setReviewOn(on)
            setState(next)
          }}
        />
      ) : null}
    </section>
  )
}

/** What a review spent, numbers only (#263). */
function statsLine(stats: NonNullable<ReviewShown["stats"]>): string {
  const plural = (count: number, one: string) =>
    `${count.toLocaleString("en")} ${one}${count === 1 ? "" : "s"}`
  const tokens = stats.promptTokens + stats.completionTokens

  return [
    `${(stats.ms / 1_000).toFixed(1)} s`,
    plural(stats.turns, "turn"),
    plural(stats.toolCalls, "tool call"),
    ...(tokens > 0 ? [plural(tokens, "token")] : []),
  ].join(" · ")
}

/**
 * Your switch for your agent's reviews of a tool call's tool (#254): off
 * at one press, whether a review runs or not (one under way then never
 * approves), for every token's calls of the tool; its suggestion to stop
 * is this same press. Off, the way to turn it back on, which reviews the
 * waiting request again.
 */
function ReviewSwitch({
  id,
  label,
  on,
  suggested,
  pending,
  onSwitched,
}: {
  id: string
  label: string
  on: boolean
  /** Your agent suggests it need not review the tool's calls. */
  suggested: boolean
  pending: boolean
  onSwitched: (on: boolean, state: ReviewState) => void
}) {
  const router = useRouter()
  const [saving, startSave] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function turn(next: boolean) {
    startSave(async () => {
      setError(null)
      const result = await setRequestToolReviewAction(id, next)

      if (result.status === "ok") {
        onSwitched(next, result.state)
        router.refresh()
      } else if (result.status === "error") {
        setError(result.error)
      }
    })
  }

  return (
    <div className="flex flex-col gap-2 border-t border-separator pt-3 text-sm">
      {on && suggested ? (
        <p className="text-muted-foreground" role="note">
          Your agent suggests it need not review calls of {label}: you would
          decide them yourself, as your levels say.
        </p>
      ) : null}
      {on ? null : (
        <p className="text-muted-foreground" role="note">
          Auto-review is off for {label}: your agent leaves its calls to you
          {pending ? ", this one included" : ""}.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {on ? (
          <Button
            type="button"
            size="sm"
            variant={suggested ? "default" : "ghost"}
            disabled={saving}
            onClick={() => turn(false)}
          >
            Disable auto-review for this tool
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={saving}
            onClick={() => turn(true)}
          >
            Turn auto-review back on
          </Button>
        )}
        <FormError error={error} />
      </div>
    </div>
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

/**
 * A tool call's review as a standing rule (#252): your instructions to
 * your agent for the tool, filled in with what it suggests when you have
 * none (its words, which the request it read may have shaped: read them),
 * and Let your agent approve it from now on, which puts the asking token
 * at Agent approves for the tool and saves the instructions with it.
 * Nothing is saved until you press a button.
 */
function ReviewRuleForm({
  id,
  rule,
  agentOn,
  pending,
  review,
  onSaved,
}: {
  id: string
  rule: ReviewRule
  agentOn: boolean
  pending: boolean
  review: ReviewShown["review"]
  onSaved: (state: ReviewState) => void
}) {
  const router = useRouter()
  const suggested = review?.suggested ?? null
  const [text, setText] = useState(rule.instructions ?? suggested ?? "")
  const [saving, startSave] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const offerAgent = agentOn && !rule.grouped && rule.level !== "agent"
  const approving = review?.recommendation === "approve"

  function save(agentApproves: boolean) {
    startSave(async () => {
      setError(null)
      setNote(null)
      const result = await saveReviewRuleAction(id, text, agentApproves)

      if (result.status === "ok") {
        setNote(
          agentApproves
            ? `Your agent approves ${rule.label} for ${rule.tokenName} from now on.`
            : text.trim()
              ? "Instructions saved."
              : "Instructions cleared.",
        )
        onSaved(result.state)
        router.refresh()
      } else if (result.status === "error") {
        setError(result.error)
      }
    })
  }

  return (
    <details
      className="flex flex-col gap-2 border-t border-separator pt-3"
      open={(approving && offerAgent) || suggested !== null}
    >
      <summary className="cursor-pointer text-sm font-semibold">
        {approving && offerAgent
          ? `Let your agent approve ${rule.label} from now on`
          : `Your agent's instructions for ${rule.label}`}
      </summary>
      <div className="mt-2 flex flex-col gap-2">
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-muted-foreground">
            {rule.instructions
              ? "Your instructions for this tool, which every review of its calls follows."
              : suggested
                ? "Your agent suggests these instructions for reviewing this tool's calls, in its own words, which the request it read may have shaped. Read and change them before you save."
                : "What your agent should approve and what it should flag when it reviews this tool's calls."}
          </span>
          <Textarea
            name="instructions"
            aria-label={`Instructions for ${rule.label}`}
            rows={4}
            maxLength={rule.maxChars}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        {rule.instructions && suggested && suggested !== rule.instructions ? (
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>It suggests, in its own words:</span>
            <span className="break-words whitespace-pre-line">{suggested}</span>
            <div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setText(suggested)}
              >
                Use its suggestion
              </Button>
            </div>
          </div>
        ) : null}
        {rule.level === "agent" ? (
          <p className="text-xs text-muted-foreground">
            Your agent approves {rule.label} for {rule.tokenName} already.
          </p>
        ) : rule.grouped ? (
          <p className="text-xs text-muted-foreground">
            This tool&apos;s level depends on an argument, so your agent never
            approves its calls by itself; its reviews still follow these
            instructions.
          </p>
        ) : offerAgent ? (
          <p className="text-xs text-muted-foreground">
            For {rule.tokenName}: its calls of {rule.label} go to your agent,
            which runs the ones it approves by these instructions and leaves the
            rest to you
            {pending ? ", this one included" : ""}. You can change it on the
            token&apos;s page.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {offerAgent ? (
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => save(true)}
            >
              Let your agent approve it from now on
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={saving}
            onClick={() => save(false)}
          >
            {saving ? "Saving…" : "Save instructions"}
          </Button>
          <FormError error={error} />
          <FormNote message={note} />
        </div>
      </div>
    </details>
  )
}
