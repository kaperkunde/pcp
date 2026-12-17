"use client"

import { useState, useTransition } from "react"

import { Button } from "@kaperkunde/ui/button"
import { FormError } from "@kaperkunde/ui/form-status"
import { Textarea } from "@kaperkunde/ui/input"
import { saveToolInstructionsAction } from "@/lib/actions/agent"

/**
 * Your instructions to your AI agent for one tool (#252): what to approve
 * and what to flag when it reviews the tool's calls, at Ask or Agent. One
 * text per tool, whichever token calls it.
 */
export function AgentToolInstructions({
  serverId,
  tool,
  label,
  initial,
  maxChars,
  locked = false,
  title,
}: {
  serverId: string
  tool: string
  label: string
  initial: string
  maxChars: number
  locked?: boolean
  /** What the fold says, in place of whether there are any. */
  title?: React.ReactNode
}) {
  const [text, setText] = useState(initial)
  const [saved, setSaved] = useState(initial)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  return (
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
            const result = await saveToolInstructionsAction(
              serverId,
              tool,
              text,
            )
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
          <FormError error={error} />
        </div>
      </form>
    </details>
  )
}
