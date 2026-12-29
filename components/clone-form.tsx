"use client"

import { useActionState, useState } from "react"

import { BasicAuthFields } from "@/components/basic-auth-fields"
import {
  HeaderAuthFields,
  type ExtraHeaderValues,
  type SecretOption,
} from "@/components/header-auth-fields"
import { OAuthClientFields } from "@/components/oauth-client-fields"
import {
  ChoiceField,
  FormSection,
  ServerFormFrame,
} from "@/components/server-form-parts"
import { FormError } from "@kaperkunde/ui/form-status"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { ButtonLink } from "@kaperkunde/ui/button"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { SwitchRow } from "@kaperkunde/ui/switch"
import { useFeature } from "@/components/features-context"
import {
  cloneServerAction,
  type DefinitionActionResult,
} from "@/lib/actions/definitions"
import {
  MAX_PERSONAL_NOTE,
  PRIVATE_ADDRESSES_NOT_IN_EDITION,
} from "@/lib/core/constants"

type AuthType = "none" | "header" | "basic" | "oauth"

export type CloneSource = {
  id: string
  kind: "openapi" | "mcp"
  name: string
  authType: AuthType
  authUsername: string
  authHeaderName: string
  authValueTemplate: string
  /** The further headers' names and formats; each takes a secret of the clone's own. */
  authExtraHeaders: ExtraHeaderValues[]
  oauthScope: string
}

type FormResult =
  { status: "idle" } | { status: "error"; error: string } | { status: "ok" }

/**
 * The same form for a server's first instance, when it is added from a
 * linked repository: its own action, button and switches, what it starts
 * with, and where Cancel goes.
 */
export type InstanceFormVariant = {
  action: (state: FormResult, formData: FormData) => Promise<FormResult>
  submitLabel: string
  pendingLabel: string
  cancelHref: string
  name: string
  url: string
  /** An endpoint's switches, as they start. */
  switches?: { readOnly: boolean; publicOnly: boolean }
}

/**
 * Clone a server: only what is the new one's own. Its name, its address, how
 * it signs in there (the source's way, with a secret of its own), and your
 * note. The description, schema, edits and tool descriptions are the
 * definition's; the levels are copied from the source. With `variant`, the
 * same for the first server of a definition added from a repository.
 */
export function CloneForm({
  source,
  secrets,
  redirectUrl,
  variant,
}: {
  source: CloneSource
  secrets: SecretOption[]
  redirectUrl: string
  variant?: InstanceFormVariant
}) {
  const [state, action] = useActionState<FormResult, FormData>(
    variant?.action ??
      (cloneServerAction as (
        state: FormResult,
        formData: FormData,
      ) => Promise<DefinitionActionResult>),
    { status: "idle" },
  )
  const endpoint = source.kind === "openapi"
  const prefix = `clone-${source.id}`
  // A hosted PCP keeps "Public addresses only" on (and stores it on).
  const privateAllowed = useFeature("privateAddresses")
  const [name, setName] = useState(variant?.name ?? `${source.name} (copy)`)
  const [url, setUrl] = useState(variant?.url ?? "")
  const [note, setNote] = useState("")
  const [authType, setAuthType] = useState<AuthType>(source.authType)
  const choices: Array<{ value: AuthType; label: string }> = [
    { value: "none", label: "None" },
    { value: "header", label: "Secret in a header" },
    ...(endpoint
      ? [{ value: "basic" as const, label: "User name and password" }]
      : []),
    { value: "oauth", label: "OAuth" },
  ]

  return (
    <ServerFormFrame editing={false} action={action}>
      {variant ? null : (
        <input type="hidden" name="sourceId" value={source.id} />
      )}

      <Field
        label="Name"
        htmlFor={`${prefix}-name`}
        hint="Its short name, what assistants call it, is made from this."
      >
        <Input
          id={`${prefix}-name`}
          name="name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          autoComplete="off"
        />
      </Field>

      <Field
        label={endpoint ? "Base URL" : "Address"}
        htmlFor={`${prefix}-url`}
        hint={
          endpoint
            ? "Where this one's requests go, e.g. https://cool.example.com/api/v1. Its secret goes only here."
            : "The MCP server's address (Streamable HTTP)."
        }
      >
        <Input
          id={`${prefix}-url`}
          name="url"
          type="url"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          required
          spellCheck={false}
          className="font-mono"
          placeholder="https://"
        />
      </Field>

      <FormSection>
        <ChoiceField
          label="Sign-in"
          name="authType"
          options={choices}
          value={authType}
          onValueChange={setAuthType}
          hint={
            variant
              ? "As the repository says it signs in, with a secret of yours."
              : "As the source signs in, with a secret of this one's own."
          }
        />
        {authType === "header" ? (
          <HeaderAuthFields
            prefix={prefix}
            secrets={secrets}
            initial={{
              authSecretId: "",
              authHeaderName: source.authHeaderName,
              authValueTemplate: source.authValueTemplate,
              authExtraHeaders: source.authExtraHeaders.map((extra) => ({
                ...extra,
                secretId: "",
              })),
            }}
            foldHeader
          />
        ) : null}
        {authType === "basic" ? (
          <BasicAuthFields
            prefix={prefix}
            secrets={secrets}
            initial={{ authUsername: source.authUsername, authSecretId: "" }}
          />
        ) : null}
        {authType === "oauth" ? (
          <OAuthClientFields
            prefix={prefix}
            secrets={secrets}
            initial={{
              oauthClientId: "",
              oauthClientSecretId: "",
              oauthScope: source.oauthScope,
              oauthAuthorizeParams: "",
            }}
            redirectUrl={redirectUrl}
            foldClient
            scopeHint={
              variant
                ? "Leave empty for the scope its operations need."
                : "Leave empty for the scope the source asks for."
            }
            intro={
              <>
                After {variant ? "adding it" : "cloning"}, choose{" "}
                <strong>Connect</strong> on its page to sign in there.
              </>
            }
          />
        ) : null}
      </FormSection>

      {variant?.switches ? (
        <FormSection>
          <input type="hidden" name="switches" value="1" />
          <div className="overflow-hidden rounded-xl bg-field">
            <SwitchRow
              id={`${prefix}-read-only`}
              name="readOnly"
              label="Read-only"
              description="Only the operations that read. Recommended: turn it off when you need more."
              defaultChecked={variant.switches.readOnly}
            />
            <SwitchRow
              id={`${prefix}-public-only`}
              name="publicOnly"
              label="Public addresses only"
              description={
                privateAllowed
                  ? "Refuse private, loopback and link-local addresses."
                  : `Refuse private, loopback and link-local addresses. ${PRIVATE_ADDRESSES_NOT_IN_EDITION}`
              }
              defaultChecked={variant.switches.publicOnly || !privateAllowed}
              disabled={!privateAllowed}
            />
          </div>
        </FormSection>
      ) : null}

      <FormSection>
        <Field
          label="Your note (optional)"
          htmlFor={`${prefix}-note`}
          hint={`Which one this is, in your words: assistants read it beside the description. Private: never synced or shared. Up to ${MAX_PERSONAL_NOTE} characters.`}
        >
          <Input
            id={`${prefix}-note`}
            name="note"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            maxLength={MAX_PERSONAL_NOTE}
            autoComplete="off"
            placeholder="production, cool.example.com"
          />
        </Field>
      </FormSection>

      <div className="flex flex-col gap-3">
        <FormError error={state.status === "error" ? state.error : null} />
        <div className="flex flex-wrap items-center justify-end gap-2">
          <ButtonLink
            href={variant?.cancelHref ?? `/servers/${source.id}`}
            variant="secondary"
          >
            Cancel
          </ButtonLink>
          <SubmitButton pendingText={variant?.pendingLabel ?? "Cloning…"}>
            {variant?.submitLabel ?? "Clone"}
          </SubmitButton>
        </div>
      </div>
    </ServerFormFrame>
  )
}
