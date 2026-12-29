"use client"

import Link from "next/link"
import { useActionState, useEffect, useRef, useState } from "react"

import { OwnerConfirmFields } from "@/components/owner-confirm-fields"
import { ServerScopeFields } from "@/components/server-scope-fields"
import {
  SearchTheWebRow,
  TOKEN_OPTION_NAMES,
  TokenOptionRow,
} from "@/components/token-options"
import { Disclosure } from "@kaperkunde/ui/disclosure"
import { FormError } from "@kaperkunde/ui/form-status"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { SwitchRow } from "@kaperkunde/ui/switch"
import {
  giveServiceAccessAction,
  takeServiceAccessAction,
} from "@/lib/actions/services"
import type { ServerActionResult } from "@/lib/actions/servers"
import type { ServerKind } from "@/lib/core/servers"
import type {
  PcpAccessState,
  PcpVariables,
} from "@/lib/core/services/pcp-access"

/** What the owner's pages hand in to offer a service access to PCP. */
export type PcpAccessSetup = {
  servers: Array<{ id: string; name: string; kind?: ServerKind }>
  /** The vault's name, the account a password manager knows. */
  username: string
  /** PCP's MCP address, filled in. */
  url: string
}

/**
 * A service's own access to PCP (lib/core/services/pcp-access.ts): what the
 * API token PCP makes for it reaches, and the owner's password. Sits in a
 * form of its caller's; `give` is its switch, which a page that is about
 * nothing else leaves out (`required`). The fields are read by
 * pcpAccessFrom (lib/server/service-input.ts).
 */
export function PcpAccessFields({
  idPrefix,
  setup,
  tokenName,
  variables,
  required = false,
  error,
}: {
  idPrefix: string
  setup: PcpAccessSetup
  tokenName: string
  variables: PcpVariables
  required?: boolean
  error: string | null
}) {
  const [give, setGive] = useState(true)
  const root = useRef<HTMLDivElement>(null)

  // React resets a form once its action answered: after a mistyped password
  // the switches would silently go back to what they started at. Only the
  // password is emptied.
  useEffect(() => {
    const form = root.current?.closest("form")

    if (!form) return

    const keep = (event: Event) => {
      event.preventDefault()
      const password = form.querySelector<HTMLInputElement>(
        'input[name="password"]',
      )
      if (password) password.value = ""
    }

    form.addEventListener("reset", keep)
    return () => form.removeEventListener("reset", keep)
  }, [])

  return (
    <div ref={root} className="flex flex-col gap-5" data-testid="pcp-access">
      {required ? (
        <input type="hidden" name="pcp.give" value="on" />
      ) : (
        <List>
          <SwitchRow
            id={`${idPrefix}-give`}
            name="pcp.give"
            label="Let what runs in it use PCP"
            description={`PCP makes an API token for this service alone and hands it over as ${variables.token}, with PCP's address as ${variables.address}. You never see or copy it.`}
            checked={give}
            onChange={(event) => setGive(event.target.checked)}
          />
        </List>
      )}
      {give || required ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Token name"
              htmlFor={`${idPrefix}-name`}
              hint="How you find it under Assistants, to change or revoke it."
            >
              <Input
                id={`${idPrefix}-name`}
                name="pcp.name"
                defaultValue=""
                placeholder={tokenName}
                maxLength={80}
                autoComplete="off"
              />
            </Field>
            <Field
              label="PCP's address"
              htmlFor={`${idPrefix}-url`}
              hint="It must be reachable from the SSH server."
            >
              <Input
                id={`${idPrefix}-url`}
                name="pcp.url"
                type="url"
                defaultValue={setup.url}
                required
                maxLength={500}
                spellCheck={false}
                autoComplete="off"
                className="font-mono"
              />
            </Field>
          </div>
          <ServerScopeFields servers={setup.servers} />
          <List>
            <SwitchRow
              id={`${idPrefix}-read`}
              name="pcp.read"
              label="Reading tools run without asking"
              description="The tools of those servers that only read, as they are now. Tools that write or delete ask you first, and so do new ones; a level you set for all tokens stays. Speaking and listening in a voice call always work."
              defaultChecked
            />
          </List>
          <Disclosure
            title="More options"
            description="Memories, web pages and search, code, files, API endpoints, wrappers"
            className="bg-field"
            contentClassName="gap-0 divide-y divide-separator p-0"
          >
            {TOKEN_OPTION_NAMES.map((option) => (
              <TokenOptionRow
                key={option}
                option={option}
                id={`${idPrefix}-${option}`}
              />
            ))}
            <SearchTheWebRow id={`${idPrefix}-search`} />
          </Disclosure>
          <OwnerConfirmFields
            idPrefix={idPrefix}
            username={setup.username}
            error={error}
            autoPrompt={false}
          />
        </>
      ) : null}
    </div>
  )
}

/**
 * A service's access to PCP on its page: given, given again with a new
 * token, or taken away. Its levels are the token's, on its own page.
 */
export function ServicePcpAccess({
  serviceId,
  name,
  access,
  defaults,
  stopped,
  setup,
}: {
  serviceId: string
  name: string
  access: PcpAccessState
  /** The variables to start from, where its definition names none. */
  defaults: PcpVariables
  stopped: boolean
  setup: PcpAccessSetup
}) {
  const [given, give] = useActionState<ServerActionResult, FormData>(
    giveServiceAccessAction,
    { status: "idle" },
  )
  const [taken, take] = useActionState<ServerActionResult, FormData>(
    takeServiceAccessAction,
    { status: "idle" },
  )
  const { token } = access
  const variables = access.variables ?? defaults
  const error = given.status === "error" ? given.error : null
  const said =
    given.status === "ok"
      ? given.message
      : taken.status === "ok"
        ? taken.message
        : null

  const form = (
    // A new form once it was given: nothing typed for the last one stays.
    <form
      key={token?.id ?? "none"}
      action={give}
      className="flex flex-col gap-5"
      data-testid="pcp-access-form"
    >
      <input type="hidden" name="id" value={serviceId} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Variable for PCP's address"
          htmlFor="pcp-access-address-variable"
          hint="As the service's own documentation calls it."
        >
          <Input
            id="pcp-access-address-variable"
            name="pcp.addressVariable"
            defaultValue={variables.address}
            required
            maxLength={128}
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
          />
        </Field>
        <Field
          label="Variable for the token"
          htmlFor="pcp-access-token-variable"
        >
          <Input
            id="pcp-access-token-variable"
            name="pcp.tokenVariable"
            defaultValue={variables.token}
            required
            maxLength={128}
            spellCheck={false}
            autoComplete="off"
            className="font-mono"
          />
        </Field>
      </div>
      <PcpAccessFields
        idPrefix="pcp-access"
        setup={setup}
        tokenName={`${name.replace(/ service$/, "")} sessions`}
        variables={variables}
        required
        error={error}
      />
      <FormError error={error} />
      <div>
        <SubmitButton pendingText="Making it again…">
          {token ? "Give it a new token" : "Give it access"}
        </SubmitButton>
      </div>
    </form>
  )

  return (
    <ListSection
      id="pcp-access"
      title="Access to PCP"
      description={`For a service that runs an agent: its sessions can then use PCP as an assistant of their own, and speak and listen in a voice call. ${stopped ? "It is stopped: giving it access starts it again." : "Its container is made again with it, and put back as it was if it does not come up."}`}
      data-testid="service-pcp-access"
    >
      <List>
        <ListRow
          title={
            token?.live
              ? "What runs in it can use PCP"
              : token
                ? "Its token no longer works"
                : "It has no access to PCP"
          }
          description={
            token?.live
              ? `As ${token.name}, at ${access.url}. It gets the address as ${variables.address} and the token as ${variables.token}.`
              : token
                ? "It was revoked, deleted or has expired. Give the service a new one, or take its access away."
                : access.variables
                  ? "It is made to use PCP, so a voice call to its sessions stays silent until it has access."
                  : "It does not say that it uses PCP. If it does, name the variables it reads."
          }
          trailing={
            token?.name ? (
              <Link
                href={`/tokens/${token.id}`}
                className="text-sm text-primary underline-offset-4 hover:underline"
              >
                Its levels
              </Link>
            ) : undefined
          }
        />
      </List>
      {said ? (
        <p role="status" className="text-sm whitespace-pre-wrap">
          {said}
        </p>
      ) : null}
      {token ? (
        <>
          <form action={take} className="flex flex-col gap-2">
            <input type="hidden" name="id" value={serviceId} />
            <FormError error={taken.status === "error" ? taken.error : null} />
            <div>
              <SubmitButton variant="secondary" pendingText="Taking it away…">
                Take its access away
              </SubmitButton>
            </div>
          </form>
          <Disclosure
            title="Give it a new token"
            description="The one it has now is revoked once the service runs with the new one"
          >
            {form}
          </Disclosure>
        </>
      ) : (
        form
      )}
    </ListSection>
  )
}
