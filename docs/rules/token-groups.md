# Groups of tokens

Read with the root [CLAUDE.md](../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Tool access and the owner's
permission](../../ARCHITECTURE.md#tool-access-and-the-owners-permission).
Related rules:
[lib/core/tool-groups/CLAUDE.md](../../lib/core/tool-groups/CLAUDE.md),
[docs/rules/proposals.md](proposals.md).

- Groups of tokens (`lib/core/token-groups.ts`) share one set of permissions:
  servers, skills, switches and every level. A group is an `api_token` row
  with `isGroup` (empty grant, no value; every list, count or revocation of
  tokens leaves it out), so its levels are rows under its id like a token's.
  A level is the token's own, else its group's, else all tokens': anything new
  with a level per token reads all three, clears and copies with the rest
  (`addLevelsOf`, `clearLevels`, a kind in `LevelTarget`), stores an own `ask`
  in a group, and refuses "All tokens" where the group decides
  (`groupDecides`). A member's servers, skills and switches are written only
  through `settleReach` and `addToReach` (`token-group-rows.ts`), never to the
  columns or links directly, or a change to the group would undo them. An
  answer to a request writes the asking token's own; the group changes only by
  the owner's hand (its page, or `shareWithGroup`), never by a linked
  repository. An assistant reads tokens and groups by name only
  (`list_token_groups`: never a value, an id or what a token may do) and
  proposes who is in one (`propose_token_group`, `token-group-changes.ts`: a
  new group from a token, tokens added or taken out, never a level): a
  `token_group_change` request that always asks, shows the owner what each
  token gains and loses (`ownerOnly`, kept from the assistant) and makes only
  that, while it is still so. A site a token only met (`access` null) never
  goes into a group, where it would hide a block for all tokens. A group also
  keeps memories and skills (`docs/rules/memories-and-skills.md`), which
  joining gives and leaving takes: every proposal says so. The owner's
  phone is in none. Add a test for each new level or
  switch (`token-groups.test.ts`), and show it in the proposal's
  `difference` (`token-group-changes.test.ts`).
