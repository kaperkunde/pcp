# Groups by argument

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Tool access and the owner's
permission](../../../ARCHITECTURE.md#tool-access-and-the-owners-permission).
Related rules:
[docs/rules/token-groups.md](../../../docs/rules/token-groups.md).

- Groups by argument (`lib/core/tool-groups/`, #232): a tool's level can depend
  on its arguments' values. A grouping (`tool_grouping`: one JSON Pointer or
  up to `MAX_GROUP_ARGUMENTS`, #246, a
  `canonical` and a `label` program, the Read tools of the same server they may
  call, sealed under `tool_grouping:<id>`) holds groups (`tool_group`) of exact
  canonical ids; a group's level is a token's own or all tokens', the token's
  winning, and a group with none is inert. `decideLevel` is the one place the
  level of a call is worked out (`gateway.ts` callResolved and forwardCall, a
  wrapper's `innerCall`, `permission-cover.ts`): the strictest matched group,
  else the tool's level when no matched group has a level (a grouping none of
  whose groups has a level is inert, and a missing argument matches nothing).
  Lists (#246): each item at a pointer is a value of its own, a missing or
  null argument and an empty list have none (a call with none keeps the
  tool's level), and the call takes the strictest of its values' levels,
  each value the strictest of its groups or else the tool's; the canonical
  program runs once per distinct value, one at a time, within one run's time
  (`GROUP_SCRIPT_TIMEOUT_MS`), and one item it cannot read, one failed run or
  more than `MAX_GROUP_CALL_VALUES` values makes the whole call unreadable
  (below), never decided by the rest.
  A grouping may be per value (`perValue`, sealed with it; `per_value` on
  `propose_tool_groups`): never inert for want of levels, and a readable value
  no group with a level decides gets the tool's level with the decision
  carrying `perValue` and the id (`tool-groups/ask.ts groupAskOf`, the
  request's `GroupAsk.perValue`). Its ask offers `always_value` and
  `block_value` ("Always allow for <label>", "Block <label>") first, then the
  tool's own answers as they are; either writes the token's own level on the
  group holding just that id, made for it if none does (`writeValueGroup` in
  `rows.ts`: named by its label, `valueGroup`), never the tool's, and Always
  allow settles what it now covers. With several such values in one call the
  ask is about all of them (`GroupAsk.values`, each named on the page), and
  either answer writes a group for each in one transaction or nothing; where a
  group that asks and values no group decides both make it ask (`mixed`), it
  offers Allow once and Decline only. Such groups are ordinary on the
  owner's pages, counted apart from `MAX_GROUPS_PER_TOOL` up to
  `MAX_VALUE_GROUPS_PER_GROUPING` (at the bound the ask offers neither and
  says why), outside a proposal's `basis`, and kept when a proposal is saved.
  A value PCP cannot read (a `$result` handle, a `$secret`, a `[kept:]`
  placeholder), a canonical program that fails or throws, and a run refused as
  busy, timed out or refused by the gate are never a way past a group: where
  any group has a level stricter than the tool's own for the token, the call
  gets the strictest such level (Blocked refuses, Ask asks, and the request
  says the argument could not be read for grouping, offering Allow once and
  Decline only), else the tool's own. Each grouped argument is text, a
  number or a list of them (the owner's save and `propose_tool_groups`
  refuse any other, and a pointer into a list), and
  the canonical id is exactly what the program returned. The group lines of a
  request are `ownerOnly`: no text an assistant reads carries a group's name,
  label or id. A Block or Always allow on a group's ask writes only the groups
  that gave the level. A wrapper's inner call is decided the same way, also in
  a request another answer settled (`settled`); a Blocked tool never lifts, a Blocked group is
  refused before the duplicate guard and before anything asks. The programs run
  through `runProgram` (`label: "group"`, `bare`), call only the listed Read
  tools of their own server through `callServerTool` (pacing and the gate), and
  run on the owner's approval of the grouping, never as the token. Values are
  made canonical on the owner's save (a value the program cannot make an id of
  is refused by name) and pages never run a program while rendering. A request
  that asks because of a group offers Always allow and Block for the group (its
  level, never the tool's), never Allow for. An assistant only proposes a
  grouping (`propose_tool_groups`, a `tool_groups_change` request shown whole
  beside the current one, written only as shown while its `basis` holds, never
  a level) and is told only that a tool's level depends on the arguments, never
  a group, value, label or program. A wrapper's call of a grouped tool meets the
  group's level in both modes, matched or not, once any group has a level for
  the token or the grouping is per value (else the tool is as before
  groups): an Ask stops the run and asks about that inner call, a Block
  refuses it. Only the owner allowing that wrapper call on PCP's page (an
  approved run) covers an inner Ask, never a Block; the wrapper's approval
  does not. Add a test for each new field an assistant can set
  (`tool-groups/tool-groups.test.ts`).
