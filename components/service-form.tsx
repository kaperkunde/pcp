"use client"

import { useActionState, useMemo, useState } from "react"

import {
  FormFooter,
  FormSection,
  NameFields,
  ServerFormFrame,
} from "@/components/server-form-parts"
import { Button } from "@kaperkunde/ui/button"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { Checkbox, Input, Select, Textarea } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { ServiceFoldersFields } from "@/components/service-folders"
import { SecretPicker } from "@/components/secret-picker"
import type { ServerActionResult } from "@/lib/actions/servers"
import {
  PcpAccessFields,
  type PcpAccessSetup,
} from "@/components/service-pcp-access"
import type { PcpVariables } from "@/lib/core/services/pcp-access"
import {
  launchServiceAction,
  relaunchServiceAction,
  saveServiceSettingsAction,
} from "@/lib/actions/services"

/**
 * Launching a service, and its settings once it runs. The definition is
 * JSON (what the service is: its image by digest, ports, variables,
 * volumes, health check and what it registers); the form reads its ports
 * and variables from it as it is typed, for the SSH server's ports and the
 * secret each variable takes. PCP checks all of it again on its side.
 */

type Option = { id: string; name: string }

type Variable = {
  name: string
  required: boolean
  description: string
  /** The owner types its value (no secret): a provider's name, a country. */
  plain: boolean
  /** Its fixed value, or a plain one's when none is typed. */
  value: string | null
  /** PCP makes its value at launch, unless a secret is chosen for it. */
  generated?: boolean
}

export const EXAMPLE_DEFINITION = JSON.stringify(
  {
    image: "ghcr.io/docling-project/docling-serve@sha256:<64 hex digits>",
    source: "ghcr.io/docling-project/docling-serve:latest",
    ports: [{ container: 5001 }],
    env: [
      {
        name: "DOCLING_SERVE_API_KEY",
        required: true,
        description: "The key the API asks for.",
      },
    ],
    volumes: [{ name: "models", path: "/opt/app-root/src/.cache" }],
    health: { kind: "http", port: 5001, path: "/health" },
    registers: {
      kind: "openapi",
      port: 5001,
      specPath: "/openapi.json",
      auth: {
        env: "DOCLING_SERVE_API_KEY",
        header: "X-Api-Key",
        template: "{{secret}}",
      },
    },
  },
  null,
  2,
)

/**
 * A service built on the SSH server from a public GitHub repository at a
 * pinned commit, in place of an image to pull: yours alone to set up.
 */
const EXAMPLE_BUILD_DEFINITION = JSON.stringify(
  {
    build: {
      repository: "owner/name",
      commit: "<the commit's 40 hex digits>",
      containerfile: "Containerfile",
      context: ".",
      args: [],
    },
    ports: [{ container: 8000 }],
    env: [],
    health: { kind: "http", port: 8000, path: "/health" },
    registers: { kind: "mcp", port: 8000, path: "/mcp" },
  },
  null,
  2,
)

/**
 * A VPN container as an exit, to start from: gluetun's shape (an HTTP proxy
 * with a login PCP makes, NET_ADMIN and the tunnel device). PCP's common
 * items have it whole, pinned by digest.
 */
const EXAMPLE_EXIT_DEFINITION = JSON.stringify(
  {
    image: "docker.io/qmcgaw/gluetun@sha256:<64 hex digits>",
    source: "docker.io/qmcgaw/gluetun:v3.41",
    ports: [{ container: 8888 }],
    env: [
      { name: "VPN_SERVICE_PROVIDER", plain: true, required: true },
      { name: "VPN_TYPE", plain: true, value: "openvpn" },
      { name: "SERVER_COUNTRIES", plain: true },
      { name: "OPENVPN_USER" },
      { name: "OPENVPN_PASSWORD" },
      { name: "HTTPPROXY", value: "on" },
    ],
    cap_add: ["NET_ADMIN"],
    devices: ["/dev/net/tun"],
    registers: {
      kind: "exit",
      port: 8888,
      protocol: "http",
      auth: { user_env: "HTTPPROXY_USER", password_env: "HTTPPROXY_PASSWORD" },
    },
  },
  null,
  2,
)

/** The ports and variables a definition names, as far as it reads. */
function readShape(text: string): {
  ports: number[]
  env: Variable[]
  /** The variables that take PCP's address and a token PCP makes. */
  pcp: PcpVariables | null
  /** It registers an exit: a VPN's proxy, on the SSH server's loopback. */
  exit: boolean
  /** The tool its account's sign-in starts with, when it signs in to one. */
  signin: string | null
  problem: string | null
} {
  try {
    const value = JSON.parse(text) as {
      ports?: Array<{ container?: unknown }>
      env?: Array<{
        name?: unknown
        required?: unknown
        description?: unknown
        plain?: unknown
        value?: unknown
        generated?: unknown
        pcp?: unknown
      }>
      registers?: { kind?: unknown }
      signin?: { start?: { tool?: unknown } }
    }

    const pcpNamed = (use: string) =>
      (value.env ?? []).find((entry) => entry.pcp === use)?.name
    const address = pcpNamed("address")
    const token = pcpNamed("token")

    return {
      pcp:
        typeof address === "string" && typeof token === "string"
          ? { address, token }
          : null,
      ports: (value.ports ?? [])
        .map((port) => port.container)
        .filter((port): port is number => typeof port === "number"),
      env: (value.env ?? [])
        .filter(
          (entry) => typeof entry.name === "string" && entry.pcp === undefined,
        )
        .map((entry) => ({
          name: entry.name as string,
          required: entry.required === true,
          description:
            typeof entry.description === "string" ? entry.description : "",
          plain: entry.plain === true,
          value: typeof entry.value === "string" ? entry.value : null,
          generated: entry.generated !== undefined && entry.generated !== false,
        })),
      exit: value.registers?.kind === "exit",
      signin:
        typeof value.signin?.start?.tool === "string"
          ? value.signin.start.tool
          : null,
      problem: null,
    }
  } catch {
    return {
      ports: [],
      env: [],
      pcp: null,
      exit: false,
      signin: null,
      problem: "The definition is not JSON yet.",
    }
  }
}

/**
 * The variables PCP makes a value for (generated): nothing to choose or
 * type, shown as made by PCP. Their values are secrets PCP keeps, never
 * shown and never one of yours to pick.
 */
function MadeByPcp({
  variables,
  launched = false,
}: {
  variables: Variable[]
  launched?: boolean
}) {
  if (variables.length === 0) {
    return null
  }

  return (
    <FormSection title="Made by PCP">
      <ul
        className="flex flex-col gap-1 text-sm"
        data-testid="service-made-by-pcp"
      >
        {variables.map((variable) => (
          <li key={variable.name}>
            <span className="font-mono">{variable.name}</span>: made by PCP
            {variable.description ? (
              <span className="text-muted-foreground">
                {" "}
                ({variable.description})
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {launched
          ? "PCP made a random value for each when the service was launched, and keeps it: the service and what it registers use it, and nobody sees it."
          : "PCP makes a random value for each when it launches the service, and keeps it: the service and what it registers use it, and nobody types or sees it."}
      </p>
    </FormSection>
  )
}

/** A plain variable's value, typed here: no secret. */
function PlainField({
  variable,
  value,
  onChange,
}: {
  variable: Variable
  value: string
  onChange: (value: string) => void
}) {
  return (
    <Field
      label={variable.name}
      htmlFor={`service-value-${variable.name}`}
      hint={
        variable.description ||
        (variable.required ? "The service needs it." : undefined)
      }
    >
      <Input
        id={`service-value-${variable.name}`}
        name={`value.${variable.name}`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={variable.value ?? ""}
        required={variable.required && variable.value === null}
        maxLength={4000}
        spellCheck={false}
        autoComplete="off"
      />
    </Field>
  )
}

function SecretSelect({
  variable,
  secrets,
  value,
  onChange,
}: {
  variable: Variable
  secrets: Option[]
  value: string
  onChange: (value: string) => void
}) {
  return (
    <Field
      label={variable.name}
      htmlFor={`service-env-${variable.name}`}
      hint={
        variable.description ||
        (variable.required ? "The service needs it." : undefined)
      }
    >
      <SecretPicker
        id={`service-env-${variable.name}`}
        name={`env.${variable.name}`}
        secrets={secrets}
        value={value}
        onValueChange={onChange}
        emptyLabel={
          variable.required ? "Choose a secret" : "None (or its fixed value)"
        }
        required={variable.required}
        suggestion={{ label: variable.name.toLowerCase().replace(/_/g, " ") }}
      />
    </Field>
  )
}

export function ServiceLaunchForm({
  hosts,
  secrets,
  fixed,
  action: given,
  submitLabel = "Launch",
  defaultHostId,
  startFromExit = false,
  pcpAccess,
}: {
  /** The SSH servers whose host key PCP has pinned. */
  hosts: Array<Option & { address: string; folders?: string[] }>
  secrets: Option[]
  /** For a service whose definition says that what runs in it uses PCP. */
  pcpAccess: PcpAccessSetup
  /**
   * A definition the owner does not type: another instance of a service
   * (`definitionId`), or an item from a linked repository (the action reads
   * it again there). Shown whole, and not edited here.
   */
  fixed?: {
    /** The definition as JSON text, for the owner to read. */
    definition: string
    definitionId?: string
    name: string
    description: string
  }
  /** Another action than launching from a typed definition. */
  action?: (
    state: ServerActionResult,
    formData: FormData,
  ) => Promise<ServerActionResult>
  submitLabel?: string
  /** The SSH server chosen to start with (an exit added from its page). */
  defaultHostId?: string
  /** The owner starts typing from a VPN exit's definition. */
  startFromExit?: boolean
}) {
  const [state, action] = useActionState<ServerActionResult, FormData>(
    given ?? launchServiceAction,
    { status: "idle" },
  )
  const [name, setName] = useState(fixed?.name ?? "")
  const [slug, setSlug] = useState("")
  const [description, setDescription] = useState(fixed?.description ?? "")
  const [hostId, setHostId] = useState(
    hosts.find((host) => host.id === defaultHostId)?.id ?? hosts[0]?.id ?? "",
  )
  const [definition, setDefinition] = useState(
    fixed?.definition ??
      (startFromExit ? EXAMPLE_EXIT_DEFINITION : EXAMPLE_DEFINITION),
  )
  // The SSH server's own 127.0.0.1 unless the owner opts into its network:
  // PCP reaches the service through the SSH connection either way.
  const [onNetwork, setOnNetwork] = useState(false)
  const [address, setAddress] = useState("0.0.0.0")
  const [hostPorts, setHostPorts] = useState<Record<number, string>>({})
  const [env, setEnv] = useState<Record<string, string>>({})
  const [values, setValues] = useState<Record<string, string>>({})
  const [exitName, setExitName] = useState("")
  const [exitLabel, setExitLabel] = useState("")
  const shape = useMemo(() => readShape(definition), [definition])
  const plain = shape.env.filter((variable) => variable.plain)
  const made = shape.env.filter((variable) => variable.generated)
  const secretVariables = shape.env.filter(
    (variable) => !variable.plain && !variable.generated,
  )

  return (
    <ServerFormFrame editing={false} action={action}>
      <FormSection>
        <NameFields
          prefix="service-new"
          editing={false}
          name={name}
          onNameChange={setName}
          slug={slug}
          onSlugChange={setSlug}
          description={description}
          onDescriptionChange={setDescription}
          namePlaceholder="Docling"
          descriptionPlaceholder="Turns PDFs and images into Markdown."
          descriptionHint="What it does, in a sentence: the server it serves carries it, and assistants read it to choose a tool."
          slugHint="How an assistant refers to the server it serves."
        />
      </FormSection>
      <FormSection title="Where it runs">
        <Field
          label="SSH server"
          htmlFor="service-host"
          hint="Docker or Podman must already be installed there for the login PCP uses. PCP only runs it through its command line."
        >
          <Select
            id="service-host"
            name="hostId"
            value={hostId}
            onChange={(event) => setHostId(event.target.value)}
            required
          >
            {hosts.map((host) => (
              <option key={host.id} value={host.id}>
                {host.name} ({host.address})
              </option>
            ))}
          </Select>
        </Field>
      </FormSection>
      <FormSection title="What it is">
        {fixed ? (
          <>
            {fixed.definitionId ? (
              <input
                type="hidden"
                name="definitionId"
                value={fixed.definitionId}
              />
            ) : null}
            <p className="text-xs leading-relaxed text-muted-foreground">
              Its definition, as it runs: the image pinned by digest, its ports,
              the names of its variables, its volumes, health check and what PCP
              adds for it.
            </p>
            <pre className="max-h-96 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs">
              {fixed.definition}
            </pre>
          </>
        ) : (
          <Field
            label="Definition"
            htmlFor="service-definition"
            hint="JSON: the image pinned by digest (repository@sha256:…), or a build of a public GitHub repository at a pinned commit (build: repository, commit, containerfile, and optionally context and args; built on the SSH server, never pulled), its ports, the names of its variables (plain ones are typed here, the rest take secrets), named volumes (a folder of the server is given below, never here), a files folder in one of them for its put_file and get_file (files: volume and path), a health check, and what PCP adds for it: an API endpoint from its schema (openapi), an MCP server (mcp), an exit from a VPN's proxy (exit, which alone may add NET_ADMIN and /dev/net/tun), or nothing (none)."
          >
            <Textarea
              id="service-definition"
              name="definition"
              value={definition}
              onChange={(event) => setDefinition(event.target.value)}
              spellCheck={false}
              className="min-h-72 font-mono text-xs"
              required
            />
            {definition === EXAMPLE_DEFINITION ? (
              <button
                type="button"
                className="mt-1 self-start text-xs text-primary underline-offset-4 hover:underline"
                onClick={() => setDefinition(EXAMPLE_BUILD_DEFINITION)}
              >
                Build it from a GitHub repository instead
              </button>
            ) : null}
          </Field>
        )}
        {shape.problem ? (
          <p className="text-xs text-muted-foreground">{shape.problem}</p>
        ) : null}
      </FormSection>
      {shape.exit ? (
        <FormSection title="The exit">
          <p className="text-xs leading-relaxed text-muted-foreground">
            PCP adds this service&apos;s proxy as an exit: web fetch and the
            browser can then go out through the VPN, for the tokens you allow on
            their pages. Its port listens on the SSH server&apos;s own 127.0.0.1
            only, with a password PCP makes for it, and PCP reaches it through
            the SSH connection.
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Exit name"
              htmlFor="service-exit-name"
              hint="What assistants name in their calls, like se-vpn."
            >
              <Input
                id="service-exit-name"
                name="exit.name"
                value={exitName}
                onChange={(event) => setExitName(event.target.value)}
                required
                maxLength={40}
                pattern="[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
                spellCheck={false}
                autoComplete="off"
                className="font-mono"
              />
            </Field>
            <Field
              label="Where it comes out"
              htmlFor="service-exit-label"
              hint="Your words for it, like Sweden, Mullvad."
            >
              <Input
                id="service-exit-label"
                name="exit.label"
                value={exitLabel}
                onChange={(event) => setExitLabel(event.target.value)}
                maxLength={80}
                autoComplete="off"
              />
            </Field>
          </div>
        </FormSection>
      ) : null}
      {shape.ports.length > 0 ? (
        <FormSection title="Ports">
          {shape.exit ? (
            <input type="hidden" name="address" value="127.0.0.1" />
          ) : (
            <>
              <p className="text-xs leading-relaxed text-muted-foreground">
                The ports listen on the SSH server&apos;s own 127.0.0.1, and PCP
                reaches what the service serves through the SSH connection, so
                nothing else on its network can.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={onNetwork}
                  onChange={(event) => setOnNetwork(event.target.checked)}
                  data-testid="service-on-network"
                />
                Also reachable from the SSH server&apos;s network
              </label>
              {onNetwork ? (
                <Field
                  label="Publish on"
                  htmlFor="service-address"
                  hint="The SSH server's address the ports listen on: 0.0.0.0 for every address, or one of its own. Anything that reaches that address reaches the service; PCP still goes through the SSH connection."
                >
                  <Input
                    id="service-address"
                    name="address"
                    value={address}
                    onChange={(event) => setAddress(event.target.value)}
                    spellCheck={false}
                    className="font-mono"
                    required
                  />
                </Field>
              ) : (
                <input type="hidden" name="address" value="127.0.0.1" />
              )}
            </>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            {shape.ports.map((port) => (
              <Field
                key={port}
                label={
                  shape.exit
                    ? `The SSH server's loopback port for ${port}`
                    : `The SSH server's port for ${port}`
                }
                htmlFor={`service-port-${port}`}
                hint={
                  shape.exit || !onNetwork
                    ? "Leave it empty and PCP picks a free port when it starts the service. Type one to choose it: if it is taken, the launch is refused."
                    : "Published on the network, so the port needs a number that stays the same."
                }
              >
                <input type="hidden" name="port.container" value={port} />
                <Input
                  id={`service-port-${port}`}
                  name="port.host"
                  inputMode="numeric"
                  pattern="[0-9]{1,5}"
                  value={hostPorts[port] ?? ""}
                  onChange={(event) =>
                    setHostPorts({ ...hostPorts, [port]: event.target.value })
                  }
                  className="font-mono"
                  placeholder={
                    shape.exit || !onNetwork
                      ? "PCP picks a free port"
                      : "A port that stays the same"
                  }
                  required={!shape.exit && onNetwork}
                />
              </Field>
            ))}
          </div>
        </FormSection>
      ) : (
        <input
          type="hidden"
          name="address"
          value={shape.exit || !onNetwork ? "127.0.0.1" : address}
        />
      )}
      {shape.exit ? null : (
        <FormSection title="Folders of the SSH server">
          <p className="text-xs leading-relaxed text-muted-foreground">
            For a service that works on files already there, like a media
            library: each folder is mounted beside its own volumes. PCP itself
            changes nothing in them, also when the service is updated or
            removed.
          </p>
          <ServiceFoldersFields
            suggestions={hosts.find((host) => host.id === hostId)?.folders}
          />
        </FormSection>
      )}
      {plain.length > 0 ? (
        <FormSection title="Its settings">
          <p className="text-xs leading-relaxed text-muted-foreground">
            What you type here is no secret: it is kept with the service and
            shown on its page.
          </p>
          {plain.map((variable) => (
            <PlainField
              key={variable.name}
              variable={variable}
              value={values[variable.name] ?? ""}
              onChange={(value) =>
                setValues({ ...values, [variable.name]: value })
              }
            />
          ))}
        </FormSection>
      ) : null}
      {secretVariables.length > 0 ? (
        <FormSection title="Secrets for its variables">
          <p className="text-xs leading-relaxed text-muted-foreground">
            Each value goes to the engine over the SSH connection&apos;s
            standard input, never on a command line, and assistants never see
            it. Changing a secret later restarts the service with the new value.
          </p>
          {secretVariables.map((variable) => (
            <SecretSelect
              key={variable.name}
              variable={variable}
              secrets={secrets}
              value={env[variable.name] ?? ""}
              onChange={(value) => setEnv({ ...env, [variable.name]: value })}
            />
          ))}
        </FormSection>
      ) : null}
      <MadeByPcp variables={made} />
      {shape.pcp ? (
        <FormSection title="Access to PCP">
          <PcpAccessFields
            idPrefix="service-pcp"
            setup={pcpAccess}
            tokenName={`${name.trim() || "Service"} sessions`}
            variables={shape.pcp}
            error={state.status === "error" ? state.error : null}
          />
        </FormSection>
      ) : null}
      {shape.signin ? (
        <FormSection title="Its account">
          <p
            className="text-xs leading-relaxed text-muted-foreground"
            data-testid="service-form-signin"
          >
            It works under an account of yours. Once it runs, you sign in on
            PCP&apos;s sign-in page for it (its page links there): PCP calls its{" "}
            {shape.signin} for the provider&apos;s address and hands it the code
            you paste back, on your own action only. It reads the sign-in&apos;s
            status tool by itself only while that tool&apos;s tier is Read (its
            tiers show on the service&apos;s page once it runs). An assistant
            only gets the link.
          </p>
        </FormSection>
      ) : null}
      <FormFooter
        editing={false}
        state={state}
        submitLabel={submitLabel}
        pendingText="Launching…"
      />
    </ServerFormFrame>
  )
}

export function ServiceSettingsForm({
  initial,
  variables,
  secrets,
}: {
  initial: {
    id: string
    name: string
    slug: string
    description: string
    env: Record<string, string>
    /** What was typed for its plain variables. */
    values?: Record<string, string>
  }
  variables: Variable[]
  secrets: Option[]
}) {
  const [state, action] = useActionState<ServerActionResult, FormData>(
    saveServiceSettingsAction,
    { status: "idle" },
  )
  const [name, setName] = useState(initial.name)
  const [slug, setSlug] = useState(initial.slug)
  const [description, setDescription] = useState(initial.description)
  const [env, setEnv] = useState(initial.env)
  const [values, setValues] = useState(initial.values ?? {})
  const plain = variables.filter((variable) => variable.plain)
  const made = variables.filter((variable) => variable.generated)
  const secretVariables = variables.filter(
    (variable) => !variable.plain && !variable.generated,
  )

  return (
    <ServerFormFrame editing action={action}>
      <input type="hidden" name="id" value={initial.id} />
      <FormSection>
        <NameFields
          prefix={`service-${initial.id}`}
          editing
          name={name}
          onNameChange={setName}
          slug={slug}
          onSlugChange={setSlug}
          description={description}
          onDescriptionChange={setDescription}
          namePlaceholder="Docling service"
          descriptionHint="What it does, in a sentence."
          slugHint="How an assistant refers to the service's own tools (status, logs, start, stop, restart, and put_file and get_file with a files folder)."
        />
      </FormSection>
      {plain.length > 0 ? (
        <FormSection title="Its settings">
          <p className="text-xs leading-relaxed text-muted-foreground">
            Another value here restarts the service with it.
          </p>
          <input type="hidden" name="values" value="1" />
          {plain.map((variable) => (
            <PlainField
              key={variable.name}
              variable={variable}
              value={values[variable.name] ?? ""}
              onChange={(value) =>
                setValues({ ...values, [variable.name]: value })
              }
            />
          ))}
        </FormSection>
      ) : null}
      {secretVariables.length > 0 ? (
        <FormSection title="Secrets for its variables">
          <p className="text-xs leading-relaxed text-muted-foreground">
            Another secret here restarts the service with it.
          </p>
          {secretVariables.map((variable) => (
            <SecretSelect
              key={variable.name}
              variable={variable}
              secrets={secrets}
              value={env[variable.name] ?? ""}
              onChange={(value) => setEnv({ ...env, [variable.name]: value })}
            />
          ))}
        </FormSection>
      ) : null}
      <MadeByPcp variables={made} launched />
      <FormFooter
        editing
        state={state}
        submitLabel="Save"
        pendingText="Saving…"
      />
    </ServerFormFrame>
  )
}

/**
 * A service whose launch failed and PCP kept: the host ports (while it is
 * published on the SSH server's own loopback), the values of its plain
 * variables and the secrets for its variables are changed here, and Launch
 * again runs it with them. Nothing else of what you approved is: another
 * image, ports or variables, address or SSH server is a new proposal.
 */
export function FailedServiceForm({
  initial,
  variables,
  secrets,
}: {
  initial: {
    id: string
    address: string
    loopback: boolean
    ports: Array<{ container: number; host: number | null }>
    env: Record<string, string>
    values: Record<string, string>
  }
  variables: Variable[]
  secrets: Option[]
}) {
  const [state, action] = useActionState<ServerActionResult, FormData>(
    relaunchServiceAction,
    { status: "idle" },
  )
  const [hostPorts, setHostPorts] = useState<Record<number, string>>(
    Object.fromEntries(
      initial.ports.map((port) => [
        port.container,
        port.host === null ? "" : String(port.host),
      ]),
    ),
  )
  const [env, setEnv] = useState(initial.env)
  const [values, setValues] = useState(initial.values)
  const plain = variables.filter((variable) => variable.plain)
  const secretVariables = variables.filter(
    (variable) => !variable.plain && !variable.generated,
  )

  return (
    <form
      action={action}
      className="flex flex-col gap-6"
      data-testid="failed-service-form"
    >
      <input type="hidden" name="id" value={initial.id} />
      {initial.ports.length > 0 ? (
        <FormSection title="Ports">
          {initial.loopback ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Published on the SSH server&apos;s own 127.0.0.1. Leave a port
              empty and PCP picks a free one when it launches; type one to
              choose it (if it is taken, the launch is refused).
            </p>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Published on {initial.address}, which anything on that network
              reaches: a different port there is a different exposure, so it
              needs a new proposal.
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            {initial.ports.map((port) => (
              <Field
                key={port.container}
                label={`The SSH server's port for ${port.container}`}
                htmlFor={`failed-port-${port.container}`}
              >
                {initial.loopback ? (
                  <input
                    type="hidden"
                    name="port.container"
                    value={port.container}
                  />
                ) : null}
                <Input
                  id={`failed-port-${port.container}`}
                  name="port.host"
                  inputMode="numeric"
                  pattern="[0-9]{1,5}"
                  value={hostPorts[port.container] ?? ""}
                  onChange={(event) =>
                    setHostPorts({
                      ...hostPorts,
                      [port.container]: event.target.value,
                    })
                  }
                  placeholder="PCP picks a free port"
                  className="font-mono"
                  disabled={!initial.loopback}
                  required={!initial.loopback}
                />
              </Field>
            ))}
          </div>
        </FormSection>
      ) : null}
      {plain.length > 0 ? (
        <FormSection title="Its settings">
          <input type="hidden" name="values" value="1" />
          {plain.map((variable) => (
            <PlainField
              key={variable.name}
              variable={variable}
              value={values[variable.name] ?? ""}
              onChange={(value) =>
                setValues({ ...values, [variable.name]: value })
              }
            />
          ))}
        </FormSection>
      ) : null}
      {secretVariables.length > 0 ? (
        <FormSection title="Secrets for its variables">
          {secretVariables.map((variable) => (
            <SecretSelect
              key={variable.name}
              variable={variable}
              secrets={secrets}
              value={env[variable.name] ?? ""}
              onChange={(value) => setEnv({ ...env, [variable.name]: value })}
            />
          ))}
        </FormSection>
      ) : null}
      <div className="flex flex-col gap-3">
        <FormError error={state.status === "error" ? state.error : null} />
        <FormNote message={state.status === "ok" ? state.message : null} />
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="submit" variant="secondary" name="launch" value="">
            Save
          </Button>
          <Button
            type="submit"
            name="launch"
            value="1"
            data-testid="launch-again"
          >
            Launch again
          </Button>
        </div>
      </div>
    </form>
  )
}
