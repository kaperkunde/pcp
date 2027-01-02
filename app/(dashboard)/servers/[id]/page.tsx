import { offServers } from "@/lib/core/off-servers"
import type { Metadata } from "next"
import { loadResourceLimits } from "@/lib/core/resources/state"
import Link from "next/link"
import { notFound } from "next/navigation"

import { BrowserDescribeForm } from "@/components/browser-describe-form"
import { CalendarAccountForm } from "@/components/calendar-account-form"
import { DeviceCard } from "@/components/device-card"
import { DeviceDescribeForm } from "@/components/device-describe-form"
import { EndpointForm } from "@/components/endpoint-form"
import { MailAccountForm } from "@/components/mail-account-form"
import { PageColumn } from "@kaperkunde/ui/page"
import { ServerDetail } from "@/components/server-detail"
import { ServerForm } from "@/components/server-form"
import { ServerLimits } from "@/components/server-limits"
import { ServerPacingForm } from "@/components/server-pacing-form"
import { ExitsCard } from "@/components/exits-card"
import { ServiceFoldersCard } from "@/components/service-folders"
import { ServiceCard } from "@/components/service-card"
import { ListSection } from "@kaperkunde/ui/list"
import {
  FailedServiceForm,
  ServiceSettingsForm,
} from "@/components/service-form"
import { SshAccessCard } from "@/components/ssh-access-card"
import { SshServerForm } from "@/components/ssh-server-form"
import { StorageCard } from "@/components/storage-card"
import { StorageFolderForm } from "@/components/storage-folder-form"
import { StorageFoldersCard } from "@/components/storage-folders-card"
import { WrapperForm } from "@/components/wrapper-form"
import { db } from "@/lib/core/db"
import { isPcpError } from "@/lib/core/errors"
import { oauthRedirectUrl } from "@/lib/core/oauth-client"
import { storedSpec } from "@/lib/core/endpoints"
import { storedJwtValues, storedSigning } from "@/lib/core/signing/rows"
import { jwtFieldValues } from "@/lib/jwt-fields"
import { readCallPlan } from "@/lib/core/openapi/plan"
import { serverLimitsView } from "@/lib/core/gate/proposals"
import { pacingOverview, serverPacing } from "@/lib/core/pacing/config"
import { listSecrets } from "@/lib/core/secrets"
import {
  asServerKind,
  extraAuthHeaders,
  getServer,
  isMailKind,
  type AuthType,
  type ServerStatus,
} from "@/lib/core/servers"
import { listExits } from "@/lib/core/exits/exits"
import { serviceView } from "@/lib/core/services/services"
import { sshServerView } from "@/lib/core/ssh/hosts"
import {
  listStorageRoots,
  loadStorageRoot,
  plainStorageFolders,
  storageRootView,
} from "@/lib/core/storage/roots"
import { describeOAuthConnection } from "@/lib/core/upstream"
import { getWrapper, replacedTools } from "@/lib/core/wrappers/admin"
import { itemAbout } from "@/lib/core/item-about"
import {
  loadToolTiers,
  tierBelowCalls,
  type TierInfo,
} from "@/lib/core/tool-tiers"
import { loadGroupings, type Grouping } from "@/lib/core/tool-groups/rows"
import { readDevice } from "@/lib/core/voice/device/server"
import { deviceOnline } from "@/lib/core/voice/link"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"
import { publicAuthWords, publicPort } from "@/lib/core/services/publication"
import { ServiceMcpAuth } from "@/components/service-mcp-auth"
import { ServicePcpAccess } from "@/components/service-pcp-access"
import { ServicePublicAddress } from "@/components/service-public-address"
import { ServiceUpdates } from "@/components/service-updates"
import { DEFAULT_PCP_ENV } from "@/lib/core/services/pcp-access"
import { pcpAccessSetup } from "@/lib/server/pcp-access-setup"

export const metadata: Metadata = { title: "Server" }

/** A tool's tier as the page shows it. */
/** The argument names a tool's input schema lists, to group by (#232). */
function argumentNamesOf(inputSchema: string): string[] {
  try {
    const parsed: unknown = JSON.parse(inputSchema)
    const properties =
      parsed !== null && typeof parsed === "object"
        ? (parsed as { properties?: unknown }).properties
        : null

    return properties !== null && typeof properties === "object"
      ? Object.keys(properties).slice(0, 100)
      : []
  } catch {
    return []
  }
}

function shownGrouping(grouping: Grouping | undefined) {
  return grouping
    ? {
        arguments: grouping.arguments,
        canonical: grouping.canonical,
        label: grouping.label,
        calls: grouping.calls,
        perValue: grouping.perValue === true,
        groups: grouping.groups,
      }
    : null
}

function shownTier(info: TierInfo) {
  return {
    tier: info.tier,
    derived: info.derived,
    override: info.override,
    below: tierBelowCalls(info),
  }
}

export default async function ServerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireContext()
  const { id } = await params
  const query = await searchParams

  let server: Awaited<ReturnType<typeof getServer>>

  try {
    server = await getServer(ctx, id)
  } catch (error) {
    if (isPcpError(error) && error.code === "not_found") {
      notFound()
    }

    throw error
  }

  const kind = asServerKind(server.kind)
  const endpoint = kind === "openapi"
  const mail = isMailKind(kind)
  const browser = kind === "browser"

  // A restored vault's browser, SSH servers and services stay in it, with no
  // page, where this PCP has none.
  if ((await offServers(ctx, [server])).size > 0) {
    notFound()
  }
  const ssh = kind === "ssh" ? sshServerView(server) : null
  const exits = ssh ? await listExits(ctx, { serverId: server.id }) : []
  const folders = ssh ? await listStorageRoots(ctx, server.id) : []
  const storage =
    kind === "storage"
      ? storageRootView(await loadStorageRoot(ctx, server.id))
      : null
  const wrapper = kind === "wrapper" ? await getWrapper(ctx, { id }) : null
  const device = kind === "device" ? await readDevice(ctx, id) : null
  const service = kind === "service" ? await serviceView(ctx, id) : null
  // The port a public address would lead to; none for an exit's service.
  const servicePort =
    service && !service.failure && service.definition.registers.kind !== "exit"
      ? publicPort(service.definition)
      : null
  const replaced = await replacedTools(ctx, server.id)
  // Each tool's tier, and whether the owner chose it (tool-tiers.ts).
  const tiers = await loadToolTiers(ctx, [server])
  const groupings = await loadGroupings(ctx, [server.id])
  const about = await itemAbout(ctx, "server", server.id)
  const spec = endpoint
    ? await db().openApiSpec.findUnique({
        where: { serverId: server.id },
        select: { fetchedAt: true },
      })
    : null
  const patches = endpoint
    ? ((await storedSpec(ctx, server.id))?.patches ?? [])
    : []
  // How it signs its requests (#228): the definition's, shown to edit.
  const signing = endpoint ? await storedSigning(ctx, server.id) : null

  const authExtraHeaders = await extraAuthHeaders(ctx, server.id)

  const allSecrets = await listSecrets(ctx)
  const secrets = allSecrets
    .filter((secret) => secret.kind === "text")
    .map(({ id, name }) => ({ id, name }))

  const redirectUrl = oauthRedirectUrl(await publicUrlFor(ctx))

  const oauthConnection = await describeOAuthConnection(ctx, server).catch(
    () => null,
  )

  const notice =
    typeof query.error === "string" && query.error
      ? { kind: "error" as const, message: query.error }
      : query.connected
        ? {
            kind: "ok" as const,
            message: `Connected to ${server.name}. Tell the assistant that asked that it is connected, and it carries on.`,
          }
        : null

  // PCP's own store has no folder to choose: nothing to set but its
  // tools' levels.
  const settings =
    server.authType === "google" ? (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        This server signs in through your Google account, so its address and
        sign-in are set on the{" "}
        <Link href="/servers/google" className="text-primary hover:underline">
          Google page
        </Link>
        , not here.
      </p>
    ) : kind === "voice" ? (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        The voice providers, the chat gateways, their keys and which phones get
        a voice key are set on{" "}
        <Link href="/settings/voice" className="text-primary hover:underline">
          Settings → Voice
        </Link>
        , not here.
      </p>
    ) : kind === "support" ? (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        Where reports go, and whether assistants may handle each other&apos;s,
        is set on the{" "}
        <Link href="/support" className="text-primary hover:underline">
          Support page
        </Link>
        , not here.
      </p>
    ) : kind === "log" ? (
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        The log itself is on the{" "}
        <Link href="/log" className="text-primary hover:underline">
          Log page
        </Link>
        , and how long it is kept under{" "}
        <Link href="/settings#cleanup" className="text-primary hover:underline">
          Settings → Cleanup
        </Link>
        , not here.
      </p>
    ) : storage?.backend === "local" ? null : storage ? (
      <StorageFolderForm
        initial={{
          id: server.id,
          name: server.name,
          slug: server.slug,
          description: server.description,
          path: storage.path,
          writeAs: storage.writeAs,
          umask: storage.umask,
          readOnly: storage.readOnly,
        }}
        login={storage.host?.login ?? ""}
      />
    ) : service?.failure ? null : service ? (
      <ServiceSettingsForm
        initial={{
          id: server.id,
          name: server.name,
          slug: server.slug,
          description: server.description,
          env: Object.fromEntries(
            service.env
              .filter((entry) => entry.secretId)
              .map((entry) => [entry.name, entry.secretId!]),
          ),
          values: Object.fromEntries(
            service.env
              .filter((entry) => entry.value !== null)
              .map((entry) => [entry.name, entry.value!]),
          ),
        }}
        variables={service.definition.env
          .filter((entry) => entry.pcp === undefined)
          .map((entry) => ({
            name: entry.name,
            required: entry.required,
            description: entry.description,
            plain: entry.plain,
            value: entry.value ?? null,
            generated: entry.generated !== undefined,
          }))}
        secrets={secrets}
      />
    ) : wrapper ? (
      <WrapperForm
        initial={{
          id: wrapper.id,
          name: wrapper.name,
          slug: wrapper.slug,
          description: wrapper.description,
          callLevels: wrapper.callLevels,
          definition: JSON.stringify(
            {
              tools: wrapper.tools,
              secrets: wrapper.secrets,
              ...(wrapper.pace ? { pace: wrapper.pace } : {}),
            },
            null,
            2,
          ),
        }}
        secretNames={secrets.map((secret) => secret.name)}
        found={
          wrapper.foundSecrets.length > 0 ? (
            <p
              id="found-secrets"
              className="text-[13px] leading-relaxed text-muted-foreground"
            >
              Typed into pages, found in the program:{" "}
              {wrapper.foundSecrets.map((entry, index) => (
                <span key={entry.secret}>
                  {index > 0 ? ", " : null}
                  <span className="font-medium text-foreground">
                    {entry.secret}
                  </span>{" "}
                  (
                  {entry.parts
                    .map((part) =>
                      part === "username" ? "login name" : "password",
                    )
                    .join(" and ")}
                  )
                </span>
              ))}
              . PCP types them only at the sites you bound them to, or after
              asking you.
            </p>
          ) : null
        }
      />
    ) : browser ? (
      <BrowserDescribeForm
        name={server.name}
        description={server.description}
      />
    ) : kind === "device" ? (
      <DeviceDescribeForm
        id={server.id}
        name={server.name}
        description={server.description}
      />
    ) : ssh ? (
      <SshServerForm
        initial={{
          id: server.id,
          name: server.name,
          slug: server.slug,
          description: server.description,
          host: ssh.host,
          port: String(ssh.port),
          username: ssh.username,
        }}
      />
    ) : kind === "caldav" ? (
      <CalendarAccountForm
        initial={{
          id: server.id,
          name: server.name,
          slug: server.slug,
          description: server.description,
          url: server.url,
          readOnly: server.readOnly,
          authType:
            server.authType === "header" || server.authType === "oauth"
              ? server.authType
              : "basic",
          authUsername: server.authUsername ?? "",
          authSecretId: server.authSecretId ?? "",
          oauthClientId: server.oauthClientId ?? "",
          oauthClientSecretId: server.oauthClientSecretId ?? "",
          oauthScope: server.oauthScope ?? "",
          oauthAuthorizeParams: server.oauthAuthorizeParams ?? "",
        }}
        secrets={secrets}
        redirectUrl={redirectUrl}
      />
    ) : mail ? (
      <MailAccountForm
        initial={{
          id: server.id,
          protocol: kind === "imap" ? "imap" : "jmap",
          name: server.name,
          slug: server.slug,
          description: server.description,
          url: server.url,
          smtpUrl: server.smtpUrl ?? "",
          readOnly: server.readOnly,
          authType:
            server.authType === "header" || server.authType === "oauth"
              ? server.authType
              : "basic",
          authUsername: server.authUsername ?? "",
          authSecretId: server.authSecretId ?? "",
          mailFrom: server.mailFrom ?? "",
          mailSaveSent:
            server.mailSaveSent === "always" || server.mailSaveSent === "never"
              ? server.mailSaveSent
              : "auto",
          oauthClientId: server.oauthClientId ?? "",
          oauthClientSecretId: server.oauthClientSecretId ?? "",
          oauthScope: server.oauthScope ?? "",
          oauthAuthorizeParams: server.oauthAuthorizeParams ?? "",
        }}
        secrets={secrets}
        redirectUrl={redirectUrl}
      />
    ) : endpoint ? (
      <EndpointForm
        initial={{
          id: server.id,
          name: server.name,
          slug: server.slug,
          description: server.description,
          specSource: server.specSource === "upload" ? "upload" : "url",
          specUrl: server.specUrl ?? "",
          specReadAt: spec?.fetchedAt ?? null,
          specUrlFromAssistant: server.specUrlFromAssistant,
          patches: patches.length > 0 ? JSON.stringify(patches, null, 2) : "",
          // Not prefilled: a value in the field is something the owner
          // typed, which is what lets them confirm where a secret goes.
          baseUrl: "",
          currentBaseUrl: server.url,
          readOnly: server.readOnly,
          publicOnly: server.publicOnly,
          authType:
            server.authType === "header" ||
            server.authType === "basic" ||
            server.authType === "oauth" ||
            server.authType === "signed"
              ? server.authType
              : "none",
          authUsername: server.authUsername ?? "",
          authHeaderName: server.authHeaderName ?? "Authorization",
          authValueTemplate: server.authValueTemplate ?? "Bearer {{secret}}",
          authSecretId: server.authSecretId ?? "",
          authExtraHeaders,
          oauthClientId: server.oauthClientId ?? "",
          oauthClientSecretId: server.oauthClientSecretId ?? "",
          oauthScope: server.oauthScope ?? "",
          oauthAuthorizeParams: server.oauthAuthorizeParams ?? "",
          signingScheme: signing?.scheme ?? "recipe",
          signingRegion: signing?.scheme === "aws-sigv4" ? signing.region : "",
          signingService:
            signing?.scheme === "aws-sigv4" ? signing.service : "",
          signingRealm:
            signing?.scheme === "oauth1-hmac-sha1" ? (signing.realm ?? "") : "",
          signingRecipe:
            signing?.scheme === "recipe"
              ? JSON.stringify(signing.recipe, null, 2)
              : "",
          jwt: jwtFieldValues(
            signing?.scheme === "jwt" ? signing.jwt : null,
            await storedJwtValues(ctx, server.id),
          ),
          signKeyIdSecretId: server.signKeyIdSecretId ?? "",
          signTokenSecretId: server.signTokenSecretId ?? "",
          signTokenSecretSecretId: server.signTokenSecretSecretId ?? "",
        }}
        secrets={secrets}
        redirectUrl={redirectUrl}
        maxSpecMb={Math.round((await loadResourceLimits()).specBytes / 1048576)}
      />
    ) : (
      <ServerForm
        initial={{
          id: server.id,
          name: server.name,
          slug: server.slug,
          url: server.url,
          description: server.description,
          authType: server.authType as AuthType,
          authHeaderName: server.authHeaderName ?? "Authorization",
          authValueTemplate: server.authValueTemplate ?? "Bearer {{secret}}",
          authSecretId: server.authSecretId ?? "",
          authExtraHeaders,
          oauthClientId: server.oauthClientId ?? "",
          oauthClientSecretId: server.oauthClientSecretId ?? "",
          oauthScope: server.oauthScope ?? "",
          oauthAuthorizeParams: server.oauthAuthorizeParams ?? "",
          publicOnly: server.publicOnly,
        }}
        secrets={secrets}
        redirectUrl={redirectUrl}
      />
    )

  // A wrapper's tool is paced by the calls its program makes; PCP Voice's
  // and PCP Support's reach no place to pace.
  const pace = await serverPacing(ctx, server.id)
  const pacing =
    kind === "wrapper" ||
    kind === "voice" ||
    kind === "support" ||
    kind === "log" ? null : (
      <ServerPacingForm
        key={JSON.stringify(pace)}
        serverId={server.id}
        pace={pace}
        browser={browser}
        defaults={await pacingDefaults(ctx, browser)}
      />
    )

  // How fast PCP calls it (lib/core/gate/): its limits, load and pace in
  // one section; the browser keeps its pace per site under Advanced.
  const limitsView = await serverLimitsView(ctx, server)
  const limits = limitsView ? (
    <ServerLimits
      key={JSON.stringify(limitsView.limits)}
      serverId={server.id}
      view={limitsView}
      pacing={pacing}
    />
  ) : null

  return (
    <PageColumn width="narrow">
      <ServerDetail
        server={{
          id: server.id,
          kind,
          name: server.name,
          slug: server.slug,
          description: server.description,
          url: server.url,
          smtpUrl: server.smtpUrl,
          enabled: server.enabled,
          readOnly: server.readOnly,
          publicOnly: server.publicOnly,
          specSource:
            server.specSource === "url" || server.specSource === "upload"
              ? server.specSource
              : null,
          specUrl: server.specUrl,
          authType: server.authType as AuthType,
          status: server.status as ServerStatus,
          statusMessage: server.statusMessage,
          statusAt: server.statusAt,
          connected:
            (server.authType !== "oauth" && server.authType !== "google") ||
            server.oauthConnectedAt !== null,
          lastSyncedAt: server.lastSyncedAt,
          oauthConnection,
          oauthAuthorizeParams: server.oauthAuthorizeParams ?? "",
          signInSecret:
            allSecrets.find((secret) => secret.id === server.authSecretId)
              ?.name ?? null,
          flow: wrapper?.flow ?? false,
        }}
        tools={server.tools.map((tool) => {
          const plan = readCallPlan(tool.operation)

          return {
            name: tool.name,
            title: tool.title,
            description: tool.description,
            descriptionOverride: tool.descriptionOverride,
            operation: plan ? { method: plan.method, path: plan.path } : null,
            replacedBy: replaced.get(tool.name) ?? [],
            argumentNames: argumentNamesOf(tool.inputSchema),
            grouping: shownGrouping(groupings.get(`${server.id}/${tool.name}`)),
            tier: shownTier(
              tiers.get(`${server.id}/${tool.name}`) ?? {
                tier: "destructive",
                derived: "destructive",
                override: null,
                seen: null,
              },
            ),
          }
        })}
        notice={notice}
        redirectUrl={redirectUrl}
        settings={settings}
        pacing={limits ? null : pacing}
        limits={limits}
        about={about}
      >
        {device ? (
          <DeviceCard
            device={device}
            online={deviceOnline(ctx.vaultId, device.tokenId)}
            tokenHref={`/tokens/${device.tokenId}`}
          />
        ) : null}
        {ssh ? <SshAccessCard serverId={server.id} view={ssh} /> : null}
        {storage ? <StorageCard view={storage} /> : null}
        {ssh ? (
          <StorageFoldersCard serverId={server.id} folders={folders} />
        ) : null}
        {ssh ? <ExitsCard serverId={server.id} exits={exits} /> : null}
        {service ? <ServiceCard view={service} /> : null}
        {service && !service.failure ? (
          <ServiceUpdates
            serviceId={server.id}
            name={server.name}
            updates={service.updates}
            hasFolders={service.folders.folders.length > 0}
          />
        ) : null}
        {service &&
        !service.failure &&
        service.definition.registers.kind !== "exit" ? (
          <ServicePcpAccess
            serviceId={server.id}
            name={server.name}
            access={service.pcp}
            defaults={DEFAULT_PCP_ENV}
            stopped={service.intent === "stopped"}
            setup={await pcpAccessSetup(ctx)}
          />
        ) : null}
        {service?.host &&
        !service.failure &&
        service.registered &&
        service.definition.registers.kind === "mcp" ? (
          <ServiceMcpAuth
            serviceId={server.id}
            name={server.name}
            auth={service.definition.registers.auth ?? null}
            variables={service.definition.env
              .filter((entry) => !entry.plain && entry.pcp === undefined)
              .map((entry) => ({
                name: entry.name,
                secretId:
                  service.env.find((each) => each.name === entry.name)
                    ?.secretId ?? null,
                generated: entry.generated !== undefined,
              }))}
            secrets={secrets}
          />
        ) : null}
        {service && (service.publication || servicePort !== null) ? (
          <ServicePublicAddress
            serviceId={server.id}
            name={server.name}
            url={
              service.publication
                ? `${(await publicUrlFor(ctx)).replace(/\/+$/, "")}${service.publication.path}`
                : null
            }
            answers={service.publication?.answers ?? false}
            port={servicePort ?? 0}
            auth={publicAuthWords(service.definition)}
          />
        ) : null}
        {service?.host && service.definition.registers.kind !== "exit" ? (
          <ServiceFoldersCard
            serviceId={server.id}
            name={server.name}
            host={service.host.name}
            folders={service.folders}
            suggestions={await plainStorageFolders(ctx, service.host.id)}
            stopped={service.intent === "stopped"}
            failed={service.failure !== null}
          />
        ) : null}
        {service?.failure ? (
          <ListSection
            title="Change it and launch again"
            description="Only what you can change without approving it again: the host ports, its settings and the secrets for its variables. Another image, port, address or SSH server needs a new proposal."
          >
            <FailedServiceForm
              initial={{
                id: server.id,
                address: service.ask.address,
                loopback:
                  service.ask.address === "::1" ||
                  service.ask.address.startsWith("127."),
                ports: service.definition.ports.map((port) => ({
                  container: port.container,
                  host:
                    service.ask.ports.find(
                      (entry) => entry.container === port.container,
                    )?.host ?? null,
                })),
                env: Object.fromEntries(
                  service.env
                    .filter((entry) => entry.secretId)
                    .map((entry) => [entry.name, entry.secretId!]),
                ),
                values: Object.fromEntries(
                  service.env
                    .filter((entry) => entry.value !== null)
                    .map((entry) => [entry.name, entry.value!]),
                ),
              }}
              variables={service.definition.env
                .filter((entry) => entry.pcp === undefined)
                .map((entry) => ({
                  name: entry.name,
                  required: entry.required,
                  description: entry.description,
                  plain: entry.plain,
                  value: entry.value ?? null,
                  generated: entry.generated !== undefined,
                }))}
              secrets={secrets}
            />
          </ListSection>
        ) : null}
      </ServerDetail>
    </PageColumn>
  )
}

/** What a server follows without a pace of its own, by kind of call. */
async function pacingDefaults(
  ctx: Awaited<ReturnType<typeof requireContext>>,
  browser: boolean,
) {
  const { classes } = await pacingOverview(ctx)

  return browser
    ? [
        {
          label: "actions in a page, per site:",
          pace: classes.browser_act.pace,
        },
        {
          label: "opening a page, per site:",
          pace: classes.browser_navigate.pace,
        },
      ]
    : [
        {
          label: "calls that change things:",
          pace: classes.server_change.pace,
        },
        { label: "calls that only read:", pace: classes.server_read.pace },
      ]
}
