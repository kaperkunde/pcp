# Memories, skills and notifications

Read with the root [CLAUDE.md](../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Memories](../../ARCHITECTURE.md#memories) and
[Skills](../../ARCHITECTURE.md#skills) and [Instructions for an
assistant](../../ARCHITECTURE.md#instructions-for-an-assistant).

- Memories (`lib/core/memories.ts`): an assistant writes its own
  (`/memories/…`) without asking, but anything other assistants would read
  (`/memories/shared/…`: creating, sharing, changing, renaming, deleting) is a
  permission request that shows the owner the whole text, writes nothing
  until they answer, and writes only what they were shown. Only the owner
  marks a memory to be read in every conversation (the Memories page, or the
  toggle on a share request; an assistant's `every` only ticks it to start).
  Shared text stays
  short enough to read whole and free of characters that do not show on
  screen. The instructions name shared memories by path, and carry the text
  of the ones the owner marked to be read in every conversation (`always`):
  only the owner sets that mark, and an assistant's change to an always
  memory it keeps clears it, so every text in the instructions is one the
  owner read. Never a token's own memory the owner did not mark.
- What a group of tokens keeps (`visibility` `group` with its `groupId`,
  `/memories/@group/…`, `/skills/@group/<name>/`): its members read, write,
  rename and delete it without asking, and nobody else sees it. Membership is
  never kept with a scope: `groupOf` (`token-group-rows.ts`) reads it with
  every read and inside the transaction of every write, which also makes a
  change only on the version it was made from. Never framed as approved, never
  in a linked repository or offered to a token, and the instructions name a
  group's skill without its description and carry a group's memory only when
  the owner marked it (a member's change clears the mark): another
  assistant's words the owner did not read stay out of them. To everyone it
  goes by asking (a skill renamed out, a memory created under
  `/memories/shared/`) or by the owner's hand (`setMemoriesAccess`,
  `setSkillAccess`); from everyone to a group or a token only by the owner's.
  `@group` starts with a character no path or name may, so it hides none. A
  deleted group's stay, the owner's alone.
- Skills (`lib/core/skills.ts`) are procedures the owner approved, kept as
  SKILL.md (frontmatter with a `version`, other tools' keys kept as they
  are), encrypted under `skill:<id>`. An assistant reads the ones its token
  sees through `search` (by query, then its ref), and proposes a change only through
  the `memory` tool's `/skills/…` paths: a `skill_change` request that shows
  the whole skill and its diff and writes only that, while the skill is
  still at the version the owner was shown. The exception is a token's own
  skills (`/skills/mine/<name>/`, `visibility` `private` with its
  `tokenId`), as `/memories/notes.md` is: written at once, seen only by that
  token (`skill:mine/<name>`, never framed as approved) and the owner (the
  Skills page, marked with the token), never offered to another token and
  never in a linked repository (`repos/` reads `listSharedSkills` only). One
  becomes shared only by the owner's hand (`setSkillAccess`) or a `skill_change`
  with `share` (renaming it out of `/skills/mine/`), written as shown. A
  deleted token's stay, the owner's alone. A change to the SKILL.md shape
  stays backward compatible. A skill valid under the Agent Skills
  specification fits as it is (`MAX_SKILL_*` in `constants.ts`, each with
  its reason); what a listing shows of a long description is cut
  (`MAX_LISTED_DESCRIPTION`), never refused.
- Notifications between assistants (`lib/core/notifications.ts`:
  `create_notification`, `wait_for_notification`, `notify`) are in memory
  only, bounded per token, never stored, logged or exported. The id is the
  credential, within its vault; it is triggered once and its message stays
  for its day, so a wait can be made again. A message is another assistant's
  note, never framed as the owner's, and reaches no one without the id.
