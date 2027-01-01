# Working in this repo

This file is the rules that hold everywhere. The rules of one part of PCP are
in a file of their own, and hold just as much: find yours in "Rules by area"
and read it before you change, or review a change to, anything there. Claude
Code loads a folder's `CLAUDE.md` by itself only when it opens a file there
with its Read tool, never for a shell command, and never loads `docs/rules/`.

[CONTRIBUTING.md](CONTRIBUTING.md) has the setup and, under "Key files", what
each file is for. [ARCHITECTURE.md](ARCHITECTURE.md) says how each part works
and is too long to read whole: each rules file links its section, and
`grep -n '^##' ARCHITECTURE.md` lists them all. [DESIGN.md](DESIGN.md) is for
the owner's pages: how they look and where things go on them.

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
  The pictures in `e2e/screenshots` match in CI only: for a changed look,
  `pnpm test:e2e:screens` compares with the base on your machine.
- **`pnpm build`:** when you change what a client component imports,
  `next.config.ts` or a dependency; `pnpm test:e2e:build` covers it too.
- **Only wording in documentation:** `pnpm format:check` is enough, unless a
  test reads the file.

Run the whole unit suite (`pnpm test`, about five minutes on four processors,
longer with the browser's tests) only for a change that reaches everywhere,
such as a dependency, the test setup or the database schema, and in the
background while you go on. Where a command may not run that long, as in a
cloud container, run it in parts, one after the other: `pnpm test --shard=1/4`
to `pnpm test --shard=4/4`. A part already uses every processor, so parts at
the same time are no faster. Say in the pull request or your summary what you
ran and what you left to CI.

A push without a pull request runs nothing in CI, except one to `develop`.
Before pushing straight to `develop`, run the three checks, `pnpm test` and
`pnpm build` in full: its CI comes after the push, when others already build
on it. Skip the Playwright run there: it is slow, and the suite runs on the
pull request from `develop` to `main` anyway. Still update the specs your
change affects, and say in the commit or your summary that e2e was not run.

## Branches and versions

Branch from `develop` and target it with pull requests; `main` only takes
merges from `develop` or a `release/*` branch cut from it, and every push to
it is a release (see "Branches and releases" in CONTRIBUTING.md). A MAJOR or MINOR bump is `pnpm version:bump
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
  other way a value leaves is the voice key hand-off
  (`lib/core/voice/CLAUDE.md`). A
  field that takes a secret by name finds it only through
  `secret-refs.ts resolveSecretRef` with its use (text everywhere, one-time
  codes only where the browser types, managed kinds never, and with its
  `consumer`, the secret's scope), and what uses a secret is
  `secret-uses.ts secretUses` alone. A
  `totp` secret's seed never leaves `secrets.ts`: only the code of the
  moment is typed, and only by the browser.
- Server Actions live in `lib/actions/`, read the session with
  `requireContext()`, call `lib/core`, and return an `ActionState`. Forms
  use `useActionState`. When a route handler may exist instead:
  `app/CLAUDE.md`.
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
- A tool with no level asks, but for `background_work` on the owner's phone,
  which starts at allowed (`constants.ts defaultToolAccess`); whatever writes
  an "ask" stores it where the tool starts at another level. A tool that does
  nothing but make a request of its own for the owner (`proposal-tools.ts`: a
  service's `update`, which deploys by itself at allowed only) is not asked
  about first at "ask", so they answer once; never one that changes anything
  before that answer.
- A level can be a token's own or for all tokens (tools in
  `vault_tool_access`, web fetch in `web_fetch_rule` with scope `all`), and
  the token's own always wins. An owner's answer to a request writes the
  token's own level. "Allow for" (`lib/core/allowances.ts`) is not a level:
  it is read only where the levels come out at "ask", lifts that to allowed
  until it ends, never lifts a block, and is not exported. "Allow for this
  session" is one for a single session of the token, given only where
  `clients/askers.ts isOneSession` (never on an Mcp-Session-Id). An answer that
  leaves a standing rule (Always allow, Allow for, a site's, an exit's,
  scripts at a site, a secret at a site) then settles the token's other
  waiting requests the levels as they stand no longer ask about
  (`decidePermission` → `settleCovered`, checked by `permission-cover.ts`
  with the gateway's own reads, never by name; never `restoreKept`, a
  hand-over or a proposal; at most `MAX_SETTLED_WITH`), each claimed and run
  as allow-once runs it, its outcome naming the answer (#211), but never as a
  call the owner read (`ownerAllowed: false`): a browser site still asks, and
  a wrapper's run is not an approved one.
- MCP parity (`docs/mcp-parity.md`): what the owner does in PCP's pages an
  assistant can do or propose through PCP's own tools, always through a
  permission request where it needs the owner. A change to a page adds or
  updates its tool in the same change, and that file's line, or says there
  why it stays the owner's alone.
- The owner is asked by link only: a result hands the assistant a link to
  PCP's page, to end its reply with (`linkLastText`: nothing after it, or
  Claude's apps fold it out of sight; several links in one reply all go at
  its end, each on its own line; a markdown link with a short label
  naming the action, never the bare address, so voice mode reads the label;
  `owner-link.ts` holds the label rules and the wording instructions and
  descriptions use), and a check to call on the owner's next message,
  whatever it says, before the link is sent again (`nextMessageCheck`;
  `check_permission`, `check_server`, `check_upload`, `waitForOwner` from
  `@kaperkunde/mcp/owner`). An assistant whose owner sees the link while it
  works on (in the background, or in a turn whose progress messages show)
  keeps `check_permission` waiting instead (`backgroundCheck`, always beside
  `nextMessageCheck`, which stays the fallback): the assistant judges that, never a client profile. In a session, the next answer of any of PCP's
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

## Rules by area

`lib/core/<folder>/` has its rules in its own `CLAUDE.md`, where it has one.
"Also" names what else those rules cover: a file named without a folder is in
`lib/core`.

- [tools](lib/core/tools/CLAUDE.md): PCP's own tools: definitions, entries,
  call handles; also `gateway.ts`, `gateway/`, `clients/`,
  `call-arguments.ts`, `call-handles.ts`, `client-files.ts`
- [calls](lib/core/calls/CLAUDE.md): The duplicate guard; also any new way to
  call a tool
- [code](lib/core/code/CLAUDE.md): Programs (`run_<tier>`); also
  `program-tools.ts`, `own-tool-reach.ts`, `sandbox/`
- [wrappers](lib/core/wrappers/CLAUDE.md): Wrappers and browser flows
- [capabilities](lib/core/capabilities/CLAUDE.md): Pictures, PDFs, documents;
  the catalogue; also `view-image.ts`
- [embeddings](lib/core/embeddings/CLAUDE.md): Search; also `search.ts`
- [pacing](lib/core/pacing/CLAUDE.md): Pauses between calls
- [gate](lib/core/gate/CLAUDE.md): Limits, cool-downs, timeouts; also
  `throttle-signal.ts`
- [tool-groups](lib/core/tool-groups/CLAUDE.md): Levels by argument value
- [openapi](lib/core/openapi/CLAUDE.md): API endpoints; also `endpoints.ts`,
  `endpoint-admin.ts`, `register-rules.ts`, `sign-in-changes.ts`,
  `spec-rows.ts`
- [signing](lib/core/signing/CLAUDE.md): Signed requests
- [mail](lib/core/mail/CLAUDE.md): Mail accounts
- [caldav](lib/core/caldav/CLAUDE.md): Calendar accounts
- [google](lib/core/google/CLAUDE.md): The Google sign-in; also
  `lib/actions/google.ts`
- [ssh](lib/core/ssh/CLAUDE.md): SSH servers
- [storage](lib/core/storage/CLAUDE.md): Stores and storage folders; also
  `store-links.ts`, `store-uploads.ts`
- [exits](lib/core/exits/CLAUDE.md): Exits
- [services](lib/core/services/CLAUDE.md): Services; also `app/services/`
- [fetch](lib/core/fetch/CLAUDE.md): web_fetch; also `web-fetch.ts`,
  `met-sites.ts`
- [websearch](lib/core/websearch/CLAUDE.md): web_search
- [browser](lib/core/browser/CLAUDE.md): The browser; also
  `browser-scripts.ts`, `app/api/browser/`
- [pages](lib/core/pages/CLAUDE.md): Published pages; also `app/pages/`,
  `public/hosted-page/`
- [repos](lib/core/repos/CLAUDE.md): Linked repositories; also any field a
  server, wrapper, skill or service document carries
- [agent](lib/core/agent/CLAUDE.md): The owner's AI agent
- [voice](lib/core/voice/CLAUDE.md): Voice, the owner's phone; also
  `app/api/voice/`, `lib/server/voice-route.ts`
- [log-server](lib/core/log-server/CLAUDE.md): PCP Log
- [support](lib/core/support/CLAUDE.md): Reports about PCP
- [cleanup](lib/core/cleanup/CLAUDE.md): The request log and the cleanup; also
  `request-log.ts`, `activity.ts`
- [resources](lib/core/resources/CLAUDE.md): Limits on memory, processors and
  disk
- [oauth-server](lib/core/oauth-server/CLAUDE.md): Apps that sign in to
  `/mcp`; also `app/oauth/`, `app/.well-known/`
- [network](lib/core/network/CLAUDE.md): Host settings, pcp.gg, HTTPS; also
  `host-settings.ts`
- [updates](lib/core/updates/CLAUDE.md): The update check; also `install.sh`
- [app](app/CLAUDE.md): Route handlers
- [desktop](desktop/CLAUDE.md): The Mac and Windows app; also
  `components/desktop-bridge.ts`, `lib/server/desktop.ts`
- [secrets](docs/rules/secrets.md): Typing a secret into a page; a secret's
  scope; also `browser-secrets.ts`, `secret-*.ts`, `lookalike-sites.ts`,
  `generate-password.ts`
- [kept-results](docs/rules/kept-results.md): Kept results, file and upload
  links; also `tool-results.ts`, `result-handles.ts`, `kept-masks.ts`,
  `value-masks.ts`, `masked-placeholders.ts`, `file-links.ts`,
  `upload-links.ts`, `permission-files.ts`
- [definitions](docs/rules/definitions.md): What instances of a definition
  share; the owner's note; also `definitions.ts`, `definition-rows.ts`,
  `personal-notes.ts`
- [memories-and-skills](docs/rules/memories-and-skills.md): Memories, skills,
  notifications; also `memories.ts`, `skills.ts`, `notifications.ts`
- [proposals](docs/rules/proposals.md): What an assistant may propose; also
  `access-requests.ts`, `proposed-access.ts`, `settings-changes.ts`,
  `server-changes.ts`, `token-changes.ts`
- [token-groups](docs/rules/token-groups.md): Groups of tokens; also
  `token-groups.ts`, `token-group-*.ts`
- [backup-and-keys](docs/rules/backup-and-keys.md): Export, restore, deleting
  the vault, Touch ID; also `backup.ts`, `backup-format.ts`, `vault-reset.ts`,
  `device-keys.ts`

A new rule goes in the file of the part it is about, and here only when it
holds across parts; `scripts/claude-md.test.ts` keeps this file short and the
map whole.

## When you add something

Where to look; the rules themselves are in the files named.

- **A tool of PCP's:** `tools` (its definition, its description's first
  words, never a new entry in the list), its tier (above), `calls` (whether a
  repeat is held), a line in `docs/mcp-parity.md`.
- **A page or setting:** DESIGN.md, a Server Action, its tool or proposal in
  the same change (`proposals`, `docs/mcp-parity.md`).
- **A field an assistant can set, or a request to the owner:** the rules of
  its area, `noteOwnerAsked` (`cleanup`), and a test for the field.
- **A way to call a tool, or for its answer to reach an assistant:**
  `pacing`, `gate`, `calls`, `kept-results` (`maskKeptResult`), and the
  request log (`cleanup`).
- **A use of a secret:** Boundaries above and `secrets` (its scope,
  `secretUses`).
- **A level or switch per token:** `token-groups`.
- **A table or column:** Database below, `backup-and-keys` (the export's
  format, `wipeVault`), and `cleanup` for what is kept only a while.
- **A kind of server, or a shared field of one:** `definitions`, `repos`.
- **A way out of PCP:** the edition rule above (`privateAddresses`), and
  `openapi`, `fetch` or `exits`.
- **A route handler:** `app`.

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
