"use client"

import { useActionState, useState } from "react"

import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { ListSection } from "@kaperkunde/ui/list"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { SecretPicker } from "@/components/secret-picker"
import type { ServerActionResult } from "@/lib/actions/servers"
import { setServiceMcpAuthAction } from "@/lib/actions/services"

/**
 * The secret header PCP sends the MCP server a service registered
 * (lib/core/services/register-auth.ts), on the service's page: added to one
 * that had none, or changed.
 */
export function ServiceMcpAuth({
  serviceId,
  name,
  auth,
  variables,
  secrets,
}: {
  serviceId: string
  name: string
  /** What its definition names now; null: no header. */
  auth: { env: string; header: string; template: string } | null
  /** Its variables that can hold a secret, and the one each takes. */
  variables: Array<{
    name: string
    secretId: string | null
    generated: boolean
  }>
  secrets: Array<{ id: string; name: string }>
}) {
  const [result, action] = useActionState<ServerActionResult, FormData>(
    setServiceMcpAuthAction,
    { status: "idle" },
  )
  const [env, setEnv] = useState(auth?.env ?? "")
  const [header, setHeader] = useState(auth?.header ?? "Authorization")
  const [template, setTemplate] = useState(
    auth?.template ?? "Bearer {{secret}}",
  )
  // Null: the one the variable has.
  const [chosen, setChosen] = useState<string | null>(null)
  const variable = variables.find((each) => each.name === env.trim())
  const prefix = `service-mcp-auth-${serviceId}`

  return (
    <ListSection
      title="Secret for its MCP server"
      description={`${auth ? `PCP sends ${name} the secret of ${auth.env} with every call.` : `PCP calls ${name} with no secret of the service's.`} The server's tools and their levels stay when you change this.`}
      data-testid="service-mcp-auth"
    >
      <form action={action} className="flex flex-col gap-4 px-1">
        <input type="hidden" name="id" value={serviceId} />
        <Field
          label="Variable"
          htmlFor={`${prefix}-env`}
          hint="The service's variable that holds the secret it asks for. One it does not have yet is added."
        >
          <Input
            id={`${prefix}-env`}
            name="env"
            value={env}
            onChange={(event) => {
              setEnv(event.target.value)
              setChosen(null)
            }}
            list={`${prefix}-variables`}
            placeholder="MCP_TOKEN"
            autoComplete="off"
            spellCheck={false}
            required
          />
          <datalist id={`${prefix}-variables`}>
            {variables.map((each) => (
              <option key={each.name} value={each.name} />
            ))}
          </datalist>
        </Field>
        {variable?.generated ? (
          <p className="text-xs text-muted-foreground">
            PCP made the value of {variable.name} itself and keeps it.
          </p>
        ) : (
          <Field label="Secret" htmlFor={`${prefix}-secret`}>
            <SecretPicker
              id={`${prefix}-secret`}
              name="secret"
              secrets={secrets}
              value={chosen ?? variable?.secretId ?? ""}
              onValueChange={setChosen}
              emptyLabel="Choose a secret"
              required
              suggestion={{ label: `${name} MCP token` }}
            />
          </Field>
        )}
        <Field label="Header" htmlFor={`${prefix}-header`}>
          <Input
            id={`${prefix}-header`}
            name="header"
            value={header}
            onChange={(event) => setHeader(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            required
          />
        </Field>
        <Field
          label="Format"
          htmlFor={`${prefix}-template`}
          hint="{{secret}} is where the secret goes."
        >
          <Input
            id={`${prefix}-template`}
            name="template"
            value={template}
            onChange={(event) => setTemplate(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            required
          />
        </Field>
        <FormError error={result.status === "error" ? result.error : null} />
        <FormNote message={result.status === "ok" ? result.message : null} />
        <div className="flex flex-wrap items-center gap-3">
          <SubmitButton variant="secondary" pendingText="Trying it…">
            Save
          </SubmitButton>
          <span className="text-xs text-muted-foreground">
            Kept only if PCP can read the server&apos;s tools with it. Another
            variable or secret for the service makes its container again.
          </span>
        </div>
      </form>
    </ListSection>
  )
}
