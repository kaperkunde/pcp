import {
  AudioLines,
  Bot,
  FolderGit2,
  Link2,
  Wrench,
  RefreshCw,
} from "lucide-react"
import type { Metadata } from "next"

import { ExportCard, RestoreCard } from "@/components/backup-cards"
import { CleanupCard } from "@/components/cleanup-card"
import { CopyableValue } from "@kaperkunde/ui/copy-button"
import { DeleteVaultCard } from "@/components/delete-vault-card"
import { EmbeddingsCard } from "@/components/embeddings-card"
import { ImageUnderstanding } from "@/components/image-understanding"
import { WebSearchCard } from "@/components/web-search-card"
import { webSearchOverview } from "@/lib/core/websearch/config"
import { FormNote } from "@kaperkunde/ui/form-status"
import { PageColumn } from "@kaperkunde/ui/page"
import { PacingCard } from "@/components/pacing-card"
import { PageHeader } from "@kaperkunde/ui/page"
import { RepeatedCallsCard } from "@/components/repeated-calls-card"
import { ResourcesCard } from "@/components/resources-card"
import {
  ChangePasswordForm,
  RecoveryKeyCard,
  SessionsCard,
} from "@/components/settings-forms"
import { NetworkSection } from "@/components/settings-network"
import { TouchIdCard } from "@/components/touch-id-card"
import { IconTile } from "@/components/ui/icon-tile"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { UpdatesCard } from "@/components/updates-card"
import { readAgentConfig, reviewsOn } from "@/lib/core/agent/config"
import { duplicateCallsOverview } from "@/lib/core/calls/config"
import { cleanupOverview } from "@/lib/core/cleanup/runtime"
import { deviceKeyInfo } from "@/lib/core/device-keys"
import { hostSettingsManaged } from "@/lib/core/edition"
import { embeddingsOverview } from "@/lib/core/embeddings/config"
import { isLocalAddress } from "@/lib/core/local-address"
import { networkNotices, networkOverview } from "@/lib/core/network/runtime"
import { pacingOverview } from "@/lib/core/pacing/config"
import { resourcesOverview } from "@/lib/core/resources/state"
import { getSetting, SETTING_PUBLIC_URL } from "@/lib/core/settings"
import { updatesOverview } from "@/lib/core/updates/state"
import { getVault } from "@/lib/core/vault"
import { readVoiceProviders } from "@/lib/core/voice/config"
import { PCP_VERSION } from "@/lib/core/version"
import { desktopUpdater, isDesktopApp } from "@/lib/server/desktop"
import {
  autoUpdated,
  hostUpdater,
  hostUpdaterFollowsChannel,
  installKind,
} from "@/lib/server/install-kind"
import { publicUrlFor, requestOrigin } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"
import { featureOn } from "@/lib/core/edition"

export const metadata: Metadata = { title: "Settings" }

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const ctx = await requireContext()
  const query = await searchParams
  const [
    pinned,
    detected,
    publicUrl,
    vault,
    network,
    notices,
    updates,
    touchId,
    cleanup,
    resources,
    pacing,
    embeddings,
    webSearch,
    repeatedCalls,
    agent,
    voices,
  ] = await Promise.all([
    getSetting(ctx, SETTING_PUBLIC_URL),
    requestOrigin(),
    publicUrlFor(ctx),
    getVault(ctx.vaultId),
    networkOverview(),
    networkNotices(),
    updatesOverview(),
    deviceKeyInfo(ctx.vaultId),
    cleanupOverview(),
    resourcesOverview(),
    pacingOverview(ctx),
    embeddingsOverview(ctx),
    webSearchOverview(ctx),
    duplicateCallsOverview(ctx),
    readAgentConfig(ctx),
    readVoiceProviders(ctx),
  ])

  return (
    <PageColumn width="narrow">
      <PageHeader title="Settings" />
      {query.restored === "1" ? (
        <FormNote message="Restored from the export. You are signed in with the same password as before." />
      ) : null}

      <ListSection title="General">
        <List>
          <ListRow
            icon={
              <IconTile
                icon={Link2}
                size="sm"
                className="bg-tile-browser text-tile-browser-foreground"
              />
            }
            title="Connection address"
            description="Add this as a remote MCP server in your assistant, with an API token as the bearer token. It offers search and the execute and run tools (Read, Write and Destructive), which reach every server you connected, your skills and the rest of PCP."
          >
            <div className="basis-full">
              <CopyableValue value={`${publicUrl}/mcp`} />
            </div>
          </ListRow>
          {featureOn("updates") ? (
            <UpdatesCard
              overview={updates}
              host={installKind()}
              desktopInstall={isDesktopApp() ? desktopUpdater() : null}
              autoUpdated={autoUpdated()}
              hostUpdater={hostUpdater()}
              hostUpdaterChannels={hostUpdaterFollowsChannel()}
            />
          ) : (
            <ListRow
              icon={<IconTile icon={RefreshCw} size="sm" />}
              title="Updates"
              description={`PCP v${PCP_VERSION}. pcp.gg hosts this PCP and updates it for you.`}
            />
          )}
          <ListRow
            href="/settings/tools"
            icon={<IconTile icon={Wrench} size="sm" />}
            title="PCP's own tools"
            description="Read, Write or Destructive for memory, web fetch, files and the rest: what assistants' apps are told each one can do"
          />
          <EmbeddingsCard overview={embeddings} />
          <WebSearchCard overview={webSearch} />
          <ImageUnderstanding />
          <ListRow
            href="/settings/agent"
            icon={<IconTile icon={Bot} size="sm" />}
            title="AI agent"
            description={
              agent
                ? `${agent.model} · ${reviewsOn(agent) ? "reviews permission requests" : "no features on"}`
                : "Your own model reviews permission requests, and can approve calls you leave to it"
            }
          />
          <ListRow
            href="/settings/voice"
            icon={<IconTile icon={AudioLines} size="sm" />}
            title="Voice"
            description={
              voices.length > 0
                ? voices.map((voice) => voice.name).join(", ")
                : "What the PCP Voice app on your phone speaks with"
            }
          />
        </List>
      </ListSection>

      <ListSection title="Sign-in and security">
        <List>
          <ChangePasswordForm username={vault.name} />
          <RecoveryKeyCard username={vault.name} />
          <TouchIdCard username={vault.name} info={touchId} />
          <SessionsCard />
        </List>
      </ListSection>

      <ListSection title="Backup">
        <List>
          <ExportCard username={vault.name} />
          <RestoreCard username={vault.name} mode="settings" />
        </List>
      </ListSection>

      <NetworkSection
        network={network}
        publicUrl={publicUrl}
        pinned={pinned}
        detected={detected}
        outside={isLocalAddress(publicUrl)}
        desktop={isDesktopApp()}
        notice={notices.length > 0}
        username={vault.name}
        managed={hostSettingsManaged()}
      />

      <ListSection title="Sharing">
        <List>
          <ListRow
            href="/settings/repositories"
            icon={<IconTile icon={FolderGit2} size="sm" />}
            title="Repositories"
            description="Share skills, wrappers, flows, endpoints, servers and services through GitHub, and add PCP's common items"
          />
        </List>
      </ListSection>

      <ListSection title="Upkeep">
        <List>
          <CleanupCard overview={cleanup} />
          <ResourcesCard overview={resources} />
          <PacingCard overview={pacing} />
          <RepeatedCallsCard overview={repeatedCalls} />
        </List>
      </ListSection>

      <DeleteVaultCard username={vault.name} />

      <p className="text-center text-xs text-muted-foreground">
        PCP v{PCP_VERSION} · Your vault is encrypted with your password. No one
        else holds a key.
      </p>
    </PageColumn>
  )
}
