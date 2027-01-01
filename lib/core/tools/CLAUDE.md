# PCP's own tools: definitions, entries, handles

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [The gateway's
tools](../../../ARCHITECTURE.md#the-gateways-tools) and [Call
handles](../../../ARCHITECTURE.md#call-handles). Related rules:
[lib/core/calls/CLAUDE.md](../calls/CLAUDE.md),
[lib/core/capabilities/CLAUDE.md](../capabilities/CLAUDE.md),
[docs/rules/kept-results.md](../../../docs/rules/kept-results.md).

- Every tool PCP exposes is defined through `lib/core/tools/` (PCP's
  layer over `@kaperkunde/mcp`: its meta keys, error codes, placeholders,
  owner reasons and permission links): PCP's own
  at `/mcp` with `defineTool`, the families behind execute (browser, mail,
  calendar, SSH, services, storage folders) with `defineInnerTool`
  (`tools/family.ts`); a
  strict zod input published as JSON Schema 2020-12 (objects closed, every
  property described), rules across arguments as JSON Schema under
  `allOf`, all four annotations, an `output` when every answer is one
  shape. One validator (`tools/validate.ts`) checks every call's
  arguments before anything runs, connects or asks the owner, on every
  path (`lib/core/call-arguments.ts`: execute_<tier>, run_<tier>'s
  `pcp.call`, a wrapper's or flow's calls; the family again before it runs); zod adds
  only what JSON Schema cannot say. An answer is one of the outcome kinds
  (`tools/outcome.ts`: `ok`, `toolError` with its code in
  `_meta["gg.pcp/error"]`, `needsOwner`, passed on): a family throws only
  for a failure on the way (`upstream`) or a sign-in (`unauthorized`), never
  for arguments, an unknown tool or read-only. A limit on how often a token
  makes one kind of call goes through `lib/core/call-limit.ts`, whose refusal
  (`rate_limited`) says when to try again. A fault of PCP's own is told
  with `internalFault` (`internal-fault.ts`: a kind from its closed list and
  a reference), logged with the same reference, never the error's words. Arguments are snake_case; a
  renamed one is an alias for one release with a note (and a wrapper's
  answer says how to change its program), then `retired`, refused with the
  name to use; one that was removed is `dropped` (`tools/dropped.ts`: taken
  without effect for one release, with a note), then unknown. Each goes in
  `docs/breaking-changes.md`.
- A PCP tool's description opens with a verb, its object and what sets it
  apart, in a search's words, within its first 25 characters: Claude's apps
  show the model little more of a deferred tool (`gateway-tools.test.ts`
  checks every one; a new tool adds its keyword there). Names and
  descriptions are the same for every client and session. What differs per
  app is in answers only, by its client profile (`lib/core/clients/`: a
  typed list with `observed` dates, detected per request from clientInfo,
  label headers, user agent and OAuth client name, the owner's choice per
  token winning): whether the instructions' key rules are repeated, once a
  session, whether a JSON answer always has structuredContent
  (`withStructuredJson`), and link style. The client last seen is `api_token.client_seen`
  (its own name, version, profile, time), never the request log.
- Sessions that share a token are told apart where their client gives
  anything to tell by (`lib/core/clients/askers.ts`), else by the session
  handle `search` gives and every entry takes as `session`
  (`clients/session-handle.ts`: an HMAC under the vault key, bound to the
  token). A handle is read with the request (`clients/detect.ts`), goes to no
  tool, log, page or stored row (a hash of it does), and is never required. A
  helper's handle (`make_helper_handle`) names the session it was made from
  under the MAC, so its requests and "Allow for this session" are that
  session's; only that session, or a helper of it, gets one made. A
  request keeps who asked, and whatever tells an assistant of a request (a note, a list, the
  phone) goes by `whose`: another conversation's is left out, and one that may
  be another session's is said to be, never "yours".
- A client lists PCP's entries only (#113, `tools/serve.ts listOnly`):
  `search` (a query; a `ref`, which is what `describe` was; neither, the
  owner's standing rules), `execute_read`, `execute_write`,
  `execute_destructive` and, for a token that runs code, `run_read`,
  `run_write`, `run_destructive`, and for a token with `shareFiles`
  `import_file` (`client-files.ts`: ChatGPT fills in an attachment only in a
  top-level argument of a listed tool, named in `_meta["openai/fileParams"]`;
  downloaded from OpenAI's file host alone, its address never repeated or
  logged). Every other tool of PCP's is not registered
  under its name, found by `search` (kind `pcp`) and run by name through the
  `execute_<tier>` of its own tier (`tool`, with `arguments` and, for its
  answer, `fields` and `decode` beside it, never `keep`), served as its own
  call (its validator, its log line, the lead); a reading call of a tool above
  the entry's tier runs as a call of the Read tool that takes the same one,
  where its registration names it (`tools/guard.ts` `through`: `memory`'s view
  is `read_memory`'s), never as the tool itself; an entry's tier is its name, never the owner's choice. A new tool of PCP's
  is one of those behind them, not a new entry. The old names (`describe`,
  `call_tool_<tier>`, `run_code_<tier>`, and each of PCP's own tools by
  its name) are retired: refused as unknown tools, and PCP's own tools
  answer only through execute (docs/breaking-changes.md).
  An entry's description and schema are in every conversation, once per
  tier: they hold its purpose, tier, how the owner is asked and what a
  repeated call does; the reference to its options and programs goes in
  `tools/entry-guides.ts`, which `search` answers for the entry's name as
  ref (`gateway-tools.test.ts` bounds the whole list).
- `why` on every `execute_<tier>` and `run_<tier>` (`lib/core/ask-why.ts`) is
  what the call is for, in the assistant's words. It reaches a request
  through async context, so a new tool that asks takes no field for it, and
  code that calls from outside that context (a socket's) carries it over
  (`withWhy`). It is shown apart from PCP's own lines and said to be the
  assistant's, and it is in no hash, level, log or answer.
- `execute_read`, `execute_write` and `execute_destructive` take one of
  the owner's tools only as a `call_handle` from `search`'s ref
  (`lib/core/call-handles.ts`: an HMAC under the vault key over the token,
  the tool and its schema's hash, the same for every tier), and check the
  arguments with that validator before anything runs or asks the owner.
  Never a tool's name, on purpose: assistants guess arguments from memory.
  A search's results carry a handle only with `schemas`, beside the current
  inputSchema it was made for, whole (what does not fit is named, to look up
  by its ref); a result line alone has none.
  run_<tier>'s `pcp.call` keeps names.
