# Breaking changes

What changed in how an assistant or an MCP client talks to PCP, newest
first, and what to do about it. An old argument name keeps working for one
release, with a note in front of the answer ("addPatches was renamed to
add_patches; use add_patches."); after that it is refused like any other
unknown key. An argument that was removed is taken without effect for one
release, with a note too, and then refused the same way.

## A download link has no download limit

`share_file` no longer takes `max_downloads`, and its links and those of
`share_result` serve the file as often as it is asked for until they expire:
set a store link's time with `expires_in_minutes`. Links made before are no
longer limited either. The answers of both tools have no `downloads` any more.

`max_downloads` is still taken for this release, without effect, and the
answer says so; the next release refuses it. A program or wrapper that passes
it leaves it out.

## A limit on calls says when to try again

When a token makes one kind of call too often (memory changes, proposals, web
requests, programs, …), the refusal names the seconds to wait, and has them as
`retryAfterMs` beside its code `rate_limited` in `_meta["gg.pcp/error"]`. The
limits are what they were. The notification tools, `send_report` and the
browser's tools had the code `state` for it and now have `rate_limited` too.

## `get_call_log` is `get_session_log`

The tool of the owner's phone that reads the log of a voice call is called
`get_session_log`. It is what it was, with the same arguments and answer: the
PCP app's own log of its voice sessions with an assistant, never the phone's
call history. The owner's levels for it stay.

The old name still works for this release: `search` with its ref, a program's
`pcp.call` and a wrapper's calls reach the tool, with a note that names the new
one. A call_handle from before is answered with the tool as it is now and a new
handle, as after any change to a tool. The old name goes in the next release. A program or wrapper that calls `<phone>/get_call_log` changes
the name.

On the voice API (`/api/voice/v1/`) an app says that it knows the new name with
`"session_log": true` as it announces the phone (`PUT /device`). PCP names the
tool `get_session_log` to that app, in the answer and in a call, and
`get_call_log` to one that does not say so.

## ChatGPT and Codex get every JSON answer as `structuredContent` too

For a token used from ChatGPT or Codex (its App setting under Advanced), an
answer whose text is JSON has the same JSON as `structuredContent`, on every
entry. What PCP says beside it (a reminder, a note on a preview) is in it as
`pcp_notes`, and a list with such words is under `result`. The text is
unchanged, and so are errors, answers in words and other apps' answers.

## A voice line written before the owner's newest words is not said

`speak` and `ask` hand a line back when the owner said more than the session had
read: nothing is said, `say_id` or `ask_id` is null and `not_spoken` says what to
do, which is to make one answer of both. `turns` has what they said, but for
words that went as a message or that another call's answer has: `not_spoken`
names those as `[voice N]`, and they are not repeated. Pass the
new, optional `turn` with them, the number of the newest turn you have read, so
that PCP can tell this also for words that went as a message. A turn can have
`not_said`: the start of a line of yours that they spoke before, which was taken
back. A line the phone had kept to say later is taken back too, and PCP does not
say that one by itself: put what still matters of it in your next line.

Where the owner chose a model for it, a line that still fits what they said is
said all the same: `speak` then has a `say_id` and `still_spoken`, and a turn has
`still_said`. The line may be cut or put a little differently; both say how it
was said. Do not say it again.

## A voice call's turns are shorter

In the answers of `speak`, `listen` and `ask`, a turn in `turns` leaves out
what does not apply (`typed`, `local`, `handled_locally`, `interrupted`,
`answer_to`, `option`), where it was false, empty or null. `interrupted` has no
`unspoken` any more, and its `spoken` is only the last words heard. A turn sent
to a session as a message starts with `[voice N]`, no longer with
`[voice <voice id> turn N]`.

## `memory` no longer takes `migration_done`

PCP no longer asks an assistant to move what its app remembers into PCP: the
steps are gone from the instructions and from what `search` with no arguments
and `every` answer, and so are the **Memory migration** switch and the
command that turned it off. `migration_done` is refused as an unknown
command; there is nothing to call instead. Every other command, and every
memory and skill kept so far, is as it was.

## `search` answers with fewer results, and says an owner's note once a session

The result lines are as they were. What changed is how many there are and what
follows them:

- Without `limit`, a search with a query gives at most 5 results (it was 10).
  Ask for more with `limit` (up to 50). With no query (a `server` or `kind`
  alone) a listing is still up to 10, and `kind` `pcp` lists every one of PCP's
  own tools.
- A match that scores less than 0.4 of the best one is left out, however
  high `limit` is, so a query nothing answers well gives a short answer, or
  "Nothing matches". A name the query gives, whole or begun, always stays
  and stays first. With an embeddings provider the same holds for how near
  a meaning is.
- When nothing has one of the query's words, results that share only a common
  word with it ("server") are left out too, and the answer says so. Search for
  that word alone to see them.
- "Owner's note on <server>: …" (and on a skill) follows the results the
  first time a session meets that server or skill, and again only if the
  owner changed the note. It is always in the answer of `search` with a
  tool's or skill's `ref` (`ownerNote`), and in `list_tools`. If a note is
  not in an answer, you read it already in this conversation.

## A service's host port left out is one PCP picks

`register_server` for a service: a `publish_ports` entry's `host` is
optional, and a container port left out of `publish_ports` no longer keeps
its own number as its host port. PCP picks a free port on the SSH server's
127.0.0.1 when it launches the service, and the answer says which. Name a
`host` only when something needs the port to stay the same (and always when
`publish_address` is not 127.0.0.1): one that is taken is refused before
anything is made, never moved. A launch that fails now stays as a service
marked failed on its page, where the owner changes its loopback host ports
and launches it again; you need no second proposal for a port.

## `update_secret_sites` is PCP's own `change_secret_scope`

Proposing where one of the owner's secrets may be used is PCP's own
`change_secret_scope` now, run through `execute_write`
(`{"tool": "change_secret_scope", "arguments": {…}}`). The browser's `add`
is `add_sites` and its `remove` is `remove_sites`; it also takes
`add_servers` and `remove_servers` (servers, endpoints, accounts, services
and wrappers by short name). Beside it are `edit_secret`, `rotate_secret`
(Write) and `delete_secret` (Destructive, through `execute_destructive`),
each always asking the owner.

A proposal that names a secret for a server, service or wrapper outside
its scope (`register_server`, a service's `env_secrets`, a wrapper's
`secrets`) asks the owner to also allow it there. A secret with no site
that the owner has not let be used anywhere is still typed only after
asking them, but their answer is Once or Always at this site (which adds
the site), never for an hour.

The browser's `update_secret_sites` still works for this release, as an
alias: the same request, with a note before the link that names the new
tool. It goes in the next release.

## `request_secret` is PCP's own tool

Asking the owner to store a secret is PCP's own `request_secret` now, run
through `execute_write` (`{"tool": "request_secret", "arguments": {…}}`),
no longer only the browser's. It takes the same arguments: `name`,
`purpose`, `kind` (`text` or `totp`), `username`, `origins` and `generate`.
`origins` is optional: with no sites yet, the browser types the secret only
after asking the owner each time it would (Once types it that one time,
Always at this site adds the site; `change_secret_scope` proposes sites), and
it goes to a server, a service or a wrapper once the owner approves one that names it
(`register_server`'s `secret`, `env_secrets`, a wrapper's `secrets`). `generate` takes a `format`:
`password` (the default, as before), `alphanumeric`, `hex` or `base64url`,
its `length` in characters.

The browser's `request_secret` still works for this release, as an alias:
the same request, with a note before the link that names the new tool. It
goes in the next release.

## A paced call's code moves to `_meta`, like every tool error's

A call PCP holds back (pacing, or the call gate: a server cooling down, its
calls at once or its bytes a day) is a tool error with the code `paced` and
`retryAfterMs` in `_meta["gg.pcp/error"]`, as `timeout` and `browser_busy`
are. Read it there. The old `structuredContent` `{"code": "paced",
"retry_after_ms": N}` is still sent beside it for this release and goes in
the next. A program's `pcp.call` is unchanged: the Error it throws has
`code` "paced" and `retryAfterMs` (Python: `.code`, `.retry_after_ms`).

A call that runs past its server's time limit is now answered with a
`timeout` tool error naming the server and the limit, for every kind (it
was the browser's only); what it was asked may still happen there.

## The old entry names are retired

The release after 0.5.1 retires what 0.5.0 and 0.5.1 still answered: a call
to `describe`, `call_tool_<tier>` or `run_code_<tier>`, or to one of PCP's
own tools by its own name (`memory`, `check_permission`, …), is refused as
an unknown tool. Use `search` (with `ref`), `execute_<tier>` and
`run_<tier>`; PCP's own tools run only through `execute_<tier>` with
`{"tool": "<name>", "arguments": {…}}`. An assistant whose instructions
still name the old entries should take the merge PCP offers on the token's
page (instructions version 7).

## Seven tools: search, execute_read/write/destructive, run_read/write/destructive

A client lists PCP's entry tools alone: `search`, `execute_read`,
`execute_write`, `execute_destructive` and, for a token that runs code,
`run_read`, `run_write`, `run_destructive`. Every other tool of PCP's
(`check_permission`, `memory`, `web_fetch`, `register_server`, the store
tools and the rest) is behind them, found with `search` (kind `pcp`) and
run through the `execute_<tier>` of its tier by name. Each entry says its
tier in its annotations: `search`, `execute_read` and `run_read` only read
(`readOnlyHint: true`), so a client that lets reads through on their own
(Claude Code's plan mode) does, and one that asks before every
`destructiveHint` call (Claude's voice mode) asks only for
`execute_destructive` and `run_destructive`.

| Old tool                                                             | Now                                                                                                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe` (`ref`, or `server` and `tool`)                           | `search` with `ref` (`server/tool` for `server` and `tool`): the same answer                                                                                        |
| `read_memory` with `every`                                           | `search` with no arguments: what the owner wants followed in every conversation, their skills, and how PCP works (`read_memory` itself runs through `execute_read`) |
| `call_tool_read`, `call_tool_write`, `call_tool_destructive`         | `execute_read`, `execute_write`, `execute_destructive`, the same arguments                                                                                          |
| `run_code_read`, `run_code_write`, `run_code_destructive`            | `run_read`, `run_write`, `run_destructive`, the same arguments                                                                                                      |
| any other PCP tool by its own name (`memory`, `check_permission`, …) | `execute_<tier>` with `{"tool": "<name>", "arguments": {…}}`, at the tier search gives (`run_with` for its `ref`)                                                   |

- `execute_<tier>` takes a `call_handle` (one of the owner's tools, as
  before) or `tool` (one of PCP's own, by the bare name search gives it;
  `pcp/<name>` and an app's prefix are read as that name), never both. With
  `tool`, only `arguments` goes beside it. A tool above the entry's tier is
  refused (`forbidden`), naming the entry that runs it, before its
  arguments are checked; its own arguments are checked by its own schema,
  and its line in the request log carries its own name, as before.
- PCP's own tools keep their names, schemas and answers, and the owner's
  tier for each (Settings → PCP's own tools) decides the `execute_<tier>`
  that runs it. The entries' tiers are their names: the owner no longer
  sets one for `search` or an entry.
- `search` takes `query` or `ref`, never both; neither (and no `server` or
  `kind`) answers with the owner's standing rules. Its lines for PCP's own
  tools end with the entry (`[read: execute_read]`) and how to call it.
- The once-a-session reminder now says to call `search` with no
  arguments; the instructions' first line for a token that keeps memories
  says the same.
- The request log names `search`, `execute_<tier>` and `run_<tier>` where
  it named `describe`, `call_tool_<tier>` and `run_code_<tier>`.
- A Write or Destructive call of one of PCP's own tools through
  `execute_write` or `execute_destructive` (`register_server`, a
  `web_fetch` POST, `memory` create…) made again with the same arguments
  within the duplicate guard's window answers `duplicate_call`, as a
  server's tool does; pass `rerun: true` with a `reason` beside `tool` to
  make it again. The stores' and capabilities' tools, `withdraw_request`
  (a repeat does nothing more), and `memory`'s and
  `web_fetch`'s reading calls (view, search, every; GET, HEAD), are not
  held back.
- Through `execute_<tier>`, one of PCP's own tools whose text is the JSON
  of its structuredContent answers with the text alone (the entry declares
  no output schema); a needs_owner answer, or one whose text says it in
  words (`check_permission`), keeps its structuredContent.
- `search` with `kind: "pcp"` and no query lists every one of PCP's own
  tools the token has; `limit` alone (no `query`, `server` or `kind`) is
  refused.
- A tier you chose under Settings → PCP's own tools for `search`, a
  `call_tool_<tier>` or `run_code_<tier>` entry, or an `execute`/`run`
  entry is ignored now (an entry's tier is its name) and dropped the next
  time you choose one there.
- PCP's suggested instructions for assistants are at version 7, naming
  `search`, `execute_<tier>` and `run_<tier>`. A token whose instructions
  you changed keeps its text, which may still name `describe` and
  `call_tool_<tier>`: accept the merge PCP offers on the token's page
  before the release after 0.5.1, when those names stop answering.

For 0.5.0 and 0.5.1 every old name was still answered when a client called
it, with one line in front of the answer naming what to call now. The
release after 0.5.1 refuses them as unknown tools (above).

## The same Write or Destructive call twice is answered, not run

No tool or argument was renamed. A Write or Destructive call made again by
the same token with the same server, tool and arguments within 30 minutes
(the owner can change that for every tool or one tool, or turn it off for a tool, under Settings → Repeated calls) is no longer run a
second time: `execute_write` and `execute_destructive` answer a tool
error with code `duplicate_call` saying how the first call went, and a
program's `pcp.call` (`run_<tier>`, a wrapper) throws an Error with that code.
To make it again on purpose, pass `rerun: true` with a `reason` on
`execute_write`/`execute_destructive`, or `{ rerun: true, reason }` in
`pcp.call`'s options (`--rerun REASON` for the sandbox's `pcp call`,
`rerun=True, reason=…` in Python). A program run again after it stopped
for the owner meets `duplicate_call` on the calls that already ran: leave
them out of the program or catch the error. Read tools, the browser, SSH's
`run_command`, stores and calls the owner allowed on PCP's page are not
guarded. PCP's own tools called by their old names (for the one release
they still answer) are not held back either: those calls have no `rerun`,
so call them through `execute_<tier>` to be guarded.

## Services: an MCP server a service registers can send a secret header

No tool or argument was renamed. A service's definition (`register_server`
with kind `service`) takes `auth` on `registers` of kind `mcp` as kind
`openapi` has: `{"env", "header", "template"}`, the variable whose secret
the MCP server sends, in that header, the value written with `{{secret}}`.
The variable is named in `env_secrets` like any other, and the request
shows the header. In a linked repository, a service's document that has
one is written as `pcp_format: 4`; a PCP before this one refuses that
document as written by a newer PCP (every other document is written as
before). A running service's MCP server takes a definition's new `auth`
when the service is updated or made again.

## Browser: time limits, a busy tab, and tabs that close themselves

- `tabs` open, `navigate` and `snapshot` now wait 10 seconds in all unless
  `timeout_ms` says otherwise (longer while a site's check is up); every
  browser tool but `hand_over` and `request_secret` takes `timeout_ms`
  (1,000 to 120,000). Past it the call answers with a tool error, code
  `timeout`, naming the step it was at. A page that takes longer to load
  needs a `timeout_ms`.
- A call that would wait behind more than its tab takes is refused at once
  with code `browser_busy` and `retryAfterMs` in `_meta["gg.pcp/error"]`.
- A tab nobody used for 30 minutes, or whose run (run_code's or a wrapper's)
  has ended and that nothing used for two minutes since, is closed at the
  next browser call. A flow that leaves a tab for the assistant to go on
  with should have the assistant use it soon: a call outside the run keeps
  it.
- Every `tabs` answer says how many tabs are open ("5 of 8 tabs open in the
  browser, 2 of them this token's"); `Opened a new tab: <id>` is now
  followed by that in brackets, then the full stop.

## Services: published on the SSH server's loopback, started on demand

No tool or argument was renamed. `register_server` with kind `service`
now publishes the ports on the SSH server's own `127.0.0.1` when
`publish_address` is left out (it was `0.0.0.0`, every address): PCP
reaches the service through the SSH connection, so nothing else on that
network does. Name `0.0.0.0` or one of the SSH server's addresses when its
network should reach the service too; the owner sees it on the request.

A call to an API endpoint or MCP server a service serves, which finds the
service's container stopped while the owner left it running, starts it,
sends the call again and answers with one more text block after the
answer: "PCP started the service …". The first block is the answer as
before.

## Front-loaded descriptions, and lines search and describe add once

No tool or argument was renamed. Every PCP tool's description now opens
with a verb and what it acts on (`read_memory`: "START HERE: owner's rules

- memories."; `memory`: "Save memories in PCP, not your own memory: …"), so
  a client that compares descriptions sees them all change once.

`search` and `describe` answers can carry one or two text blocks after the
answer itself, once a session: a reminder to call `read_memory` with
`every` while it has not run, and, for an app that does not show the
server's instructions (Claude's apps), their key rules. `read_memory`
`every` carries those rules at the end of its text for such an app. The
first block is the answer as before (`describe`'s JSON stays parseable): a
client that reads `content[0]` is unaffected; one that joins every block
gets the extra lines too.

## Entry tools per tier: call_tool_read, call_tool_write, call_tool_destructive

Some clients (Claude's voice mode on iOS) ask before every call to a tool
annotated `destructiveHint: true`, even one the owner always allows. Every
PCP call went through `call_tool` or `run_code`, both destructive, so every
call asked. Each tool now has a tier, and each tier its own entry tools.

### Renamed tools (no old names kept)

| Old tool              | New tools                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------- |
| `call_read_only_tool` | `call_tool_read`                                                                            |
| `call_tool`           | `call_tool_read`, `call_tool_write` or `call_tool_destructive`, by the tool's tier          |
| `run_code`            | `run_code_read`, `run_code_write` or `run_code_destructive`, by the tiers the program calls |

The old names are gone: a client that still calls them gets "unknown tool".
The new entries take the same arguments as the old ones did (the same
`call_handle` from describe, for every tier), and answer the same.

### Tiers

- **Read** (`readOnlyHint: true`), **Write** (`readOnlyHint: false`,
  `destructiveHint: false`) and **Destructive** (anything else). A tool
  with no hints, or only `readOnlyHint: false`, is Destructive, as MCP's
  defaults say.
- A wrapper's tool is the highest tier of the tools it calls; what its
  definition declares is only a proposal.
- The owner can set a tool's tier (Read, Write or Destructive) on its
  server's page, for every server of the same definition, and the tier PCP's
  own tools advertise on Settings → PCP's own tools. An assistant proposes
  tiers with `propose_tool_access`'s new `tier` (`read`, `write`,
  `destructive` or `default`), saved only on the request's page.
- Each `call_tool_<tier>` runs tools at or below its tier; a tool above is
  refused (`forbidden`) naming the entry that runs it, before its arguments
  are checked or the owner asked. A `run_code_<tier>` program's `pcp.call`
  to a tool above refuses with an error the program may catch.
- describe gives each tool's `tier` and `run_with` (the entry); list_tools
  and search lines end the level with the tier and its entry
  (`[allowed, write: call_tool_write]`); pcp.tools and pcp.describe give
  `tier` and `run_with` (a `run_code_<tier>`).
- The request log names the entry a call came through (`call_tool_write`,
  `run_code_read`).

### API endpoints state both hints

PCP's tools for an API state both hints: GET is Read (`readOnlyHint: true`,
`destructiveHint: false`), POST, PUT and PATCH are Write (`readOnlyHint:
false`, `destructiveHint: false`; before, POST, PUT and PATCH left
`destructiveHint` out, which read as destructive), DELETE is Destructive.

## The families behind call_tool on the same interface

The browser, mail and calendar accounts, SSH servers and services define
their tools on PCP's one tool interface, and every way a call reaches one
(call_tool, run_code's `pcp.call`, a wrapper's or browser flow's program,
the owner's answer) checks its arguments with the one validator before
anything connects or the owner is asked.

### Renamed arguments (old names accepted for one release)

| Tool                                                                          | Old name               | New name          |
| ----------------------------------------------------------------------------- | ---------------------- | ----------------- |
| mail `search_emails`                                                          | `allMailboxes`         | `all_mailboxes`   |
| mail `search_emails`                                                          | `hasAttachment`        | `has_attachment`  |
| mail `search_emails`                                                          | `notKeyword`           | `not_keyword`     |
| mail `get_thread`                                                             | `threadId`             | `thread_id`       |
| mail `send_email`, `create_draft`                                             | `inReplyTo`            | `in_reply_to`     |
| mail `mark_email`                                                             | `addKeywords`          | `add_keywords`    |
| mail `mark_email`                                                             | `removeKeywords`       | `remove_keywords` |
| calendar `create_event`, `update_event`, `create_reminder`, `update_reminder` | `recurrence.monthDays` | `month_days`      |

An answer to a call that used an old name starts with "hasAttachment was
renamed to has_attachment; use has_attachment.". A wrapper or browser flow
whose program uses one still works this release, and its answer says what
to change: "The wrapper W's tool T calls mail/search_emails with
hasAttachment, which was renamed to has_attachment (it works until the next
release): fix it with update_wrapper (edit tool T's program: replace
`hasAttachment` with `has_attachment`)." After the release the old name is
refused with the same fix. What the tools answer keeps its names
(`threadId`, `messageId` in an email).

Passing an old name and its new one together is refused; so is find's
`query` with `text`, which stays another name for it.

### Answers that read differently

- An unknown tool, a writing tool on a read-only account and arguments
  that do not fit are tool errors (`isError`, code `not_found`,
  `forbidden` or `invalid_arguments` in `_meta["gg.pcp/error"]`) with every
  problem named, not a thrown error: a run_code program still sees them as
  an Error. A rule across arguments says so in its words ("Give a ref or a
  target, one of them.") and is in the published schema, under `allOf`.
- Arguments are checked as strictly as PCP's own (lengths, patterns,
  formats, a closed object): a key a tool does not take is refused, never
  ignored, and a wrapper whose call no longer fits is refused with "The
  wrapper W's tool T needs migrating: fix it with update_wrapper ...".
- A JSON-RPC error an MCP server answers with (an unknown argument, say) is
  a tool error in its words ("S answered T with an error (JSON-RPC
  -32602): …"), coded `invalid_arguments` for -32602 and `not_found` for
  -32601. Before, it read "could not be reached", marked the server down
  and added that the call may have gone through; now only a failure on the
  way does.
- An API endpoint's JSON answer that is not an object (a list, a number)
  is `structuredContent` as it is, no longer `{"value": …}`.
- A wrapper tool with an outputSchema answers its value as
  `structuredContent`, checked as strictly as arguments are; `describe`
  shows a declared output schema as `outputSchema` (wrappers, MCP servers,
  SSH's `run_command`) instead of the `returns` outline, which stays for
  API endpoints. It shows an MCP server's tool icons too.
- An endpoint whose kept schema no longer builds with this PCP answers
  describe and call_tool with "This endpoint needs migrating: <problem>.
  Fix it with update_endpoint's add_patches: <edits>".

### Call handles

The families' published schemas changed (closed objects, rules under
`allOf`, snake_case names, prefixItems for an OpenAPI tuple), so their
`call_handle`s go stale once: describe the tool again.

## PCP's own tools on one interface

### Removed tools

| Removed         | Use instead                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------- |
| `search_tools`  | `search`, with `kind: "tool"` for tools only and `server` for one server's.                    |
| `describe_tool` | `describe`, with `server` and `tool` as before, or `ref` (`server/tool`) as `search` gives it. |

### Renamed arguments (old names accepted for one release)

Every argument of PCP's own tools is snake_case now.

| Tool              | Old name               | New name                |
| ----------------- | ---------------------- | ----------------------- |
| `update_endpoint` | `addPatches`           | `add_patches`           |
| `update_endpoint` | `refreshSpec`          | `refresh_spec`          |
| `update_endpoint` | `baseUrl`              | `base_url`              |
| `update_endpoint` | `readOnly`             | `read_only`             |
| `update_endpoint` | `toolDescriptions`     | `tool_descriptions`     |
| `get_endpoint`    | `includeSpec`          | `include_spec`          |
| `get_endpoint`    | `includePatches`       | `include_patches`       |
| `get_endpoint`    | `specPointer`          | `spec_pointer`          |
| `get_endpoint`    | `includeProblems`      | `include_problems`      |
| `create_wrapper`  | `callLevels`           | `call_levels`           |
| `create_wrapper`  | `tools[].inputSchema`  | `tools[].input_schema`  |
| `create_wrapper`  | `tools[].outputSchema` | `tools[].output_schema` |
| `update_wrapper`  | `callLevels`           | `call_levels`           |
| `update_wrapper`  | `removeTools`          | `remove_tools`          |
| `update_wrapper`  | `tools[].inputSchema`  | `tools[].input_schema`  |
| `update_wrapper`  | `tools[].outputSchema` | `tools[].output_schema` |

Passing an old name and its new one together is refused.

### Answers that read differently

- `get_wrapper` answers in the names `update_wrapper` takes: `call_levels`,
  and each tool's `input_schema` and `output_schema`.
- `get_endpoint`'s `changes` names the fields as `update_endpoint` takes
  them (`tool_descriptions`, `refresh_spec`, `base_url`, `read_only`).
- A call that waits for the owner carries `structuredContent`
  `{"kind": "needs_owner", "reason": "permission" | "connect" | "upload",
"url", "label", …}`, on every tool. A permission request names its id in
  `request`; a server to connect has `connect` (its links) and, from
  `check_server`, `server`; an upload link (`create_upload_link`) has
  `upload` (its id for `check_upload`, its files and its time). This replaces `{"kind": "connect", …}`. Its
  `message` is the whole text (what the owner is asked, and how to hand
  the link over), for a client that shows `structuredContent` in place of
  the text.
- `check_server`, `check_permission`, `register_server`,
  `propose_tool_access`, `update_endpoint`, `get_endpoint`, `list_secrets`,
  the wrapper tools, `share_result`, `receive_file`, `create_upload_link`
  and `check_upload` declare an
  `outputSchema`, and their answers carry matching `structuredContent`.
  `check_permission` answers `{"kind": "done", "request", "status",
"result", "server"?}` once a request is settled (`result` is what it came
  to in words: for a call that ran, its answer) and `{"kind": "requests",
"requests": […]}` without an id; `check_server` answers `{"kind": "done",
"server", "message"}` once connected. A declared answer's notes (a renamed
  argument) are also in `_meta["gg.pcp/notes"]`.
- A tool that declares no `outputSchema` (`call_tool`, `run_code`, …)
  sends `structuredContent` only when its text is that value's JSON and
  nothing more; when PCP's text says more (a note, a lead, a preview), the
  text alone is the answer.
- A refusal PCP writes carries its code in `_meta["gg.pcp/error"]`
  (`{"code": "not_found" | "forbidden" | "invalid_arguments" |
"rate_limited" | "timeout" | "browser_busy" | "internal" | …, "hint"?,
"retryAfterMs"?}`). The browser's `timeout` (a call past its `timeout_ms`,
  or the 10 seconds `tabs` open, `navigate` and `snapshot` now wait by
  default) and `browser_busy` (with `retryAfterMs`) are new.

### Stricter arguments

- PCP's own tools publish closed schemas (`additionalProperties: false`)
  and refuse a key they do not take, naming it and the ones they do; before,
  it was dropped without a word. Arguments that do not fit are a tool
  error (`isError`, code `invalid_arguments`) in PCP's words, not the SDK's.
- `call_tool` and `call_read_only_tool` check the arguments against the
  tool's inputSchema strictly before anything runs or the owner is asked:
  lengths, patterns, formats (date, date-time, email, uri, uuid, ipv4,
  ipv6), bounds, `prefixItems`, a `oneOf` that matches exactly one option,
  and references inside the schema. A reference to another document is
  refused. A kept result's handle (`{"$result": id}`) passes only where a
  string may go.
- `run_code`'s `pcp.call` checks its arguments the same way, before it
  runs or asks; a call that does not fit throws an Error naming every
  problem.

### Call handles

A `call_handle` is tied to the hash of the tool's inputSchema as stored.
PCP's own tools take none, so nothing here makes one stale; a change to
how PCP converts a server's or an API's schema does, once: the call answers
"The tool changed since you described it" with a fresh handle, and the
assistant simply calls again with it (or describes the tool again).

### The /mcp endpoint

- Errors PCP answers before the MCP server does (no token, too many
  requests, a batch) use JSON-RPC's Invalid Request, `-32600`, instead of
  `-32000`, which MCP leaves to older servers.
- CORS no longer allows `Last-Event-ID`: `/mcp` is stateless in both protocol
  versions, with no stream to resume. An `initialize` is answered with an
  `Mcp-Session-Id`, only to tell sessions that share a token apart; a request
  without it, or with an unknown one, works the same.
