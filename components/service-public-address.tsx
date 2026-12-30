"use client"

import { useActionState } from "react"

import { Badge } from "@kaperkunde/ui/badge"
import { CopyButton } from "@kaperkunde/ui/copy-button"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox } from "@kaperkunde/ui/input"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import type { ServerActionResult } from "@/lib/actions/servers"
import { setServicePublicAction } from "@/lib/actions/services"

/**
 * A service's public address on its page (lib/core/services/publication.ts):
 * turned on once the owner ticked what it opens, shown to copy, turned off.
 */
export function ServicePublicAddress({
  serviceId,
  name,
  url,
  answers,
  port,
  auth,
}: {
  serviceId: string
  name: string
  /** Where clients connect; null: it is not public. */
  url: string | null
  answers: boolean
  port: number
  /** Whether it asks who calls, as far as its definition says. */
  auth: string
}) {
  const [result, action] = useActionState<ServerActionResult, FormData>(
    setServicePublicAction,
    { status: "idle" },
  )

  return (
    <ListSection
      id="public-address"
      title="Public address"
      description={`For apps outside that should use ${name} directly: PCP passes their requests on through its own address, so the SSH server needs no port open for it. Your assistants do not need this.`}
      data-testid="service-public-address"
    >
      <List>
        {url ? (
          <ListRow
            title={
              <span className="flex flex-wrap items-center gap-2">
                Reachable from outside
                {answers ? null : (
                  <Badge variant="warning">Not answering now</Badge>
                )}
              </span>
            }
            description={
              <>
                <code
                  className="block font-mono text-xs break-all"
                  data-testid="public-address-url"
                >
                  {url}
                </code>
                <span className="mt-1 block">
                  {answers
                    ? `Share it as you would a password. It leads to everything on the service's port ${port}. ${auth}.`
                    : "It answers again by itself once the service is started and turned on, and its SSH server is checked."}
                </span>
              </>
            }
            trailing={<CopyButton value={url} label="Copy address" />}
          />
        ) : (
          <ListRow
            title="Not reachable from outside"
            description="Only PCP reaches it, for your assistants, at the levels you set."
          />
        )}
      </List>
      <form
        action={action}
        className="flex flex-col gap-3 px-1"
        onSubmit={(event) => {
          if (
            url &&
            !window.confirm(
              `Turn off ${name}'s public address? It stops working for everyone who uses it, and turning it on again makes another one.`,
            )
          ) {
            event.preventDefault()
          }
        }}
      >
        <input type="hidden" name="id" value={serviceId} />
        {url ? null : (
          <>
            <input type="hidden" name="public" value="on" />
            <label className="flex items-start gap-2 text-sm">
              <Checkbox name="understood" value="on" required />
              <span>
                Anyone who has the address can use everything the service
                answers on its port {port}, without your levels and without PCP
                asking you. {auth}.
              </span>
            </label>
          </>
        )}
        <FormError error={result.status === "error" ? result.error : null} />
        <FormNote message={result.status === "ok" ? result.message : null} />
        <div>
          <SubmitButton
            variant={url ? "secondary" : "default"}
            pendingText={url ? "Turning it off…" : "Turning it on…"}
          >
            {url ? "Turn off" : "Make it public"}
          </SubmitButton>
        </div>
      </form>
    </ListSection>
  )
}
