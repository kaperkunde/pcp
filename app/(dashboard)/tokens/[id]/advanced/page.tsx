import type { Metadata } from "next"
import Link from "next/link"

import { LocalDate } from "@/components/local-date"
import { PageColumn } from "@kaperkunde/ui/page"
import { PageHeader } from "@kaperkunde/ui/page"
import { TokenClientProfile } from "@/components/token-client-profile"
import { TokenCopyAccess } from "@/components/token-detail"
import { TokenGroupScope } from "@/components/token-group-scope"
import { TokenJoinGroup } from "@/components/token-groups"
import { TokenInstructionsEditor } from "@/components/token-instructions"
import { TOKEN_OPTIONS, TokenOptionRow } from "@/components/token-options"
import { TokenSettingsForm } from "@/components/token-settings-form"
import { TokenTools } from "@/components/token-tools"
import { WebFetchCard } from "@/components/web-fetch-card"
import { Card } from "@kaperkunde/ui/card"
import { Disclosure } from "@kaperkunde/ui/disclosure"
import { Input, Select } from "@kaperkunde/ui/input"
import { List, ListRow, ListSection, RowValue } from "@kaperkunde/ui/list"
import { listApiTokens } from "@/lib/core/api-tokens"
import { CLIENT_PROFILES, clientProfile } from "@/lib/core/clients/profiles"
import { instructionsPreview } from "@/lib/core/gateway"
import { getTokenInstructions } from "@/lib/core/instructions"
import { listTokenGroups } from "@/lib/core/token-groups"
import { listTokenToolAccess } from "@/lib/core/tool-access"
import { readAgentConfig, reviewsOn } from "@/lib/core/agent/config"
import { getVault } from "@/lib/core/vault"
import { metSitesUse } from "@/lib/core/met-sites"
import { listFetchRules } from "@/lib/core/web-fetch"
import { requireContext } from "@/lib/server/session"

import { loadToken } from "../load-token"

export const metadata: Metadata = { title: "Advanced" }

const rowClassName =
  "flex min-h-14 flex-wrap items-center gap-x-3.5 gap-y-2 px-4 py-2.5"

/**
 * Everything an assistant's token may do, set once and looked at now and
 * then: its name and expiry, copying another token's access, every tool's
 * level with the All tokens box, web fetch methods and sites, and what it
 * may propose.
 */
export default async function TokenAdvancedPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const ctx = await requireContext()
  const { id } = await params
  const { token, kinds, browser, locked, expired } = await loadToken(ctx, id)
  const [
    access,
    tokens,
    fetchRules,
    metSites,
    vault,
    instructions,
    preview,
    agent,
    groups,
  ] = await Promise.all([
    listTokenToolAccess(ctx, id),
    listApiTokens(ctx),
    token.webFetch || browser ? listFetchRules(ctx, id) : null,
    token.webFetch || browser ? metSitesUse(ctx, id) : null,
    getVault(ctx.vaultId),
    getTokenInstructions(ctx, id),
    instructionsPreview(ctx, id),
    readAgentConfig(ctx),
    listTokenGroups(ctx),
  ])
  const otherTokens = tokens
    .filter((other) => other.id !== id && !other.voiceDevice)
    .map(({ id, name }) => ({ id, name }))
  // The app it was last used from, and the profile it is answered with.
  const seen = token.clientSeen
  const detected = clientProfile(seen?.profile)
  const answeredAs = token.clientProfile
    ? clientProfile(token.clientProfile)
    : detected

  const member = !locked && token.groupId !== null

  return (
    <TokenGroupScope scope={member ? "member" : null}>
      <PageColumn width="narrow">
        <PageHeader
          back={{ href: `/tokens/${id}`, label: token.name }}
          title="Advanced"
          description={
            locked
              ? "This token is revoked; nothing about it can change."
              : token.voiceDevice
                ? "Everything this phone may do, tool by tool. A level set here is this token's own, and wins over the one for all tokens."
                : member
                  ? "Everything this assistant may do, tool by tool. A level set here is this token's own, and wins over its group's and the one for all tokens."
                  : "Everything this assistant may do, tool by tool. A level set here is this token's own, and wins over the one for all tokens."
          }
        />

        <ListSection
          title="Access"
          description={
            token.oauthClient
              ? `${token.oauthClient.name} stays signed in with it.`
              : "The token itself stays the same, so the assistant using it keeps working."
          }
        >
          <TokenSettingsForm
            token={token}
            shows={["name", "expires"]}
            locked={locked}
            saveLabel="Save name and expiry"
            expired={expired}
            username={vault.name}
          >
            <List>
              <div className={rowClassName}>
                <label
                  htmlFor="token-name"
                  className="flex min-w-0 flex-1 basis-40 flex-col gap-0.5"
                >
                  <span className="text-[15px]">Name</span>
                  <span className="text-xs text-muted-foreground">
                    You see it on every request it makes.
                  </span>
                </label>
                <Input
                  id="token-name"
                  name="name"
                  required
                  maxLength={80}
                  defaultValue={token.name}
                  className="h-9 w-full sm:w-72"
                />
              </div>
              <div className={rowClassName}>
                <label
                  htmlFor="token-expires"
                  className="flex min-w-0 flex-1 basis-40 flex-col gap-0.5"
                >
                  <span className="text-[15px]">Expires</span>
                  <span className="text-xs text-muted-foreground">
                    Now: <LocalDate value={token.expiresAt} />
                  </span>
                </label>
                <Select
                  id="token-expires"
                  name="expiresIn"
                  defaultValue="keep"
                  className="h-9 w-auto"
                >
                  <option value="keep">Keep as it is</option>
                  <option value="never">Never</option>
                  <option value="7">In 7 days</option>
                  <option value="30">In 30 days</option>
                  <option value="90">In 90 days</option>
                  <option value="365">In a year</option>
                </Select>
              </div>
            </List>
          </TokenSettingsForm>
          <List>
            {groups.length > 0 && !member && !locked && !token.voiceDevice ? (
              <TokenJoinGroup
                token={{ id, name: token.name }}
                groups={groups.map(({ id, name }) => ({ id, name }))}
              />
            ) : null}
            {otherTokens.length > 0 &&
            !member &&
            !locked &&
            !token.voiceDevice ? (
              <TokenCopyAccess tokenId={id} otherTokens={otherTokens} />
            ) : null}
            {token.voiceDevice ? null : (
              <TokenClientProfile
                tokenId={id}
                chosen={token.clientProfile}
                detectedLabel={detected.label}
                profiles={CLIENT_PROFILES.map(({ id, label }) => ({
                  id,
                  label,
                }))}
                locked={locked}
              />
            )}
            <ListRow
              title="Detected as"
              description={
                seen
                  ? `${seen.name ?? "An app that gave no name"}${seen.version ? ` ${seen.version}` : ""}: ${detected.label}`
                  : "No app has used it since PCP began keeping track."
              }
              trailing={
                seen ? (
                  <RowValue>
                    <LocalDate value={seen.at} />
                  </RowValue>
                ) : undefined
              }
            />
            <ListRow
              title={token.oauthClient ? "Signed in from" : "API token"}
              trailing={
                <RowValue>
                  {token.oauthClient ? (
                    token.oauthClient.name
                  ) : (
                    <code>{token.prefix}…</code>
                  )}
                </RowValue>
              }
            />
            <ListRow
              title="Created"
              trailing={
                <RowValue>
                  <LocalDate value={token.createdAt} />
                </RowValue>
              }
            />
          </List>
        </ListSection>

        {token.voiceDevice ? null : (
          <ListSection
            title="Instructions"
            description="What this assistant is told at the start of every conversation, before anything else PCP says. Write it as you would to a person."
            action={
              instructions.outdated ? (
                <Link
                  href="/tokens/instructions"
                  className="text-[13px] text-warning"
                >
                  PCP&apos;s suggestion changed
                </Link>
              ) : undefined
            }
          >
            <Card>
              <TokenInstructionsEditor
                tokenId={id}
                text={instructions.text}
                saved={instructions.saved}
                locked={locked}
              />
            </Card>
            <Disclosure
              title="What it receives"
              description={
                answeredAs.mirrorInstructions
                  ? `Exactly what PCP gives this assistant when a conversation starts, as it would be now. It is answered as ${answeredAs.label}, which does not show these to the assistant, so PCP also repeats the key rules in its answers.`
                  : "Exactly what PCP gives this assistant when a conversation starts, as it would be now."
              }
            >
              <pre className="max-h-[28rem] overflow-auto rounded-lg bg-field p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                {preview}
              </pre>
            </Disclosure>
          </ListSection>
        )}

        <TokenTools
          tokenId={id}
          access={access}
          kinds={kinds}
          locked={locked}
          advanced
          agentOn={reviewsOn(agent)}
        />

        {fetchRules && !token.voiceDevice ? (
          <WebFetchCard
            tokenId={id}
            rules={fetchRules}
            metSites={metSites ?? undefined}
            locked={locked}
            webFetch={token.webFetch}
            browser={browser}
          />
        ) : null}

        {token.voiceDevice ? null : (
          <ListSection
            title="It may propose"
            description="What it proposes waits for you: you read it whole and decide on PCP's own page."
          >
            <TokenSettingsForm
              token={token}
              shows={["manageEndpoints", "manageWrappers"]}
              locked={locked}
              saveLabel="Save"
            >
              <List>
                <TokenOptionRow
                  option="manageEndpoints"
                  id="token-manage"
                  label="Changes to API endpoints"
                  caption={TOKEN_OPTIONS.manageEndpoints.detail}
                  defaultChecked={token.manageEndpoints}
                />
                <TokenOptionRow
                  option="manageWrappers"
                  id="token-wrappers"
                  label="Wrappers"
                  caption={TOKEN_OPTIONS.manageWrappers.detail}
                  defaultChecked={token.manageWrappers}
                />
                <ListRow
                  title="New servers and tool levels"
                  description="Any token may propose a server, an API endpoint or a mail account, and which tools it may run. You review and save them yourself."
                  trailing={<RowValue>Always on</RowValue>}
                />
              </List>
            </TokenSettingsForm>
          </ListSection>
        )}
      </PageColumn>
    </TokenGroupScope>
  )
}
