# The duplicate guard

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [The same call
twice](../../../ARCHITECTURE.md#the-same-call-twice). Related rules:
[lib/core/tools/CLAUDE.md](../tools/CLAUDE.md).

- The duplicate guard (`lib/core/calls/`): a Write or Destructive call (the
  tier read through `effectiveTier`) a token makes again with the same
  server, tool and arguments within the window (`calls/limits.ts`; the
  owner's default and per-tool times or "never" are the vault's
  `duplicateCalls` setting, Settings → Repeated calls) is not run but
  answered `duplicate_call` with how the first went, unless the assistant
  passes `rerun` with a `reason`. It sits after the arguments are checked
  in `callResolved` (execute_write/destructive), `forwardCall` (a
  program's `pcp.call`), a wrapper's `innerCall` and execute's dispatch of
  PCP's own tools by name (`guardedOwnTool`, server id `pcp`: not the
  stores' or capabilities' tools, an idempotent one, nor memory's or
  web_fetch's reading calls; no note about a call with other arguments), never in `upstream.ts`.
  Never guarded: the browser, SSH and storage kinds, a capability's calls
  to its provider, a wrapper's calls in a run the owner approved, and
  executions from the owner's page. A declared call the owner allowed for its
  run passes the same call from before their yes (`beforeTheYes`), never one
  under way or of the same run. The lookup and the record are one
  transaction. `call_record` keeps only an HMAC of the arguments and one of
  the server and tool under the vault key (`crypto.ts keyedHash`,
  `recordedTool`) and a short answer encrypted, never a
  kept result; it is never exported and is pruned by the cleanup. A new
  way to call a tool goes through it, with a test. Whether it watches one
  of PCP's own tools is a property of the tool, declared at its
  registration (`tools/guard.ts`: `never`, or `reads` by the arguments),
  not a list in the gateway; the owner's per-tool window takes them as
  the server `pcp`.
- A call can answer before it is done (`calls/early.ts`, only when the owner's
  words went to a busy voice session: `voice/background.ts`): `tools/serve.ts
registerTool` runs every entry's call through `serveReleasable`, so the work,
  its log line and its guard record end as ever, and only the client's answer
  comes early, with an id for `check_call`. Its masked answer is kept through
  `tool-results.ts`, never in memory. The same changing call is refused until
  that answer was read, for the unguarded kinds too. A tool of PCP's own that
  only waits and then says how things stand goes in `gateway.ts
YIELDING_CHECKS` and waits on `untilReleased(ctx.signal)`; an entry that
  declares an output never answers early, nor does `search`, whose session
  handle is never stored.
