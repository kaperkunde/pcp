"use client"

import { useState, useTransition } from "react"

import { Button } from "@kaperkunde/ui/button"
import { FormError } from "@kaperkunde/ui/form-status"
import { Checkbox, Textarea } from "@kaperkunde/ui/input"
import { saveToolRuleAction } from "@/lib/actions/agent"

/**
 * Your rule for your AI agent and one tool: whether it reviews the tool's
 * calls at all (auto-review, #254: on unless you turn it off, saved as you
 * tick it), and your instructions for those reviews (#252): what to
 * approve and what to flag, at Ask or Agent. One rule per tool, whichever
 * token calls it.
 */
export function AgentToolInstructions({
  serverId,
  tool,
  label,
  initial,
  review: initialReview = true,
  maxChars,
  locked = false,
  title,
}: {
  serverId: string
  tool: string
  label: string
  initial: string
  /** Your agent reviews the tool's calls. */
  review?: boolean
  maxChars: number
  locked?: boolean
  /** What the fold says, in place of whether there are any. */
  title?: React.ReactNode
}) {
  const [text, setText] = useState(initial)
  const [saved, setSaved] = useState(initial)
  const [review, setReview] = useState(initialReview)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function switchReview(next: boolean) {
    // At once, outside the transition, so the box shows what you ticked
    // while it saves; put back if the save is refused.
    const before = review
    setReview(next)
    startTransition(async () => {
      const result = await saveToolRuleAction(serverId, tool, {
        review: next,
      })
      if (result.status === "error") {
        setReview(before)
        setError(result.error)
      } else {
        setError(null)
      }
    })
  }

  return (
    <>
      <label
        className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground"
        title="Your AI agent reviews this tool's calls. Off, it leaves them to you."
      >
        <Checkbox
          checked={review}
          disabled={locked || pending}
          aria-label={`Auto-review for ${label}`}
          onChange={(event) => switchReview(event.target.checked)}
        />
        Auto-review
      </label>
      <details className="basis-full text-[13px]">
        <summary className="cursor-pointer text-muted-foreground">
          {title ??
            (saved
              ? "Your agent's instructions"
              : "Add instructions for your agent")}
        </summary>
        <form
          className="mt-2 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            startTransition(async () => {
              const result = await saveToolRuleAction(serverId, tool, {
                instructions: text,
              })
              if (result.status === "error") {
                setError(result.error)
              } else {
                setError(null)
                setSaved(text.trim())
              }
            })
          }}
        >
          <Textarea
            aria-label={`Instructions for ${label}`}
            rows={3}
            maxLength={maxChars}
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="What your agent should approve and what it should flag when it reviews this tool's calls."
            disabled={locked || pending}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              variant="secondary"
              disabled={locked || pending || text.trim() === saved}
            >
              {pending ? "Saving…" : "Save instructions"}
            </Button>
            <span className="text-xs text-muted-foreground">
              For every token&apos;s calls of this tool.
            </span>
          </div>
        </form>
      </details>
      <FormError error={error} className="basis-full" />
    </>
  )
}
