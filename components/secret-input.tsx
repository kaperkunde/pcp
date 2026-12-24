import type { ComponentProps } from "react"
import { Input } from "@kaperkunde/ui/input"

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
