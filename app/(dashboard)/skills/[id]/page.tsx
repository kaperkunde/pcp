import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { ItemAboutRows } from "@/components/item-about"
import { RelativeDate } from "@/components/local-date"
import { PageColumn } from "@kaperkunde/ui/page"
import { PageHeader } from "@kaperkunde/ui/page"
import {
  SkillAccessForm,
  SkillDelete,
  SkillEditForm,
  SkillFiles,
} from "@/components/skill-editor"
import { List, ListSection } from "@kaperkunde/ui/list"
import { listApiTokens } from "@/lib/core/api-tokens"
import { isPcpError } from "@/lib/core/errors"
import { itemAbout } from "@/lib/core/item-about"
import { getSkill, type SkillSummary } from "@/lib/core/skills"
import { listTokenGroups } from "@/lib/core/token-groups"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "Skill" }

/**
 * One skill: About (what it is, where it came from, how it syncs, your
 * note), its fields to edit, the reference files it carries, its whole
 * SKILL.md as assistants read it, who keeps it, and deleting it, last.
 */
export default async function SkillPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const ctx = await requireContext()
  const { id } = await params
  let skill: SkillSummary

  try {
    skill = await getSkill(ctx, id)
  } catch (error) {
    if (isPcpError(error) && error.code === "not_found") {
      notFound()
    }

    throw error
  }

  const [about, groups, tokens] = await Promise.all([
    itemAbout(ctx, "skill", skill.id),
    listTokenGroups(ctx),
    listApiTokens(ctx),
  ])

  return (
    <PageColumn width="narrow">
      <PageHeader
        back={{ href: "/skills", label: "Skills" }}
        title={skill.name}
        description={
          <>
            Version {skill.version} ·{" "}
            {skill.author === "owner"
              ? "written by you"
              : skill.visibility === "shared"
                ? "written by an assistant, and you agreed"
                : "written by an assistant"}{" "}
            · updated <RelativeDate value={skill.updatedAt} />
            {skill.visibility === "group"
              ? skill.groupName
                ? ` · kept by the group ${skill.groupName}: its assistants see and change it`
                : " · kept by a group that was deleted: no assistant sees it"
              : null}
            {skill.visibility === "private"
              ? skill.tokenName
                ? ` · ${skill.tokenName}'s own: only that assistant sees it`
                : " · kept by an assistant whose token was deleted: no assistant sees it"
              : null}
          </>
        }
      />
      <ListSection title="About">
        <List>
          <ItemAboutRows about={about} />
        </List>
      </ListSection>
      <SkillEditForm
        key={skill.version}
        skill={{
          id: skill.id,
          name: skill.name,
          description: skill.description,
          tools: skill.tools,
          body: skill.body,
        }}
      />
      <SkillFiles
        key={`files-${skill.version}`}
        skillId={skill.id}
        files={skill.files}
      />
      <details className="rounded-xl bg-card px-4 py-3">
        <summary className="cursor-pointer text-[13px] text-primary">
          Show its SKILL.md, as assistants read it
        </summary>
        <pre
          className="mt-3 max-h-[32rem] overflow-auto rounded-lg bg-field p-3 text-xs break-words whitespace-pre-wrap"
          data-testid="skill-md"
        >
          {skill.text}
        </pre>
      </details>
      <SkillAccessForm
        key={`access-${skill.visibility}-${skill.groupId ?? skill.tokenId}`}
        skill={{
          id: skill.id,
          name: skill.name,
          visibility: skill.visibility,
          tokenId: skill.tokenId,
          groupId: skill.groupId,
        }}
        groups={groups.map(({ id, name }) => ({ id, name }))}
        tokens={tokens
          .filter((token) => token.revokedAt === null && !token.voiceDevice)
          .map(({ id, name }) => ({ id, name }))}
      />
      <SkillDelete skillId={skill.id} name={skill.name} />
    </PageColumn>
  )
}
