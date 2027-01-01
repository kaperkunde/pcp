import type { Metadata } from "next"

import { LocalDate, RelativeDate } from "@/components/local-date"
import { PageColumn } from "@kaperkunde/ui/page"
import { PageHeader } from "@kaperkunde/ui/page"
import { TokenFolderLevels } from "@/components/folder-levels"
import { TokenAvatar } from "@/components/token-avatar"
import {
  TokenAllowances,
  type AllowanceItem,
  TokenEnd,
  TokenReachForm,
  TokenWaiting,
} from "@/components/token-detail"
import { TokenGroupScope } from "@/components/token-group-scope"
import { TokenGroupCard } from "@/components/token-groups"
import { TokenOwnTools } from "@/components/token-own-tools"
import { TokenScriptSites } from "@/components/token-scripts"
import { TokenSkillsForm } from "@/components/token-skills"
import { TokenTools } from "@/components/token-tools"
import { VoiceDeviceSection } from "@/components/voice-device-fields"
import { Badge } from "@kaperkunde/ui/badge"
import { ButtonLink } from "@kaperkunde/ui/button"
import { List, ListRow } from "@kaperkunde/ui/list"
import { listTokenAllowances } from "@/lib/core/allowances"
import { listScriptSites } from "@/lib/core/browser-scripts"
import { ownToolReach } from "@/lib/core/own-tool-reach"
import { listOpenPermissions } from "@/lib/core/permissions"
import { listSharedSkills, tokenSkills } from "@/lib/core/skills"
import { listFolderLevels } from "@/lib/core/storage/folder-levels"
import { listStores } from "@/lib/core/storage/roots"
import { listTokenGroups, ownDifferences } from "@/lib/core/token-groups"
import { listTokenToolAccess } from "@/lib/core/tool-access"
import { readAgentConfig, reviewsOn } from "@/lib/core/agent/config"
import { AGENT_MAX_INSTRUCTIONS_CHARS } from "@/lib/core/agent/limits"
import { listToolRules } from "@/lib/core/agent/tool-rules"
import { getVault } from "@/lib/core/vault"
import { listFetchRules } from "@/lib/core/web-fetch"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"

import { countedFolderLevels } from "./folder-levels"
import { loadToken } from "./load-token"

export const metadata: Metadata = { title: "Assistant" }

/**
 * One assistant: what waits for the owner, what it reaches and may do, its
 * tools' levels, and a way to stop it. What is set once (expiry, every
 * tool's All tokens box, web sites and methods, what it may propose) is a
 * page down, under Advanced.
 */
export default async function TokenPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const ctx = await requireContext()
  const { id } = await params
  const { token, servers, kinds, browser, expired, locked } = await loadToken(
    ctx,
    id,
  )
  const publicUrl = await publicUrlFor(ctx)
  const [
    access,
    waiting,
    allowances,
    fetchRules,
    skills,
    seen,
    scripts,
    ownTools,
    agent,
    stores,
    folderLevels,
    vault,
    groups,
  ] = await Promise.all([
    listTokenToolAccess(ctx, id),
    listOpenPermissions(ctx, id, publicUrl),
    listTokenAllowances(ctx, id),
    token.webFetch || browser ? listFetchRules(ctx, id) : null,
    listSharedSkills(ctx),
    tokenSkills(ctx, id),
    browser ? listScriptSites(ctx, id) : [],
    ownToolReach(ctx, id),
    readAgentConfig(ctx),
    listStores(ctx),
    listFolderLevels(ctx),
    getVault(ctx.vaultId),
    listTokenGroups(ctx),
  ])
  const group = locked
    ? undefined
    : groups.find((each) => each.id === token.groupId)
  const advanced = `/tokens/${id}/advanced`

  return (
    <TokenGroupScope scope={group ? "member" : null}>
      <PageColumn width="narrow">
        <PageHeader
          back={{ href: "/tokens", label: "Assistants" }}
          icon={<TokenAvatar name={token.name} size="lg" dimmed={locked} />}
          title={token.name}
          description={
            <span className="flex flex-col gap-1">
              <span>
                {token.lastUsedAt ? (
                  <>
                    Last used <RelativeDate value={token.lastUsedAt} />
                  </>
                ) : (
                  "Not used yet"
                )}
                {" · "}
                {token.expiresAt ? (
                  <>
                    {expired ? "Expired" : "Expires"}{" "}
                    <LocalDate value={token.expiresAt} />
                  </>
                ) : (
                  "Never expires"
                )}
              </span>
              <span className="flex flex-wrap items-center gap-2">
                {token.revokedAt ? (
                  <Badge variant="destructive">Revoked</Badge>
                ) : expired ? (
                  <Badge variant="destructive">Expired</Badge>
                ) : null}
                {token.oauthClient
                  ? `API token for ${token.oauthClient.name}, which signed in with OAuth.`
                  : `API token ${token.prefix}…`}
                {locked ? " It is revoked; nothing about it can change." : null}
              </span>
            </span>
          }
          action={
            <ButtonLink
              href={`/log?token=${encodeURIComponent(id)}`}
              variant="secondary"
              size="sm"
            >
              Its log
            </ButtonLink>
          }
        />

        {waiting.length > 0 ? (
          <TokenWaiting
            waiting={waiting.map((request) => ({
              id: request.id,
              review:
                request.kind === "access"
                  ? "Review and save"
                  : request.kind === "skill_change"
                    ? "Review the skill"
                    : request.kind === "repo_change"
                      ? "Review the change"
                      : request.kind === "repo_share"
                        ? "Review the push"
                        : request.kind === "secret_sites_change"
                          ? "Review the sites"
                          : // Its levels and tiers are set beside the approval.
                            request.proposedAccess
                            ? "Review levels and decide"
                            : // Its limits too (lib/core/gate/).
                              request.proposedLimits
                              ? "Review limits and decide"
                              : // Its settings too (settings-changes.ts).
                                request.settingsChange
                                ? "Review settings and decide"
                                : null,
              revision: request.revision,
              conflicts: request.conflicts.map(({ id, tokenName }) => ({
                id,
                tokenName,
              })),
              title: request.title,
              why: request.why,
              lines: request.lines,
              full: request.full,
              warning: request.warning,
              decisions: request.decisions,
              session: request.asker?.code ?? null,
              secret: request.secretToEnter,
              valueFrom: request.valueFrom,
              allowForFixed:
                request.kind === "secret_use" ||
                request.kind === "secret_request",
              every:
                request.kind === "memory_share" && request.memory
                  ? { asked: request.memory.always }
                  : null,
              privateAddresses: request.offersPrivateAddresses,
            }))}
          />
        ) : null}

        {group ? (
          <TokenGroupCard
            token={{ id, name: token.name }}
            group={group}
            differences={await ownDifferences(
              ctx,
              id,
              new Map(skills.map((skill) => [skill.id, skill.name])),
            )}
          />
        ) : null}

        {allowances.length > 0 ? (
          <TokenAllowances
            tokenId={id}
            allowances={allowances.map((allowance): AllowanceItem =>
              allowance.kind === "secret"
                ? {
                    ...allowance,
                    until: allowance.until?.toISOString() ?? null,
                  }
                : { ...allowance, until: allowance.until.toISOString() },
            )}
          />
        ) : null}

        {!token.voiceDevice && scripts.length > 0 ? (
          <TokenScriptSites tokenId={id} sites={scripts} />
        ) : null}

        {token.voiceDevice ? (
          <VoiceDeviceSection
            tokenId={id}
            shareKeys={token.voiceKeys}
            knocks={token.knocks}
            server={
              servers.find((server) => server.id === token.deviceServerId) ??
              null
            }
            locked={locked}
            username={vault.name}
          />
        ) : null}

        <TokenReachForm
          token={token}
          servers={servers}
          locked={locked}
          sites={
            fetchRules
              ? {
                  href: `${advanced}#web-pages`,
                  count: fetchRules.sites.length,
                }
              : null
          }
          phone={token.voiceDevice}
        />

        {token.voiceDevice ? null : (
          <>
            <TokenOwnTools tools={ownTools} />

            <TokenSkillsForm
              tokenId={id}
              skills={skills.map(({ id: skillId, name, description }) => ({
                id: skillId,
                name,
                description,
              }))}
              all={seen.all}
              selected={seen.skillIds}
              locked={locked}
            />

            <TokenFolderLevels
              tokenId={id}
              locked={locked}
              stores={stores.map((store) => ({
                id: store.id,
                name: store.name,
              }))}
              levels={countedFolderLevels(folderLevels, stores, token)}
            />
          </>
        )}

        <TokenTools
          tokenId={id}
          access={access}
          kinds={kinds}
          locked={locked}
          agentOn={reviewsOn(agent)}
          instructions={
            reviewsOn(agent)
              ? {
                  byTool: Object.fromEntries(
                    (await listToolRules(ctx)).map((rule) => [
                      `${rule.serverId}/${rule.tool}`,
                      { text: rule.instructions, review: rule.review },
                    ]),
                  ),
                  maxChars: AGENT_MAX_INSTRUCTIONS_CHARS,
                }
              : null
          }
        />

        <List>
          <ListRow
            href={advanced}
            title="Advanced"
            description={
              token.voiceDevice
                ? "Name, expiry, every tool's level for all tokens"
                : "Name, expiry, every tool's level for all tokens, web sites and methods, what it may propose, copying access"
            }
          />
        </List>

        <TokenEnd
          token={{
            id,
            name: token.name,
            revoked: token.revokedAt !== null,
            expired,
            oauthClient: token.oauthClient?.name ?? null,
          }}
        />
      </PageColumn>
    </TokenGroupScope>
  )
}
