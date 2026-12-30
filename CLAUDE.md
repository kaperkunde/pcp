# Working in this repo

Start with [CONTRIBUTING.md](CONTRIBUTING.md) for setup and the key-files
table, and [ARCHITECTURE.md](ARCHITECTURE.md) for the encryption and tenancy
model, and [DESIGN.md](DESIGN.md) for how the owner's pages look and where
things go on them. This file is the conventions that are easy to get wrong.

## In a cloud container

Where `node --version` is not what `.nvmrc` says, or `node_modules` or
`lib/generated` is missing, run `bash scripts/cloud-setup.sh` once before
anything else (ten seconds or so; "Cloud sessions" in CONTRIBUTING.md). Never
download Node by hand or loosen `engines`.

## Before pushing

On a branch that gets a pull request, run what your change is likely to
break. CI runs the rest there: the whole unit suite, the build and every
Playwright project.

```bash
pnpm lint
pnpm typecheck
pnpm format:check
pnpm exec vitest run <the affected test files or folders>
```

The pre-commit hook runs the last two of the three checks over the whole tree
and lints the staged files; a red hook is fixed, not skipped (`pnpm format`
settles formatting; `--no-verify` is not an answer). CI's runners are scarcer
than your machine, so catch a likely failure here:

- **Unit tests:** those next to the code you changed, and those of what uses
  it. `pnpm exec vitest list --filesOnly --changed origin/develop` lists every
  test that imports a changed file. When that is a handful, run them
  (`pnpm exec vitest run --changed origin/develop`); much of `lib/core` is
  imported by half the suite, so pick from the list there. It cannot see a file that tests read or
  start instead of importing (the Dockerfile and compose files, `install.sh`,
  workflows, `*.cjs` workers, migrations): search the tests for its name.
- **Playwright:** the projects whose pages or flows you changed, any spec you
  edited, and for changed copy those that look for the old text
  (`pnpm test:e2e:build`, then
  `pnpm exec playwright test --project=<name>`; dependencies run first).
- **`pnpm build`:** when you change what a client component imports,
  `next.config.ts` or a dependency; `pnpm test:e2e:build` covers it too.
- **Only wording in documentation:** `pnpm format:check` is enough, unless a
  test reads the file.

Run the whole unit suite (`pnpm test`, over five minutes on four processors,
longer with the browser's tests) only for a change that reaches everywhere,
such as a dependency, the test setup or the database schema, and in the
background while you go on. Say in the pull request or your summary what you
ran and what you left to CI.

A push without a pull request runs nothing in CI, except one to `develop`.
Before pushing straight to `develop`, run the three checks, `pnpm test` and
`pnpm build` in full: its CI comes after the push, when others already build
on it. Skip the Playwright run there: it is slow, and the suite runs on the
pull request from `develop` to `main` anyway. Still update the specs your
change affects, and say in the commit or your summary that e2e was not run.

## Branches and versions

Branch from `develop` and target it with pull requests; `main` only takes
merges from `develop`, and every push to it is a release (see "Branches and
releases" in CONTRIBUTING.md). A MAJOR or MINOR bump is `pnpm version:bump
minor|major` in a commit on `develop`; the patch and the `v*` tags belong to
the release workflow, never to a hand edit. Anything that states PCP's version
uses `PCP_VERSION` from `lib/core/version.ts`, not a literal.

Never change the version yourself. Build (patch) versions count up on their
own on every push to `main`, and a MINOR or MAJOR bump is made only when the
user asks for one in so many words. A change that could justify a bump is said
so in the summary; the bump itself waits for the request.

## Boundaries

- Shared code lives in `@kaperkunde/*` (kaperkunde/common-public); check
  there before writing a helper, and change it upstream rather than
  copying it here. PCP's own rules ride on top as thin layers
  (`lib/core/tools/` over `@kaperkunde/mcp`, `lib/server/action-state.ts`
  over `@kaperkunde/next-kit`).
- `lib/core` is framework-free. No `next/*`, no React, no `lib/actions`,
  no `lib/server` (ESLint enforces it). Everything takes a `VaultContext`
  explicitly. If a core function needs something from the request, the
  caller passes it in (the public URL is the usual one).
- Client components must not import from `lib/core` except
  `lib/core/constants.ts` and `import type`. Anything else drags Prisma into
  the browser bundle and the build fails in webpack, not in the dev server.
- Secrets are decrypted in `lib/core/secrets.ts` and used in
  `lib/core/upstream.ts` (headers, a wrapper's bound placeholders, and a
  secret the browser types). Nothing returns a secret value to an assistant;
  `revealSecret` and `revealTotpCode` are for the owner's own screen; the one
  other way a value leaves is the voice key hand-off, below. A
  field that takes a secret by name finds it only through
  `secret-refs.ts resolveSecretRef` with its use (text everywhere, one-time
  codes only where the browser types, managed kinds never, and with its
  `consumer`, the secret's scope), and what uses a secret is
  `secret-uses.ts secretUses` alone. A
  `totp` secret's seed never leaves `secrets.ts`: only the code of the
  moment is typed, and only by the browser. An API endpoint's calls
  (`lib/core/endpoints.ts`, `lib/core/openapi/`) are handed their finished
  header by `upstream.ts` and never read a secret; `openapi/call.ts` scrubs
  the secret from what the API answers, and refuses a file answer (kept as
  a result, its handle answered) whose bytes hold it. An endpoint with
  signed requests (#228, `lib/core/signing/`, "Signed requests" in the UI)
  is handed a signer instead (`upstream.ts endpointSigner`): AWS Signature
  V4 and OAuth 1.0a HMAC-SHA1 as code, or a recipe, a closed shape with no
  code or template (`signing/config.ts`, bounds in `signing/limits.ts`),
  kept on the definition (`openapi_spec.sealed_signing`) and never holding
  a secret; the key id, the secret and any token are the instance's
  secrets (use `signing`), and a recipe's token lives in memory only
  (`signing/token.ts`). A new part, scheme or field gets a vector in
  `signing/*.test.ts` and a test against `fake-signed-api.ts`. A JWT signed
  with a private key (scheme `jwt`, `signing/jwt.ts`) is made and exchanged
  by `@kaperkunde/jwt-auth` alone: what it lacks is added there, never here.
  Its settings are the definition's, whose key it is (`JwtValues`) the
  server's own and no secret, and the package's token source, which holds
  the key, is never kept past a call.
- What an assistant may do to an endpoint through the gateway
  (`lib/core/endpoint-admin.ts`) is narrower than what the owner may do, on
  purpose. It registers one through `register_server` with OpenAPI text or a
  schema URL (downloaded at once, public addresses only, and approved as that
  copy), which is a permission request like any new server: the owner is shown
  the address, the tools and the secret (by name, with the user name for a
  basic login), and nothing exists until they agree. A secret PCP does not
  hold yet is typed in by the owner on PCP's
  permission page, and its value never reaches the assistant. OAuth at a
  provider that lets apps register is found out by PCP when the owner
  connects (the metadata counts only when it names the approved sign-in and
  token addresses), so `client_id` is only for one that does not. It changes a schema with edits (a JSON Patch, `openapi/patch.ts`)
  rather than resending it, and a changed document at a URL it proposed is not
  taken without the owner.
  It never changes a credential and never clears `publicOnly`: only the
  owner does. A credential (an MCP server's or endpoint's sign-in, #249)
  an assistant only proposes with `change_sign_in` (`sign-in-changes.ts`):
  a `sign_in_change` request that always asks, names every secret by name
  (a new one typed in by the owner on the page, a stored one through
  `resolveSecretRef` with the server as consumer and its "also allows"),
  shows the sign-in now and after and the address, which stays, and is made
  only through the owner's own `updateEndpoint`/`updateServer` while its
  `basis` holds, keeping the tools, their levels and tiers, groups and note;
  never a mail or calendar account, signed requests, the Google sign-in or
  a service's server. `publicOnly` is cleared with the switch on the server's page (`#public-only`), or by
  ticking "Allow private addresses" on a request for a server or endpoint
  flagged as private (`allowPrivate`, offered only then, never an
  argument). On an
  endpoint that is the owner's (it sends a secret or an OAuth token, or private
  addresses are allowed) it can turn read-only on, and anything else it may change there
  (name, description, edits, tool descriptions, a re-read of the schema URL)
  is a permission request (`endpoint_change`) that shows the owner every new
  edit and description in full and what it does to the tools, and makes only
  that, to the endpoint as it was when they were asked; never the address or
  a whole new schema. On its own endpoint a change others would see disables
  it until the owner enables it. Its changes go through `changeEndpoint`,
  which writes only the columns it is given and never the credential. Keep
  all of that when adding to it, and add a test for each new field an
  assistant can set.
- Definitions (`lib/core/definitions.ts`, `definition-rows.ts`): an MCP
  server, endpoint, wrapper or service is an instance of a
  `server_definition`, and what instances share (description, schema and
  edits, wrapper program, a service's definition, tool descriptions) is
  copied on each of them. Anything that writes shared content goes through
  `endpoints.ts applySpec`, `shareDescription`, `setToolDescription`,
  `writeWrapper` or `services.ts writeServiceDefinition`, so every instance gets it and
  rebuilds its tools; the owner's tool tiers are the definition's own rows
  (`tool_tier`), written only through `tool-tiers.ts setToolTier`, which
  every instance reads (a detach copies them, a merge keeps the kept
  definition's); a server made on a definition takes its content, never
  its own. An endpoint shares the owner's rules with its siblings: it is the
  assistant's only while every instance is. Merge is the owner's alone. An
  assistant only proposes the rest, each a permission request that writes
  nothing until the owner agrees: another server of a definition it sees
  (`definition` on `register_server` and `create_wrapper`: the instance's
  own part only, made on the definition while `definitionBasis` holds, no
  levels copied), detach (`detach` on `update_endpoint`/`update_wrapper`)
  and the owner's note (`personal-notes.ts`: one line, at most 300
  characters, encrypted, never in a repository document; `note` there, or
  `/skills/<name>/.note`, a `note_change` the owner reads whole, written
  only over the note they had when asked).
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
  becomes shared only by the owner's hand (`shareSkill`) or a `skill_change`
  with `share` (renaming it out of `/skills/mine/`), written as shown. A
  deleted token's stay, the owner's alone. A change to the SKILL.md shape
  stays backward compatible. A skill valid under the Agent Skills
  specification fits as it is (`MAX_SKILL_*` in `constants.ts`, each with
  its reason); what a listing shows of a long description is cut
  (`MAX_LISTED_DESCRIPTION`), never refused.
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
  for arguments, an unknown tool or read-only. Arguments are snake_case; a
  renamed one is an alias for one release with a note (and a wrapper's
  answer says how to change its program), then `retired`, refused with the
  name to use. Each rename goes in `docs/breaking-changes.md`.
- A PCP tool's description opens with a verb, its object and what sets it
  apart, in a search's words, within its first 25 characters: Claude's apps
  show the model little more of a deferred tool (`gateway-tools.test.ts`
  checks every one; a new tool adds its keyword there). Names and
  descriptions are the same for every client and session. What differs per
  app is in answers only, by its client profile (`lib/core/clients/`: a
  typed list with `observed` dates, detected per request from clientInfo,
  label headers, user agent and OAuth client name, the owner's choice per
  token winning): whether the instructions' key rules are repeated, once a
  session, and link style. The client last seen is `api_token.client_seen`
  (its own name, version, profile, time), never the request log.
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
  `execute_<tier>` of its own tier (`tool`, with only `arguments` beside
  it), served as its own call (its validator, its log line, the lead); an
  entry's tier is its name, never the owner's choice. A new tool of PCP's
  is one of those behind them, not a new entry. The old names (`describe`,
  `call_tool_<tier>`, `run_code_<tier>`, and each of PCP's own tools by
  its name) are retired: refused as unknown tools, and PCP's own tools
  answer only through execute (docs/breaking-changes.md).
  An entry's description and schema are in every conversation, once per
  tier: they hold its purpose, tier, how the owner is asked and what a
  repeated call does; the reference to its options and programs goes in
  `tools/entry-guides.ts`, which `search` answers for the entry's name as
  ref (`gateway-tools.test.ts` bounds the whole list).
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
- Tool tiers (`lib/core/tool-tiers.ts`): every tool is Read, Write or
  Destructive, and `effectiveTier` is the one truth: the owner's choice,
  else for a wrapper's tool the highest tier of its calls (an unknown call
  is Destructive; the definition's own annotations only propose), else the
  annotations as MCP reads them (no hints is Destructive). An API
  endpoint's tools state both hints (GET Read, POST/PUT/PATCH Write, DELETE
  Destructive). Everything that asks whether a tool reads or destroys asks
  there, never the raw annotations: the entry gates, `markedReadOnly`
  (pacing, a run's trace), the duplicate guard, the permission page's warning, the wrapper
  review's badges, search's ref, list_tools, search, pcp.tools, and what PCP's
  own tools advertise. Each `execute_<tier>` and `run_<tier>` runs
  tools at or below its tier only and refuses one above, naming the entry
  that runs it, before its arguments are checked or the owner asked (in a
  program, an error it may catch); the run's duplicate key holds the tier.
  The owner's levels apply in every tier; a tier adds no right. Derived
  tiers are worked out when asked, never stored. The owner's choices are
  `tool_tier` rows (per definition, or per server without one) and the
  vault's `toolTiers` setting for PCP's own tools; a wrapper tool's choice
  below what its calls came to since goes to the bell (`tierNotices`).
- Web search (`lib/core/websearch/`): `web_search` is PCP's own Read tool for
  a token whose `builtin_tools` has it, over the provider the owner chose
  (the vault's `webSearch` setting, Settings → Web search; none set answers
  `needs_owner` setup). Providers are adapters in `providers.ts`; the key is
  read only in `upstream.ts webSearchProvider`; a result is untrusted text
  (http(s) addresses, bounded, no hidden characters); pacing and the gate are
  kept per provider host (`search.ts`); the query is never logged or stored
  (an in-memory answer under a hash, five minutes). A new provider gets a
  line in `providers.test.ts` and `request.test.ts`. SearXNG is an address
  the owner typed (`url`, public-only as before) or one of their services
  (`service`, the owner's pick on the card, checked to be a service of the
  vault, never beside `url`): `upstream.ts searchService` reaches it only
  through the SSH connection (`tunnelToService`, `serviceDial`: pinned host,
  the key a request handed in, the port the definition's health check names,
  else its first), never from PCP's machine, and the place pacing and the gate
  keep is the service. A request that finds it unreachable starts it once
  (`wake`, `wakeLoaded`, as embeddings do), only while its `intended_state`
  is "running".
- PCP's own tools in programs (#164, `lib/core/program-tools.ts`): a
  wrapper's program and a `run_<tier>` program call PCP's own tools only from
  that one list (data tools, never an admin or owner tool) and only those the
  token can call itself (`tokenHasOwnTool`: web_search with 'Search the web'
  on, web_fetch with 'Read web pages' on, the rest always; no setting of
  their own), through
  `gateway.ts ownProgramCall` (the validator, the tier gate, the duplicate
  guard, the request log), as `pcp.call("pcp", tool)` or `pcp/<tool>` in a
  wrapper's `calls` (`serverId` `pcp`). A tool added to the list gets its tier
  in it (`gateway-tools.test.ts` checks it against the tool). The token's
  `builtin_tools` holds only `web_search` (the Search the web switch, under
  Can also; the only one that lets a token reach no server); any other name
  in it is ignored and dropped on the next save. The token's page lists the
  list read-only, can or can't call, from `own-tool-reach.ts`.
- Pacing (`lib/core/pacing/`) applies only in `upstream.ts callServerTool`
  (the browser by the tab's site, in `browser/call.ts`, as a turn taken on
  the tab's lane and held until the action ends, so actions at a site never
  follow closer than the pause, whatever the callers) and web fetch's
  request path (`fetch/fetch.ts`, `web-fetch.ts runFetch`), so every way in
  is paced: execute_<tier>, run_<tier>, wrappers and flows,
  owner-approved calls, each as a read or a change by its tier; and to
  search's embeddings requests, as a read (`paceEmbeddings`).
  New defaults and bounds go in `pacing/limits.ts`, by class of action;
  nothing names a site or vendor. The owner's overrides are the vault's
  `pacing` setting, never a host setting. An assistant's own pace for a
  browser action is a tab's (`tabs` action `pace`, in memory with the tab,
  never stored) or a wrapper's (its definition's `pace`, narrowed per call
  by `pcp.call`'s `pace` within it); either within the owner's bounds
  (the setting's `assistant`) or as the owner allowed it (a `tab_pace`
  request for that tab alone; the `wrapper_change` page), never below the
  owner's own pace for the site, and never written into the setting. The
  defaults are a person's: 30 to 300 ms between actions in a page, a quarter
  to nine tenths of a second before a page opens, and an assistant may set an
  action pace down to 20 ms unasked. Nothing else holds a browser action
  while it keeps its turn: the sign-ins are saved at most every
  `PROFILE_ACTION_SAVE_INTERVAL_MS` after an action (a save reads the whole
  storage state, seconds on a site with a big IndexedDB; #190), at once only
  for a cleared check, a hand-over's end, the owner's Browser page as it
  opens (`browserOverview`'s `fresh`, never its refreshes, and the page never
  waits for it: `signInsSave`) and the browser's
  close; an action waits for a save at most `PROFILE_ACTION_SAVE_WAIT_MS`
  and the owner's Done or hand-back at most `HANDOVER_SAVE_WAIT_MS`, then
  gives its turn back while the save goes on (#194). An action
  held more than a second (`HELD_NOTE_MS`) starts its answer with one line,
  `Held 4.2 s: waiting for its turn at <site> under <the setting that decided
it> 0.3 s, saving the browser's sign-ins 3.9 s.` (`heldLine`); a new wait
  inside an action adds its `Hold` there. A browser flow's run may take
  `FLOW_RUN_TIMEOUT_MS` (ten minutes).
- The call gate (`lib/core/gate/`) is PCP's layer over
  `@kaperkunde/backoff` (kaperkunde/backoff: p-queue's turns and calls a
  minute, cockatiel's circuit breaker as the cool-down, its own slowdown,
  spacing, holds, byte budgets and counters, one `Place` per server or site
  in `gate/places.ts`); a new mechanism goes there, PCP's rules (classes,
  the owner's limits, what a signal is, the words) stay here. It applies
  where pacing does and only
  there (`upstream.ts callServerTool` for every server kind but the
  browser and a wrapper, the browser per site in `browser/call.ts`, web
  fetch per site in `web-fetch.ts runFetch`), so every way in meets it: a
  server cooling down (it refused a call as too many or too fast: 429, a
  503 with Retry-After, or its protocol's own refusal, each
  `pcpThrottle: {reason, retryAfterMs?}` on an error or answer,
  `lib/core/throttle-signal.ts` the one module) is refused at once, then
  one call probes it while the others are refused, and it goes slower
  after; a server that answers but asks PCP to go slower
  (`slow` on the signal: an IMAP answer marked `[THROTTLED]`) or answers
  far slower than usual (a run of one tool's answers, or of calls past
  their time limit, as `SLOW_DETECTION` says per class) is never refused
  for it: its calls go one at a time, further apart and with a longer time
  limit (`slowedLimits`), easing off as answers come back clean. Where the
  owner set no time limit for a server, each tool's is learned from its
  answers (RFC 6298, `learnTimeout`): only raised, at most
  `LEARNED_TIMEOUT_FACTOR` times its class's, and handed to the kind in
  whole minutes (not while it goes slower). A spent
  rate limit holds the next call until its reset, then bytes a day, pacing (the server's pause and
  calls a minute as a floor, one spacing), calls at once, and the time
  limit, past which the answer is a `timeout` tool error naming the server
  and the limit; a limit the owner set reaches each kind's own requests. Every refusal is `paced` with `retryAfterMs` in
  `_meta["gg.pcp/error"]`. Defaults are per class of place in
  `gate/limits.ts`, never a vendor; a server's own limits are sealed in
  `mcp_server.limits` (`mcp_server:<id>:limits`), the instance's own, set by
  the owner on its page within the machine's bounds (`GATE_BOUNDS`). An
  assistant only proposes them (`register_server`'s `limits`, stored on the
  request and editable beside the approval; `propose_server_limits`, a
  `limits_change` with its note, written over the limits shown, `basis`)
  and reads them on demand (`get_server_limits`); limits, cool-downs and
  slowdowns never go in search, tool descriptions or the instructions. Its state and
  counters are in memory, never stored. Add a test for each new field or
  signal (`gate/gate.test.ts`, `gate/entry-points.test.ts`).
- Linked repositories (`lib/core/repos/`) share items, never secrets, and
  are never a backup. Their documents carry `pcp_format` and change only
  backward compatibly (add fields with defaults, never repurpose one).
  `github.ts` is the only client: GitHub's REST API, and github.com for the
  device flow only; no redirect, public addresses only, every answer bounded
  (`repos/limits.ts`) and read against a schema, every file checked against
  its git id. It never reads a secret: `upstream.ts githubCredential` hands
  it the header, from a text secret or PCP's own sign-in (`oauth/github`).
  A token's own skill is never an item: not listed, pushed, imported onto
  or kept out. A server's document is its definition only (`PCP_FORMAT`
  2): sync never writes an instance's own fields (name and short name, address,
  credential and secrets, read-only, public-only, enabled, pace, limits,
  levels, note; a service's SSH server, publish address, variables' secrets and
  typed values, container, what it registered, its exit), and what a format-1 document says of its
  server only fills in a first instance. Format 3 adds `services/<name>.yaml`
  (a service's definition); every other kind is still written in the
  format that first held it (`FORMAT_OF_KIND`), so an older PCP reads them
  and leaves `services/` alone. Format 4 adds `auth` on a service's MCP
  server and a service's `files`; only a service document that has either
  is written as format 4 (`serviceFormat`), and a format-3 one naming
  either is refused. Format 5 adds a wrapper's or flow's own `pace`
  (snake_case, as `create_wrapper` takes it); only one that has a pace is
  written as format 5 (`wrapperFormat`), an older-format one naming it is
  refused, and a pace change is never `textOnly` (its review flags it, and
  says where it goes past the owner's bounds). Format 6 adds a service's
  `signin` and a variable's `generated`; only a service document that has
  either is written as format 6 (`serviceFormat`), and an older-format one
  naming either is refused. Format 7 adds an endpoint's signed requests
  (`auth: {kind: signed, signing}`, the recipe or scheme, never its
  secrets); only an endpoint document that signs is written as format 7
  (`endpointFormat`), an older-format one naming it is refused, and a
  change to it is shown whole on the review. Format 8 adds its `jwt`
  scheme, never whose key it is; only a document with it is written so. Format
  9 adds `pcp` on a service's variables (never that it has access, nor its
  token), written and refused the same way (`serviceFormat`). PCP's common items,
  `kaperkunde/pcp-gg-common` (`repos/common.ts`), are offered in one click,
  linked read-only and untrusted (pinned imports), read without a sign-in.
  A push is one commit per item, fast-forward only, and
  only through the push's review (`repos/share-review.ts`): every file in
  full, what stays private, and the personal-data check
  (`repos/personal-data.ts`, pure), which a public repository waits on
  until each hit is fixed or ticked; Confirm pushes exactly what was shown
  (its `basis`) or opens the review again. Never a push of several items
  at once. An item linked two-way is pushed by sync after that (`sync.ts`:
  a due sync, keep mine, an approved merge), and each of those pushes asks
  `needsShareReview` first: where the repository is not private and a file
  it would change has a hit, nothing is pushed and the item waits as
  `local`, its note saying so, for the push's review.
  From a trusted read-and-write repository only a `textOnly` change applies by itself; an item imported from a read-only repository
  is pinned, and everything else waits on the item (`pending`, named by
  its git id) and applies only as the owner was shown it, while its
  `basis` holds. Nothing syncs without a
  request's key: `runDueSyncs` runs only through `after()` from `/mcp` and
  the owner's pages; never a timer, a webhook or a stored key. An assistant
  (manage-endpoints only) helps through `search` (and its ref) and
  `/repos/<id>/` in the memory tool, as one `repo_change` request, and
  proposes one item it sees for a push through `/repos/share/…`
  (`repos/assist-share.ts`): a `repo_share` request whose only yes is
  Confirm on the push's review (`confirmProposedShare`, which is
  `confirmShare` unchanged). It proposes linking, unlinking or syncing a
  repository (`repos/assist-link.ts`) as a `repo_link` request that always
  asks and does only what it shows, unlink and sync while their `basis`
  holds: no secret goes to GitHub before the yes, and items are named to the
  owner only, a sync's answer being counts. A new way in gets a test against
  `fake-github.ts`.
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
- Tool levels and tiers an assistant proposes (`propose_tool_access`,
  `lib/core/access-requests.ts`: `access`, `tier`, the agent's
  `auto_review` and `instructions`, any of them per change; PCP's own tools
  by tier only, on the server "pcp") are written only by the owner's save
  on the request's page (`applyAccessRequest`), with what they chose there:
  levels for its token, tiers through `setToolTier` (every server of the
  definition, which the page says) or the vault's setting, the agent's
  rule through `writeToolRule` over the rule as proposed (`was`), all in
  one transaction (`writeSavedAccess`: every read and write in it takes
  its `tx`).
  No decision and nothing the assistant sends writes them, and blocked
  tools stay out of what it can name. `phone` makes it the levels of the
  owner's phone (`resolvePhoneProposal`, `phone-access.test.ts`), never of
  another assistant's token: levels only, each tool by its exact name, and
  no answer tells of a server or tool of the phone's it did not name.
  The same holds for `tool_access` on
  `register_server`, `create_wrapper` and `update_wrapper`
  (`lib/core/proposed-access.ts`): stored on the request, shown filled in
  and editable beside the approval on the same page, and written only with
  the owner's yes there (`decidePermission`'s `access`, checked by
  `checkChosenAccess`), as they left it, through the access request's own
  checks and writes. By tool where the names are known up front (a
  wrapper's tools, an endpoint's operations, a mail or calendar account's
  tools); by name pattern otherwise (an MCP server, an OAuth one, what a
  service registers), kept on the server (`pending_access`) and applied
  once to the tools its first read finds (`syncServerTools`), then
  cleared, never lifting a block set since. Add a test for each new field
  (`proposed-access.test.ts`, `register-server.test.ts`,
  `wrappers.test.ts`).
- The owner's settings an assistant may propose (#264,
  `lib/core/settings-changes.ts`) are one closed list (`SETTINGS_CHANGE_KEYS`:
  the AI agent's model, steps and time limit, the image model, web search's
  provider and key, search's embeddings model and what it embeds, the
  browser's time zone and language, the repeated-calls default and one tool's
  own time, the cleanup's schedule and the log's days, resources, the update
  check and its channel, the skills of voice calls (only ones the token
  sees), the asking token's own instructions), read with
  `get_settings` and proposed with `propose_settings_change`: a
  `settings_change` request that always asks (never the AI agent's), shows
  each before and after, is editable beside the approval
  (`checkChosenSettings`) and writes through each area's own checks only
  while its `basis` holds. A key is a secret's name through
  `resolveSecretRef` (use `setting`, the setting its consumer:
  `secret-uses.ts SETTING_USES`, "also allows" on the page when outside
  the key's scope), for a preset provider only and named only by a token
  that may list secrets; a new provider takes its own key. Every setting
  that sends a key (the AI agent, image understanding, web search,
  search's embeddings) is a use of it in `secretUses` (via `setting`, not
  a server: no scope row, no alert), and a new one goes there too.
  Everything in `OWNER_ONLY_SETTINGS` stays out: never add the password,
  sessions, secrets' values, credentials or public-only, how the machine is
  reached (dynamic DNS, HTTPS, pcp.gg, the public address), another token's
  instructions (text for every assistant is a shared memory),
  export, restore or deleting the vault, the persistent profile, a level,
  the agent's connection, tools or switch, pacing, or an address someone
  types. The host settings it holds are saved through the functions Settings
  uses (`saveCleanupConfig`, `saveResourceConfig`, `followChannel`); of the
  network ones `get_settings` reads one, dynamic DNS
  (`network/ddns.ts ddnsForAssistant`), never a credential of it. A tool's
  time is named only for a tool the token reaches that is not blocked. A new
  field gets a test in `settings-changes.test.ts`.
- MCP parity (`docs/mcp-parity.md`): what the owner does in PCP's pages an
  assistant can do or propose through PCP's own tools, always through a
  permission request where it needs the owner. A change to a page adds or
  updates its tool in the same change, and that file's line, or says there
  why it stays the owner's alone.
- A server's words and On switch, and taking it out
  (`lib/core/server-changes.ts`, `change_server`, `remove_server`): a
  `server_change` request that always asks, shows each value now and after,
  and is made through the owner's own functions only while its `basis`
  holds. That is all an assistant may propose of a mail or calendar account,
  an SSH server or a storage folder beside its limits and levels, with
  read-only for a mail or calendar account or a storage folder (never PCP's
  own store), `disconnect` for an OAuth sign-in (never Google's) and
  `clear_alert` (only what `alertClearable` says clearing helps): never an
  address, a credential or public-only. It never removes a
  service, an SSH server, a store, a Google server, one a service registered
  or PCP's own (a wrapper is `delete_wrapper`'s). Add a test for each new
  field or kind (`server-changes.test.ts`).
- A token's name and its end (`lib/core/token-changes.ts`, `rename_token`,
  `revoke_token`): a `token_change` request that always asks, by the token's
  name, and changes nothing once the token was renamed, revoked or expired.
  The phone's token is never named. Making one, its options and its reach stay
  the owner's.
- PCP Log (`lib/core/log-server/`, kind `log`, an ordinary server's tools at
  the owner's levels, one per vault, always there): `read_own_log`, allowed for
  all tokens when it is made, and `read_other_logs`, ask to start. Which lines
  a token gets is decided by its own id, never by an argument. Another
  assistant's line is its name, the tool, time, outcome and duration: never the
  error, secret, site, exit or request, nor a filter that would tell of one.
  The AI agent's lines (`ai_agent`), a phone's and a deleted token's are in
  neither. A new field gets a test (`log-server/server.test.ts`).
- Reports about PCP (`lib/core/support/`, the Support page): PCP ships no key
  for a support system. On the owner's press a report goes without one to the
  app of the support page (`support/limits.ts DEFAULT_SUPPORT_PAGE`, `send.ts
pageReportsUrl`), with an email address only if they fill it in, or they
  carry it there; or with an address and text secret of the owner's (the
  vault's `support` setting, the owner's alone; the header from `upstream.ts
supportEndpoint`), without which nothing goes by itself. Every text
  goes through `scrub.ts`, and leaves only as the owner was shown it
  (`basis`). `report_problem` (an assistant's) only writes one down and links
  the page; called again with the same text it says what came of it. The AI
  agent's (`agent/trouble.ts`) are PCP's own words and facts, never a name,
  with the model's words apart in `details`: where the owner lets them go by
  themselves, `details` never does. Same trouble once, a few a day, and a
  review never fails or waits for one. An assistant handles reports only
  through the tools of PCP Support (`support/server.ts`, kind `support`, an
  ordinary server's tools at the owner's levels, ask to start): `list_reports`,
  `read_report`, `send_report` and `discard_report`, on the reports its own
  token wrote, or every assistant's where the owner said so (`shared`), never
  the owner's or the AI agent's. Sending and discarding take the `version`
  that was read (`basis`), never a text or an address; the request's page
  shows the whole text and where it goes; a report is claimed before it is
  sent, so once, and at most `SUPPORT_ASSISTANT_SENDS_PER_DAY` a day. The
  owner's email address is never in an answer or on a request. A new field or
  way in gets a test in `support/support.test.ts` or `support/server.test.ts`.
- Mail accounts (`lib/core/mail/`) never read a secret: `upstream.ts` hands
  in a `MailCredential` (the header, the login, or an OAuth bearer from
  `credential()`, renewed through `endpointToken` like an API endpoint's). Mail travels encrypted only (TLS, or STARTTLS that
  is required, never optional); a JMAP session's API, download and upload
  addresses are taken only on the session URL's origin, and redirects are not
  followed. An attachment sent is a kept result of the token's own, read
  before anything connects. An IMAP account keeps one signed-in session for
  its calls (`mail/imap-pool.ts`, as the SSH pool does: opened only by a call
  that hands in the login, at most `IMAP_MAX_CONNECTIONS` per account, idled
  out, dropped when broken, when the address or login changes or when a
  raised time limit needs a longer socket timeout, never
  reopened by a timer); other than that it lists mailbox names without STATUS
  (counts only for `list_mailboxes`), logs out for at most 3 seconds, and
  keeps its call timings and the server's own [ALERT]/BYE lines in memory
  only (`mail/diagnostics.ts`, scrubbed, never on disk or in the request
  log). A server's refusal about rate is an Error with `pcpThrottle`
  (`lib/core/throttle-signal.ts`); an answer whose IMAP lines were marked
  `[THROTTLED]` (`noticeThrottle`) is kept and only slows the account's
  calls down (`slow`), also one that comes back after its time limit. A
  pooled session survives a throttled account's slow NOOP and idle gaps
  (`mail/limits.ts`), so its slow sign-in is not paid on every call. Nothing deletes mail for good: delete moves to the Trash. An
  assistant adds one only through `register_server` (kind `jmap` or `imap`),
  a permission request like any new server: the owner types the password or
  token in on PCP's page or connects it, the assistant never sees a value, and
  the JMAP address is looked at with no credential, public addresses only,
  no redirect followed. Only the owner changes an account. Add a test for
  each new `register_server` argument (`lib/core/register-rules.test.ts`,
  `register-server.test.ts`). A new mail tool goes in
  `mail/tools.ts`, for both protocols where they allow, with its arguments
  checked before anything connects, and is left out of a read-only account
  and refused there if called anyway.
- Calendar accounts (`lib/core/caldav/`) never read a secret either:
  `upstream.ts` hands in a `DavCredential` (Basic, a bearer header, or an
  OAuth bearer from `credential()`). The sign-in goes only to the typed origin,
  or over `https://` to a host under the typed host's own domain
  (`acceptedAddress`, for iCloud's `p<n>-caldav.icloud.com`), public addresses
  only there; `http://` only to the owner's own network. Redirects are
  followed only while finding the home, on the same origin. A change reads the
  object and writes it back with its ETag (`If-Match`; a new one
  `If-None-Match: *`), changing only what it was asked to, so another app's
  properties stay. Times are turned into instants by PCP (`zones.ts`), never
  through ical.js's global zone registry; what PCP writes names an IANA zone
  with a VTIMEZONE. The tools (`caldav/tools.ts`) are a fixed set, their
  arguments checked before anything connects, left out of a read-only account
  and refused there if called anyway; none takes WebDAV or raw iCalendar, and
  none adds attendees (the server would invite them). An assistant adds an
  account only through `register_server` (kind `caldav`), a permission request
  like a mail account's; only the owner changes one. Add a test for each new
  tool or argument (`caldav/accounts.test.ts`, against `fake-caldav.ts`).
- SSH servers (`lib/core/ssh/`) sign in with PCP's own key, never a
  password: an Ed25519 key made in PCP per server, a managed `ssh_key` secret
  decrypted only in `upstream.ts`, which hands the ssh module an
  `SshIdentity`; the owner puts its public half in `authorized_keys`. The
  host key is pinned the first time a key exchange finishes (after `ssh2`'s
  `handshake` event, never from `hostVerifier`, which runs before the
  signature is checked) in a check the owner started (`byOwner` on
  `syncServerTools`), and any other key is refused until the owner
  forgets it; a new address forgets it too. An assistant's call or the
  gateway's re-read never pins one and never connects to a server with
  none: it answers with a link to the server's page. The protocol is `ssh2`'s, pure
  JavaScript (its native parts stay out of `allowBuilds`), narrowed to the
  algorithms in `client.ts`; no child process, no `ssh` binary. One tool,
  `run_command` (`ssh/tools.ts`), its arguments checked before anything
  connects: `exec` only, never a terminal, an agent or a file transfer.
  SFTP is for storage folders only (`openSftp`, below), confined to the
  folder. Forwarding is open for exits and services only (`openChannel`, below):
  outbound direct-tcpip, never remote forwarding (`tcpip-forward`),
  streamlocal, the agent or X11. Only the owner adds or changes one; `register_server` has
  no kind for it. Its limits go in `ssh/limits.ts`, and a change to how a host
  is trusted, PCP signs in or a channel opens gets a test against the test
  server (`ssh/client.test.ts`).
- Stores (`lib/core/storage/`, kind `storage`, a `storage_root` row) are
  where assistants list, find, get, save, move and delete files: a storage
  folder on an SSH server PCP holds (backend `sftp`), or PCP's own store in
  its data folder (backend `local`, `<data>/storage/<server id>/`, one per
  vault, made by `ensureOwnStore` at setup and on a vault's first request,
  never removed). A storage folder the owner adds is `encrypted` unless
  they choose plain on its add form (`newStoreMode`); one from before
  stores stays plain until converted. Each is `plain` (the files as they are, for other apps
  too) or `encrypted`: opaque objects (`.pcp-store/<xx>/<random id>`) and
  an index in `storage_entry` (names, folders, sizes, times encrypted under
  the vault key as `storage_entry:<id>`; a name found by a keyed hash).
  `storage/crypt.ts` (pure) holds the keys and the format: the store key
  wrapped under the vault key (`storage_store:<id>`), a new random key per
  file write wrapped under it (`storage_object:<store>:<object>`), and the
  content sealed in 64 KiB AES-256-GCM chunks, nonce the index, the object
  id, index and last-chunk flag as associated data, so a range opens only
  its chunks and a change, swap, cut or extension is refused. A new format
  bumps the header's version and keeps reading the old one. Decryption
  happens only inside a request; an object is written under a part name,
  renamed, then pointed at in one transaction, and until then sits in
  `storage_pending`, swept by the next request that opens the store (and
  by the cleanup for the local store). Only the owner converts a store
  either way (`storage/convert.ts`, a batch per request, never a timer,
  each file removed only once its replacement is whole, every tool refused
  while `converting` is set); an encrypted store with files is not removed.
  PCP's own tools `list_folder`, `find_files`, `get_file`, `share_file`
  (only for a token with `shareFiles`), `save_file`,
  `make_folder`, `move` and `delete` take `store` (a short name; without
  it, PCP's own) and run that store's own tool through `gateway.ts
callResolved`, the same path, levels, tier gate and validator as
  execute_<tier>; the family stays the one implementation. The local store's
  size is `resourceLimits().storeBytes`. An export carries store rows, keys
  and the index, never a file. Storage folders' files travel over SFTP on
  the SSH server's pooled connection (`ssh/client.ts openSftp`): a pinned
  host only, opened with the key a request handed in (`upstream.ts
storageConnect`), never in the background, and SFTP for nothing else;
  the local store is the data folder (`storage/local.ts`, the same
  `RemoteFs`). Every path is confined by
  `storage/files.ts`: `..` refused before anything connects, the folder a
  name is in resolved by its real path on the server and refused unless it
  is the root's or inside it, the name itself never followed (a link is
  followed only to read or list through, and only into the root; delete
  and move act on the link). A write goes to `<name>.<random>.pcp-part`
  with exclusive create, gets the root's umask, and is renamed into place;
  a file there is replaced only with `overwrite`. SFTP writes as the login:
  `write_as` is what the owner wants, said on the page when it differs,
  never sudo or chown. Files leave as kept results (`get_file`, bounded by
  `resourceLimits().fileBytes`) and come in as the token's own
  (`save_file`'s `file`, read before anything connects). A read-only folder
  offers and runs the reading tools only; `delete` is Destructive. Only
  the owner adds one (on the SSH server's page) or changes it;
  `register_server` has no kind for it. The owner's Files pages
  (`/files`, every store with its mode and reach; `/files/<id>`, a store's
  file browser) go through the same confinement, and a preview goes out
  only as `storage/browse.ts` decides: an image (never SVG), a PDF, a sound
  or a video as itself only when its first bytes agree, text as plain text,
  anything else as a download. A folder of a store can have a level
  (#238, `storage/folder-levels.ts`, `folder_level`: per store, its path
  sealed under `folder_level:<id>` and found by a keyed hash, a token's own
  or for all tokens, the token's own winning; the nearest folder with one
  decides, NFC, case and all), set only by the owner (the store's file
  browser, the token's page, or their Always allow or Block on a request
  that asked because of one); an assistant never sets, proposes or is
  told of one. The stricter of it and the tool's level decides, in one
  place (`decideCallFolders`, from `gateway.ts` callResolved and
  forwardCall, a wrapper's `innerCall` and `permission-cover.ts`): a store
  tool's paths (a move's both ends, a move or delete with everything under
  them) and, for any tool, the kept files its arguments hand on, by their
  sealed `tool_result.origin` (a store and path, stamped by `get_file` and
  carried to what a call makes from them). Blocked refuses without saying
  whether anything is there; ask is a `call` request whose sealed
  `folder_ciphertext` names the store, folder and file to the owner only
  (`ownerOnly`), answered Allow once (a `FolderPass` for that call alone,
  only on the owner's own answer), Always allow or Block (the token's
  folder level, never the tool's), never Allow for, never by the AI agent.
  Underneath, the store checks the real path each name resolves to
  (`pathGuard` in `files.ts` and `encrypted.ts`), its names as the server
  lists them (`storedNames`: a server may ignore case, and REALPATH may
  answer the spelling it was given): a link never leads past
  a level, a listing or find never shows a blocked folder, and a find does
  not enter one that asks (`not_searched`); and `openResult` refuses a
  kept file whose folder no longer allows the use (`as`: "use" for a
  call's arguments, "read" for the readers, "owner" for the owner's own).
  The owner's Files pages are not limited. Limits go in
  `storage/limits.ts`, and a new tool, argument or way a path is resolved
  gets a test against the test server's SFTP (`storage/storage.test.ts`)
  or a temporary data folder (`storage/stores.test.ts`); a change to the
  format, a test in `storage/crypt.test.ts`.
- Exits (`lib/core/exits/`) let web_fetch (`exit`) and a new browser tab
  (`tabs` open with `exit`) go out from somewhere else than PCP's machine:
  an SSH server PCP holds (kind `ssh`), or a VPN container PCP started on one
  (kind `service`). An assistant names an exit, never a destination: every
  connection goes through `exits/dial.ts dial`, which looks the name up by
  DNS-over-HTTPS through the exit (`exits/doh.ts`: resolvers by IP, their
  certificates checked, answers cached per exit within bounds), checks
  every address from the exit's side (`exits/check.ts`: never its loopback,
  its own address, link-local or a cloud metadata address, whatever the
  levels; its private ranges only with the token's `private` line; never
  PCP's own) and opens a channel to the address it checked; a container's
  exit is a channel to the loopback port PCP published for it (on
  127.0.0.1 only, `parsePublish`), then CONNECT or SOCKS5
  (`exits/handshake.ts`) to that address, signed in with a random password
  PCP made for that instance (a managed `proxy_password` secret, decrypted
  only in `upstream.ts`, handed to the container over standard input). The SSH connection is pooled per server
  (`ssh/client.ts openChannel`), opened only with the key a request handed
  in (`upstream.ts openExit`, a pinned host only), idled out, and never
  reopened in the background: the browser's exit proxy dials keyless. A tab
  with an exit has its own context through its own proxy (`proxy.ts` with
  `connect`), signed in to nothing, saved nowhere, no downloads. Exits are
  vault rows (`exit`), the owner's alone to add, rename or remove (on the SSH
  server's page; a VPN exit is made by launching its service, never proposed
  by an assistant); a token's level for one is a `web_fetch_rule` of kind
  `exit` keyed by its id (own or for all tokens), blocked without one; an
  ask is an `exit_use` request showing the exit, its label and the request.
  The request log names the exit, never the site. Limits go in
  `exits/limits.ts`.
- Published pages (`lib/core/pages/`, `app/pages/`) are an assistant's
  scripts on PCP's own host: every file under `/pages/<id>/site/` goes out
  with `PAGE_CSP`, a sandbox that never has `allow-same-origin`, and PCP's
  page around it hands in only the visitor's location
  (`public/hosted-page/`). Anything new a page may do is added there, never
  by loosening the sandbox. The id is the credential, kept as a hash; hidden
  files are never published; only the owner removes a page.
- Services (`lib/core/services/`) run with the Docker or Podman the owner
  already has on an SSH server PCP holds, through the engine's command line
  over SSH `exec` only: PCP installs no engine, never touches a socket and
  starts no child process. Every command is built from checked fields (the
  patterns in `services/definition.ts`) and quoted by `services/shell.ts`,
  the one quoting helper, then run as `sh -c '<script>'`; never a shell
  string from anyone. Variable values come from the vault, decrypted only in
  `upstream.ts` (a `ServiceEnv`, beside the `ServiceHost` that runs commands
  with PCP's key, only on a pinned host), and reach the engine over standard
  input as an env file the same command deletes, never on a command line;
  they are scrubbed from logs and errors, and `inspect` reads only state,
  image (and its id) and labels. Images are pinned by digest; volumes are named volumes,
  never a host path. The owner (never an assistant, a `register_server`
  proposal or a linked repository's document) can have one built instead
  (`build`: a public GitHub repository, a 40-hex commit, a Containerfile
  path and context matched by patterns, build arguments as checked fields):
  `engine.ts buildScript` downloads the tarball at that commit over HTTPS
  with the host's curl or wget into a `mktemp -d` folder it removes, keeps
  the Containerfile and context inside the repository, builds with the
  engine and pins the image id (`localhost/pcp-<repo>@sha256:…`), which is
  never pulled; time and sizes in `services/limits.ts`. A container gets nothing beyond the engine's default
  but an exit's, which may get NET_ADMIN and /dev/net/tun only (`cap_add`
  and `devices`, allow-lists in `definition.ts`, checked again in
  `engine.ts`); a variable marked `plain` takes a value the owner types per
  instance (`service_spec.plain_values`, no secret). A service is published
  on the SSH server's 127.0.0.1 unless the owner opts into its network on
  the launch form, and PCP reaches it, calls and health checks alike,
  through the SSH connection (`reach` "tunnel": `services.ts serviceDial`,
  a direct-tcpip channel to a port it publishes, at the address it is bound
  to there, on a pinned host with the key a request handed in, built in
  `upstream.ts serviceTunnel`); a server it registered is never reached from
  PCP's machine instead. One launched before ("direct") moves over when it
  is updated or made again. What the owner asked last is
  `service_spec.intended_state`: `stop` (theirs or an assistant's) writes
  "stopped", start, restart, launch and remake "running"; only while it is
  "running" does a call to what it serves that finds its container stopped
  start it in that request (bounded, `START_ON_DEMAND_WAIT_MS`), try once
  more and say so, and does the reconcile pass (`reconcileServices`, only
  through `after()` from `/mcp` and the owner's pages, throttled, never a
  timer or a stored key) bring it back up. Only the owner
  launches, changes, updates or removes one, an assistant only proposing it; it gets `status`, `logs`, `start`, `stop`, `restart` at the
  owner's levels, and with a files folder in the definition (`files`: a
  volume of its own and a path in it) `put_file` and `get_file`, which copy
  a kept file in and out with the engine's own `cp` and a tar stream PCP
  builds and reads (`services/files.ts`), over standard input and output:
  no program in the container, the name confined to that folder before
  anything connects, a file replaced only with `overwrite` and a folder
  never, bounded by `resourceLimits().fileBytes`, and a file holding a
  value PCP handed the service never kept, and proposes one only through `register_server` (kind
  `service`, `services/proposals.ts`): a `service_change` request that shows
  everything it runs in full (image, ports and address, variables and their
  secrets by name, volumes, health, what it registers, the SSH server) and
  launches only that once the owner agrees; a new secret is typed in on
  PCP's page; never one that adds an exit or builds. It proposes an image
  update through the service's `update` tool (`services/updates.ts`): a
  `service_change` request showing the image it runs and the one it would
  (the newest of its source tag, or a digest it names in the same
  repository), both by digest, applied only to the definition as it was
  (`basis`); never for a built one. It proposes other ports, variables,
  secrets (stored ones, by name) and volumes for a service that runs through
  `change_service` (`services/changes.ts`): a `service_change` request that
  shows each now and after and is made by `upstream.ts changeService` alone,
  while its `basis` holds, which puts back what the service had when the
  change does not come up healthy; never the published address, the image,
  the health check, what it registers, an exit's service or a failed
  launch, nor what another service of the definition could not be made
  again with. The owner's "Check for a newer image"
  resolves the source's digest on their click only, never polled. Status is read only inside a request (page, `check_server`, a failing call), never
  polled; a saved secret remakes the services that take it through
  `after()`. A `publish_ports` host (and the launch form's port) may be
  left out: PCP picks a free port at launch (`engine.ts runPublished`:
  `ss` over `exec`, a random port below the ephemeral range published
  explicitly, picked again if the engine finds it taken), only on the SSH
  server's loopback, stored with `auto`, kept by a remake while free and
  picked again otherwise; a host port that was named and is taken is refused
  before anything is made, naming what holds it, never moved. A launch that
  fails takes back what it did: the
  container (also one `run` made but could not start) and only the volumes
  it made, `removeContainer` reporting what the engine would not remove, the
  container's first and last lines in the error, and keeps the service
  (`KeptFailedLaunch`): its definition and settings, no container, marked
  failed (`service_spec`'s sealed `failure`, `intended_state` stopped, so
  nothing starts it). Its page changes only its loopback host ports, plain
  values and the secrets bound to its variables and launches it again
  (`saveFailedService`, `relaunchService`: the same launch, on the same
  rows, no new approval); another image, ports, address, variable or SSH
  server is a fresh proposal. An assistant's calls to it answer `needs_owner`
  (link last, check_server next), a proposal's token and chosen levels wait
  with it and are given by the relaunch (`settleLaunch`), a remake that picks
  another port moves what it registered (`followPublishedPort`), and an
  exit's service is not kept. A failed remake of a service that ran marks it
  failed and says that Start makes it again. A variable marked `generated`
  gets a random value at launch, or when its definition gains it, before
  the next remake (`services/generated.ts`): a managed `generated` secret
  (`secrets.ts createGeneratedSecret`, named `generatedSecretName`, the
  service's own: kept by a remake, never one that exists by that name,
  bound for a gained variable only where a remake may follow), bound only where PCP bound it (`generatedEnv`),
  never a choice among the owner's secrets on any form or proposal
  (`env_secrets` naming one is refused), kept and bound to the failed
  service a launch that fails past the engine's first command keeps (a
  launch that fails before it, taken back with `takeBackGenerated`), removed with its service unless something
  still sends it, and kept as it is when the owner saves the service or
  the server it registered.
  Two variables marked `pcp` (`address`, `token`; `services/pcp-access.ts`)
  are for what runs in it to use PCP: an API token of the service's own,
  its value a managed `generated` secret nobody sees. It is a new token, so
  every way in runs `confirmOwner` before core gets a `pcpAccess` or
  `giveServiceAccess` is called; an assistant proposes the access
  (`change_service`'s `pcp_access`), never what the token reaches. Taking it
  away or removing the service revokes it, before the container is touched
  when taken away. A call at a service that lacks it says so
  (`voice/pcp-reach.ts`) instead of staying silent.
  A service's public address (`services/publication.ts`,
  `/services/<secret>/…`) is off until the owner turns it on, for that
  service alone; an assistant only proposes it (`change_service`'s
  `public_address`) and gets the address only in that request's answer
  (`get_service` says whether there is one). The secret in it is the
  credential and the key: what a request without the vault's key needs is
  sealed under it, true only while `basis` holds, and never stored where it
  opens otherwise. It leads to one port of the service and nothing else,
  never adds a secret of PCP's, never starts anything, and never logs the
  address. Every answer keeps `PAGE_CSP`, and cookies pass neither way:
  never loosen either. Never exported, never for an exit's service.
  A definition's `signin` (`services/signin.ts`) is PCP's own sign-in step:
  PCP calls its status tool by itself only while that tool's tier is Read;
  `/servers/<id>/sign-in`, the owner's page, starts a sign-in only on the
  owner's press (and once more by itself when it runs out, by the time
  left PCP worked out), calls its start tool (an https address only, its
  host shown; its `next` text shown as the service's words, one line,
  bounded, nothing hidden), then its finish tool with the code the owner pastes, from
  `upstream.ts finishServiceSignin`: never stored, in no request-log line
  or answer, scrubbed from errors; no token's levels apply to the page's
  calls. An assistant gets `connect_account` (Write; who is signed in only
  for a token with a tool of that server not blocked) and, when a call
  fails while the status says signed out, the same `needs_owner` reason
  `signin`, quoting the service only for an unshaped answer, with the
  page's link last and check_server on the next message. Limits go in
  `services/limits.ts`; a new command, tool or argument gets a test against
  the fake engine (`services/fake-docker.ts`, `services.test.ts`).
- Capabilities (`lib/core/capabilities/`): `read_image`, `edit_pdf` and
  `convert_document` (also a PDF's page to a picture, `to: "png"`) and
  `generate_image` (Write, spends money: held by the duplicate guard, its
  `store`/`folder` saving through the store's own `save_file`; its common
  item is an API endpoint, `CommonItem.kind`) and
  `describe_image` (Write: a picture's description, or the answer to a
  question about it, as text from a vision provider tried best first; no
  common item yet, so its setup answer names none) are
  PCP's own tools for every token; `view_image` (`view-image.ts`) is PCP's
  own Read tool beside them, not a capability: it shows a kept picture
  itself and calls no provider. The work is a
  provider's, a tool among the token's own found by words in its name,
  description or arguments (`providers.ts`, pure, never a vendor's name;
  the common item a server was launched from only ranks it), called how its
  schema says (a handle, base64, or a file step `put_file` → tool →
  `get_file`, found by its tools' shape, never their names: the service's
  own when a service with `files` registered the server, else the #92
  shape on the server itself; a service's own tools are never a provider). Every call goes through `gateway.ts forwardCall` (as
  run_code's): the token's own levels, the capability tool's own tier with
  a provider above it refused naming the entry that runs it, the one
  validator, `askCodeCall` where a level asks, paced, a request-log line
  each. With no provider the answer is `needs_owner` reason `setup`: a
  markdown link, last, to `/plugins/<capability>`, `noteOwnerAsked`, and the
  tool called again once the owner launched one; that page offers the
  capability's common items (add PCP's common items first if needed, then
  the import page at the common repository's head). A new capability is a
  row in `list.ts`, its operations in `providers.ts`, and a test against
  fake providers (`capabilities.test.ts`).
  What PCP can set up when the owner asks in a conversation is the
  catalogue (`catalogue.ts`, static: search never reads the common items
  from GitHub), set up or not as what the token reaches says, never the
  rest of the vault (`catalogue-state.ts`); search names what it has not
  got, a common item by the link to its page (never retyped into
  `register_server`), and an assistant never proposes an SSH server or an
  exit. A new entry gets a test in `catalogue.test.ts`.
- Search (`lib/core/search.ts`, pure) finds a tool by keywords with no
  provider: stems, a short synonym table, and for PCP's own tools what
  their description's lead says they are for (task phrases there, in a
  search's words). Embeddings (`lib/core/embeddings/`) are optional and the
  owner's: a provider chosen on Settings → Search (Voyage AI, an
  OpenAI-compatible address, or one of their API endpoints such as a
  text-embeddings-inference service), kept as the vault's `embeddings`
  setting, never a host setting. Only what the owner ticked leaves PCP,
  with the query: tools' names and descriptions, skills, memories
  (`itemsToEmbed`, nothing else of the vault: no server description, note,
  argument or secret); a provider elsewhere starts at tools only
  (`defaultEmbedded`). The secret is read in `upstream.ts
embeddingProvider`, which hands `embeddings/provider.ts` the header;
  Voyage AI at public addresses only, an address the owner typed never PCP's
  own, an endpoint by its own rules. Vectors are cached encrypted
  (`embedding_vector:<id>`) under a keyed hash of the provider and the text,
  rebuilt when either changes, embedded only inside a search's request
  within `embeddings/limits.ts` (never on a timer), removed by the cleanup
  once unused, in `wipeVault`, never exported. Any provider failure or
  timeout is keyword search, quietly; a name given exactly stays first.
- Long tool answers and files are kept only through
  `lib/core/tool-results.ts`: text or bytes, encrypted with
  `tool_result:<id>`, readable by the token whose call produced them, gone
  after a day, never logged and never exported. A handle (`{"$result": id}`)
  in a call's arguments is replaced only in `upstream.ts`, `endpoints.ts`,
  `mail/accounts.ts`, `storage/roots.ts`, `services/services.ts` and
  `browser/call.ts`
  (`lib/core/result-handles.ts`), with the token's own
  results, before anything is sent; a waiting request stores the handle,
  never the content. A part `keep` names (`answers.ts` `Handles`) comes
  back as a handle only, on every path (execute_<tier>, `pcp.call`, a call
  the owner allowed once and its `check_permission`): no `preview`, never
  its value or a `resource_link`, left out with a note when it cannot be
  kept, an answer with no JSON kept whole, `[kept: <path>]` in the text
  beside the JSON, and out of sight in an error's JSON (one that is not
  JSON shows as it came). Its result is `pass_only`: only a tool's arguments
  (`resultOpener`), a secret's value on the owner's yes (`secrets.ts
readSecretValueFromResult`, #174) and the owner's page open it; every reader (read_result,
  the resource, `pcp.read`/`image`/`frames`, view_image, links, a
  capability's input, the browser's `upload_file`) refuses it with code `pass_only`, and a new reader
  calls `refusePassOnly`. A tool that echoes it is masked (#158,
  `kept-masks.ts`): the call it was handed to (`permissions.ts runCall`
  and `runCodeCall`, `passOnlyTracker`) shows it as `[kept: <id>]` in what
  it shows and its errors (message and stack), after keep made its handles
  from the answer as it came, and for the result's life every answer to the
  token does too (the gateway's `mask` hook, failing closed and checking a
  changed structured answer against the tool's output again,
  `runCodeCall`, `pcp.read`, the resource), found by keyed hashes and a
  keyed rolling fingerprint (`value-masks.ts`, as `maskTyped`), the values
  opened from the token's rows inside a request and only their hashes held
  in memory, never stored; at least `MIN_KEPT_MASK_CHARS`, every live one
  up to what a token can hold, and only a value that looks like a credential
  (`value-masks.ts looksLikeCredential`, #206: not a common word, a short
  phrase, a host name or a short number), case-insensitive and normalised
  as `maskTyped` (whose typed secrets keep masking whatever they look
  like). The masking reaches what a program reads too, so an answer that
  shows one starts with `maskedNotice`, and a Write or Destructive call
  whose arguments hold `[kept: …]` or `[secret: …]` text is refused before
  anything runs or asks (`masked-placeholders.ts`, in `checkCallArguments`
  and for PCP's own tools `withoutPlaceholders`): a handle passes, the
  placeholder is never written back. The one exception (#208): where every
  placeholder is a `[kept: <id>]` for a live result of the calling token
  (execute, `pcp.call`, a wrapper's call outside an owner-approved run;
  never a store or PCP's own tools), the call is a `call` request with
  `restoreKept`, the placeholders stored as they are, its page naming each
  result (never its value), allowed once only, and on the yes
  `executeCall` puts the values back through the request's own opener
  (`result-handles.ts restoreKeptPlaceholders`), or runs nothing once one
  expired. A new way an answer reaches an
  assistant goes through `maskKeptResult`. `save_file` of one marks the file in an
  encrypted store's index (`storage_entry.pass_only` and its sealed meta,
  either one counting), so `get_file` answers a pass-only handle again and
  `share_file` and a conversion to plain refuse it; a plain folder refuses
  it. File links (`lib/core/file-links.ts`, only for a token
  with `shareFiles`) move one kept file to or from the assistant's own
  computer: the link's secret is the credential for that file alone, stored
  only as its hash, the file encrypted under a key derived from it (an
  upload's key also wrapped under the vault's, so it becomes a kept result
  only when the token uses its handle); an hour, a few downloads or one
  upload, its token live, every use in the request log, never exported, and
  pruned by the cleanup. A store's file goes out by a public link
  (`lib/core/store-links.ts`, `share_file`, a store tool at the owner's
  levels, same option): a `file_link` of kind `store` that holds that one
  file's key wrapped under the link's key (`file_link_file_key:<id>`),
  never the store key; a file of PCP's own store, encrypted, is read in
  place with that key alone (`openSealedObject`) and the link ends when the
  index no longer names its object; any other store's file is copied when
  shared, sealed the same way, into `<data>/file-links/` (a public request
  holds no SSH key). Ranges are served, counted against `max_downloads`
  times the file; at most a week (`storage/limits.ts`); the cleanup removes
  copies no link names. Upload links (`lib/core/upload-links.ts`, same
  option) are the one link for the owner: `create_upload_link` hands the
  assistant `/upload/<secret>` (a page outside the dashboard, no session,
  the link alone its credential) to give the owner as a markdown link, and
  `check_upload` waits for what arrived; it takes a few files for an hour,
  then a quarter of an hour from the first or until Done, each file a
  `file_link` slot made with it (result id and wrapped key up front), so it
  too becomes a kept result only when the token uses its handle. Made with
  a `store` and `folder` (also `receive_file`; a store whose save_file is
  not blocked for the token, shown on the page), each file is saved there
  too by the next request that holds the vault's key
  (`lib/core/store-uploads.ts`: check_upload, or `after()` from `/mcp` and
  the owner's pages; never a timer, never over a file there), its folder
  and path encrypted (`file_link_store_path:<id>`). Kept results stay rows
  for a day: a file kept for good is `save_file`'s, into a store. The one
  other way a kept result goes over HTTP is to the owner's own page, while
  a call that names it waits for them (`lib/core/permission-files.ts`,
  `permissions.ts openRequestFile`): only a result that waiting request's
  arguments name, of its own token, PDF and images as themselves when their
  bytes agree, text (HTML and SVG too) as plain text, the rest as a
  download, sandboxed and nosniff. Nothing else serves a kept result over
  HTTP.
- Notifications between assistants (`lib/core/notifications.ts`:
  `create_notification`, `wait_for_notification`, `notify`) are in memory
  only, bounded per token, never stored, logged or exported. The id is the
  credential, within its vault; it is triggered once and its message stays
  for its day, so a wait can be made again. A message is another assistant's
  note, never framed as the owner's, and reaches no one without the id.
- The request log (`lib/core/request-log.ts`) is a token's calls by name:
  tool, server, upstream tool, time, outcome, the permission request an
  ask made, whether it was a repeat the assistant confirmed (`rerun`, never
  its reason), and for a secret the browser typed, its name and the origin.
  Never arguments, results, other sites or a secret's value. A line's names
  are sealed under the vault's key with the line as associated data (#96),
  so a new line is written only with the key (a link's use, which holds
  none, logs PCP's own name for it, `appendKeylessLog`); the Log page
  (`lib/core/activity.ts`) opens only the vault's own lines. A new way a call
  can ask the owner calls `noteOwnerAsked`. The cleanup
  (`lib/core/cleanup/`) deletes rows and log days by their dates, needs no
  credential and reads nothing it deletes; its schedule is refused if it
  leaves more than a day between runs. Anything new that PCP keeps only for
  a while is removed by a part there, with a test.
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
  executions from the owner's page. The lookup and the record are one
  transaction. `call_record` keeps only an HMAC of the arguments and one of
  the server and tool under the vault key (`crypto.ts keyedHash`,
  `recordedTool`) and a short answer encrypted, never a
  kept result; it is never exported and is pruned by the cleanup. A new
  way to call a tool goes through it, with a test. Whether it watches one
  of PCP's own tools is a property of the tool, declared at its
  registration (`tools/guard.ts`: `never`, or `reads` by the arguments),
  not a list in the gateway; the owner's per-tool window takes them as
  the server `pcp`.
- `lib/core/openapi` never fetches a remote `$ref`, never follows a redirect
  on a call, and never lets an argument set a header or leave the base URL.
  A schema is untrusted input: new limits go in `openapi/limits.ts`.
  An MCP server's requests follow a redirect within its origin only, the
  SDK's rule (`redirect: "manual"`, which `checkedFetch` honours): never set
  the transport's `redirectPolicy` to `follow`.
  The size of a schema is the owner's limit (`resourceLimits().specBytes`,
  Settings → Resources), never a constant; YAML is read by js-yaml in a worker
  thread (`prepareSpecText`, `openapi/yaml-worker.cjs`) and kept as JSON text
  for the parse, and a stored schema or a request's arguments are compressed
  from 64 KB (`spec-rows.ts`, `sealed-args.ts`; old rows still open).
- Web fetch (`lib/core/fetch/`, `lib/core/web-fetch.ts`) reaches public
  addresses, and private ones only where the owner allowed them for the
  token (a `private` line in `web_fetch_rule`, never an assistant's to set
  or ask for), never PCP's own address (`isOwnAddress`), never reads a secret, never sends a header PCP owns
  or one that carries a credential, and never follows a redirect to another
  site: that site gets its own decision. A site the token has no line for
  gets one of its own on first sight, so the owner sees every site it tried.
  Those lines (`met-sites.ts`) make room by themselves, the longest unused
  first, and are cleared by the owner or a `met_sites_clear` request
  (`clear_sites`); a line that decides anything never is, and no count of
  lines ever refuses a site.
  Its limits go in `fetch/limits.ts`. Sites stay out of the request log.
  A site that answers `cf-mitigated: challenge` is read again through the
  vault's browser (`browser/solve.ts`): GET only, in a context of its own that
  starts from none of the vault's sign-ins and is saved nowhere, the same site
  only, the token's lines deciding as before. The sign-ins (`browser_profile`)
  are never used for a web_fetch.
- run_<tier> (`lib/core/code/`, run_code before #113) runs an assistant's program in QuickJS
  compiled to WebAssembly, a fresh instance per run, never in Node itself
  (not `vm`, not Node's permission model, not Pyodide in Node: none of
  those is a boundary). Each run computes in a worker thread of its own
  (`code/quickjs-worker.cjs`), never in PCP's main thread, where a busy
  program would hold up every other request; the thread is no boundary. The program's only way out is the bridge
  (`code/run.ts`), and the bridge's only way to a tool is the gateway's
  `resolveCall` and `runCodeCall`: the token's own tools at its own levels,
  an "ask" tool stopping the run with the usual permission request, every
  call in the request log, files as handles (read as base64 only when the
  program asks, whole or a part: `pcp.read(handle, { offset, length })`).
  Listing (`pcp.tools`) shows what `list_tools` would. No credential, network, file
  or timer ever reaches the program, and nothing but strings crosses into
  it (a wrapper's program gets its arguments the same way, as text). Waits
  (`pcp.sleep`, `pcp.withTimeout`) happen only in PCP's bridge, as timers
  of the bridge's that the program holds no handle to, capped in
  `code/limits.ts` and counted against the run's wall clock. Its
  memory is capped by the `WebAssembly.Memory` maximum (QuickJS's
  own limit counts nothing in these builds). The sandbox container
  (`code/sandbox.ts`, `sandbox/`, `docker-compose.sandbox.yaml`) is a second
  executor behind the same bridge: PCP only listens on its socket, and only
  when `PCP_SANDBOX_SOCKET` is set; it never touches the Docker socket. The
  container keeps no network, a read-only root and no capabilities but
  SETUID/SETGID, programs run as their own user out of reach of PCP's
  socket, and everything of theirs is killed and removed after each run
  (`scripts/sandbox.test.ts` pins the compose file). New limits go in
  `code/limits.ts`, and a new bridge operation gets a test.
- Limits on the machine's memory, processors and disk (a program's memory,
  programs at once, the largest file, kept results per token, PCP's own
  store, the largest API schema) are not
  constants: they are `resourceLimits()` (`lib/core/resources/`), picked
  from the machine unless the owner set them on Settings → Resources, and
  never past what `checkResourceConfig` lets the machine spare. A new one
  goes there, with a default from the machine and a bound. What PCP keeps
  for a while is removed by the cleanup (`lib/core/cleanup/`), which also
  gives the disk back (`cleanup/space.ts`); anything new PCP keeps on disk
  is removed there too.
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
  `/text`, no template), through the browser's own gate below. A binding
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
- The browser (`lib/core/browser/`) runs Chromium for the vault and keeps
  no sign-in on disk in the clear: its sign-ins are the vault's
  `browser_profile`, encrypted, saved only by a save a request started with
  its key (one the request stopped waiting for finishes within
  `PROFILE_SAVE_TIMEOUT_MS`, then lets the key go; never a timer's). They
  come from the browser's use or from the owner's import on the Browser page
  (`sign-in-import.ts`: storage state or a cookie export, checked as
  Chromium takes a cookie, PCP's own site left out, merged per site as
  previewed, with the browser closed); never a tool. The one exception is
  the persistent profile (#205, `persistent.ts`): the sites the owner lists
  on the Browser page (only there: no tool, argument or linked repository
  sets them; `persistent-sites.ts`, a host or its subdomains by
  `siteCovers`'s rule) open in Chromium's own default context, a real
  profile (`launchPersistentContext`, one Chromium, the same gate,
  address checks and downloads policy). While the browser runs, that
  profile is plaintext in a folder of kind `profile` (`scratch.ts`, mode 0700) under a folder in memory (`memoryBase`: a tmpfs, the container's
  `/tmp` or `/dev/shm`; none on a Mac, and then there is no persistent
  profile), removed when it closes and by the cleanup after a crash. At
  rest it is `browser_persistent_profile`: the sites and the folder as an
  archive (`profile-archive.ts`: caches, history and sessions left out, the
  cookie jar beside it, bounded by `MAX_PERSISTENT_PROFILE_BYTES`), each
  sealed under the vault key with the vault id, saved only as the snapshot
  is (`saveVaultProfile`), with Chromium's processes stopped while the
  folder is read; in `wipeVault`, never exported. The address PCP opens in
  a tab (navigate, tabs open, the owner's Open) decides its context
  (`placeTab`, which moves the tab as a reset does); what a page does
  itself stays in its tab's; an exit's tab never uses it. The idle close
  never closes a browser whose persistent profile has unsaved changes
  (`closeIfIdle`): the next request with the key saves and closes it
  (`settleIdleBrowser`, `after()` from `/mcp` and the owner's pages). A
  close without a key (PCP stopping, a crash) loses what changed since the
  last save. Its languages are Chromium's own switches (`--lang`,
  `--accept-lang`, and `LANG` where the owner chose one), never
  Playwright's `locale`, and its time zone the contexts' `timezoneId`:
  the owner's on the Browser page (`region.ts`), else the host's. Every connection goes
  through its proxy (`proxy.ts`), which checks the address it dials as web
  fetch does, and every page a tab's main frame opens passes the gate in
  `runtime.ts`: the driving token's web fetch site lines, a site the owner
  allowed for that tab, or the owner's own control; PCP's own site never. A
  proxy knows the context, not the tab, so every context has its own and
  reaches private addresses only while every tab in it may
  (`recomputePrivate`): the snapshot context never, the private context
  (`placementOf`; sign-ins shared by `shared-sign-ins.ts`) for the tabs that
  may, an exit's and web_fetch's one of each. A new context gets its proxy
  from `contextProxy` and a test in `private-reach.test.ts`. Service
  workers are refused at that gate, not by a browser option. No tool
  reads or sets cookies or storage directly. JavaScript runs only through
  `evaluate` (`browser/evaluate.ts`): Destructive, asked of the owner per
  site with the whole script shown (`script_use`, with `noteOwnerAsked`;
  Run it once, or a level for the site kept as a `web_fetch_rule` of kind
  `script`, `browser-scripts.ts`), refused in a document PCP typed a
  secret into or that shows one, as `type` refuses a secret in a document a
  script ran in (`browser/traces.ts`: by the main frame's loader id, a window
  and its opener sharing one record until a reset), and while it runs the tab reaches its own site's registrable
  domain (`scriptReaches` in `browser-scripts.ts`: any host of the same
  eTLD+1 by the public suffix list, never an IP address, localhost, a
  public suffix or PCP's own address) and the extra hosts the owner allowed
  for that site, and nothing else (its DevTools session fails every request
  elsewhere, the gate keeps its main frame and popups at the site itself,
  and the proxies hold new connections elsewhere until it is done, then
  refuse the ones it reached for; the address checks of web fetch and the
  proxy still apply to every host it may reach, and the answer names what
  was refused by site only). The extra hosts are `web_fetch_rule` rows of
  kind `script_reach` (one per token, site and host, sealed like a
  script's), written only by the owner's yes to a `script_use` request: an
  assistant names hosts in `evaluate`'s `reach` (names only, at most ten,
  never an IP address), and a host nothing allows yet makes the call ask,
  even where scripts are allowed, showing the owner each host as a box;
  Run it once lets that run reach the ticked ones, Allow scripts at this
  site keeps them, and nothing the answer carries adds a host the request
  did not show. Add a test for each new way a script can reach a host; its result is
  masked and a long one kept as a result. The logs (`console_log`,
  `network_log`, `browser/devtools.ts`) are DevTools events only, never
  page script; the page's own console calls only from the first
  `console_log` on a tab (Runtime is a domain pages can detect); headers
  that carry a credential are dropped, token-like values in addresses
  masked, and bodies kept as results only when asked for, never a request
  body from a page PCP typed a secret into. A point (`x`, `y` on `click`,
  `scroll`, `drag`) is viewport CSS pixels, sent as DevTools mouse events
  through `input.ts` as the owner's input is. Files cross only
  as the token's kept results, never a path on the machine: Chromium refuses
  every download but while `download` waits for one (`downloads.ts`, on a
  DevTools session of PCP's own), which takes the first from its tab or a
  popup of it (known by its opener even once closed, never through another
  token's tab) at an address the tab may open, or a PDF or picture one of
  them is shown whose first bytes agree, held at the gate, read in chunks
  and handed back to the page within `MAX_HELD_DOCUMENT_BYTES` (never an
  aborted load), cancels every other and one past the largest file, and
  reads and removes the file before answering; every window a page opens
  is named in its tab's next answer (the newest `MAX_WINDOW_NOTES`),
  closed or refused ones too, a refused one by its site only;
  `upload_file` reads kept results as bytes, and no file chooser ever opens
  a window. A
  refusal that names a site is a tool error, never a thrown `PcpError` (the
  request log keeps those). The owner's input enters through the DevTools
  protocol with each event's own time (`input.ts`), never as page script.
  In the container image Chromium runs with windows on a virtual display PCP
  starts itself (`display.ts`: Xvfb, its own cookie, stopped with the last
  browser), with the host's GPU when it has a render node PCP may use and
  in software otherwise; never in the desktop app, which starts no child
  process: there Chromium has a window of its own kept off the screen,
  its pages opened in the background (`launch.ts`). A
  tool that needs the owner throws `OwnerNeeded`, which `runCall` turns into
  a permission request (`browse`, `browser_handover`, `script_use`,
  `tab_pace`); a site is asked
  about only for the address in the call's arguments, so a call the owner
  allowed opens it without a second ask. `navigate` waits for a check that
  passes on its own; one that does not is the owner's, through `hand_over`,
  and nothing asks them by itself. A call waits its turn per tab and
  within its own time (`timeout_ms`, `clock.ts`): past it, a `timeout` tool
  error naming the step; a lane too full for it, `browser_busy` with
  `retryAfterMs`. Tabs that are done with (idle past a TTL, or their run
  ended) are closed by the next browser call inside its request
  (`sweep.ts`), never by a timer. What the tree cannot read (empty iframes,
  closed shadow roots, canvases, `unseen.ts`) is found through Playwright
  and DevTools in PCP's own world, never page script. Pages read for web_fetch are not tabs. The
  limits go in `browser/limits.ts`; the Dockerfile's Chromium is the version
  `patchright-core` drives (`scripts/docker.test.ts`). Chromium is installed
  only by the owner's click (`browser/install.ts`), only from the addresses
  Playwright pins for that version, in PCP's process: never with a child
  process, which the desktop app's fuses forbid.
- A secret goes into a page (`lib/core/browser-secrets.ts`) only as the
  browser's `type` text `{"$secret": name}` (from an assistant's call,
  run_code or a wrapper's binding), never in another tool or argument, and
  only through `upstream.ts callBrowser`, which hands the browser a typer,
  never a value. `"part": "username"` types the login name the owner keeps
  with it instead (`secrets.ts readTypedLogin`), through the same gate,
  refused anywhere but the browser and not held, since the assistant may
  read it; a once allowance is one sign-in, both parts in the same tab
  within `SECRET_SIGN_IN_WINDOW_MS`, never more. The browser asks for it only at the moment of typing, for
  an input or textarea whose frame is the page's own origin; the typer lets
  it through only where the token has an allowance for that secret at that
  origin (once, an hour, or always while the origin is one of the secret's
  `SecretBrowserOrigin` sites), or else asks the owner (`secret_use`, with
  `noteOwnerAsked`), whose answer never changes a tool's level; an API
  endpoint's use of the secret never counts. A site may stand for its
  subdomains (`include_subdomains`): only within its own registrable
  domain by the public suffix list (`tldts`, `siteCovers`), never for an IP
  address, localhost or a public suffix, never across domains. It is typed
  with CDP `Input.insertText` once the field has the focus (in its frame,
  each frame around it and each shadow root around it). While a field holds
  it, as typed or as the page reformatted it (`browser/held.ts`, keyed
  hashes of the value and of its normalised form, white space and
  separators out and upper case, never the value), every answer shows it as
  `[secret: name]` and `screenshot` and `print_pdf` are refused (also while
  any frame's text shows a secret typed into one of the token's tabs, as
  `maskTyped` finds it: `held.ts typedShown`); a password field's value
  never shows, its snapshot `- text:` child included. For the life of the
  tab, every answer to the token masks each secret typed into any of its
  tabs wherever the text has it once normalised (`maskTyped`: a keyed
  rolling fingerprint, then an HMAC), whatever document the tab shows now.
  The value is scrubbed from answers and errors, and the request log has
  the secret's name and origin, never the value.
  `request_secret`, PCP's own tool (the browser's is its alias for one
  release), asks the owner to type a new one on PCP's page (with its login
  name, `username`), or to have PCP make a password or a token there
  (`generate`, its `format` `password`, `alphanumeric`, `hex` or
  `base64url`: `generate-password.ts`, a CSPRNG, in `decidePermission`,
  stored at once and never handed back; the owner reveals it under
  Secrets), or to take a value the token kept (`value_from`, #174:
  `{"$result": id}`, one of the requesting token's own results, pass-only
  too; never with `generate`, never for `totp`; `secret-from-result.ts`),
  and never writes over a name PCP holds. The request stores the handle's id,
  its source tool and length, never the value; the page shows where it came
  from and that the assistant never saw it, and the value is read only by
  `secrets.ts readSecretValueFromResult` (UTF-8 text, no hidden characters,
  within the secret length limit) in `decidePermission`, after the owner's
  yes, as a tool's arguments are by `resultOpener` and never through
  `refusePassOnly` (which stops the readers): a result that expired by then
  writes nothing and the outcome says so, and a typed value or recipe beside
  it is refused. `rotate_secret` takes it the same way. Its page keeps the
  sites out of a password manager's reach (boxes outside the login form,
  `data-1p-ignore`). An assistant changes a secret's sites only by
  proposing it (`change_secret_scope`, below; `update_secret_sites` is its
  alias for one release): the page shows the sites now, each change and
  lookalikes flagged unticked (`lookalike-sites.ts`), and makes only what
  the owner ticked. A secret with no site that is not anywhere, typed other
  than through a wrapper's place for it, asks every time (`outOfScope`:
  Once, or Always at this site, which adds the site; never an allowance
  for a while), as an anywhere one asks.
  Allowances are not exported; origins are, with their flag.
  `navigate`, `snapshot` and `tabs` open name the owner's secrets bound to
  the page's origin (`browser/sign-in-hint.ts`, louder at a password
  field) with the login name, note and TOTP companion the owner gave each
  (`secret.login_name` and `note`, encrypted under `secret:<id>:login` and
  `:note`, opened only in `secrets.ts`); never a value, and naming one
  grants nothing: typing it is still the gate above. Add a test for each
  new way in.
- A secret's scope (`lib/core/secret-scope.ts`, #162) is where it may be
  used: `secret_scope` rows (servers, endpoints, mail and calendar
  accounts, services, wrappers), whatever uses it now (the Google sign-in
  and the owner's settings too, which have no row; always in scope
  while it does), its sites, or `scope_anywhere`. Only the owner's pages
  widen it: the Secrets page's Scope, their own pick of a secret on a
  server's page (the use is the grant), or their yes to a proposal whose
  page showed one "also allows <secret> for <consumer>" per secret and
  consumer ticked, a wrapper's siblings included (`secret-scope-asks.ts`,
  `decidePermission`'s `alsoAllow`, then `keepAllowed`, which keeps only
  those); a linked repository's item the same way on its review
  (`repos/apply.ts resolveItem`'s `alsoAllows`, `applyItem`'s
  `alsoAllow`), and never by a change that applies by itself. It is checked in one place, `resolveSecretRef` with
  the use's `consumer` (`check` refuses naming `change_secret_scope`, `ask`
  is a proposal's, `granted` the owner's yes); a secret from before is
  worked out from its uses by the first request with the key
  (`ensureSecretScopes`; null reads as anywhere). run_<tier> programs get
  no secret: a wrapper's bindings are the way, through its place in the
  scope. An assistant proposes changes only through `edit_secret`,
  `rotate_secret`, `change_secret_scope` (Write) and `delete_secret`
  (Destructive), each a `secret_change` request (`secret-changes.ts`) that
  always asks, shows the secret before and after and what uses it, and
  writes only that while its `basis` holds (a new request once it moved);
  never a value to the assistant, never a managed kind. A rotation's value
  is typed on PCP's page or made there from a recipe, written through
  `updateSecret` (which clears the credential alerts of every use), and
  remakes the services that take it; a deletion waits until no blocking
  use remains, which the owner changes on its own page. Add a test for
  each new field an assistant can set and each new consumer
  (`secret-changes.test.ts`, `secret-scope.test.ts`).
- The Google sign-in (`lib/core/google/`, the owner's page `/servers/google`,
  kaperkunde/pcp#179) is one `oauth_account` row (provider `google`) the
  owner makes with their own Google client: its sealed `meta`
  (`oauth_account:<id>`: client ID, products chosen, scopes granted, email),
  its client secret one of their text secrets (`resolveSecretRef` with the
  `google_account` use, the owner's pick on the page being the grant, and
  `secretUses` naming the account as a consumer), its tokens a managed
  secret. Only the owner connects, changes, disconnects or removes it
  (Server Actions in `lib/actions/google.ts`): no tool, no `register_server`
  argument and no linked repository's document makes or changes one. The
  tokens are read, renewed (one renewal at a time, a token newer than
  `GOOGLE_FRESH_MS` not renewed again for a refusal) and sent only in
  `upstream.ts` (`googleAccessToken`, `exchangeGoogleCode`,
  `revokeGoogleSignIn`, `credential()`); the sign-in sends no `resource`
  and asks for `access_type=offline`, `prompt=consent`,
  `include_granted_scopes` and PKCE S256, only what the chosen products lack
  once connected. Each chosen product Google granted is an MCP server of
  `authType` `google` bound to the account (`mcp_server.account_id`), its
  `oauthConnectedAt` following the account's state (so `needsConnecting`
  and `connectResult` work as for any server, linking to `/servers/google`);
  the products and their scopes are the one static table `google/products.ts`,
  and every address PCP reaches is `google/endpoints.ts` (public addresses
  only). A refused refresh token (`invalid_grant`) marks the account
  `needs_reconnect`, deletes its tokens and makes the servers read as not
  connected; a refused client (`invalid_client`) keeps the tokens and asks the
  owner to check it; a 429 is a `pcpThrottle` for the gate. Tools keep the normal
  levels (nothing is allowed by connecting). Google's servers ask per call
  (form elicitation, `approval_choice`): PCP declares form elicitation for
  them only (revision 2026-07-28 where a server offers it, negotiated:
  People's is still a 2025 one) and answers `ALLOW_ONCE`
  for a call that passed the owner's levels (`google/approval.ts`), never an
  ALWAYS, and declines any other form, telling the assistant so in Google's
  words as untrusted text. The account is in the export
  (`oauthAccounts`), in `wipeVault`, and its flows in flight are pruned with
  `oauth_state`. Add a test for each new product, scope or way a call gets
  its token (`google/google.test.ts`).
- PCP's own authorization server (`lib/core/oauth-server/`), for apps that
  sign in to `/mcp` with a URL alone (claude.ai's connectors, ChatGPT), is
  PCP's and never a relay's: whoever issues the tokens could mint one for
  itself. Every code, access token and refresh token wraps the vault key in
  a grant of its own and is stored as a hash, like an API token; the first
  is made only from the owner's session after `confirmOwner`, on PCP's page
  (`app/oauth/authorize/`), and what it makes is an API token
  (`oauth_client_id` set, empty grant), so everything keyed on tokens works
  unchanged. PKCE is S256 and required, redirect URIs match exactly, codes
  and refresh tokens work once (a second use ends the token's sign-ins), and
  nothing goes back to a client before its redirect URI checked out. A
  client's metadata document is read only for a signed-in owner, from public
  addresses, with no redirect. Anything that revokes or deletes a token ends
  its sign-ins through `endOAuthSignIns`, whose grants would otherwise
  outlive the token row. A new grant type, client kind or endpoint gets a
  test in `oauth-server.test.ts`.
- A tool with no level asks, but for `background_work` on the owner's phone,
  which starts at allowed (`constants.ts defaultToolAccess`); whatever writes
  an "ask" stores it where the tool starts at another level. A tool that does
  nothing but make a request of its own for the owner (`proposal-tools.ts`: a
  service's `update`) is not asked about first at "ask", so they answer once;
  never one that changes anything before that answer.
- A level can be a token's own or for all tokens (tools in
  `vault_tool_access`, web fetch in `web_fetch_rule` with scope `all`), and
  the token's own always wins. An owner's answer to a request writes the
  token's own level. "Allow for" (`lib/core/allowances.ts`) is not a level:
  it is read only where the levels come out at "ask", lifts that to allowed
  until it ends, never lifts a block, and is not exported. An answer that
  leaves a standing rule (Always allow, Allow for, a site's, an exit's,
  scripts at a site, a secret at a site) then settles the token's other
  waiting requests the levels as they stand no longer ask about
  (`decidePermission` → `settleCovered`, checked by `permission-cover.ts`
  with the gateway's own reads, never by name; never `restoreKept`, a
  hand-over or a proposal; at most `MAX_SETTLED_WITH`), each claimed and run
  as allow-once runs it, its outcome naming the answer (#211), but never as a
  call the owner read (`ownerAllowed: false`): a browser site still asks, and
  a wrapper's run is not an approved one.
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
  goes into a group, where it would hide a block for all tokens. The owner's
  phone is in none. Add a test for each new level or
  switch (`token-groups.test.ts`), and show it in the proposal's
  `difference` (`token-group-changes.test.ts`).
- The owner's AI agent (`lib/core/agent/`, #237, Settings → AI agent) is a
  model of the owner's through any OpenAI-compatible chat-completions API
  (presets in `agent/config.ts`; never a vendor's sign-in: Anthropic's takes
  a Console API key, never a subscription's `claude setup-token`), kept as
  the vault's sealed `aiAgent` setting. Its key is a text secret read only
  in `upstream.ts aiAgentProvider`, sent as a bearer header to that address
  (a preset's public addresses, a custom one never PCP's own); its failures
  are PCP's own words (`AgentError`), never the provider's text. It reviews
  every waiting permission request (`agent/review.ts`): the request's text
  as untrusted data inside tags named with a random value per review
  (`newFences`, `fenced`, which spells out any tag-like text inside first),
  masked with `maskKeptText`, at most `maxSteps` turns and `timeoutMs`,
  never a forced `tool_choice` or a temperature; at most
  `AGENT_REVIEWS_PER_TOKEN_HOUR` reviews of a token's requests an hour and
  `AGENT_REVIEWS_AT_ONCE` of a vault at once, one past either kept as failed
  (`limit`, `attempts` 0) for the owner to decide; its review sealed in
  `permission_review` (`permission_review:<request id>`, with the request's
  `args_hash` as its revision, stale once that moves), shown on the
  request's page only, never to an assistant. It runs only through
  `after()`/`afterAnswer` from `/mcp` and the owner's pages
  (`agent/trigger.ts`), never a timer. Its tools are the Read tools the
  owner ticked (and `web_search`), only those the asking token reaches and
  is not blocked from, groups included (`agent/tools.ts tokenReach`), each
  checked Read and in reach again at its call, no handles or placeholders,
  logged as `ai_agent` lines. It sees the list of what it could be given
  (`agent/catalogue.ts`, the token's reach only) and asks for more only
  through `pcp_request_tools` (#251), which grants nothing: the request's
  page offers the ask unticked and only the owner's save there
  (`agent/grant.ts`) adds a tool, then it reviews again; a review that
  asked never approves, nor one of a request longer than it reads
  (`requestCut`). The owner's instructions per tool (#252,
  `agent/tool-rules.ts`, sealed under `agent_tool_rule:<id>`, written only
  from the owner's pages) go into every review of the tool's calls as the
  owner's, outside the fences; instructions a review suggests
  (`submit_review`'s `instructions`, a call's only) are shown on the
  request's page to edit and are saved, with Agent approves for the token
  if the owner presses that (`agent/request-rule.ts`), only by their save.
  The same rule turns the agent's reviews of a tool off (#254, `review`
  false): `runReview`, the catch-up and `agentCovers` all leave such a
  call alone, so a review under way approves nothing once it is off. Off
  is one press of the owner's on the request's page, there while a review
  runs, which a review may suggest (`stop_reviewing`, shown, never
  applied); on is only the owner's press, or their save of a
  `propose_tool_access` that names `auto_review` or `instructions` (shown
  whole and editable, written only over the rule it was proposed against,
  `was`).
  A review the agent cannot decide ends at once (#263, `defer_to_owner`,
  offered every turn, winning over anything else in its turn), as does one
  whose answer is unreadable after one reminder or that ran out of turns:
  stored as `needs_you` with `deferred`, never an approval, its reason on
  the request's page; approve is the word itself, never a loose reading.
  Its numbers (`stats`, never its words) are kept and logged.
  A review whose request no longer waits stops (`agent/stop.ts stopReview`,
  called by whatever ends a request, once its write is done; the review
  reads the request again before each turn and tool call), kept as
  `stopped`, never as failed. A new way a request ends calls it.
  "Agent approves" (`agent` in `TOOL_LEVELS`)
  is a level for tool calls only, an ask everywhere but
  `approveByAgent` (`permissions.ts`): a call the agent recommends approving is claimed (`via`
  "agent") and run as allow-once runs it but never as an approved run (a
  wrapper's inner asks stop it, the duplicate guard watches its calls),
  unless `permission-cover.ts agentCovers` says no (a `restoreKept` call,
  one a group asked about or of a grouped tool, one naming a kept result, a
  server off or not connected, a tool no longer at Agent approves), the
  agent no longer reviews requests, the token is revoked, the request
  moved, the review was cut short, or the token's
  `AGENT_APPROVALS_PER_TOKEN` an hour (counted from the requests answered
  `via` "agent", the claim given back past it) is spent. It writes no level
  and settles nothing else; proposals only get a recommendation. Limits go
  in `agent/limits.ts`, and a new way the agent acts gets a test against
  `agent/fake-llm.ts` (`agent/review.test.ts`).
- Voice (`lib/core/voice/`, the iOS app): a token made by a sign-in that
  asked for the `voice` scope is the owner's phone (`api_token.voice_device`,
  set once on the consent page, never by a tool or a later edit) and is not
  an assistant's: `/mcp` refuses it, and it works only on `/api/voice/v1/`
  (`lib/server/voice-route.ts`, the one wrapper). "Share voice keys with
  this phone" (`voice_keys`) is the owner's alone: ticked to start only for
  the app's own return address (`voice/app-identity.ts`), written only by
  their confirmed approval of the sign-in or the token page's switch behind
  `confirmOwner`. The one secret value PCP hands out is the key of a
  provider in the vault's `voice` setting, to such a token while the box is
  ticked, from `upstream.ts voiceKeyForDevice` alone, over
  `POST /api/voice/v1/voice/providers/<id>/key`: never through an MCP tool,
  never a secret the setting does not use, never a managed kind, with a
  request-log line that names the secret and never holds the value, at most
  `VOICE_KEY_HANDOFFS_PER_HOUR`. A key typed in the app is stored as a new
  text secret scoped to the voice setting (`handoff.ts storeTypedKey`; never
  over a name PCP holds), and an address typed there is one PCP never
  requests itself: of the direct providers it asks only ElevenLabs, for its
  voices, and Orq, for its models as Settings → Voice opens, at the address
  `voice/providers.ts` names (`voiceProviderHeader`); an assistant's
  `list_voices` asks the same lists, no more often than `VOICE_LIST_RATE`. An API endpoint of the
  owner's at Orq's router (`orqOrigin`) has Orq's models and voices too, asked
  with its own secret at its own origin (`orqEndpointHeader`). Orq's catalog is
  read without a key, both its lists as untrusted text, bounded and in memory
  for a minute (`voice/orq-models.ts`).
  A provider's address is never changed afterwards, and an API endpoint of
  the owner's becomes one only by their press on Settings → Voice (the use
  is the grant), for the address and key it had then: `voice/target.ts`,
  which says what each provider comes to now, asks for the press again once
  either moved. The setting is the owner's alone (`OWNER_ONLY_SETTINGS`), but
  for a provider's model and voice: `change_voice`, a tool at the owner's
  levels of the vault's server of kind `voice` (`voice/settings-server.ts`),
  sets those two through `config.ts chooseVoice` and never takes a provider,
  address, key or phone; and
  each provider's key a use of its secret (`SETTING_USES.voice`). A
  self-hosted voice is reached only through the SSH connection
  (`upstream.ts voiceService`, as `searchService`) and re-framed by
  `voice/speech-relay.ts`, bounded and kept nowhere. `speak`, `ask` and
  `listen` are PCP's own tools behind execute; the `voice_id` the phone made
  is the credential within its vault, pinned to the first token that uses
  it, and only the phone that opened it streams it. What the phone sends as
  the owner's words is framed as recognised speech from their phone (in the
  session's first message; a turn's own message is `[voice N]` and the words,
  and `needsFull` in `voice/channel.ts` says when it repeats that) and
  never answers a permission request: the phone gets the link
  (`voice/approvals.ts`) and the owner presses the button on PCP's page.
  What it may say aloud of one is `voice/approval-details.ts`: PCP's own facts
  from closed lists and the vault's names, never the assistant's words, an
  argument, a site, a secret's name or an `ownerOnly` line; a new request
  kind goes there, with a test.
  What a session shows (`speak`'s `show`, and a markdown link in a spoken
  line, of which only the label is said) goes through `voice/show.ts`: https
  only, each link apart with the site it opens, no link left in the text, a
  `show` event and never an `approval`, only to an app that said it can
  (`show`).
  A line the session wrote before it read the owner's newest words is not said
  (`channel.ts holdBack`, `takeBackCrossed`): it goes back with those words, once
  per turn, and is kept in memory to be said after `KEPT_LINE_AFTER_MS` if
  nothing takes its place; a nod holds nothing back (`turn-text.ts
changesAnswer`), and a new way to speak goes through it, with a test.
  A session whose context was compacted (`voice/compaction.ts`, from
  `session_status`'s `last_compaction`; read only where the phone's level
  allows it outright, never failing or long holding a turn) gets the call's
  rules again (`session-task.ts rulesAgain`) and the refs of the owner's
  skills for voice calls (`voice/call-skills.ts`), once per compaction, with
  its next turn message or voice answer (`rules`), never by a message of its
  own and never on ordinary turns. A new rule of a call goes in
  `callRules`, so that both the first message and the reminder have it.
  A call can be at any sessions service the phone reaches (a server with
  `start_session`, `send_message` and `session_status`, never a vendor's name;
  what one can do is read off its tools and their schemas), start a session
  there, join one that is open and switch (`voice/session-providers.ts`,
  `voice/session-join.ts`). Each session it goes to after its first gets a
  voice id of its own (`channel.ts moveCall`), so the one it left can say
  nothing more; that one is never stopped, and its requests stay on the phone.
  Nothing said moves along unless the phone asks (`handover`), and a list
  never makes a request to the owner. A session that was only joined is never
  deleted or archived with the conversation: `voice/joined.ts` keeps a keyed
  hash of it, written before the session is told, the one thing of a call that
  is stored for that.
  A line the phone says itself while the session is silent, or at once after
  each turn (`first_line`; it never answers for the session)
  (`channel.ts noteFallback`) is told to the session once, with the next voice
  answer or turn message (`phone_said`), never by a message or a released call
  of its own; `activity` tells the phone the session's status and its tools by
  name only, never an argument.
  Channels, inboxes and waiting calls are memory only, bounded in
  `voice/limits.ts`, never stored, logged or exported; the one thing of a
  call that is kept is what any tool call keeps (the arguments of one that
  asks the owner, sealed in its request; the duplicate guard's short
  answer). Turns are marked delivered only once a live token's call that
  still has its client takes them; a phone's token that is revoked or
  deleted takes its conversations with it (`channel.ts endTokenChannels`),
  and its stream ends with the sign-in that opened it. Only a phone of
  the owner's deletes a conversation (`voice/delete.ts`, a route and never a
  tool): PCP's own part always goes, the session behind it through the
  sessions service at the phone's levels, and what is left is named; anything
  new PCP keeps of a conversation is deleted there too. What the owner's yes
  ran for the phone is never run again by its retry
  (`permissions.ts answeredCall`), and an identical call made while that
  run is under way waits for it, whoever makes it, never asking again
  (`stillRunning`). A device's tools are
  PCP's fixed catalogue (`voice/device/catalogue.ts`): the phone announces
  which groups it offers and never a name, description or schema; they are
  an ordinary server's tools (kind `device`, levels start at ask, but
  for `get_call_log`, made allowed for all tokens as the phone first has it,
  the owner's alone to change), reach the phone only while its stream is open,
  and are never in a linked repository. A new route, tool or catalogue
  entry gets a test (`voice/*.test.ts`, against `voice/fake-phone.ts`).
- Server Actions live in `lib/actions/`, read the session with
  `requireContext()`, call `lib/core`, and return an `ActionState`. Forms
  use `useActionState`. Route handlers exist only for the gateway, OAuth
  (redirects and PCP's client metadata document), PCP's own authorization
  server (`app/oauth/token`, `register`, `revoke`, and the discovery
  documents under `app/.well-known/`), the health check (which, in
  the desktop app only, also carries the version and the owner's install
  request for the wrapper to read), the export download (`app/api/export/route.ts`: a file needs
  `Content-Disposition`, which an action cannot send; it checks the request's
  origin itself, `isSameOrigin` from `@kaperkunde/security`), file links
  (`app/api/files/[secret]/`: curl from an assistant's own computer, a
  `share_file` link's download with its Range, and the upload page's PUTs
  and Done, the link's secret its only credential),
  the voice app's API (`app/api/voice/v1/`: a stream and its posts, which a
  Server Action cannot carry; a bearer token of a voice device, no session,
  no cookie),
  the browser's live view
  (`app/api/browser/tabs/[id]/`: a stream of a tab's pictures and the
  owner's input, which an action cannot carry; the same origin check and
  session), a store's download and preview
  (`app/api/storage/[id]/download/`: a file needs `Content-Disposition` and
  can be larger than an action's answer, a sound or a video a byte range;
  streamed from the SSH server or the data folder, decrypted as it is read,
  kept nowhere; `?inline=1` as `storage/browse.ts servedPreview` says,
  sandboxed and nosniff; the same origin check and session), the files a waiting call
  carries (`app/api/permissions/[id]/files/[result]/`: a preview or download
  needs Content-Type and Content-Disposition; the same origin check and
  session), and published pages (`app/pages/[id]/`: PCP's own page around
  one, which must carry none of the app, its styles or its scripts;
  `app/pages/[id]/site/`: its files, each with its own Content-Type, the
  sandbox of `PAGE_CSP` and byte ranges; no session, the random id the
  credential), and a service's public address (`app/services/[secret]/`, and
  its sign-in documents under `app/.well-known/`: any method, streamed both
  ways, no session, the random secret the credential).
- The owner is asked by link only: a result hands the assistant a link to
  PCP's page, to end its reply with (`linkLastText`: nothing after it, or
  Claude's apps fold it out of sight; several links in one reply all go at
  its end, each on its own line; a markdown link with a short label
  naming the action, never the bare address, so voice mode reads the label;
  `owner-link.ts` holds the label rules and the wording instructions and
  descriptions use), and a check to call on the owner's next message,
  whatever it says, before the link is sent again (`nextMessageCheck`;
  `check_permission`, `check_server`, `check_upload`, `waitForOwner` from
  `@kaperkunde/mcp/owner`). An assistant whose app lets it work on once the
  link is delivered keeps `check_permission` waiting in the background
  instead (`backgroundCheck`, always beside `nextMessageCheck`, which stays
  the fallback): the assistant judges that, never a client profile. In a session, the next answer of any of PCP's
  own tools names the token's requests answered since, once each, and
  `check_permission` with no id lists the last hour's. The header's bell lists what is waiting. No client prompts (elicitation) and no MCP Apps
  panel: Claude's apps stalled on the one and rebuilt the other stale (see
  ARCHITECTURE.md). Anything new that needs the owner works the same way.
- The edition (`lib/core/edition.ts`): `PCP_EDITION` "self" or "hosted"
  (pcp.gg runs it), read only there. What a PCP has is `featureOn(<Feature>)`
  (a closed list; self-hosted has all, hosted the round 1 table over
  `PCP_FEATURES`), and a hosted one's caps are `hostedCaps()` (`PCP_LIMITS`);
  never read those variables elsewhere. A feature that is off is refused
  where it would run, not only hidden: a tool answers `notInEdition`
  (`tools/outcome.ts`, a family's `familyNotInEdition`), code
  `not_in_edition`; a Server Action calls `requireFeature` inside `guarded`
  (or answers `refuseNotInEdition`); pages read `useFeature` from the
  `features` context the dashboard layout hands down, never `NEXT_PUBLIC_`.
  A feature's rows a restore brings stay inert, never deleted. With
  `privateAddresses` off nothing reaches a non-public address: a new way out
  of PCP goes through `openapi/transport.ts send` (HTTP) or
  `openapi/address.ts connectTarget` (a raw socket), and reads
  `privateAddressesAllowed()` where it connects, never a stored flag
  (`openapi/hosted-wall.test.ts`, `hosted-network.test.ts`). With
  `hostSettings` off (`hostSettingsManaged()`), the machine's settings are
  pcp.gg's: the connector's key is `PCP_PCPGG_KEY` and the public address
  `PCP_PUBLIC_URL` (`hostedEnv()`, never a setting), dynamic DNS and an
  owner's own HTTPS read as off, the edge listens on 127.0.0.1 only, their
  actions refuse, a restore never brings host settings or a pinned address
  in, and the resource settings are held to `hostedCaps()`
  (`resources/state.ts resourceBounds`: the owner may only lower them). A
  hosted PCP is set up (or restored at setup) only with pcp.gg's claim
  (`lib/core/setup-claim.ts`, `PCP_SETUP_CLAIM_SHA256`): one vault per
  claim, its hash kept once used, so Delete vault needs a new link.
- The single-user assumption lives in two places: `ownerVault()` and the
  setup page (its restore step included). Do not add a third.
- An export (`lib/core/backup.ts`) is the vault's rows as they are, under the
  export password: nothing is decrypted to make it, and it never carries a
  session grant or the Touch ID key. A restore replaces the vault whole, in
  one transaction, after the owner has seen what the file holds and
  confirmed it with their password (or Touch ID). It never undoes a
  revocation: into an existing vault, a token the file has live that the
  vault revoked or deleted since is written revoked with its grant blanked
  (`carriedRevocations`), and the preview marks it; and the vault's own
  export never changes its password or recovery key, which stay the ones in
  use now (`keptOwnerGrants`). A
  migration that adds a column fails `pnpm typecheck` in
  `lib/core/backup-format.ts` until the format carries it, with the column's
  default so older files still restore.
- Deleting the vault (`lib/core/vault-reset.ts`, Settings → Delete vault)
  wipes it as a restore does (`wipeVault`), with the request log, after
  `confirmOwner`, and leaves PCP not set up. The machine's settings stay. A
  new table that holds a vault's rows goes in `wipeVault`
  (`vault-reset.test.ts` counts every table).
- Host settings (`lib/core/host-settings.ts`: dynamic DNS, HTTPS, pcp.gg,
  the cleanup, resources)
  belong to the machine, are read with no credential, and are stored
  unencrypted. Never copy anything from the vault into one, and never add the
  pcp.gg key to an export (`EXPORTED_HOST_KEYS`). `lib/core/network/` starts
  nothing (timer, listener, request, connection) while all three are off.
- pcp.gg's wire protocol and connector come from
  `@kaperkunde/pcpgg-protocol` (kaperkunde/common-public), which pcp.gg
  takes too: a protocol change is a new version of that package, with a new
  `PROTOCOL_VERSION`, and PCP and pcp.gg bump it together. Its `/relay` is
  for tests only; PCP never runs a relay.
- The Touch ID key (`lib/core/device-keys.ts`) is a credential the Mac app
  keeps and hands to PCP's page only after Touch ID. It is made only with
  the typed password (Settings, or the box on the sign-in page), a vault has
  at most one, an export never carries it, and recovery, signing out
  everywhere and a restore remove it. It stands in for the password to
  unlock and in `confirmOwner` (a new API token or an app's sign-in, an
  export, a restore, deleting the vault, the public address, a new expiry
  for an expired API token),
  never for a new password, a new recovery key or another Touch ID key:
  only the password and the recovery key decide who gets in. A new place
  that accepts it goes through `confirmOwner`, with a test.
- The update check (`lib/core/updates/`) asks GitHub's latest-release address
  (on the develop channel, its list of the newest releases, of which the
  latest version counts) and nothing else, sends nothing but PCP's version in
  its user agent, reads
  the answer as untrusted input (never rendered as HTML, never a link taken
  from it), and runs no timer and no request while the owner has it off; it
  asks nothing before setup. It tells the owner how to update for the way PCP
  was installed; in a container or a checkout PCP never pulls, builds or
  restarts itself. Install and restart in the Linux installer's container is
  a file in the data folder (`updates/host-signal.ts`: an id and a time,
  nothing of the vault) that the installer's `watch` reads through `exec` and
  checks as untrusted input before it runs its own `update`, which runs the
  installer read out of the image it pulled (`/app/install.sh`), never out
  of the running container; PCP never addresses the host. A build of develop (`X.Y.Z-dev.N`, a pre-release that
  `.github/workflows/develop.yml` makes on every push to develop) is never
  offered on the stable channel. An assistant reads it through `get_version`
  (the last check's answer, never a new request) and asks for an install only
  through `update_pcp`, a `pcp_update` request whose yes is the owner's
  button's `installNewest` (`updates/install.ts`) after a fresh check that
  the newest is still the version shown, every time, never a standing allow.
- `desktop/` is a host for the production build, not part of the app. It
  imports nothing from `lib/`, `app/` or `components/`; the app knows it only
  as `PCP_DESKTOP=1` and `PCP_DESKTOP_UPDATER` (`lib/server/desktop.ts`), for
  copy that says how the app is reached and whether it installs an update
  itself, and never addresses it: the wrapper reads `/api/health`. PCP's
  pages reach the wrapper only through `window.pcpDesktop`
  (`desktop/preload.cjs`, read through `components/desktop-bridge.ts`),
  which answers PCP's own pages only and hands over the Touch ID key only
  after Touch ID. The fuses in `desktop/electron-builder.yml` keep other
  programs from running code as the app, and so from its keychain item:
  leave them flipped. `desktop/native/keychain` is the only native code the
  wrapper builds (Touch ID's keychain item); the keychain group goes on the
  app alone, never on `entitlementsInherit`, and only with a profile
  `desktop/scripts/keychain-profile.mjs` has checked: macOS kills a process
  whose entitlements its profile does not cover. Whether the app has the
  group is read off its own signature, never inferred from a keychain
  answer. `desktop/scripts/stage.mjs` copies what the Dockerfile
  copies: a change to one is a change to both. (Its environment is the
  wrapper's own: the HTTPS ports stay 80 and 443, which the image moves.) It is its own pnpm project
  (`desktop/pnpm-workspace.yaml`); do not add it to the root workspace, or
  every install downloads Electron.

## Cryptography

Do not add a way to read the vault without a credential — no admin key, no
environment-variable master key, no "forgot password" that does not use the
recovery key. If a feature seems to need one, it needs a different design.
New encrypted fields use `encryptString(ctx.dek, value, "<table>:<id>")` with
the row id as associated data, same as the existing ones.

## Database

Schema changes: edit `prisma/schema.prisma`, `pnpm db:generate`, `pnpm
db:migrate --name <change>`, commit the migration. Migrations apply at boot
through `lib/core/migrate.ts`; never edit an applied migration (the checksum
check refuses to start). Read the SQL Prisma writes: its table rebuild
(`RedefineTables`) drops the table, and migrations run in a transaction with
foreign keys on, so the drop cascades to every row that points at it. Drop a
column with `ALTER TABLE … DROP COLUMN` instead.

Inside a `$transaction` callback everything goes through its `tx`, helpers
included (pass it on): the process has one connection, and a `db()` call
waits for the open transaction to end (`lib/core/db.ts takeTurns`), so one
made inside it waits until it runs out of time.

## Tests

- Unit tests sit next to the code (`*.test.ts`) and run with `pnpm test`.
  The core is tested against a scratch database (`lib/core/test-db.ts`).
- E2E specs are Playwright projects; a new spec gets a project in
  `playwright.config.ts` and a line in `e2e/README.md`. The fake upstream in
  `e2e/fixtures/upstream.ts` is the MCP server the suite talks to, and the
  pet store (a REST API with its OpenAPI schema) for API endpoints; extend it
  rather than reaching for a real service.
- Bar for new tests: high for new code (one when there is logic to pin
  down), low for regressions (red, then green, always).

## Copy

The owner is "you"; the assistant is "an assistant"; the thing PCP holds is
a "secret", the server it talks to is a "server", and an API added from an
OpenAPI schema is an "endpoint" ("API endpoints" in the UI); a mailbox PCP
signs in to is a "mail account"; a machine PCP runs commands on is an "SSH
server" ("SSH servers" in the UI); a folder on one that assistants keep
files in is a "storage folder" ("Storage folders" in the UI; a storage root
in code), and any place assistants keep files, PCP's own included, is a
"store" ("PCP files" is PCP's own); a container PCP runs on one is a
"service" ("Services" in the UI); calendars and reminders PCP reaches over
CalDAV are a "calendar account" ("Calendar accounts" in the UI); a server
whose tools are programs over the
others is a "wrapper" ("Wrappers" in the UI); a note an
assistant keeps between conversations is a "memory", "shared" when every
assistant reads it; a procedure the owner approved for assistants to follow
is a "skill" ("Skills" in the UI); a wrapper whose tools drive the browser
is a "browser flow"; a GitHub repository PCP shares items with is a "linked
repository"; what web_fetch reaches is a "site" (a host), and a level
every token follows is "for all tokens" ("All tokens" in the UI); assistants that
share one set of permissions are a "group"; the
owner's iPhone with the voice app is "your phone" ("the owner's iPhone" to
an assistant), and the key of a voice provider that PCP may hand it is a
"voice key"; unlocking
or confirming with a fingerprint in the Mac app is "Touch ID". No operator
vocabulary in the UI: no "DEK", "grant", "KEK" outside code comments and
ARCHITECTURE.md.
