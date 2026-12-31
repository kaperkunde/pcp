import type { Metadata } from "next"
import { UsersRound } from "lucide-react"
import { notFound } from "next/navigation"

import { TokenFolderLevels } from "@/components/folder-levels"
import { TokenReachForm } from "@/components/token-detail"
import { TokenGroupScope } from "@/components/token-group-scope"
import { GroupEnd, GroupMembers } from "@/components/token-groups"
import { TOKEN_OPTIONS, TokenOptionRow } from "@/components/token-options"
import { TokenScriptSites } from "@/components/token-scripts"
import { TokenSettingsForm } from "@/components/token-settings-form"
import { TokenSkillsForm } from "@/components/token-skills"
import { TokenTools } from "@/components/token-tools"
import { IconTile } from "@/components/ui/icon-tile"
import { WebFetchCard } from "@/components/web-fetch-card"
import { Input } from "@kaperkunde/ui/input"
import { List, ListSection } from "@kaperkunde/ui/list"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import { readAgentConfig, reviewsOn } from "@/lib/core/agent/config"
import { listApiTokens } from "@/lib/core/api-tokens"
import { listScriptSites } from "@/lib/core/browser-scripts"
import { listSharedSkills, tokenSkills } from "@/lib/core/skills"
import { listFolderLevels } from "@/lib/core/storage/folder-levels"
import { listStores } from "@/lib/core/storage/roots"
import { listTokenGroups } from "@/lib/core/token-groups"
import { listTokenToolAccess } from "@/lib/core/tool-access"
import { listFetchRules } from "@/lib/core/web-fetch"
import { requireContext } from "@/lib/server/session"

import { countedFolderLevels } from "../../[id]/folder-levels"
import { loadToken } from "../../[id]/load-token"

export const metadata: Metadata = { title: "Group" }

/**
 * A group of assistants (lib/core/token-groups.ts): who is in it, and the
 * permissions they share, set with the same controls as one assistant's.
 */
export default async function TokenGroupPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const ctx = await requireContext()
  const { id } = await params
  const { token, servers, kinds, browser } = await loadToken(ctx, id, {
    group: true,
  })
  const [
    groups,
    tokens,
    access,
    fetchRules,
    skills,
    seen,
    scripts,
    agent,
    stores,
    folderLevels,
  ] = await Promise.all([
    listTokenGroups(ctx),
    listApiTokens(ctx),
    listTokenToolAccess(ctx, id),
    token.webFetch || browser ? listFetchRules(ctx, id) : null,
    listSharedSkills(ctx),
    tokenSkills(ctx, id),
    browser ? listScriptSites(ctx, id) : [],
    readAgentConfig(ctx),
    listStores(ctx),
    listFolderLevels(ctx),
  ])
  const group = groups.find((each) => each.id === id)

  if (!group) {
    notFound()
  }

  return (
    <TokenGroupScope scope="group">
      <PageColumn width="narrow">
        <PageHeader
          back={{ href: "/tokens", label: "Assistants" }}
          icon={<IconTile icon={UsersRound} size="lg" />}
          title={token.name}
          description="A group: its assistants share the permissions on this page, and the memories and skills the group keeps. A change here reaches each of them, except where one has its own. What you answer when one asks is that one's own."
        />

        <GroupMembers
          group={group}
          others={tokens
            .filter(
              (other) =>
                other.groupId !== id &&
                other.revokedAt === null &&
                !other.voiceDevice,
            )
            .map(({ id, name }) => ({ id, name }))}
        />

        <TokenReachForm
          token={token}
          servers={servers}
          locked={false}
          sites={
            fetchRules
              ? { href: "#web-pages", count: fetchRules.sites.length }
              : null
          }
        />

        <TokenSkillsForm
          tokenId={id}
          skills={skills.map(({ id: skillId, name, description }) => ({
            id: skillId,
            name,
            description,
          }))}
          all={seen.all}
          selected={seen.skillIds}
          locked={false}
        />

        <TokenFolderLevels
          tokenId={id}
          locked={false}
          stores={stores.map((store) => ({ id: store.id, name: store.name }))}
          levels={countedFolderLevels(folderLevels, stores, token)}
        />

        <TokenTools
          tokenId={id}
          access={access}
          kinds={kinds}
          locked={false}
          advanced
          agentOn={reviewsOn(agent)}
        />

        {scripts.length > 0 ? (
          <TokenScriptSites tokenId={id} sites={scripts} />
        ) : null}

        {fetchRules ? (
          <WebFetchCard
            tokenId={id}
            rules={fetchRules}
            locked={false}
            webFetch={token.webFetch}
            browser={browser}
          />
        ) : null}

        <ListSection
          title="They may propose"
          description="What they propose waits for you: you read it whole and decide on PCP's own page."
        >
          <TokenSettingsForm
            token={token}
            shows={["manageEndpoints", "manageWrappers"]}
            locked={false}
            saveLabel="Save proposals"
          >
            <List>
              <TokenOptionRow
                option="manageEndpoints"
                id="group-manage"
                label="Changes to API endpoints"
                caption={TOKEN_OPTIONS.manageEndpoints.detail}
                defaultChecked={token.manageEndpoints}
              />
              <TokenOptionRow
                option="manageWrappers"
                id="group-wrappers"
                label="Wrappers"
                caption={TOKEN_OPTIONS.manageWrappers.detail}
                defaultChecked={token.manageWrappers}
              />
            </List>
          </TokenSettingsForm>
        </ListSection>

        <ListSection title="Name">
          <TokenSettingsForm
            token={token}
            shows={["name"]}
            locked={false}
            saveLabel="Save name"
          >
            <Input
              name="name"
              aria-label="Name"
              required
              maxLength={80}
              defaultValue={token.name}
            />
          </TokenSettingsForm>
        </ListSection>

        <GroupEnd group={group} />
      </PageColumn>
    </TokenGroupScope>
  )
}
