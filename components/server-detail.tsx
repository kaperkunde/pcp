"use client"

import {
  useActionState,
  useEffect,
  useId,
  useOptimistic,
  useState,
  useTransition,
  type ReactNode,
} from "react"

import Link from "next/link"

import { CopyableValue } from "@kaperkunde/ui/copy-button"
import { FormError, FormNote } from "@kaperkunde/ui/form-status"
import { ItemAboutRows } from "@/components/item-about"
import { LocalDate, RelativeDate } from "@/components/local-date"
import { PageHeader } from "@kaperkunde/ui/page"
import { ServerStatusBadge } from "@/components/server-status-badge"
import { ServerTools, type ServerTool } from "@/components/server-tools"
import { ServiceRemove } from "@/components/service-card"
import {
  SharedDefinitionNote,
  SharedInstancesProvider,
} from "@/components/shared-definition"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { Badge } from "@kaperkunde/ui/badge"
import { Button, buttonVariants } from "@kaperkunde/ui/button"
import { Disclosure } from "@kaperkunde/ui/disclosure"
import { IconTile, serverKindLabel } from "@/components/ui/icon-tile"
import { Input } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import { List, ListRow, ListSection, RowValue } from "@kaperkunde/ui/list"
import { SwitchRow } from "@kaperkunde/ui/switch"
import {
  deleteServerAction,
  disconnectOAuthAction,
  refreshToolsAction,
  setOAuthClientAction,
  setServerEnabledAction,
  setServerPublicOnlyAction,
  setSignInParamsAction,
  type ServerActionResult,
} from "@/lib/actions/servers"
import { useFeature } from "@/components/features-context"
import {
  PRIVATE_ADDRESSES_NOT_IN_EDITION,
  PUBLIC_ONLY_ANCHOR,
} from "@/lib/core/constants"
import type { ItemAbout } from "@/lib/core/item-about"
import type { AuthType, ServerKind, ServerStatus } from "@/lib/core/servers"
import type { OAuthConnection } from "@/lib/core/upstream"
import { cn } from "@/lib/utils"

export type ServerDetailProps = {
  server: {
    id: string
    kind: ServerKind
    name: string
    slug: string
    description: string
    url: string
    /** imap: where mail is sent; null when the account cannot send. */
    smtpUrl?: string | null
    enabled: boolean
    readOnly: boolean
    publicOnly: boolean
    specSource: "url" | "upload" | null
    specUrl: string | null
    authType: AuthType | "google" | "signed"
    status: ServerStatus
    statusMessage: string
    /** When the alert last happened. */
    statusAt: Date | null
    connected: boolean
    lastSyncedAt: Date | null
    /** OAuth: whether PCP can renew its access, and until when it lasts. */
    oauthConnection: OAuthConnection | null
    /** OAuth: what the sign-in adds to its address, as the owner set it. */
    oauthAuthorizeParams: string
    /** The secret it sends (a header's, a login's password), by name. */
    signInSecret?: string | null
    /** A wrapper whose tools drive the browser (a browser flow). */
    flow?: boolean
  }
  tools: ServerTool[]
  notice: { kind: "ok" | "error"; message: string } | null
  /** Where OAuth servers send you back: what a provider's client lists. */
  redirectUrl: string
  /** The kind's settings form, folded under Advanced. */
  settings: ReactNode
  /**
   * Its pace (components/server-pacing-form.tsx), under Advanced; a server
   * with a Limits section shows it there instead.
   */
  pacing?: ReactNode
  /** Its Limits section (components/server-limits.tsx), after its tools. */
  limits?: ReactNode
  /** What the kind needs from you, shown after About (SSH's keys). */
  children?: ReactNode
  /**
   * The About card's rows every item has (lib/core/item-about.ts): type and
   * definition, source, sync, sharing, instances, and your note.
   */
  about?: ItemAbout
}

/**
 * One server's page: its state and main action at the top, what needs the
 * owner right under it, then About (description, sign-in, on/off, and for
 * an MCP server or an endpoint "Public addresses only"), the kind's own
 * section, its tools, everything set once under Advanced, and
 * Remove last. DESIGN.md › What goes where.
 */
export function ServerDetail({
  server,
  tools,
  notice,
  redirectUrl,
  settings,
  pacing,
  limits,
  children,
  about,
}: ServerDetailProps) {
  const endpoint = server.kind === "openapi"
  const mail = server.kind === "jmap" || server.kind === "imap"
  const calendar = server.kind === "caldav"
  const browser = server.kind === "browser"
  const wrapper = server.kind === "wrapper"
  const ssh = server.kind === "ssh"
  const oauth = server.authType === "oauth"
  const advancedId = useId()
  const [pending, startTransition] = useTransition()
  const [result, setResult] = useState<ServerActionResult>({ status: "idle" })
  const [enabled, setEnabled] = useOptimistic(server.enabled)
  const [publicOnly, setPublicOnly] = useOptimistic(server.publicOnly)
  // An MCP server's and an endpoint's address rule: on the page, where a
  // refusal's link (#public-only) leads.
  const addressRule = server.kind === "mcp" || endpoint
  // A hosted PCP reaches public addresses only: the switch shows on, locked.
  const privateAllowed = useFeature("privateAddresses")
  // Kept here rather than in the form: saving moves the server on from
  // "needs a client", which removes the form, and the note should stay.
  const [clientState, saveClient] = useActionState<
    ServerActionResult,
    FormData
  >(setOAuthClientAction, { status: "idle" })

  function run(action: () => Promise<ServerActionResult>) {
    startTransition(async () => {
      setResult(await action())
    })
  }

  // A refusal's or an approval's link names the switch: it gets the focus.
  useEffect(() => {
    if (!addressRule || window.location.hash !== `#${PUBLIC_ONLY_ANCHOR}`) {
      return
    }
    const target = document.getElementById(PUBLIC_ONLY_ANCHOR)
    target?.scrollIntoView({ behavior: "smooth", block: "center" })
    target?.focus({ preventScroll: true })
  }, [addressRule])

  /** Unfolds Advanced, and puts the cursor in one of its fields. */
  function openAdvanced(field?: string) {
    const details = document.getElementById(advancedId)
    if (!(details instanceof HTMLDetailsElement)) return
    details.open = true
    // A choice's selected option first, so the cursor lands on it.
    const target = field
      ? (details.querySelector<HTMLElement>(`[name="${field}"]:checked`) ??
        details.querySelector<HTMLElement>(`[name="${field}"]`))
      : null
    ;(target ?? details).scrollIntoView({ behavior: "smooth", block: "center" })
    target?.focus({ preventScroll: true })
  }

  // An uploaded schema has nothing to download again; it is replaced
  // under Advanced.
  // A phone says itself what it offers, whenever it calls.
  const canRefresh =
    !wrapper &&
    server.kind !== "device" &&
    (!endpoint || server.specSource === "url")
  const refreshLabel = endpoint
    ? "Re-read schema"
    : mail || calendar
      ? "Check account"
      : ssh
        ? "Check sign-in"
        : server.kind === "service"
          ? "Check service"
          : browser
            ? "Check browser"
            : server.kind === "storage"
              ? "Check folder"
              : "Refresh tools"
  const statusTrouble = server.statusMessage && server.status !== "ok"
  const instances = (about?.instances ?? []).map((instance) => instance.slug)

  return (
    <SharedInstancesProvider instances={instances}>
      <PageHeader
        back={{ href: "/servers", label: "Servers" }}
        icon={<IconTile kind={server.kind} size="lg" />}
        title={server.name}
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <ServerStatusBadge
              status={server.status}
              connected={server.connected}
              enabled={server.enabled}
              kind={server.kind}
              oauth={oauth}
              className="text-sm"
            />
            <span aria-hidden>·</span>
            <span>{serverKindLabel(server.kind)}</span>
            <span aria-hidden>·</span>
            <span>
              {tools.length} {tools.length === 1 ? "tool" : "tools"}
            </span>
            {(endpoint || mail || calendar) && server.readOnly ? (
              <Badge variant="secondary">Read-only</Badge>
            ) : null}
            {wrapper && server.flow ? (
              <Badge variant="secondary">Browser flow</Badge>
            ) : null}
          </span>
        }
        action={
          <>
            {canRefresh ? (
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() => run(() => refreshToolsAction(server.id))}
              >
                {pending ? (endpoint ? "Reading…" : "Checking…") : refreshLabel}
              </Button>
            ) : null}
            {wrapper ? (
              <Button variant="secondary" onClick={() => openAdvanced()}>
                Edit
              </Button>
            ) : null}
            {server.authType === "google" ? (
              <Link
                href="/servers/google"
                className={buttonVariants({
                  variant: server.connected ? "secondary" : "default",
                })}
              >
                {server.connected ? "Manage Google" : "Connect Google"}
              </Link>
            ) : null}
            {oauth ? (
              // A plain anchor, not next/link: the route redirects to the
              // server's sign-in page, which must be a full page load.
              <a
                href={`/api/servers/${server.id}/oauth/start`}
                className={buttonVariants({
                  variant: server.connected ? "secondary" : "default",
                })}
              >
                {server.connected ? "Reconnect" : "Connect"}
              </a>
            ) : null}
          </>
        }
      />

      {/* What the last visit to Connect said is out of date once you have
          given the server a client. */}
      {notice && clientState.status !== "ok" ? (
        notice.kind === "ok" ? (
          <FormNote
            message={notice.message}
            className="rounded-xl bg-card px-4 py-3 text-foreground"
          />
        ) : (
          <FormError
            error={notice.message}
            className="rounded-xl bg-card px-4 py-3"
          />
        )
      ) : null}
      {result.status !== "idle" || clientState.status === "ok" ? (
        <div className="-mt-4 flex flex-col gap-1 px-1 empty:hidden">
          <FormNote
            message={clientState.status === "ok" ? clientState.message : null}
          />
          <FormError error={result.status === "error" ? result.error : null} />
          <FormNote message={result.status === "ok" ? result.message : null} />
        </div>
      ) : null}
      {statusTrouble ? (
        <Attention>
          <p>{server.statusMessage}</p>
          {server.statusAt ? (
            <p className="text-xs opacity-80">
              Last seen <RelativeDate value={server.statusAt} />
            </p>
          ) : null}
        </Attention>
      ) : null}
      {server.oauthConnection && !server.oauthConnection.renewable ? (
        <RenewalNotice server={server} connection={server.oauthConnection} />
      ) : null}
      {oauth && server.status === "client_required" ? (
        <OAuthClientForm
          serverId={server.id}
          redirectUrl={redirectUrl}
          action={saveClient}
          error={clientState.status === "error" ? clientState.error : null}
        />
      ) : null}

      <ListSection title="About">
        <List>
          <div className="flex min-h-14 flex-wrap items-start gap-x-3.5 gap-y-2 px-4 py-3 text-sm">
            <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
              <span className="text-xs text-muted-foreground">Description</span>
              <p
                className={cn(
                  "text-[15px] leading-snug whitespace-pre-line",
                  !server.description && "text-muted-foreground",
                )}
              >
                {server.description || "No description yet."}
              </p>
              <span className="text-xs leading-relaxed text-muted-foreground">
                Assistants read this when they look for a tool. Write it in your
                words.
              </span>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openAdvanced("description")}
            >
              Edit
            </Button>
          </div>
          {about ? <ItemAboutRows about={about} /> : null}
          <SignInRow
            server={server}
            pending={pending}
            onDisconnect={() => run(() => disconnectOAuthAction(server.id))}
            onChange={() => openAdvanced("authType")}
          />
          <ListRow
            title={
              endpoint ? (
                <>
                  Schema read <RelativeDate value={server.lastSyncedAt} />
                </>
              ) : wrapper ? (
                <>
                  Changed <RelativeDate value={server.lastSyncedAt} />
                </>
              ) : server.kind === "device" ? (
                <>
                  Last connected <RelativeDate value={server.lastSyncedAt} />
                </>
              ) : (
                <>
                  Last checked <RelativeDate value={server.lastSyncedAt} />
                </>
              )
            }
            description={
              server.status === "ok" && server.statusMessage
                ? server.statusMessage
                : null
            }
          />
          <SwitchRow
            id={`server-enabled-${server.id}`}
            label="On"
            description="Off hides every tool from every assistant."
            checked={enabled}
            disabled={pending}
            onChange={(event) => {
              const next = event.target.checked
              startTransition(async () => {
                setEnabled(next)
                setResult(await setServerEnabledAction(server.id, next))
              })
            }}
          />
          {addressRule ? (
            <SwitchRow
              id={PUBLIC_ONLY_ANCHOR}
              label="Public addresses only"
              description={
                !privateAllowed
                  ? `Refuse private, local and link-local addresses, and PCP's own, for every request. ${PRIVATE_ADDRESSES_NOT_IN_EDITION}`
                  : endpoint
                    ? "Refuse private, local and link-local addresses, for the schema and for every call. On for endpoints an assistant registers; turn it off only for an API on your own network that you trust this endpoint to reach, or when this machine can only reach the internet through a proxy."
                    : "Refuse private, local and link-local addresses, and PCP's own, for every request to the server and its sign-in, redirects included. On for servers an assistant proposes; turn it off only for a server on your own network that you trust, or when this machine can only reach the internet through a proxy."
              }
              checked={publicOnly || !privateAllowed}
              disabled={pending || !privateAllowed}
              className="scroll-mt-24"
              onChange={(event) => {
                const next = event.target.checked
                startTransition(async () => {
                  setPublicOnly(next)
                  setResult(await setServerPublicOnlyAction(server.id, next))
                })
              }}
            />
          ) : null}
        </List>
      </ListSection>

      {children ? <div className="flex flex-col gap-8">{children}</div> : null}

      {browser ? (
        <ListSection title="Tabs and sign-ins">
          <List>
            <ListRow
              href="/browser"
              title="Browser page"
              description="Its tabs, live, the sign-ins it keeps, and Chromium on this machine. Which sites each token may open is on the token's page, with web fetch."
            />
          </List>
        </ListSection>
      ) : null}

      <ServerTools serverId={server.id} kind={server.kind} tools={tools} />

      {limits}

      <Disclosure
        id={advancedId}
        title="Advanced"
        description={advancedSummary(server.kind)}
      >
        <SharedDefinitionNote instances={instances} kind={server.kind} />
        {endpoint ? <EndpointFacts server={server} /> : null}
        {/* Its own box: made on the server page, it is no list item. */}
        <div className="flex flex-col gap-4">{settings}</div>
        {pacing ? (
          <div className="flex flex-col gap-4 border-t border-separator pt-4">
            {pacing}
          </div>
        ) : null}
      </Disclosure>

      <RemoveServer server={server} />
    </SharedInstancesProvider>
  )
}

function advancedSummary(kind: ServerKind): string {
  switch (kind) {
    case "openapi":
      return "Schema, base URL, sign-in, edits to the schema, name"
    case "jmap":
    case "imap":
      return "Addresses, sign-in, sender, read-only, name"
    case "caldav":
      return "Address, sign-in, read-only, name"
    case "ssh":
      return "Host, port, login, name"
    case "service":
      return "Name, description, secrets for its variables"
    case "storage":
      return "Folder, whose files, umask, read-only, name"
    case "wrapper":
      return "The whole definition as JSON, short name, name"
    case "browser":
      return "Name and description, pacing"
    case "device":
      return "Name and description, pacing"
    case "voice":
      return "Where its providers are set"
    case "support":
      return "Where reports go"
    case "log":
      return "Where the log is"
    default:
      return "Address, sign-in, headers, sign-in app, short name"
  }
}

/** A box for what needs the owner now: amber, at the top. */
function Attention({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl bg-card p-4 text-sm leading-relaxed text-warning ring-1 ring-warning/30">
      {children}
    </div>
  )
}

/** How PCP signs in, and, with OAuth, whether it is signed in. */
function SignInRow({
  server,
  pending,
  onDisconnect,
  onChange,
}: {
  server: ServerDetailProps["server"]
  pending: boolean
  onDisconnect: () => void
  /** Opens the sign-in fields under Advanced (#249). */
  onChange: () => void
}) {
  const change = (
    <Button
      variant="ghost"
      size="sm"
      aria-label="Change sign-in"
      onClick={onChange}
    >
      Change
    </Button>
  )

  if (
    server.kind === "browser" ||
    server.kind === "wrapper" ||
    server.kind === "ssh" ||
    server.kind === "service" ||
    server.kind === "storage" ||
    server.kind === "device" ||
    server.kind === "voice" ||
    server.kind === "support" ||
    server.kind === "log"
  ) {
    return null
  }

  if (server.authType === "google") {
    return (
      <ListRow
        title="Sign-in"
        description={
          server.connected
            ? "Signed in through your Google account, which PCP renews on its own."
            : "Not signed in: Google is connected once for all its servers, on its own page."
        }
        trailing={
          <Link
            href="/servers/google"
            className="text-[13px] text-primary hover:underline"
          >
            {server.connected ? "Manage" : "Connect"}
          </Link>
        }
      />
    )
  }

  if (server.authType === "oauth") {
    const connection = server.oauthConnection

    return (
      <ListRow
        title="Sign-in"
        description={
          !server.connected ? (
            "With OAuth, not signed in yet: Connect opens the server's sign-in."
          ) : connection?.renewable ? (
            "Signed in with OAuth. PCP renews its access on its own."
          ) : connection?.expiresAt ? (
            <>
              Signed in with OAuth, until{" "}
              <LocalDate value={connection.expiresAt} />.
            </>
          ) : (
            "Signed in with OAuth."
          )
        }
        trailing={
          <div className="flex items-center gap-1">
            {server.connected ? (
              <Button
                variant="plain"
                size="sm"
                disabled={pending}
                onClick={onDisconnect}
              >
                Disconnect
              </Button>
            ) : null}
            {change}
          </div>
        }
      />
    )
  }

  return (
    <ListRow
      title="Sign-in"
      description={
        server.signInSecret &&
        (server.authType === "header" || server.authType === "basic")
          ? `Sends your secret "${server.signInSecret}".`
          : undefined
      }
      trailing={
        <div className="flex items-center gap-1">
          <RowValue>
            {server.authType === "header"
              ? "A secret in a header"
              : server.authType === "basic"
                ? "User name and password"
                : server.authType === "signed"
                  ? "Signed requests"
                  : "None"}
          </RowValue>
          {change}
        </div>
      }
    />
  )
}

/**
 * An endpoint's facts its form does not show as they are: where requests
 * go (the form's base URL is left empty, for the owner to type), and where
 * the schema came from and when it was read. Which addresses it may reach
 * is the switch in About.
 * Every other kind's form shows its own settings whole.
 */
function EndpointFacts({ server }: { server: ServerDetailProps["server"] }) {
  const code = (value: string) => (
    <code className="text-[13px] break-all text-foreground">{value}</code>
  )
  const facts: Array<{ label: string; value: ReactNode }> = [
    { label: "Requests go to", value: code(server.url) },
    {
      label: "Schema",
      value:
        server.specSource === "url" && server.specUrl ? (
          <>from {code(server.specUrl)}</>
        ) : (
          "Uploaded"
        ),
    },
    { label: "Read", value: <LocalDate value={server.lastSyncedAt} /> },
  ]

  return (
    <dl className="flex flex-col divide-y divide-separator rounded-lg bg-field">
      {facts.map((fact) => (
        <div
          key={fact.label}
          className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-3 py-2.5"
        >
          <dt className="w-32 shrink-0 text-xs text-muted-foreground">
            {fact.label}
          </dt>
          <dd className="min-w-0 flex-1 text-[13px]">{fact.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Last on the page, centred and red, with what it does. */
function RemoveServer({ server }: { server: ServerDetailProps["server"] }) {
  // Its container goes first, with choices of what else goes with it.
  if (server.kind === "service") {
    return <ServiceRemove serviceId={server.id} name={server.name} />
  }

  const what =
    server.kind === "openapi"
      ? "Deletes the endpoint, its tool list and PCP's copy of its schema. Secrets you added stay."
      : server.kind === "jmap" || server.kind === "imap"
        ? "Takes the account out of PCP, with its tool list and any OAuth tokens PCP holds for it. Your mail stays on the server, and secrets you added stay."
        : server.kind === "caldav"
          ? "Takes the account out of PCP, with its tool list and any OAuth tokens PCP holds for it. Your calendars and reminders stay on the server, and secrets you added stay."
          : server.kind === "ssh"
            ? "Takes the server out of PCP and deletes PCP's key for it. Nothing on the server changes: take the key out of authorized_keys there too. Its storage folders stay in PCP, without a way to reach them."
            : server.kind === "storage"
              ? "Takes the folder out of PCP, with its tools. The folder and its files stay on the server."
              : server.kind === "browser"
                ? "Takes the browser away from assistants and closes its tabs. The sign-ins it keeps stay until you forget them on the Browser page."
                : server.kind === "device"
                  ? "Takes your phone's own tools away from assistants. The phone stays signed in, and its tools come back when it next calls, at the levels they start with; to stop the phone, revoke its token."
                  : server.kind === "voice"
                    ? "Takes these tools away from assistants. They stay while Settings → Voice has a provider or chat gateway: turn them off above instead."
                    : server.kind === "support"
                      ? "Takes these tools away from assistants. They stay while reporting is on, on the Support page: turn them off above instead."
                      : server.kind === "log"
                        ? "PCP Log is always there: turn it off above, or block its tools, instead."
                        : server.kind === "wrapper"
                          ? "Deletes the wrapper and its tools. The tools it stands in for show in search again; secrets you added stay."
                          : "Deletes the server, its tool list and any OAuth tokens PCP holds for it. Secrets you added stay."

  return (
    <div className="flex flex-col items-center gap-1.5 pt-2 text-center">
      <form
        action={() => deleteServerAction(server.id)}
        onSubmit={(event) => {
          if (!window.confirm(`Remove ${server.name} from PCP?`)) {
            event.preventDefault()
          }
        }}
      >
        <SubmitButton variant="destructive" pendingText="Removing…">
          Remove {server.name}
        </SubmitButton>
      </form>
      <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
        {what}
      </p>
    </div>
  )
}

/**
 * A sign-in PCP cannot renew: says until when it lasts, and what to do about
 * it. Signing in again fixes it when PCP knows what the provider needs
 * (Google); otherwise the server's documentation names the parameters, which
 * are asked for here and applied by signing in again.
 */
function RenewalNotice({
  server,
  connection,
}: {
  server: ServerDetailProps["server"]
  connection: OAuthConnection
}) {
  const start = `/api/servers/${server.id}/oauth/start`
  const [state, action] = useActionState<ServerActionResult, FormData>(
    setSignInParamsAction,
    { status: "idle" },
  )

  // Saved: sign in again, which is when the parameters apply. A full page
  // load, as the route redirects to the server's sign-in page.
  useEffect(() => {
    if (state.status === "ok") {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load on purpose
      window.location.assign(start)
    }
  }, [state, start])

  const lasts = connection.expiresAt ? (
    <>
      until <LocalDate value={connection.expiresAt} />
    </>
  ) : (
    "for a limited time"
  )

  if (connection.reconnectRenews) {
    return (
      <Attention>
        <p>
          This sign-in to {server.name} lasts {lasts}, and PCP cannot renew it.
          Choose Reconnect above to fix that: PCP now asks for access it can
          renew.
        </p>
      </Attention>
    )
  }

  const prefix = `sign-in-params-${server.id}`

  return (
    <Attention>
      <form action={action} className="flex flex-col gap-4">
        <input type="hidden" name="id" value={server.id} />
        <p>
          This sign-in to {server.name} lasts {lasts}, and PCP cannot renew it,
          so you would have to reconnect then. Many servers give renewable
          access only when the sign-in asks for it: enter what the server&apos;s
          documentation says, and sign in again.
        </p>
        <div className="text-foreground">
          <Field
            label="Extra sign-in parameters"
            htmlFor={`${prefix}-params`}
            hint="Added to the sign-in address, like access_type=offline&prompt=consent."
          >
            <Input
              id={`${prefix}-params`}
              name="oauthAuthorizeParams"
              defaultValue={server.oauthAuthorizeParams}
              required
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        </div>
        <FormError error={state.status === "error" ? state.error : null} />
        <div>
          <SubmitButton size="sm" pendingText="Saving…">
            Save and reconnect
          </SubmitButton>
        </div>
      </form>
    </Attention>
  )
}

/**
 * The client a server that does not let PCP register itself needs, asked for
 * where its status says so. Scope and sign-in parameters stay under
 * Advanced.
 */
function OAuthClientForm({
  serverId,
  redirectUrl,
  action,
  error,
}: {
  serverId: string
  redirectUrl: string
  action: (formData: FormData) => void
  error: string | null
}) {
  const prefix = `oauth-client-${serverId}`

  return (
    <Attention>
      <form action={action} className="flex flex-col gap-4">
        <input type="hidden" name="id" value={serverId} />
        <p>
          This server lets no app register itself. Create an OAuth client in the
          provider&apos;s developer settings with this redirect URI, and enter
          its client ID and secret here:
        </p>
        <div className="flex flex-col gap-4 text-foreground">
          <CopyableValue value={redirectUrl} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Client ID" htmlFor={`${prefix}-id`}>
              <Input
                id={`${prefix}-id`}
                name="oauthClientId"
                required
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field
              label="Client secret"
              htmlFor={`${prefix}-secret`}
              hint="Saved as one of your secrets."
            >
              <Input
                id={`${prefix}-secret`}
                name="oauthClientSecretValue"
                type="password"
                autoComplete="off"
              />
            </Field>
          </div>
        </div>
        <FormError error={error} />
        <div>
          <SubmitButton size="sm" pendingText="Saving…">
            Save client
          </SubmitButton>
        </div>
      </form>
    </Attention>
  )
}
