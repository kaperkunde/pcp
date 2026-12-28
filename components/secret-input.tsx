"use client"

import {
  type ComponentProps,
  type KeyboardEventHandler,
  type Ref,
  useState,
} from "react"
import { Input, Textarea } from "@kaperkunde/ui/input"

import { secretFieldHints } from "@/components/secret-field-hints"
import { cn } from "@/lib/utils"

/**
 * One line for a third-party secret's value, shown as dots. A text field,
 * never `type="password"`: Safari takes any password field on PCP's site for
 * PCP's own sign-in, fills the saved password in and offers to save what was
 * typed, whatever `autocomplete` says. So the dots are drawn by CSS, and
 * `autocomplete` is `off`: `new-password` would invite a password manager
 * back. The owner can still fill one in by hand from their password manager.
 */
export function SecretInput({
  className,
  ...props
}: Omit<ComponentProps<typeof Input>, "type" | "autoComplete">) {
  return (
    <Input
      {...secretFieldHints}
      {...props}
      type="text"
      autoComplete="off"
      className={cn("[-webkit-text-security:disc]", className)}
    />
  )
}

/**
 * A new secret's value, held by the form: one line as SecretInput, or
 * several with `lines` and from the moment something of several lines is
 * pasted. A private key's lines are part of it, and a one-line field drops
 * them without a word.
 */
export function SecretValueInput({
  value,
  onValueChange,
  lines = false,
  fieldRef,
  onKeyDown,
  ...props
}: {
  id: string
  name?: string
  disabled?: boolean
  value: string
  onValueChange: (value: string) => void
  lines?: boolean
  fieldRef?: Ref<HTMLInputElement & HTMLTextAreaElement>
  /** Of the one-line field: in the other, Enter starts a line. */
  onKeyDown?: KeyboardEventHandler
}) {
  const [pasted, setPasted] = useState(false)

  if (lines || pasted) {
    return (
      <Textarea
        {...secretFieldHints}
        {...props}
        ref={fieldRef}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        autoComplete="off"
        autoFocus={pasted}
        rows={4}
        className="font-mono [-webkit-text-security:disc]"
      />
    )
  }

  return (
    <SecretInput
      {...props}
      ref={fieldRef}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      onPaste={(event) => {
        const text = event.clipboardData.getData("text/plain").trim()

        if (/[\r\n]/.test(text)) {
          event.preventDefault()
          onValueChange(text)
          setPasted(true)
        }
      }}
      onKeyDown={onKeyDown}
    />
  )
}
