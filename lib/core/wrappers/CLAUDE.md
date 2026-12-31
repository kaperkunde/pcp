# Wrappers

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Wrappers](../../../ARCHITECTURE.md#wrappers). Related rules:
[lib/core/code/CLAUDE.md](../code/CLAUDE.md),
[docs/rules/secrets.md](../../../docs/rules/secrets.md),
[docs/rules/definitions.md](../../../docs/rules/definitions.md).

- Wrappers (`lib/core/wrappers/`) are servers whose tools are programs the
  owner approved, run as run_code's are (`code/run.ts runProgram`, a fresh
  QuickJS instance, `args` handed in as text). A program calls only the
  tools its definition lists for it, never a wrapper's, at the calling
  token's own levels; a wrapper's tool comes out at the strictest of its
  own level and those of the tools it calls (`gateway-servers.ts`), and at
  the highest tier of those tools unless the owner chose one, and a
  call that asks runs only in a call the owner allowed (`approved`); that is
  `callLevels` "token". With `callLevels` "approved", the default for a new
  wrapper, the owner's approval of the wrapper is the level for the calls it
  lists (a tool has its own level only, `innerCall` takes the target from
  the vault), and every request says which calls any token can make through
  it. A tool's `outputSchema` is checked on every return by the one
  validator (no `$ref`, `wrappers/schema-check.ts` refuses one when it is
  saved) and the value answered as `structuredContent`. A
  secret goes in only as `{"$secret": name}` where a binding the owner
  approved names that tool (by server id), argument and address: matched
  and written in `upstream.ts`, scrubbed from the answer, errors and status
  there, and refused in an assistant's own call. Into the browser it goes
  only as `type`'s text (in a wrapper, a binding for `browser/type` at
  `/text`, no template), through the browser's own gate (`docs/rules/secrets.md`). A binding
  is unique by place and secret, so a login name and a password share
  `/text`. A secret a flow's program types by a fixed name
  (`secret-literals.ts`) gets that binding when the definition is checked,
  for a secret PCP holds, marked `found` with the `parts` the program
  names (only those are typed), shown on the review and approved with the
  wrapper; never for any other tool, never one an assistant or a
  repository document gives (`toInput` leaves it out), and it changes
  nothing of the gate. It depends on the vault's secrets, so a repository's
  review flags each one the wrapper does not have yet against the vault
  (`repos/found-review.ts reviewInVault`, never text only), and the
  owner's save and page name them. A call whose secret has no binding is refused
  before anything is sent, with the `secrets` entry to propose.
  An assistant's create, change and delete are a permission request
  (`wrapper_change`) that shows every program, schema, call, replaced tool
  and secret place in full and writes only that, to the wrapper as it was
  (`basis`). Add a test for each new field an assistant can set
  (`wrappers.test.ts`).
