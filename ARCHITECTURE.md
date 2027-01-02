# Architecture

PCP is a Next.js application with a framework-free core. This document covers
the three things that shape it: how data is encrypted, how a request finds
the vault it works on, and what keeps the core usable under a different host
without changing the single-user product.

## Layers

```
app/                 Routes and pages (Next.js App Router)
  mcp/route.ts       The gateway endpoint
  oauth/…            PCP's own authorization server: sign-in page, token, register, revoke
  .well-known/…      Its discovery documents (protected resource, authorization server)
  api/oauth/…        OAuth callback and PCP's client metadata document
  api/servers/…      OAuth start (and the per-server callback older clients use)
  api/export/…       The export download (a file needs Content-Disposition)
  api/files/…        File links: an assistant's own computer downloads or sends one file; a store file's public link
  pages/…            Web pages assistants published, open to anyone with the link, sandboxed
  api/health/…       The health check; in the desktop app, the version and an install request
  api/browser/…      A browser tab's live view: its pictures out, the owner's input in
  api/storage/…      A store's file for the Files pages: downloaded, or previewed in a range
proxy.ts             Tells a dashboard page its address, so signing in goes back to it
components/          React components; forms call Server Actions
lib/actions/         Server Actions: read the session, call lib/core, return a state
lib/server/          Next-specific glue: cookies, request headers, public URL
lib/core/            The domain. No Next.js, no React (ESLint enforces it)
  openapi/           OpenAPI schema → tools and call plans; building and sending the request
  mail/              Mail accounts: JMAP and IMAP/SMTP behind one set of mail tools
  caldav/            Calendar accounts: calendars and reminders over CalDAV
  fetch/             web_fetch: the request, the page, which level applies
  code/              run_code: QuickJS, the bridge to the tools, the sandbox's socket
  browser/           The vault's Chromium: runtime and gate, proxy, profile, tools, install
  network/           Optional dynamic DNS and HTTPS: timers, Let's Encrypt, the edge listeners
  updates/           The daily check for a newer release, and what it found
  oauth-server/      PCP's own OAuth server, for assistants that sign in to /mcp
sandbox/             run_code's sandbox container: the runner, the launcher, the pcp command
prisma/              Schema and migrations (SQLite)
e2e/                 Playwright suite, with a fake upstream MCP + OAuth server
desktop/             The Mac and Windows app: Electron around the production build, nothing of PCP in it
```

`lib/core` takes a `VaultContext` — `{ vaultId, dek }` — as an explicit
argument everywhere. It never reads a global "current user", never touches
cookies or headers, and opens its database through one module
(`lib/core/db.ts`). That is the boundary a different host would embed.

## Encryption

Every vault has a random 256-bit **data encryption key (DEK)**. Anything
sensitive is AES-256-GCM ciphertext under it, with the row's own id as
associated data (a ciphertext cannot be moved to another row):

- secret values (`secret.ciphertext`),
- OAuth token sets and the clients PCP registered (a `secret` row of kind
  `oauth`, owned by the server that uses it); an OAuth client secret the
  owner gives PCP is one of their own `text` secrets,
- the PKCE verifier of an authorization in flight (`oauth_state`, and
  `oauth_account_state` for the Google sign-in),
- the Google sign-in's own details (`oauth_account.meta`: the owner's client
  ID, the products chosen, the scopes granted, the account's email); its
  tokens are a `secret` row of kind `oauth` and its client secret one of the
  owner's `text` secrets,
- a memory's path and text (`memory.ciphertext`, as one JSON value),
- a tool answer or a file kept for `read_result` and handles
  (`tool_result.ciphertext`),
- what a request waiting for the owner holds: the call's arguments or the
  new server's settings, and the outcome (`permission_request`),
- the private key PCP makes for each SSH server (a `secret` row of kind
  `ssh_key`, owned by the server),
- the browser's sign-ins (`browser_profile`, bound to the vault's id, as
  there is one per vault),
- the browser's persistent profile and the sites the owner chose for it
  (`browser_persistent_profile.archive` with
  `browser_persistent_profile:<vaultId>`, `.sites` with
  `browser_persistent_profile:<vaultId>:sites`),
- the owner's note on a server or a skill (`mcp_server.personal_note`,
  `skill.personal_note` with `skill:<id>:note`),
- the login name and note of one of the owner's secrets
  (`secret.login_name` with `secret:<id>:login`, `secret.note` with
  `secret:<id>:note`): not secret, but theirs,
- what describes the owner's things (#96), sealed so that a copy of the
  database does not show whom a vault belongs to or what it reaches
  (`lib/core/sealed.ts`): a secret's name and description
  (`secret.meta`, `secret:<id>:meta`), an API token's name
  (`api_token.sealed_name`, `api_token:<id>:name`), the vault's settings
  but the public address, which a request with no key reads
  (`setting.value` as `pcp-sealed:v1:…`, `setting:<vault id>:<key>`), and
  the sites a secret is typed at, a token's sites allowed for a while and
  web fetch's site and script lines (each kept as a keyed hash of the site,
  the site sealed beside it: `secret_browser_origin:<secret id>:<hash>`,
  `api_token_site_allowance:<token id>:<hash>`,
  `api_token_secret_allowance:<token id>:<secret id>:<hash>`,
  `web_fetch_rule:<id>:key`); and what a server is and where it is: its
  name, description, address, logins and accounts, OAuth client, scope
  and addresses, schema address, what PCP found out of it (mail, SMTP and
  calendar addresses, SSH host and public keys) and its status message,
  as one JSON (`mcp_server.meta`, `mcp_server:<id>:meta`,
  `lib/core/server-meta.ts`) with its short name (`slug`, found by its
  keyed hash in `mcp_server.slug_key`, unique in the vault), its own call
  limits (`mcp_server.limits`, `mcp_server:<id>:limits`,
  `lib/core/gate/store.ts`), a
  definition's name, short name and description (`server_definition.meta`,
  `slug_key`), a tool's name, title and description, the title its
  annotations carried (`mcp_tool.about`; the name found by a keyed hash of
  its server's id and the name in `mcp_tool.name_key`, unique per server,
  so two servers' tools of one name hash apart), its schemas, call plan and
  outline (`mcp_tool.schema`) and the owner's wording
  (`mcp_tool.override`, each `mcp_tool:<id>:<column>`,
  `lib/core/tool-rows.ts`), an endpoint's schema text and edits
  (`openapi_spec.sealed_text`, `sealed_patches`), a wrapper's and a
  service's definition (`wrapper_spec`/`service_spec.sealed_definition`,
  each `<table>:<server id>:<column>`, `lib/core/spec-rows.ts`; their
  `hash` a keyed hash, so equal copies are still found equal), and a kept
  file's name and the tool it came from (`tool_result.sealed_name`,
  `tool_result:<id>:name`; `tool_result.tool_name` sealed as text,
  `tool_result:<id>:tool`). Several
  values sealed together are one JSON, written only through a helper that
  reads it and writes it back over what it read
  (`lib/core/sealed-fields.ts`, `server-meta.ts writeServer`), so a write
  that came between is read again, never lost. Kinds, flags and the status
  word stay plain. A tool's name on the owner's levels, allowances and
  tiers (`api_token_tool_access`, `api_token_tool_allowance`,
  `api_token_session_allowance`,
  `vault_tool_access`, `tool_tier`) and in a waiting call's permission
  request (`permission_request.tool_name`) is a keyed hash in its old
  column, bound to its server (to its definition for a tier), with the name
  sealed beside it (`sealed`, `permission_request.tool_sealed`;
  `<table>:<owner>:<hash>` as associated data, `lib/core/level-names.ts`),
  so the keys and unique indexes keep working; readers open the names in
  memory and a lookup hashes the name it is given. Nothing that runs
  without the key needs one: the cleanup deletes allowances and requests by
  their dates. Moving a tier to another definition (detach, merge) hashes
  and seals its name again. The values the owner types or an upstream sends
  are sealed too: a service's container name, where it is published and the
  values of its plain variables (`service_spec.sealed_own`,
  `service_spec:<server id>:own`, `lib/core/services/own-values.ts`), a
  server's header name and value template (in `mcp_server.meta`, and
  `server_auth_header.sealed` for the further headers), the levels saved for
  a server's tools before they are read (`mcp_server.pending_access` as
  sealed text, compared and cleared as the stored text) and a tool's icons
  (in `mcp_tool.about`). So are an exit's name and label (`exit.about`,
  `exit:<id>:about`; the name found by its keyed hash in `exit.name_key`,
  unique in the vault), a store's folder and the login its files are
  written as (`storage_root.sealed`, `storage_root:<server id>:about`; a
  public download of PCP's own store's file and the sweeps need only the
  data folder, the backend and the mode, never the path) and the name an
  app gave when it signed in with OAuth and the client last seen using a
  token (`api_token.client_meta`, `api_token:<id>:client`;
  `oauth_client_id` stays plain, as the token endpoint compares it before
  any key is held). Nothing is left in plain text but `Vault.name`, which
  the owner chose to keep, the public address (`publicUrl`), which a
  request with no key reads, and the ids, kinds, flags and the client id
  that routing needs. A lookup by a short name or a tool name (a `server/tool`
  ref, a call handle's tool, `pcp.call`'s names, list_tools' server, a
  wrapper's calls, a linked repository's item names) hashes the name it is
  given; sorting and matching a pattern (a proposed level's `get_*`) work
  on the opened names, in memory: a vault holds hundreds of servers at
  most. Whatever read these
  at boot with no key (rebuilding the tools of endpoints another version
  built, the browser's tools) runs on each vault's first request in a
  process instead (`lib/core/vault-upkeep.ts`, beside `ensureSealed`), so
  after an upgrade or a restore the first answer from `/mcp` can still list
  an endpoint's or the browser's tools as the older version left them; a
  catch-up that fails is tried again by a later request, at most once a
  minute. A status message is written only by a request that holds the
  key, in one transaction with the read of the server's other sealed
  values, and never in place of the outcome it follows (a failed status
  write is logged and passed over).
  What is found by its value is found by a keyed hash (`keyedHash` in
  `crypto.ts`: HMAC-SHA256 under a key HKDF derives from the DEK per
  label), a secret's name in `secret.name_key`, unique in the vault. A
  linked file's name is sealed under its link's key (`file_link_name:<id>`,
  `link-names.ts`) and the asking token's name on an upload page under the
  page's (`upload_link_assistant:<id>`), since those pages hold no other
  key. Rows from before keep the old plain columns (renamed `plainName`
  and the like in the client, so nothing reads them by accident) until
  `ensureSealed` (`lib/core/sealing/convert.ts`) seals them, a batch per
  table per request through `after()` from `/mcp` and the owner's pages,
  then rebuilds the database file once (see "Data on disk"); every reader
  takes either form meanwhile, and an older export restores in the plain
  form and is sealed the same way. The vault's own name (`vault.name`) stays
  plain on purpose: the sign-in page shows it before anything is unlocked;
  and an upload page, which holds only its link, names a file the
  assistant took already as "A file",
- a store's key (`storage_root.store_key`, `storage_store:<server id>`),
  which in turn wraps each file's key in an encrypted store, and the
  store's index of names, sizes and times (`storage_entry.meta`,
  `storage_entry:<id>`); the files themselves are sealed in chunks under
  their own keys on the store's backend (see "Stores and storage
  folders").

The DEK itself is stored only **wrapped** — AES-256-GCM under a **key
encryption key (KEK)** — once per credential, in `key_grant`:

| Grant kind  | Credential                                                  | KEK derivation                            | Found by                  |
| ----------- | ----------------------------------------------------------- | ----------------------------------------- | ------------------------- |
| `password`  | the owner's password                                        | scrypt (N=2^16, r=8, p=1, per-grant salt) | the vault (one per vault) |
| `recovery`  | `pcp_recovery_…`, shown once                                | HKDF-SHA256 with a per-grant salt         | SHA-256 of the credential |
| `session`   | a random secret in the cookie                               | HKDF-SHA256                               | SHA-256 of the secret     |
| `api_token` | `pcp_…`, shown once                                         | HKDF-SHA256                               | SHA-256 of the token      |
| `device`    | `pcp_device_…`, the Mac app's                               | HKDF-SHA256                               | SHA-256 of the key        |
| `oauth_*`   | `pcp_code_…`, `pcp_at_…`, `pcp_rt_…`: an app that signed in | HKDF-SHA256                               | SHA-256 of the value      |

scrypt is slow on purpose: a copy of the database can only be attacked one
password guess at a time. The other credentials have 256 bits of entropy of
their own, so a fast KDF is enough; the SHA-256 kept for lookup is useless
for unwrapping because the KEK uses a different salt and info string.

Consequences:

- **Nothing on the server can decrypt the vault on its own.** The key
  material arrives with a request (cookie, bearer token, password) and is
  gone when it ends. `lib/core/crypto.ts` is the whole of it.
- **Changing the password** replaces the `password` grant. Every other grant
  wraps the same DEK, so sessions, API tokens and the recovery key keep
  working.
- **Revoking an API token** blanks its grant, and deletes the grants of
  whatever an app that signed in for it holds; **signing out** deletes the
  session's; **recovery** replaces the password grant, then signs out
  everywhere. **Signing out everywhere** (`signOutEverywhere`) deletes every
  session grant and the Touch ID key (`device`), forgets the pinned public
  URL, and, when asked, blanks every API token grant. The public URL is no
  grant, but it decides where permission links and PCP's OAuth metadata
  point, so one a stolen session pinned must not outlive it; pinning or
  clearing it takes `confirmOwner` too.
- **A session cannot outlast itself.** Making an API token or a recovery key
  asks for the password again (`lib/server/password-attempts.ts`). A session
  cookie can be copied, so it may use the DEK but not mint a grant that
  survives the session. An expired token keeps its grant, so giving it a new
  expiry (or none) is the same as making one (`revivesToken`). In the Mac app
  the Touch ID key stands in for the password before a new API token (an
  app's sign-in included, or a new expiry for an expired one), a new public
  URL, an export or a restore (`confirmOwner`),
  never before a new recovery key, a new password or another Touch ID key:
  only the password and the recovery key decide who gets in. See "Touch ID
  in the Mac app".
- **Guesses are counted.** The password, the recovery key and an export
  password may be tried ten times per address (inside a session, per
  session) and sixty times for the whole instance in fifteen minutes
  (`lib/server/password-attempts.ts`). A right password gives its count
  back, so the owner signing in and confirming all day spends none of the
  tries a guesser is held to. The Touch ID key has a budget of its own,
  given back the same way: it is no password guess, and must not spend the
  owner's tries.
- **Losing every credential loses the data.** There is no back door because
  there is no key to keep one with.
- Rotating the DEK itself (re-encrypting every row) is not implemented;
  `secret.key_version` is there for when it is.

## Tenancy: one vault per user

Every table that holds a person's data has a `vault_id`, and every unique
constraint is scoped by it. The single-user product creates one vault at
setup and finds it again with "the first vault" (`ownerVault()`); that
function and the setup page are the only places that assume there is one.

A request resolves its vault in exactly one of two ways:

- **Browser:** the session cookie → `resolveSession()` → `VaultContext`
  (`lib/server/session.ts`). Without one, a page of the dashboard sends the
  owner to `/login?next=<the page>` and signing in goes on there. A layout
  cannot see its address in Next.js, so `proxy.ts` names it in a request
  header, for page loads only: Next.js cuts the body of a post a proxy ran
  for at 10 MB.
- **MCP client:** the bearer token → `resolveApiToken()` (an API token) or
  `resolveAccessToken()` (an app that signed in, `lib/core/oauth-server/`)
  → `VaultContext` plus the servers the token may reach (`app/mcp/route.ts`).

The gateway is stateless per request: it builds an `McpServer` for the
resolved token, serves the request and discards it. Upstream connections are
opened per call. Nothing in the endpoint knows how many vaults exist, which
is what makes it serve many of them at once.

A request opens (decrypts) only the tools it uses. `loadGatewayServers`
reads the token's servers and their tools' sealed rows, and a server's
`tools` are opened, with their levels and tiers, the first time something
reads them: none for a listing or a check on a request, one server's for a
call of its tool, all of them for a search or for the instructions, which
count them (`initialize` and `server/discover`; `client-hello.ts
mayAskInstructions` has every other request leave them out). What is opened
goes with the request: no tool's name is kept in memory for the next one.

## Running the core under another host

Nothing in the core assumes one vault, so a host that serves many people
from one endpoint could be built on it. What that would take:

1. **Embed `lib/core`.** It has no Next.js imports (ESLint rejects them), one
   database module to swap and an explicit `VaultContext`. Extracting it to a
   package is a move, not a rewrite; until then a host can vendor the
   directory.
2. **Replace vault resolution.** The host's own OAuth login yields a vault
   id; the host stores the DEK wrapped under a KEK it controls — a new grant
   kind (`external`) whose KEK comes from a KMS, or from the host's session
   store — and hands `lib/core` a `VaultContext` the same way
   `lib/server/session.ts` does. Creating a vault is `setupVault()` with the
   host's own password policy, or a variant that wraps under the host's KEK
   only.
3. **Keep the gateway.** `/mcp` already serves any vault an API token, or an
   access token from PCP's own authorization server, names. A host with an
   authorization server of its own replaces `resolveAccessToken()` with its
   own resolver returning the same `ResolvedToken` shape (vault, key,
   allowed servers).
4. **Move the database.** Prisma's schema is provider-neutral apart from the
   `datasource` block; a Postgres host generates its own migration history
   (`prisma migrate dev` against Postgres) and runs migrations as a deploy
   step instead of at boot (`instrumentation.ts` → `applyMigrations()` is
   for a single instance). Rate limits (`@kaperkunde/security`) and
   pacing's state (`lib/core/pacing/pace.ts`) are per-process and would
   move to a shared store.
5. **None of it lives in this repository.** No admin API, no "create vault"
   endpoint, no tenant switch in the UI: PCP stays single-user.

## Hosted edition

pcp.gg can run a PCP for an owner. It is the same code as a self-hosted one,
with a smaller set of features and caps on what it may use. Its image is the
Dockerfile's `runner-hosted` target, published as `<version>-hosted`: the same
app with no Chromium, Xvfb or Mesa, since there is no browser.
This is the design; the parts of it land before it is sold.

**Which edition** is read from the environment, which a hosted owner has no way
to change, so it binds as a build flag would:

- `PCP_EDITION`: `hosted`, or `self` (or unset). Any other value stops PCP at
  boot, so a typo cannot switch the limits off.
- `PCP_FEATURES` (hosted only): `name=on|off` pairs over the hosted table, so
  pcp.gg can vary a plan.
- `PCP_LIMITS` (hosted only): JSON, the operator's caps.
- `PCP_SETUP_CLAIM_SHA256`: the hash of the claim without which `/setup` makes
  no owner. pcp.gg shows the link to the buyer, and issues a new claim after a
  vault is deleted.
- `PCP_PCPGG_KEY` and `PCP_PUBLIC_URL`: the pcp.gg connection and the public
  address, from the environment instead of Settings.

A feature that is off is refused where it would run, not only hidden: a tool
answers a tool error with code `not_in_edition`, a Server Action an error with
the same words.

**Off in the first round:** the browser and everything on it (flows, evaluate,
typed secrets, sign-in import, the challenge solve), published pages, sharing
files with others (`share_file` and store links), private addresses anywhere,
updates from inside PCP, the network and cleanup settings, the sandbox
container, and so also the desktop app and Touch ID. **On:** everything else,
including SSH servers, storage folders, SSH exits, and services and VPN exits
on the owner's own SSH server, which cost pcp.gg nothing but an outbound
connection; all of them to public hosts only.

**Four layers of limits**, none of which an owner can change:

| Layer     | What                                                                                                                           | Enforced by                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| Container | memory, processor, processes, no published port, no added capability                                                           | the deployment                              |
| Disk      | a quota on the data volume; PCP sizes itself from what it sees                                                                 | the host's filesystem                       |
| Network   | no private, link-local, metadata or host addresses, no other tenant, no port 25                                                | the host's firewall, one network per tenant |
| App       | caps on the Resources settings, web fetch's pace and daily budget, all kept results together, how long the request log is kept | PCP, from `PCP_LIMITS`                      |

Of the app's layer: web fetch waits at least `webFetch.minIntervalMs` between
two requests to one site (the owner may set a slower pace, never a faster one)
and stops for the day at `requestsPerDay` or `mbPerDay`, answering `paced`
with `retryAfterMs` until the next UTC day (`fetch/budget.ts`; the counter is
one host setting, so a restart keeps it). Kept results stay under `keptTotalMb`
across every token: what would pass it is not kept (a long answer says so),
and the cleanup removes the oldest down to 80%. The log's days are clamped to
`logDays`.

The firewall is the guarantee for addresses; PCP's own public-only checks are
the second wall. That wall is `privateAddresses` off, read where an address is
connected to and never stored, so an allowance written before or restored from
a self-hosted export stays inert:

- Every HTTP request from PCP's machine (`openapi/transport.ts send`, which
  endpoints, OAuth, JMAP, CalDAV, embeddings, the AI agent, web search, voice,
  support and signing all use) takes the checked path, and an address passes
  only if it is public as well as passing the caller's own check; every MCP
  server is public-only (`upstream.ts serverFetch`), redirects checked hop by
  hop.
- IMAP, SMTP and SSH resolve the name first and connect to the address they
  checked, with the name kept for TLS (`openapi/address.ts connectTarget`), so
  a name that changes its answer after the check gets nowhere.
- http:// mail and calendars, a token's private line (also through an exit,
  `exits/check.ts`), "Allow private addresses" on a request and the server
  page's "Public addresses only" switch are refused (`not_in_edition`) or
  shown locked.
- A `dial` is left alone: an exit checks from its own side, and a service is
  reached through the SSH connection, which was checked. Money is the fifth thing that stops a PCP, and pcp.gg's alone:
  unpaid or cancelled, it is stopped and later erased.

**Reaching it.** TLS ends at PCP, as for any owner's PCP: it gets its own
certificate, dials out to the relay ([Reaching PCP](#reaching-pcp-pcpgg-dynamic-dns-and-https))
and publishes no port, and the relay passes bytes it cannot read. What differs
is that the certificate's key is on the operator's machine
([SECURITY.md](SECURITY.md#hosted-pcp)).

**Backups.** pcp.gg's hosts take an encrypted backup of each hosted PCP's data
every 6 hours, keep 7 daily and 4 weekly, and delete them within a day of the
PCP being erased. The database is copied first with
`node /app/scripts/snapshot.mjs <out>` (SQLite's `VACUUM INTO`), which is in
every image. The vault in them is as encrypted as on disk.

**Moving.** An export of a self-hosted PCP restores into a hosted one and back.
A restore into a hosted PCP never takes the file's host settings or pinned
address, and keeps what belongs to features that are off, inert. An export
carries no stored files; the owner downloads those from PCP: all of PCP's own
store as one zip from its page under Files, decrypted as it is read, in every
edition.

**The disk**, in every edition: at 80% of the data folder's disk the owner's
bell says so, and at 95% PCP's own store takes no new file
(`storage/disk.ts`).

## API endpoints

An API with an OpenAPI schema is added like a server and reached the same way.
It is an `mcp_server` row with `kind = "openapi"`; its `url` is the API's base
URL, and each operation in the schema is an `mcp_tool` row. Because it is a
server row, token scoping, `search` (with a query or a ref), description
overrides, the "used by" list on a secret and the request log all work on it
unchanged. Two functions in `lib/core/upstream.ts` branch on the kind:
`syncServerTools` re-reads the schema, `callServerTool` makes the request.

**Reading a schema** (`lib/core/openapi/`, no database, no secrets):

- `parse.ts` reads JSON or YAML into plain values. YAML uses the core schema
  with no custom tags and a cap on aliases, so a document cannot build
  anything but data or expand without bound.
- `refs.ts` follows only references into the same document (`#/…`). It never
  fetches a remote or relative one: that would let a schema make the server
  request any address it names. Inlining is bounded in depth and in nodes per
  operation, and a reference back into itself becomes a placeholder.
- `generate.ts` makes one tool per GET, PUT, POST, PATCH or DELETE operation,
  with a JSON Schema for its arguments and a **call plan**: the method, the
  path, which argument goes in which path, query or header parameter, and how
  the body is encoded. The plan is stored beside the tool
  (`mcp_tool.operation`) and validated when read. What PCP cannot send is
  dropped when optional and skips the operation when required, with a reason
  the owner sees (cookies, a reference into another document, a multipart
  body that names no file field). An upload is a tool too: a body of one
  binary type (a PDF, an image, `application/octet-stream`) takes one kept
  result's handle, and `multipart/form-data` takes a handle (or a list) in
  each field its schema marks `format: binary` or with a `contentMediaType`.
  `endpoints.ts` opens those files from the token's kept results before
  anything is sent, and `request.ts` sends their bytes (at most 25 MB in
  all, 20 files), never their base64.
- `patch.ts` applies an endpoint's **edits**: a JSON Patch (RFC 6902) kept
  beside the schema and applied to it every time tools are generated, before
  `generate.ts` sees it. A schema read from a URL keeps its fixes when it is
  read again, and a large one is narrowed or corrected without anyone sending
  it whole. Edits are untrusted input like the schema: keys are set as own
  properties, `__proto__` is refused, and what an edit adds counts against the
  same node limit as a parsed document. An edit that no longer applies (the
  document moved on) fails the read and leaves the tools as they were, naming
  the edit.
- The schema text is kept in `openapi_spec`, with the edits, apart from the
  server row so neither the server list nor the gateway loads it. An uploaded
  schema is regenerated from that copy when the owner changes a setting.
  `openapi_spec.built_with` records the PCP version that built the tools; a
  boot under another version rebuilds them from the stored copy
  (`endpoints.ts: rebuildOutdatedEndpoints`, in the background), so an
  endpoint gets what a newer generator makes of its schema without being
  downloaded again. One that no longer builds keeps its tools and is tried at
  the next boot.

**Making a call** (`call.ts`, `request.ts`): `buildRequest` turns the
assistant's arguments into a request following the plan. Arguments the plan
does not name are refused. Path values are percent-encoded and never `.` or
`..`. Only declared header parameters are sent, never the ones PCP owns
(Authorization, Cookie, Host, hop-by-hop headers), and a header value cannot
carry a line break. The credential is added last, so no argument can replace
it, and the finished URL must still be under the base URL. A credential can
take several headers, each with its own secret (an API that wants a key and a
secret key, as an OpenAPI security requirement naming two `apiKey` schemes
says): the first is on the server row, the rest in `server_auth_header`. None
of them is ever offered as an argument, so no part of a credential passes
through an assistant, and every secret and header value is removed from the
answer. A schema whose requirement names a key header the endpoint does not
send is reported in its status. `executeCall` sends it with a timeout and a
cap on the answer, **without following redirects** (`fetch` would repeat a
custom header such as `X-API-Key` on the next host), turns the answer into a
tool result (JSON pretty-printed and, when small, as `structuredContent`; text
as it is; an error status as an error result), and removes the credential
from it before parsing, because an API that echoes a key back (in an error,
say) must not hand it to the assistant. A **file** (a successful answer of
any other type, a PDF or an image, or of a type the operation declares with a
schema of `format: binary`, which the plan keeps as `fileAnswers`) is kept
whole as the token's result (`keepBytes`) and answered as its handle,
`{file: {"$result", type, size, name}, note}`, the name from
`Content-Disposition` without a path, so execute, a program's `pcp.call`
and a wrapper pass it on without reading it; search's `returns` for its ref says so.
It is read up to its own cap, the smaller of `MAX_FILE_RESPONSE_BYTES`
(`openapi/limits.ts`) and the largest file PCP keeps (`resourceLimits()`),
and a larger one is refused, never cut (a `Content-Length` past it is refused
before any of it is read). Its bytes are not text to scrub: a file that holds
the credential, in any form the redactor takes out of text, is refused, the type is kept only as a plain
`type/subtype` without it, and the name is scrubbed; text declared as a file
is scrubbed like any text and kept as UTF-8. Without a keeper (no token), a
file is described, not dumped, as before.

**Where requests go** is the owner's choice, made once. The base URL is the
owner's own field when filled, otherwise the schema's first server, resolved
against the address the schema was downloaded from. A refresh never changes
it; it says in the status message when the schema now names another server.
A secret only ever goes to an address the owner chose: one they typed, or one
on the origin of the schema URL they gave. A schema downloaded from one origin
that names another is refused until the owner types the address; a schema file
has no origin, so with a secret the owner always types it; and attaching a
secret later to an address that came from the schema asks for it again. An edit
with the field left empty keeps the saved address and never takes the schema's
server, so a schema cannot aim the secret somewhere the owner did not choose.

**Signing in with OAuth.** An endpoint can send the owner's OAuth token
instead of a secret, for APIs that take only that (Google's, Microsoft
Graph, Spotify). Where to sign in comes from the schema: `openapi/oauth.ts`
reads an `oauth2` security scheme's authorization code flow (the only flow
where a person signs in; implicit, password and client credentials are not
used, and OpenID Connect discovery is not read) and the scopes the offered
operations require, or every scope the flow lists when none names one. The
sign-in and token addresses are stored on the row
(`oauth_authorization_url`, `oauth_token_url`) when the owner saves or
approves the endpoint, and only then: a later schema that moves them is
reported in the status, never followed, so the client secret and the refresh
token only go where the owner was shown. Saving new ones drops the tokens.

The flow is the MCP servers' (below), with the stored addresses standing in
for discovery: `upstream.ts: endpointDiscovery` gives the SDK an
authorization server whose metadata is those two addresses, with no issuer
(a schema names addresses, not the server's identity, so the sign-in
address's origin stands in for it, and the owner's client is bound to that),
and no resource indicator (a REST API names none, and providers that do not
know RFC 8707 refuse it). The owner's client works as for an MCP server, and
so do Google's sign-in defaults and the renewal notice.

A schema cannot say whether the provider lets an app register itself, so
without a client of the owner's, `startOAuth` asks the provider
(`upstream.ts: verifiedEndpointDiscovery`): it reads the authorization
server's metadata (RFC 8414) at the sign-in address's origin, only when the
owner chooses Connect, through the endpoint's address rule. The metadata is
taken only when its sign-in and token addresses are exactly the stored ones,
and then adds what the schema could not say (the registration endpoint, the
client authentication methods, the scopes), so PCP registers itself (RFC 7591)
as it does for an MCP server. Metadata that names other addresses is not used
(the status says where it pointed), and nothing read there ever replaces the
approved addresses; renewals read it the same way and fall back to the
approved sign-in when it cannot be read. Only then is the owner asked for a
client. Token requests go
through `openapi/transport.ts` under the endpoint's address rule, like its
calls. A call carries `Authorization: Bearer <token>`; a token that has run
out is renewed first with the refresh token, and a 401 gets one renewed token
and one more try (a refused request did nothing). A renewal the provider
refuses leaves the endpoint needing connecting, which the gateway answers
with a link to connect it. The token is redacted from what the API answers, like a
secret, and the `Authorization` header is never one of an operation's
arguments.

**Signed requests** (#228, `lib/core/signing/`). Some APIs want each request
signed rather than a secret sent: an HMAC over parts of the request with a
time, a nonce and often a short-lived token PCP fetches first (Tuya's cloud
and the many that copied it, HYXi's among them), AWS Signature Version 4, or
OAuth 1.0a. An endpoint of `auth_type` `signed` holds three things apart:

- **How it signs** (`signing/config.ts`): one of the built-in schemes, AWS
  Signature V4 (`sigv4.ts`, checked against AWS's own test suite; it signs
  every `x-amz-*` header the request carries) and OAuth
  1.0a with HMAC-SHA1 (`oauth1.ts`, RFC 5849's vectors; no three-legged
  sign-in, the token is one the owner already holds), or a **recipe**: a
  closed JSON shape over a fixed vocabulary of parts (method, path, query,
  body, a body hash, a header, the time, a nonce, the token, the key id, a
  literal), an HMAC and its encoding, the headers each value goes in, an
  optional token call (method, path under the base URL, a fixed body, where
  the token and its lifetime are in the answer) and the answer codes that
  mean "renew the token" or "your clock is off". No code, no template, no
  header PCP sets itself (`openapi/headers.ts`), every size bounded in
  `signing/limits.ts`. It is part of the definition, beside the schema
  (`openapi_spec.sealed_signing`, sealed under the vault key with
  `openapi_spec:<server id>:sealedSigning`, `signing/rows.ts`), copied to
  every instance by `applySpec`, and holds no secret.
- **With what**: the owner's secrets, per instance: the key id
  (`sign_key_id_secret_id`), the signing secret (`auth_secret_id`, never
  sent), and for the built-ins a token and its secret
  (`sign_token_secret_id`, `sign_token_secret_secret_id`). Each is found
  through `resolveSecretRef` with the use `signing` and the endpoint as its
  consumer, and listed by `secretUses` (via `signing`, the secret itself via
  `auth`).
- **The signing itself**: `upstream.ts endpointSigner` decrypts the secrets
  and builds a `RequestSigner` (`signing/signer.ts`); `endpoints.ts
callEndpointTool` hands it the finished request (method, URL, headers,
  body as sent) and adds the headers it returns last, so no argument can set
  one. A recipe's token call goes through the same `executeCall`, under the
  endpoint's address rule, without redirects; the token is kept in memory
  only (`signing/token.ts`, per endpoint and what it was got with, renewed `refresh_early_s`
  before it ends, at most `MAX_CACHED_TOKENS`), never stored. An answer code
  that says the token is no longer good forgets it and tries once more; one
  that says the clock is off is an error that says so. The key id, the
  secret and the token are scrubbed from every answer and error.

An assistant may propose one (`register_server` with `auth_type` `signed`
and `signing`: the scheme or recipe, `key_id` and, for the built-ins,
`token` and `token_secret`, each a secret by name); the permission page
shows the scheme in words and the recipe in full, and only the `secret` is
typed in there, so a key id or token the vault does not hold yet is asked
for first with `request_secret`. With `definition` the recipe is the
definition's and cannot be given. It never changes a credential afterwards:
`update_endpoint` takes no signing field. A linked repository carries the
recipe in format 7 (`auth: {kind: signed, signing}`), never the secrets, and
a change to it is never `textOnly`.

A fourth scheme, `jwt`, signs in with a short-lived JWT made with the owner's
private key (App Store Connect, a GitHub App, a Google service account). The
JWT, its signature and its exchange for an access token (RFC 7523, or
GitHub's installation tokens) are `@kaperkunde/jwt-auth`'s;
`signing/jwt.ts` only picks which of its settings an endpoint uses, and
nothing about JWTs or private keys is written again here. How it is made (a
preset, or `custom`: algorithm, audience, lifetime, fixed claims, the token
address) is the definition's, like a recipe. Whose key it is (`JwtValues`:
key id, issuer, subject, installation id) is no secret but the server's own,
so it is in its sealed values (`server-meta.ts`), checked again at each call,
and never in a linked repository's document. The private key is the
`auth_secret_id`; there is no key id secret. The package's token source holds
the key, so one is made per call and let go, and `signing/token.ts` keeps the
token alone. An exchange goes under the endpoint's address rule
(`tokenFetch`), without redirects, its answer bounded; a 429 there is a
`pcpThrottle`. A 401 from the API gets a new token and one more try. An
assistant proposes one with `signing: {scheme: "jwt", jwt, jwt_values}`, and
the owner types the key on the permission page. A linked repository carries
it in format 8.

Private addresses are allowed, as they are for MCP servers the owner adds:
only the owner sets a schema URL or base URL, and a self-hosted PCP often
talks to services on its own network. What an assistant proposes, an
endpoint or an MCP server, is public-only (below) unless the owner allows
private addresses as they agree, or later on its page. A multi-tenant host must add an address policy
before it lets anyone else set one: resolve the name, refuse loopback,
private, link-local and metadata ranges, and connect to the address it
checked.

## Registering and managing endpoints through the gateway

**Registering** is `register_server`, the same tool that adds MCP servers
and mail accounts, with an OpenAPI document as text in `openapi_schema` or by
its address in `openapi_url` (plus `spec_patches` to edit it, `url` for the
base URL, `read_only`, and a secret named by NAME, or `auth_type` basic with a
`username` and the password's NAME, or `auth_type` oauth for a document that
declares a sign-in, with `client_id` only for a provider that lets no app
register itself). Which of the four things a call proposes is its `kind`
(`mcp`, `api`, `jmap`, `imap`), inferred as before when it is left out, and
the rules for which arguments go with which kind are
`lib/core/register-rules.ts`: the refusals name what to pass instead, because
the assistant reads them. It is an assistant's request,
so it goes through the same owner approval as any other new server (below):
PCP reads the document when the request is made (downloading it, for a URL),
applies the edits, refuses one that cannot be used, and shows the owner the
address, where the schema came from, how many edits it has, the tool count
and operations, whether the tools can change things, and the secret that
would be sent. Nothing exists until they agree; then `executeRegister` creates the
endpoint, on, and adds it to the token's scope. With `definition` it is
another server of a definition the token sees, whose schema it takes
(Definitions and instances, below); `note` proposes the owner's note on
what it adds.

With OAuth the owner is also shown where they will sign in, where the client
secret goes and the redirect URI their client needs; the token goes to the
base URL, so that has to be named in the request, as for a secret. A
`client_id` (for an MCP server too) is the owner's client at a provider that
lets no app register itself, and its secret is a new secret the owner types
in on the approval page, which may be left empty for a client without one;
`secret` can name one they stored instead.

A secret is named, never sent. A name PCP does not hold yet (an MCP server's
or an API's) makes a request the owner agrees to on PCP's own page, like
every request, typing the value in there: it never passes through the
assistant's app. The value is saved as a new secret by the proposed name (a number is
added when that is taken by then) just before the server is made, and removed
again if making it fails; a secret of that name the owner added in the
meantime is used when they leave the field empty. The assistant is told the
name it was saved as, never the value. The owner's own forms work the same
way: the secret picker has "a new secret, entered here", saved with the
server or endpoint once everything else on the form has been checked. An assistant can write a
document from an API's documentation and register it in one call. What it
registers has `public_only` set (below) and cannot carry a secret unless the
owner approved that secret going to the address they were shown.

**Reading and changing** one afterwards is for a token the owner made with
"read and change API endpoints" (`api_token.manage_endpoints`, off for every
other token): two more gateway tools, `update_endpoint(endpoint, …)` and
`get_endpoint(endpoint, …)`. A schema is changed with edits (`add_patches`
adds to them, `patches` replaces them all) rather than by sending it again,
and read a part at a time: `get_endpoint`'s `spec_pointer` returns one value of
the edited document by JSON Pointer, and a value too long to include comes
back as its keys, to point further in with, so a schema of any size can be
read in steps under the answer's length limit (such a read leaves out what
the first one said). `include_problems` lists likely mistakes in the schema
that confuse assistants, each with the edits that fix it
(`openapi/lint.ts`); `register_server` names them too. The rules are in
`lib/core/endpoint-admin.ts`, and they exist because an assistant that can
change an endpoint decides where PCP sends requests:

- **Whose endpoint it is.** An endpoint is the assistant's while it sends no
  secret or token and is still limited to public addresses. It is the owner's
  once it sends one of their secrets or OAuth tokens, or they allow private
  addresses. The assistant can
  rewrite its own. On the owner's it can read it and turn read-only on, and it
  can ask (a permission request of kind `endpoint_change`) for a new name or
  description, edits, tool descriptions, or a new read of the schema URL: the
  owner is shown every new edit and description in full and what it does to
  the tools (added, taken out, changed, and a warning when a new tool writes
  with their secret), and only that is made, to the endpoint as it was when
  they were asked (`endpoint-admin.ts: applyEndpointChange`); a re-read
  schema must still be the document they were told about. Its address and a
  whole new schema stay the owner's alone: a new address could send the key
  somewhere else, and a new document is not something a page of lines can
  show them.
- **Nothing takes effect without the owner.** A registration waits for their
  answer. A change to an endpoint that other assistants can see (its words,
  schema or address, or read-only turned off) disables it until the owner
  enables it. Text an assistant writes reaches every other assistant through
  `search` (with a query or a ref) and the gateway's instructions, so it is the
  owner's to approve. Names cannot hold line breaks, which would otherwise
  start a line of their own in those instructions.
- **No credential changes, ever.** A secret only comes with a registration
  the owner approves, and then by name. `update_endpoint` accepts nothing that
  names a secret, a header or a template, and `get_endpoint` shows only
  whether headers are sent and what they are called. The writer these changes
  go through (`endpoints.ts: changeEndpoint`) writes only the columns it is
  given and never the credential, the schema's source, or public-only, so an
  owner changing those at the same moment is not overwritten and the rules
  above cannot be got around by what is passed in.
- **Secret names, never values.** The same option adds `list_secrets`: the
  vault's secrets by name, with their descriptions, their kind and what uses
  each (a server through its secret, a further header, its OAuth client or
  its tokens, and a wrapper whose definition has a place for it:
  `lib/core/secret-uses.ts`), so an assistant proposing an endpoint names a
  secret the owner already has instead of inventing one they would type in
  again. Where the owner said, it adds the sign-in a secret belongs to: the
  sites the browser types it at, the login name and note (opened by
  `secrets.ts openSecretDetails`) and the TOTP secret that goes with it. It
  reads no value's ciphertext and no dates, and a query and a cap bound it. Only a text secret is reused by its name; the name of an OAuth sign-in
  or an SSH key in `register_server` still means a new secret. When a
  registration reuses one, the owner's page says what already uses it, and
  so does the assistant's answer for a token with this option; for any other
  token that line is the owner's alone.
- **Public addresses only.** What an assistant registers has `public_only`
  set, and only the owner can clear it. Such an endpoint refuses loopback,
  private, link-local, carrier-grade NAT and multicast addresses, cloud
  host addresses and the IPv6 forms that wrap one (`isPublicAddress` from
  `@kaperkunde/security/net`, through `openapi/address.ts`), for
  its calls and for any schema download. The check is made on the address the
  socket connects to (`openapi/transport.ts` resolves the name itself, with
  the package's `publicLookup`, and
  checks every answer), so a name that resolves to a public address for a
  check and a private one for the connection cannot get through. The owner
  turns it off per endpoint, for an API on their own network, with the
  "Public addresses only" switch on its page (About, outside Advanced,
  anchored `#public-only`, `setServerPublicOnly`); the form under Advanced
  no longer carries it, and an update that leaves it out keeps it. A refused
  call's error ends with a link to that switch (`public-only.ts
withPublicOnlyLink`, added in `upstream.ts` where the server and PCP's
  address are known), for the assistant to hand the owner. It connects
  directly, not through an outbound proxy (a proxy does its own name
  resolution, which PCP could not check): a host that must use one has to turn
  this off for those endpoints, and the proxy's own egress rules are then what
  protect it. What a name resolves to is neither looked up at registration nor
  told to the assistant, so the tools cannot be used to map the owner's DNS.
  A literal private address is noted in the request the owner reads, and
  that request offers "Allow private addresses" (below).
- **Approved as downloaded.** A schema URL an assistant names is downloaded
  once, when it asks, from public addresses only and with no credential, and
  the copy is held (encrypted) on the request: the endpoint is made from the
  document the owner was shown, not from a second download. Afterwards
  (`mcp_server.spec_url_from_assistant`) a background re-read that finds a
  different document reports it and keeps the approved tools; the owner's
  "Re-read" takes it, and so does the assistant's `refresh_spec` while the
  endpoint is its own, which disables it until the owner enables it again.
  Whoever controls that address cannot add operations, or words every
  assistant reads, by changing the file. When a downloaded document does not
  parse, the assistant is told that much and not the parser's message, which
  quotes the text. An endpoint the owner reads from a URL they typed keeps
  following it, as before.
- **Bounded.** Fifty endpoints per vault, a schema per registration of at most the
  owner's limit (`resourceLimits().specBytes`, Settings → Resources, see
  "Large schemas" below), the same as an upload (it is held, encrypted and
  compressed, on the request until answered), a thousand edits and a million characters of them, 4 MB of
  stored tools per endpoint, twenty registrations and twenty changes per token
  per ten minutes, no JSON-RPC batches at the gateway (one POST would be many
  calls), and the catalogue a request loads leaves out tool schemas, which are
  read when a tool is described or called (but a wrapper's, whose calls its
  tier and level come from).
- **Large schemas (#141).** GitHub's whole REST description (14 MB as JSON,
  1,278 operations) registers by `openapi_schema`, by `openapi_url`, by an
  upload and by a repository's document. There is no fixed cap: the limit is
  `resourceLimits().specBytes` (a sixty-fourth of the machine's memory, 16 to
  64 MB, the owner's to set within what `checkResourceConfig` lets the machine
  spare at sixteen times the size). The download is streamed against it, the
  zod input has only the highest value the owner may set (`SPEC_TEXT_CEILING`;
  `endpoint-admin.ts` checks the exact one), and a linked repository's spec
  file and item are bounded by the same value (`repos/limits.ts`; one browse's
  total, `MAX_BROWSE_BYTES`, still caps what one read fetches). The node limit
  (`specNodeLimit`) follows it. Measured on GitHub's description: JSON parses
  in 70 ms; YAML took 3.1 s and 530 MB with the `yaml` package and 0.35 s and
  230 MB with js-yaml, which now reads schemas (core schema, no tags; aliases
  share values, so an expanding document is refused by counting its nodes
  before it is written out). YAML is turned into compact JSON text first,
  by `prepareSpecText` in a worker thread (`openapi/yaml-worker.cjs`, not a
  child process, so the desktop app runs it; memory capped by
  `resourceLimits`, 60 s limit): the loop's longest gap was 29 ms while
  GitHub's YAML was read, and everything after reads JSON. The worker's file
  and js-yaml are carried into the standalone output (`next.config.ts`,
  `scripts/standalone.test.ts`); where the file is missing the same
  conversion runs in place, slower for others and never wrong. The two latest
  conversions are kept ten minutes (no timer), so registration's repeated
  reads (preview, lint, create) do not read it again. A schema at rest is
  Brotli-compressed from 64 KB inside the sealed value (`spec-rows.ts`
  `packed`: 14 MB to 0.9 MB, rows from before still open), and so are a
  permission request's arguments (`sealed-args.ts`), so the waiting request
  and the endpoint hold about 1 MB each, not 14. The permission page shows
  the preview, never the schema. An edit (`applyPatches`) on a freshly read
  document works in place (`consume`) instead of copying it.
- A token limited to some servers only sees endpoints in its scope, and what
  it registers is added to that scope.

What remains is egress: an assistant with the right to register can have PCP
send data it holds to any public URL, as an operation's arguments, once the
owner has agreed to the endpoint and allowed the tool. Both are the owner's to
give, and tools ask first by default. And it can have PCP download a public
address it names, as a schema: what it learns back is whether that was an
OpenAPI document and, if so, what the owner would be asked, which matters
only for a service that trusts PCP's own address more than the assistant's.

## Definitions and instances

The same server can be in a vault more than once: one Coolify API on two
hosts, with two keys. What makes it that API is shared; where it is and how
PCP signs in there is not. So every MCP server, API endpoint and wrapper is
an **instance** of a **definition** (`server_definition`, `lib/core/
definitions.ts`), alone at first; so is every service (below, "Services":
its definition is what runs, its instance where).

- **Definition:** what the server is, as it could be shared, without an
  address, a secret or anything of the owner's: its own slug and name, the
  description, an endpoint's schema, its edits and where it is read from, a
  wrapper's programs, the tools' descriptions in the owner's words, and a
  `format_version` (1 until a change to the shape is not backward
  compatible).
- **Instance:** an `mcp_server` row with `definition_id`: its name and
  short name (what assistants call it), its address, its credential and
  secrets, its levels, whether it is on, its pace, read-only and
  public-only, and the owner's note.

**Where the shared content lives.** Each instance keeps a copy of what its
definition holds, where it was before definitions existed: the description
on its row, the schema and edits in its `openapi_spec`, a wrapper's program
in its `wrapper_spec`, tool descriptions on its `mcp_tool` rows. So every
reader (the gateway, the catalogue, calls, linked repositories, the export)
reads one row as it always did, and no data moved in the migration, which
only added the table and two columns and gave every existing server a
definition of its own (with the server's id). The definition row is the
identity and the description's authority. The cost is that every writer of
shared content must reach all instances, and they all go through
`definition-rows.ts` or the code that calls it:

- `endpoints.ts applySpec` (every way an endpoint's schema or edits are
  written: the owner's form, `changeEndpoint`, a re-read, a repository's
  change) gives the other instances the schema, the edits and where they
  are read from (`shareSpec`), and each rebuilds its tools with its own
  read-only setting and credential headers (`rebuildFromCopy`); then
  `shareDescription`.
- `servers.ts updateServer`, `changeEndpoint` and `wrappers/admin.ts
writeWrapper` share the description; a wrapper's program goes to the
  others' `wrapper_spec` and their tools are rebuilt.
- `servers.ts setToolDescription` (the owner's, an assistant's approved
  change, a repository's) writes the tool's description on every instance
  that has the tool, and `catalogue.ts storeTools` starts a tool new to an
  instance with the description the others have for it.
- A server made on a definition (`createServer`, `createEndpoint` with
  `definitionId`) takes the definition's description and, for an endpoint,
  the schema, edits and schema address another instance holds, never the
  ones it was given. Any other new server gets a definition of its own
  (`ensureDefinition`), as does a row that has none (an older export's).
- Deleting the last instance deletes its definition.

Mail and calendar accounts, SSH servers and the browser have no definition:
nothing of theirs is the same thing elsewhere but their address. Skills
have one implicit instance: the skill itself, which carries the owner's
note too.

**Clone** (the owner's alone, from an item's About card) makes another
instance of an MCP server or an endpoint: it asks for the name, the address,
how it signs in there (the source's way, with a secret of its own; a secret
goes only to the address typed on that page) and the note, and copies the
source's levels, for each token and for all tokens. A token limited to some
servers reaches it only once the owner adds it, as any new server. **Detach**
gives an instance a definition of its own with what it has now; there are
no per-instance overrides of shared content, so detaching is how one
instance differs. Editing shared content of a server with siblings says
first which servers it changes ("This changes 2 servers: gaaf, plekde") and
points at Detach.

**Merging.** Endpoints added before definitions (or separately since) are
offered as one: `findIdenticalDefinitions` groups endpoint definitions whose
schema hash, edits and tool descriptions are the same (only a schema hash
seen twice is looked at closer, as the bell reads this on every page), and
the bell says "Two API endpoints have the same schema: merge them?". The
merge page shows each definition and its servers; the owner picks the one
kept and its name, and `mergeDefinitions` makes the others' servers its
instances (they take its description and schema address; addresses,
credentials, levels and notes stay) only while the group is still what the
page showed (its key). "Keep them apart" stores the group's key in a
setting and the offer goes away.

**An assistant's endpoint.** Text and edits on an endpoint reach every
assistant, so `endpoint-admin.ts` counts an endpoint as the assistant's only
while it and every other instance of its definition send no secret and are
limited to public addresses: one shared with an endpoint of the owner's is
the owner's, and a change to what they share is an `endpoint_change`
request that names every server it changes. A change to the shared content
of an assistant's own endpoints, made switched off, switches every instance
off.

**What an assistant may propose.** Merging stays the owner's alone. The rest
an assistant may ask for, each a permission request (by link, with
`check_permission`) that writes nothing until the owner agrees and then only
what they were shown:

- **Another server of a definition** (Clone): `register_server` with
  `definition` (an MCP server or an endpoint) and `create_wrapper` with
  `definition` (a wrapper), naming a server the token sees by its short name
  (or its definition's). The request brings only the instance's own part (a
  name; for a server its address, sign-in and read-only switch, under the
  usual register rules: public addresses only, a secret by name typed in by
  the owner); the description, schema, edits, a wrapper's program and the
  tool descriptions are the definition's, and the register rules refuse
  them alongside it. The owner sees which definition and its servers, the
  tools as the definition's schema makes them (a wrapper's programs in
  full) and the note. Nothing is copied onto the request but a fingerprint
  of the definition (`definitions.ts definitionBasis`: description, schema
  hash and edits, wrapper program, tool descriptions); the server is made on
  the definition (`createEndpoint`/`createServer` with `definitionId`, the
  wrapper's row pointed at it) only while that fingerprint holds. Unlike the
  owner's Clone, no levels are copied: its tools ask first, as any new
  server's.
- **Detach**: `detach: true` on `update_endpoint` (an endpoint or an MCP
  server the token sees) or `update_wrapper`, in a call of its own, as an
  `endpoint_change` or `wrapper_change` request (action `detach`) that says
  which servers it shares with and that nothing else changes; approved, it
  is `detachServer`, only while the server and its definition are as asked.
- **The owner's note**: `note` on `update_endpoint` (an endpoint or an MCP
  server; nothing else of an MCP server is an assistant's to change) or
  `update_wrapper`, in a call of its own, `note` on `register_server` and
  `create_wrapper` for a new server, and for a skill the memory tool's
  `/skills/<name>/.note` (create proposes one, delete proposes taking it
  away; no file of a skill can have that name, and it is never in SKILL.md).
  A change is a `note_change` request (`personal-notes.ts proposeNote`) that
  shows the note before and after, whole, checked as the owner's own is; it
  is written only over the note the owner had when asked.

**The owner's note** (`personal-notes.ts`) is one line of at most 300
characters, nothing in it that does not show on screen, encrypted under the
DEK with `mcp_server:<id>` (a server) or `skill:<id>:note` (a skill) as
associated data, and written only from the owner's pages or, as an
assistant proposed it, once the owner read it whole and agreed. It is never in a
repository document or anything else shared, and not part of a skill's
SKILL.md. Assistants that see the server or skill read it as the owner's
note, after the description: the instructions' server and skill lines
(`… (N tools) Owner's note: …`, cut to 120 characters), a line per server
or skill under `search` results (it counts toward
finding the server, too), the head of `list_tools`, `search`'s ref
(`ownerNote`, beside `serverName` and `serverDescription`; a skill's under
its frame) and `check_server`. The owner wrote it, so it may stand in the
instructions as the descriptions do.

**About card** (`item-about.ts`, `components/item-about.tsx`): every item's
page (a server of any kind, a skill) says its type and definition, its
source (Local, `owner/repo/path`, or "Imported from owner/repo@commit",
with View in repo), its sync (Local only, Synced, Pending review, Modified
locally, Update available or Sync error, with Sync now, Pull update,
Review, or Review and push), its sharing (Private, or Public while it is in
a repository GitHub says anyone can read) with a Share switch that opens
the push's review, its instances with Clone and Detach, and the note. A
server's link is its definition's: the link of any of its instances counts.

## Mail accounts

A mail account is a server row of kind `jmap` or `imap` with a fixed set of
tools (`lib/core/mail/tools.ts`), the same names and answers for both, so an
assistant learns one set: `list_mailboxes`, `search_emails`, `get_email`,
`get_attachment`, `move_email`, `mark_email`, `delete_email`, `send_email`,
`create_draft`, `create_mailbox`, `rename_mailbox`, `delete_mailbox`, and on
JMAP `get_thread`, `list_identities`, `get_vacation_response` and
`set_vacation_response`. It is a fixed set on purpose, not the protocol passed
through: there is no tool that takes a raw JMAP method or IMAP command, so
every change an assistant makes is one these rules were written for. Which
ones an account has depends on read-only (the tools that change mail are left
out, and refused if called anyway), on whether it can send (JMAP: the session
offers submission; IMAP: the owner gave an SMTP server; `set_vacation_response`
counts as sending, since the server sends its text to whoever writes in, and
goes with `send_email`), and for the automatic reply on whether the JMAP
session offers `vacationresponse`.

`move_email`, `mark_email` and `delete_email` take `id` or `ids` (up to
`MAX_BULK_EMAILS`): one email answers as it always has, several answer with
`done` and `failed`, and one email's refusal stops no other (JMAP: one
`Email/set`; IMAP: one UID MOVE or STORE per mailbox). `mark_email` also sets
answered and adds or removes keywords, which every summary lists and
`search_emails` filters on; the keywords the flags carry (`$seen`,
`$flagged`, `$answered`, `$draft`) are left to the flags. `search_emails` with
`all_mailboxes` looks in every mailbox but Trash and Junk (JMAP:
`inMailboxOtherThan`; IMAP: All Mail alone where the server has one, else
each selectable mailbox but the Flagged and Important views in turn, at most
`MAX_SEARCH_MAILBOXES`, merged by date and paged only to
`MAX_SEARCH_ALL_WINDOW`). A JMAP mailbox's `path` is its names from the top
joined with `/`, so a folder is named by path as on IMAP.
`delete_mailbox` removes only an empty mailbox with no role and none inside
it (`checkDeletable` in `mail/mailboxes.ts`); JMAP's `Mailbox/set` destroy
goes with `onDestroyRemoveEmails: false`, so the server refuses too if mail
arrived in between, and IMAP's DELETE, which would take mail with it, is sent
only after the listing's count said empty. `rename_mailbox` renames or moves
one, never into itself or one inside it, and never the inbox; on IMAP the
emails inside get new ids, since an id carries its mailbox's path. `create_draft` is
`send_email`'s arguments and email, recipients optional, written into Drafts
(the drafts role, or a mailbox called Drafts) marked as a draft and seen, and
sent by nobody: a separate tool so the owner can allow drafting without
allowing sending. It needs no submission or SMTP server. `mcp_tool.operation`
is null; a call is dispatched by name. An assistant can propose an account
through `register_server` (below); only the owner changes one, and the
endpoint tools do not touch them.

**Who an email goes from** (`mail/sender.ts`). The arguments of `send_email`
and `create_draft` name at most a JMAP identity by its id, and mostly nothing,
so the request to the owner says the address in a `From:` line. PCP works it
out when it asks: an IMAP account's is its From address or user name; a JMAP
account's is the identity named, else the one with the From address the owner
set, else the first (`mail/identity.ts`, which writing the email uses too),
read with `list_identities` through the account's own limits, for at most
`SENDER_LOOKUP_MS`. It is kept with the request (`senders_ciphertext`, sealed)
and the call is held to it: the identity shown is named in the call, and where
there is none the address is compared again, so a default changed since sends
nothing from elsewhere. When the mail server does not tell, the owner is asked
all the same, with a warning that the address is not known, and a knock cannot
allow it. A run's request (#226) says it for each email it declares, as the
account is set then: the program may name another identity where the
declaration leaves that free, and the line says so. A wrapper's request does
not, as its program works out its calls when it runs.

**Proposing one** is `register_server` with kind `jmap` or `imap`, a `url` (a
JMAP server's origin or session URL, or an IMAP host), `smtp_url` and
`mail_from` for IMAP sending, `read_only`, and an `auth_type`: `basic` (a
`username` and the NAME of a secret holding the password), `header` (a bearer
token's secret) or `oauth`. It is a permission request like any new server:
`summarizeRow` shows the owner the protocol, the addresses, the user name, how
PCP signs in and whether it can change mail, a password or token PCP does not
hold yet is typed in on the approval page (labelled with the user name, saved
under the proposed name, never in the conversation), and `executeRegister`
creates the account with `createMailAccount` and reads its tools, or answers
an OAuth account with the link to connect it. A JMAP address is completed (a
server's origin gets `/.well-known/jmap`) and looked at before the owner is
asked (`mail/probe.ts`): a GET with no credential, public addresses only and
no redirect followed. A wrong address is refused at once, with where a
redirect pointed; a private or local address is not looked at, and the owner
is told so, because only they should send credentials into their own network.
IMAP is not looked at (a connection without a login shows little), but the
names of its IMAP and SMTP servers are resolved (`openapi/address.ts:
privateHostsNote`) and one on a private or local address is flagged to the
owner the same way. That line is the owner's alone (`PermissionView.ownerOnly`):
the assistant's copy of the request leaves it out, so proposals cannot be used
to learn what the owner's DNS holds.

`upstream.ts` builds the credential and hands it to `mail/accounts.ts` as a
`MailCredential`: the `Authorization` header for JMAP, the login for IMAP and
SMTP, and the values to remove from every answer. Nothing under `mail/` reads
a secret. Authentication is `basic` (a user name, in `auth_username`, and a
secret: Basic for JMAP, LOGIN for IMAP and SMTP), `header` (a bearer token,
JMAP only) or `oauth` (JMAP only).

**JMAP** (`mail/jmap.ts`): `url` is the session URL the owner typed. Reading
the account GETs it with the credential, and the API, download and upload
addresses it names are accepted only on that URL's origin, so the credential
goes nowhere the owner did not type; the URL is `https://`, or `http://` only
for a private, loopback or link-local address or a name that resolves only to
those (`requireEncryptedOrPrivate` when it is saved or proposed, and every
request again, to the address the socket connects to); they are kept (`mail_api_url`,
`mail_download_url`, `mail_upload_url`, `mail_account_id`,
`mail_submission`) and forgotten when
the address or sign-in changes. Redirects are never followed: PCP names
where the server pointed, for the owner to enter instead. A call is one or
two POSTs of method calls. Sending uploads each attachment to the upload
address first, then creates the email in Drafts with the blobs attached and
submits it in the same request, moving it to Sent when it went. That move is
the server's own Email/set (`onSuccessUpdateEmail`, RFC 8621 7.5), answered
under the submission's call id after the submission's answer: `jmapRequest`
takes a call's answer as the first under its id named after its method, and
keeps any other apart (`implicitKey`), so the move's answer never reads as
the submission's and a failed move only means the copy stayed in Drafts. A
reply then marks the email it answers (`$answered`, `\Answered` over IMAP),
after the send, and says whether it could. A draft is the same Email/set
into Drafts with no EmailSubmission after it, and marks nothing.

**IMAP** (`mail/imap.ts`, on imapflow and nodemailer): `url` is
`imaps://host:port`, or `imap://` for STARTTLS; `smtp_url` the same for
SMTP. A connection that is not encrypted after it is made is dropped, and
STARTTLS is required, never optional. An account keeps one signed-in
session for its calls (`mail/imap-pool.ts`, after the SSH pool; deleting or changing the account drops it, and PCP has no shutdown hook that closes the pools, as the SSH pool has none): a call leases
a connection, works and hands it back without a LOGOUT, so a call costs a
command, not a TCP and TLS connect, a login and a logout (against a server
that takes seconds for each, a call took over a minute). Opened only by a
call that brings the login in its request, never in the background; at most
`IMAP_MAX_CONNECTIONS` per account (2), the others queue for one within the
call's own time and share it; closed when idle two minutes (a timer only
closes) or ten minutes old, when a command broke it, when the server closed
it, or when a NOOP asked of one that sat 30 seconds goes unanswered; keyed by
the account and a hash of its address and login, so a changed password,
address or secret starts over (as does a time limit the owner raised past
the usual minute, which the socket must wait for: see "The call gate").
Anything else that asks the server for less:
the mailbox names every call needs to find a mailbox by role come from a LIST
without STATUS, kept 30 seconds per account (only `list_mailboxes` asks for
counts, and a delete of a mailbox asks STATUS of that one); a search with no
filter fetches the newest page by sequence number from the count SELECT gave
instead of UID SEARCH ALL (an expunge between the SELECT and the FETCH can shift that page by one row); a LOGOUT never waits more than 3 seconds before the
socket is closed. The time each phase took (connect, login, select, command,
logout) and what the server said by itself ([ALERT], [THROTTLED], BYE,
scrubbed of the login, addresses and links, cut short) are kept in memory
only, a small ring per account (`mail/diagnostics.ts`, `mailDiagnostics(serverId)`),
never on disk. A server's own "slow down" (IMAP `[THROTTLED]`, a BYE or
`[LIMIT]`/`[UNAVAILABLE]` that is about rate, JMAP HTTP 429 or the
`maxConcurrentRequests` limit error, CalDAV 429 or 503 with Retry-After)
comes out as an Error carrying `pcpThrottle` (`lib/core/throttle-signal.ts`)
for the call gate to read, and so does an answer that went through with its
lines marked `[THROTTLED]` (Gmail, throttling an account, answers OK but
seconds late each time; `noticeThrottle`), even one that came back after the
call's time limit, as `slow`: a request to go slower, which keeps the answer
and never refuses the account's calls (the call gate below). Idle sessions
are kept 10 minutes and checked with a NOOP that may take 20 seconds, so a
throttled account, whose every answer is late, keeps its session rather than
signing in again (half a minute) for each call; JMAP also keeps to the session's
`maxConcurrentRequests` and `maxCallsInRequest` once it has read them. An
email's id is `<uid>.<uidvalidity>.<mailbox path>`, so an id
from before a mailbox was rebuilt is refused rather than naming another
email. Sending goes over SMTP, attachments included, written by nodemailer.
The copy in Sent (Bcc kept) is the account's setting, `mailSaveSent`:
`never`, `always` (appended at once), or `auto`, the default: many SMTP
servers (Gmail's, Outlook's) file their own copy, so PCP first looks for it
among the newest 15 emails in Sent, by the Message-ID (or Outlook's
`X-Microsoft-Original-Message-ID`) in their headers rather than a SEARCH,
which lags on Gmail, at 0, 1, 2, 3, 5, 7.5 and 10 seconds, and appends only
when it is not there. What it finds is kept as `mailServerFilesSent`, which
stretches the next look to 15 seconds for a server that files its own and
shortens it to 3 for one that does not; it is forgotten when the address or
user name changes. A copy the server files after the look makes two, and
nothing deletes either. The look runs once the call has answered (`savedTo`
is `"pending"`), inside the same request: the call hands it to
`lib/core/after-answer.ts`, whose scope the gateway's route and the owner's
answer to a request open and drain through Next's `after()`, on a connection
with the login the call already holds, leasing a session of the account's
pool; nothing is stored or timed past the request. Where no scope is open, the look runs in the call, for 10
seconds at most. A draft is the same message,
appended to Drafts with `\Draft` and `\Seen` and sent nowhere; its id comes
from APPENDUID, and is null without UIDPLUS.

**What an assistant gets back** is JSON PCP writes: addresses, dates, flags,
the text of a body (the HTML one made plain when there is no text one) and
the list of attachments. `get_attachment` downloads an attachment of any
kind, up to 10 MiB, and keeps it for the token as a file (below): the answer
gives its handle, and a text one's first 20,000 characters too, scrubbed of
the credential. A body longer than 20,000 characters is kept the same way.
`send_email` and `create_draft` take kept results as attachments, read before
anything connects (at most 10, 20 MB together), so an attachment read from one
account can be sent from another. Delete moves to the
Trash and nothing deletes for good. Over IMAP a move (and so a delete) is
refused on a server with neither MOVE nor UIDPLUS: imapflow would copy and
then expunge, which erases every email in the folder already marked deleted.
Failures: refused credentials mark the
account `auth_required` (with OAuth, "needs connecting"), an unreachable
server `error`; a request the server refuses (no such email or mailbox) is
an error answer and leaves the account as it is.

**OAuth** uses the same Connect flow as an MCP server (below), discovering
from the session URL, registering PCP when the server lets apps and asking
for `offline_access` (the SDK adds it when the server lists it) so the
connection can be renewed. PCP makes a mail account's calls itself rather than
through the MCP SDK's transport, so its bearer token comes from `credential()`
in `upstream.ts`, as an OAuth API endpoint's does (`endpointToken`): renewed a
minute before it runs out, and once more when the server refuses it. When that
fails the account needs connecting, and the gateway answers with the link to
connect it.

## Calendar accounts

A calendar account is a server row of kind `caldav` with a fixed set of tools
(`lib/core/caldav/tools.ts`), shaped around what an assistant is asked to do
rather than around WebDAV: `list_calendars`, `list_events`, `get_event`,
`find_free_time`, `create_event`, `update_event`, `delete_event`,
`list_reminders`, `create_reminder`, `update_reminder`, `complete_reminder`,
`delete_reminder` and `create_calendar`. No tool takes a WebDAV method or
raw iCalendar, and none adds attendees: a server that schedules (iCloud does)
would email them invitations. Read-only leaves out the tools that change
anything, and refuses them if called anyway. `mcp_tool.operation` is null; a
call is dispatched by name. Only the owner changes an account; an assistant
can propose one through `register_server` (kind `caldav`).

**Finding the calendars** (`caldav/client.ts`): `url` is what the owner
typed, a CalDAV server (`https://caldav.icloud.com`) or a home on it. PCP
asks it for `calendar-home-set`, or for the `current-user-principal` and then
the principal's home (RFC 4791 6.2.1, RFC 5397); a server root that answers
404 or 405 is asked at `/.well-known/caldav` (RFC 6764). Redirects are
followed only there, on the same origin, at most three; any other is named
for the owner to enter instead. The home is kept (`dav_home_url`), found again
when the address or sign-in changes, and once more when it answers 404. Every
address a server names (the principal, the home, an object's href) is taken
only on the typed origin, or over `https://` on a host under the typed host's
own domain (`caldav/addresses.ts: acceptedAddress`): iCloud answers at
`caldav.icloud.com` and keeps each account's calendars on
`p<n>-caldav.icloud.com`. The domain is told by the public suffix list, its
private part included: a typed host that is itself a registrable domain
(`example.com`, `example.co.uk`, `you.duckdns.org`) allows its own origin only.
A kept home is checked against the same rule before it is used, and a home on
another host is reached on public addresses only.
`http://` is for a server on the owner's own network only, checked when the
address is saved or proposed and on every request, as a JMAP session URL is.

**Reading**: the calendars are one PROPFIND (depth 1) on the home: their
names, what each holds (`supported-calendar-component-set`: events, reminders
or both), color and order (Apple's), time zone and whether this sign-in may
write (`current-user-privilege-set`). Events between two times are a
calendar-query REPORT with a time range; reminders one for VTODO, asking the
server for the open ones (no COMPLETED) and for all of them when it does not
take that filter. Answers are capped (8 MB a REPORT, 1 MB an object) and read
as untrusted XML (`caldav/xml.ts`: fast-xml-parser, no document type,
character references decoded once, as iCloud writes `&#13;`). One calendar
that cannot be searched is listed under `skipped`; the others still answer.

**Time** (`caldav/zones.ts`, `caldav/ical.ts`): iCalendar writes most times
as a wall clock in a named zone, and a recurring event repeats in that wall
clock across summer time. ical.js parses the objects and steps through
recurrence rules in wall time; PCP turns wall times into instants itself, an
IANA TZID through Node's Intl database (also behind a prefix such as
`/mozilla.org/…/Europe/Berlin`), any other (an Exchange name) through the
VTIMEZONE the object carries, never through ical.js's global registry, so one
server's VTIMEZONE never changes how another account's times read. A floating
time or a date is read in the calendar's time zone, else the `timezone`
argument, else the machine's. A series expands with its EXDATEs taken out and
its exceptions (RECURRENCE-ID) in place of the occurrences they change, an
UNTIL in UTC bounded by its instant, at most `MAX_RECURRENCE_STEPS` steps.
Each occurrence of a series carries `occurrence`, its original start (a date,
or a UTC instant), which the tools take back to change or delete that one
alone. Answers give times in ISO 8601 with their offset, an all-day event as
dates with its last day inclusive.

**Writing** (`caldav/compose.ts`): a new event or reminder is a calendar object
of its own (`<UUID>.ics`), PUT with `If-None-Match: *`; a change reads the
object, changes it and PUTs it back with `If-Match` and the ETag read, so a
change made in between is never overwritten (412 is an error answer saying to
read it again); a delete sends the ETag too. A change is made to the object as
the server sent it, so what PCP does not know about (attendees, another app's
properties, attachments) stays. Times PCP writes are in an IANA zone with a
VTIMEZONE made from the same database (yearly rules where the zone follows
one, its changes year by year otherwise), or dates for all-day values; an
UNTIL is a UTC time for a timed series. One occurrence changed (`scope`
"this") becomes an exception; a new start for one occurrence said for the
whole series ("all") moves every occurrence by as much; `recurrence: null`
ends a series with its exceptions. Deleting one occurrence is an EXDATE.
Moving to another calendar writes the copy first and deletes the original
after, so a failure in between leaves two, never none. Completing a repeating
reminder moves its due date (and its alert) on to the next occurrence and
keeps it open, as Apple's Reminders does. `create_calendar` is MKCALENDAR in
the home with one component.

**iCloud**: an app-specific password (the Apple ID's own is refused, and the
account's status says so), `https://caldav.icloud.com` as the address. iCloud
serves over CalDAV only the reminder lists it keeps as tasks; lists upgraded
in Apple's Reminders app since iOS 13 are not there, and the tools say so when
an account has no reminder list.

`upstream.ts` builds the credential (`DavCredential`, the same shape as a
mail account's): Basic for a login, a bearer header, or an OAuth token from
`credential()`, renewed once when the server refuses it. Nothing under
`caldav/` reads a secret, and every answer is scrubbed of the credential.
Failures: refused credentials mark the account `auth_required` (with OAuth,
needs connecting), an unreachable server `error`; a request the server refuses
(no such event, a read-only calendar, a changed object) is an error answer and
leaves the account as it is.

**Proposing one** is `register_server` with kind `caldav`, a `url`
(`caldav.icloud.com` alone means `https://` and the root), `read_only` and an
`auth_type` (basic, header or oauth, never none; no header of its own). It is
a permission request like any new server: `summarizeRow` shows the owner the
address, the user name, how PCP signs in and whether it can change things; a
password PCP does not hold yet is typed in on the approval page; and
`executeRegister` creates the account with `createCalendarAccount` and finds
its calendars. Nothing connects before the owner agrees; a host on a private
or local address is flagged to the owner alone, as for IMAP.

## SSH servers

An SSH server is a server row of kind `ssh` (`url` is `ssh://host:port`,
`auth_username` the login) whose one tool, `run_command`, runs one command per
call with `exec`: no shell session kept between calls, no terminal, no
agent, no file transfer but a storage folder's SFTP (below, [Storage
folders](#stores-and-storage-folders)), and no forwarding but the outbound channels of an
exit or a service (below, [Exits](#exits) and [Services](#services)). Only the owner adds one, on the
Servers page; `register_server` has no kind for it, because a shell on a
machine is more than an assistant should be able to ask for in a sentence.
`run_command` asks the owner first by default like every tool, and the
permission page shows the command and its standard input in full (under Show
everything when the lines cut them short), with `stdin_base64` read as text
too when it is UTF-8; a kept result's handle is described, not shown.

The protocol is `ssh2`'s (`lib/core/ssh/client.ts`), in pure JavaScript: pnpm
does not build its optional native parts (it is not in `allowBuilds`), so the
desktop app gains no native code, and Next keeps it out of the bundle
(`serverExternalPackages`). PCP narrows it to modern algorithms (curve25519 or
ECDH and SHA-2 group exchange, Ed25519, ECDSA and RSA-SHA2 host keys,
ChaCha20-Poly1305, AES-GCM and AES-CTR with SHA-2 MACs); `ssh2` adds strict key
exchange (the Terrapin countermeasure) to any offer. The desktop app offers the
AES ciphers only: Electron's crypto has no plain ChaCha20.

- **PCP's own key.** Adding a server makes an Ed25519 key for it
  (`ssh/keys.ts`). The private half is a managed secret of kind `ssh_key`
  (`ssh/<server id>`, in `auth_secret_id`, auth type `key`), encrypted like
  every secret and decrypted only in `upstream.ts`, for one connection; the
  public half is on the row (`ssh_public_key`) and on the server's page, for
  the owner to put in the login's `authorized_keys`. PCP signs in with that
  key alone: no password, no keyboard-interactive, no agent. The owner can
  have PCP make a new key; deleting the server deletes the key.
- **The host key**, pinned on first use, by the owner. The first connection
  the owner started (adding the server, **Check sign-in**, forgetting the
  key) that finishes a key exchange stores the key the server proved it
  holds (`ssh_host_key`), whether or not signing in then works, so it is
  usually pinned when the owner adds the server, and the page shows its
  fingerprint to compare with the server's own. A call an assistant makes,
  or the gateway reading the tools again, never pins a key and does not
  connect while there is none: whoever answered first would otherwise be
  the key every later call trusts. It answers with the server's page. `ssh2` asks `hostVerifier` before it
  checks the server's signature, so the key is kept only after the
  `handshake` event, never from inside the verifier. From then on any other
  key is refused before signing in; the owner can forget the pinned key
  after changing it on purpose, and a new address forgets it too. The pin is
  written only while the row still has none and the same address.

**A call** (`ssh/hosts.ts callSshTool`) checks its arguments before anything
connects (`ssh/tools.ts`: the command, at most 16 KB and no NUL; standard
input as text or base64, at most 1 MB, which a kept result's handle can stand
for, resolved in `upstream.ts`; a timeout of 1 to 600 seconds), connects,
signs in and runs it, and answers with the exit code (or the signal), stdout
and stderr. Output is capped at 1 MB together; past that, or past the
timeout, PCP sends the session a TERM signal (which OpenSSH honours for every
login but root), closes the connection and answers with what came so far,
saying so. A key the server turns down or a host key that is not the pinned
one is answered with the server's page in PCP, for the owner; a server that
cannot be reached is an error. Limits are in `ssh/limits.ts`. The test server
(`ssh/fake-server.ts`) is `ssh2`'s own server. The request log keeps the call
by name like any other, never the command or its output.

**Channels for exits and services** (`ssh/client.ts openChannel`) are the
one forwarding PCP does: direct-tcpip channels from the SSH server to an
address and port the exits module checked from the exit's side, to the
loopback port of an exit container PCP started itself, or to a port a
service PCP started publishes there, at the address it is bound to
(`services.ts serviceDial`, below), on one long-lived connection per server
(keepalive every 15 seconds, closed after 5 minutes without a channel, at
most 128 channels and 32 connections; `ssh/limits.ts`). Never remote
forwarding (`tcpip-forward`), never a Unix socket (streamlocal), never the
agent or X11; a channel the server opens towards PCP is refused. A
connection is made only on a host whose key the owner pinned and only with
the key a request handed in (`upstream.ts openExit`, `serviceTunnel`,
`serviceConnection`); without one (the
browser's exit proxy, between requests) only an open connection is used, so
nothing reconnects in the background. A server that refuses the channel
("administratively prohibited": `AllowTcpForwarding no`, or `restrict` /
`no-port-forwarding` on PCP's key) is said to, in those words. A changed
address, login, host key or PCP key closes the server's connection, and so
does turning the server off or removing one of its exits. The
long-lived connection sets TCP_NODELAY: its traffic is many small requests
and answers (SFTP's, a proxy's handshake), and Nagle's algorithm held each
for a delayed acknowledgement.

## Stores and storage folders

A store (a storage root in code, `lib/core/storage/`) is a place assistants
keep files in: a storage folder on one of the owner's SSH servers (backend
`sftp`), or PCP's own store in its data folder (backend `local`,
`<data>/storage/<server id>/`). Each is plain (the files as they are, which
other apps such as Samba, Finder or the Files app read too) or encrypted
(below), and the owner converts one either way. A storage folder the owner
adds is encrypted unless they choose plain on its add form (`newStoreMode`,
with a store key made with it); one from before stores stays plain until
they convert it. Everything below about a
storage folder's SFTP and confinement holds for both modes; an encrypted
store adds a layer between the tools and those files.

**PCP's own store** is made by PCP, one per vault (`ensureOwnStore`): at
setup, and for a vault from before stores on its first gateway request or
the owner's Servers page. It is encrypted from the start, has no SSH
server and no key to open (`localConnect` is the machine's file system as a
`RemoteFs`, `storage/local.ts`, its errors as SFTP's status codes), and
cannot be removed or pointed elsewhere. What it may hold is a resource limit
(`resourceLimits().storeBytes`, a quarter of the disk PCP keeps its data on
by default, set on Settings → Resources), counted as the sealed objects'
sizes in the index (`storage/quota.ts`); a store on an SSH server has that
server's disk as its bound.

**Encrypted stores.** The SSH server or the data folder holds only opaque
objects, `.pcp-store/<two hex>/<object id>` with random 128-bit ids; the
names, folders, sizes, types and times are the index, `storage_entry` (one
row per file or folder: its folder's id, a keyed hash of its name there for
lookups and uniqueness, `nameKeyOf`, and its meta encrypted under the vault
key as `storage_entry:<id>`). Keys come in two layers (`storage/crypt.ts`,
pure): the store key, random, wrapped under the vault key as
`storage_store:<server id>` on `storage_root.store_key`; and each file's key,
random and new for every write, wrapped under the store key as
`storage_object:<server id>:<object id>` on its entry, so a key moved to
another object or store does not open. The content is a header (`PCPS`,
format 1) and 64 KiB chunks, each sealed with AES-256-GCM under the file
key, its nonce the chunk's index and its associated data the object's id,
the index and whether it is the last chunk: a file streams in and out a
chunk at a time, a range (a download's, a preview's) opens only the chunks
it covers (`sealedRange`, `decryptStream`), and a chunk changed, swapped
(within the object or from another), cut off or followed by more is
refused. A write seals the file under a part name, renames it into place,
and only then points the index at it, in one transaction that also lets go
of the object it replaced; until then the object is in `storage_pending`,
which the next request that opens the store sweeps once it is old (and the
cleanup, for PCP's own store, which needs no key for that). Decryption
happens only inside a request: the store key is unwrapped with the request's
vault key, and nothing of a file is kept but what is being read. An export
carries the store rows, their wrapped keys and the index, never a file:
the objects stay where they are, and a restore elsewhere has the index of
files it cannot read until the data folder (or SSH server) comes with it.

**Converting** (`storage/convert.ts`) is the owner's alone, on the store's
page, one batch a request (`CONVERT_BUDGET_MS`, `CONVERT_BATCH_FILES`),
never on a timer. Encrypting walks the plain folder deepest first, seals
each file into the index and only then removes it, and removes each folder
once it is empty; making it plain writes each file back under its name
(with part file and rename, as `save_file` does) before its entry and object
go, and removes `.pcp-store` with the last. While `storage_root.converting`
is set every tool and the file browser refuse the store, so nothing changes
it between batches; a batch cut short is picked up where it stopped, and a
file a cut-short batch had already carried over is recognised by name, size
and content (both copies are read). Another file under that name, even of
the same size, is never taken for it: both stay, and it is named. Links and anything else that is not a file or folder stay where
they are and are named. An encrypted store with files cannot be removed
until it is made plain or emptied: its files go with its keys.

**PCP's own tools for stores.** `list_folder`, `find_files`, `get_file`,
`save_file`, `make_folder`, `move` and `delete` are also top-level tools at
`/mcp` (`gateway.ts`), taking the family's arguments and `store` (a store's
short name; without it, PCP's own). They are the default way in, not a second
implementation: the tool named is the store server's own, run through the
same path as `execute_<tier>` (`callResolved`: the token's level for that
server's tool, blocked refused, ask a permission request, the arguments
checked by the one validator, the tier at most the top-level tool's own),
and logged under the store's server and tool.

A storage folder is a folder on
one of the owner's SSH servers that assistants work with files in. It is a
server row of kind `storage` (`url` the fixed `pcp:storage`) with a
`storage_root` row beside it: the SSH server (`host_id`, null once that is
deleted, when the folder says so and PCP no longer reaches it), the folder's
absolute path, whose files the owner wants these to be (`write_as`) and the
umask for what PCP makes (`umask`, 002 by default, so a Samba share's group
sees ordinary files). Being a server, it has levels, tiers, read-only,
pacing and search as any other; it has no definition, and it is
never an item in a linked repository. Only the owner adds one, from the SSH
server's page, and changes it on its own; `register_server` has no kind for
it, as for the SSH server itself. Its rows are exported and wiped with the
vault.

**SFTP, confined to the root.** The files travel over SFTP on the SSH
server's long-lived connection (`ssh/client.ts openSftp`): the subsystem is
opened only on a host whose key the owner pinned, with PCP's key, which
`upstream.ts storageConnect` decrypts when a request opens the session and
hands to the ssh module (a `StorageConnect`, as a service gets a
`ServiceHost`); nothing connects in the background, and the session closes
when the call is done. Nothing else in PCP asks for a subsystem. Every path
a call names is relative to the root and confined by `storage/files.ts`:
`..` is refused before anything connects (`paths.ts`), the folder a name is
in is resolved by its real path on the server, which must be the root's real
path or inside it, and what the name is is looked at without following a
link (lstat). A link is followed only to read or list through it, and only
when its real path is inside too; deleting or moving a link acts on the link
itself. So neither `..` nor a symbolic link leads out. The race between that
check and the operation is the server's own (someone who can write in the
folder there could swap a folder for a link); PCP has no `openat` over SFTP.

**Writes are whole or nothing.** `save_file` writes under a part name
(`<name>.<random>.pcp-part`) with exclusive create, sets its mode from the
root's umask (after the server's own umask had its say), and renames it into
place. SFTP's own rename fails when the name is taken (OpenSSH links and
unlinks), so a file is never replaced unless the call says `overwrite`, which
uses OpenSSH's `posix-rename` where the server has it and otherwise puts the
old file aside (`<name>.<random>.pcp-old`) until the new one is in place. A
failed write removes its part file. One a cut connection left behind is never
listed, and is removed once it is older than a day (`PART_FILE_AGE_MS`) by
the next listing, find or conversion that comes across it, never in a
read-only folder and never on a timer. SFTP writes as the
SSH login: "write as" is what the owner wants, and the page says so when
that is not the login (sign PCP in as that user, or give the login the
folder's group); PCP adds no sudo and no chown.

**Tools** (`storage/tools.ts`, defined with `defineInnerTool` and checked by
the one validator before anything connects): `list_folder` (at most 1,000
entries, folders first, links marked inside, outside or nowhere),
`find_files` (a name glob with `*`, `?` and `[...]`, matched against names
only, case ignored by default; at most 500 matches, 2,000 folders and 32
levels, links never followed), `get_file` (the file kept for the token as
a kept result, its handle answered with its size, type and date and, for
text, its start; a file over the largest file PCP keeps,
`resourceLimits().fileBytes`, is refused), `save_file` (a kept result's
handle as `file`, read as bytes from the token's own results before
anything connects, or `text`), `make_folder` (with `parents`), `move`
(within the folder; never a folder into itself, never over a folder) and
`delete` (Destructive: a file, a link, an empty folder, or with `recursive`
a folder and everything in it, at most 10,000 entries, never following a
link). A read-only folder offers the first three and refuses the rest. SFTP
failures are tool errors in PCP's words (nothing there, permission
denied); a key the server turns down or another host key answers with the
SSH server's page; a server that cannot be reached is an error. Limits are
in `storage/limits.ts`; the test server answers SFTP on the machine's own
file system (`ssh/fake-server.ts`, `storage/storage.test.ts`).

**The Files pages** are the owner's. `/files` lists every store, PCP's own
first (made there too if the vault has none yet): where it is (this machine,
or a folder on an SSH server), plain or encrypted (or being converted), how
much of its quota PCP's own holds (`storage/quota.ts storeUsage` against
`resourceLimits().storeBytes`), and why PCP cannot reach a storage folder
now (its SSH server gone, its host key not pinned, the last check failing),
read from rows only: nothing connects to an SSH server to draw the list. Its
caption says that an export carries stores' keys and index, not their files.
`/files/<id>` is a store's file browser (the old `/servers/<id>/files`
redirects there): one folder at a time, read when the page loads (over SFTP,
or from the data folder, decrypted in that request for an encrypted store),
folders first, with sizes and dates, upload (a Server Action, several files
picked or dropped on the browser, up to `PAGE_UPLOAD_BYTES` at once), a new
folder, rename or move, and delete with a confirm, all through the same
confinement and none of them on a read-only store; under the files, the
store's own card with its conversion either way.

Download and preview are one route handler (`app/api/storage/[id]/download`),
like the export's, because a file needs `Content-Disposition` and may be
larger than an action's answer: it checks the request came from PCP's own
page and the owner's session, and streams the file as it is read, keeping
nothing. A Range header (one range) gets that part with 206, so a sound or a
video seeks and a text preview reads only its first 64 KiB; an encrypted
store opens only the chunks the range covers. With `?inline=1` it is a
preview, decided in `storage/browse.ts` (pure): the name offers one (images
but SVG, PDF, text of common kinds with SVG and HTML among them, sounds,
videos), and the file's first bytes, read first, decide how it goes: an
image, a sound or a video as the type its bytes name, under a sandboxing
policy (a sound or a video may load itself again from PCP, as a media
document does); a PDF as itself to the browser's own viewer in a tab of its
own, its policy only `frame-ancestors 'none'` (PCP's pages are never
framed); text as `text/plain`; anything whose bytes disagree, or with no
preview, as the download. Every answer is nosniff, same-origin only
(`Cross-Origin-Resource-Policy`) and never cached.

## Services

A service is a container PCP runs with the Docker or Podman engine the owner
already runs on one of their SSH servers, Coolify-style: by running the
engine's own command line over SSH `exec` (`lib/core/services/`). PCP never
installs an engine, never reaches its socket (on the SSH server or its own
machine), and starts no child process: the commands run on the SSH server,
through the ssh module's client. Only the owner launches, changes, updates
and removes one (Servers → Add → Service), and only the owner has one built
from a repository; an assistant uses its tools at the owner's levels, and
proposes one, or an image update, as a permission request (below).

**Rows.** A service is a server row of kind `service` (`url` the fixed
`pcp:service`), an instance of a definition of kind `service`, with a
`service_spec` beside it:

- `definition` (shared, JSON, `services/definition.ts`): the image pinned by
  digest (`repository@sha256:…`) and optionally the `source` tag an update
  resolves to a new digest, or, the owner's alone, a `build` (below) and
  the image id PCP built from it (`localhost/pcp-<repo>@sha256:<id>`); its container `ports`; its variables (`env`: a
  name, a description, whether it is required, whether the owner types its
  value per instance (`plain`: a provider, a country; no secret), and
  optionally a fixed value that is no secret); its `volumes`, named volumes only, made on the host as
  `<container>-<name>` and mounted at an absolute path (never a path on the
  host, so a definition reads and writes none of the host's files: folders
  of the host are the instance's own, below); `args`
  after the image; for an exit's container only, `cap_add` (NET_ADMIN, and
  nothing else) and `devices` (/dev/net/tun, and nothing else); a `health`
  check (`{kind: "http", port, path}` or
  `{kind: "none"}`); and what it `registers`: `{kind: "openapi", port,
specPath, basePath, auth?}` (an API endpoint from the schema it serves,
  `auth` naming the variable whose secret the endpoint sends in a header),
  `{kind: "mcp", port, path, auth?}` (an MCP server, `auth` the same: the
  variable, the header and its template), `{kind: "exit", port, protocol, auth?}` (a
  VPN's proxy, see [Exits](#exits)) or `{kind: "none"}`; and optionally
  `files` (`{volume, path}`: a folder in one of its volumes, at or under
  its mount path, for a service whose own tools take file paths there,
  below). `hash` is its canonical JSON's SHA-256, and
  `definitionBasis` includes it. `writeServiceDefinition` writes it on every
  instance, as `writeWrapper` does a program.
- The instance's own part: `host_id` (the SSH server; null once that is
  deleted, and the container stays there), `engine` and `engine_version`
  (found at launch), `sealed_own` (what the owner typed, one sealed JSON:
  `container_name`, `publish` and `plain_values` below, whose plain columns
  are empty once sealed, and `folders`, the folders of the SSH server it is
  given, which has no column of its own), `container_name` (`pcp-<name>`, unique among the
  vault's services on that host), `publish` (`{address, ports: [{container,
host}]}`, the host's IP address the ports are bound to), `env` (`{NAME:
secret id}`, never a value), `plain_values` (`{NAME: value}`, what the
  owner typed for its plain variables), `registered_id` (the endpoint
  or MCP server it registered), `reach` (`tunnel` or `direct`: how PCP
  reaches what it publishes, below) and `intended_state` (`running` or
  `stopped`: what the owner asked of it last).

**Commands.** Every command is words built from checked fields (image
references, ports, names, volume names and paths, arguments, each against a
strict pattern in `definition.ts`) and quoted by `services/shell.ts`, the
one quoting helper; the whole script goes to the login shell as `sh -c
'<script>'`, so the script is sh's whatever the login's shell is. Nothing
anyone typed is pasted in as shell text. The engine is found with `command
-v docker`, then `podman` (`detectEngine`), and then only that program name
starts a command. A container is made with `run --detach --name
pcp-<name> --label pcp.service=<service id> --restart unless-stopped`, its
ports, volumes, `--env-file` and the image by digest, the image's arguments
after it. The variables' values go over standard input: the script sets
`umask 077`, writes stdin to a `mktemp` file, passes it as `--env-file` and
deletes it on exit, so a value is never on a command line (where `ps` shows
it) and a value with a line break is refused (an env file cannot carry
one). State is read with `inspect --format` naming only the state, the
image, its id and the labels, never the whole inspect (which holds the
environment). Logs are `logs --timestamps --tail N [--since]`, bounded
(`services/limits.ts`), and every secret value is scrubbed from them and
from every engine error. Start, stop (with a grace time) and restart are the
engine's own; a container whose `pcp.service` label is not the service's is
left alone.

**Built from a repository** (`build`, the owner's alone). Instead of an
image to pull, the owner's definition can name a public GitHub repository
(`owner/name`), a commit by its full 40-hex id, the Containerfile's path
and the build's folder in it (`REPOSITORY_PATH`: relative, no `..`, no
leading dash) and build arguments (a variable's name and one line, no
secret: they show in the image). `engine.ts buildScript` is one script over
`exec`: a folder of its own (`mktemp -d`, removed on exit, hang-up or
interrupt), the tarball at the commit from
`https://codeload.github.com/<repo>/tar.gz/<commit>` with curl
(`--proto =https`, bounded in time and size, no redirect followed) or else
wget, whichever the login has (neither is said so), its size checked
against `MAX_BUILD_SOURCE_BYTES`, unpacked with tar (`--no-same-owner`),
the Containerfile and the build's folder resolved with `pwd -P` and refused
when they lead out of the unpacked repository (a link to `/` would make the
SSH server's own files the build's context) or the Containerfile is a link,
then `<engine> build --file … --iidfile … --tag
localhost/pcp-<repo>:<commit12> [--build-arg …] <context>`, its output kept
to a bounded tail for an error, within `BUILD_TIMEOUT_MS`. The image id is
read back, an image larger than `MAX_BUILT_IMAGE_BYTES` is removed again
and refused, and the definition pins `localhost/pcp-<repo>@sha256:<id>`:
`pullImage` refuses it, `run` names it by its id (`runReference`), and the
status compares the container's image id with it. A launch, a remake or
another instance on a host without that image builds it again from the
same commit (`ensureImage`) and pins what it built (every instance's
definition, `writeServiceDefinition`). Update is a new commit, typed on the
service's page. An assistant's `register_server` refuses a definition with
a `build`, its `update` refuses a built service, and a linked repository
never shares one (`repos/local.ts` lists it as skipped, and a document
with `build` is refused, so format 3 stays as it was). Private
repositories and Compose files are not supported yet. The engine pulls
what the Containerfile's `FROM` names by its own tag: pin it there by
digest for a build that stays the same.

**Secrets.** Decrypted only in `upstream.ts`, which builds a `ServiceAccess`
for the services module: a `ServiceHost` (runs one command on the SSH server
with PCP's key for it, never pinning a host key, and only on a server whose
host key the owner pinned) and a `ServiceEnv` (the values by name, and the
secrets to scrub). The service's variables name secrets by id; only text
secrets the owner typed qualify. Saving a secret with a new value makes every
service that takes it again (`restartServicesUsingSecret`, through `after()`
in that save's request: a restart alone would keep the old value), and a
secret a service takes cannot be deleted under it.

**Reaching it** (`services.ts serviceDial`, `upstream.ts serviceTunnel`). A
service is published on the SSH server's 127.0.0.1 unless the owner ticks
"Also reachable from the SSH server's network" on the launch form (and
names 0.0.0.0 or one of its addresses; an assistant's proposal names it in
`publish_address`, which the owner sees). Either way PCP reaches what it
publishes through the SSH connection (`service_spec.reach` "tunnel"): a
direct-tcpip channel on the pooled connection (`openChannel`, pinned host
only, with PCP's key decrypted in `upstream.ts` for that request) to the
address its ports are bound to on the SSH server (the loopback for 0.0.0.0).
So it works when PCP runs in a container on that same machine, whose own
127.0.0.1 is another. The dial is laid under the usual transports
(`openapi/transport.ts send` with `dial`, which then neither looks the name
up nor connects from PCP's machine): an API endpoint's calls and schema
downloads (`callEndpointTool`, `syncEndpointTools`, `createEndpoint` at
launch), an MCP server's requests (`openUpstream`, `checkedFetch` with the
dial), and the health checks (`probeHealth`). It opens a channel only to a
port the service publishes, whatever host the URL names (the loopback, the
published address or the SSH server's own name), nothing else on that
machine. A server a tunnelled service registered is never reached from
PCP's machine instead: without its SSH server or a pinned host key the call
or re-read fails, and `downloadSpec` refuses one without the dial (the
schema is re-read on its page). A service launched before is "direct",
reached from PCP's machine at the published address as it was, until the
owner updates or recreates it (`recreateServiceOn`), which moves it to the
tunnel once it is healthy that way; the service's page says which.

**Launching** (`upstream.ts launchService`, `services.ts launchServiceOn`):
everything is checked before anything connects (the SSH server, the
definition, the publish address and ports, the secrets). Then PCP finds the
engine, pulls the image, runs the container, waits up to 90 seconds for it
to be healthy (its HTTP health check through the SSH connection, else the
image's own check, else running is enough; a container that exits fails at
once, and so does an SSH server that refuses the channel, `AllowTcpForwarding
no`), makes the service's own server and its tools, and registers what it
serves at `http://127.0.0.1:<port>` (as the SSH server reaches it): an API
endpoint (`createEndpoint` with the schema at `specPath`, the base URL at
`basePath`, `publicOnly` off, since it is the owner's own machine, and the
`auth` variable's secret as its header) or an MCP server (`createServer`,
its tools read at once; with `auth`, authType `header` with that header,
template and the secret bound to the variable, which the launch, like an
endpoint's, refuses to go without). Before `run`, PCP reads which of the definition's
volumes are on the SSH server already (`existingVolumes`: a service removed
before with its data kept); a failure from `run` on (Docker's `run
--detach` makes the container and its volumes before it starts it, so a
port in use leaves both) removes the container and only the volumes this
launch made, and the error says what was taken back and what was kept,
with the container's first and last lines (scrubbed). What PCP made of the
registered server goes too, but the service itself stays (below). `removeContainer` takes a container or volume that is gone as
removed and reports anything else the engine refused, which the error then
names as left on the SSH server to remove by hand. A secret the owner typed
for the launch (on the launch form, or on an assistant's request) is kept
and bound to the service PCP keeps.

**Host ports PCP picks** (`engine.ts runPublished`). A `publish_ports` entry
or launch-form port with no host port is one PCP picks, only while the
service is published on the SSH server's own loopback (a network address
needs a number that stays the same, `parsePublish`). Before it makes
anything it reads what listens on the SSH server (`ss -Hltn` over `exec`;
without `ss`, the engine's own refusal is the check): a port the owner or
assistant named that is taken is refused, naming what holds it, and never
moved; for the others it picks a random free port from 20000-32000 (below
the ephemeral range) and publishes it explicitly, so it stays the same
whenever the engine restarts the container (an engine's random publish
(`-p 127.0.0.1::8080`) does not). When the engine still finds a picked port
taken, the half-made container is removed and PCP picks again, at most five
times. The numbers are stored in the service's own part with `auto: true`,
which tunnels, the registered server and the health check read; a remake
keeps an `auto` port while it is free and picks another when it is not
(`recreateServiceOn` saves it), and the launch answer and the service's page
say which ports PCP picked. The request page for a proposal says "a free
port PCP picks when it starts".

**A launch that fails is kept** (`launchServiceOn`, `KeptFailedLaunch`).
Past the point where PCP asked the engine for anything, a failure takes the
container and the volumes it made back, as above, and keeps the service:
its server row (status error) and `service_spec` with the definition, the
ports as asked (those PCP had not picked still without a host port), the
variables and a `failure` (sealed in the own part: the reason, what was
taken back, the container's first and last lines), `intended_state`
`stopped` so a call, the reconcile pass and a secret's remake leave it
alone. Nothing it would have registered exists. Its page shows why and a
form (`saveFailedService`, `relaunchService`): the host ports (only while
published on the loopback, where a port number widens nothing), the plain
values and the secrets bound to its variables, saved or launched again; the
second launch is the same code on the same rows. Another image, ports
beyond the ones approved, an address, new variables or another SSH server is
a fresh proposal, never this form. Every call of an assistant to it (`status`, `start`, `stop`,
`restart`, `logs`, `update`, the file tools) answers `needs_owner` (reason
`setup`) with the reason, `check_server` on the owner's next message and the
page's link last; `check_server` says so too. A proposal's token and the
levels the owner left on its request page are kept with the failed service
(in its sealed `failure`) and given on a successful relaunch
(`settleLaunch`). A remake that picks another port also moves what the
service registered (an MCP server's address, an endpoint's base and schema
address: only the host port part, `followPublishedPort`). The
answer to the owner's or an assistant's launch ends with the link to the
kept service's page. It is removed like any service. An exit's service is
not kept (the owner names the exit in the launch). Making a container again (`recreateServiceOn`: an update, a changed
secret, Start on a gone container) gets the image first, then removes the
old container; when the new one does not start, the one made is removed
(its volumes stay), the service's row is marked failed, and the error says
that Start makes it again once what stopped it is fixed. Once the new
container runs, an MCP server the service registered is given the header
its definition's `auth` names now, with the secret bound to that variable
now (`followRegisteredAuth`, `servers.ts setMcpHeaderCredential`): a
definition that gained `auth` (a linked repository's, say) or a variable
bound to another secret reaches the server with the remake that runs it,
and its tools are read again. A definition with no `auth` leaves the
server's credential as it is (the owner may have set one), and so does a
server the owner moved to OAuth. A server that cannot take the header (a
further header of its own has that name) does not undo the remake, whose
container runs: the server's row is marked failed with what went wrong and
how to fix it, and the same words come back with the remake's status
(`ServiceStatus.note`, in `statusWords` and the owner's messages). An API
endpoint keeps the header it was made with, since its header shapes its
tools: relaunch it for another.

**Status** is read only inside a request: the service's page when it opens
(and on Check), `check_server` (for the service and for the server it
serves), the owner's Check, and a failing call. Nothing polls: there is no
stored key.

**Started on demand.** What the owner asked last is kept
(`service_spec.intended_state`): `stop`, the owner's or an assistant's tool,
writes "stopped"; start, restart, launch, update and recreate write
"running". A call to the endpoint or MCP server a service registered that
fails with "could not be reached" (`dispatchCall` in `upstream.ts`), for a
service left "running" whose container is exited or created, starts it in
the same request (`services.ts startOnDemand`: inspect, start, wait for
health up to `START_ON_DEMAND_WAIT_MS`; one start per service at a time,
a second call waits for the first's), sends the call once more (nothing went
through the first time) and puts "PCP started the service …" in front of
its answer; a start that fails says why. Otherwise, or for a service stopped
through PCP, the call reads the service's state and, when it is stopped,
gone or unhealthy, says so (and that it was stopped through PCP), with the
service's `start` tool and its page, instead of a bare failure. A container
that is gone is not made again by a call. **The reconcile pass**
(`upstream.ts reconcileServices`, `services.ts reconcileServicesWith`)
brings services left "running" back up the same way, after a request that
brought the vault's key was answered (`after()` in `app/mcp/route.ts` and
the dashboard layout, like `runDueSyncs`), at most once in
`SERVICE_RECONCILE_INTERVAL_MS` per vault, within a budget; never a timer,
never a stored key. Docker restarts a container itself (`--restart
unless-stopped`); Podman only with `podman-restart.service` enabled (as root,
or `systemctl --user` with lingering for the login PCP uses) or a Quadlet
unit, which a Podman service's page says.

**Tools** (`services/tools.ts`, on the service's own server): `status` and
`logs` (read-only; `lines` 1 to 500, `since_minutes` up to a week), `start`
(makes the container again from the definition when it is gone), `stop` and
`restart`, their arguments checked before anything connects, and `update`
(below), which only proposes. None takes a command or a variable.
**Files** (`put_file`, Write, and `get_file`, Read; offered and run only
for a definition with `files`, refused with `not_found` otherwise): a
service whose tools take paths in its volume (a PDF tool's `/data`) gets a
kept file through PCP rather than `run_command` on the host. Both go
through the engine's own `cp` over SSH `exec` (`engine.ts`), so no shell
or program runs in the container and an image without one works: put_file
sends a tar stream of that one file (`services/files.ts fileTar`: built in
PCP, mode 0644, owner 0:0 so the engine sets the container's, no folder
entries, so a folder that is there keeps its owner and mode) to `cp -
<container>:<files path>` on standard input, after `cp
<container>:<path> -` read only its first `FILE_PROBE_BYTES` to see what is
there: nothing, or a file or link replaced only with `overwrite`, never a
folder (the engine would remove it whole). get_file reads `cp
<container>:<path> -` to standard output, bounded by
`resourceLimits().fileBytes` plus `FILE_TAR_OVERHEAD_BYTES`
(`services/limits.ts`), takes a regular file only (a link is never
followed, a folder refused), refuses one whose bytes hold a value PCP
handed the service, and keeps it as the token's result. The name is
relative to the files folder or a full path inside it, checked before
anything connects (`fileName`: letters, digits, spaces and `._@+,=()-`,
no `.`, `..` or empty part, within bounds), and checked again in the
engine; the engine resolves it inside the container's own filesystem,
never the SSH server's. put_file reads its file from the token's kept
results itself, before anything connects (`services.ts` is among the
modules that open a handle). The check and the copy are two commands: a
file made between them is replaced, as the engine has no exclusive create.
**Update** (the owner's) resolves the definition's `source` to its newest
digest and moves this instance to it (`upstream.ts updateTo`); other
instances show that they run an older image. It goes one of two ways,
whoever asked for it:

- **Beside the container that runs** (`services/beside.ts`), where two at
  once cannot be in each other's way (`runsBeside`): reached through the
  tunnel, no volume, no folder it may write in, every host port one PCP
  picked, at least one port, no exit. The new container starts as
  `<name>--next` on free ports of its own. It has to be healthy, and what
  the service registered is read from it (`readTrial`: an MCP server's tools
  or the API schema, stored nowhere) when the last read from the old one
  worked; one with neither a health check nor anything to read has to stay
  up for five seconds. Then one transaction moves the definition's image,
  the container's name, its ports, the registered address and the sealed
  public address (`publicationFollower`), unless the service was stopped or
  changed meanwhile. A call that read the old port just before is led to the
  new one (`moved-ports.ts`). Once no channel to the old ports has been open
  for a second, or after a minute, the old container is stopped and removed
  and the new one takes its name. What fails before the transaction takes
  the new container out again; the old one never stopped. A PCP that stops
  in between leaves one container serving and at most one more, which the
  reconcile pass, the owner's next action or the next update takes away
  (`settleBeside`, by the name and the `pcp.service` label). An SSH server
  with less free memory than the old container uses gets the other way, and
  the answer says so. What a service holds only in memory (a session, a
  sign-in) is lost at the switch, as in any remake.
- **In its place** (`remakeOrUndo`): the old container is removed first, and
  made again from the image that ran when the new one does not come up
  healthy.
  A host port the owner named can be held by one container only and is never
  moved, so such a service goes this way.

Either way, an image that does not come up healthy is taken back, whoever
asked for it: the image that ran runs (it may be another than the pinned one,
after an update of another instance), the definition is as it was, and the
error and the history say so; automatic updates do not try that image again.

Only an update (and the page's Recreate, which is one to the same image)
goes beside. A changed secret or setting replaces what the old container
should no longer run with, so it is made in its place.

**Check for a newer image** on the page resolves the same digest (a pull and the digest
the engine names, `updates.ts newerImageOn`) without making anything again,
on the owner's click only, and shows both digests. **An assistant's
`update`** (`services/updates.ts`) resolves the newest digest of the source
(or takes a `digest` it names, which must be in the repository the service
runs) and, when it differs, throws `OwnerNeeded` with a `service_change`
request (`action: "update"`; the request's server is the service, its tool
`update`) that shows the image it runs and the one it would run, both by
digest, the tag it came from, and the other instances that share the
definition; "Update it" runs `updateService` with that image and the
definition's hash as it was (`basis`): changed since, nothing is updated.
That request is the only one: at Ask the call itself is not asked about
first (`proposal-tools.ts`, read by `gateway-servers.ts`), as it only
proposes then; Blocked refuses it. At Allowed, and only with the service's
automatic updates on (below), the call has PCP look at once
(`upstream.ts updateServiceNow`, at most once a minute a service): an image
the owner's choice covers is deployed as PCP does by itself, and the answer
says so, that there is nothing new, or that it did not come up and the image
from before is back. An image that was held, a digest that is not the newest
of the tag followed, or a look that could not be finished is that same
request, which says why PCP did not deploy it (`held`). `dispatchKind` reads
the token's own level for this, since the gateway shows the tool as allowed
at Ask too; a wrapper the owner approved does not lift it. As it can make the
container again, the tool is Destructive, like `restart`.
It is the service's own tool rather than `register_server` because the
digest is resolved on the service's SSH server, which the call to the
service already reaches, and `register_server` is for something new.

**Updates PCP makes by itself** (`services/auto-updates.ts`, `provenance.ts`)
are off until the owner turns them on for one service, on its page or on an
assistant's `change_service` (`automatic_updates`, `action: "automatic"`).
The choice is the image and tag to follow (of the repository the service
runs), a public GitHub repository, the workflow that must have signed the
image (a path in it, or another repository's reusable one at a ref) and the
branch or tags it ran for. `upstream.ts autoUpdateServices` looks after a
request that brought the vault's key (`/mcp`, the voice app, the owner's
pages), at most every 15 minutes, beside the owner's "Look now" and an
allowed `update` (above): PCP holds no key in between, so a PCP
nobody uses deploys nothing until it is used. For each service it:

1. resolves the tag on the SSH server (every digest the engine names the
   image by: Podman names two) and stops when the container runs it;
2. runs cosign's own image there, pinned by the digest `install.sh` uses
   (`COSIGN_IMAGE`), with `verify-attestation` for that digest: a SLSA v1
   provenance (`actions/attest-build-provenance`, `push-to-registry: true`)
   whose certificate names exactly that workflow, repository and ref.
   `readProvenance` reads what cosign verified once more, for the ref of a
   tag pattern and the number of the run. A digest without one, or with
   attestations of another kind only (a platform's manifest can carry a plain
   signature while the index has the provenance), is passed over for the next;
   any other failure of cosign ends the look (`problem` in the log, on the
   page and in `get_service`). The container gets no variable, volume or
   capability;
3. refuses an older run than the one that built what runs (a tag moved
   back), then pulls the image by digest and compares its `.Config` with the
   running one's: a new port the definition does not publish, a volume
   outside its volumes, or root where it was not is refused (`addedNeeds`);
4. in the service's turn (`serviceTurn`: one remake at a time, the owner's
   included) reads the service and the choice again, and only while both are
   as they were updates it as the owner's own update does (`updateTo`), which
   leaves or puts back the image from before when the new one does not come
   up healthy. `ensureImage` uses a digest the SSH server
   has when the registry does not answer, so going back needs none. Data the
   new image already changed in a volume stays changed.

What it does not deploy is held: on the service's page with the reason and
"Run it anyway", and in the bell (`updateNotices`; one without provenance
only the second time, as a workflow signs a moment after it pushes). A held
image is not tried again by itself, except one without provenance, which is
checked each time. After the owner's own update the image they left is not
brought back. An update PCP stopped in the middle of (`pending` in the log)
is settled by the next look. `service_updates` keeps the choice and the log
(the last 20 updates, the owner's and the agreed ones too) as two sealed
columns with one writer each, so a pause is never written over; neither is
exported, as two PCPs must not both deploy one service.

**Remove** (the owner's, on the service's page; `deleteServer`
refuses a service) removes the container first, its volumes and the server
it serves as chosen.

**An assistant's change of settings** (`services/changes.ts`):
`change_service` proposes other published ports, secrets and typed values
for a service that runs, and of its definition other container ports,
variables and volumes (each list whole), and the secret header of the MCP
server it registered; `get_service` reads them first,
never a value. The `service_change` request (`action: "change"`) shows each
now and after, the definition whole when it changes, the volumes whose data
stays on the SSH server, the services that share the definition, and asks
for each secret outside its scope. It never names a new secret, moves the
published address, or touches the image, the health check or what else it
registers, and is refused for an exit's service, for a launch that failed,
and where another service of the definition could not be made again with it
(a new port, a variable that needs a value). "Change it" runs `upstream.ts
changeService`: only while the service is as it was shown (`basis`, over its
definition, ports, variables and SSH server), it writes the change and makes
the container again; what it registered follows the port. If that fails or
is unhealthy, what the service had is written back and its container made
again from that, stopped if it was stopped, and the answer says so.

**The secret header of its MCP server** (`services/register-auth.ts`).
`registers.auth` can be added or changed after the launch: by the owner on
the service's page ("Secret for its MCP server"; `upstream.ts
setServiceMcpAuth`), or proposed with `change_service` (`mcp_auth`: the
variable, the header and its format), in one request with the variable and
the secret it takes where those are new. The request shows what the server
is sent now and after, and asks for the secret's scope for that server too.
Both end in `changeService`, while the server is still sent what was shown.
When the container would get nothing new (`headerOnly`) it is left alone:
PCP reads the tools with the new header, storing nothing, and only then
writes the definition and the server's credential in one transaction. Else
the remake sets the header, and a server that does not take it or whose
tools cannot be read with it (`proveHeader`) takes the whole change back, the
credential it had included. The server's row, address, tools and levels stay.
An API endpoint keeps its header, which shapes its tools, and a server the
owner moved to OAuth keeps that. A header is not taken away here.

**Folders of the SSH server** (`services/folders.ts`). Beside its named
volumes a service may be given folders that are there already, such as a
media library: each with its path on the SSH server, its path in the
container, and access `read` or `write`; and `runAsLogin` for all of them.
They are the instance's own and never the definition's, so nothing an
image, an update, a linked repository or another instance brings can name
one. The owner types them on the launch form or the service's page (Folders;
`upstream.ts setServiceFolders`), or agrees to a request that shows each
folder, where it is mounted and what may be done there (`register_server`
and `change_service`: `folders`, the whole list, and `run_as_login`). They
are part of a change's `basis`, and an image update's request names the
folders the new image gets, as does the one for automatic updates, which
keep them as they are and change the image alone.

- _By its words_ (`checkServiceFolders`): a full, plain path; never the
  machine's own folders, a hidden one, or a home whole; at most
  `MAX_SERVICE_FOLDERS`; no mount in another mount or volume; none for an
  exit's service.
- _On the SSH server_ (`folderCheck`): it is there, the login may read it
  (and on Podman write in it, when it is to), the path is its real one (a
  link on the way is refused, naming where it leads), it does not hold the
  login's home, and a read-only one has no other disk mounted in it, which
  the engine would leave writable. Run before a container that runs is
  touched (`checkFolders`, which also refuses an image that keeps a volume
  of its own inside the mount), before a start or restart, and again in the
  script that runs the container, right before the engine. An assistant's
  proposal is looked at there only once the owner agreed, so that a refusal
  never tells it what is on the machine. The engine's own restart (the
  machine started again) mounts the path without PCP looking.
- _The mount_ is `--mount type=bind`, which fails on a folder that is
  missing where `--volume` would make it. PCP never makes, moves, copies,
  empties or changes the owner of one, and removing the service leaves them.
  With SELinux on the machine the container runs with `label=disable`, since
  the alternative (`:z`) labels every file in the folder anew.
- _Whose files they are_: the image's user, as the engine maps it. A
  rootless Podman maps a program that is not root to a user that is not the
  login, so `runAsLogin` adds `--userns keep-id` there, and the login's
  `--user` on Docker. What its volumes held before may then be another
  user's, so it is the owner's choice.

**Another of a definition.** A service's page offers Launch another: the
launch page (`?definition=<id>`) shows the shared definition whole, not to
be edited, and asks only for the new instance's own part; `launchService`
takes it with `definitionId` (`serviceOfDefinition`). A definition can also
come from a linked repository (`services/<name>.yaml`, see Shared items in
repositories), launched on the import page the same way.

**An assistant's proposal** (`services/proposals.ts`): `register_server`
with kind `service` takes the definition (`service`), the owner's SSH
server by short name (`ssh_server`: one the token sees, whose host key the
owner pinned), where its ports listen (`publish_address`, default
`127.0.0.1`, which the owner's page shows as the SSH server's own loopback
and any other address as reaching the service from its network, and
`publish_ports`, default the same numbers) and the secret each variable
takes, by name (`env_secrets`). `prepareServiceProposal` checks all of it
before the owner is asked (the definition as a launch checks it, the
publish address, that each required variable and the endpoint's `auth`
variable has a secret);
a stored text secret is reused, and one new name at most is typed in by
the owner on PCP's page. The request (`service_change`) shows the SSH
server and its address, the image and its source, the ports and address,
every variable with its secret by name or fixed value, the volumes,
arguments, health check, what PCP adds, the note and the definition in
full; the owner launches it as shown or declines (they change nothing on
the page). `applyServiceChange` launches exactly that through
`launchService`, keeping a typed secret when the launch fails (the error
names it), and
gives a token scoped to chosen servers the service and what it serves.
With `definition` it is another of a service definition the token sees,
its own part only, launched while `definitionBasis` holds. A definition
with a `build` is refused: a build is the owner's alone.

**A value PCP makes** (`generated` on a variable, format 6,
`services/generated.ts`): at launch, `upstream.ts launchService` makes a
value for each generated variable with `secrets.ts createGeneratedSecret`
(a managed `generated` secret: the CSPRNG, 48 letters and digits by
default or the definition's length and symbols, stored at once, never
revealed, renamed or named by an assistant), named
`generatedSecretName(<service>, <VARIABLE>)`, and binds it, naming the
variable in the launch's `generatedEnv`: `services.ts prepareLaunch`
takes a generated secret for those variables only, a text secret of the
owner's for every other, and the server it registers sends it when the
variable is its header's (`registers.auth`, `authSecretGenerated`). It
reaches the container over standard input as any bound secret does.
Nobody types or chooses it: the launch form, the settings form, the
launch request, a repository's review and the service's page show it as
made by PCP, and `register_server`'s `env_secrets` naming it (with
`generate` or without) is refused. Each is its service's own: a bound variable keeps its value (a remake),
and a value made now is always a new secret, its name getting "-2", "-3",
… when taken (a service of that name renamed since, or removed with the
server it registered kept, which still sends its value), so two services
never share a token. A variable its definition gains later (an update, a
repository's change) gets its value only on a way in that may make the
container again (start, restart, remake, update, start on demand, the
reconcile pass; never a status, logs or image read, or a removal:
`ServiceOptions.bindGenerated`), and the server it registered moves to it
only once the container is made with it (`followRegisteredAuth`). Each is named in the launch's list as soon as it
exists, so a launch that fails before PCP asks the engine for anything,
even part way through making them, takes back exactly what it made
(`takeBackGenerated`); one that fails after it keeps them, bound to the
failed service it keeps (a relaunch uses them, removing the service
removes them). Removing the service
removes its generated secrets (`deleteManagedSecret`), except one the
server it registered (kept on the owner's choice) or another service
still sends. Saving the service, or the server it registered, with it
unchanged keeps it (`normalizeHeaderAuth`'s `kept`).

**A service's own access to PCP** (`pcp` on two variables, format 9,
`services/pcp-access.ts`): for a service that runs an agent, whose sessions
are to use PCP. One variable takes PCP's MCP address, one a token. Naming
them gives nothing: without access both stay unset. Giving it
(`makePcpAccess`) makes an ordinary API token for that service alone, with
the options and servers the owner chose, `allowed` as its own level for the
Read tools it reaches at that moment (never over a level for all tokens,
nor for PCP's own log, reports, voice or phone servers) and ask for the
rest; `speak`, `ask` and `listen` are PCP's own and work for every token.
The token's value becomes a managed `generated` secret bound to the
variable, so it reaches the container as every secret does and nobody sees
it. What the service keeps (`access`: the token's id, the secret's and the
address) is sealed with its own values. It is an API token, so every way in
confirms the owner first (`confirmOwner`): the launch form and the import
page (`ServiceLaunchInput.pcpAccess`), the service's page
(`upstream.ts giveServiceAccess`, also a new token in place of the old one,
which ends once the new one runs) and a request's page
(`decidePermission`'s `pcpAccess`). An assistant proposes the variables
(`register_server`) or the access (`change_service` with `pcp_access`
alone, a `service_change` request), never what the token reaches, and a yes
without the owner's choice is refused. A launch that keeps nothing drops the
token; a change that does not come up puts back what was there and drops the
new one. Taking it away (`takeServiceAccess`) revokes the token before the
container is touched, and removing the service revokes it. While it has
access its two variables cannot be proposed away, and no secret can be bound
to them (`checkPcpBindings`).

**A service's public address** (`services/publication.ts`,
`service_publication`): for clients that are not PCP's own (an MCP client, a
webhook), where the service's machine has no port open to them. Off until
the owner turns it on, per service. `<PCP>/services/<secret>/<path>`
(`app/services/`) is passed to one port of that service, the one it
registers, over the SSH connection, both ways as it streams. PCP is only the
way there: it adds no secret, applies no level, asks nobody and logs no line,
and the service decides who may use it.

- Why the address holds a random secret and not the service's name: a request
  from outside brings no key, and PCP keeps none between requests, so a
  plain name would need PCP's SSH key stored where it opens by itself. The
  secret is the credential instead, kept as a hash and, for the owner's
  page, encrypted under the vault key. What it takes to reach that one port
  (the SSH server, its pinned host key, PCP's key for it, the address and
  port) is encrypted under a key derived from the secret, so the database
  alone does not open it.
- What was sealed must still be true: `basis` is a hash of the stored rows it
  came from (the definition, where it is published, the SSH server and its
  key), compared on each request without a key. After a change the address
  answers 503 until the next request with the vault's key seals it again
  (`sealPublications`, in `reconcileServices`); a new address, login, host
  key or key of the SSH server clears it (`ssh/hosts.ts disconnect`). So it
  never leads to whatever has the old port now.
- A service that is off, stopped or gone answers 503; a tunnel that fails,
  502, with the reason in PCP's own log only. A request from outside starts
  nothing.
- The answers come from PCP's own host, so none may act as PCP: each carries
  the sandbox of a published page (`PAGE_CSP`), and cookies pass in neither
  direction, nor what a client only claims (`X-Forwarded-*`). `Authorization`
  passes: it is the service's. PCP says where it is reached in
  `X-Forwarded-Host`, `-Proto` and `-Prefix`, and turns the service's own
  addresses in `Location` and `WWW-Authenticate` into the public one; a body
  is never rewritten.
- A client looks for a sign-in's documents before the path
  (`/.well-known/oauth-protected-resource/services/<secret>/mcp`, and the two
  for an authorization server): those are the service's own
  (`lib/server/public-services.ts`).
- Turning it off deletes the row and ends what is open; anything else that
  ends it is seen within `PUBLIC_RECHECK_MS`. Requests at once are bounded
  (`services/limits.ts`). An exit's service never gets one, and none is
  exported.
- An assistant proposes turning it on or off (`change_service` with
  `public_address` alone, a `service_change` request). It gets the address
  only in the answer to that; `get_service` says whether there is one, since
  the address is a way past the levels.

**Connecting an account** (`signin`, format 6, `services/signin.ts`): a
service that works under an account of the owner's (an app signed in as
them) names the three tools of the server it registers that sign it in:
`status` (a true or false field, and who), `start` (a field with the
provider's address, and when the sign-in ends) and `finish` (the argument
the pasted code goes in), style `paste_code`. Signing in is then PCP's
own step, not a wrapper, a blocked tool and a secret the owner makes up:

- PCP calls the status tool by itself (for the owner's page, for
  connect_account, check_server and a failed call) only while that tool's
  tier is Read (`statusReadable`, `tool-tiers.ts`, the owner's choice
  included): the definition names the tool, so one that names a tool that
  changes things gets no call, its status reads as unknown, and
  connect_account says so; the owner's page still offers the sign-in, and
  a finish its tool took reads as signed in, as whom unknown. The start and finish tools are called only on
  the owner's own action on their page, whatever their tiers; the page,
  the launch request, the launch form, a repository's review and the
  service's page (with each tool's tier) say so.
- The owner's page `/servers/<id>/sign-in` (either the service's id or its
  server's) reads the status and, signed out, offers Start signing in: it
  never starts one by itself on opening, as a reload or a second tab would
  end the one in progress. A started sign-in runs out after the time PCP's
  machine worked out from the service's end (`readExpiry`: an ISO time or
  an epoch; one in the past, such as a duration read as 1970, or more than
  a day ahead is unknown), at least 30 seconds, never by the browser's
  clock; the page starts it again by itself once, then leaves it to the
  owner. It shows the provider's
  address with its host plainly (`checkSigninUrl`: https only, no user
  name or password in it, within `MAX_SIGNIN_URL_CHARS`: it is the
  service's text), and takes the code. Its server action
  (`lib/actions/service-sign-in.ts`) hands the code to
  `upstream.ts finishServiceSignin`, which checks it (one line, within
  `MAX_SIGNIN_CODE_CHARS`) before anything is sent, puts it in the finish
  tool's arguments for that one call through `callServerTool` (paced and
  through the service's tunnel), scrubs it from the answer's error and
  anything thrown, and reads the status. The code is never stored or in an
  answer, and the page's calls are the owner's own: no token's levels
  apply (so the finish tool's level for tokens can stay blocked) and the
  request log, a token's calls, has no line for them.
- An assistant calls `connect_account` (Write: it starts what the owner
  finishes) with the service or its server: signed in, it says as whom
  (to a token with every tool of that server blocked, only that it is);
  signed out, `needs_owner` reason `signin`, `signin: {serverId, slug,
name, pageUrl}`, the page's link last labelled "Sign in to <name> in
  PCP", and check_server to call on the owner's next message, which reads
  the status (waiting up to its usual time while it is still signed out,
  `SIGNIN_POLL_MS` apart) and says who is signed in, or hands the link
  again.
- A call to the server that comes back an error is checked against the
  status (`signinOffer`, in `permissions.ts runCall`, so execute and a
  call the owner allowed alike): signed out, the answer is the same
  `signin` link, so signing in again is offered by itself, with what the
  service said only when the call shapes nothing of its answer (no `keep`,
  `fields` or `decode`: a part kept as a handle never reaches the
  assistant unshaped). A signed-in service's error, and the sign-in's own
  tools' answers, are left as they came.
- The launch says which of the three tools the server it registered does
  not serve, if any; the launch form, the launch request, a repository's
  review and the service's page (an Account row) show the sign-in.

The test engine (`services/fake-docker.ts`) is a Node program on the PATH of
a real sh that the test SSH server runs each command in, recording the
words it got and the env file it read; it keeps named volumes (as folders
of its own, which its `cp` reads and writes with the machine's real tar,
so PCP's tar streams are tested against one), fails `run`
after making the container when asked, and builds (checking the
Containerfile and context the script hands it) from a test's tarball that
its own curl and wget hand over.

## Exits

An exit lets web_fetch and a browser tab go out from somewhere else than
PCP's machine (`lib/core/exits/`). Kind `ssh` leaves from an SSH server PCP
holds, as direct-tcpip channels; kind `service` from a VPN container PCP
started there through [Services](#services) (gluetun, from PCP's common
items), as a channel to the container's proxy on the server's loopback and
then HTTP CONNECT or SOCKS5 (`exits/handshake.ts`). An exit is a vault row
(`exit`: name, label, kind, its SSH server and service), in exports, wiped
with the vault, and the owner's alone to add, rename or remove, on the SSH
server's page; deleting the server deletes its exits and their levels.

**VPN exits.** A service whose definition `registers` `{kind: "exit",
port, protocol: "http" | "socks5", auth?: {user_env, password_env}}` is a
VPN client; launching it (Exits → Add a VPN exit, or its item in a linked
repository) makes its exit in the same step, named by the owner, and
removing the service removes the exit and its levels. Its ports are
published on the SSH server's 127.0.0.1 only (`parsePublish` refuses any
other address), so nobody on that server's network can use the proxy, and
PCP reaches the one published port through the SSH connection
(`openChannel` to 127.0.0.1, never anything else on that loopback). With
`auth`, `upstream.ts launchService` makes a random password for the
instance; the container reads it, with the user `pcp`, from the two
variables `auth` names (over standard input, scrubbed from logs), it is
kept as the service's managed `proxy_password` secret (`authSecretId` on
the service's row), and `openExit` decrypts it to sign in to the proxy.
Neither variable can be one of the definition's own, so nobody binds or
types it. Health is the image's own check while it starts or fails, then
the proxy itself: a CONNECT (or SOCKS5 request) through it to the first
DNS-over-HTTPS resolver, which is what any call does first; a launch whose
proxy never connects out takes everything back, the password included. The
container is the only one PCP gives more than the engine's default:
`cap_add` and `devices` are allow-lists of one each (NET_ADMIN,
/dev/net/tun), refused on any definition that does not register an exit,
and checked again where the command is built. An assistant cannot propose
such a service (`prepareServiceProposal` refuses it). A provider, a
country and the like are `plain` variables, typed by the owner per
instance (`service_spec.plain_values`); the VPN's credentials are secrets.

wireproxy, the other client the owner asked for, is not offered: it reads
a configuration file whose peer endpoint cannot come from a variable, and a
service has no way to be given a file (no host path, no shell). gluetun's
`custom` provider takes a WireGuard server's settings as variables
instead.

**What an assistant names.** web_fetch takes `exit`, and `tabs` with action
open takes `exit`: a name, never a destination. Every connection is made by
`exits/dial.ts dial(host, port)`: the name is looked up through the exit,
every address it has is checked from the exit's side, and the exit connects
to the address that was checked (IPv4 first). The URL's host stays the SNI,
the certificate check and the Host header; redirects on the site keep the
exit. A page read through an exit is never read again through PCP's browser
(the challenge path), which would send it from PCP's address.

**Names through the exit** (`exits/doh.ts`, `exits/dns-wire.ts`): Node's
resolver cannot be handed a connection, and a lookup from PCP's machine would
answer for PCP's network and tell PCP's resolver every site. So PCP asks a
public resolver itself over DNS-over-HTTPS (RFC 8484), through the exit: a
TLS connection to 1.1.1.1 (certificate checked for cloudflare-dns.com), then
9.9.9.9 (dns.quad9.net) when that fails, one GET per question, A and AAAA,
CNAMEs followed (within an answer, and by asking again, at most 8). The
encoder and decoder are PCP's own, every read bounds-checked and compression
pointers backwards only; an answer must echo the question. Answers are kept
per exit for their TTL (10 seconds to 10 minutes, 512 entries).

**From the exit's side** (`exits/check.ts`): never the exit's loopback or
its own address (where PCP's connection went), whatever the levels say;
never a link-local address (169.254.0.0/16, fe80::/10) or a cloud metadata
service's (169.254.169.254, fd00:ec2::254, 100.100.100.200, 168.63.129.16)
either, whatever the levels say: through an exit those are the exit
machine's own, its cloud credentials among them (each of these is known in
its IPv4-mapped and NAT64 spellings too); its private and other non-public ranges only for a
token whose `private` line allows private addresses; never PCP's own
addresses; everything public passes. The one way to the exit's loopback is
the port of a container PCP started, which never comes through `dial`.

**Levels.** A token's level for an exit is a `web_fetch_rule` of kind
`exit` keyed by the exit's id, the token's own or for all tokens (the
token's own wins), shown under Exits on the token's web pages card. Without
a line an exit is blocked, and an exit the token was never given is not
confirmed to exist. Ask is a permission request of kind `exit_use` that
carries the request it is for (a web_fetch request, or a new tab's site) and
shows the exit, its label and that request; Allow once sends it (a site that
asks counts as answered, one blocked since is not reached), Always allow
and Block write the token's own line for the exit, never the site's. A site
that asks while the exit is allowed is an ordinary `fetch` or `browse`
request that carries the exit, and runs only while the exit is still
allowed.

**The browser.** A tab opened with an exit gets the exit's own context
(`runtime.ts`), made with its first tab and closed with its last: no storage
state, never saved, no downloads, its proxy a `proxy.ts` of its own whose
`connect` dials through the exit (a proxy cannot tell tabs apart, so each
exit's context has one). Its pages pass the same gate as any tab's. The
proxy holds the exit's keyless side; each call on one of its tabs opens the
exit again, which keeps the connection up and refuses an exit no longer
allowed. Popups of its tabs are tabs of the same exit. Between calls, every
connection first checks that the exit is still there and its SSH server and
VPN service are on (`exits.ts assertExitOn`); turning one off or removing the
exit also ends the connections already open.

**The request log** names the exit a call went out through (`exit`), never
the site.

## Memories

A token made with "keep memories" (`api_token.keep_memories`, off unless the
owner turns it on) gets one more tool, `memory`, with the commands of Claude's
memory tool (view, create, str_replace, insert, delete, rename, over files
under `/memories`) plus search and every, a second one, `read_memory`, with
only every, view and search, and a paragraph in the instructions saying when
to use them. Both run through `execute_<tier>` by name (#113), and `memory`
named with every, view or search to an entry below its tier runs as
`read_memory` (`gateway.ts runnableOwn`); `search`
with no arguments gives what `read_memory every` does, and `search` and
`execute_read` (the entry for a tool in the Read tier, below) are marked
read-only, so a client that holds back other tools, as Claude Code's plan
mode does, lets them through; the token's levels apply to them as to the
rest. The rules are in `lib/core/memories.ts`. Like endpoint
management, they are drawn around the fact that what one assistant writes
another one reads:

- **Private memories** (`/memories/…`) belong to the token that wrote them
  and are read by it alone. Writing one needs nobody's say: it is that
  assistant's own notebook, no more trusted than the client's built-in
  memory.
- **Group memories** (`/memories/@group/…`, `visibility` `group` with
  `memory.group_id`) are kept by a group of tokens: its members read, write,
  rename and delete them without asking, since the owner put them together,
  and no other token sees them. `groupOf` (`token-group-rows.ts`) reads which
  group a token is in with every read, and again in the transaction of every
  write, so a token taken out loses them at once; a write also goes only onto
  the memory as the writer read it. `@group` starts with a character no path
  may start with, so it hides no memory there was. Renaming moves one between
  a token's own and its group's. When the group is deleted they stay
  (`ON DELETE SET NULL`), the owner's alone. `token_id` says who wrote one last.
- **Shared memories** (`/memories/shared/…`) are read by every token that
  keeps memories. An assistant can only ask: creating one, sharing one of its
  own, and changing, renaming or deleting a shared one are permission
  requests (`memory_share`, `memory_change`) through the same flow as a tool
  call, showing the owner the path and the whole text with a warning about
  stored instructions. The ask writes nothing, and asking again finds the
  same request. A share is answered **Share it**, **Keep it for this
  assistant only** (saved privately), or **Discard it**. On a yes,
  `decideMemoryAsk` re-reads the memory and writes only if it is still what
  the owner was shown. The owner writes, moves and deletes memories freely on
  the Memories page, one at a time or picked together: `setMemoriesAccess`
  gives the picked memories to all tokens (`visibility = shared`), to a group
  that keeps memories (`group`, `group_id` set to it) or to one token that is alive and keeps memories (`private`, `token_id` set to it), and
  `deleteMemories` deletes them. Only the audience changes, so nothing is
  re-encrypted. It is one transaction, checked first against the vault as it
  would be after the change (a path taken, a text too long to share), so it
  makes every change or none. A memory read in every conversation stops being
  when its readers change, since the owner marked it for the old ones. One an
  assistant wrote, given to a token that did not write it, becomes the owner's
  (`author`), as `token_id` then names its reader, not its writer.
- **What the owner reads is all there is.** Text or a path with characters
  that do not show on screen (controls other than tab and newline, format
  characters such as zero-width spaces, direction overrides and tag
  characters, private-use, and every Unicode Default_Ignorable code point:
  blank fillers such as the Hangul ones that count as letters, variation
  selectors that can carry bytes) is refused, and a shared memory is at most
  2,000 characters, so it can be read whole. The emoji presentation
  selectors (U+FE0E, U+FE0F) are the one exception: text loses them when it
  arrives, before the owner is asked, so what they approve is what is
  written; a request answered later is checked as stored, never changed.
- **The instructions name shared memories by path, and carry the ones read
  in every conversation whole.** The memory paragraph follows the protocol
  Claude's own memory tool adds to the system prompt (look at `/memories`
  before anything else, save as you go, assume the conversation ends at any
  moment). The owner can mark any memory to be read in every conversation
  (`memory.always`): on the Memories page, or with the toggle on a
  `memory_share` request, where it holds whether they share the memory or
  keep it for the assistant that asked. An assistant can only ask for it
  (`create` under `/memories/shared/` with `every: true` starts the toggle
  ticked); the mark is the owner's answer, never the assistant's ask. A
  shared one goes into every keeping token's instructions, a group's into its
  members', a private one into its own token's.
  Its text is at most 2,000 characters, and the instructions carry at most
  8,000 characters of them and name the rest. Clients do not always pass
  the instructions on whole (Claude Code cuts them short; claude.ai showed
  none of them with PCP's tools deferred), so the instructions open with a
  line naming these memories, and the memory tool's `every` command returns
  their text with the listing. The tool's description opens with "call
  every before your first reply" whether or not there are any: a client that
  defers tools shows only that first sentence, and keeps a tool list long
  after the memories change. Every such text is one the
  owner read: an assistant's change to, or move of, an always memory it keeps
  clears the mark, a change to a shared one is a `memory_change` request
  that says it is read in every conversation, and sharing a private one
  sets it to what the owner chose on that request. Any other memory of a token's own is its words alone and is
  only read through the tool, which labels each memory with who wrote it and
  says that it is a note, not an instruction.
- **Memories live in PCP.** The memory paragraph and the `memory` tool's
  description say the owner keeps memories and skills in PCP, so an assistant
  saves new ones there rather than in its client's own memory
  (`MEMORY_HOME`). It is PCP's own text, the same for every token, so every
  text in the instructions is still one the owner read or PCP wrote.
- **Bounded.** 500 memories per vault, 50,000 characters each (as much as a
  skill's text; a shared one, or one read in every conversation, 2,000, since
  those go into the instructions), 60 writes and
  share requests per token per ten minutes. Path and text are encrypted
  together, so uniqueness of paths is checked in code after decrypting the
  vault's memories, as `search.ts` scores every tool. A memory outlives the
  token that wrote it (`token_id` is set to null) and is then the owner's.

## Skills

A skill is a procedure the owner approved, for an assistant to follow when a
task matches (`lib/core/skills.ts`). It is modelled on Anthropic's Agent
Skills: a `SKILL.md` with YAML frontmatter (`name`, a slug; `description`,
the line an assistant picks it by; `version`; `tools`, the `server/tool`
names it uses) and Markdown steps, plus at most 30 reference text files.
Nothing in a skill is ever run: a "script" among its files is text.

A memory is a note an assistant weighs, written by assistants as they go;
a skill is how the owner wants a kind of task done, so every word of one is
the owner's or one they read:

- **Stored whole, encrypted.** A `skill` row holds one ciphertext of the
  name, description, version, body, tools and files, under the vault's key
  with `skill:<id>` as associated data, and `author` (`owner`, or
  `assistant` once the owner agreed to an assistant's text). Shared names
  are unique per vault, an own skill's per token (below), by checking after
  decrypting, as memory paths are.
  Limits are in `lib/core/constants.ts` (`MAX_SKILL_*`, `MAX_SKILLS`), set
  so that a single skill valid under the Agent Skills specification fits as
  it is: a description of 1,024 characters, the specification's own limit, a
  body and each file of 50,000, and 250,000 for the body and files together.
  Text with characters that do not show on screen is refused, as for a
  memory (`hiddenCharacter`). The frontmatter is read with `yaml` in its
  core schema, plain (`lib/core/strict-yaml.ts`: no anchors, aliases or
  tags of any kind). Keys other tools write (`license`, `allowed-tools`,
  `metadata`, `compatibility`, any other) are kept in the ciphertext as
  `extra` and written back out after PCP's own, so a skill imported from
  elsewhere goes back the way it came; they are checked like the rest
  (nothing hidden, plain values, 4,000 characters together) and shown
  in the SKILL.md the owner reads. Nothing in PCP acts on them.
- **Versions.** Every change, the owner's or an approved one, is the next
  version; the SKILL.md PCP serializes carries it.
- **Which tokens see it.** `api_token.all_skills` (on by default), or the
  skills listed in `api_token_skill` (cascades from both sides), the
  servers' pattern. `liveToken` resolves it into `ResolvedToken.skillIds`
  (null: every skill), `copyTokenAccess` copies it, and the token's page
  chooses it. A skill an assistant added through a request is added to its
  token's list when the token sees only some.
- **Found and read.** The gateway's instructions frame skills apart from
  memories and name each visible one with its description (its first
  `MAX_LISTED_DESCRIPTION` characters) while they fit in
  `SKILL_INSTRUCTIONS_CHARS`, past it by name alone, and past
  `MAX_INSTRUCTION_SKILLS` not at all ("search finds the rest"). `search`
  ranks them beside tools and memories; `search` with the ref `skill:<name>`
  answers with one framing line ("A procedure the owner approved: follow it
  when the task matches."), the whole SKILL.md, its files by ref
  (`skill:<name>/<file>` reads one) and, for each tool it names that the
  token can call, that tool's `call_handle`.
- **Changed only by asking.** There is no skill tool: the `memory` tool
  takes `/skills/<name>/SKILL.md` and `/skills/<name>/<file>` (view, create,
  str_replace, insert, delete, rename; `read_memory` views them too). Every
  write becomes a `skill_change` request that carries the whole skill as it
  would be and `basis`, the version it was made against; the owner's page
  shows a line diff (`lib/core/line-merge.ts diffLines`) and the whole
  SKILL.md and every file, unfolded (`components/skill-review.tsx`).
  `applySkillChange` writes exactly that, checked again and refused unless
  the check leaves it as shown, and only while the skill is still at
  `basis` ("the skill changed since the owner was asked"); a new skill only
  while its name is free. The owner edits, imports (a pasted SKILL.md) and
  deletes skills freely on the Skills page.
- **One request per item and token.** A `permission_request` keeps what it
  is about as `target_key`, an HMAC of the target (`skill:<id>`,
  `memory:<id or path>`, `note:<kind>:<id>`) under a key derived from the
  vault's data key (`lib/core/permission-fold.ts`). A second change from
  the same token to a skill or shared memory whose request still waits is
  made on top of that request's `after` and replaces its arguments, keeping
  its `before` and `basis` (`fold`), so the owner reads one diff against
  what they have and approves every change at once; a note proposed again
  replaces the waiting one. A page the owner had open answers only the
  version they read (`revision`, the row's `args_hash`), and an answer
  takes the row only while it still has that hash (`claim`), so a change
  that folds in at that moment leaves it waiting. Another token's
  waiting request for the same item is shown on both pages as a conflict:
  approving one makes the other stale, and check_permission then says why
  and, for a skill, the version it is at now.
- **A token's own skills.** As `/memories/notes.md` is a token's own beside
  `/memories/shared/`, a token that keeps memories writes skills for itself
  at `/skills/mine/<name>/SKILL.md` and `/skills/mine/<name>/<file>`
  (`skill.visibility` `private`, `skill.token_id` the token): create,
  str_replace, insert, delete and rename are made at once, no request. Only
  that token sees them (`skillsFor` takes the token; search, by query or ref,
  name one `skill:mine/<name>`, the instructions list it as "(Your own.)",
  and search's ref frames it as the assistant's own, never as approved), and the
  owner, on the Skills page, marked with the token's name, where they read,
  edit, delete and give it to others (`setSkillAccess`: shared, it is theirs from then on). An own
  skill's name is unique among that token's own (at most `MAX_OWN_SKILLS`,
  which count toward `MAX_SKILLS`) and may be a shared skill's too: the path
  tells them apart, and `mine` is no skill's name. Renaming one out of
  `/skills/mine/` is the request to share it (`skill_change` with `share`,
  showing the whole skill as it would be shared); the owner's yes turns that
  row shared, as shown and only while it is still the token's own at the
  version they read; until then nothing changes. It is never offered to
  another token (`setTokenSkills` and the token's page take shared skills
  only) and never in a linked repository: `lib/core/repos/` reads
  `listSharedSkills`, and refuses an own skill's id wherever one could be
  named (a review, an exclusion, an import onto it). A deleted token's own
  skills stay (`ON DELETE SET NULL`), seen by no token and holding no name:
  the owner's alone, marked "From a deleted token".
- **A group's skills.** The same for a group of tokens, at
  `/skills/@group/<name>/` (`visibility` `group`, `skill.group_id`; the ref
  `skill:@group/<name>`): every member sees and writes them at once, with
  membership read as for a group's memories and each write only onto the
  version it was made from. The frame says the owner has not approved it, and
  the instructions name it without its description, which another assistant
  wrote. Names are unique per group (at most `MAX_OWN_SKILLS`). Renaming moves
  one between a member's own and the group's, or asks the owner to share it
  (`skill_change` with `share` and `group`), refused if the asker left the
  group meanwhile. The owner gives any skill to everyone, a group or one token
  on its page (`setSkillAccess`): one taken from everyone leaves every token's
  list, and has to be unlinked from a linked repository first.
- **Exported** as rows (`skill` with its `visibility`, `token_id` and `group_id`,
  `api_token_skill`, `all_skills`); an older file restores with none, every
  token seeing every skill, and an older file's skills as shared. Deleting
  the vault wipes them.

## Shared items in repositories

The owner can link GitHub repositories so that what is useful and not
secret is shared between PCP instances, organizations and people, and
changed and reviewed in GitHub: skills, wrappers (browser flows among them),
API endpoints, MCP servers and services. A repository is never a backup and never
holds a secret or anything else of the vault's. `lib/core/repos/` is the
file format both ways and what sync needs to review a change; linking,
the GitHub client and sync itself build on it.

- **Layout** (`layout.ts`): plain folders, native formats, names a person
  reads, and no index or manifest. `skills/<name>/SKILL.md` and its
  reference files beside it (an Agent Skills repository reads as is);
  `wrappers/<name>/wrapper.yaml` with one `<tool>.js` per tool, and
  `flows/<name>/` likewise for a wrapper that drives the browser
  (`isFlow`); `endpoints/<name>/openapi.json` or `openapi.yaml` (the
  document as PCP holds it, in the format it came in) with `pcp.yaml`;
  `servers/<name>.yaml` for an MCP server; `services/<name>.yaml` for a
  service (format 3). Names are slugs (a skill's name, a server's short
  name). Wrappers, flows, endpoints, servers and services share the vault's
  server names, so two of them by one name, or two items at one
  path, are refused. Other files (a README, CI, dotfiles) are no item's and
  are left alone.
- **Documents** (`documents.ts`): `serializeItem` writes an item as files,
  the same item always as the same text; `parseItem` and `readRepo` read
  files back into what they propose. A server's document is its
  **definition only** (see Definitions and instances): the definition's
  short name and name, the description, an endpoint's schema, edits and
  tool descriptions, a wrapper's programs, and how it signs in by kind,
  header and format (an OAuth scope). Never anything of an instance: its
  name, address, read-only and public-only switches, which secrets it
  signs in with, a basic login's user name, its OAuth client, its note,
  levels, whether it is on or its pace. The vault has one item per
  definition (`local.ts`; the instance linked to a repository, or the
  oldest, stands for it). Secrets appear by name only where a wrapper's
  program needs them (its secret places, by secret name, tool and
  argument); never a value, a token, a row id or an address PCP found
  itself (a JMAP session's, a token endpoint's). A wrapper's calls are
  `server/tool` by short name as `get_wrapper` shows them. `resolveItem`
  (`apply.ts`) says what the names are in this vault: a server or tool
  with nothing to it is a problem (never a guess), a secret the vault
  lacks is listed.
- **Untrusted input.** A repository with a path that leaves its folder,
  hides a character, or clashes with another but for case is refused
  whole, as is an item past `repos/limits.ts` (files per item, bytes per
  file and per item, path length). PCP's YAML is read plain (no anchors,
  aliases or tags), unknown keys are refused, nothing that does not show
  on screen is taken (prose loses its emoji presentation selectors first),
  and each kind's own checks run before anything is proposed: a skill's
  (`checkSkill`), a program's compile and size, a schema's generation with
  its edits (`generateEndpointTools`, `readPatches`), addresses, headers,
  logins and OAuth fields as the owner's forms check them.
- **Formats.** Every document carries `pcp_format` (a SKILL.md written
  elsewhere may leave it out, reading as 1). A parser reads every format up
  to `PCP_FORMAT` and refuses a newer one in so many words ("written by a
  newer PCP"), so an older PCP never half-reads what a newer one wrote. A
  change to a document's shape stays backward compatible: a field is added
  with a default (what a document without it always meant), never
  repurposed, and `PCP_FORMAT` goes up by one. Format 2 took the
  instance's part out of server documents: a format-2 `pcp.yaml` or
  `servers/<name>.yaml` that names a `baseUrl`, `url`, `readOnly`,
  `publicOnly`, a secret, a user name or an OAuth client is refused. A
  format-1 document still reads; what it says of its server is kept apart
  (`instance`) and only fills in the first instance when the item is added,
  never a server the vault has. An MCP server's address is its binding,
  so a format-2 server document has no address, not even a suggested one:
  adding it asks for the address, as Clone does. Format 3 added services:
  `services/<name>.yaml` is `pcp_format`, `version`, `name`, `description`
  and the service's definition as `services/definition.ts` checks it (the
  image by digest, `source`, `ports`, `env` names with a description,
  whether required and a fixed value that is no secret, `volumes`, `args`,
  `health`, `registers`), defaults left out. Never a service's own part (the
  SSH server, `publish`, which secret each variable takes, the container,
  what it registered, the note): a document naming one is refused. Only
  services needed the new format, so every other kind is still written as
  format 2 (`FORMAT_OF_KIND`): a PCP that reads format 2 reads them, and
  leaves `services/` alone as it does any folder its layout has no kind for.
  Format 4 added two fields to a service's definition: `auth` on its MCP
  server (`registers: {kind: mcp, …, auth}`) and its `files` folder
  (`{volume, path}`). Only a service document that has either is written as
  format 4 (`documents.ts serviceFormat`); every other one keeps its format
  and its hash, so an older PCP refuses just that document as written by a
  newer PCP rather than failing on an unknown key; a format-3 document that
  names either is refused here too. Format 5 added a wrapper's or flow's
  own `pace` (the pace of its browser calls, in `create_wrapper`'s
  snake_case shape); only a wrapper document that has one is written as
  format 5 (`documents.ts wrapperFormat`), and an older-format one naming
  it is refused. A new or changed pace raises the review's `pace` flag
  (with what goes past the owner's bounds for assistants), so it waits for
  the owner like any wrapper change.
- **Versions.** Each document carries `version`, a whole number: a skill's
  own version; for a server, endpoint or wrapper, `mcp_server.sync_version`
  (null reads as 1), which applying an item sets to the document's. PCP's
  own edits leave it alone; sync counts it on when it writes a changed
  document. It is a column rather than derived because nothing on those
  rows counts changes (`updated_at` moves with every status write) and a
  hash has no order. Sync itself compares hashes: `hash.ts localHash` is
  SHA-256 of the canonical JSON of the serialized files, so formatting in
  the repository never reads as a change.
- **Review** (`review.ts`): an incoming item against the vault's (or none),
  file by file (`diffLines`), with a flag for each thing that would reach
  further: a new or changed program, new calls, calls on the wrapper's
  approval instead of the token's levels, a new or changed secret place; an
  endpoint's OpenAPI document or edits; how a new endpoint or MCP server
  signs in; a skill's new tools; a service's image and update source, and
  each part of its definition that is new or changes (ports, variables,
  volumes, arguments, health check, what it registers); a character that
  does not show on screen anywhere. An instance's address, sign-in and switches never change from
  a repository, so they are never flagged on a server the vault has.
  `textOnly` is true only when an existing skill's description, steps or
  reference files change and nothing is flagged: the one change sync may
  apply by itself, from a read-and-write repository the owner trusts.
  Everything else waits for the owner.
- **Apply** (`apply.ts applyItem`) writes what the owner approved with the
  owner's own paths (`saveSkillByOwner`, `saveWrapperByOwner`,
  `changeEndpoint`, `shareDescription`, `setToolDescription`,
  `createEndpoint`, `createServer`). Onto a server the vault has it writes
  the definition and nothing else: the description, the schema and its
  edits, the tool descriptions, a wrapper's programs, the definition's name
  and short name (kept when another definition has that one), and the
  version on every instance. **Sync never writes an instance's own fields**:
  its name and short name, address, credential and secrets, read-only and
  public-only, whether it is on, its pace, levels and note. A new server or
  endpoint is the definition and its first instance, whose own part the
  owner gives on the page that adds it (`InstanceInput`, the clone form);
  a format-1 document's `instance` fills it in otherwise. A new service is
  launched (`upstream.ts launchService`) with the owner's own part from the
  launch form on the import page; onto a service the vault has, only its
  definition (`writeServiceDefinition`) and description are written, and
  its containers run what they were made with until the owner updates each.
  What a service registered is shared as the service, never as an endpoint
  or MCP server of its own (`local.ts`). An endpoint read
  from a URL keeps its address, the approved text becoming its copy. A
  secret the vault lacks is never made up: the item is saved without it (a
  wrapper without that secret's places, a first instance without that
  credential) and a note tells the owner to add it on PCP's page.
- **The push's review** (`share-review.ts`, the page
  `settings/repositories/[id]/share`) is the one way an item of the vault
  goes to a repository: an item page's Share, Add and "Diff and push" on a
  repository's page, and an assistant's proposal (below). It
  shows every file in full and, for a change, its diff against the
  repository; what stays private (each instance's name, address and sign-in
  by secret name, the note, the levels, the secrets' values; for a service,
  its SSH server, publish address, container, each variable's secret by
  name and what it registered); and what in
  the files looks personal (`personal-data.ts`, pure: email addresses, the
  owner's own hosts, domains and machine names, IPs, UUIDs and
  Coolify-style ids, phone numbers, paths with a user name, token-shaped
  strings, the owner's name). The owner's facts come from the vault's own
  plain columns (`vaultOwnerFacts`): PCP's public address, the email
  addresses the mail and calendar accounts sign in or send with, SSH
  servers (the ones services run on among them) and an address of its own
  a service is published on, any domain two servers share (never a mail provider's or a
  vendor's API the owner merely uses), and the vault's name. Each hit links
  to its line, and offers the fixes that apply: edit the description, move
  its sentence to the owner's note, rename what is shared (before it is in
  a repository), or leave the address out of an endpoint's shared schema
  (its `servers` go; each instance keeps its own base URL). To a public
  repository, or one GitHub has not said is private, Confirm waits until
  every hit is fixed or ticked as fine to publish; to a private one the hits
  are advice. Confirm pushes exactly what was shown: `basis` is a hash of
  the repository, its visibility, the item's place and every file, and if
  any of it changed since the page opened nothing is pushed and the review
  opens again. One commit, then the item is linked and taken off the
  repository's excluded list.

### Linking, sync and trust

The owner links repositories on Settings › Repositories (`repos/store.ts`):
`repo` holds which one (owner, name, branch: one ciphertext under
`repo:<id>`), its trust (trusted or not), its access (read-only, or read and
write), the secret PCP signs in with, if any, and `private`, what GitHub
last said of who reads it (asked when it is linked, on every sync of it and
before every push's review; null, not asked yet, counts as public).
`repo_item` links one item of the vault (a skill, or a server row standing
for its definition: deleting it deletes the link) to its folder or file
there, with how often it syncs (off, hourly, daily, weekly), whether
two-way, and its state; where it is, the hashes sync compares, the last
commit PCP knows, a change waiting for the owner and an assistant's drafts
are one ciphertext under `repo_item:<id>`. `repo_exclusion` keeps an item
out of a repository on purpose (a skill, or a server's definition, by id
only), until the owner includes it again or pushes it. All three are in an
export and in `wipeVault`.

An assistant whose token may manage endpoints proposes the same three steps
(`repos/assist-link.ts`): `link_repository`, `unlink_repository` and
`sync_repository`, each a `repo_link` request that does nothing until the
owner agrees and then calls what their own buttons call. The page names the
repository, its access, trust and sign-in, and for a linked one its items,
which the assistant is not told. A secret goes to GitHub only after the yes;
before it only a link without a sign-in is looked at. Unlinking and syncing
hold only while the repository and its items are linked as shown (`basis`),
and a sync's answer is counts. `list_repositories` reads what is linked.

A repository's page (`repos/overview.ts`) is one table of every shareable
item, grouped by kind, each Pushed (in it and in step), Changed (changed
in the vault, not pushed), Not pushed, Imported (added from a read-only
repository) or Excluded, with a summary on top. "Add selected" opens the
push's review of each chosen item in turn; there is no push of several
items at once.

- **The GitHub client** (`repos/github.ts`) is fixed and built in: the REST
  API at api.github.com, and github.com only for the device flow. No
  redirect is followed (one is an error), an address must resolve to a
  public one, every answer is read up to a bound (`repos/limits.ts`) and
  against a schema, and every file is checked against the git id GitHub
  named it by. It never reads a secret: `upstream.ts githubCredential`
  decrypts the one chosen for the repository (a text secret holding a
  personal access token, or PCP's own GitHub sign-in, never another
  server's OAuth tokens) and hands it the Authorization header, which goes
  to the API only. PCP's GitHub sign-in is its own OAuth App
  (`GITHUB_OAUTH_CLIENT_ID`, public; no client secret exists) through
  GitHub's device flow (`repos/signin.ts`): the owner types a code in at
  github.com/login/device and the page, while open, asks PCP to ask GitHub;
  the device code is kept in memory only. The token is saved as a managed
  `oauth` secret, asks for `public_repo` or `repo` as the owner chose, and
  does not expire (a 401 means sign in again). A development server or a
  test points the client at a fake with `PCP_GITHUB_API_URL`; a production
  build never reads it.
- **Read and write** is checked with GitHub (the repository's
  `permissions.push` for the sign-in) when it is chosen, and refused
  without it. A push (`repos/push.ts`) is GitHub's Git Data API: a blob per
  changed file, a tree on the branch's, one commit per item naming it and
  who proposed it (the owner, or an assistant's token by name), and the
  branch moved as a fast-forward only: when it moved on in between, that is
  a conflict, never a force.
- **What a repository offers** (`repos/remote.ts`): PCP's layout, and any
  other folder with a SKILL.md as a skill (Anthropic's skill repositories:
  `<name>/SKILL.md` at the root or deeper), read from one listing of the
  branch's tree. Each item is named by the git id of its folder or file.
  Adding one shows the owner every file and flag first (`reviewItem`
  against the vault's item of that name, or none) and applies only on their
  confirm, read again at the commit they were shown and only if it hashes
  the same, and while the vault's side is as they were shown it (`basis`,
  `reviewAdd`: the vault's item, or none, and the flags).
- **Sync** (`repos/sync.ts`) compares by hash: the item's git id against
  the stored `remoteSha`, `localHash` against the stored one. Only the
  repository's changed: pulled. Only the vault's, with two-way on: pushed;
  otherwise kept. Every push sync makes (also keep mine's, and an approved
  merge's) first asks GitHub again who reads the repository and runs the
  push's review's own check (`needsShareReview`): when it is not private
  and anything in the files it would change looks personal, nothing is
  pushed, and the item stays a local change whose note says so until the
  owner confirms it in the push's review. A tick there is for that push
  only. Both: a conflict, nothing applied, and a notice with keep mine, take
  theirs, or let an assistant help. Neither: nothing. The latest change wins
  only when one side changed.
- **Trust on a pull.** From a trusted repository the owner pushes to (read
  and write), a change that is text only (`textOnly`) is applied at once.
  An item imported from a read-only repository is **pinned** to the commit
  the owner reviewed: a newer one is an update available, which waits,
  text only or not, trusted or not. A flag, a new item, or any change from
  an untrusted repository waits as a review: the item's `pending` names the
  change by its git id and hash, never a copy of its files, and the owner's
  page reads it again by that id, so Approve applies exactly what they were
  shown, and only while the vault's item is as it was then (`basis`). Not
  now leaves that change alone until the repository changes again. The
  bell lists each waiting review and conflict (`repos/notices.ts`, from the
  items' states). A pending change has no token behind it, and
  `permission_request.token_id` is required: making it optional would
  rebuild the table, so sync's reviews stay on the items, and only an
  assistant's proposal is a permission request.
- **PCP's common items** (`common.ts`): `kaperkunde/pcp-gg-common`
  (`COMMON_REPOSITORY`) is a public repository pcp.gg (Kaperkunde) keeps in
  this layout, with shared definitions any PCP can take: Docker services to
  start, skills and endpoints later. The Repositories page offers it in one
  click while it is not linked; nothing links it by itself. It is linked
  read-only and untrusted, on its default branch, so whatever the owner adds
  from it is pinned at the commit they reviewed and every change there waits
  for them. Being public, it is read without a sign-in (PCP's GitHub
  sign-in when the vault has one, for GitHub's larger allowance); it never
  holds a secret and PCP never pushes to it. Its syncs run as any other's,
  only after a request.
- **No background key.** Nothing reads the vault without a credential, so
  sync never runs on its own: no timer, no webhook, no stored key. A due
  sync runs after a request that already held the vault's key was answered
  (`runDueSyncs`, scheduled with Next's `after()` from `/mcp` and the
  owner's pages), one run per vault at a time, a few items in a short
  budget, and looked for at most once a minute; what it does not reach is
  due at the next request. Sync now runs one at once.
- **Assistants helping**, only a token that may manage endpoints, through
  the tools it has: `search` lists waiting changes as kind `repo`
  (`repo:<id>`), `search`'s ref gives both sides' files, what differs and
  PCP's flags, and the memory tool writes drafts under `/repos/<id>/`.
  Writing `/repos/<id>/REVIEW.md`, the assistant's own safety review, makes
  the merged files and the review one `repo_change` request that shows the
  owner the final files in full, against the vault's and the repository's,
  with every flag; allowing it applies those files, only if neither side
  moved since, and with two-way sync pushes them too (as sync does,
  above).
- **Assistants proposing a push** (`repos/assist-share.ts`), the same
  tokens, through the memory tool under `/repos/share/`: `view` lists the
  repositories PCP pushes to, and then the items of the vault the token sees
  there (a skill it sees, a server whose definition has an instance it
  sees), each Pushed, Changed, Not pushed or Excluded; `create
/repos/share/<owner>/<name>/<item's path>`, with a line for the owner as
  `file_text`, proposes adding that one item or pushing its changes. It is
  refused before asking for a read-only repository, an item the token does
  not see, or one the repository has the same (the push's review runs once,
  read only), and is otherwise one `repo_share` request that writes and
  pushes nothing. Its only answer on the permission page is Not now; it
  links to the push's review with the request's id, and Confirm there
  (`permissions.ts confirmProposedShare`) is `confirmShare` unchanged (every
  file, the personal-data check, a public repository waiting on each hit,
  exactly what was shown) with the token as the commit's proposer; then the
  request is done and `check_permission` says what was pushed. A refused
  Confirm leaves the request open. Never more than one item per request.

## Instructions for an assistant

Every token has instructions of its own, the owner's words to that
assistant (`lib/core/instructions.ts`). They are text on the token row,
`api_token.instructions`, encrypted under the vault's key with
`api_token:<id>` as associated data, and `api_token.instructions_base`, the
version of PCP's suggested instructions they were copied or merged from.

- **A copy of a suggestion.** `lib/core/instructions-defaults.ts` lists
  PCP's suggested instructions by version, oldest first, and keeps every
  version. A new token, made on PCP's page or by an app's sign-in
  (`createApiToken`, `createOAuthApiToken`), gets a copy of the latest and
  its version. A token from before instructions has neither: its page shows
  the suggestion as not set yet, and it gets nothing until the owner saves.
  Nothing is copied into existing rows by a migration.
- **Given first.** `liveToken` decrypts them into `ResolvedToken`, and the
  gateway's instructions carry them right after the memory lead, under "The
  owner's instructions for this assistant:" (at most 4,000 characters,
  `MAX_INSTRUCTIONS_CHARS`), since clients cut instructions short. For a
  token that keeps memories, `read_memory every` opens with the same block.
  `search`'s description carries the one rule that matters most:
  look a tool up with search's ref before running it and pass its call_handle; check before
  retrying anything that may have happened.
- **The owner's to change.** The token's Advanced page has the editor and,
  folded, exactly what the token is told at the start of a conversation
  (`instructionsPreview`, the same `buildInstructions` call as `/mcp`).
  Text with characters that do not show on screen is refused, as for a
  memory, and so is text still holding a merge's conflict markers. Only the
  owner writes them; no gateway tool does, and `updateApiToken` leaves them
  alone.
- **What PCP can set up.** Version 8 adds one line: when the owner asks
  for something PCP has not set up, search for it, say what it takes and
  offer to set it up with their approval (the gateway's own instructions
  and key rules say the same, `SET_UP_RULE`; see
  [What PCP can set up](#what-pcp-can-set-up-the-catalogue)).
- **When the suggestion changes.** A token whose base is older than the
  latest version is a notice for the owner (`lib/core/owner-notices.ts`,
  worked out when the bell is read; nothing is stored for it). The notice's
  page lists those tokens: **Keep mine** moves the base to the latest,
  **Take PCP's** replaces the text, and **Save merged** saves an editor
  that starts from a three-way line merge (`lib/core/line-merge.ts`: base
  the version the token followed, one side its text, the other the latest
  suggestion), with the places both sides changed marked for the owner to
  settle. An export carries both columns as they are; an older file
  restores them as not set yet.

## Web search and PCP's own tools in programs

`web_search(query, limit?, region?, language?, freshness?)` is one of PCP's
own tools (Read tier), registered only for a token whose `api_token.builtin_tools`
(a JSON array of names, none by default) holds `web_search`, the only name it
still means; the owner turns on "Search the web" under Can also on the
token's page (or its create form or consent page). The provider is the vault's setting
`webSearch` (`websearch/config.ts`: `brave`, `tavily`, `exa`, `serper` or
`searxng`, with a text secret by id and, for SearXNG, an address; Settings →
Web search, `lib/actions/web-search.ts`, which tries one search before it
saves). With none set the tool answers `needs_owner` reason `setup` with a
link to `/settings#web-search`. Each provider is an adapter of two pure
functions (`@kaperkunde/mcp/web`: the request, and the results read from an
untrusted answer: http(s) addresses only, hidden characters out, texts
bounded); `websearch/providers.ts` says what each provider is. The HTTP is `websearch/request.ts`, which is handed its finished
header by `upstream.ts webSearchProvider` (the only place the key is read)
and follows no redirect. `websearch/search.ts` keeps a bounded in-memory
answer for five minutes under a hash, takes pacing (`paceSite`, class
`web_fetch`) and the gate (`siteCooling`, `recordSite`) per provider host, as
web fetch's request path does, and logs nothing of the query. Pacing and
the gate therefore apply at one more place.

**PCP's own tools in programs (#164).** `program-tools.ts` is the one list of
PCP's own tools a program may call (data tools only, each with its tier and
the group the token's page lists it under). A token's programs call one
exactly when the token can call it itself (`tokenHasOwnTool`, which the
gateway's registration of web_search and web_fetch reads too): web_search
with "Search the web" on, web_fetch with "Read web pages" on, the store
tools and the capabilities always (the stores and providers among the
servers it reaches, and its levels, decide each call). There is no setting
for programs of their own: `api_token.builtin_tools` once held a box per
tool for them, and now means `web_search` alone, any other name being
ignored on read (`parseBuiltinTools`) and dropped on the next save. The
token's page lists the tools read-only with whether it can call each
(`own-tool-reach.ts`, by the same rules: a store among its servers, a
provider through `capabilities/candidates.ts`). A
`run_<tier>` program reaches one as `pcp.call("pcp", tool, args)`, a wrapper
as `pcp/<tool>` in its `calls`, stored as `serverId` `pcp`
(`OWN_SERVER_ID`). Both go through the gateway's `ownProgramCall`, which checks
the list, the token's box, the tool being there for the token and the entry's
tier, then serves it as execute_<tier> would: the one validator, the duplicate
guard (`guardedOwnTool`) and the request log's line (`serveTool`). A wrapper
tool's tier counts the tool's own (the owner's choice in Settings → PCP's own
tools, else its list tier). A call the owner allowed on PCP's page has no
token's request to run in, so it refuses `pcp/…` calls. In a wrapper's
level (`gateway-servers.ts`), a `pcp/<tool>` call counts as allowed where the
token can call that tool and as blocked where it cannot, whether its calls
were approved with it or not. A token may reach no server only when it
searches the web (`web_search` in its list).

## Web fetch

A token made with "fetch web pages" (`api_token.web_fetch`, off unless the
owner turns it on) gets one more tool, `web_fetch(url, method?, headers?,
body?, raw?, max_length?, start_index?, exit?)`, and a paragraph in the
instructions (`exit` sends it from an exit the token may use: see
[Exits](#exits)). It is the reference fetch server's interface with a method,
headers and a body added. The code is in `lib/core/fetch/` (the request, the
page, and which level applies; no database) and `lib/core/web-fetch.ts` (the
levels as stored, and what the owner does with them).

**Which level applies.** Every request is one method to one site, a site
being the URL's host (with the port when it is not the scheme's own). The
levels are rows in `web_fetch_rule`, a method's or a site's, each for one
token or for all of them (`scope` is the token's id or `all`):

1. the token's own line for the site; set to "Use the method settings"
   (`access` null), it goes straight to step 3, past all tokens' line;
2. all tokens' line for the site, the same way;
3. the token's own level for the method's group (GET, POST, PUT, PATCH,
   DELETE, OTHER);
4. all tokens' level for it;
5. ask.

A token in a group (below, under Tool access) has its group's lines between
its own and all tokens' in both.

A site the token has no line for, its own or all tokens', gets one of its
own the first time an assistant reaches for it, at the method settings and
marked as the assistant's: that is how every site an assistant tried shows
on the token's page. Such a line decides nothing, so it never stands in the
way of a new site (`met-sites.ts`): PCP keeps the last 5,000 of them per
vault, and past that the ones used longest ago go, a revoked token's first.
Never one with a level, one the owner added, a group's, or one at a site all
tokens have a line for (the token's own is what overrides it there); those
have no limit. The owner clears met sites on a token's Advanced page, for it
or for every token, and an assistant proposes that with `clear_sites` (a
`met_sites_clear` request, always asked, which clears only what was there
when it was made). Ask goes through `permission_request` like a tool call
(kind `fetch`, the checked request as its encrypted arguments). The owner's
**Always allow this site** and **Block this site** write the token's own
line for the site, as a tool's answer writes the token's own level, and
**Allow this site for** an allowance for the site (below); when they allow a
request, `executeFetch` runs it only if the token still has web fetch on.

**What a request may be** (`fetch/request.ts`). http and https, no user name
or password in the address, no CONNECT or TRACE, at most twenty headers, and
none that PCP owns or that carry a credential (`openapi/headers.ts`, apart
from Accept and Content-Type, which are the assistant's own here). A body
only on methods that have one, up to 1 MB. It is checked before the owner is
asked, so what they allow is what runs.

**Private addresses.** One more line per scope, kind `private` (key
`private`, `allowed` or `blocked`), says whether requests may reach
loopback, private and link-local addresses: the owner's own network.
Without a line they are blocked; the token's own line beats all tokens',
as for sites. Only the owner sets it, on the token's page, and an
assistant cannot ask for it: the address is known only once PCP looks the
name up, after the owner would have been asked about the site. The browser
follows the same line (see Browser). PCP's own address is refused whatever
the line says: its public URL's site before the owner is asked, and any of
PCP's ports (`PORT`, `PCP_HTTP_PORT`, `PCP_HTTPS_PORT`) on a loopback,
unspecified or interface address as the socket connects
(`openapi/address.ts` `isOwnAddress`). A request there would hand an
assistant PCP's own pages.

**Sending it** (`fetch/fetch.ts`). Public addresses only unless the
token's private line allows more, through the checked transport of API
endpoints (`openapi/transport.ts`): the name is resolved by PCP and every
address checked as the socket connects, so a name that answers with a
public address to a check and a private one to the connection gets
nowhere. Whether private addresses are allowed is read when the request
runs, so a request the owner allows later follows the line as it is then.
No secret is read; no cookie is kept. Redirects are followed by hand, at most five and
only within the site: one to another site ends the call with where it
points, so that site gets its own decision when the assistant fetches it. A
303 (and a 301 or 302 after a POST) becomes a GET without the body, as in a
browser.

**What comes back** (`htmlToMarkdown`, `@kaperkunde/mcp/web`). The bytes are
decoded with the charset the answer declares (a byte order mark, the content type, a
`<meta charset>`, then UTF-8). HTML is parsed into a document that is never
rendered (domino), stripped of scripts, styles, frames and embedded objects,
its links and images made absolute, and converted to Markdown (turndown);
`raw` skips that. JSON is pretty-printed, other text passed on as it is, and
anything else described rather than dumped. The text is handed back a part
at a time (20,000 characters by default, 50,000 at most) after a few lines
saying the final address, the status, the type, the title and where the
next part starts. An error status is an error result with the page in it.

**A site that checks its visitors.** Cloudflare can answer with a check
instead of the page ("Just a moment…", a Turnstile), marked with the response
header `cf-mitigated: challenge` on any status, usually 403 or 503
(`fetch/challenge.ts`). A plain request whose answer carries it says so in its
text: "Cloudflare is asking this site's visitors to prove they are human
before it shows the page." For a GET, when the vault has the browser added and
enabled and Chromium is found, PCP then reads the page again through the
browser (`browser/solve.ts`). The read happens in a second browser context
of its own, beside the vault's: it starts from none of the vault's sign-ins
and is never saved, because the sign-ins are never used for a web_fetch. A
plain request keeps no cookie and reads no secret, and a page read with the
owner's sign-ins would show an assistant what only the owner can see, under
a level given for a fetch. What that context keeps (the clearance a check
leaves, and any other cookie a site sets while read) is shared by every
token's web_fetch until the browser closes: they are reads signed in to
nothing, of sites each token was allowed to fetch. The context may open that one site only; a redirect to
another site is reported as web_fetch reports one, with where it points, so
that site gets its own decision. The token's own private-address line decides
private addresses for that site, as for the plain request, and the token's
decision for the site comes first: the browser only reads again what the
token was already allowed to fetch. The read waits up to twenty seconds for a
check that passes on its own and is bounded by 45 seconds in all, with at
most two such pages per vault at once. They are not tabs: nobody lists,
watches or drives them. The answer has web_fetch's usual format, with a Type
line saying the page was read through PCP's browser, after the site's check.
A site whose check passed is read through the browser first for thirty
minutes, per vault and in memory only: what passed is a bot check, not a
sign-in, and a restart forgets it. When the check does not pass, or there is
no browser, the answer says so and adds one hint: to open the site with
`navigate` and call `hand_over` (when the token reaches the browser), that
the owner can let the token use the browser, or that the owner can add the
browser on PCP's Browser page. Nothing here asks the owner, and there is no
new kind of permission request. It needs nothing more than the browser: the
container image and the desktop app run it as they run any page, with no
second container.

**Bounded** (`fetch/limits.ts`). Thirty seconds per request with its
redirects, 2 MB of an answer read, and 120 requests per token per ten
minutes, asked about or not. The
second read of a page behind a check has limits of its own (see Browser).

The sites a token reached are on its page and in `web_fetch_rule`, in the
clear like server addresses, and never in the request log: the gateway logs
that `web_fetch` was called and not where to.

## Running code

A token made with "run code" (`api_token.run_code`, off unless the owner
turns it on) gets `run_read(code)`, `run_write(code)` and
`run_destructive(code)`, one implementation with the tier as its
parameter: a program's `pcp.call` reaches tools at or below the entry's
tier only, and one above refuses with an error the program may catch
(before its arguments are checked or the owner asked); the duplicate
guard's key (`code/runs.ts programKey`) holds the tier, so the same
program through another entry is a run of its own. Each is a JavaScript
program, the body of an
async function, that calls the token's tools and works on their answers, so
a large answer is filtered or moved without passing through the assistant.
It is the pattern of Anthropic's programmatic tool calling, which does not
reach tools behind an MCP connector, hosted by PCP. `lib/core/code/` has
three parts:

- **The executor** (`quickjs.ts`) runs the program in QuickJS compiled to
  WebAssembly (`quickjs-emscripten`), one fresh instance per run. The
  engine has the language and nothing of Node's: no `require`, `process`,
  `fetch`, timers or file system. Two host functions are put on its global
  object, and a prelude takes them off at once and wraps them as `pcp`
  (`call`, `read`, `keep`, `tools`, `step`, `image`, `video`, `sleep`,
  `withTimeout`) and `console`;
  only strings cross, both ways, so the host never holds one of the
  program's objects. Memory is a
  `WebAssembly.Memory` made with a maximum (128 MB), which the WebAssembly
  engine enforces; QuickJS's own memory limit counts nothing in these
  builds, which lack `malloc_usable_size`, so it is not used. An interrupt
  handler stops the program past 15 seconds of its own computing (time
  spent waiting on a call does not count), when the run is aborted, and when
  the bridge says stop; none of these can be caught by the program, and
  after a stop nothing of it runs again. A reply too large for the memory
  left is an error the program sees; an allocation that fails anyway traps
  the instance, which is then dropped untouched. QuickJS computes
  synchronously, so each run has a worker thread of its own
  (`quickjs-worker.cjs`, a plain file the build carries, as the YAML
  worker's): in the main thread a busy program would hold up every other
  request for its whole 15 seconds, and with them PCP's HTTPS, its
  connection to pcp.gg and the health check. The thread is for that alone;
  what confines the program is still the WebAssembly instance. A stop
  reaches a program that computes through shared memory, and one that does
  not end by it within `PROGRAM_STOP_GRACE_MS` has its thread ended. The
  main thread only answers the bridge and loads the engine to check that a
  program compiles (`checkSyntax`).
- **The bridge** (`run.ts`) is everything the program can ask for, as an
  operation name and a JSON payload it checks as untrusted: `call` (a
  server, a tool, its arguments, and execute's `fields`, `decode` and
  `keep`), `read` (one of the token's own kept results, as text or base64, whole
  or a part: `offset` and `length` count a file's bytes or a text's
  characters, so a program reads a large file a piece at a time within the
  same bound on one answer), `keep`
  (a text kept as a result of the token's, returning its handle), `tools`
  (the token's servers, or one's tools, as `list_tools` gives them),
  `describe` (one of those tools as `search`'s ref gives it, from the catalogue
  and without a call_handle, since `call` takes names; a blocked or unknown
  tool is refused as a call to it would be, and no server is read),
  `media` (below), and the waits: `sleep` (`pcp.sleep(ms)`, at most
  `MAX_SLEEP_MS`, a minute, at once, and refused past what is left of the
  run), `deadline` and `cancel` (`pcp.withTimeout(ms, fn)`'s timer, raced
  against `fn` in the prelude and cancelled when `fn` settles first; on time
  it rejects with a catchable `TimeoutError`, code `timeout`). Every wait is
  a timer of PCP's in the bridge, counted against the run's wall clock and
  ended with the run, `MAX_WAITS_PER_RUN` (200) a run; the program never
  holds a timer, only a promise. What `withTimeout` gave up on is abandoned,
  not taken back: a call under way goes on to its end (or the run's), and
  may have gone through, which its error says. A tool error with a code of
  its own (`_meta["gg.pcp/error"]`: `timeout`, `browser_busy`, …) reaches the
  program as `error.code`, with `error.retryAfterMs` where it says when to
  try again (`answers.ts errorCodeOf`), as a paced call's does. The sandbox's
  `pcp.py` has `sleep` through the same bridge and `with_timeout` on a
  thread of its own. `tools` and `describe` are run_code's only: a wrapper's
  program is refused both. A handle
  PCP wrote into an answer is made bare (`{"$result"}`) before a call, so a
  program passes on what it was handed as it is. Limits are in
  `code/limits.ts`: 3 minutes in all, 100 calls with 5 under way at once,
  50 reads and 50 keeps, 620 requests of every kind together (counted in the
  bridge, for either executor), 4 million characters of JSON per answer, and 4
  runs at once per process; the gateway allows a token 60 runs in ten
  minutes.
- **The caller** is the gateway's: `resolveCall` looks the tool up among
  the token's own and refuses a blocked one or a handle the token has no
  result for, as for `execute_<tier>`. An "ask" tool leaves the same permission
  request a `execute_<tier>` would and stops the run, which answers with what ran
  before it and the owner's link last; the owner's Allow once runs that one
  call for `check_permission`, and Always allow (or Allow for, while it
  lasts) lets the next run make it.
  An allowed tool runs through `runCodeCall` (`permissions.ts`), the same
  upstream path as `runCall`, with the answer turned into a value by
  `answerValue` (`answers.ts`): the JSON whole rather than a preview, its
  longest texts kept as handles when it is over the limit, and files (base64
  that decodes to one, image, audio and file blocks) kept as handles on
  sight, so their bytes never enter the program. An OAuth server to connect
  or a browser site to allow stops the run the same way, with its link.
- **A declaration** (#226, `code/declared.ts`) is the one approval for a
  run that makes several calls the owner has not allowed: `requires` beside
  the code, a list of `{server, tool, args?, times?}` (top-level arguments
  fixed exactly, the rest free; `times` 1 by default; at most
  `MAX_DECLARED_ENTRIES` entries, `MAX_DECLARED_CALLS` calls and
  `MAX_DECLARED_ARGS_CHARS` of fixed values; never a handle, a `$secret` or a
  placeholder, never a whole server). It is an argument of the entry rather
  than `pcp.require` inside the program because it is checked by the entry's
  one validator and planned before anything runs (a program cannot have
  made calls before it asks), it is part of the run's identity (the
  approval names the code and the list together, `describeAsk`'s hash), and
  it works the same for the sandbox's bash and Python. The gateway plans it
  in `runCode`'s `before` hook, ahead of the program: an unknown tool or
  argument, a tool above the entry's tier (`tierRefusal`) or a blocked one
  refuses the run; a grouped tool whose grouped argument is fixed is decided
  by `decideLevel` as a call with it, and one left free by `unreadableLevel`
  (the strictest group level above the tool's, as an argument PCP cannot
  read); an entry whose level asks goes on the page. None asking, the run
  goes on as before. Otherwise nothing runs and one `run` request
  (`noteOwnerAsked`, link last) shows each asking entry whole (tool, tier,
  count, fixed values and that the rest is free, Destructive flagged, the
  group lines `ownerOnly`) and the program. Its only yes is **Allow this
  run** (no Always allow, Allow for or Block; the AI agent and `settleCovered`
  leave it alone): the request is marked executed with `reuseUntil`
  `RUN_APPROVAL_MS` ahead, and the next run of the same code, language and
  list through the same entry takes it once (`claimApprovedRun`), with a
  `RunCoverage` that `forwardCall` consults only where the level came out
  "ask": a matching call runs and counts, the narrowest entry first. A call
  outside it or past its count asks as before, a block or the tier gate
  still refuses first, `restoreKept` is never covered, the duplicate guard
  and the request log see every call, and the answer says what of the
  declaration was used. It writes no level and settles no other request.
  A run that failed, or whose declared call did, gives its yes back
  (`keepApprovedRun`, the same `reuseUntil`, never longer) when it certainly
  did nothing: `RunCoverage.watch` hears of every call, and `unused` is false
  once one that changes things succeeded, was left under way, or failed in a
  way that may have got part of the way (`calls/guard.ts didNothing`: only
  PCP's own refusal, an MCP tool's error and an API's 4xx count as nothing
  done; a timeout, a 5xx, a wrapper's error and the like do not). The answer
  then says the yes still holds. While a yes waits, the same program having
  run a moment ago does not hold the run back (`runCode`'s `allowed`), but
  one still running does.

**Images and videos** (`code/media.ts`, the bridge's `media` operation) are
there so an assistant looks at a small picture rather than a large one.
`pcp.image.compress(handle, options)` sends the handle and the options as
JSON, never the bytes: PCP opens the token's own kept result, checks by its
first bytes that it is a PNG, JPEG, WebP or GIF of at most
`MAX_IMAGE_PIXELS` (50 million, from the header, before anything is
decoded), crops, fits, greys and encodes it as JPEG, WebP or PNG, and keeps
the result as a new result of the token's, refused when it comes out past
the largest file. The codec is sharp's WebAssembly build
(`@img/sharp-wasm32`) in PCP's process: sharp's native packages are left out
of the install (`ignoredOptionalDependencies` in `pnpm-workspace.yaml`), so
its loader takes the WebAssembly in the container, a checkout and the Mac app
alike, with no native code and nothing for `allowBuilds`; the `.wasm` it
reads by path is named in `outputFileTracingIncludes`
(`scripts/standalone.test.ts`). Images take turns, one at a time in the
process, with libvips's cache off, one thread and a 30-second timeout, and
what it writes has no metadata. `pcp.video.frames` hands the job to the
sandbox (below): the bridge runs `sandbox/pcp.py`'s `frames` there as a
Python program, with a bridge of its own that reads only that video and keeps
only JPEGs, through the run's own `read` and `keep`, so ffmpeg never runs in
PCP's process; with no runner connected it says video needs one. A program
already in the sandbox calls `pcp frames` itself (the runner, running it,
could not take another job for it). Each image and each frame counts as a
keep, with `MAX_MEDIA_PER_RUN` (20) images and videos a run; like keeps,
they are not in the request log.

**The sandbox** (`code/sandbox.ts`, `sandbox/`, `docker-compose.sandbox.yaml`)
is a second executor behind the same bridge, for installs that run PCP in
Docker or Podman: a container with bash, `jq`, ffmpeg (Debian's package, for
`pcp frames`) and Python 3 where a program in `bash` or `python` runs. It has no network (`network_mode: none`), a
read-only root, every capability dropped but SETUID and SETGID, an init that
reaps, and memory, CPU and process limits. PCP starts nothing and never
touches the Docker socket: when `PCP_SANDBOX_SOCKET` is set (only the compose
file sets it), it listens on a Unix socket in the `pcp-sandbox` volume, in a
directory only PCP's group (1001) reaches, and the runner in the container
(root with that group, `sandbox/runner.py`) connects, says which languages it
has, and runs one program at a time as PCP asks. The program runs as its own
user (2000, `sandbox/launcher.py`), which cannot reach PCP's socket, in a
directory of its own on a tmpfs, with rlimits; its only way to PCP is a
socket the runner makes for that program alone, where the `pcp` command and
module (`sandbox/pcp.py`) send each request, and the runner passes it to PCP
under the program's job. PCP hands it to the bridge as it would QuickJS's,
so a shell program has exactly a JavaScript program's rights; a request for
any other job is ignored. A stop from the bridge, an abort or the time limit
makes the runner kill every process of the program's user and remove every
file it owns, and every System V shared memory segment, semaphore set and
message queue and POSIX message queue it made (they outlive their processes),
so nothing of one program, which may be another token's, is
left for the next. What the program prints, stdout and stderr together,
comes back with its exit status. `run_code` offers a `language` argument only
while a runner is connected, so a token on an install without the sandbox
never sees one. Its state is kept on `globalThis`, like the browser's,
because the boot code that listens and the gateway are bundled apart.

Each call is in the request log under the entry the program came through
(`run_read`, `run_write`, `run_destructive`), by server and
tool; the
program, what it printed and its errors are not logged or kept. What it
printed (up to a million characters) and what it returned come back in the
answer, and a long part is kept as a result of the token's (the returned
value as JSON, shown by its handle) rather than cut.

**Runs, and a run that outlives its call.** Claude Code gives up on a tool
call after 60 seconds, and a client's disconnect may never reach PCP (the
connection stays open until PCP answers; in stateless mode a
`notifications/cancelled` reaches a fresh server, not the one running), so
run_code cannot learn in time that nobody is waiting. It does not try to:

- Every run (run_code's, and a wrapper tool's) has an id, `run_` and random
  hex, and a trace (`code/runs.ts`) of its calls: server, tool, how it went
  (ok, error, asked the owner, refused, under way), how long it took, and
  whether it is in the Read tier (`read-only.ts markedReadOnly`, on
  `tool-tiers.ts`). The trace never holds arguments or
  results. Every answer but a plain success says the run's id and state,
  the exit reason (uncaught error, wall-clock, CPU, call or memory limit,
  the client went away, stopped for the owner's answer, or PCP failing
  around it, whose catch in `runProgram` keeps what the program printed),
  the error and what it printed, and the calls that change things that
  completed, with a warning to check them before running it again when
  there are any. A call that changes things and failed on its way (a
  `PcpError` "upstream": not reached, timed out) is marked as one that may
  have gone through; `execute_<tier>` says the same in one line.
- run_code answers at most `RUN_ANSWER_MS` (45 seconds) after it started.
  A program not done by then, or whose request's signal aborted, is not
  stopped: it goes on within `RUN_TIMEOUT_MS`, and the answer says it is
  still running, with its id and its calls so far. Its calls run on the
  run's own signal, which aborts when the run is over, never when the
  client leaves; the bridge hands it, with the run's id, to
  `callServerTool` (`runId`, `signal`), for the browser. When such a run
  ends, its whole outcome (the answer it would have given, and its calls)
  is kept as a result of the token's own (`tool-results.ts`: encrypted,
  gone after a day, never logged), and an in-memory map from run id to that
  result is all PCP holds of it. `check_run(id)` waits up to 45 seconds for
  a run still going and answers with its state or its kept outcome; a run
  is its token's own, so another token's id (and any id after a restart,
  which also ends an unfinished run) is unknown. While either call is held
  open and the request carried a `progressToken`, PCP sends
  `notifications/progress` every `RUN_PROGRESS_MS` (15 seconds).
- The same program (the SHA-256 of its language and text, not the text)
  from the same token while a run of it is going, or within
  `DUPLICATE_RUN_MS` (5 minutes) of its end, is answered with that run's
  id, state and calls instead of running again; `rerun: true` runs it all
  the same. A run that stopped for the owner is not held to this: its
  answer says to check on the owner's next message and to run it again
  once they allowed the call. The program's calls that change things are
  held to the call guard all the same ("The same call twice", below).

A wrapper's run reports the same way but does not outlive its call: it
stops when its request goes away, as before.

## Wrappers

A wrapper is a server of its own (`mcp_server.kind = "wrapper"`, its url the
fixed `pcp:wrapper`) whose tools are programs over the vault's other tools:
a cleaner way to use a long-winded server, written by an assistant or the
owner. A tool takes fewer arguments, fills in the rest, makes several calls
as one, cuts an answer to what matters, or puts a secret where an API wants
it in its arguments. `lib/core/wrappers/` holds it:

- **The definition** (`definition.ts`, the `wrapper_spec` row beside the
  server, like an endpoint's schema) is each tool's name, description,
  input schema, optionally an output schema, hints, program, the tools its
  program `calls`, and the ones it `replaces`; and the wrapper's secret
  bindings and `callLevels` (below). The output schema, `callLevels` "approved"
  and nothing else new are stored only when set, so a definition written
  before them reads, and hashes, as it always did. Other tools are named by
  server id, never by short name, so a server added later under the same
  short name inherits nothing. `resolveDefinition` checks a proposed one
  whole: every tool named exists (for an assistant, is one of its own it is
  not blocked from), none is a wrapper's (wrappers do not nest), every
  program compiles (QuickJS with `compileOnly`, `code/quickjs.ts
checkSyntax`), nothing has a character that does not show on screen
  (`hiddenCharacter`, as for shared memories: the name, descriptions and
  titles lose their emoji presentation selectors first; a program, a
  schema, a secret's argument pointer and template refuse them too), and
  the sizes in
  `wrappers/limits.ts` hold (a program is 20,000 characters at most, for the
  owner to read). The catalogue's rows for the wrapper's tools are built
  from it (`catalogue.ts`); the row's `operation` carries the calls and
  replaced tools, so the gateway reads levels without loading programs.
- **Running a tool** (`run.ts`) is run_code's machinery with less reach:
  `code/run.ts runProgram` runs the program in a fresh QuickJS instance,
  with the caller's arguments handed in as text and parsed inside the engine
  as `args`, and logs each of its calls under `wrapper`. Its `pcp.call`
  reaches only the tools listed in that tool's `calls`, through
  `runCodeCall` like a run_code call (at the calling token's own levels, or on
  the owner's approval: Levels, below); a call to anything else is an error
  the program sees. The arguments are checked against the tool's schema by
  the one validator (`tools/validate.ts`) first, and each call the program
  makes is checked as execute's are (`call-arguments.ts`) before it runs:
  a call that uses an old argument name of a family's tool runs, and the
  wrapper's answer says what to change in which tool's program with
  `update_wrapper`; one that no longer fits is refused with what is wrong
  and that the wrapper needs migrating. What it returns is the tool's answer
  (a string as it is, anything else as JSON), shaped by `runCall` as any
  tool's is. When the tool has an `outputSchema`, the return is checked
  against it by the same validator, as strictly as arguments, and passed on
  as `structuredContent` with its JSON as the text; one that does not fit is
  an error naming where, not passed on. `search`'s ref shows the schema as
  `outputSchema` (`mcp_tool.output_schema`), and the owner reads it in full
  on the request. A `$ref` is refused when it is saved, not followed. Gateway calls and the owner's allowed requests
  run with `withWrappers(executor)`, which sends a wrapper's tool to its
  program and every other call to the executor underneath, so a program's
  own calls can never reach a wrapper.
- **Levels.** A definition's `callLevels` says whose levels the calls inside
  its tools follow, and the owner is shown which on every request. A new
  wrapper is **"approved"** unless it asks for "token": the owner's approval
  of the wrapper is the level for the calls its tools list, so
  `loadGatewayServers` gives a tool its own level alone, and `innerCall`
  (`run.ts`) finds the target among the vault's servers rather than the
  token's, skips the token's levels for it, and refuses only a server that is
  switched off or a tool the wrapper does not list. A token needs a level for
  the wrapper's tool and nothing for the server behind it, which is how a
  wrapper replaces a server that is then hidden from search; the request
  says the wrapper lets any token with a level for its tool make those calls.
  Secrets, the request log, kept results and the token's rate limits are
  unchanged. A definition without `callLevels` is **"token"**, as every
  wrapper was before it existed, and an assistant's update keeps the mode
  unless it names one. In "token" mode a wrapper's tool never reaches what
  the token could not:
  `loadGatewayServers` (`gateway-servers.ts`) gives it the strictest of its
  own level and of every tool it calls, a tool outside the token's servers
  counting as blocked. It is blocked for a token wherever one of its calls
  is, and asks wherever one of them asks. When the owner allows such a call
  (a `call` request like any other; the page names the tools it may call),
  the program runs with `approved`, so a tool that would ask runs in that
  run as often as the program calls it, with the arguments it works out (up
  to run_code's `MAX_CALLS_PER_RUN`), and the page says so; one that is
  blocked stays refused, and nothing asks again inside it. A run that was not allowed by the owner never makes a call that asks.
  Always allow writes only the wrapper tool's own level, which the
  strictest-level rule keeps asking while a tool it calls asks.
- **Secrets** go in only as a placeholder, `{"$secret": "<name>"}`, in a
  call the program makes, and only where a binding the owner approved names
  that very place: the secret, the tool (by server id), the argument (a JSON
  Pointer), how it is written (`{{secret}}` in a template) and the server's
  address as approved. `run.ts` hands the call the tool's bindings as a
  grant; `upstream.ts callServerTool` matches every placeholder to one
  (`placeholders.ts`) before anything is read or sent, refuses any other,
  refuses a server whose address changed since, puts one into the browser
  only as `type`'s text and only through the browser's own gate (see
  Browser, Secrets in pages), reads the value (`readSecretValue`) and writes
  it in. The values
  are taken out of the answer (`scrubResult`, `openapi/redact.ts`: text,
  structured content, text resources, and an endpoint's or a mail account's
  own redaction; each value as it is, JSON-escaped, percent-encoded and with
  HTML's entities), out of errors and out of the status the server page shows,
  before the program or the assistant sees them. A placeholder in an
  assistant's own call is refused by `resolveCall`, but as the browser's
  `type` text (Browser, Secrets in pages). Scrubbing cannot catch a
  value a tool transforms or stores and answers with later: the owner's
  review of the place a secret goes is what decides, and the page says so.
  Several secrets may share a place (a login name and a password, both
  `browser/type` at `/text`): a binding is unique by place and secret.
  A call whose placeholder has no binding is refused in `run.ts innerCall`
  before anything is sent or asked, with the `secrets` entry to propose
  through `update_wrapper` (`unboundSecretFix`); `upstream.ts` refuses it
  again.
- **Secrets a flow types, found in its program** (#120,
  `secret-literals.ts`, `definition.ts foundBindings`). Each time a
  definition is checked (an assistant's request, the owner's save, a
  repository's document applied), PCP reads each tool's program for
  placeholders written with a fixed name, `{"$secret": "<name>"}` in any
  quoting QuickJS takes, with `"part"` or not (comments, strings and
  regular expressions skipped; a name worked out as it runs, an object with
  a computed key or a spread, and anything nested past 64 templates or
  brackets deep is not found).
  For a tool that calls a browser's `type`, each such name of a secret PCP
  holds gets a binding at `browser/type` `/text` marked `found`, with the
  `parts` the programs name of it (login name, password, or both), stored
  in the definition (so its hash, the request's `basis` and the owner's
  approval cover it) and shown on the review as found in the program, with
  what it types. A found binding lets through only its parts: a call that
  types another part is refused (`run.ts`, `placeholders.ts matchGrant`); a
  binding given by name has no `parts`, which is both, as before. Only the browser: typing still
  passes the browser's own gate at the moment of typing (the secret's
  sites, the token's allowance, or a `secret_use` request), which no
  binding changes, whereas a secret sent to any other tool goes without a
  per-use ask, so it needs a binding the owner was asked for by name. A
  found binding is never one an assistant or a document gives: `toInput`
  keeps it out of `get_wrapper`'s `secrets` (it is `found_secrets` there),
  the owner's form and the repository document, and a change finds it
  again from the programs as they will be. Since what is found depends on
  the secrets the vault holds, not on the text alone, every way a
  definition is written says when it gains one: the request's review; a
  repository's review, which compares the places the document would get
  with the ones the wrapper has in the vault (`repos/found-review.ts
reviewInVault`, `secret_binding`, so even a change of text only waits
  for the owner) and is checked again when they take it (the number of
  flags they were shown); and the owner's own save, whose message names
  each new one. The wrapper's page lists them read only beside the form.
- **Replacing.** A tool listed in `replaces` (it has to be among the
  tool's `calls`) is left out of `search`, `list_tools`, `pcp.tools`
  and the instructions' counts (`listedTools`) for a token while the
  wrapper's tool is not blocked for it; it can still be called and
  described by name (`pcp.describe` too), and `search`'s ref says what
  replaced it. The owner
  shows it again from the server's page (`showReplacedTool`, which takes it
  out of every wrapper's lists).
- **Changes** (`admin.ts`). A token made with "propose wrappers"
  (`api_token.manage_wrappers`, off unless the owner turns it on) gets
  `get_wrapper`, `list_wrappers`, `create_wrapper`, `update_wrapper` and
  `delete_wrapper`. `list_wrappers` (`listWrapperCalls`) names what each tool
  of the wrappers the token sees calls, without programs or schemas, or only
  the tools that call one server or tool (`calls`).
  Each change is a permission request (`wrapper_change`) and nothing else:
  it is checked as if it were being made, and the owner is shown every
  tool new, changed (with the program before) or removed, every schema,
  call and replaced tool, and every place a secret would go with the
  server's address (`WrapperShown`, worked out when the request is made, as
  an endpoint change's is). A secret PCP does not hold yet is typed in on
  the page, as for `register_server`. `applyWrapperChange` writes exactly
  what was shown, and only to the wrapper as it was when the owner was
  asked (`basis`: the definition's hash, name and description), else
  nothing. The request's row names no server, so deleting the wrapper keeps
  its outcome. `update_wrapper` takes a tool it has whole (with `program`)
  or as `program_edits` (#215, `program-edits.ts`): exact replacements, each
  `old` in the program exactly once as the edits before it left it, applied
  in order, the tool's other fields kept unless given; the two are exclusive
  per tool (its schema's `allOf`), a miss is refused naming the edit before
  anything asks, and the program they make goes through every check a
  whole one does and is shown whole, with its diff. A binding the owner approved keeps its secret through later
  changes, even if the secret is renamed. `create_wrapper` with `definition`
  proposes another wrapper of one the token sees, and `update_wrapper`'s
  `detach` and `note` ask for a definition of its own and the owner's note
  (Definitions and instances, above). Requests are limited to 20 per
  token in ten minutes and a vault to 50 wrappers. The owner adds and edits
  wrappers directly on the Servers page (`saveWrapperByOwner`, the same
  checks, with secrets they hold).
- **Browser flows.** A site task an assistant did step by step (snapshot,
  find, click, type) becomes one parameterized call as a wrapper whose
  tools call the browser's tools: no executor, approval path or column of
  its own. A tool is a flow when its `calls` name a tool of a browser
  server, and a wrapper is one when any tool is (`definition.ts isFlowTool`,
  `isFlow`, `flowWrapperIds`): derived from the definition, never stored,
  so its hash is unchanged. A flow's tools start at "ask" for every token
  like any new tool (`DEFAULT_TOOL_ACCESS`; a read-only one follows that
  default too), and nothing about a flow lifts or writes a level: the
  owner's own and their answers decide, and the instructions tell the
  assistant to leave one that sends, buys or deletes at "ask". The browser
  still opens only the sites the calling token's lines allow, and pacing
  (`browser/call.ts`) holds its actions wherever it runs. A flow's run may
  take `FLOW_RUN_TIMEOUT_MS` (2.5 minutes, as pages and pacing waits count)
  rather than `WRAPPER_RUN_TIMEOUT_MS`, still under run_code's
  `RUN_TIMEOUT_MS`. The owner's review (`WrapperShown.flow`, each tool's
  `flow` and `sites`) marks it "Browser flow", as the Servers list and the
  wrapper's page do, and lists the sites it opens: string literals and the
  fixed start of templates in its `tabs`/`navigate` calls' `url`, and
  whether an address comes from its arguments or is worked out as it runs
  (`flow-sites.ts`, a best-effort reading of the text, which the page says).
  An assistant that reaches the browser and proposes wrappers is told how
  to write one (`FLOW_INSTRUCTIONS` in `gateway.ts`, and in brief in
  `create_wrapper`): its own tab, elements by role and name, an argument
  for every value, check first and return `{already: true}`, confirm after
  acting, `hand_over` and stop on a CAPTCHA, sign-in or surprise.
- **From run_code.** A program's `pcp.call` reaches a wrapper's tool the
  token may call as any other: `resolveCall` at the token's level for it,
  then `runCodeCall` with `withWrappers`, which runs the tool's program in a
  QuickJS instance of its own under the "wrapper" count of programs at once
  (`runProgram`'s `runningBy`), apart from run_code's, so the outer program
  never waits on a slot it holds itself; a wrapper past that count answers
  busy, an error the program sees. Its calls are paced in `callServerTool`
  and the browser's call path as everywhere. The two runs name each other:
  the inner run's id is handed back through `CallOptions.onRun` into the
  outer trace's entry for the call (`- chat/post_message (run run_…)`), and
  the inner answer's report says `called from run run_…`.
- **Steps.** `pcp.step(name, fn)` is part of the program's runtime
  (`code/quickjs.ts`'s prelude, so run_code has it too), not a bridge
  operation: it runs `fn`, sends the step's name (cut to
  `MAX_STEP_NAME_CHARS`, on one line) with each call made in it, which the
  trace shows (`- browser/click (step 'send it'): ok`), and rethrows an error
  from it as "failed at step '…': …", with `error.step` set for a program
  that catches it; an outer step passes an error an inner one named on as
  it is. Steps are meant one after another: run side by side, a call
  carries whichever began last.

## Browser

The browser is a server of kind `browser`, one per vault, added by the
owner on the Browser page (`url` is the fixed `pcp:browser`). Its tools are
a fixed catalogue (`lib/core/browser/tools.ts`) written with `storeTools`
like a mail account's, and `upstream.ts` hands its calls to
`lib/core/browser/call.ts` with the calling token. So it is found, levelled,
proposed for and called like any server, and a long snapshot is kept for
`read_result` by `runCall` like any long answer.

**What runs** (`runtime.ts`). One Chromium per vault, driven by
`patchright-core`, started on the first page opened (by an assistant or the
owner) and closed after the owner's idle minutes (Settings → Resources,
`resourceLimits().browserIdleMs`: an hour unless set, 5 minutes to 8 hours)
with no tool call, no input, nobody watching a tab (the live view's tick
counts, not only a new picture) and no hand-over waiting: a tab held for a
hand-over whose request can still be answered keeps it open
(`idle.ts`). How it runs is `launch.ts`'s: in the container image with
windows on a virtual display, in the desktop app (and on a Mac or Windows
machine) with a window of its own kept off the screen, both below, and
headless anywhere else. The registry is on `globalThis`, as the network's is,
because the gateway, the actions and the route handlers are bundled apart.
Chromium runs with one in-memory context for the vault (and one more,
made on the first page read for web_fetch, for all of those, below): no
profile is written to disk, but for the persistent profile's, in memory
(below).
Its config and cache folders (`XDG_CONFIG_HOME`, `XDG_CACHE_HOME`) are a
private temporary folder of its own, removed once it has closed: its crash
reporter keeps its database there, and without a folder it can write to
(a system user with no home, as the Docker image runs as) Chromium can abort
as it starts. The folder (`pcp-chromium-<pid>-…`, `browser/scratch.ts`) also
holds the file a `download` call waits for, and the virtual display's cookie
is in one beside it (`pcp-display-<pid>-…`). Sign-ins never are: the contexts
are off the record, their cookies and storage in memory; the persistent
profile's folder (`pcp-profile-<pid>-…`) is under a folder in memory. A PCP that crashes
or is killed leaves these folders behind, so the process's id is in their
names and the cleanup removes those of a process that is gone, and the
process's own that no browser or display holds (one from before the id was
in the name once it has not changed for a day, since an older PCP still
running may hold it; never Playwright's own
`playwright_*` folders beside them). Chromium starts with
`--disk-cache-size=1`, so the disk cache of its own profile, in Playwright's
folder, holds nothing to speak of; in the container image `/tmp` is a tmpfs
(`docker-compose.yaml`, `install.sh`), so none of it reaches the disk at all. It starts without `--enable-automation`, with
`--disable-blink-features=AutomationControlled`, and with
`--disable-popup-blocking` and `--disable-back-forward-cache`, which
patchright-core leaves out (script-opened popups reach the gate, and a back
navigation always loads a document, so the check watch sees its response).
`--disable-component-extensions-with-background-pages`, left out there too,
keeps Chromium's built-in extensions from starting workers in the persistent
profile, which patchright-core trips over when the browser closes early.
Its user agent is a desktop one without "Headless" when headless, and
Chromium's own, with its complete client hints, when there is a window (on
the virtual display or in the desktop app); headless, its `platformVersion`
hint stays blank. The locale and time zone are the container process's
(`LANG` and `TZ`, which the installer passes in from the host; Compose users
set them), and the viewport is 1280 by 800. The locale is Chromium's own
languages, not Playwright's `locale` (which sends the bare locale as
`Accept-Language` and lists it alone in `navigator.languages`, as no
person's Chrome does): Chromium starts with `--lang=<locale>` and
`--accept-lang=<locale>,<language>` (`launch.ts browserLanguages`), so it
sends `en-US,en;q=0.9` and lists `["en-US", "en"]`, in pages and workers,
in every mode; the pages' `Intl` locale follows `LANG`, as Node's does.
Media devices are what the machine has: in the container image none (no
sound server, no camera), so a page counts no speaker or microphone. Service workers are refused, not
by an option (a service worker could answer a navigation without the network,
around the gate): the gate refuses a service worker's script request itself
(one marked `Service-Worker: script`), so registration fails, and no script is
injected into the page to overwrite `navigator.serviceWorker.register` (which
a page could see is not native, and go around through the prototype).
Chromium's own sandbox is used where the machine
gives one and dropped where it cannot (root, or an unprivileged container;
the Docker image says so with `PCP_BROWSER_SANDBOX=off`). Without it a
renderer exploit runs as PCP's user with the data directory in reach, and the
automatic fallback tells no one; SECURITY.md lists that as not defended
against.

**The virtual display** (`display.ts`). In the container image
(`PCP_CONTAINER=1`), or on another Linux machine with
`PCP_BROWSER_DISPLAY=virtual`, Chromium runs as a desktop's Chrome does, with
a window around each page, on a screen PCP starts itself: one Xvfb per
process (1920 by 1080), started with the first browser and stopped when the
last one closes. A site's check then sees a browser with a window, not one
whose window is exactly the page. The display takes only clients that show
its cookie, kept in a private folder and handed to Chromium alone, so
another program on the machine cannot watch the browser or type into it.
How Chromium draws there is `rendererFor`'s choice, a pure function of
whether the container has a GPU render node (`/dev/dri/renderD*`) PCP's user
may read and write (`hasRenderNode`), which `displayRenderer` says in the log
as "GPU" or "software" and nothing of the device. With one, ANGLE runs on the machine's Vulkan driver (Mesa's radv or
anv, in the image) with Chromium's documented switches for a GPU without a
desktop session: `--use-angle=vulkan`, `--enable-features=Vulkan` and
`--disable-vulkan-surface` (a GPU's Vulkan driver presents to an X server
only through DRI3, which Xvfb lacks, so frames reach the window by a copy).
No `--ignore-gpu-blocklist`. Without one, WebGL is Chromium's software
renderer (SwiftShader), as headless uses by itself. `--enable-unsafe-swiftshader`
is there either way: it does not force software, it lets WebGL fall back to
SwiftShader when the GPU does not start (a card Mesa has no driver for,
NVIDIA's), where it would otherwise be gone. The image takes Mesa's own
software Vulkan driver (lavapipe) out of the loader's list, since Chromium
would pick it on such a card, block it as software and leave no WebGL at all.
The installer passes `/dev/dri` in, with the node's group where PCP's user
needs it (docs/self-hosting.md). Chromium's RenderDocument is off there:
with it (Chromium 153) a script that runs while a new document loads often
reads the window as 0 by 0 at 0,0 until the window's place reaches it, which
no desktop's Chrome shows. Chromium keeps only the last `--disable-features`
and `--enable-features` it is given, so PCP's lists carry the driver's own
too, and a test checks them against the patchright-core installed. An Xvfb that does not start leaves the
browser headless; `PCP_BROWSER_DISPLAY=headless` asks for that. The desktop
app never uses it: it starts no child process, and runs on a real screen.

**A window of its own** (`launch.ts`). In the desktop app (`PCP_DESKTOP=1`),
and on a Mac or Windows machine otherwise, Chromium runs with a window on the
machine's own screen, kept out of the owner's way. `--window-position` puts
every window Chromium opens by itself far to the left of every screen
(`OFF_SCREEN_WINDOW`: macOS keeps a window's top edge on a screen, not its
left one), and `keepOffScreen` moves each tab's window there as PCP takes the
page in, a popup's too (a popup first opens where its page asked, on the
screen). It is not minimized: a minimized window's page is hidden to its
scripts and stops drawing, and the live view with it. An off-screen window
only counts as covered, and patchright-core's own
`--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`
and `--disable-background-timer-throttling` keep its page painting and its
timers running (a test checks that patchright-core still passes them). Off
the screen, a page would read its window's place as thousands of pixels left
of the screen it is told of, so it is told a place on that screen instead
(`SHOWN_WINDOW_POSITION`), through the device-metrics emulation patchright-core
tells it the screen with, sent again with the position on the tab's own
DevTools session (input PCP sends reports a screen position from the page's
own either way). Chromium is still started by patchright-core, as a child of
PCP's process (the server's utility process in the desktop app), as it was
headless; only its switches differ. None of the virtual display's switches
are among them: a windowed Chromium on the machine's own screen draws with
its graphics card by itself. A window that does not open leaves the
browser headless, and `PCP_BROWSER_DISPLAY=headless` asks for that anywhere.
On macOS the windowed Chromium is an app of its own: it shows in the Dock
while it runs, and Chromium makes it the active app when it shows a window as
the active one, which would take the keyboard from the app the owner is
typing in and could send their keys into a page an assistant drives. So PCP
opens its own pages (tabs, a reopened tab, web_fetch's pages) in the
background (`openPage`): with `Target.createTarget` and `background`, which
shows the window inactive, and `newWindow`, since a background tab in a
window it shares would be hidden and stop drawing (Playwright's `newPage`
opened a second tab in the first one's window), at `OFF_SCREEN_WINDOW`. The
page Playwright makes of that target is picked out by its target id
(`Target.getTargetInfo` on its own session), and `keepOffScreen` follows as
for every page. Playwright does not tell a context's id in Chromium, so
`newBrowserContext` notes the one `Target.getBrowserContexts` lists once the
context is made. If any of that fails, the page opens as Playwright opens it,
said once in the log. A popup a page opens is still Chromium's own and may
take the focus; `keepOffScreen` moves it. Headless and on the virtual display
there is no focus to take, and pages open as Playwright opens them.

**Sites that check their visitors.** Every context tells pages of a 1920 by
1080 screen, since headless would otherwise make the screen the 1280 by 800
viewport itself. It is the full Chromium, headless or windowed: PCP always
passes the executable, so Playwright never picks its separate headless
shell (the Docker image does not download it). `navigate`, and an action that
can load a page (`back`, a click, typing, a key, a choice, a dialog's
answer), waits up to twenty seconds for a check that passes on its own
(Cloudflare's, marked `cf-mitigated: challenge`). One that does not stays on
the page. The answer leads with the sentence web_fetch uses for it and adds
that the check did not pass on its own in this tab and that `hand_over` is
how the owner passes it themselves; so does every later answer about the tab
(a snapshot, `read_page`, `wait_for`). The assistant decides: nothing asks the
owner automatically. A clearance cookie a passed check sets lands in the
vault's profile, as any cookie does. PCP adds no stealth scripts. It drives Chromium
with `patchright-core`, which does not turn on the DevTools `Runtime` domain in
every frame as stock Playwright does, so those page-level traces are not left
for a check in a cross-origin iframe (Cloudflare Turnstile's, for one) to find.
The image adds a desktop's fonts (DejaVu, Noto Sans and Serif, Cantarell) to
Playwright's, whose set alone no person's computer has (a check found
exactly its 36 fonts), and draws with the GPU on the virtual display when
the container has one (above). Some tells remain: WebGL is SwiftShader
(software rendering) headless, and on the virtual display without a GPU (or
with an NVIDIA one), headless the window is exactly the viewport (Playwright
sizes it so, and Chromium's `--window-size` does not change that; with a
window, on the virtual display or of its own, it is not),
`screen.availHeight` equals the screen height, and a home address that reaches
the page through a container's network may not look like a person's. A
click sent through the DevTools protocol into a cross-site frame (a
Turnstile checkbox) carried the frame's own coordinates as its screen
position up to about Chromium 141, which a check could tell from a mouse;
the Chromium that `patchright-core` drives (153) reports a mouse's. The
strictest checks may still want a person, which is what `hand_over` is for.
What a page sees is measured by hand, not in CI: `scripts/fingerprint/` has a
page that records it as JSON (`harness.html`), a script that ranks how two
browsers differ (`diff.mjs`), and the list of live checks to run again after
a Chromium or Playwright upgrade (its README).

**The sign-ins** (`profile.ts`). The context starts from the vault's
`browser_profile`: Playwright's storage state (cookies, local storage,
IndexedDB) as JSON, AES-256-GCM under the data key with
`browser_profile:<vaultId>`, at most 8 MB (past that IndexedDB is left out,
then local storage, and the page says so). It is saved while a request
holds the key: after every tool call that can change a site, after the
owner's input (every two seconds at most), when the owner hands a tab back
or answers a hand-over, when they stop watching a tab, and when they close
the browser. The idle close has no key and saves nothing, so what a page
changed on its own since the last save is lost. Counts (sites, cookies,
size) are kept in the clear for the page. An export carries the row as
ciphertext; Forget all sites closes the browser unsaved and deletes it.

Sign-ins come from the browser's own use (a tab the owner signs in on, or
an assistant's) or from the owner's import of one made elsewhere
(`sign-in-import.ts`, the Browser page's Sign-ins section; never a tool, and
nothing of it reaches an assistant). The owner pastes or chooses
Playwright's storage state, a JSON cookie list (the `chrome.cookies` shape
extensions such as Cookie-Editor save) or a Netscape cookies.txt, at most
8 MB and 3,000 cookies. Each cookie is checked as Chromium would take it
(name, value, domain, path, prefixes, SameSite=None only with Secure), since
one Chromium refuses would keep the context from starting; expired ones,
IP addresses, `localhost`, and PCP's own host with its subdomains and the
domains above it are left out, and IndexedDB is not imported (local storage
is). The preview names the sites and counts, what is left out and why, and
what the profile holds for those sites now. Confirm sends the text again
with the preview's `basis` (its SHA-256), and the import writes only that:
inside `withBrowserClosed` (the browser's profile saved, then closed, so it
cannot save over the import), each site the import names (its host, its
subdomains and the domains above it) loses what the profile held, cookies
and storage alike, and takes the import's; every other site stays. It is
written through `writeProfile`, encrypted as any save is.
Starting the browser for a page read for web_fetch loads the profile into the
vault's own context as any start does; the read happens in a context of its
own, which never touches the profile and is never saved.

**The persistent profile** (#205: `persistent.ts`, `persistent-sites.ts`,
`profile-archive.ts`). A storage-state snapshot is not what a desktop
browser keeps: Google, for one, rotates its sign-in cookies in the
background, and a snapshot restored after an idle close replays older ones,
which looks like a stolen cookie and ends the sign-in. So the owner can
name sites (only on the Browser page; Google sign-in is one choice that
adds `google.com` and `youtube.com` with their subdomains) that open in a
real Chromium profile instead. The browser is then started with
`launchPersistentContext` on that profile's folder: Chromium's own default
context is the persistent one, and the snapshot context, the exits' and
web_fetch's are made beside it as before, in the same Chromium, behind the
same gate, address checks and downloads policy. The blank page
Chromium opens there stays as PCP's own (never a tab): without a window,
Chromium quits with its last tab.

While the browser runs, the folder is plaintext in memory only: a folder of
its own (mode 0700) under the system's temporary folder when that is a
tmpfs (the container's `/tmp`), else `/dev/shm`. A machine with neither (a
Mac, Windows) has no persistent profile, and the Browser page says so. It
is removed when the browser closes, and by the cleanup if PCP stopped
without closing it. At rest it is one row, `browser_persistent_profile`:
the sites, and the folder as an archive, its files packed with Chromium's
caches, crash reports, history and open-tab sessions left out, and the
cookie jar Chromium held in memory beside them (its cookie database lags it
by half a minute or so); gzipped, sealed with the vault id as associated
data, at most 64 MB of files. A save reads the folder with Chromium's
processes stopped (`SIGSTOP`, at most five seconds), so the copy is what a
crash at that moment would leave, which its databases recover from. A
changed archive does not open; the profile then starts empty and its next
save replaces it. Its start puts the cookie jar back over the folder's.

It is saved where the snapshot is (`saveVaultProfile`), only with a
request's key, when it changed since its last save (requests its pages
made, pages opened and closed, calls on its tabs) or always for a close
with the key, the owner's Browser page and a hand-over's end. The idle
close has no key: it leaves a browser whose persistent profile has unsaved
changes open (`closeIfIdle`), and the next request with the key, from
`/mcp` or the owner's pages (`settleIdleBrowser` in `after()`), saves and
closes it unless something happened since. A close without a key (PCP
stopping, a crash, the container restarting) loses what changed since the
last save. Device-bound sessions (DBSC) are not covered: their key lives in
the machine's hardware, which Chromium does not use for them on Linux (not
checked against Chromium's source).

Which context a tab is in follows the address PCP opens in it: `navigate`,
`tabs` open and the owner's Open or address bar on one of the sites open in
the persistent profile, any other address in the snapshot context, and a
tab in the other one moves first (`placeTab`: its page closed and a blank
one opened in the other context, the tab's id, token and allowed sites
kept, as a reset does). What a page does itself (a link, a redirect, a
form, a script, a window it opens) stays in the tab's context: a sign-in
runs through several sites in one chain, and a form's POST cannot be sent
again. A tab through an exit never uses it. Neither the archive nor the
sites are exported; a restore and deleting the vault remove them
(`wipeVault`); Forget all sites forgets it with the snapshot, and Forget it
alone keeps the sites.

The browser's time zone and language are the owner's (`region.ts`, the
Browser page), else the machine's, which in a container is often UTC and
American English wherever the owner is: the contexts' `timezoneId`, and
Chromium's `--lang` and `--accept-lang` with `LANG` for its own locale.
Saving either closes the browser with its sign-ins saved.

**Which pages open** (the gate in `runtime.ts`). A page's main frame loads
nothing the gate has not passed: the DevTools protocol pauses each document
request (redirects included) before it is sent. It passes when the owner
drives the tab, when the owner allowed the site for this tab, or when the
web fetch lines of the token whose tab it is give GET to that site
`allowed`; never PCP's own site. Otherwise it is answered with 204, which
leaves the tab on the page it was on, and the next answer says which site
was stopped and puts it on the token's page (a line of its own on first
sight, as web fetch does). Frames inside a page and subresources are not
gated per site. `navigate` and `tabs` decide before anything opens, with
`decideSite` (web-fetch.ts): blocked is refused; ask throws `OwnerNeeded`,
which `runCall` turns into a `browse` request offering Allow once (the site
for that tab while it is open), Allow this site for (an allowance, as for
web fetch), Always allow this site and Block this site (the token's site
line, as for web fetch) and Not now. A popup becomes a tab
of the tab that opened it, which that tab's next answer names by its
address and tab id. Each window a page opens is a note on its tab
(`PopupNote`, from Chromium's own targets, so one that closed before
Playwright reported it is still there), said once in that tab's next
answer: open as tab N, closed itself, closed by PCP and why (no room, a
script running), or refused by the gate at a site the token may not open
(named by its site only; a note takes an address only once the gate let
it through, and shows it masked as the logs do), which also puts the site
on the token's page. A window still opening, no tab yet and not closed,
waits up to `WINDOW_SETTLE_MS` for a later answer; a tab keeps the newest
`MAX_WINDOW_NOTES`, the oldest dropped. The gate is the browser's, not a tab's (`Fetch`
on the browser's own DevTools session, on before the first page exists), so
it holds a popup from its very first request, before Playwright has
reported the popup: until then the popup opens only what the tab that
opened it may open, and is closed instead of opening anything else, or when
the browser has no room for another tab. A token whose `navigate` tool is
at ask is asked once: the call's request shows the address, and when the
owner allows the call, `runCall` (told so by `executeCall`) opens the site
for that tab as Allow once would, with no `browse` request after it. Only
`navigate` and `tabs` ask about a site, and only for the address in their
arguments, so the site is always one the owner saw. A blocked site stays
blocked, and a hand-over during such a call is still asked. A page read for
web_fetch (see Web fetch) passes the gate for its one site only, the site the
token was just allowed to fetch. It is not a tab: nobody lists, watches or
drives it.

**Which addresses it reaches** (`proxy.ts`). Every connection goes through
a forward proxy on 127.0.0.1 (`--proxy-server`, with loopback not
bypassed; QUIC off and WebRTC kept to the proxy, since UDP would go around
it). PCP resolves each name, checks every address, and dials the one it
checked, for pages, redirects, scripts and images alike, as web fetch's
transport does. Public addresses pass; private ones only for a tab whose
token's `private` line allows them (tabs the owner opens follow the line for
all tokens); PCP's own address never. A proxy knows which context a
connection is for, not which tab, so each context has its own proxy, and
where a tab is decides what it reaches:

- The snapshot context reaches public addresses only.
- A private address PCP opens in a tab that may reach it opens in the
  private context, made on first use; a tab elsewhere moves there, and back
  for a public address, as with the persistent profile (`placementOf`,
  `placeTab`). The look-up only places the tab: the proxy checks again. What
  a page does itself stays in its tab's context, so a public page's link to
  a private address is refused until `navigate` opens it. The private
  context starts from the snapshot's sign-ins and shares them
  (`shared-sign-ins.ts`): cookies both ways as tabs are placed and at each
  save, local storage and IndexedDB put together in the saved profile (per
  origin, from the context that opened a page there last), so the other
  context has those once the browser starts again.
- The persistent profile is one context for every token: it reaches private
  addresses only while every tab in it may.
- An exit has one context for the tabs that may (on the exit's side) and one
  for the others, and so has web_fetch.

A context's reach is worked out again whenever a tab comes, goes or changes
hands or its token's line is read (`recomputePrivate`); when it ends, the
connections open to private addresses there are closed. Refusals are
remembered for half a minute so an answer can say why a page did not open.
Hosts are never logged.

**What an assistant gets.** The tools are `tabs`, `navigate`, `back`,
`snapshot`, `read_page`, `find`, `click`, `drag`, `type`, `press_key`,
`select_option`, `upload_file`, `scroll`, `wait_for`, `screenshot`,
`print_pdf`, `download`, `handle_dialog`, `hand_over`, `request_secret`,
`update_secret_sites`, `evaluate`, `console_log` and `network_log`. Every one
but `tabs`' open and list, `request_secret` and `update_secret_sites` names
its tab (below). An assistant reads a snapshot (Playwright's
accessibility tree, with PCP's refs, below), `find`'s elements of it as JSON (role, name,
ref, states, and the landmark or region each is in, which tells two lines
that read the same apart; `within` searches one element; `query` is taken
for its `text`, `BROWSER_ARG_ALIASES` in `tools.ts`), the page as
Markdown (`read-page.ts`: `htmlToMarkdown` of the live page, or of one
element or its main part, less what its HTML hides and code blocks of JSON
data, which a site's app carries hidden, both counted in the answer;
web_fetch's Markdown is unchanged. A page whose HTML holds next to no text,
`MIN_READ_PAGE_TEXT_CHARS`, as one its scripts draw in shadow DOM or frames
does, is read from the tab's snapshot instead, `snapshotText`, and the answer
says so; a page with no words at all answers "(no text)"), a screenshot of
the viewport or of one element, and the tab's address, title and the link
to it in PCP. A screenshot's answer says how to read the text in it: pass
its handle to an OCR tool, naming one the token can call when it has one
(`ocr.ts`: found by its words, OCR in its name, description or arguments,
or a `force_ocr` argument, never by vendor), and `read_image` otherwise
(see Capabilities), since `read_result` does not show an image. A tab whose
main document is a PDF or a picture (its Content-Type as Chromium reported
the response, `challenge.ts watchDocuments`, never page script) says so,
with the read path: `download` its address, then `convert_document` or
`read_image` with the handle (`call.ts fileShownLine`). What the tree cannot read is named (`unseen.ts`, in PCP's
own world: Playwright's handles and the tab's DevTools session, never page
script): an iframe the snapshot shows empty (by its ref, and whether it is
cross-origin), a closed shadow root (`DOM.getDocument` with `pierce`), a
canvas at least `MIN_UNSEEN_SIZE_PX` square, with the screenshot and OCR
route; on `navigate`, `tabs` open and `snapshot`, on `read_page`'s whole
page (whose HTML is the main frame's, so every iframe counts there), and on
a `find` that matches nothing (its `unseen`, which for a form-like query
says the form may be in one of them). It acts by ref, or by a target
(`target.ts`: a role and a name, as Playwright's `getByRole` finds them,
optionally `exact`, the `nth` of several, `within` an element), which a
program can name without a snapshot; a target that is not exactly one
element is refused with the ones it could mean. A click is scrolled into
view first (`force` skips Playwright's checks), and one that cannot happen
says why from Playwright's call log (`failures.ts`: what covers the
element, by its role and label, or that it is hidden, disabled or gone),
with a short snapshot; what covers it is named with its ref from that
snapshot (`coveringLine`: matched by its role, its tag's own included, and
label; failing that, the dialogs the page shows).

**Refs** (`refs.ts`). Playwright's refs last only until its next snapshot,
and a page that draws itself anew (React and the like put a new element
where the old one was) gets new ones each time, so an assistant's ref from
one answer was gone by the next. The refs an assistant sees are PCP's: each
tab keeps a map from them to the element's fingerprint and Playwright's ref
for it in the latest snapshot, and every snapshot of the tab (an answer's,
`find`'s, `read_page`'s fallback, a target's refusal) goes through it
(`tabSnapshot`). A snapshot's elements are matched to the map's by
Playwright's ref (which it keeps on an element while its role and name
stay), else by fingerprint (role, name, the roles and names of the elements
around it, and which of the elements sharing all of that it is, taken only
while the page has as many of those as before, so a list that lost a line
gives its redrawn lines new refs rather than a neighbour's), else as new.
So a ref holds while its element is on the page, and `find` changes none.
A ref is resolved through Playwright's ref in the latest snapshot, or a new
snapshot when the page changed since (`resolveTabRef`). Refs are numbered
per tab and never reused, so an answer tells a ref whose element has gone
(or is hidden or covered: Playwright gives such an element no ref) from
one the tab never gave. A new document in the tab (its `performance.timeOrigin`,
read in PCP's own world) starts the matching afresh; a frame's elements keep
its mark (`f1e12`), and the page's own never have one, though Playwright
marks the main frame too once a navigation to another site replaced it
(an element with no `iframe` above it in the tree is the page's; the number
alone keeps refs apart). The map holds the latest snapshot's elements
(`MAX_PAGE_REFS`) and the last `MAX_GONE_REFS` out of it for now, which get
their refs back when they show again (a dialog over them closed); it goes
with the tab. A screenshot steps its quality, then its size, down
until it fits what an answer passes on inline (`MAX_ANSWER_IMAGE_CHARS`,
an image's own budget, apart from the text's); one that never fits is kept
and handed back as its handle. With `full_page` it is the whole page from
its top (`Page.getLayoutMetrics`' content size, `captureBeyondViewport`),
cut at `MAX_FULL_PAGE_HEIGHT` CSS pixels down and `MAX_FULL_PAGE_WIDTH`
across, through the same ladder; its answer says its pixels are the
page's, not the viewport's. `print_pdf` prints the page with Chromium's
`Page.printToPDF` on the tab's DevTools session (paper, landscape,
backgrounds, page ranges) as a stream (`transferMode` "ReturnAsStream",
read with `IO.read` in `PDF_READ_BYTES` chunks and stopped once it passes
`resourceLimits().fileBytes`, so a huge PDF is never held whole; the print
given longer for a longer page, within `PRINT_PDF_MAX_MS`), keeps the PDF
as the token's result through `keepBytes` and answers its handle, as
`download` does; it reads the page only, so it is Read and unpaced. While the page shows a dialog (an alert),
every tool that needs the page answers at once with it and how to answer
it with `handle_dialog`, rather than waiting on a page that cannot answer.
No tool reads or sets cookies or storage directly; JavaScript runs only
through `evaluate` (below). A
refusal that names a site or an address is a tool
error, not a thrown `PcpError`, whose text the request log would keep.

**Points** (`input.ts`). `click`, `scroll` and `drag` also take a point,
`x` and `y` in CSS pixels of the viewport (what a full-size screenshot
shows at that pixel), for what a page draws without elements to name: a
canvas app (Flutter's shows only its "Enable accessibility" button until
it is clicked), a map, a game. They are DevTools `Input.dispatchMouseEvent`
events, the same `dispatch` the owner's live view replays, kept inside the
viewport, each waited for: a click is a move, a press and a release (two
for `double`, with `button` left, right or middle), the wheel turns at the
point, and a drag presses at one end, moves in `DRAG_STEPS` steps with the
button held and lets go at the other (an end can be an element's middle,
scrolled into view). `screenshot`'s answer says how its pixels map to the
viewport's: its scale, where an element's picture starts, and the sum to
turn a point in it into `x` and `y`. A point is the tool's tier, as a
click on an element is.

**Scripts** (`evaluate.ts`, `browser-scripts.ts`). `evaluate` runs an
assistant's JavaScript in the page's own world with DevTools'
`Runtime.evaluate` (`replMode`: statements and top-level await; a
function's text is called, a promise awaited), which needs no
`Runtime.enable`, so nothing of it shows to the page but what the script
does. It is the one way an assistant's script runs in a page, and so the
one tool that can read what the page sees (storage, cookies scripts may
read), which is why every part of it is narrow:

- It is Destructive, and asked of the owner per site. Unless the token has
  a level for scripts at the tab's site (a `web_fetch_rule` of kind
  `script` keyed by the site, own or for all tokens, written only by the
  owner's answer or the token's page), or the owner let this very script
  run once in this tab (an allowance in memory, taken by the call the
  answer makes), it throws `OwnerNeeded`: a `script_use` request showing
  the site, the page and the whole script, unfolded. Its answers are Run it
  once, Allow scripts at this site, Block scripts at this site and Not now;
  none changes the tool's own level, and a blocked tool stays blocked.
- A document has an assistant's script or a secret PCP typed, never both
  (`traces.ts`). `evaluate` is refused in a document a secret was typed into,
  whatever its fields hold now, and, as `screenshot` is, while the page shows
  one (`held.ts typedShown`); `type` refuses a secret (its password or code,
  not the login name) in a document a script ran in, before the owner is
  asked and again right before the text goes in. A document is known by its
  main frame's loader id, which `history.pushState`, `document.open` and a
  `javascript:` address keep, and which comes back with a page Chromium
  restores from its back/forward cache. A window and the page that opened it
  (not with `noopener`) share one record: a script in either keeps secrets out
  of both until the tab is reset, which gives its new page a record of its own.
- While it runs the tab reaches its own site only. The tab's DevTools
  session enables request interception (`Fetch`) for every request its
  frames and dedicated workers make and fails the ones to another site;
  the gate (`mayOpen`) keeps its main frame and its popups at the site, and
  a popup it opens is closed; and since interception does not see
  WebSockets, the proxies (`admitConnection`) hold every new connection to
  another site until the script is done, and refuse the ones the script
  reached for (`Network.webSocketCreated`) at once. A proxy cannot tell tabs
  apart, so another tab's new connection elsewhere waits those few seconds
  too. What the script leaves running (a timer) goes on as the page's own
  scripts would, for as long as its document does; the request says so.
- It is bounded (`EVALUATE_TIMEOUT_MS`, its own work and any promise), its
  result handed over by value (a node or a cycle in words), as JSON with
  any secret PCP typed in the tab masked (`maskTyped`, below), and a long
  one (`EVALUATE_INLINE_CHARS`) kept as a result of the token's, answered
  as its handle.

From a wrapper or a browser flow it is a call like the others, at the
calling token's levels; a `{"$secret"}` in its arguments is refused, as in
any browser tool but `type`.

**Logs** (`devtools.ts`). Each tab keeps rings of its newest console
messages and requests (`MAX_CONSOLE_ENTRIES`, `MAX_NETWORK_ENTRIES`), in
memory with its page, so a reset or a close empties them. They are
DevTools events on the tab's own session, never page script. The console
has the browser's own messages (the `Log` domain, which pages cannot tell
is on) from the start; the page's console calls and uncaught errors need
the `Runtime` domain, which pages can detect (and which patchright keeps
off), so it is enabled only by the first `console_log` on the tab, which
says so (Chromium then hands over what it kept since the page loaded). A
request's entry is its method, address, status, type, size and timing, and
its headers less every one that carries a credential (`Cookie`,
`Set-Cookie`, `Authorization`, `Proxy-Authorization`, and any whose name
says token, key, secret, auth, session, password or credential); an
address loses its user name and password, and query and fragment values
that look like credentials (by name, or a long mix of letters and digits)
are masked, in the entry and in `Referer`, `Location` and `Origin`.
`network_log` with `body` keeps that entry's request and response bodies
(as far as Chromium kept them: `MAX_NETWORK_BODY_BYTES` each,
`NETWORK_BUFFER_BYTES` a tab) as results of the token's and answers with
their handles, never inline. Every text there, and `evaluate`'s result,
shows a secret PCP typed into the tab as `[secret: name]`: `held.ts`
remembers the keyed hash of each for the tab's life (`typedInto`), and
`maskTyped` hashes each word (and its URL-decoded form) against them, then
looks for it as a page may write it its own way (below). A
request a page sent after PCP typed a secret into it gives no body, since
the body could carry the secret encoded.

**Secrets in pages** (`lib/core/browser-secrets.ts`, `call.ts`, `held.ts`).
A secret goes into a page only as `type`'s text, `{"$secret": name}`: in an
assistant's call (`resolveCall` lets it through there and nowhere else),
from run_code's `pcp.call`, or from a wrapper or flow whose binding names
`browser/type` at `/text` with no template (`definition.ts`; given by name,
or found in the program, Wrappers above). Any other
browser tool or argument is refused, in `resolveCall` and in `upstream.ts`.
`upstream.ts callBrowser` is the one path: it hands `callBrowserTool` a
`SecretTyper`, never a value. The browser resolves the field (ref or
target), checks it is an input or textarea, that the page is at an http(s)
origin and that the frame the field is in has that same origin (a field in a
frame from another site is refused), and only then asks the typer for the
value, with the origin as it is then. The typer is the gate
(`admitSecretUse`): the secret by name (text or TOTP only), and the token's
allowance for it at that origin (`ApiTokenSecretAllowance`: once, an hour,
or always while the origin is the secret's, `SecretBrowserOrigin`). With
none it throws `OwnerNeeded` for a `secret_use` request: the secret's name,
the origin, the page, the field and the tab live; Allow once, Allow for 1
hour and Always allow (which binds the origin) write the allowance and make
the type call again through the same path (a once allowance the call did not
use is dropped); there is no Block, and no answer changes the tool's level.
That an API endpoint sends the secret never counts. Past the gate,
`secrets.ts readTypedValue` decrypts it (a TOTP secret's code of the moment,
RFC 6238 in `totp.ts`, the seed never leaving `secrets.ts`); the browser
clears and focuses the field, checks again that the page, the frame and the
focus (in the field's frame and each frame around it, and in each shadow
root around it, whose `activeElement` it must be: a web component's field)
are where they were, and types it with CDP `Input.insertText`. The page then
holds it (`held.ts`: the secret's name and HMACs under a key of the process
of the value as typed and as the field has it, each also normalised, white
space and separators out and upper case, with that form's length; never the
value, by page, in memory): while any field of the page has that value, as
it is or reformatted (a bank writes an IBAN in groups of four), every answer
to the token shows it as `[secret: name]` (the snapshot's field line, its
`- text:` child where the field has a placeholder, and the value wherever
else it appears, a title included), and `screenshot` and `print_pdf` are
refused (a tool error): both are pictures of the page. They are refused
too while any frame of the page shows, in its text or a field, a secret
PCP typed into one of the token's tabs (`held.ts typedShown`: each frame's
`innerText` and field values through `maskTyped`'s matcher, read in PCP's
own world; a frame that cannot be read refuses as well, and so does a page
with more than `MAX_MASKED_FRAMES` frames, which also lets go of nothing it
holds): an answer's text
is masked, a picture or a PDF's text layer could not be. It lets go when no field has the value any more: the field changed,
or a new document does not have it. For as long as the tab lives, whatever
document it shows and also once PCP replaced its page (a reset, a move
between contexts: `carrySecrets`), every answer to the token (`callBrowserTool`'s
`maskHeld`, so the snapshot, `find`, `read_page`, the logs and `evaluate`
alike) also masks each secret PCP typed into any of its tabs wherever the
text has it once normalised, within a word or across several (a summary
page's "NL91 ABNA 0417 …"): a window of the normalised form's length slides
over the normalised text, a keyed rolling fingerprint (a random base, a
prime under 2^25) picks the places worth an HMAC, and a match masks the
original text it came from. That is arithmetic per character, so it has no
cap to leave text unmasked past; a value shorter than
`MIN_NORMALISED_MASK_CHARS` once normalised is masked as a whole word only.
Every password field's value reads as `[password]` in a snapshot,
typed by anyone, in every frame however many the page has; where a frame
could not be read, a field inside a frame whose value no ordinary field that
was read has reads as `[not read]`. `upstream.ts` scrubs the value from the answer and any error
too, and the request log notes the secret's name and the origin on the
call's line (`noteSecretTyped`; a use the owner's answer made gets a line of
its own), never the value. `request_secret` (name, purpose, origins, kind
text or totp, and for a text secret `username` and `generate`) checks its
arguments and refuses a name PCP holds (no assistant writes over a secret),
then throws `OwnerNeeded` for a `secret_request`: the owner types the value
(or the seed) on PCP's page, or turns on Generate, ticks the origins asked
for and may add more, and saves it with the requesting token's allowance at
each (one use, an hour, or always); the assistant hears the name. The page
keeps PCP's own sign-in out of it: a text secret's login name (filled in
from `username`) and its value sit in a form of their own, both
`autocomplete="off"` with the password managers' ignore hints, and the value
is a text field whose dots CSS draws (`components/secret-input.tsx`), since
Safari fills PCP's saved password into any `type="password"` field and offers
to save what was typed there; the sites are checkboxes
and a box outside it (`autocomplete="off"`, `data-1p-ignore`,
`data-lpignore`), so autofill has nothing of theirs to write over; the
origins are parsed again before anything is saved. Generate
(`generate-password.ts`) makes the password in `decidePermission`, on PCP's
machine, from the recipe on the page (length 8 to 128, the kinds of
character, characters to leave out; the assistant's `generate` only fills it
in): `crypto.randomInt` for every draw, one character of every kind chosen,
the rest from all of them, shuffled. It is stored at once as the secret's
value and never sent to the page or the assistant; the owner reveals it
under Secrets like any other. Origins are exported; allowances are not, are
listed with End on the token's page and on the secret's row under Secrets,
and are pruned once run out.

A secret's **login name** is typed as `{"$secret": name, "part": "username"}`
(`"password"`, the value, is the default), one credential with its password:
the placeholder's `part` is read by `wrappers/placeholders.ts`,
`tools/validate.ts` and the family's check alike, and `upstream.ts` refuses it
anywhere but the browser's `type`. It passes the same gate as the value
(`admitSecretUse` with `part`; its `secret_use` request says it is the login
name), and `secrets.ts readTypedLogin`
opens it, refused before the owner is asked when the secret keeps none. It
is no secret from the assistant (the sign-in note names it), so it is not
held, masked or scrubbed, and screenshots go on. The login name and the
password are one credential, so a once allowance is one sign-in: the part
typed on it opens a window in memory (by token, secret, origin and tab, for
`SECRET_SIGN_IN_WINDOW_MS`) that lets the other part through once; the same
part again, another tab, a late one or a second sign-in asks the owner, and
the owner ending the allowance or taking the site away ends the window.

A **site** of a secret (`SecretBrowserOrigin`) is an origin, or with
`include_subdomains` that origin and its subdomains: every origin at the
same scheme and port whose host ends in the site's host and has the same
registrable domain by the public suffix list, its private section included
(`tldts`, `siteCovers`). `canCoverSubdomains` refuses the flag for an IP
address, localhost or a public suffix itself (co.uk, github.io,
s3.amazonaws.com), so a site never stands for another owner's names
(amazonaws.com does not cover a bucket under s3.amazonaws.com). The gate,
`isBoundOrigin` and `signInsAt` look up the page's origin and, flagged, each
of its parents down to its registrable domain (`coveringOrigins`). Taking a
site away, or its flag, drops every token's allowance at the origins it no
longer covers. The owner sets the flag on the secret's row ("And its
subdomains").

`update_secret_sites` (name, reason, `add` with `subdomains`, `remove`) is,
for one release, the browser's alias of PCP's own `change_secret_scope`
(below): the same checks (a secret the browser types, plain text, sites to
remove that it has, something that changes, `checkSecretSitesChange`), the
same `secret_change` request with sites only, named after the alias, with a
note in front of its answer naming the tool to use. Its page shows the sites
now and each change with a box, a site under a registrable domain none of
them has is noted, and a lookalike (`lookalike-sites.ts`: an IDN in
punycode, the same name under another ending, a confusable spelling, one or
two edits from a site's domain name, or a site's name inside another
domain) is flagged and left unticked. A `secret_sites_change` request made
before the alias still answers as it did (`sitesBasis`,
`applySecretSitesChange`). The value never changes, and is never shown.

**Sign-ins at a page's site** (`sign-in-hint.ts`). So an assistant types a
password rather than asking the owner for it in the conversation, the
answers of `navigate`, `snapshot` and `tabs` open (not every action) name
the owner's secrets bound to the page's origin (`SecretBrowserOrigin`,
`browser-secrets.ts signInsAt`, at most `MAX_SIGN_IN_HINTS`): each by name
with what the owner said of it on the Secrets page, a login name (the email
or user name it is the password of), a one-line note and its TOTP companion
(a TOTP secret a text secret names, `secret.totp_companion_id`, set null
when that one is deleted; a companion is named with its secret, not again
on its own). Never a value: the login name and note are encrypted like the
value and opened in `secrets.ts`, and naming a secret gives no right to it,
since typing it is still the gate's above. When a frame of the page has a
password field the note goes ahead of the tab's lines and says so; otherwise
it follows them. Login names, notes and companions are exported with the
secret.

**Turns and deadlines** (`queue.ts`). The calls on one tab run one at a
time, in its own lane, so a slow page holds up only its tab. Each has a
deadline (`TAB_DEADLINE_MS`, above a page load, a check and a snapshot;
`DOWNLOAD_DEADLINE_MS` for a download): a tab whose call passes it is taken
to have stopped responding, its page closed and opened again at its
address through the gate (`reopenTab`; its id, token and allowed sites
stay), the lane goes on, and the call is told so in those words. A page
that crashes is reopened on the tab's next call, and `tabs` with action
reset does the same on request. Every page has Playwright's timeouts by
default, and what has none (its content, its title, a key press, a
DevTools call) is bounded. Only what changes the set of tabs holds the
whole browser, and briefly (`withVault`, `BROWSER_LOCK_DEADLINE_MS`):
opening or closing a tab, taking a popup in, closing the browser. Closing
a tab does not wait behind a call that hangs on it: that call ends with
the page. `tabs` list and the owner's own input wait for nothing. A caller
that gives up (an `AbortSignal` on the call, which run_code passes) stops
waiting at once and passes its turn on; what Playwright was already doing
finishes alone. Only `evaluate` keeps its turn then (`keepTurn`), until the
script has ended: what the tab may reach is that script's while it runs. One call waits for a download at a time, whichever its
tab; another meanwhile is told to try again. Profile saves run one at a
time, and none once the browser has closed, so a call that finished past
its deadline cannot write over a restore.

**Time limits and a busy tab** (`clock.ts`, `queue.ts`). Every tool but
`hand_over` and `request_secret` takes `timeout_ms` (`MIN_CALL_TIMEOUT_MS`
to `MAX_CALL_TIMEOUT_MS`): how long the call waits in all, its turn on the
tab included. `tabs` open, `navigate` and `snapshot` wait
`DEFAULT_CALL_TIMEOUT_MS` (10 seconds) unless it says otherwise, lengthened
once by `CHALLENGE_WAIT_MS` while a site's check is up (a limit the call gave
is kept to), and starting Chromium does not count; the other tools wait for
their tab's deadline alone. The call notes its step as it goes (waiting for
its turn, loading the site, waiting for its check, reading the tab for the
answer), and when the time runs out it is answered at once with a `timeout`
tool error naming that step and whether what it was asked may have
happened. A call still waiting for its turn leaves the queue (`giveUp`) and
did nothing; one whose turn had come keeps it and finishes alone, so the
tab's next call waits for it rather than racing it; a tab opened for a call
that was answered meanwhile is closed. A lane keeps how many calls it holds
and how long its turns took lately (a moving average), and a call that can
expect to wait longer than it would (its time left, else
`MAX_QUEUE_WAIT_MS`), or that would queue behind `MAX_LANE_QUEUE` others,
is refused at once with `browser_busy` and `retryAfterMs` in
`_meta["gg.pcp/error"]` (`tools/outcome.ts`); the browser's own lock
(`withVault`, opening a tab) is bounded the same way. A program sees both
as an error with those words.

**Files** (`downloads.ts`, `call.ts`). A file crosses the browser only as a
result kept for the token (see Long answers and kept results): never a path on the
machine, and its bytes never pass through the assistant. `upload_file` names
kept results by handle (`{"$result": id}`, with a name and type of its own if
it likes), reads them as bytes before the page is touched, and hands them to
the file field, or to the file chooser a button opens, as a person choosing
them would; the page sends them only as it would then. Every tab catches its
file chooser, so none ever opens a window on the machine.

Playwright makes the vault's context with downloads off, and Chromium refuses
every download but while a `download` call waits for one. The call lets the
context save downloads into a folder in the browser's scratch folder, on a
DevTools session of PCP's own (Playwright's download objects can read nothing
in a context made with downloads off), clicks the ref or opens the address,
and takes the first download its tab, a frame in it, or a popup of it starts,
from an address the tab may open (`mayOpen`; a page's own blob or data file
is the page's). A popup is known to be the tab's by the page that opened it,
as Chromium named it when it made the window (`Target.targetCreated` on that
session, kept for the newest `MAX_REMEMBERED_WINDOWS` and followed back
`MAX_WINDOW_DEPTH` openers, never through another tab that another token
drives or the owner has): Chromium closes a blank window whose address
turned out to be a download as the download begins, before anyone could ask
it whose it was. A file a page shows rather than offers, a PDF, PNG, JPEG,
GIF or WebP (never SVG; no `attachment`) that the main frame of its tab or
such a popup is answered with, is taken the same way: while the call waits,
the gate continues that document's request with its answer held
(`interceptResponse`), and `takeDocument` reads the body in chunks. It is
taken only when its first bytes are what its type says; otherwise the page
gets the body unchanged. A body is handed back to the page only up to
`MAX_HELD_DOCUMENT_BYTES` (DevTools carries it whole, as base64); one
larger is kept and the page answered with nothing, which the call's answer
says. One said to be past the largest file PCP keeps is never held, so the
page loads it as usual; one found to be as it comes is given up, read on
only as far as it can still be handed back, and the answer says when the
page shows nothing of it. A held answer is never aborted. Every other download
is cancelled as it begins, and the one
taken is cancelled once Chromium says it is larger than PCP keeps of one file
or slower than `DOWNLOAD_TIMEOUT_MS`. Its bytes are read and the file removed
before the call answers; it is kept, encrypted, as the token's result, and
the answer is its handle, so a run_code program can pass a download, or a
mail attachment, on to `upload_file` or `send_email`, and a token that moves
files by link can fetch it to its own computer (`share_result`), or send one
from there for `upload_file` (`receive_file`; see File links). A download a page
starts while no call waits is refused by Chromium and only said in the tab's
next answer, by the name the page gave, so the assistant can take it with
`download`. An address given to `download` must be at a site the tab may
open already; `navigate` is what asks the owner. The answer names the window
the file came from (`window`: its tab, its address, `closed` when it closed
itself) and the other windows the page opened meanwhile (`popups`); an
answer without a file names them in its lines, as any answer does.

**Whose tab** (`call.ts`). A tab belongs to the token that opened it (its
`tokenId`; a popup is its opener's) or that the owner last handed it to,
and that token alone sees and drives it: `tabs` lists only its own, and
any tool given another token's tab, or the owner's own, is answered as for
a tab that does not exist, in the same words, so its address and title
never reach it. There is no current tab: every tool but `tabs`' open and
list names one, and a call that does not is refused (a tool error, with
the token's tabs by id, title and address), since two conversations on
one token would otherwise act on each other's tab. Every refusal about a
tab (none named, one the token does not have, another token's, in the same
words) lists the token's own tabs, the one used last first (`tabHint`,
exported for the gateway's own check of a call's arguments). `tabs` open answers
with the new tab's id first. `navigate` naming such a tab opens a new
one of the token's own, and a `browse` request never names another token's
tab. So a site the owner allowed once stays with the token whose tab it
is, and no token reads a page another opened under its own lines. Before a
tool reads or acts on a page, the page's site is checked against the
token's lines as they are now (`mayOpen`, as the gate does): a page at a
site it may no longer open (its line changed since, or the tab's history
went back to a page the owner opened there) is refused, though the tab can
still be sent elsewhere or closed. The tabs share one profile, so the
sign-ins are every token's; the eight tabs (`MAX_TABS`) are shared too,
and every `tabs` answer says how many are open and how many of them are the
token's ("5 of 8 tabs open in the browser, 2 of them this token's"), never
more of the others. `tabs` list names, for each of the token's tabs, the
run that opened it (`Tab.openedIn`: run_code's, or a wrapper's by its tool,
`code/runs.ts labelRun`) and how long it has been idle.

**Tabs that are done with** (`sweep.ts`). A tab belongs to the run whose
call used it last (`Tab.run`, from the call's `runId` and the run's signal,
which aborts when the run is over); a call outside any run takes it out of
runs. At each browser call, inside its request, the tabs nobody used for
`TAB_IDLE_TTL_MS` and those whose run ended `RUN_TAB_GRACE_MS` ago with no
use since are closed, and the profile is saved with the call's key; when a
tab is wanted and the browser is full, a tab whose run has ended goes at
once. Never a tab a call holds, one being reopened, one the owner holds, the
owner's own, or the one the call names. The token is told of its own tabs
closed so in the answer's first lines; there is no timer.

**The tabs view** (`app/(dashboard)/browser/page.tsx`,
`components/browser-tabs.tsx`, `browserOverview` in `owner.ts`). The
Browser page lists every open tab, every token's and the owner's: its icon,
title and site, who opened it and whose it is (the token's name), and its
state (idle, in use while a call holds its lane, or with you). The icon is
the one Chromium fetched for the page itself, through the tab and the
proxy as every request is: the tab's DevTools session follows the main
frame's responses of type Other (`favicon.ts`, with Network buffers bounded
by `MAX_FAVICON_BYTES`), reads the body of an image one once it has
arrived, and keeps it as a data: address, dropped when the main frame loads
another document. PCP fetches nothing for it, runs nothing in the page, and
the owner's own browser asks the site for nothing; a page without one shows
its site's first letter. `/browser?tab=<id>` shows that tab live under the
list; it is where `tabLink` points, and `/browser/tabs/<id>`, the tab's page
before the view, redirects there. A hand-over still waiting
(`waitingHandovers`, from the requests noted on the tab) shows on its tab
with the assistant's message and Done and Not now, answered through
`decidePermission` and the owner's queue like any request: `queueHref`
sends a `browser_handover` to `/browser?tab=<id>` while its tab is open
(`handoverTabOf`), and to its request's page once it is gone, and that page
redirects a pending hand-over whose tab is open to the tab. Its link to the
assistant stays the request's address, so it says how it ended once
answered. Opening the page saves the sign-ins (`browserOverview`'s `fresh`)
but does not wait for it: reading the storage state can take up to a minute,
and a hand-over's answers must not. The page says the save is under way
(`signInsSave`), asks again every second until it is done, one refresh at a
time, and says so if it failed, with Try again. A tab whose page is stuck is
listed with the title it last had (`LISTED_TITLE_TIMEOUT_MS`). So the page
comes whole and at once, with no loading state of its own: under a
`loading.tsx`, the redirect from a request's page to its tab would be no HTTP
redirect any more and load the page twice.

**The owner's control.** A tab is driven by its assistant or by the owner.
Take over in the tabs view makes it the owner's, and every browser tool
refuses it until Hand back. A tab the owner opens is theirs, seen by no
token, until they hand it to one. Hand back gives the tab to the token the
owner picks (`handBackTab`, `giveTab`): one of the vault's tokens that is
neither revoked nor expired and reaches the browser, checked in the core
whatever the form sent. The page offers the token whose tab it was first;
a tab no token had yet waits for a choice. The token gets the tab as its
own (its lines read again), and the site the tab is at
counts as one the owner allowed for that tab, as Allow once does; handed to
another token than before, the tab first drops the sites allowed for the
one before, which were that token's. `hand_over` makes the tab the
owner's and throws `OwnerNeeded` for a `browser_handover` request, which
the tabs view shows on the tab, with the assistant's message; Done (or Not now) gives it
back to the token that handed it over, saves the profile, and is what
`check_permission` reports. A hand-over nobody answers goes back when its
request expires, or when the assistant withdraws it. The request is noted
on its tab (`noteHandoverRequest`), and a tab that closes (the owner's
Close, an assistant's, the page's own, or the browser closing) closes the
hand-overs still waiting for it (status `closed`), so none stays in the
bell for a tab that is gone.

**The live view** (`app/api/browser/tabs/[id]/`, `screencast.ts`,
`input.ts`, `components/browser-tab-view.tsx`). The tab chosen in the tabs view draws
Chromium's screencast (a JPEG each time the page repaints, shared by
everyone watching) on a canvas, streamed as server-sent events by a route
handler. The stream sends on only when its connection has room, keeping
the newest frame and skipping the rest, and a frame is acknowledged to
Chromium (which paints the next only then) once a viewer has sent it on:
the screencast runs at the fastest viewer's pace, and a viewer on a slow
link (through pcp.gg over a home upload) falls a frame behind, never a
queue of them. While the owner has the tab, their pointer (with the samples the
browser coalesced), wheel, keys and pastes go back in batches every 40 ms
to a second route, each event with the time it happened. They are replayed
through the DevTools protocol (`Input.dispatchMouseEvent` and
`dispatchKeyEvent`, which Chromium treats as a device's input: trusted
events), each at its own time plus a delay and stamped with it, so a
CAPTCHA reading the movement sees its real cadence. Presses carry `force` 0.5
while a button is down, and so do the moves made with one down, as a real
mouse reports it (`PointerEvent.pressure`). Input that arrives late
(a slow or uneven link) moves the replay further behind, up to 400 ms, so
what follows plays at its own pace instead of in a burst, and the delay
closes up by a millisecond an event while input arrives in time; a batch
more than 600 ms late starts a new clock. Events go out in order without
waiting for Chromium to acknowledge each: it acknowledges a mouse move only
with its next frame (about 17 ms), so waiting on every one would replay at
most sixty moves a second while a mouse reports hundreds, and the replay
would fall seconds behind. Chromium folds the moves into its frames, as it
does a real mouse's; should a move still wait a second unacknowledged,
further moves are dropped until it catches up, never a click or a key. The
input route answers once a batch is queued, not once it has played, since
the page sends one batch at a time. Coordinates are mapped with the frame's own
metadata. Both routes check PCP's origin and the owner's session, as the
export download does. A WebSocket would answer a little sooner, but needs a
server of its own around Next; the input's format is the same whatever
carries it.

A finger on the picture, while the owner has the tab, is not sent as a mouse
dragging: it scrolls the site, as wheel events that follow the finger, and
PCP's page around the picture stays where it is (`touch-action`; two fingers
still zoom it, except in full screen). A tap clicks. A finger held still for
half a second presses the mouse there until it is lifted, for a slider, a
selection or a button that wants holding. While the owner only watches, a
finger on the picture scrolls PCP's page as anywhere else.

A canvas takes no on-screen keyboard and no long press to paste, so on a
phone (`pointer: coarse`) the view also has a **Keyboard** and a **Paste**
button. Keyboard focuses a hidden text box beside the canvas. A soft keyboard
does not press keys: it composes, corrects and deletes words in the box, so
what goes to the page is the difference between the box before and after
each edit (`lib/browser-keyboard.ts`): Backspace for each letter taken out,
then a key for one letter or a `text` event for more. Keys with a name
(Enter, arrows, Tab) and shortcuts go as the keys they are, and Backspace
with an empty box to delete from does too. Nothing new reaches the server:
it is the same input events, so the limits on a batch are the same. Paste
reads the clipboard in the browser, and sends it as a `text` event; where the
browser will not hand it over (a page that is not secure, or you said no) a
box takes the text to paste into instead. Hand back sends what is still
queued, and waits for the answer, before the tab changes hands: input the
page refuses once the tab is not the owner's would be lost, and on a slow
connection the last keys are still on their way.

**Bounded** (`browser/limits.ts`). Eight tabs per vault, every token's and
the owner's together; thirty seconds per page load and ten per action
(every page's default), two for a title; a call's turn on its tab
(`TAB_DEADLINE_MS`, `DOWNLOAD_DEADLINE_MS`) and the browser's lock
(`BROWSER_LOCK_DEADLINE_MS`); a target's role and name, and the elements a
refusal lists; the snapshot a failed click answers with; screenshot's
qualities, sizes and narrowest width; 300
tool calls per token per ten minutes; four people watching a tab; and the
owner's input in batches of at most 500 events, 300 batches per session in
ten seconds, moves dropped while Chromium is a second behind. A check that may pass on its own is waited for twenty seconds
(`CHALLENGE_WAIT_MS`). A page read for web_fetch takes 45 seconds at most
(`SOLVE_TIMEOUT_MS`), two such pages per vault at once (`MAX_SOLVES`), and a
site whose check passed is remembered for thirty minutes
(`CLEARANCE_MEMORY_MS`).

**Chromium on the machine** (`executable.ts`, `install.ts`).
`PCP_BROWSER_EXECUTABLE`, then PCP's own install, then Playwright's own
variable and install location. The Docker image installs Chromium with
`patchright-core`'s CLI, at the version `patchright-core` drives; the desktop
app stages none.
Where none is found, the Browser page's **Install Chromium** downloads the
build `patchright-core` drives from the addresses Playwright pins for it
(read from `patchright-core/lib/coreBundle`'s registry, never from a
request), unpacks it with Playwright's own unzip into
`browsers/chromium-<revision>/` under the data folder, makes it executable
and writes Playwright's `INSTALLATION_COMPLETE` marker last, under a
temporary name until it is whole. It runs in PCP's process: Playwright's
installer downloads in a child process, and the desktop app's `runAsNode`
fuse is off, so it could not start one. The download is capped in size, in
time, and in time without a byte (`limits.ts`); one install runs at a time,
and the page follows its progress. The install is looked for by the
revision `patchright-core` drives, so after an update to a newer one the
page offers to install that, which removes the older build. Nothing runs
until the owner clicks.

## A secret's scope, and what an assistant may propose about one

Where one of the owner's secrets may be used is a property of the secret
(#162, `lib/core/secret-scope.ts`), granted only on the owner's pages:

- **Consumers**: the servers, API endpoints, mail and calendar accounts,
  services and wrappers that may name it (a header or sign-in, a variable,
  a wrapper's place for a secret), as `secret_scope` rows (secret id,
  server id; neither secret, both exported, cascading with either side).
  Whatever uses a secret now (`secret-uses.ts secretUses`, linked
  repositories aside) is in its scope too, row or not: a use is only ever
  made by the owner's pick on their own pages or by their yes to a
  proposal, and either is the grant. So the owner's own pages need no
  extra step, and a consumer that uses a secret cannot be taken out of its
  scope until it is changed.
- **Sites**: `secret_browser_origin`, where the browser types it, as below.
- **Anywhere** (`secret.scope_anywhere`): any consumer, and for the browser
  any site after asking the owner, which is what every secret was before
  the scope. A secret the owner adds on the Secrets page with no site
  starts anywhere; one made for something (a new server's, a service's, a
  wrapper's, `request_secret`'s) starts with only that.

**Day one.** The migration (`20261120013000_secret_scope`) adds the column
and the table and marks every existing secret's scope as not worked out
(null): its uses are partly in sealed wrapper definitions and service
specs that SQL cannot read. The first request that holds the vault's key
(`ensureSecretScopes`, called before anything reads a scope or takes a
secret's basis) writes each one's uses as rows, or anywhere when nothing
uses it, claiming each secret by the update of its mark so two requests
never write it twice. "Nothing uses it" is only taken when every wrapper
definition read (`secretUses`' `report`): otherwise such a secret stays
unworked out until a request where they all do. PCP's own secrets (OAuth
tokens, SSH keys, proxy passwords, values PCP made for a service) are never
anywhere: a generated value's scope is its service. Until then
a null scope reads as anywhere. An export carries the column and the rows;
an older file's secrets come in null and are worked out the same way.

**The one check.** `secret-refs.ts resolveSecretRef(ctx, name, use)` takes
the consumer in `use` (`consumer`: its id, or null for one a proposal would
make, and its name) and checks the scope (`scopeCovers`): in scope, it
resolves; outside, `scope` decides: `"check"` (the default, for a caller
that says nothing) refuses with a `forbidden` error naming
`change_secret_scope`; `"ask"` (an assistant's proposal: `register_server`
passes it) resolves with `inScope: false`; `"granted"` is the owner's yes.
Every way an assistant can name a secret today carries an "Also allow"
instead: a proposal that names a secret outside its consumer's scope
(`register`, a new service's variables, a wrapper's places on the wrapper
and on every other instance of its definition, which `shareWrapper` copies
them to: `secret-scope-asks.ts`, from the request's stored ids, at view
and answer time) shows one "Also allow <secret> for <consumer>" per secret
and consumer, ticked, beside the approval; `decidePermission` refuses the
yes unless each is still ticked (`alsoAllow`), and once what it proposed
is made keeps exactly those in the scope as rows (`keepAllowed`: a
consumer named by id, or for the one the request makes, what uses the
secret now that did not before), so the grant outlives the use and
nothing else is widened. A linked repository's item does the same
(`repos/apply.ts resolveItem`'s `alsoAllows`): its review (the add page,
a waiting change, an assistant's `repo_change`) shows them ticked,
`applyItem` refuses unless each is, and keeps only those; a change from a
trusted repository that would let a secret be used further never applies
by itself. Nothing an assistant sends ticks one.

**The browser keeps its gate.** Sites are the scope for typing, and
allowances stay per token. A secret typed through a wrapper's or flow's
place for it at browser/type is in that wrapper's scope, and passes the
gate per site as before. A secret with no site that is not anywhere and
not typed through such a place is typed only on the owner's answer to that
use: a `secret_use` ask (`outOfScope`) offering Once (a once allowance:
that call, one sign-in, the scope unchanged) or Always at this site (adds
the site); an allowance for a while does not count for it, and it is never
typed without asking. An anywhere one with no site is typed after a
`secret_use` ask, as before.
A secret with sites is asked about at another site as before, Always allow
adding that site. run_<tier> programs never reach a secret: a wrapper's
bindings are the programs' way, through the wrapper's place in the scope.

**The owner's Secrets page** shows each secret's scope under Scope:
anywhere (a box), the servers and services and the wrappers in it (one that
uses it now marked so, with no Remove), its sites (changed under Browser),
and a picker of the vault's servers, services and wrappers to add
(`grantSecretScope`, `removeFromSecretScope`, `setSecretAnywhere`).

**An assistant's proposals** (`lib/core/secret-changes.ts`), PCP's own
tools behind execute: `edit_secret` (name, description, login name, note;
never the value), `rotate_secret` (a new value the owner types, or PCP
makes from a recipe on their yes: `generate-password.ts`, or reads from one
of the token's own kept results, `value_from`: `secret-from-result.ts`), and
`change_secret_scope` (sites to add or take away, with `subdomains`, and
consumers by short name), all Write, and `delete_secret`, Destructive. Each
is a `secret_change` request (`action` edit, rotate, scope or delete, `via`
the tool) that always asks, whatever the token's levels, and carries the
secret's `basis` when asked (`secretBasis`: hashes of its sealed name,
description, login name and note, of its value's ciphertext, its kind,
companion, anywhere, scope rows and sites; nothing opened): the answer is
refused, writing nothing, once it differs, and asked again the request is
a new one (the basis is in its target). Its page (`showSecretChange`,
`components/secret-change-review.tsx`) shows each field before and after,
what uses the secret (what a new value reaches, or what a deletion would
break), its sites and scope, and for a rename or a deletion the wrappers
and browser flows whose programs type it by its name (`secret-literals.ts`)
or whose places name it, which would stop finding it. A scope change lists
each change with a box, sites through `showSecretSitesChange` (lookalikes
flagged and unticked, a new domain noted, subdomains only within a
registrable domain), consumers by name; the yes makes only the ticked ones
(`decidePermission`'s `sites.keep`). A rotation writes the value through
`updateSecret`, which clears the "rejected the credentials" alerts of
everything that uses it (servers, endpoints, mail and calendar accounts,
services and wrappers), then remakes the services that take it
(`restartServicesUsingSecret`, awaited, the result counted in the answer);
the value goes nowhere else, not into the request, its outcome or the
answer. A deletion is refused while a blocking use remains
(`blockingUses`): the page names them, the owner changes them on their own
pages and answers again; the yes never changes a server, service or
wrapper itself, since each of those is content the owner approved on its
own. Managed secrets (an OAuth sign-in, an SSH key, a proxy password, a
value PCP made for a service) are refused by all four before the owner is
asked, with what changes each.

**A server's sign-in** (#249, `lib/core/sign-in-changes.ts`): the owner
changes it in the form under Advanced (the Sign-in row's Change opens it);
an assistant proposes it with `change_sign_in` (Write), for an MCP server
or API endpoint its token reaches: `auth_type` none, header, basic (an
endpoint only) or oauth (an endpoint's schema must hold an oauth2 flow,
checked before asking), secrets by name through `resolveSecretRef` with
the server as consumer and scope "ask" (a stored one reused, a new name
typed in on the page, a further header's only a stored one), and what it
leaves out of the same kind kept as it is. A mail or calendar account,
signed requests, the Google sign-in and a server a service registered are
refused before asking. It is a `sign_in_change` request that always asks,
showing the sign-in now and after in words, every secret by name, the
address (which stays), a new secret's field (`newSecretOf`) and the "also
allows" of a stored secret outside its scope (`secret-scope-asks.ts`,
consumer the server's id). Its `basis` (`signInBasis`: the kind, address,
auth type, every secret id, header, template, user name, OAuth client and
scope, and the signing secrets) is in its target, and the yes
(`applySignInChange`) refuses once it differs; otherwise it makes the
sign-in through the owner's own `updateEndpoint` or `updateServer` with
everything else as it is (the address as the confirmed base URL), so the
tools, their levels and tiers, groups and the note stay, and an MCP
server's tools are read again. A new secret is created only then, and
removed again if the update fails. `changeEndpoint` still never writes a
credential.

**A server beside its sign-in** (`lib/core/server-changes.ts`): what the owner
does with a server's name, short name, description, tools' descriptions and On
switch, an assistant proposes with `change_server` (Write), and taking one out
with `remove_server` (Destructive), for a server its token reaches, one that is
off included. Both are a `server_change` request that always asks and shows each
value now and after, the servers that share a description, and for a removal
what goes with it and what still uses it (wrappers, search's embeddings, PCP
Voice). `change_server` also proposes read-only for a mail or calendar account
or a storage folder (never PCP's own store), disconnecting an OAuth sign-in
(never Google's, which is the account's) and clearing an alert that clearing
helps (`alertClearable`); the last two put the sign-in or the alert they showed
into the `basis`. `basis` (`serverBasis`: its words, address, sign-in, switches and every
tool's schema and descriptions) is in its target, and the yes
(`applyServerChange`) refuses once it differs; otherwise it goes through the
functions the owner's page uses (`renameServerSlug`, `shareDescription`,
`setToolDescription`, `setServerEnabled`, `deleteServer`). A removal's request
row names no server, since rows that do go with the server. Refused before
asking: an endpoint's and a wrapper's words (`update_endpoint`,
`update_wrapper`), a Google server's, and removing a wrapper
(`delete_wrapper`), a server a service registered, a service, an SSH server, a
store or one of PCP's own. What else of the pages has a tool, and what does not
on purpose, is in `docs/mcp-parity.md`.

## Search's embeddings

Keyword search misses a task said in other words than a tool's ("launch a
container" for a tool that starts a service). The owner can give search an
embeddings provider on Settings → Search (`lib/core/embeddings/`); without
one, search is keywords alone, as above, and nothing below runs.

**Providers.** Voyage AI (`VOYAGE_EMBEDDINGS_URL`, public addresses only,
its API key one of the owner's text secrets), any OpenAI-compatible
`/v1/embeddings` address the owner types (an optional text secret as the
bearer; any address but PCP's own; for a Token Center, whose app key is that
secret, also the user it charges, sent as `x-token-user`), or one of the
owner's API endpoints, as a service registers one: text-embeddings-inference
from PCP's common items, launched on an SSH server like any service. An endpoint is called at its own
address with its own credential and its public-only rule. The choice is the
vault's setting `embeddings` (`embeddings/config.ts`): the provider, the
model, a secret and a server by id, never a value, and what it may embed.
Saving tries the provider once and says what failed; a change of provider
drops every cached vector.

**What leaves PCP.** Only the kinds the owner ticked (`EmbeddedKinds`):
tools (each one's title, `server/name` and description, PCP's own
included), skills (name and description), memories (path and text); and
the query. Nothing else: no server description, owner's note, argument or
secret. Settings starts a provider elsewhere (Voyage AI, an address that
does not read as the owner's own network, `looksSelfHosted`) at tools only,
and the owner's own service (an endpoint, an address on their network) at
everything (`defaultEmbedded`).

**The request.** upstream.ts `embeddingProvider` reads the secret and hands
`embeddings/provider.ts requestEmbeddings` the finished header, as it hands
an API endpoint's calls theirs. The request follows no redirect, reads a
bounded answer (`EMBED_MAX_RESPONSE_BYTES`), checks every vector (one per
text, numbers only, one length, `EMBED_MAX_DIMENSIONS`), scrubs the
credential from what it says back, and is paced as a read
(`pacing/index.ts paceEmbeddings`: by the endpoint with its own calls, or by
the vault's provider), waiting `EMBED_PACE_WAIT_MS` at most for its turn.

**The cache.** Vectors are rows of `embedding_vector`: the vector encrypted
under the vault's key with `embedding_vector:<id>`, found by an HMAC (a key
derived from the vault's key) of the provider, address and model and the
text embedded. A changed text has another hash, so it is embedded again and
the old row is no longer used; one whose length is not the query vector's
(the provider changed its model behind the same name) is removed by the
search that finds it and embedded again by a later one; a row's `used_at` is
written once a day at most, and the cleanup removes rows no search used for
`EMBED_STALE_MS`. The cache is never exported, and a restore or a deleted vault wipes it.

**A search.** Inside the search's request only, never on a timer: the
query is embedded (`EMBED_QUERY_TIMEOUT_MS`) while the items' cached
vectors are read and up to `EMBED_MAX_NEW_PER_SEARCH` missing ones are
embedded, `EMBED_BATCH_SIZE` at a time within `EMBED_ITEMS_TIMEOUT_MS`;
what is not back in time waits for a later search. Each item with a vector
gets its cosine similarity, and `search.ts semanticBoosts` turns those into
points relative to the others (the nearest `SEMANTIC_WEIGHT`, one below the
middle or past `SEMANTIC_BAND` from the nearest none), added to the keyword
score, so a name given exactly (1,000) still comes first and an item no
keyword found can come up. A provider that fails, is slow, or answers what
PCP cannot read leaves search to keywords, quietly: the assistant's answer
says nothing of it.

## Pacing

Assistants act far faster than a person, and a site that sees a quick run of
automated actions can take the owner's account for a robot and flag it; a
small server or a busy page can be overloaded by one. The rate limits
(`checkRateLimit`, `@kaperkunde/security`) only refuse past a count; pacing
(`lib/core/pacing/`) spaces actions out, the same way whatever made them.

**Where it applies.** At two places, which every way of calling passes
(and to search's embeddings requests, as a read: Search's embeddings,
above):

- `callServerTool` (`upstream.ts`), for a server's tools: MCP servers, API
  endpoints, mail and calendar accounts and SSH servers, paced by the
  server. execute_<tier>, run_<tier>'s `pcp.call`, a
  wrapper's calls and a call the owner allowed all end there. The browser's
  actions go through it too, and are paced in `browser/call.ts` by the tab's
  site (for a navigation, the site it opens) as a turn taken on the tab's
  lane right before the action (`pacedTurn`, `pacing/index.ts
paceBrowserTurn`), held until the action is done: no two actions at a
  site, from any tab or caller, follow closer than the pause, counted from
  the previous one's end. The turn is held through the whole action, a
  navigation's page load and site check included, on purpose: never a
  double tap, at the cost of a slow page holding the site's other tabs
  back that long. A download started by a click gives its turn back once
  the click is done, not while the file comes in. A paced call holds its tab `PACED_TURN_WAIT_MS`
  longer before the tab counts as not responding, and waits at most
  `PACING_MAX_WAIT_MS` for its turn there (`browserTurnDeadline`). A
  wrapper's own tool is not paced; the calls its program makes are.
- Web fetch's request path: `fetch/fetch.ts` paces each request it sends,
  every redirect it follows on the site included, and `web-fetch.ts`
  `runFetch` the read through the browser (`browser/solve.ts`), by the
  site. The owner's answer to a `fetch` request runs `runFetch` too.

Nothing at the gateway paces on its own: a new way in that reaches a server
or a site goes through one of these, and so is paced.

**Classes and defaults** (`pacing/limits.ts`, with why each is what it is;
`browserPacingClass` sorts the browser's tools, `entry-points.test.ts`
pins it). `browser_act` (click, drag, type, press_key, select_option,
upload_file, download by a click, handle_dialog, evaluate, scroll): 150 ms
after the previous action on the site ended and up to 450 more at random,
as a person moves from one field to the next; `type` fills a field in one
go, with no pause per key. `browser_navigate` (navigate, back, tabs open,
download by its address): the page the tab shows finishes loading first
(`domcontentloaded`, at most `SETTLE_MS`), then 400 ms and up to 800 more.
`web_fetch`: a second and up to 0.75 more. `server_change` (a tool its server does not mark read-only,
`read-only.ts markedReadOnly`): no pause, at most 30 a minute per server.
`server_read`: at most 300 a minute. The browser's reading tools (snapshot,
find, read_page, screenshot, print_pdf, wait_for, tabs but open,
hand_over) are never paced: they send the site nothing. Nothing names a
site or a vendor.

**How a call waits** (`pacing/pace.ts`). State is in memory, per vault and
destination (`server:<id>` or `site:<host>`; web fetch and the browser share
a site's), on `globalThis`. A server's or web fetch's caller is given its
slot the moment it asks, in order (the last slot, the pause, and a random
extra wait; then the burst cap), so two callers never share one, and waits
for it (`waitForSlot`). A browser action takes a turn instead (`takeTurn`):
one at a time per site, each after the one before it released its turn,
which sets the site's last action to when it ended, so a call that queued
behind a long one still waits its pause after it. Waiting for the previous
turn counts against the caller's budget as the pause does; one that gives
up passes its place on once the one before it is done.

How long a call may wait is its caller's: a `deadline` (epoch milliseconds,
`CallOptions.deadline` in `upstream.ts`, `BrowserScope.deadline` for the
browser, `runFetch`'s for web fetch), and the call waits until
`PACING_DEADLINE_MARGIN_MS` before it, never more than
`PACING_LONGEST_WAIT_MS` (`pacing/pace.ts waitBudget`). A run_code program's
calls carry the run's end (`code/run.ts CallRun.deadline`: its start plus
`RUN_TIMEOUT_MS`), and a wrapper's calls their run's (its own limit, or the
calling run's end when that comes first), so a program waits for its turn
instead of failing with work half done. A call straight from an assistant's
request (execute_<tier>, web_fetch) or from the owner's
answer to one carries `callDeadline()`: a wait up to
`PACING_CALL_WAIT_MS`, 45 seconds, the same clock as `RUN_ANSWER_MS`. A
caller that names none waits `PACING_MAX_WAIT_MS` at most.

Past that the call is answered at once with a tool error that says how long
the wait is and that nothing was sent ("Paced: <destination> takes its next
action in N s, longer than this call can wait (M s). …"), with
the code `paced` and `retryAfterMs` in `_meta["gg.pcp/error"]` (and, for
one release, `structuredContent` `{code: "paced", retry_after_ms}`), and
takes no slot.
run_code hands the program the same: the error `pcp.call` throws has
`code` "paced" and `retryAfterMs` (a Python `PcpError`'s `code` and
`retry_after_ms`), carried as fields of the bridge's reply. A caller whose
signal aborts (a run_code run that ended) stops waiting and gives its slot
back when no later caller took one.

**The owner's own pace** (`pacing/config.ts`) is the vault's setting
`pacing` (the `setting` table), not the machine's: it names the owner's
sites and servers, travels with an export and goes with a deleted vault.
It holds overrides only: per class, per server (by id, on the server's
Advanced) and per site (a host, optionally with its subdomains), each a
pace or "unpaced". A call follows the most specific: the site's, then the
server's, then the class's, then PCP's default; bounds are checked in core
(`PACING_BOUNDS`), and a stored value that does not read as one counts as
none. Settings → Upkeep → Pacing shows the classes, a reset to PCP's
defaults, the sites, and what assistants may set, folded.

**A tab's or a wrapper's own pace.** An assistant may give a browser
action a pace of its own, a range (`PaceRange`: a wait between `minMs` and
`maxMs`) per browser class: a tab's, with `tabs` action `pace`
(`browser/tab-pace.ts`, a WeakMap on the tab in memory, never stored or
exported, gone with the tab; `tabs` list shows it), or a wrapper's, in its
definition (`pace`: per class and per browser tool, approved with the rest
on its `wrapper_change` page), which a program narrows per call with
`pcp.call(…, { pace })` within it (`wrappers/run.ts callPace`; the bridge
refuses the option outside a wrapper's program, `RunOptions.takesPace`),
carried as `CallRun.pace` → `CallOptions.pace` → `BrowserScope.pace`. What
an action follows (`resolveBrowserPolicy`): its tab's, else its wrapper's,
before the server's and the class's, but never below the owner's own pace
for the site, which stays a floor. What an assistant may set without
asking is the vault setting's `assistant` bounds per class
(`ASSISTANT_PACE_BOUNDS` where the owner set none; `MAX_ASSISTANT_PACE_MS`
the most any goes to). A tab's pace outside them is a `tab_pace` request
(the tab, the pace, the bounds then); the owner's yes sets it on that tab
alone (`applyTabPace`) and never writes the vault's setting. A wrapper's
outside them is flagged on its `wrapper_change` page (`paceOutside`, and
the warning), and only the owner's yes there makes it. A wrapper's pace
travels in its linked repository's document (format 5, Linked
repositories).

`PCP_PACING=off` turns it off for a process: the unit and end-to-end suites
set it (`vitest.config.mts`, `playwright.config.ts`), and the tests that
check pacing turn it back on with a pretend clock (`setPacingClock`).

**A tab a program has.** A call that arrives while a run_code or wrapper
run's call has the tab (`Tab.running`, set for the lane's turn), from
another run or from none, is answered with one line first: "A running
program (run <id>) is acting on this tab right now; what you see may change
under it." It still runs.

## The call gate: limits, cool-downs, slowdowns and timeouts

Pacing spaces calls out; the gate (`lib/core/gate/`, #143) decides whether
one may go at all, how long PCP waits for it, and what a place's own
"slow down" means. Its mechanics are `@kaperkunde/backoff`'s
(kaperkunde/backoff, a package of its own so PCP stops reinventing them):
one `Place` per vault and server or site (`gate/places.ts`), whose turns
and calls a minute are p-queue's, whose cool-down is cockatiel's circuit
breaker (opened by a refusal only, with one probe call once it ends while
the others are refused), and whose slowdown, spacing, holds, byte budget,
usual times and counters are the package's own. PCP keeps its classes'
defaults and bounds, the owner's limits, what a signal is
(`throttle-signal.ts`, turned into the package's `refuse`, `slow` or `hold`
by `signalOfThrottle`), pacing's class pause before a call, and every word
an assistant or the owner reads. One module, applied where pacing is and nowhere else:
`upstream.ts callServerTool` for every server kind but the browser and a
wrapper (MCP servers, API endpoints, mail and calendar accounts, SSH
servers, services, storage folders), so execute_<tier>, run_<tier>'s
`pcp.call`, wrappers and flows, a call the owner allowed and a
capability's calls to its provider all meet it; `browser/call.ts
pacedTurn` per site; and `web-fetch.ts runFetch` per site.

**A server's call** (`gate/index.ts gateServerCall`), in order: refused at
once while the server cools down; refused once its answers today reach its
bytes a day; pacing's pause for its class (`paceServerCall`); then the
place's own (`Place.run`): its calls a minute, its pause and a turn among
its calls at once, each waited for within what the caller's deadline leaves
(`waitBudget`), so the server's own spacing is kept once, by the place; then
the call within its time limit. Before the pace, a server whose rate limit
said it has nothing left until a reset holds the call until then (within
its time, else `paced`), and after its turn a call is refused if a
cool-down began while it waited. Past the time limit the caller gets a
`timeout` tool error naming the server and the limit ("… did not answer
within 45 s, its time limit for a call …"), rather than the run's minutes.
A time limit the owner set reaches each kind's own requests too (an MCP
call's `callTool` timeout a second past it, an API endpoint's
`executeCall`, a calendar account's `DavClient`, a JMAP request, and an
IMAP connection's socket timeout and the wait for a pooled one, with the
pool's fingerprint changed by a longer limit); without one each kind keeps
its own constant. Every kind keeps its turn until the call really ends, at
most `LINGER_MS` more, so a place that hangs is not sent more at once. A
refusal is `paced` with `retryAfterMs`.

**Limits** (`gate/limits.ts`, `gate/config.ts`): calls at once, a pause,
calls a minute, a time limit, bytes a day, and the first and longest
cool-down. Defaults are per class of place (MCP 8 at once and 2 minutes, an
API 8 and a minute, mail 2 at once a quarter-second apart and 45 seconds,
calendar 4 and a minute, SSH 4 and 11 minutes (run_command's own timeout
rules), a service 5 minutes, a storage folder 10), never per vendor. A
server's own limits are the fields set for it, the rest following the
default, sealed in `mcp_server.limits` under the vault's key as
`mcp_server:<id>:limits` (`gate/store.ts`): the instance's own, never in a
linked repository's document, carried as it is by an export. Only the
machine's safety bounds (`GATE_BOUNDS`) limit what may be set, whoever
proposes it. The owner sets them in the Limits section of the server's page
(with its pace beside them); an assistant proposes them, in
`register_server`'s `limits` (stored on the request as `proposedLimits`,
shown filled in and editable beside the approval, written with the yes as
the owner left them) or with `propose_server_limits` (a `limits_change`
request: the limits now against the proposal, the assistant's note on why,
editable, written over the limits the owner was shown, `basis`). The
assistant reads them on demand with `get_server_limits`; nothing about
limits or cool-downs is in `search`, a tool's description or the
instructions, and a call hears of one only when it cannot go.

**Slowing down** (`lib/core/throttle-signal.ts`, the one module both sides
use; `Place.run` reads each answer). A place refuses a call as too many or too fast
with a 429 or a 503 with Retry-After (`httpThrottle`, read by JMAP and CalDAV requests, an
API endpoint's answer in `openapi/call.ts`, an MCP server's refusal in
`upstream.ts`, web fetch, and a browser tab's page), or with its protocol's
own words (IMAP's [THROTTLED], a BYE about limits, JMAP's limit errors:
`mail/throttle.ts`), each an Error (or an answer) carrying `pcpThrottle:
{reason, retryAfterMs?}`, which the gate reads off the cause chain and
takes off an answer before it is passed on. An answer that went through
but asks PCP to go slower (`slow`: IMAP lines marked [THROTTLED]) is not a
refusal, and neither is slowness. Rate-limit headers with nothing
left on an answer that went through (`rateLimitHold`) are only a hold
until the reset: the limit may be one bucket of many, so nothing cools
down. What counts as slowness depends on the class (`SLOW_DETECTION`): for
MCP servers, endpoints, mail and calendar accounts a run of `SLOW_RUN`
answers of one tool each `SLOW_FACTOR` times that tool's usual time (the
median of its last successes, at least `SLOW_FLOOR_MS`), so fast and slow
tools of one server never mix; for SSH servers, services and storage
folders, whose work takes as long as it does, only `SLOW_RUN` calls in a
row past their time limit; for sites, nothing but their own "slow down".
A "go slower" or slowness slows the place down (#143, reopened: Gmail kept
answering, each answer marked [THROTTLED] and ten seconds late, and an hour's
cool-down locked the account out instead): its calls still go, one at a time,
at least `SLOWDOWN_SPACING_MS` apart, doubling with each level up to
`SLOWDOWN_MAX_SPACING_MS`, and waited for `SLOWDOWN_TIMEOUT_FACTOR` times as
long (one factor at every level, so a mail account's pooled session is not
opened again at each step; an owner's own limit passed to the kind raised the
same way), `limits.ts slowedLimits`. Each signal steps it up, to
`SLOWDOWN_MAX_LEVEL`; `SLOWDOWN_EASE_AFTER` clean answers in a row step it
down, and with no signal for `SLOWDOWN_MEMORY_MS` it is over. The answer that
started it is kept and says so; `check_server` and `get_server_limits` name it
(`pacing`), and the server's page shows "Throttled, pacing" with a button back
to normal. A refusal cools the place down: for as long as it asked (no longer
than its longest cool-down), else the first cool-down, doubling for each one
while the probe after it is refused again, up to the longest; a probe that
is not refused closes it and the next cool-down starts over, and its calls
go slower after it as for a "go slower". While it
cools, its calls are refused at once ("<server> is cooling down: <reason>.
Nothing was sent; try again in N s."), the first throttled answer says the
cool-down began, `check_server` names it (`cooling` on the server's state),
and the server's page shows it with a button that ends it. The browser and
web fetch share a site's cool-down and counters: each browser turn at a
site is counted when it ends (`browser/call.ts pacedTurn`), with a 429 on
the page a navigation opened.

**Counters and state** are in this process's memory (each `Place`), per vault
and place, like pacing's: calls, errors, slow-downs, bytes where an answer
has them, and answer times for the 50th and 95th percentile (a reservoir
sample per minute, each call as likely to be kept; minutes older than an
hour merged into hours by weight), over this minute and the one before,
the last hour and the last day. At most `MAX_GATED_PLACES` places are held,
the least recently used idle one dropped first and none that is busy,
cooling down or going slower; the comment there gives the memory this comes to. A mail
account's last calls (`mail/diagnostics.ts`: each phase's time, whether it
reused a connection, how it went and the server's own notices) are shown
beside the counters on its page and in `get_server_limits`'s answer. They are not stored: a restart starts them again and says since when
it counts, which keeps them out of the database, the export, the cleanup and
`wipeVault`, and a cool-down a restart forgets is found again by the place's
next "slow down". Nothing of a call is kept but its outcome, time and size.

**One error shape.** `paced` is one of the tool error codes
(`tools/outcome.ts`): `_meta["gg.pcp/error"]` `{code: "paced",
retryAfterMs}`, as `timeout` and `browser_busy` carry theirs, for pacing's
refusals and the gate's alike (`pacing/pace.ts pacedResult`). The
`structuredContent` `{code, retry_after_ms}` from before is still sent for
one release (`docs/breaking-changes.md`). A program's `pcp.call` throws an
Error with `code` and `retryAfterMs` for every kind. PCP's own limits on how
often a token makes one kind of call (memory changes, proposals, web requests,
browsing, …: `call-limit.ts`) refuse with `rate_limited` in the same shape: the
text and `retryAfterMs` say how long until the limit takes the next call.

## Data on disk

`PCP_DATA_DIR` (default `./data`; `/data` in Docker; in the desktop app
`data/` under the system's folder for the app: `~/Library/Application
Support/PCP` on macOS, `%APPDATA%\PCP` on Windows, `~/.config/PCP` on
Linux):

- `pcp.db` — the SQLite database, in WAL mode. Migrations are applied at boot
  by `lib/core/migrate.ts`, which keeps Prisma's own `_prisma_migrations`
  bookkeeping (same table, same checksums), so a developer's
  `prisma migrate dev` and a container's boot agree on the history.
  Every connection (`lib/core/db.ts`, and the one migrations run on) sets
  `secure_delete = ON` (not `FAST`), so SQLite writes zeros over a row as it
  deletes or rewrites it instead of leaving it in the page or on the free
  list. The write-ahead log keeps the pages as they were until a
  checkpoint, so removing a server or a secret checkpoints and truncates it
  once the answer is sent, and deleting the vault or restoring over it
  rebuilds the file (`VACUUM`; `scrubFreedPages` in
  `lib/core/cleanup/runtime.ts`, one at a time with the cleanup). The first
  cleanup after an upgrade rebuilds the file whatever is free, for pages an
  older PCP freed without zeroing, and notes that in the `db.scrubbed` host
  setting (a time, nothing of the vault).
  All requests share one connection, and `lib/core/db.ts` gives everything
  on it its turn: a statement on its own, a read too, waits until the open
  transaction has ended, so it is never undone with another request's
  transaction and never answers rows that are.
- `logs/mcp-YYYY-MM-DD.jsonl` — one line per gateway call: which token,
  which tool, which upstream, how long, whether it worked, and whether it
  stopped to ask the owner (with the permission request's id). Never
  arguments or results. The Log page reads it back; the cleanup deletes the
  days older than the owner keeps (see "Cleanup and the log"). A day's
  file that is written again with its lines sealed, one the cleanup prunes
  and the days of a deleted vault are overwritten with zeros and synced
  before they are replaced or unlinked (not on Windows, which will not
  rename over an open file: there, and wherever the rename is refused for
  that reason, the old bytes are left), so their old plain names do not
  stay in the file's blocks; this is best effort. What PCP cannot reach
  stays: a journalling or copy-on-write filesystem's earlier copies of a
  block, an SSD's remapped or wear-levelled cells and any backup or
  snapshot of the disk may still hold the old bytes.
- `tls/` — only once HTTPS is turned on: the ACME account key and, per name,
  `key.pem` and `cert.pem`. Directory mode 0700, files 0600 (see "Reaching
  PCP").
- `storage/<server id>/` — PCP's own store (see "Stores and storage
  folders"): encrypted, only `.pcp-store/<two hex>/<object id>` objects whose
  names, keys and folders are in the database; plain once the owner converts
  it. Directory mode 0700. An export carries its index and keys, not these
  files: back up the data folder to keep them. The cleanup removes the
  folder of a store that is gone, objects let go of and part files a write
  left behind.
- `browsers/chromium-<revision>/` — only once the owner installs Chromium
  from the Browser page: Playwright's build of it, as Playwright lays it out
  (see "Browser"). Machine data, not the vault's: it holds nothing of the
  owner's, and an export does not carry it.

The desktop app keeps its own files beside that directory, not in it:
`desktop.json` (the port, whether other devices may connect), on a Mac with
Touch ID on and no keychain item for it `touch-id.bin` (the Touch ID key,
encrypted; see below), and the
server's stdout in the system's log folder (`~/Library/Logs/PCP` on macOS,
`logs/` under the app folder elsewhere). Everything PCP remembers is in the
database; the wrapper holds only what has to be known before the server is
up, and the key it hands PCP's page after Touch ID.

## Touch ID in the Mac app

The owner can unlock with their fingerprint in the Mac app, and confirm a
new API token, an export, a restore or deleting the vault with it instead
of typing the
password. It is a credential of its own, not a stored password: a
`device` grant (`lib/core/device-keys.ts`) whose key, `pcp_device_…`, the
app keeps and hands over only after Touch ID.

- **Turning it on takes the password**: in Settings, or with the box under
  the password on the sign-in page. PCP makes the key, the page hands it to
  the app, and the app keeps it only once Touch ID has said yes. A vault has
  at most one; a new one replaces it. If the app does not keep it, the page
  turns Touch ID off again, so no key is left that nobody holds.
- **Where the key lives**, one of two ways (`desktop/touch-id-store.mjs`
  decides; the server never reads either, and an export never carries the
  grant, `backup-format.ts` refuses one):
  - **A keychain item macOS opens only for a fingerprint**, when the app is
    signed with its keychain group. The item is in the data-protection
    keychain (`desktop/native/keychain`, a small Node-API module), made with
    `kSecAccessControlBiometryCurrentSet` and `…WhenPasscodeSetThisDeviceOnly`:
    reading it is the Touch ID check, done by macOS, so no process reads the
    key without a finger, PCP's own included. It never leaves this Mac (no
    iCloud, no backup), and adding or removing a fingerprint voids it: the
    item records the set it was made under, and the app drops it once the
    set has changed, so the page offers the password and Settings offers
    to set Touch ID up again. Saving reads the item back with the owner's
    finger before it counts.
  - **Otherwise a file**, `touch-id.bin` in the app's folder, encrypted with
    Electron's `safeStorage` (whose own key macOS keeps in the login
    keychain for this app's code) and handed over after the app's own Touch
    ID prompt (`systemPreferences.promptTouchID`). A checkout, a fork, or a
    release built without the profile works this way.
- **How a page reaches it.** The window's preload (`desktop/preload.cjs`)
  gives PCP's own pages, and only those (plain http on 127.0.0.1),
  `window.pcpDesktop.touchId`: `status`, `unlock`, `save`, `forget`. The
  main process (`desktop/touch-id.mjs`) checks again that the call comes
  from the window's main frame at the app's own address and port, shows the
  system prompt with a reason of its own (never text from the page), and
  returns the key only after Touch ID. The page sends it in a form field
  (`deviceKey`) to `touchIdLoginAction` or `confirmOwner`, rate-limited like
  the password but on a budget of its own (a random key is no password
  guess, and must not spend the owner's tries), and keeps it nowhere. An OAuth provider's page in the same
  window gets no bridge.
- **What turns it off**: the Settings card, recovering with the recovery
  key, signing out everywhere, and a restore (the vault is replaced, and the
  file holds no `device` grant). A key PCP refuses is forgotten by the app
  (`TOUCH_ID_REJECTED`), and the page falls back to the password.
- **What it protects against.** Someone at the owner's unlocked Mac without
  their finger, and a copy of the app's folder (a backup): the window's
  session cookie is encrypted under the app's keychain key (the
  `enableCookieEncryption` fuse), and so is the file when the key is kept
  there. With the keychain item, also another program running as the owner:
  macOS hands the key to nobody without a fingerprint. With the file, the
  fingerprint is the app's own check, and what stops another program from
  simply asking the keychain as PCP are the fuses
  (`desktop/electron-builder.yml`): no running the app as plain Node, no
  `NODE_OPTIONS`, no inspector. The session cookie relies on those fuses
  either way.
- **Signing.** Releases carry PCP's Developer ID signature and are
  notarized, so macOS recognises each update as the same app and its
  keychain items stay readable. The keychain group takes more: a Developer
  ID provisioning profile, the `MAC_PROVISIONING_PROFILE` secret.
  `desktop/scripts/dist.mjs` checks it (`keychain-profile.mjs`: Developer
  ID, this app, its team, the keychain group, a year or more left), embeds
  it, and signs the app itself with `com.apple.application-identifier`,
  the team and `keychain-access-groups`; the helpers keep
  `entitlements.mac.plist`, since a process signed with an entitlement its
  profile does not cover is killed at launch. The app finds out which it is
  from its own signature (`SecTaskCopyValueForEntitlement`), not from the
  keychain, which answers a process without the group "not found". A build
  without the certificate (a fork, or `pnpm dist` in a checkout) is signed
  ad hoc and tied to the exact build: after a rebuild macOS asks once for
  the Mac's password before PCP may use its keychain key ("Always
  Allow").

## Export and restore

Settings offers an export of everything PCP holds, as one file, and a restore
from such a file in place of everything here; a PCP not set up yet offers the
restore on its setup page. The code is `lib/core/backup.ts` (making, opening
and writing a file) and `lib/core/backup-format.ts` (what is in one).

**The file never holds a plaintext secret.** It is the vault's rows as they
are in the database: `secret.ciphertext` stays ciphertext under the DEK, bound
to its row id, and the DEK itself travels only wrapped, in the `key_grant`
rows of kind `password`, `recovery` and `api_token`. So the password, the
recovery key and every API token work wherever the file is restored, which is
what lets a PCP move to another machine without every assistant being set up
again, and reading a secret out of the file takes what reading it off the
disk takes: one of those credentials. Session grants are not in it (a
session is one browser's), nor is the Touch ID key (one app's), nor are
OAuth authorizations in flight, the request log or the `tls/` directory. An
app that signed in to PCP is like a session: its token comes along (with
its levels and memories), its credentials do not, and after a restore it
signs in again, where the owner can give it that token back.

Around the rows: gzip, then AES-256-GCM under a key derived from an **export
password** the owner chooses, with scrypt at the parameters of the password
grant. The envelope is JSON — the format's name and version, the scrypt
parameters, the ciphertext as base64 — with the format name and version as
associated data, so a relabelled envelope does not decrypt. The parameters a
file asks for are bounded before the key is derived: a file is untrusted
input, and scrypt's memory comes from them.

**What is checked before anything is written.** The envelope's version
(a newer format is refused with "update PCP"), the password (a wrong one and
a damaged file look alike to GCM, and are reported as one), the unpacked size
(a cap, against a file that unpacks to more than it should), then every row
against a strict schema naming every column of its table — a column this PCP
does not know means a newer PCP wrote the file — and the name of the last
migration applied where it was written, which this PCP must have. Then the
rows must hold together: one vault, a password grant, every foreign key
pointing at a row in the file, every row the vault's own. `backup-format.ts`
ends with a compile-time guard that fails `pnpm typecheck` when a migration
adds a column the format does not carry yet.

**A restore replaces.** One transaction wipes the vault it is aimed at, table
by table (not trusting cascades alone), and writes the file's rows in its
place, parents before children, in chunks that keep under SQLite's variable
limit; row ids and timestamps are the file's. On a PCP not set up yet the
transaction first checks that there is no vault, as `setupVault` does. Into
a vault that exists, the vault's browser is closed first (`withBrowserClosed`:
a call in flight finishes, the profile is saved with the owner's key, and no
browser starts until the rows are written), since a browser left running
would save its old sign-ins over the restored profile. The
host's settings (`ddns.config`, `tls.config` and `update.config`, in plain
text as they are in the database) are in the file and restored only when the
owner ticks the box, with this machine's network status rows dropped so
nothing stale shows (the update status stays: what GitHub said holds here
too); a restore that brings them has `reconcileNetwork` and
`reconcileUpdates` act on them at once, and
every restore has `rebuildOutdatedEndpoints` rebuild the tools of endpoints
a different PCP version built, as boot does. The owner's own session goes
with the vault; the action signs them in again when the password they typed
opens the restored vault (their own export), and otherwise sends them to sign
in with the exported PCP's password.

**A restore keeps revocations.** A file made before the owner revoked a token
holds that token live, with a working wrapped key, so writing it as it is
would bring back an assistant the owner cut off. Into a vault that exists,
when the file is an export of that same vault (the ids match: a restore keeps
the vault's id), every token the file has live that the vault being replaced
has revoked, or no longer has, is written revoked (the vault's `revoked_at`,
or now for a deleted one) with its grant blanked as revoking blanks it
(`carriedRevocations`, read inside the transaction before the wipe). The
preview lists the file's tokens by prefix and marks those that come back
revoked; their names are sealed in the file under the vault's own key, so
the preview shows them only when the owner also types the password of the
vault in the file, which opens the file's password grant for the preview
alone (`readExport`'s `vaultPassword`; its parameters held to an export's
own, a wrong one refused, the key kept nowhere). At setup, or for another PCP's export, the vault knows
nothing of them and the file is written as it is. A newer export of a vault
restored here from an older one has tokens this vault never had; they come
back revoked too, and the owner makes them again.

**A restore keeps the owner's credentials.** In that same case, an export of
the very vault being replaced, the file's `password` and `recovery` grants
are left out and the vault's own are written back unchanged
(`keptOwnerGrants`, read in the same transaction before the wipe). They wrap
the same DEK, so they open the file's rows, and a password or recovery key
the owner replaced after the export stays replaced. At setup, or for another
PCP's export, the file's are the ones that open its rows and come with it.

**Who may.** The export asks for the owner's password again (or Touch ID in
the Mac app: `confirmOwner`), as making a token does: a copied session
cookie may use the vault but not walk off with it. The restore, when signed
in, asks for it too, so a copied cookie cannot replace the owner's vault
with one it holds the password to; on the setup page there is no password
yet, and whoever reaches that page could set up instead. Both are
rate-limited like password attempts. The download is a route handler (an
action cannot send a file), so it checks the request's origin itself
(`isSameOrigin` from `@kaperkunde/security`), which Server Actions get built
in.

## Reaching PCP: pcp.gg, dynamic DNS and HTTPS

All three are optional, off until the owner turns them on (in the step after
setup or under Settings), and meant for someone running PCP at home without a
proxy of their own. While all three are off, nothing in `lib/core/network/`
starts: no timer, no listener, no outbound request or connection.

**Host settings, not vault settings.** The configuration lives in the
`host_setting` table (`lib/core/host-settings.ts`), not in the per-vault
`setting` table. It belongs to the machine, and the work that uses it runs
from a timer with no request and no `VaultContext`. So it is **stored
unencrypted**: a dynamic DNS service's token or password, and the pcp.gg
connection key, have to be readable while nobody is signed in, and reading the vault without a credential is
exactly what PCP refuses to allow. The owner is told so where they type it.
Such a credential should only be able to move a DNS name (a registrar's key,
as Porkbun's, may do more: the form says to limit it). Nothing from the vault (a secret,
a token) is ever copied into a host setting, and the page never sends a saved
credential back to the browser. Only a signed-in owner's Server Action
(`lib/actions/network.ts`) changes them.

**One runtime per process.** `lib/core/network/runtime.ts` keeps the timers,
the listeners and the answers to Let's Encrypt's challenges on `globalThis`,
because `instrumentation.ts` (which calls `startNetwork()` at boot) and the
Server Actions (which call `reconcileNetwork()` after a save) are bundled
apart. Each reconcile reads the host settings and makes the process match.

**Dynamic DNS** (`ddns.ts`): DuckDNS, dyndns2 (No-IP, Dynu, any server),
Cloudflare and Porkbun (find the A record, create it if needed) or a
custom URL template (`{ip}`, `{hostname}`, a login in the URL is sent as Basic
auth). The public IPv4 address is looked up every five minutes from plain-text
services (`PCP_PUBLIC_IP_URL` overrides them). An update is sent when it
changed, once a day regardless, and right after a save. Failures back off
from 5 to 60 minutes. A refused login (`badauth`, `KO`, 401/403) stops
updates until the owner saves again, as dyndns2 services require. If the
lookup fails, services that see the caller's address themselves still get an
update, at most hourly. An assistant only reads how it goes, in `get_settings`
(`ddnsForAssistant`: the name, the address, an error, never a credential);
search names it with the link to its row in Settings (the catalogue's
`dynamic_dns`), where the owner turns it on and types the login in.

**HTTPS** (`tls.ts`, `edge.ts`, `proxy.ts`): `acme-client` gets a Let's
Encrypt certificate (`PCP_ACME_DIRECTORY` overrides the directory) for a
typed name or the dynamic DNS one. The key and certificate are files under
`tls/`: a server presenting a certificate needs its key before anyone signs
in. While HTTPS is on, PCP opens two listeners of its own next to Next's:

- port 80 (`PCP_HTTP_PORT`; 8080 in the Docker image, mapped by
  `docker-compose.https.yaml`) answers `/.well-known/acme-challenge/…`. Once
  a certificate works it redirects everything else to `https://<name>`;
  before that it forwards to the app, so the site is not broken while waiting.
- port 443 (`PCP_HTTPS_PORT`, 8443 in Docker) serves the certificate, and
  opens before there is one, for the TLS-ALPN-01 challenge.

**Which challenge** (`challengeOrder` in `tls.ts`): Let's Encrypt proves the
name is PCP's either with HTTP-01 (a file on port 80) or with TLS-ALPN-01
(RFC 8737: a handshake on port 443 asking for the protocol `acme-tls/1`
alone, answered with a self-signed certificate for the name that carries the
key authorization's SHA-256 in its acmeIdentifier extension). PCP makes that
certificate itself (`alpnCertificate`): acme-client's lacks the
digitalSignature key usage, and the desktop app's crypto (Electron's
BoringSSL) refuses to serve it. A name of the
owner's own tries HTTP-01 first, since a router forwards port 80 as readily
as 443 and some providers block only 80; a pcp.gg name tries TLS-ALPN-01
first, because pcp.gg carries port 443 to PCP untouched, while a proxy in
front of pcp.gg can keep port 80's challenge path for itself (Coolify's
Traefik, with a Let's Encrypt resolver of its own, answers every
`/.well-known/acme-challenge/…` with 404, whatever the host). When the
first fails, the other is tried once, in a new order; when PCP never got as
far as a challenge (the directory out of reach, an order refused), nothing
is tried again. The answers wait in the runtime's `ChallengeStore` (tokens
for port 80, challenge certificates by name for 443) and are removed once
validated or refused.

Node's TLS server chooses the certificate before it says which protocols the
client offered, so port 443 reads the ClientHello itself
(`client-hello.ts`, adapted from pcp.gg's `tunnel/protocol/sni.ts`), and only
while a TLS-ALPN-01 challenge is out: a connection for that name offering
`acme-tls/1` and nothing else goes to a second TLS server that never listens
(the challenge certificate, `acme-tls/1`, closed after the handshake); every
other connection, Let's Encrypt's included at any other time, goes on to the
HTTPS server with the bytes put back and gets the normal certificate. With no
challenge out, nothing is read first.

Both forward to the app on `127.0.0.1:$PORT`, streaming (MCP's server-sent
events stay open) and passing upgrades through. They are the edge, so they
**replace** any `X-Forwarded-*` a client sent rather than trusting it.
`originFromHeaders`, the `Secure` cookie and the rate limiter's client address
then work unchanged.

A certificate is renewed once less than a third of its life is left, which
keeps working as Let's Encrypt shortens lifetimes. The check runs every 30
minutes, and the new one is swapped in with `setSecureContext`, without a
restart. When the first certificate for a name fails, PCP turns HTTPS off
again and the card says why: what went wrong is usually the router or the
name, which no retry fixes. Once a name has had a certificate, a failed
renewal is retried after 1 hour, doubling to at most a day, and the
header's bell says so on every page until it works. That keeps PCP well
inside Let's Encrypt's limits on failed validations (at most two a try, with
the second challenge); "Try again now" skips
the wait. A DNS lookup first warns, without blocking, when the name does not
point at this network. Port 3000 keeps serving plain
HTTP for the local network; in a container started with HTTPS on
(`PCP_HTTPS=1`, `docker-compose.https.yaml`) it is published on 127.0.0.1
only, since a published port skips the host's firewall. In the desktop app
the two ports stay 80 and 443
(macOS and Windows let an ordinary program use them), and they listen on
every interface even while the app keeps port 3000 to this computer: a
router's forward needs exactly that (with a pcp.gg name they listen on
127.0.0.1 only, below).

**pcp.gg** (`pcpgg.ts`): the owner pastes a connection key from
their pcp.gg dashboard, and PCP runs pcp.gg's connector itself
(`@kaperkunde/pcpgg-protocol/connector`, the package pcp.gg's own tunnel uses).
It holds one WebSocket to pcp.gg (`PCP_PCPGG_RELAY_URL` overrides the
address) and answers each connection pcp.gg passes down by dialling the
edge's own listeners on 127.0.0.1. Connections to the owner's name on port
443 arrive still encrypted and end in the edge's HTTPS listener, so pcp.gg
carries bytes it cannot read, Let's Encrypt's TLS-ALPN-01 validation among
them; on port 80 pcp.gg passes on only Let's Encrypt's HTTP-01 challenge. The wire format is the same
package's (`@kaperkunde/pcpgg-protocol`), protocol version 1; the tests run
against its relay (`@kaperkunde/pcpgg-protocol/relay`).

Where the Linux installer runs PCP (`PCP_INSTALLER`, which install.sh sets
in the unit and on `docker run`, inside the image), `pcpgg-watch.ts` counts
the time the connector has not reached pcp.gg; after
`PCPGG_RESTART_AFTER_MS` `lib/server/restart.ts` sends the process its own
SIGTERM and the runtime's restart policy starts it again, with a new network.
An answer from pcp.gg (any of its close codes) is not a failure to reach it,
and nothing is counted while pcp.gg is off or anywhere else PCP runs.

`reconcileNetwork()` starts the connector while a key is saved and pcp.gg
has not refused it, and stops it otherwise. pcp.gg's `ready` message names
the hostnames; PCP keeps the first and, once online, turns HTTPS on for it
(`tls.config` with `via: "pcpgg"`), so the TLS-ALPN-01 challenge reaches
port 443 through pcp.gg on the first try (HTTP-01 through port 80 if that
fails). A pcp.gg name skips the check that the name
points at this network, and the edge listens on 127.0.0.1 only: the name
leads to pcp.gg, never to this network's own address, so nothing else needs
to reach the listeners (the desktop app's 80 and 443 included). If Let's
Encrypt refuses the first certificate for the name, HTTPS turns off as usual
and stays off across reconnects until the owner asks again. A key pcp.gg
refuses (close codes 4001, 4004) stops the connector and is not tried again,
across restarts too, until the owner saves a key. Turning pcp.gg off stops
the connector and turns HTTPS for the name off. The pcp.gg card and the
header's bell (after two minutes offline, or at once for a refused key) show
the state. The HTTPS card keeps its hands off while pcp.gg is on.

Every connection through pcp.gg reaches the edge from 127.0.0.1, so the rate
limiter sees one client address for all of them. Carrying the client's
address (in the OPEN frame, then PROXY protocol v2 to the edge) is left for
a later protocol version.

## Updates

PCP tells the owner when a newer release is out and how to update the PCP
they are looking at. It never updates itself in a container or a checkout.
The code is `lib/core/updates/`.

**What it asks, and of whom.** Once a day PCP asks GitHub for the
repository's latest release (`api.github.com/repos/kaperkunde/pcp/releases/latest`,
which leaves out drafts and pre-releases), or, on the develop channel, for
its ten newest releases (`…/releases?per_page=10`), develop's pre-releases
among them. The request carries an `accept`
header and a user agent naming PCP's version, nothing else: no credential, no
cookie, nothing of the vault. So GitHub learns this PCP's address and version.
The owner is told so where the check is turned off (Settings → Updates, and
the step after setup). The address is PCP's own, not one an assistant chose,
so it goes through plain `fetch` like dynamic DNS does (which works behind an
outbound proxy), with `redirect: "manual"`: at most two redirects, to the same
origin (a renamed repository answers with one). `PCP_RELEASES_URL` replaces
the latest-release address, for tests and mirrors; the develop channel's list
is the same address without its `/latest`.

**Channels.** Every push to `main` is a release, `vMAJOR.MINOR.PATCH`; every
push to `develop` that passes CI is a build of develop, a GitHub pre-release
`vMAJOR.MINOR.PATCH-dev.N` (`.github/workflows/develop.yml`: the release it
leads to, then the run number), with the same images (the image tag
`develop` rather than `latest`) and no desktop apps, which only releases have. A build orders after the release before it
and before the one it leads to (`updates/semver.ts`). The owner picks a
channel under Settings → Updates (`update.config`'s `channel`; by default
the one the running PCP came from): **Stable** reads the latest release
only, and never takes a build for it; **Develop** takes the latest version
among the newest releases, a build or a release; the desktop app passes over
one that has no app for its computer attached (`desktopInstaller`), which it
could not install. Changing it forgets what the
last check found, between rounds, so an answer for the other channel is never
written back, and asks again at once while the check is on.

**The answer is untrusted input.** It is read within limits
(`updates/limits.ts`: ten seconds, 256 KB) through a schema that keeps the tag,
the date, the notes and the names of the attached files. The tag must be
`vMAJOR.MINOR.PATCH`. The notes are cut to 4,000 characters, stripped of
characters that do not show, and shown as text, never as HTML or Markdown.
The release page the owner is sent to is built from PCP's repository address
and the version; the answer's own links are never used.

**When.** The check is on unless the owner turns it off (`update.config`, a
host setting, stored like the network ones and carried by an export). While
it is on, one timer per process (`updates/runtime.ts`, on `globalThis` as the
network runtime is) wakes every hour; a round runs only when PCP is set up
and a day has passed since the last good check, so a restart asks nothing
again, and nothing is asked before an owner exists to have been told. A
failure backs off an hour, four hours, then a day. With the check off there
is no timer and no request; **Check now** still asks, because the owner
pressed it (at most five times a minute). An assistant's `update_pcp` checks
as well while the check is on (below). What a round finds is
`update.status`, a host setting that never leaves the machine. It is not in
the request log.

**What the owner sees.** Every page's header has a "v… available" link next to
the version while the last check found a later release; the layout reads it
from `update.status` on each page and nothing polls. Settings → Updates says
which version runs, what the last check found, with the release notes, and
how to update this PCP for the way it was installed
(`lib/server/install-kind.ts`): the container image sets `PCP_CONTAINER`
(run the install line again, pull with compose, or redeploy from the tool that
runs it), the desktop app sets `PCP_DESKTOP` (below), and
anything else is a checkout (`git pull` and a build). A develop build ahead
of the last release counts as up to date.

**The desktop app installs it itself,** when it can (a build of develop
that has the app from that build's own pre-release, whose files `releases/latest` never
points at). The page cannot reach
the wrapper (no IPC), so **Install and restart** records the owner's request
in `update.status`, and `/api/health` repeats it, in the app only and for
fifteen minutes. The wrapper reads that every fifteen seconds and has
electron-updater download the release from GitHub, check it against the
update file's hashes, and restart into it; a request from before the app
started is never acted on, so a failed install cannot loop. macOS lets an
update replace only an app with the same real signature, so an ad-hoc signed
build tells the server (`PCP_DESKTOP_UPDATER=manual`) and the page links to
the download instead. `desktop/README.md` has the details.

**The Linux installer can update it once a day** (`PCP_AUTO_UPDATE=1`,
remembered like its other settings): a systemd timer runs a copy of the
installer with `update`, which pulls the image, checks its signature, and
starts PCP again only when the container runs another image. Under Quadlet too: Podman's
own `podman-auto-update.timer`, which an older installer turned on with the
unit's autoupdate label, checks no signature and cannot follow an image
pinned by digest, so the unit no longer carries the label. A run that pins a
version (`PCP_VERSION`, not remembered) removes the timer, which would run
without the pin and undo it, and keeps the setting, so the next run without
a pin sets it up again.

**Every image the installer runs is one PCP's workflow signed** (#98).
`build-images.yml` signs each image's digest with cosign, keyless (GitHub's
OIDC token, so the certificate names the workflow file and the branch it
ran from; the signature is in Sigstore's log), `--recursive` so each
platform's manifest is signed too, and attests GitHub's build provenance
beside it; `release.yml` and `develop.yml` add both digests to the release
notes. The installer, after every pull (`pull_image`, `update`), takes the
image's repository digest (`image inspect` `RepoDigests`) and runs cosign's
image, pinned by digest (`COSIGN_IMAGE`), with `verify
--certificate-identity-regexp` naming `build-images.yml` on `main` or
`develop` (`IMAGE_SIGNER`) and GitHub's issuer. Only once that passes does
it touch the running container, and from then on the run, the Quadlet unit
(`Image=`) and the installer it reads use `<image>@sha256:…`, never the tag.
The check is `cosign_verify`, which hands cosign's container the proxy
settings by name; `install.sh verify-image` runs it alone, and
`build-images.yml` runs that on each digest right after signing, so the
workflow and installs check alike. `update` decides by the image the
container runs (`inspect -f {{.Image}}`) against the checked digest's id,
not the tag before and after the pull, which a failed check would leave
moved. A failure stops the run before anything changes; `PCP_INSECURE_SKIP_VERIFY=1`
skips the check for one run, with a warning, and is not remembered. A
`policy.json` rule that would have Podman check the signature itself is not
written: Podman reads one policy file per user (or the system's), so a rule
for PCP's image would mean rewriting the host's policy for every other
image. Compose checks nothing; the guide pins digests instead. The
installer passes `PCP_AUTO_UPDATE=1` into the container while the daily
update is set up, so Settings says there is nothing to do. PCP itself still pulls and restarts nothing.

**The Linux installer also installs it when the owner asks** (on unless
`PCP_UPDATE_BUTTON=0`, and only for a channel's tag, `latest` or `develop`,
never a pinned version). It passes `PCP_HOST_UPDATER=2` into the container, so Settings shows **Install and
restart**, and sets up `pcp-update-request.timer`, which runs the copy of the
installer with `watch` every 30 seconds. The button records the request in
`update.status` as the app's does, and also writes `install-request` in the
data folder (`updates/host-signal.ts`): the request's id and when it was made,
and the channel it was asked from, one line, nothing of the vault. `watch`
reads it with `docker exec` / `podman exec` and treats it as untrusted: only
a well-formed id and time, `stable` or `develop` or nothing for the channel,
fifteen minutes old at most, one it has not answered, and no more than one
every five minutes. A channel other than the one it remembers
(`PCP_CHANNEL`, `latest` or `develop` for the image tag) moves the install to
it. An installer from before channels passes `PCP_HOST_UPDATER=1` and would
ignore a line with a channel, so PCP writes the channel only for
`PCP_HOST_UPDATER=2`, and on develop asks the owner to run the install line
with `PCP_CHANNEL=develop` instead. It notes the id before it runs `update`, so a failed
install is not retried. The new PCP clears the request and the file at boot.
The host reads the container; PCP never addresses the host and has no Docker
socket.

**The installer that runs an update is the image's.** The copy the timers
run was saved at install time, so an update through it would write the unit
as that installer did, without anything added since (the graphics card,
#38). The image carries `install.sh` at `/app/install.sh` (root's, `0644`;
`scripts/docker.test.ts`), and `update`, after the pull, reads it with
`run --rm --network none --no-healthcheck --entrypoint cat <image>@<digest>`
from the image it just pulled and checked (the pinned one, for a pinned
version), never from
the running container, which PCP could change. It takes the file only when it
starts with `#!/bin/sh`, holds the line `# pcp-installer-format: 1`, passes
`sh -n` and is at most 256 KB; then, if it differs from the copy, it moves it
over the copy and `exec`s it with `update` (not `watch`: the request is
already noted), the settings it resolved in the environment (so a channel
the request named holds), and `PCP_UPDATER_REEXEC=1`, which reads no
installer again and installs even from the same image, since the unit may be
what changed. Anything else, including an image from before this, leaves the
update to the copy with a note. With no copy (no timer of PCP's) nothing is
read, and the unit changes when the installer next runs. `write_unit` leaves drop-ins in `pcp.container.d/` alone
and names them, since one may do what the unit now does itself.

**A new version that does not start is taken back.** Before it starts the
new container the installer sets the running one aside
(`set_previous_aside`): stopped and renamed to `pcp-previous`, or, under
Quadlet, where systemd removes a unit's container as it stops, the unit's
text. It is dropped only once `/api/health` answers;
otherwise `give_up` puts it back on the port it had and the run fails. A
rollback must not start an older PCP on a migrated database (migrations apply
at boot and are not undone, and one cut short leaves a line no PCP starts
on), so where the new PCP ran, `database_state` first asks the previous
image, in a container with no network and the volume mounted, whether every
migration in `_prisma_migrations` finished and is one it carries: before the
new PCP is stopped, so a slow migration is not interrupted, and again after.
Anything but a clear yes leaves the new PCP in place and says so. Podman
finds an image by its digest only while it has a name of its repository,
which the pull moved to the new image, so the previous one is tagged
`:previous` before its unit starts again.

**Assistants read the version and ask for an install** (#161). Two of
PCP's own tools, behind `execute_read` and `execute_write`
(`updates/tools.ts`): `get_version` answers the version, the commit and the
time of the build (`PCP_COMMIT`, `PCP_BUILT_AT` in `lib/core/version.ts`,
written into the build by `next.config.ts` from the Dockerfile's build
arguments and `build-desktop.yml`, which both take the tag's commit; null in
a checkout or the dev server), whether it is a build of develop, the owner's
channel and check, the newest version the last check found (never a new
request; with the check off, `latest` and `up_to_date` are null), the
release notes as untrusted text without characters that do not show with a link built from `releasePageUrl`, whether this PCP can
install an update itself, and the last install. `update_pcp` checks first
(`checkForAssistant`: nothing while the check is off, and the last answer, a
failure too, where that is under two minutes old), so the owner is asked about
the newest there is, and tells the assistant the version and, for a build of
develop, the commit its notes name. It is a
`pcp_update` request, always, whatever the levels (own tools have none, and
its only answers are **Install and restart** and **Not now**: an "always" or
"allow for" is refused, never read as a yes): the page shows both versions,
the notes as text and that the restart may drop the assistant's connection.
The yes runs `installNewest` (`updates/install.ts`), the same check and
request as the owner's button: one function says whether this PCP installs
itself (the desktop app's own updater, or the installer that watches its
container, `PCP_HOST_UPDATER`; a checkout's only in a build for the e2e
suite, `PCP_TEST_BUILD`) and why not, with the steps Settings shows
(`lib/update-steps.ts`). Neither installer installs a named version
(`install.sh watch` pulls the channel's tag, the desktop app reads the latest
release), so the yes first checks again (the owner's click, as Check now is,
even with the check off) and goes ahead only while the newest on the channel
the owner was asked on is still the version they were shown; a newer one,
another channel or a check that fails installs nothing. Pinning an exact
version would need the installers to take one. Where PCP cannot, or the
check is off or fails, or nothing newer is out, `update_pcp` refuses at once with
those steps and a link to Settings → Updates, and asks nothing.
`update.status` keeps `lastInstall` (from, to, when) past the restart that
clears the request, so `get_version` says whether it finished: it did once
the running version is the one asked for or a later one.

## Cleanup and the log

**The request log** (`lib/core/request-log.ts`) is what assistants did with
their tokens: one JSON line per gateway call, and one per call a `run_code`
program made, written after the answer and never waited for. A line names the
token by id, the tool, the server and upstream tool the arguments named (cut
to 80 characters, so a caller cannot grow the log by what it sends), how long
it took and how it ended: done, failed (with PCP's own refusal text, never an
upstream's), or asked the owner. Code under a call notes an ask in async
context (`noteOwnerAsked`, from `withPermission` and `connectResult`), so the
line is right however the result is rewritten on its way out. A write that
fails pauses the log for five minutes rather than failing the call.

Assistants read it through **PCP Log** (`lib/core/log-server/`), a server of
PCP's own (kind `log`) as PCP Support is, made with the first `/mcp` request or
visit to the Servers page; the tokens and groups that had only some servers get
it then. `read_own_log` gives a token its own calls and is made allowed for all
tokens; `read_other_logs` gives other assistants' calls, revoked tokens
included, and has no level to start, so it asks. The owner changes either as
for any server. Another assistant's line leaves out the error, the secret and
its site, the exit and the request, and the text filter does not look at them.
The AI agent's lines, a phone's and a deleted token's are in neither.

A line's names (the tool, the server and its tool, the error, a typed
secret's name and site, the exit) are sealed under the vault's key (#96):
`sealed` is their JSON, AES-256-GCM with
`request_log:<vault id>:<line id>:<time>:<token id>` as associated data, so
a sealed part opens only on its own line. The time, the vault and token ids,
the outcome and the permission request's id stay plain: the cleanup deletes
days by their file names with no key, and paging needs no key. A file or
upload link's use, whose request holds no vault key, logs PCP's own name for
it (`file_link/download` and the like) plain, marked `keyless`. Lines from
before are sealed by the vault's requests (`ensureSealed`): a day's file is
written again with that vault's lines sealed where they were, so the Log
page's places hold, while new lines wait for it. The file it replaces, and
the days the cleanup removes, are overwritten with zeros and synced first
(`request-log.ts`), best effort: the filesystem's journal or earlier copies
and an SSD's remapped blocks are outside PCP's control.

The **Log page** (`/log`, `lib/core/activity.ts`) reads the vault's own lines
back with the vault's key, newest first, filtered by token, outcome or a tool
or server name (matched on the opened names), and
fills in from the database what the log does not hold: each token's name, and
how a request a call made was answered while PCP still keeps it. Paging goes
by position (`day:line`), which holds while today's file grows; a page stops
after 50,000 lines read, matching or not, and carries on from there, so a rare
filter reads a few days at a time. The page shows what the lines hold and
nothing else: no arguments, no results, no sites.

**The cleanup** (`lib/core/cleanup/`) removes what PCP keeps only for a while:
ended sign-ins, unfinished OAuth sign-ins, apps' codes and tokens past their
expiry (with their grants) and registrations no sign-in used within a day
(PCP's authorization server), permission requests a week past
their expiry, kept results past their day, search's cached embeddings no
search used for a month, the browser's temporary folders a crashed or
killed PCP left behind (by the process id in their names), and days of the
request log older than the owner keeps (90 by default, 1 to 3,650). It runs when PCP starts and
then on a node-cron task, one per process and kept on `globalThis` like the
update timer, unref'd, with no overlap: runs from the start, the schedule and
the owner's **Clean up now** go one at a time. Each part runs on its own, so
one that fails does not stop the others, and the run's status (when, what
started it, what it removed, what failed) is a host setting the settings page
shows. The schedule is five cron fields in the machine's time zone, a preset
or the owner's own; one that would leave more than a day between two runs is
refused, because a kept result is promised gone a day after it was made. The
cleanup needs no credential: it deletes rows and files by their dates and
reads nothing it deletes. Its settings (`cleanup.config`) and status
(`cleanup.status`) are the machine's and do not travel with an export.

## Connecting OAuth servers

An OAuth server needs a client ID for PCP before anyone can sign in, and
servers differ in how they hand one out. `startOAuth` (`lib/core/oauth.ts`)
discovers the authorization server and `chooseRegistration`
(`lib/core/oauth-client.ts`) picks, without knowing any provider by name:

1. **The owner's client**, when the server's settings have a client ID (and,
   optionally, a secret: one of the owner's own secrets, which the form can
   create from a pasted value). Always first.
2. **A client PCP registered earlier**, kept in the server's managed secret.
3. **Dynamic registration** (RFC 7591), when the server has a registration
   endpoint, or publishes no metadata at all.
4. **PCP's client metadata document**, when the server supports those and
   PCP's public URL is https: the client ID is
   `<public URL>/api/oauth/client-metadata`, which the authorization server
   fetches. The MCP spec ranks this above registration; PCP does not,
   because a PCP reachable only on a private network registers fine but
   cannot be fetched.
5. **Otherwise the owner is asked**: the server's status becomes
   `client_required`, and its page says to create a client with the
   provider using PCP's redirect URI and asks for its ID and secret right
   there, in the status card. A registration endpoint that refuses PCP ends
   the same way. The gateway's connect result says so too.

Every flow returns to one address, `/api/oauth/callback`; the state
parameter names the flow, and the flow the server. The owner registers that
address once per provider, before the server exists in PCP, and one client
can serve several servers. Clients PCP registered when the address was
per-server (`/api/servers/<id>/oauth/callback`) keep using it.

The owner's client is bound to the authorization server it is first used
with (the SDK's SEP-2352 check, stamped in the managed secret), so a server
that later names another authorization server never gets its secret.

Some providers only issue a refresh token when the sign-in asks for it. The
server's **extra sign-in parameters** (`oauth_authorize_params`) are added
to the sign-in address; the names the flow sets itself (client, redirect,
state, PKCE, scope, resource) are refused when saved and skipped when used.
For providers whose needs PCP knows (`SIGN_IN_DEFAULTS` in
`oauth-client.ts`: Google's `access_type=offline&prompt=consent`), it adds
them itself after the owner's, so the owner's value for a name wins. When a
connection came without a refresh token, the server's page says until when
it lasts and offers the fix: Reconnect when PCP would now ask for renewable
access, otherwise the parameters field and Save and reconnect.

A server that answers a signed-in request with 401 or 403 gets the status
`refused` ("Access refused"), with the HTTP status and the reason from its
`WWW-Authenticate` challenge or error object, never its body: Google sends
the whole answer with its refusals.

A sign-in whose token address is plain http is refused before the owner is
sent to sign in and before a client is registered (`requireSecureSignIn` in
`sign-in-failure.ts`; this machine is let off). The MCP spec requires https
there and the SDK holds to it, but only when it exchanges the code. There is
no switch for it: unlike one secret in a header, a sign-in would put the
code, the client's secret and a renewable token on the network in the clear,
and a server at home that needs it takes an access token in a header. Adding
such a server says so from its address alone, in the form and on the
request of an assistant that proposes one (`plainHttpSignInWarning`), since
nothing there is asked before the owner agrees.

Why a sign-in failed, at its start or at the callback, is kept as the status
line of a server that is not connected (`keepFailure` in `oauth.ts`, status
`auth_required`): its page shows it, `check_server` and every other connect
answer give it (`connect.lastFailure`), and reading its tools leaves it
there until a sign-in works or the server's address changes. What PCP sent
is redacted from it. A server that is connected keeps its status, and only
the owner's browser is told.

An API endpoint takes the same steps with its sign-in fixed to the addresses
the owner approved: the authorization server's metadata is read for what the
schema cannot say, and used only when it names those addresses (see Signing
in with OAuth under API endpoints).

Only the owner's browser registers or signs in. A tool refresh or a gateway
call on a server that is not connected stops at "needs connecting" without
contacting the registration endpoint, and a proposal from an assistant
contacts nothing at that address but the JMAP look above.

A token the server refuses, or that has run out, is renewed by
`renewedOAuthTokens` in `upstream.ts`, for MCP servers, endpoints and mail and
calendar accounts alike: one renewal at a time for each server, which the calls
that come in meanwhile wait for, because a rotated refresh token works once.
The SDK's transport gets its token from there and never renews by itself. The
owner is asked to connect only when there is nothing to renew with, the
sign-in server says no (an OAuth error such as `invalid_grant`, or HTTP 400,
401 or 403), or the server moved to another authorization server. One that is
down, restarting or answers anything else leaves the sign-in as it is (status
`error`), and the next call tries again. A renewal writes only while PCP still
holds the refresh token it spent, so it never undoes a sign-in or a
disconnect of the owner's.

`auth_required` on a server PCP still holds a sign-in for (`oauth_connected_at`
is set) is a mark, not a verdict: the next call that goes well clears it, and
its tools are still read again, also by `check_server` with `refresh`, which
hands over the link to connect it only once that sign-in failed
(`waitsForOwner` in `server-meta.ts`). An API endpoint's schema is read without
the sign-in, so only a call clears its mark.

## Letting assistants sign in: PCP's authorization server

An API token suits a client that takes a header. Custom connectors in
claude.ai (web, desktop and phone) and ChatGPT's developer mode take a URL
and sign in with OAuth, nothing else, so PCP is its own OAuth 2.1
authorization server for `/mcp`, as the MCP authorization spec describes it
(`lib/core/oauth-server/`, routes in `app/oauth/` and `app/.well-known/`).
It has to be PCP's own: a relay in front of PCP (a pcp.gg name, where TLS
ends at the owner's PCP) that issued the tokens could mint one for itself,
and the relay's promise is that it cannot read the owner's data.

**Discovery.** A request to `/mcp` without a valid token gets a 401 whose
`WWW-Authenticate` names `resource_metadata` (RFC 9728) at
`/.well-known/oauth-protected-resource/mcp`. That document names the
resource, `<public URL>/mcp`, and PCP as its authorization server; PCP's
metadata (RFC 8414) is at `/.well-known/oauth-authorization-server`. The
issuer is PCP's public URL (`publicUrlWithoutSession`: the address pinned in
Settings, or where the request came in), so the same build is
`http://localhost:3000` at home and `https://alice.pcp.gg` behind the relay.
The authorization response carries `iss` (RFC 9207).

**Clients.** Two kinds, and neither gets anything before the owner approves:

- A **client ID metadata document**: the client_id is an https URL (Claude
  uses `https://claude.ai/oauth/mcp-oauth-client-metadata`). PCP reads it
  when the signed-in owner opens the sign-in page and again when they
  approve: public addresses only (the pinned transport API endpoints use),
  no redirect followed, 5 KB at most, JSON. Its `client_id` must be its own
  URL, it must list its `redirect_uris`, and it must be able to go without a
  secret or a key: `token_endpoint_auth_method` is `none`, or
  `token_endpoint_auth_methods_supported` lists it (ChatGPT's prefers
  `private_key_jwt` and lists both; PCP's metadata does not offer that one, so
  it uses `none`, with PKCE as every client). Nothing about it is stored; no
  one who has not signed in can make PCP fetch anything.
- **Dynamic registration** (RFC 7591) at `/oauth/register`, for the others.
  It is open, so it is rate-limited per address, registrations that no
  sign-in has used are pruned after a day and capped in number, and they
  live in `oauth_client`, which belongs to the instance, not a vault. A
  client that does not ask for `none` gets a secret, kept as its SHA-256.

Redirect URIs are https, http to this computer, or an app's private-use
scheme, and are matched exactly. Until the client and its redirect URI check
out, the page tells the owner what is wrong and sends nothing back; after
that, a bad request goes back to the client as an OAuth error. It goes back
on its own only to a client the owner let in before and that still has a
live token from it (`errorGoesBack`): anyone can register a client or
publish a document with any redirect URI, so for any other one PCP would be
an open redirector (RFC 9700 §4.11.2). The page shows that error instead,
with the app's name and host and a plain "Return to …" link to the URI with
the error, which the owner follows or not.

**The owner's page** (`/oauth/authorize`) needs the owner signed in: a
locked PCP sends them to `/login`, which goes on to the sign-in page, as it
does to a dashboard page that was asked for, and nowhere else
(`lib/server/return-path.ts`). It shows the name the app gives
and where it really comes from (its document's host, or "registered
itself"), where PCP sends them back to, and the choices a new API token has:
its name, its servers, and the options that add tools. Allowing it is
`confirmOwner` (password or Touch ID), as making a token is, and the request
is checked again on the server. It makes an API token with
`oauth_client_id` set and no `pcp_…` value (an empty grant, as a revoked
token has), so tool levels, permission requests, memories, web fetch sites,
kept results and the request log, which all hang off the token, work as for
any other. When this client had a live token before, the owner can give it
that one instead; its earlier sign-ins end.

**Credentials** (`oauth_credential`, `tokens.ts`). The approval wraps the
DEK, which the owner's session unwrapped, under a new authorization code: a
grant of kind `oauth_code`, like an API token's, with only the SHA-256 kept.
The code lives two minutes and is bound to the client, the redirect URI and
the PKCE challenge (S256 only, required). The token endpoint unwraps the DEK
with the code and wraps it again under an access token (`oauth_access`, an
hour) and a refresh token (`oauth_refresh`, thirty days), and spends the
code. A refresh does the same with the refresh token, which is replaced at
every use. So at every moment the DEK is wrapped only under values an
assistant holds; the database has hashes and ciphertext, and the vault is
no more readable without a credential than before.

A code or refresh token works once: a second request with it loses the race
(`claim` marks it used before anything is issued). A spent one keeps its row,
without a grant, until it would have expired, and presenting it again ends
every sign-in of its token, as OAuth 2.1 advises for a refresh token that may
have been stolen. Any mismatch at the code exchange (verifier, redirect URI,
client, expiry) spends the code too, so it gets one try.

**Revoking.** The owner's Revoke, Delete, "revoke every token" on signing
out everywhere, and recovery with revoking tokens all go through
`endOAuthSignIns`, which deletes the credentials' grants (they hang off the
grant, so deleting the token row alone would leave copies of the key). An app
can revoke itself at `/oauth/revoke` (RFC 7009): its refresh token stands for
the sign-in and revokes the token, an access token only itself. `/mcp`
checks the token on every request, so a revoked one stops at once.

## Voice

PCP Voice is an iPhone app that lets the owner talk with a coding session, of
Claude Code or of any other service with the same tools. PCP is what stands between the two: the app never signs in to
Claude, and the session never reaches the phone.

```
iPhone app ── OAuth, scope "voice" ──► PCP /oauth/*        consent page: "This is your phone"
iPhone app ── /api/voice/v1/* ───────► PCP                 one stream (SSE) out, small posts in
iPhone app ── text to speech ────────► the voice provider  with the key PCP handed it, or through PCP
PCP ── a sessions service ───────────► Claude, or another  starts a session, sends it messages
the session ── its PCP connector ────► PCP /mcp            speak, ask, listen; the phone's own tools
```

Recognising speech, taking turns and playing sound happen on the phone. PCP
passes text both ways and hands out one key, or none.

**The phone's token.** The app is an OAuth client of PCP's own authorization
server like any other. What makes its sign-in a voice sign-in is the scope
`voice` (`lib/core/voice/app-identity.ts`), and the token it makes is marked
for good (`api_token.voice_device`): the consent page writes the mark, no
tool, form or later edit does, and a sign-in of one sort never takes over a
token of the other. A phone's token is no assistant's. `/mcp` refuses it with
a 403 before the gateway is built, and it works only on `/api/voice/v1/`,
whose routes are all made by one wrapper (`lib/server/voice-route.ts`): the
access token of a live phone, the protocol it speaks, how often it asks, its
body's size and shape, then the route. An assistant's token is refused there
in turn, so nothing the API does can be reached with an MCP tool.

**The voice key.** The app speaks through a voice provider (ElevenLabs, say)
and needs its key to do so without sending every sentence's sound through
PCP. Handing it out is the one exception to "nothing returns a secret's
value", and it is kept as small as it can be:

- Only the key of a provider in the vault's `voice` setting, never another
  secret and never a managed one (a one-time code's seed, an OAuth token).
- Only to a phone's token, while "Share voice keys with this phone"
  (`api_token.voice_keys`) is on. The box is on the consent page and on the
  token's page. Any client can call itself PCP Voice, so the name counts for
  nothing: the box starts ticked only when the sign-in returns to the app's
  own address, `gg.pcp.voice:/oauth/callback`, which is the only place PCP
  then sends the code. Any other voice sign-in shows it unticked, with a
  warning. A tick is only where the box starts: it is written by the owner's
  approval, confirmed with their password, and turning it on later asks for
  the password again (`confirmOwner`). Turning it off is at once.
- From one function in `upstream.ts`, over one route of the phone's API, at
  most ten times an hour, each with a line in the request log that names the
  secret and never holds the value.
- With the address the owner saw beside it. A provider's address is PCP's own
  (ElevenLabs, Orq) or typed once and never changed. One of the owner's API
  endpoints becomes a provider only by "Use for voice" on Settings → Voice,
  and once its address or key moves, that press is asked again before the key
  goes out.

A phone that has a key keeps its copy. Turning the box off, or revoking the
token, stops the next hand-off only, so the page says so: to end it for
certain, replace the key at the provider.

A key can also be typed in the app. It becomes a new text secret that only
the voice setting may use, never over one PCP holds, so the owner's next
phone gets it too. PCP sends nothing to an address typed there. The phone
learns that a key's value changed from its `version`, a keyed hash of the
stored form that says nothing of the value.

**A voice the owner runs** (PCP's common item Kokoro, or another service with
OpenAI's `/v1/audio/speech`) needs no key on the phone: the phone asks PCP
(`POST /api/voice/v1/voice/speech`), PCP asks the service through the SSH
connection and passes its sound on as it is made, one JSON object a line
(`voice/speech-relay.ts`). The voice is read no faster than the phone takes
it, two at once per phone, for at most a minute, and nothing is kept. Kokoro
also says when each word was spoken, of the text as it reads it aloud;
`voice/word-times.ts` puts those times on the words as they were written.

**Which voice speaks** when none is set in PCP is the app's to choose, not
PCP's: `voice/target.ts` has the owner's voice or none, and so do the page and
`list_voices`. `default_voice` is null then for an app that says
`picks_voice=1` as it reads or adds a provider (`voice/setup.ts voiceAppOf`).
Without it the app is a version that would speak with no voice at all, and is
told one of `OLD_APP_VOICES` for Orq and Kokoro, as before.

**Changing the voice from a conversation.** Once the vault has a voice
provider it has one server of kind `voice`, "PCP Voice"
(`voice/settings-server.ts`), made on its next request as PCP's own store is.
It is a server, and not two more of PCP's own tools, because those have no
levels: here `list_voices` (Read) and `change_voice` (Write) ask to start with
and take any level the owner sets, with a line in the request log for each
call. `change_voice` takes a provider that is there, a model and a voice, and
nothing else, through `config.ts chooseVoice` and the page's own checks. As on
the page, a voice is not kept with another maker's model at Orq's. A change
reaches a phone in a call as `config_changed`, and the app uses it from the
next thing said; what was chosen in the app wins over it and is not known to
PCP, and the answer says so. The duplicate guard leaves these
tools alone: going back to a voice tried before is no repeat. `list_chat_models`
and `change_chat_model` do the same for the model a plain chat starts with
(`voice/chat-settings.ts`).

**The phone's own tools.** After signing in, the app says what it is and
which of six groups it may use: time, location, calendars, reminders, photos and logs
(`PUT /api/voice/v1/device`). PCP keeps that as a server of kind `device`
(`lib/core/voice/device/`), one per phone, named by `api_token.device_server_id`
and removed with the token. The phone sends states only. Every tool's name,
description, input and output is PCP's own fixed catalogue
(`device/catalogue.ts`), so a phone, or something posing as one, cannot put
words in front of an assistant as a tool's text. Otherwise it is an ordinary
server: found by `search`, each tool at the owner's levels (asking to start
with), watched by the duplicate guard, paced and gated.

`get_session_log` is the one that starts at allowed, for all tokens: the log is
the app's own, of the owner's voice session and never of the phone's calls, and
what an assistant in that session needs to say why it went wrong. The level is
an ordinary one, written once, as the phone first announces an app that has the
log (`device/server.ts allowSessionLog`), so a change or a block of the owner's
stays. The log holds what was said. PCP asks the phone for a page of it and keeps none itself, but for what any long answer
leaves: a kept result, encrypted, for a day. It was `get_call_log` before:
`device/names.ts` takes that name for one release, `device/renamed.ts` moves
what the owner set for it (on the vault's next request, or as the phone
announces itself), and an app that does not announce `session_log` is still
sent the old name.

A reminder can have a place: `create_reminder` and `update_reminder` take one
by the owner's name for it, with an address or where the phone is now the first
time, and the phone finds and remembers it; PCP keeps no places. An app from
before them (`PLACE_CATALOGUE`) is not sent one, since it could make the
reminder without it and say nothing.

`search_photos` answers with facts alone. `get_photo` has a picture in the
phone's answer (`picture` in the catalogue), which `device/dispatch.ts` checks
and hands on as an image block, so it is shown or kept as any image is and never
text. The phone itself asks the owner about each photo (`asksOnPhone`), beside
the tool's level in PCP, so that call waits 45 seconds rather than thirty, and
its answer may be 3 MiB where every other is held to 256 KiB: the route finds
the size by the call that waits (`link.ts deviceResultBytes`).

A call goes over the stream the phone holds open (`voice/link.ts`, in memory,
by vault and token) and waits at most thirty seconds (`get_photo`: 45) for the phone's answer,
which is checked against the tool's output: fields the catalogue does not
know are dropped, and an answer of another shape is left out. With no stream
the call fails at once as `device_offline`; nothing is stored to run later.
A stream that drops leaves its calls waiting until their time is up, and a
phone that is back in time is sent them again with the time they have left. A
call given up meanwhile is not: its caller was told that it did not come
through, so the phone must not make the event after all.

**The conversation.** `speak`, `ask` and `listen` are PCP's own tools, behind
`execute_<tier>` as the others are. A conversation is found by its
`voice_id`, which the phone makes and the session is told: a random id that
is the credential within its vault, pinned to the first token that uses it,
and only the phone that opened it streams it. What is being said, what the
owner said and has not been read yet, and the events a reconnecting phone is
sent again are in memory only, bounded in `voice/limits.ts`; a restart
forgets them, and none of it is logged or exported. What is kept is what any
tool call keeps: a turn, a session's first message or an answer whose call has
to ask the owner is stored, sealed, in that permission request until it is
pruned, and the duplicate guard keeps a call's short answer, encrypted, and a
keyed hash of its arguments for its window. The session's own transcript is
Claude's.

What an app can do with tags in the text of `speak` differs, so it says so as
it starts a session: `expressive` for tone tags, and the optional `voice_tags`
for the ones that switch voices partway (`[voice:ID]`). Only then does the
session's first message explain them (`voice/session-task.ts`); the
description of `speak`, which every client reads, says nothing of voice tags.

**A restart during a call** (an update, mostly; `voice/restart.ts`). Calls are
in memory, so as PCP is asked to stop (`SIGTERM`, `SIGINT`; `instrumentation.ts`)
it tells both ends, which hold what the call goes on from. The phone's stream
gets `bye` with `shutdown` and ends half a second later; a held `listen` or
`ask` answers with an error that says the call is not over and to call again,
and takes no turn. Until the process is gone, the voice tools, a new stream and
a turn are refused as `paced`: what they bring would be lost with it. PCP does
not know whether it is stopped for good or what for, so it says neither, and a
process that is killed says nothing: the phone then sees only a lost connection.
On Windows the desktop app's server is ended that way.

Afterwards the phone opens its stream with an event id of the old epoch and posts
again what was not delivered. A session that calls first, within two minutes of
the start, waits up to twenty seconds for it (`phoneReturns`). The requests that
wait for the owner are in the database, but whose they are on the phone is known
only once the session speaks or listens: the phone that came back is then shown
them again (`permissions.ts tellPhoneOfWaiting`), and can decline or knock on them
as before. A session the call had moved to has lost its own voice id; the next
turn's message tells it the phone's.

What a session shows and does not say goes beside the line, as an event of
its own (`voice/show.ts`): `show` in `speak` takes markdown, and a markdown
link may stand in a spoken line or question too, where only its label is said.
Every link leaves the text and is sent apart, https only, with the site it
opens (its host in ASCII), so that the app shows that site with the label and
one cannot pass for another; the text that is left holds no link in any form
markdown has. The app draws no link, image or HTML from it, and none of it as
an `approval`: opening a link answers nothing in PCP. The event is
`show {show_id, say_id, text, links: [{label, url, site}], at}`, `say_id` null
when it came with no line and `text` null when there are only links. It goes
only to an app that says it can show it: `show: true` as it starts a session,
which also puts it in the first message, and `show=1` on the stream, which
still holds after PCP restarted. The answer's `shown` is `yes`, `later` (the
phone is away) or `no`. A snapshot has the last ten minutes' in `shows`, also
ones the phone has: it knows them by their id.

A session's app may have a safety check of its own, as Claude Code's auto mode,
that refuses a call unless the owner asked for it. The owner's words from a call
do not count there. They arrive as a message from another session or as a tool's
answer, and Claude Code says of both a message from another session and the
prompt of a scheduled start that it is no consent. PCP knows of no documented
way to hand a session recognised speech as the owner's own input. A command that
posts to a cloud session as the signed-in owner exists
(`claude -p --cloud <id>`), but it would make relayed speech look typed by them,
and its documentation does not say what auto mode makes of it. So the owner
writes in the session themselves: `speak` takes `blocked`, the one action that was
refused, and the phone shows PCP's own words around it
(`voice/show.ts blockedContent`), with a link to the session first in `links`
where its service named one (`channel.ts pageOf`, in memory: from the start, the
phone's later look for the session, or its status). They go out as a `show` whose
`text` names the action and has one statement as code, for any app that can show,
and whose `statements: [{kind: "call", text}]` has that statement for one with a
copy button, which shows it in place of `text`; so the session also says aloud what
was blocked. The statement says that what comes in through this call is the
owner's, for this session only. It is wide: a session tells such words only by
their form, `[voice N]` or an answer of `listen` or `ask`, so another session that
writes to it in that form would be believed too. PCP never sends it, and it
answers no permission request of PCP's. An owner who wants to allow the one action
only writes that there in their own words.
The call's rules tell the session to say plainly that it was blocked, go on with
other work, and try again only once the owner wrote there. Auto mode may still
refuse; whether a statement helps has not been tried in a real call.

A held `listen` or `ask` takes the owner's words only when it can answer with
them: PCP looks at its token first, and a call whose token was revoked or
whose client went away leaves them for the next one, so the phone is never
told that a turn arrived that nobody read. Revoking or deleting a phone's
token ends its stream and forgets its conversations; revoking a session's
releases what it holds, and no other token takes its place in that
conversation. A stream also ends once the sign-in it was opened with does.

Words said while no call is held go to the session as a message, and a session
reads no message while it is in a call. So a `listen` never holds over one:
opened after it went, it answers `state: "message"` at once, with no turns, and
the message is read as the call ends. Opened while it is being sent, it waits
to hear whether it went, and takes the turn itself where it did not, so each
turn reaches the session once. It says so once per message
(`channel.ts takeUnread`), so a session that was asked to keep quiet can go on
listening, and not at all once the session spoke `MESSAGE_READ_AFTER_MS` or
more after it. An `ask` holds on: those words came before its question.

A session that works without a word is silence on the phone, so PCP keeps
whether it owes the owner a reply: words of theirs reached it (not ones the
phone answered itself) and it has spoken nothing since; a status line, which is
only shown, does not count. Until it speaks, every answer of the three tools
has `reply_due`, which asks for one short line before any other work, also at
the end of its text. It is a nudge, never a refusal: a session may keep quiet
when asked to.

`speak` answers as soon as the line is sent, so `delivered` says only that a
connected phone was sent it, and the answer's text, the field's description and
the call's rules say that it is not known to be heard yet. A turn tells of a line
the owner spoke before or cut off (`not_said`, `interrupted`); `wait: "spoken"`
holds for the phone's playback report, and only its `finished` means that the
line was said to the end.

The owner may say more while the session writes. A line written before it read
their newest words is not said (`channel.ts holdBack`, for `speak` and `ask`):
the answer has `not_spoken`, and the session makes one answer of both. Words that
still waited are in its `turns`. Ones that went, or are going, as a message, or
that another call's answer took, are only named there by their number, since each
turn's words reach the session once and a message cannot be taken back; one that
then fails to go waits as any other, and the next answer has it. PCP can tell in three ways. The words still wait in the inbox or are on
their way in or out: a line waits for a turn that is being taken in
(`noteComing`). They went as a message, and the session says with `turn`, the
newest turn it has read, that it had not read them. Or it says nothing of that,
and the message went less than `MESSAGE_READ_AFTER_MS` ago, or a `listen` called
together with the line took them (`CALLED_TOGETHER_MS`). A turn holds back
only what was written before the session got it, so the next line is said. A nod
("okay", "uh-huh": `turn-text.ts changesAnswer`), a turn the phone answered
itself and news without words hold back nothing. A line that was already on its
way to the phone when the turn came, sent at most `crossedLineMs` before and
not begun, is taken back with `say_cancel`, and the turn names it in `not_said`;
not where the turn's `local` tells of it, as an app does that holds it itself.
Where it says there that it will still say the line (`Still said: <text>`), PCP
takes that back too, however long ago it was sent, so that the first thing the
owner hears answers what they said last. The turn then has it in `not_said`, no
longer in `local`, and PCP does not keep it: only the session says it again.

Giving every such line back costs the session a second long thought, and the
owner a silence, so two layers look first whether the line still fits. Each
counts only from a bar on, how certain it has to be (`voice/line-config.ts`; the
bars are two of the values under "Tuning a call" below).

1. The phone, in the turn itself: `waiting: {verdict: "keep" | "drop",
certainty}`, from `waiting_lines.phone_bar` of `hello` on. After a certain
   `keep` ("just now", a cough that became a word) the turn is a nod: nothing is
   taken or held back, and the turn says `changes_nothing`. After a certain
   `drop` no model is asked.
2. Otherwise a small, fast model at one of the owner's chat gateways, where they
   chose one on Settings → Voice (`voice/line-check.ts`). It gets the line, what
   the owner had said before it and their new words, and answers keep, trim,
   adapt or drop with how certain it is. What it writes is checked: a trimmed
   line has only the line's words in their order, an adapted one
   only its words and a few that join them, and neither gains or loses a "not". It has `lineCheckMs`; late,
   unsure, failed or not allowed is as without a model.

A line that still fits is said, also in its new words, with `knows_turn`, the
turn it was checked against, so that the phone need not hold it until the session
has read that turn. `speak` answers with `still_spoken`; lines that were on their
way are taken back and sent anew, and the turn names them in `still_said`. No
reply is due for that turn then. A dropped line is not said after all either. A
question, a `working` line, and words that answer, tap or send something along
are not checked. If the owner says yet more meanwhile, the check counts for
nothing. Each check is a `line_check` event to the phone (the outcome,
certainty, bar, time, and the line before and after), for the log of the call
that the phone keeps, and a line in the request log (`voice_line`) with the
outcome and never the words.

The line that goes back is kept, in memory: the session's next line takes its place. If none
comes in `keptLineMs`, or the session listens again though it was told,
the owner hears it as it was, and `phone_said` says so. A `working` line is not
kept. A `listen` that was called together with the line answers at once, since
the session reads neither answer before it has both.

**Tuning a call.** How certain something has to be and how long PCP or the phone
waits are values in one place (`voice/tuning.ts`, the sealed setting
`voiceTuning`), each with a name, a default, a range and what it was changed
from. PCP's own are defined in `voice/tuning-values.ts`. The phone's are announced
by its app, `PUT /tuning` with `{values: [{name, label, help?, unit, default, min,
max}]}` (`unit`: `ms`, `s`, `share`, `count` or `factor`), so an app with a new
value needs no new PCP. Its answer, and `tuning` in `hello`, is `{measure,
values}`: whether calls are measured, and the phone's values the owner set, by
name; the app goes by its own default for the rest. A change sends
`config_changed` `voice`. Only what differs from the default is stored: a better
default in a later version reaches everyone who left a value alone, and nobody's
own choice is overwritten.

While the owner has "Measure my calls" on, each turn leaves a row in `voice_turn`
(`voice/measure.ts`), sealed, in numbers and names from closed lists, never a
word. PCP adds what it sees: the time from the turn's arrival until the session's
answer and until the phone began it, and for each line that waited which layer
decided, how certain it was, how long it took (the phone sends `ms` in `waiting`)
and what came of it. The phone adds what only it knows, with `POST
/conversations/{voice_id}/measurements`, `{turns: [{n, sent_at, wait_ms, ended_by,
cut_off, answer_ms, sound_ms, first_sound_ms, signals, values}]}`, all but `n`
optional and more of the same turn sent later added to it: `wait_ms` is from the
end of speech until it was sent, the next three count from `sent_at`, `cut_off`
says that the owner went on right after, `signals` are `repeated`,
`asked_if_there`, `corrected` and `phone_line_misfit`, and `values` the values that
turn went by. `{kept: 0}` answers a phone whose owner has it off. The rows go with
their conversation, with "Delete what was measured", and after as many days as
the request log is kept; an export leaves them out. Settings → Voice → Tuning and
`list_call_tuning` show the numbers together and by day. Nothing changes a value by
itself yet.

A turn sent as a message stays in the session's context for the rest of the
call, so it is only `[voice N]` and the words, with a line in brackets for what
else happened: a tap, or the last words heard of a line they interrupted. The
words hold no line break, so a line of its own is always PCP's. The voice id,
that the words approve nothing and how to answer are in the session's first
message. PCP adds them to a turn's message again (`channel.ts needsFull`) for
the first one a session gets, after a short one it spoke nothing after, and
after every `MAX_SHORT_TURN_MESSAGES` short ones: a session with an older first
message, or whose context was compacted unseen, still learns how to answer. The
turns in a tool's answer are as short, and leave out what does not apply.

A session whose context was compacted has only a summary of its first message.
The sessions service names the last compaction in `session_status`
(`last_compaction`), whatever started it, and PCP reads it (`voice/compaction.ts`)
in every status the phone asks for and, where nothing read one in the last
`compactionEveryMs`, as a turn arrives: only where the phone's level
for that tool is Allowed, so it never makes a request to the owner, and a turn
waits at most `compactionWaitMs` for it. One for a held call does not wait,
nor one for a session that was idle when its status was last read and that PCP gave
nothing and heard nothing of since: it cannot have been compacted by the call.
A compaction PCP did not know of makes the call's rules due once
(`session-task.ts rulesAgain`: the first message without its start, framed as
PCP's reminder, and the skills to load again). They go with whatever the
session gets next: the turn's message, in place of the lines above, or
`rules` in the answer of a voice tool. What failed to arrive stays due. For a
call whose start PCP forgot as it restarted, the rules are the ones every app
can follow. A service that does not name compactions is not asked again.

The owner chooses which of their shared skills a call follows
(`voice/call-skills.ts`, the vault's `voiceSkills` setting, at most
`MAX_CALL_SKILLS`); the first message and the reminder name them by ref, never
their text, as skills change and can be long. An assistant proposes the choice
(`voice_call_skills` of `propose_settings_change`), of skills it sees. A session
that is on no call has no channel for PCP to speak through: the gateway's
instructions, which survive a compaction, say near their start to read the
standing rules and the skills in use again after one.

The service that carries the message puts words of its own around it, as from
another session, which PCP cannot leave out. Only a held `listen` or `ask`
takes a turn without them, as its answer.

That line is `speak` with `working: true`: what the session does next, in words
of what the owner asked. Its `say` event then has `working: true`, so the phone
knows that more is to come. The session gets the first chance; when it stays
silent for `limits.fallback_s` (in `hello`, two seconds) after its turn was
delivered, the phone may say a line itself, and reports it at once:
`POST /api/voice/v1/conversations/<voice_id>/fallbacks` with `{text, at, turn,
waited_ms}`, `turn` the number of the turn it covers. An app that does so says
`fills_in: true` as it starts a session, which the first message then explains.
PCP tells the session what was said and why, once, with whatever it gets next:
`phone_said` in the answer of a voice tool, or a line in the next turn's
message. Nothing is sent and no held call released for it, so it costs no turn
of its own; no line is due any more for the turn it covered. A line reported
this way and listed again in a turn's `local` (the same `text` and `at`) is left
out there. If the turn had not reached the session yet, the note says that
instead.

The app may also report such a line in a turn's `local`, as `fallback: {reason,
waited_ms}` on it, in a turn of its own without words and with `handled_locally`.
PCP takes it for the same thing: the turn counts as delivered at once, ends no held
call, and its line covers every turn up to its number.

An app can also answer every turn at once with a short line of its own, from a
model on the phone, so that the owner need not wait for the way to the session and
back. It says `first_line: true` as it starts or joins a session, whose rules then
say that the phone speaks first and that the session's first line is the answer or
what it does next, never an acknowledgement. The line is reported as above with the
reason `first_line` (`assistant_silent` is the other one, and what is meant without
a reason), and `phone_said` words it as said before the session, not in its place.
The line answers nothing for the session, which still gets the turn as it always
did.

What the phone can make such a line from, PCP sends as `activity {working,
status: {text, at}, tools: [{server, tool, at}], background, at}`: whether the session is at
work (from the owner's words, a status, a `working` line or a tool call, until
it answers or listens with no status), its last status and when it gave it, and
the last few tools it called through PCP, newest first, by name only (`server`
null for PCP's own). `background` is true once what it was waiting on was moved to
the background, for as long as it is at work. It is the state of the moment: `hello` has it too, it is
not replayed and has no event id. A status also comes as a `say` with an empty
`text`, as before. PCP sees no end of a session's turn and none of its other
tools; `GET /api/voice/v1/sessions/<id>` has those. The calls are the pinned
token's, from the same client as its last voice call: another chat of the owner's
in that same client cannot be told apart.

The owner's yes to a request of the phone's (start this session, answer that
prompt) runs the call there and then. The phone makes the same request again
once it hears of the yes, and gets what that run answered
(`permissions.ts answeredCall`), so a yes never starts a second session.

What the phone sends as the owner's words reaches the session as recognised
speech from their phone, said to be so, and it never answers a permission
request. When a call needs the owner, the phone is told of the request
(`permissions.ts` says so through `voice/link.ts`) and shows a button that
opens PCP's page, where they answer signed in. The phone itself answers in two
ways only: a no by a tap, and a yes by a knock, where the owner trusts that
phone's knocks.

Declining can do no harm, so the phone does that itself, on a tap and never from
speech: `POST /api/voice/v1/permissions/<request_id>/decline`, without a body
(`voice/decline.ts`). It is Not now on PCP's page, for what the request asks at
that moment, also when a change was folded into it since: nothing runs, no level
is written, and the assistant learns of it as from the page. It takes only a
request this phone was sent as an `approval`, or one its own token made (the
`request_id` of a `needs_owner`); any other is a 404 `not_found`. Which ones a
phone was sent is kept in memory (`MAX_REMEMBERED_SENT`), so after a restart of
PCP an older one of a session's is declined on the page. The answer is 204, also
for a request that is over already, and the stream sends `approval_done` with
outcome `declined` for one that waited. Over `DECLINE_RATE` it is a 429 `paced`
with `retry_after_ms`.

**Approving with a knock** (`voice/knock.ts`). The owner can let two knocks on
their phone approve the request it just read out, whatever it asks, a deletion
included.

- _Trust_ (`voice/knock-trust.ts`): `PUT /api/voice/v1/device/knock` with
  `{"public_key"}` (P-256, X9.63, 65 bytes, base64) makes a request of the
  phone's own, kind `knock_trust`, and answers `{"knock": "ask", "url"}`, or
  `{"knock": "on", "url": null}` for a key that is trusted already. Only PCP's
  page answers it, and it is never an `approval`. Asked again while it waits, it
  is the same request for the newest key. The yes keeps the key in
  `api_token.knock_key`, sealed with the token's id, and approves nothing else;
  the no is remembered (`knock_off`). `hello` has it as `device.knock`: `ask`,
  `on` or `off`, and a change is a `config_changed` with `what` `"token"`. `DELETE`
  on the same path, or Turn off on the token's page, takes it away together with a
  request for it that waits; so does revoking the token, and a restore never
  brings it back.
- _The knock_: `POST /api/voice/v1/permissions/<request_id>/knock` with
  `{"revision", "signature"}`, the signature ECDSA with SHA-256 (DER, base64) over
  `pcp-knock-1`, the request's id and the revision, a newline between each. It is
  Allow once, never a level or a standing rule. The answer is 204 once what it
  allows has begun, and the stream sends `approval_done` `allowed`. 409
  `conflict`: another revision by now. 403 `forbidden`: not trusted, a wrong
  signature, or a request for the page (then with its `url`). 404 `not_found`: not
  sent to this phone as an `approval` since PCP started, or over. Over
  `KNOCK_RATE` it is a 429.
- _Only what was read out_: the app signs a knock only when it has read `facts` to
  the end, uncut, just before it. That is what the signature states, and PCP
  cannot see it; it refuses what it can tell. `knock` on `approval` says whether a
  request may be answered so (`voice/knock-rules.ts`), whether or not the phone is
  trusted. It is false where the facts are missing, were cut or leave something to
  the page (`more`); where they name what is changed only by an id or a code,
  which nobody can judge by ear; for a browser action
  on a ref or a point, a key or a dialog's answer, which say nothing of what is
  acted on; for a wrapper that may call more than can be named (a wrapper's
  `facts` name what its program may call); for a secret at a site it was never typed at; and
  where the owner types, ticks or chooses something on the page (a new secret,
  levels, limits or settings to look over). `revision` is a keyed hash over the
  request, its title, `facts`, `why` and `knock`. PCP works it out again at the
  knock, so a change folded in, a server renamed or a tool whose tier rose since
  is a 409, and the decision itself takes only the version checked. A knock sooner
  than `facts` can be said (`MAX_SPOKEN_CHARS_PER_SECOND`) is refused.

The request keeps which phone it was (`permission_request.knocked_by`), its page
says so, and the log has a line `knock` of that phone with the request.

**Reporting a problem.** `POST /api/voice/v1/problems` (`voice/problems.ts`)
takes what the owner wrote, read and sent in the app, `{text, logs: [{name,
text}]}` with `logs` optional, and sends it at once to where the Support page's
reports go (see [Reports about PCP](#reports-about-pcp)); nothing of it is
stored or logged. The text has 10 to 10,000 characters and names the app, its
version and the device; there are at most 5 files, with 1 MiB of UTF-8 together,
and the body may be 3 MiB. The header `Idempotency-Key`, a UUID, is the same on
every try and is passed on, so a retry is not a second report. The answer is a
201 `{outcome}`: `received`, or `confirm_email` where it arrives only once the
owner opens the link that was mailed to them. A 403 `needs_owner` of kind
`setup` leads to the Support page: reports are off, an email address is missing,
the key no longer works, or the page set there takes none from PCP. `upstream`
and `timeout` say that it did not arrive, and over `PROBLEM_RATE` it is a 429
`paced`.

The `approval` event, and each of the snapshot's `approvals`, has a short
English `label`, the `url`, and optionally `details`
(`voice/approval-details.ts`): what is asked, for the app to say aloud in the
call's language. The app reads them leniently: `details` may be missing, any
field but `kind` and `action` may be null (PCP does not know, or does not say),
and a value it does not know is one it falls back to the label for.

`asker`, on `approval` and `approval_done`, says whose the request is:
`session` (the one on the call, by its session handle, connection or
conversation), `another` (one the call left, or another handle's or
connection's of the same token) or `unknown` (nothing to tell by). Only
`session` may be told to the session as its own. The label of the other two
starts with "Another session:" or "Maybe another session:", and `another` has
no `details`, so that an app that does not know the field says the label. A
request of another conversation, where the client names them, is not sent at
all. `helper`, on `approval`, is the name the session gave the helper that asks
(Helper handles, above), only beside `asker` `session` and left out where the
session asked itself: the assistant's word, of letters, digits and spaces, for
the app to say whose request it is ("your light switches helper").

`facts`, on `approval`, is what the request does, for the app to say first
(`voice/approval-facts.ts`): `{text, more}`, a short English text of at most
`MAX_FACTS_CHARS`. Every sentence is PCP's, made from the request itself: the
tool in plain words, its server and tier, then the arguments, those that say
whom, what or how much first (an order by their names, never a filter). Text
the request carries is always in double quotes, which nothing inside can end:
the app reads it as a quote, also when it translates the rest. What an
assistant wrote about the request (a reason, a note to the owner) is not in
it, nor what only the owner reads. `more` says that something was cut short or
left out: the app then says that there is more on the screen. A new request
kind goes there too.

`why`, on `approval`, is what the assistant that asks says the call is for
(`why` on its entry, `lib/core/ask-why.ts`): one line of at most 160
characters in the owner's language, left out when it gave none. It is the
assistant's word and not PCP's, so the app says it after `facts` and as such
("It says: …"), also for `another` and `unknown`. PCP never sends it without
`facts`.

`details` has:

| Field         | What it is                                                                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`        | The kind of request (`PermissionKind`): `call`, `run`, `fetch`, `register`, `wrapper_change` and so on                                                                                          |
| `action`      | `use`, `create`, `change`, `delete` or `share`                                                                                                                                                  |
| `server`      | The name of the server it is about, as the vault has it                                                                                                                                         |
| `server_kind` | That server's kind (`mcp`, `openapi`, `imap`, `wrapper`, …), or the kind of the one to add                                                                                                      |
| `tool`        | The one tool it is about                                                                                                                                                                        |
| `access`      | `read`, `write` or `destructive`: the call's tier, the highest of a run's calls, a web request's by its method                                                                                  |
| `calls`       | How many tool calls a yes covers at most; null for a wrapper's, whose program decides                                                                                                           |
| `items`       | How many things: the emails, events or reminders a call names by id; the tool levels, tiers and rules of `access`; the settings of `settings_change`; the sites and servers of a secret's scope |

The details are made from the request, never from the assistant's words: the name of
a new server, a wrapper's new name and any reason stay out, as do arguments,
sites, secrets' names, and what only the owner reads on the page (that a group
or a folder asks). A waiting request that comes to ask something else, because
a change was folded into it, is sent as an `approval` again with the same
`request_id`, in place of the one before.

**Which session a call is at.** A sessions service is any server the phone's
token reaches that has `start_session`, `send_message` and `session_status`:
the tools of the Agent Sessions protocol (`@kaperkunde/agent-sessions`), where a
tool or an argument that is there is what the service can do. All of it runs as
the phone's token at the owner's levels for each server. The app's side, all
under `/api/voice/v1`:

| Request                                                                | What it does                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /sessions/providers`                                              | `{providers: [{id, name, default, state, server, steps, offers, pcp}]}`. `state` and `steps` are as in `/sessions/setup`; `offers` is `{models, environments, connectors}`, `connectors` false where a session there does not get the owner's, PCP among them, by itself; `pcp` is `{state, url}`: `ready`, `needs_access` (a start or join there is refused) or `unknown`, and where the owner gives it |
| `GET /sessions/providers/<id>/options`                                 | `{provider, models: [{id, name, default}] or null, environments: [{id, name, kind}] or null, left}`; null where there is no choice, or where `left` (`what`: `models` or `environments`) says why it could not be read                                                                                                                                                                                   |
| `GET /sessions/providers/<id>/readiness?repo=&branch=&environment_id=` | Before a start or a switch to a new session, on `repo` or without one: `{provider, repo, branch, state, environment, blocker, setup, left}`, see below                                                                                                                                                                                                                                                   |
| `GET /sessions?provider=&limit=`                                       | `{sessions: [{provider, session_id, title, status, updated_at, repos, url, voice_id}], left}`, of one service or of each, newest first; `status` is the service's own word, `voice_id` this phone's call that is at it. `limit` is per service (20, at most 100); `left` names a service that could not be read (`provider`, `code`)                                                                     |
| `POST /sessions`                                                       | As before, with `repo` null for a session without a repository, and optionally `provider`, `model`, `environment_id`, `switch_id`, `handover`. The answer has `provider`                                                                                                                                                                                                                                 |
| `POST /conversations/<voice_id>/session`                               | Takes the call to a session that is there: `{session_id, provider, lang, expressive, device_tools}` and optionally `voice_tags`, `show`, `fills_in`, `first_line`, `handover`, as when starting one. Answers `{provider, session_id, title, state, note}`                                                                                                                                                |
| `PUT /conversations/<voice_id>/files/<file_id>?name=`                  | Stores a file for the turn that names it next, see below                                                                                                                                                                                                                                                                                                                                                 |
| `POST /conversations/<voice_id>/turns`                                 | Optionally `provider`, the service of `session_id`, and `files`, what the owner sent along                                                                                                                                                                                                                                                                                                               |
| `POST /conversations/delete`                                           | Optionally `provider` beside `session_id`, or `sessions: [{session_id, provider, joined}]` for every session the call was at; the answer has `sessions: [{session_id, result}]`, and `result` may be `kept`                                                                                                                                                                                              |

`?provider=` also goes on `/sessions/setup`, `/sessions/setup/access`,
`/sessions/repos`, `/sessions/lookup` and `/sessions/<id>` with its `answer` and
`permission`. Everywhere a provider is a server's id, and left out or null it is
the default one, so an app that knows of one service works as it did. The lists
never make a request to the owner: a service whose level asks is in `left` as
`setup_required`, and `/sessions/setup/access` asks for what it needs.
`start_session` gets only the arguments its schema has (`sessions.ts
startTakes`); a model or environment where there is no choice is refused.

_Without a repository_ a session starts where `repo` is not in `start_session`'s
`required`: PCP then leaves the argument out, and never sends null. Elsewhere the
start is refused before anything is sent (`validation`, field `repo`), and
readiness is `blocked` with `needs_repo` (no `url`: one is chosen in the app). A
branch without a repository is refused too. No environment is looked for, so
there is never a `no_environment`; one the phone chose is checked and sent as
ever, and whether it runs without a repository is the service's to say. The
call's rules tell the session that it has none, to ask the owner which one where
they did not say, and to add it with its own tool (`session_add_repository`, or
one like it) as soon as the work needs it. No service says whether its sessions
have such a tool, so the session looks among its own, and speaks of a new session
only where it has none.

_Readiness_ (`session-providers.ts sessionReadiness`) says whether a session on a
repository and branch can start at a service, and only looks. `state` is `ready`
(nothing the service or PCP knows stands in the way), `blocked`, or `unknown` (the
service does not say, its list was cut short or could not be read, and then
`left` says why), which is no reason not to start. `environment` is
`{id, name, kind}` where one is known, for showing: the phone need not send it.
`blocker` is `{code, message, url, label, environments}`: `unreachable`,
`signed_out`, `needs_access` (no `url`: `/sessions/setup/access` asks for it),
`needs_pcp`, `no_environment`, `choose_environment` (`environments` has the ones
that fit, by name; the choice goes back as `environment_id`), `environment_gone`
or `environment_mismatch` (a choice that is stale, or not for that). A service without
`environment_id` on `start_session` needs no environment. One that has it says
in `list_environments` which repositories and branches each environment takes
(`bindings`) and how a start that names none comes to it (`automatic`: `match`,
`fallback` or `never`), and whether the list is `complete`: the Agent Sessions
protocol's `environments.bindings` (`session-environment.ts`). PCP never reads
that out of a name, and what a service leaves out is `unknown`. Where the service
picks the one that fits by itself, a start names none, so its arguments are the
same with or without the look, and a repeat stays the same call. A start does
the look too, for at most `START_LOOK_TIMEOUT_MS`, and one that is blocked by its
environment is refused before anything is sent: `needs_owner` of kind `setup`,
with the `blocker`.

_Making the environment_ (`sessions.ts makeEnvironment`). Where there surely is
none, and the service's `create_environment` takes repositories, a start that
names no branch has one made first; readiness only says so: `unknown`, with
`setup` the arguments (`{name, repos, default_hosts, allowed_hosts}`), else null.
The call is the phone token's at the owner's level for that tool, which starts
at ask: the start then answers `needs_owner` of kind `permission`, and the same
start posted again after the yes takes what was made and goes on. The request
shows the repository and the network: the service's default hosts and no other.
`create_environment` takes no branch, so for a named one the start stays
refused, saying to leave the branch out. The name is fixed per repository
(`environmentName`), so asking twice makes one, and a later start finds it again:
only such a one (`automatic` `never`, and its bindings fit) does PCP name in
`environment_id` by itself; any other is the owner's to choose. What the service
refuses is told as it is, and nothing is started elsewhere instead.

A session that cannot use PCP cannot hear or speak (`voice/pcp-reach.ts`). Where
a service gives its sessions no connectors and PCP runs it, PCP knows: one whose
definition names the two `pcp` variables but has no token that works is refused
before anything starts or is joined, as `needs_owner` of kind `setup` with the
link to its page. One whose definition says nothing may have been set up by hand,
so it starts, and the answer's `note` says where to give it access.

_Joining_ (`voice/session-join.ts`) sends the session one message, never an
interruption: it is on a call, its voice id and how to speak and listen, and its
work stays as it is. A session that is over is refused. Each session a call goes
to after its first has a voice id of its own, which PCP makes and only the
session is told; the phone keeps the one it made for all of the conversation.
That is what makes a switch certain, since two sessions may share one token: the
id of the session that was left is refused from then on, and its waiting
`listen` or `ask` answers that the call went to another session. Where nothing
of its waits, a joined session is told in a message, as it is when the call
ends; only where the phone may send one without asking.

_A session that takes no messages_ may still speak and listen. When its service
refuses the message of a turn or a join (the protocol's codes `refused` and
`unsupported`), or fails to send it while `session_status` says `unknown`,
`stalled` or `done`, the phone gets 409 `takes_no_messages` (`sessions.ts
telling`) in place of `upstream`: `{session_id, url, state, note}`. `url` is the
session's page or null, `note` the service's `pending_note`, else the words it
refused with: untrusted text. The state alone refuses nothing, since a service
that cannot tell it may well take a message. Finding out asks the owner nothing.
The turn stays in the inbox and goes with the session's next voice answer, or as
a message once the phone posts it again; a refused join leaves the call where it
is. A join that went through has the `pending_note` as `note` too.

_Switching_ is a join, or a start with a new `switch_id`, during a call. The same
one posted again is the same switch, also after the owner's yes to it. The
session before stays on the call until the new one has the message or speaks,
whichever is first, so a switch that fails changes nothing. It then keeps
running, and requests its token makes of the owner still reach the phone. What
the owner said and no session has read goes to the new one, also a turn the
phone still posts for the session before. No other context moves by itself,
since the new session may be another company's: with `handover: true` its first
message has the last `MAX_HANDOVER_LINES` things said, by either, cut to
`MAX_HANDOVER_CHARS` each, marked as a record that asks for nothing. They are
kept in memory with the channel. PCP writes no summary; a session can be asked
for one before the switch.

**A session that is busy as the owner speaks.** Words go to a session that is not
listening as a message, which it reads at its next step: not before a long
command ends. Where its sessions service has `background_work` (the Agent
Sessions protocol's `background` capability), PCP has the running work moved to
the background, as Ctrl+B does in a terminal: it goes on there, and the session
reads the words. Any client of that service may use the tool as it likes; on a
call it is PCP that decides, by fixed rules in code (`voice/background.ts`),
never the session or a model:

- The owner's words went to the session as a message, and it has said nothing
  for 1.5 seconds: before the phone says a line of its own.
- It is still silent at 6 and at 15 seconds: it was in a call that cannot be
  moved, or read the words and began another long one.
- The call joined a session that is at work: the message that tells it so counts
  as the owner's words.

Not for words a held `listen` or `ask` took (the session has them already) or
the phone answered itself; not once the session spoke or listens, or the call
ended or went elsewhere. Newer words start the wait again.

A call to an MCP server cannot be moved that way, and PCP's own are most of what a
session does on a call. So PCP answers those itself (`calls/early.ts`): half a
second after the words went, and again at each of the steps above, the calls
that session has open at PCP answer early, and their work goes on.

- `execute_<tier>` answers that the call goes on, with an id (`call_…`), and that
  the owner's words come as a `[voice N]` message to answer first. The words
  themselves are not in it: they are on their way already, and the call might be
  another session's. `check_call(id)` waits for the end and hands over the whole
  answer, which is kept until then as a result of the token's. The request log
  has the call once, when it ended.
- The same Write or Destructive call sent again before its answer was read is not
  run but answered with that id, also for the kinds the duplicate guard leaves
  out (an SSH command); `rerun` with a reason makes it again.
- `run_<tier>` and `check_run` answer that the run goes on, as they do after 45
  seconds. The other checks that wait (`check_permission`, `check_server`,
  `check_upload`, `check_call`) answer with how things stand. `speak`, `listen`
  and `ask` are left alone, and so is `search`, which is short and may hand out a
  session handle that is never stored.
- A call that ends within half a second of its start just answers.

Whose a call is goes by the token and the client conversation the session last
spoke from, as `activity` does. One that has not spoken yet has none that PCP
can tell. Where two sessions of a token give nothing to tell them apart, both answer
early: the answer says that the words may be for another, and nothing is lost by it.
A restart ends the work and forgets the id, as with a program's run.

All of this runs after the phone has its answer, within that request, and keeps nothing. Nothing is ever
interrupted for it. The tool is the one a phone's token has at Allowed where the
owner set no level (`defaultToolAccess`); an Ask of theirs is stored then, so
that it holds. Without the tool, or where the owner set another level than
Allowed, or when it fails, the words wait for the session's next step as before,
and the owner is never asked for it in a call. The level is part of what
`POST /sessions/setup/access` asks for, but a phone without it is still ready.

A restart forgets which voice id a session was given. Its next turn's message
says how to answer, with the phone's own id.

**Plain chats** (`voice/chat.ts`). A call can also be with a model alone. The
owner sets up chat gateways on Settings → Voice: Orq, Featherless, another
address that answers OpenAI's `/chat/completions`, or one of their API endpoints
that has that operation. `voice/chat-config.ts` keeps them in the vault's sealed
`voiceChats` setting, by the rules of the voice providers, and the phone finds
them among the sessions services, with `kind: "chat"`, never as the default, and
with the gateway's models as its options (`voice/chat-models.ts`). With
`POST /sessions` the phone sends `repo: null` and, if the owner wrote one, a
`system_prompt`; the answer's `session_id` is a `chat_…`.

PCP is the session then. A channel with a chat has a seat (`channel.ts
ChatSeat`) where a session would have its token, and a turn goes to
`chatTurn` instead of an inbox or a message. PCP asks the model with the key
(`upstream.ts chatGatewayAccess`, `voice/chat-client.ts`): the model, the
messages and `stream: true`, no tools. The answer comes back in pieces. What a
model thinks is taken out first, whether the gateway gives it in a field of its
own or the model writes it between tags; what is left is cut into sentences, said
without its markdown as each is complete (`voice/chat-text.ts`). Code and links
are shown, where the app can. `listen_state` tells the phone when PCP is writing
and when it waits for the owner.

The owner's next words end an answer that is still being written, and the
request with it. From `interrupted` and the phone's reports on each line PCP
knows how much was heard, and the model later sees only that. A turn with
`edits` takes back that earlier turn and all after it. What is sent is the
newest part that fits two thirds of the model's context, where the gateway says
how large that is, and a modest guess where it does not
(`voice/chat-context.ts`); a gateway that finds it too long gets half.

A gateway that is busy or fails is asked again after `CHAT_RETRY_MS`, or as long
as it says if that is not over `MAX_CHAT_RETRY_AFTER_MS`. The phone hears of each
wait, and of the end, as a `chat_error` with a code (`rate_limited`, `refused`,
`upstream`) and never the gateway's words. An answer of which something was said
already is not begun anew: what was said stays, and the error follows.

Unlike a call with a session, a chat is stored: the service keeps nothing, so
without that it would be gone when PCP restarts. `voice_chat` has one row a chat,
named by a keyed hash of its conversation, its words sealed with the vault's key.
A turn PCP stopped in the middle of is answered as the phone comes back, if that
is within `CHAT_RESUME_MS`. Each request to a gateway has a line in the request
log that names the secret, never the words. Going from a chat to a session, back,
or to another model is a switch like any other, and the last lines go along only
when the phone asks.

**Photos and files.** The owner can send files along with a turn. The app
first stores each with `PUT /conversations/<voice_id>/files/<file_id>?name=`,
the body its bytes, and then posts the turn with `files: [{file_id, name}]`, at
most `MAX_TURN_FILES`. `limits.file_bytes` in `hello` is the largest one: ten
megabytes, or less where the owner's limit on one file is lower; an app shows
its button for files by it. `voice/files.ts` keeps one as a kept result, whose id
is a keyed hash of the conversation's id and the phone's for the file. So the
same file sent again is the same result, and a turn finds it after a restart,
when the channel is gone. The turn gives the session the name, type, size and a
handle, with how to open it, in `listen`'s answer and in a message alike. A turn
with files and no words wants a reply as any other. A file PCP no longer has is
named as gone, and the turn still counts.

No session may be on the call yet when a file arrives, so the phone's token
holds it. The first token that uses the handle gets it
(`tool-results.ts claimVoiceFiles`), if it is one the conversation's session
speaks or spoke with; while PCP knows of none, the handle itself is the
credential, as the voice id is. `tool_result.voice_call`, a keyed hash of the
conversation's id, says which conversation a file is of, so that it is deleted
with it, whoever holds it by then. Otherwise it is gone after a day, as any kept
result.

**Deleting a conversation** (`POST /api/voice/v1/conversations/delete`,
`voice/delete.ts`) takes one or several (`{conversations: [{voice_id,
session_id}]}`, the session null where the phone does not know it), from any
of the owner's phones and never from an assistant: no tool does it. A call
that is on ends (`bye`, reason `deleted`), the channel goes with all it
holds, the files the owner sent along go too, and its id opens nothing again
while PCP runs. The phones' own
requests of that conversation carry the owner's words, so they are withdrawn
and their rows deleted, answered ones too; the requests its session made and
the phone was shown are withdrawn, unless another open conversation shows them
too: the owner's chats share one token, so PCP cannot tell whose they are. For
the same reason one that another chat made while the call was on is taken back
as well. Then the sessions it started: `delete_session` where the sessions service
has it, else `archive_session` (all that the common one offers), as the
phone's token at its own levels. What `delete_session` answers is the Agent
Sessions protocol's: one that was already gone is `deleted`; one its host will
not delete (`not_supported`) is archived instead, and where the service has no
`archive_session` it is `left` with `forbidden`, which the app does not try
again; one still at work (`running`) is `left` with `conflict`, which it does,
and PCP neither interrupts nor archives it. Only `deleted: true` and
`archived: true` count as done: after an answer that says neither (empty, plain
text, another type) the session is `left` with `upstream`, and a deletion that
was answered so is not followed by archiving. Each answer says which it was
(`session.result`: `deleted`, `archived`, `kept`, `none`, `left`) and names what did
not go in `left` with why, a link to the owner's yes included; that never
keeps PCP's own part from going, and the phone may ask again. PCP keeps no list
of conversations: the app's is its own, and an archived session is not in the
service's. A plain chat is all PCP's own, so its answer is `deleted`.

A session that was there before the call is never deleted or archived with it
(`kept`), nor are requests withdrawn that may be its. The app may delete a
conversation long after PCP forgot the call, so this does not depend on the app
or on memory: before a session is told of a call it joins, PCP writes a mark
(`voice/joined.ts`), a keyed hash of the conversation and the session in the
vault's sealed `voiceJoined` setting, the newest `MAX_REMEMBERED_JOINS` of them.
It errs on keeping: a session the conversation started, left, and joined again
after PCP restarted is kept too.

**What remains.** All of the owner's claude.ai chats reach PCP with one
connector, so one token: a phone's tool set to Allowed for it can be called
from any of them while a call is on, not only from the one the owner is
talking to. The phone's page says so. And a `voice_id` is in the session's
transcript; someone who has it, and a token of this vault, could speak to the
phone during that call. Pinning narrows that to the token that used it first.

## The gateway's tools

Every one of PCP's own tools is written to one interface
(`lib/core/tools/`, PCP's layer over `@kaperkunde/mcp`, which holds the
factory, the validator, the outcomes and serving a call; PCP adds its meta
keys, error codes, placeholders, owner reasons, permission links and the
lead in front of an answer): `defineTool` with a zod input published as JSON
Schema 2020-12, every object closed (`additionalProperties: false`) and
every property described (refused otherwise), all four annotations, an
output schema when every answer is one shape, and old argument names
accepted for one release with a note (`aliases`). `serve.ts` runs a call:
it renames, checks the arguments with `validate.ts` in PCP's words (a tool
error, logged as "did not fit", never quoting them), runs it, and maps its
outcome (`outcome.ts`): `ok`, `toolError` (isError, the code in
`_meta["gg.pcp/error"]`), `needsOwner` (a permission request, a server to
connect, an upload link, or a capability to set up, as `structuredContent`
`{kind: "needs_owner", reason, …}` with the link last in the text), or an answer made elsewhere passed on, in which a
permission link is recognised and marked the same way.

A fault of PCP's own (anything thrown that is no `PcpError`) is answered as
"Something went wrong inside PCP: <kind>. Reference err-…"
(`lib/core/internal-fault.ts`): the kind is one of a closed list worked out
from the error's codes (its database busy, its disk full, a connection
failed), and the reference is random and stands in the server log's line
beside the error, whose own words go nowhere else. A served tool, a program's
run and its requests, and an answered permission request that failed all say
it this way; the last keeps it as its outcome, so `check_permission` and the
owner's page repeat it, and the AI agent's report of a failed review holds it
too.

The families behind execute are written to the same interface
(`tools/family.ts`): `defineInnerTool` publishes a browser, mail,
calendar, SSH or service tool's schema the same way, with its rules across
arguments ("a ref or a target, one of them") as JSON Schema under the
root's `allOf`, each refused in its own words, and `check` runs the one
validator, then zod for what JSON Schema cannot say (a date `Date.parse`
reads). Old argument names are `aliases` for one release (renamed, with a
note in front of the answer), then `retired` (refused, naming the new one);
`synonyms` are other names always taken (find's `query`). A family's
refusals are tool errors with codes (`not_found`, `forbidden`,
`invalid_arguments`); only a failure on the way to the server or a sign-in
it needs is thrown. `call-arguments.ts` is where every path checks a call
before it runs or asks: a family's tool by its definition (the browser's
refusal about the tab lists the token's tabs), any other against its
catalogue row. The catalogue keeps the `outputSchema` a family tool, a
wrapper tool or an MCP server declares (`output_schema`), and an MCP
server's tool icons; a name MCP does not allow is kept and named in the
server's status. A JSON-RPC error an MCP server answers with is a tool
error in its words: the server is not marked down and the call is not said
to have maybe gone through, which only a failure on the way says. An API
endpoint's answer that is not an object is structuredContent as it is.
An endpoint another PCP version built is built again when search's ref or a
call meets it; one whose schema no longer builds keeps its tools and says
it needs migrating, with the edits `get_endpoint`'s `include_problems`
proposes for `update_endpoint`.

An MCP client that connects to `/mcp` receives an `instructions` string
listing the servers its token can reach, each with the owner's one-line
description and the number of tools it may see, and a list of eight tools at
most (#113): `search`, `execute_read`, `execute_write` and
`execute_destructive`, and for a token that runs code `run_read`,
`run_write` and `run_destructive`, and for a token that moves files by link
`import_file` (File links, below). Every other tool of PCP's (below, and
two more for a token with the right to manage endpoints, `memory` and
`read_memory` for a token that keeps memories, `web_fetch` for a token that
fetches web pages, `check_run` for a token that runs code, and four for a
token that proposes wrappers, all above) is registered on the same server
but left out of `tools/list` (`tools/serve.ts listOnly`): `search` finds it
(kind `pcp`) and `execute_<tier>` runs it by name. A list of forty tools
cost every conversation its definitions and every client's tool picker its
room, and clients cut long descriptions short; a few entries with honest
annotations keep what a client asks about to the tier a call can do, and
the longer guidance travels in what `search` answers: an entry's
description and schema hold its purpose, tier, how the owner is asked and
what a repeated call does, and `search` with the entry's name as `ref`
(`execute_read`, `run_read`…) gives the full guide to its options or to what
a program has (`tools/entry-guides.ts`), once instead of three times in every
conversation. A request without a
valid token is answered 401, and a token makes at most 240 requests a
minute, one message each (`app/mcp/route.ts`). The tools:

- `search(query?, ref?, server?, kind?, limit?, schemas?, searches?)` opens its description with
  "Check first:", so a client that shows a deferred tool's first words
  still says to call it before anything else. With neither `query` nor
  `ref` (nor `server` or `kind`), it answers with the owner's standing
  rules: what `read_memory every` gives for a token that keeps memories
  (the owner's instructions, the memories chosen for every conversation,
  the rest by path), or the owner's instructions alone, then the skills the
  token sees as the instructions list them, then the instructions' key
  rules under "How PCP works:" (`keyRules`); `limit` alone is refused, as
  there is nothing to search by. The session has then read the
  memories and has the key rules (clients/sessions.ts). With `ref`, it is
  what `describe` was (`search(ref)`, below). With `query`, it ranks the catalogue, PCP's own
  tools the token has (as `buildGatewayServer` registered them), the skills
  the token sees and (for a token that keeps memories) the memories it reads
  together (`lib/core/search.ts searchEverything`: name, title, description
  and server words, stemmed so a word's forms meet ("storage" and
  "stored", "launching" and "launch"), with a short table of synonyms
  ("container", "service", "docker", "podman"; "launch", "start", "run",
  "deploy"; "file", "document") that score about half the word itself; a
  word in a description's lead (up to its first clause) scores a little
  more than one further on; a skill scores as a tool named
  after it, a memory as one named by its path and described by its text),
  and returns `kind ref — line` lines: `tool server/tool`, `pcp <name>`
  with its title, first sentence, its tier and the `execute_<tier>` that
  runs it by name (`pcpToolNote`), `skill skill:<name>` with its description, `memory
/memories/…` with the line that says most of the query. A name the query
  gives exactly (the whole query, or a term in it that reads as a name;
  `server/name` too; case, `-`, `_`, `.` and spaces aside, and without an
  app's prefix such as `mcp__PCP_Bazzite__`, which the answer then names)
  ranks first, then a name the query starts. A word counts for a server's
  description or the owner's note on it only when no candidate has that
  word in its name, its title or its server's name, so "PCP" does not lift
  every tool on a server described as hosting PCP. One of PCP's own tools
  comes up by its name or title, or by what its description's lead says it
  is for (its task phrases: share_result's "store, move or download a
  file", register_server's "launch or run a container, start a service"),
  and its title and lead then score as its name does; never by a word
  further on (which says how it works with the others), nor by a word the
  leads of a fifth of PCP's tools share ("owner", "tool"). With an empty
  query it comes up only for kind `pcp`, and then every one of them is
  listed unless `limit` says fewer. `server` keeps to one server's
  tools, `kind` to one kind (`tool`, `pcp`, `skill`, `memory`). With an
  embeddings provider (Search's embeddings, below), each item's nearness to
  the query is added to its keyword score. A tool the token itself used on
  several of the last `TOOL_USE_DAYS` days (`request-log.ts toolUse`, from its
  own lines of the request log, so nothing more is stored and no other token's
  calls show) gets up to `USE_WEIGHT` more, by those days and by the share of
  the query's words it has: use orders what the query finds and lifts it over
  the cutoff (`SEARCH_CUTOFF`), and never brings in what it does not find, puts
  a result under the cutoff or passes a name given exactly. When nothing has one of the
  query's words (a product's name; a word that only asks, such as "show",
  aside), a result that has only a common one of the others ("server") is
  left out, unless the provider finds it near, and the answer says which word
  nothing has and which common word to search for alone (`rankEverything`,
  `leftOutNote`). Common is a word that more tools say (their server's
  description aside) than a search shows,
  on at least three servers and a third of them all, so a search narrowed to
  one server leaves nothing out this way.
  With `schemas: true`, each tool found (the owner's and PCP's own) is also
  described after the result lines, one line of JSON each: what its `ref`
  gives but for its outputSchema, annotations and icons, its inputSchema and
  `call_handle` made from the same row (`describedHit`), so it can be run
  without looking it up. It is off unless asked for: a result line alone
  carries no handle, and `execute_<tier>` takes no name either way.
  `searches` takes up to `MAX_SEARCHES` searches and refs in one call, each
  with its own arguments and answered as on its own under a `## Search n:`
  heading (`searchMany`), a refused one in its place; what they rank is read
  once, and their queries are embedded in one request. A ref's tool among
  them is one line of JSON without its icons, and keeps its outputSchema only
  where there is room once every answer is in, else says it was left out
  (`sharedDescription`); its inputSchema, which its handle is for, is whole.
  Such an answer, and one with `schemas`, is at
  most `MAX_SEARCH_CHARS`: a description that does not fit, or is over
  `MAX_SEARCH_SCHEMA_CHARS`, is left out whole and its ref named, never cut,
  each search's best results first; a search or ref that does not fit says to
  make it alone.
- `list_tools(server, offset?)` names every tool the token sees on one
  server, by name, with its level (`allowed` or `ask`) and a summary,
  `LIST_PAGE_SIZE` at a time (`listTools` in `lib/core/search.ts`), so an
  access review does not depend on what a search happens to rank.
- `search(ref)` reads what a search found: a skill (Skills, above), a
  memory as `read_memory view` gives it, one of PCP's own tools (its name,
  also with an app's prefix or as `pcp/<name>`: its title, description,
  input and output schema, annotations, tier and `run_with`, with no
  `call_handle`, since `execute_<tier>` takes its name), or a tool. For a tool it returns the description (the owner's
  override when there is one), the JSON Schema exactly as the upstream
  published it, whether the tool runs at once or asks first, its
  `outputSchema` when it declares one (`mcp_tool.output_schema`), and for
  an API endpoint's tool, `returns`: an outline of its success answer read
  from the schema (`openapi/outline.ts`, stored as `mcp_tool.output`); text
  the schema marks base64 (`format: byte`) shows as `string (base64)`.
  First in its answer is the tool's `call_handle` (below).
- `execute_read`, `execute_write` and `execute_destructive`
  (`call_handle, arguments, fields?, decode?, keep?`, or
  `tool, arguments, fields?, decode?`), one per tier (Tool tiers, below), take
  no server name. One of the owner's tools is named only by the handle `search` gave with its schema, so a tool is
  always looked up before it is called; one of PCP's own tools is named by
  `tool`, its bare name (`pcp/<name>` and an app's prefix read as it), with
  its own `arguments`, `fields` and `decode` for its answer (and, on
  `execute_write` and `execute_destructive`, `rerun` with a `reason`) and
  nothing else: `keep` is refused. `fields` and `decode` shape its structured
  value alone, without the words beside it (`shapedOwnTool`), and leave an
  error or an answer that asks the owner as it is. That call is served as the
  tool's own (`registerTool`'s `dispatch`): its own validator, its line in
  the request log under its own name, the lead. A Write or Destructive one
  goes through the duplicate guard as a server's tool does (`guardCall` on
  the arguments as checked, under the server id `pcp`), except the stores'
  tools (their own tool's call is the one guarded), the capabilities', those
  that say a repeat does nothing more (`idempotentHint`: `withdraw_request`),
  and `memory`'s and `web_fetch`'s calls that only read (view, search,
  every; GET, HEAD). Its structuredContent is dropped when its text already
  is that JSON (`withoutRepeatedStructure`: the entry declares no output
  schema, so a client would show it twice; an app that reads only
  structuredContent gets it back, Client profiles below), and kept for a needs_owner
  answer or when the text says it in words. A tool above the entry's tier,
  an entry's name or a name PCP does not have is refused by the entry
  before anything is checked. For the owner's tool, the entry checks the arguments against
  the tool's stored inputSchema, then opens a connection
  to the upstream with the configured credential (header secret or OAuth
  token, refreshed by the SDK when needed), calls the tool, and passes the
  content back shaped for the assistant (`lib/core/answers.ts`): `fields`
  keeps only the named paths of a JSON answer (lists are looked into),
  `decode` turns base64 or base64url text back into text wherever the
  answer's keys end with one of its paths (`body.data` is every part of a
  Gmail message; what is not text stays encoded), a JSON answer still too
  long becomes a preview that is valid JSON with a note on asking for less,
  and structured content that repeats the text is dropped. Large values
  become handles (below). A call that waits for the owner keeps its fields,
  decode and keep paths on the request (`permission_request.fields`,
  `permission_request.decode`, `permission_request.keep`).
  Every tier's entry takes the same handle; a tool above the entry's tier
  is refused, naming the entry that runs it, before anything else.
- `search_tools` and `describe_tool`, the old names, are gone after their
  release (docs/breaking-changes.md). `describe`, `call_tool_<tier>` and
  `run_code_<tier>`, which #113 kept for a release, are refused as unknown
  tools too, and each of PCP's own tools answers only through
  `execute_<tier>`, never by its own name.
- `check_permission(id? | ids?, mode?)` (several ids wait together, `any` or `all`, `checkPermissions`), `withdraw_request(id)`, `check_server(server)`,
  `register_server(...)` and `propose_tool_access(changes, phone?)` belong to the
  permission flow below.
- `check_run(id)`, beside `run_<tier>` for a token that runs code, says how
  one of the token's runs went (Running code, above). It only reads.
- `make_helper_handle(name)`, for every token, makes the session handle a session
  gives a helper (Helper handles, above). It stores nothing.
- `check_call(id)`, for every token, hands over the answer of a call PCP answered
  early during a voice call (Voice, above). It only reads.
- `create_notification()`, `wait_for_notification(id, timeout_seconds?)` and
  `notify(id, message)` (`lib/core/notifications.ts`) let one conversation
  wait for a push from another. Nothing wakes an assistant from outside its
  conversation, but a held call's answer does where the app runs calls in the
  background. The id (`notify_` and 12 digits of a UUID) is the credential,
  within its vault: any of the vault's tokens that has it may wait on it or
  trigger it, with no option on the token and no ask, since the message goes
  only to who holds the id, bounded, free of hidden characters and framed as
  another assistant's note. It is triggered once and keeps its message for
  its day, so an answer lost to an app's own time limit is had by waiting
  again. A wait is 45 seconds by default (some apps give up after a minute)
  and an hour at most, with `notifications/progress` where the client asked
  for it; a token revoked meanwhile is told nothing. All of it is in memory
  only, bounded per token, and forgotten by a restart.
- `read_result(id, offset?, length?, find?)` reads a slice of an answer
  PCP shortened and kept whole, or of a kept value; a file that is not text
  is described, not shown (below).

### Tool tiers

Some clients ask before every call to a tool annotated `destructiveHint:
true` however the owner answered before (Claude's voice mode on iOS), and
some let only read-only tools through (Claude Code's plan mode). So every
tool has a tier, and every tier its own entry tools: `execute_read`,
`execute_write` and `execute_destructive`, and `run_read`, `run_write` and
`run_destructive`. Each runs tools at or below its own tier and advertises
its tier in its annotations, which are what a client sees: an entry's tier
is its name, never the owner's choice, and `search`, `execute_read` and
`run_read` are the read-only ones. PCP's own tools behind them keep their
own tiers (the owner's choice included), which decide the `execute_<tier>`
that runs them by name. The owner's levels apply in every tier, and a tier
adds no right.

`lib/core/tool-tiers.ts` is the one place a tier comes from: the owner's
choice, else for a wrapper's tool the highest tier of the tools it calls (a
call PCP does not know counts as Destructive; the wrapper definition's own
annotations only propose), else the annotations as MCP reads them
(`readOnlyHint: true` is Read, else `destructiveHint: false` is Write, else
Destructive, so a tool without hints is Destructive). An API endpoint's
tools state both hints (`openapi/generate.ts`): GET Read, POST, PUT and
PATCH Write, DELETE Destructive. Derived tiers are worked out when asked,
never stored. Everything that asks whether a tool reads asks there: the
entry gates in `gateway.ts` (`callUpstream`, run_code's `pcp.call`),
`read-only.ts markedReadOnly` (pacing's read or change, a run's trace),
the permission page's warning, the wrapper review's badges, search's ref
(`tier`, `run_with`), list_tools, search and pcp.tools, and
`loadGatewayServers`, which puts each tool's tier on the request's view.

The owner's choices: for a server's tool a `tool_tier` row, kept apart
from `mcp_tool` so it outlives a tool that drops out of a refresh, on the
server's definition (every instance reads it there; `setToolTier`, and a
detach copies them, a merge keeps the kept definition's), or on the server
for one without a definition (mail, calendar, SSH, the browser); for PCP's
own tools the vault's `toolTiers` setting, which the gateway reads per
request into what those tools advertise (`ownTiers`). An assistant proposes
tiers only through `propose_tool_access` (`tier` beside `access`), saved on
the request's page with what the owner left there. A wrapper tool's row
keeps the tier its calls came to when the owner chose (`seen_tier`); the
header's bell names one whose calls come to more since and whose choice is
below them (`owner-notices.ts tierNotices`), until the owner chooses again.

### The same call twice

An assistant sometimes makes a call that changes things again: it lost the
answer, a run timed out, it retried out of caution. So a Write or
Destructive call is remembered for a while (`lib/core/calls/guard.ts`, a
`call_record` row: token, server id, tool (a keyed hash of the server id and
its name, `recordedTool`), tier, status, times, its answer
and the permission request it made), and the same call (server, tool and
arguments as checked and renamed) made again by the same token within the
window (`DUPLICATE_CALL_MS`, 30 minutes, in `calls/limits.ts`) is not run.
It is answered as a tool error with code `duplicate_call` saying how the
first went: still running, succeeded (with its answer when it was short,
`MAX_INLINE_ANSWER_CHARS`, kept encrypted on the row as
`call_record:<id>:answer`, or the kept result a long answer already was;
never a new kept result, which would count against the token's own),
failed (the tool answered an error, so most likely nothing happened),
failed on its way (`MAY_HAVE_GONE_THROUGH`), or asking the owner (its
request and `check_permission`). Every such answer also says that if what
the call acts on changed since (turned off and on again), the assistant
makes it again with a reason: the guard does not guess at that. A call still marked running past `STALE_RUNNING_MS`
never reported back and may have happened. A call that came to nothing
(paced, refused, a server to connect, an ask the owner declined or let
expire) is forgotten. The same tool with other arguments is only noted in
the answer.

The lookup and the new record are one transaction, which SQLite runs one
at a time: of two identical calls, the second to get there finds the
first, whatever times they took before.

The arguments are never stored: `args_hash` is an HMAC under a key derived
from the vault key ("pcp call record v1", `keyedHash` in `crypto.ts`), so
the table confirms no guess without it. Rows are not exported, go in
`wipeVault`, and the cleanup removes them once past the longest window an
owner may set (`CALL_RECORD_KEEP_MS`).

The guard sits where a call is resolved, after its arguments are checked
and before it asks or runs: `gateway.ts callResolved` for
`execute_write` and `execute_destructive`, `forwardCall` for
run_code's `pcp.call`, and `wrappers/run.ts innerCall` for a wrapper's
calls; never in `upstream.ts`, so a call the owner allowed on PCP's page
(and a wrapper's calls in a run the owner allowed) is not guarded. Not
guarded either: Read tools (by `effectiveTier`), the browser, SSH's
`run_command`, stores (PCP's own store tools, which have no rerun, and the
stores' tools: a repeat fails or does the same), a capability tool's calls
to its provider, and tools the owner exempted. An ask-level call leaves its
repeats to the permission flow while that flow answers them (the request
still waiting or running, or the run the owner allowed once while its
answer is there to take, `reuseUntil`); once that answer was taken, or the
allowed run failed, the next identical call is held back rather than
asking the owner again unaware. A call the owner allowed as declared for its
run (`requires`) is not held back by the same call from before their yes,
whatever came of it, nor by one that failed under that yes in an earlier
try (`beforeTheYes`): they allowed it again. One that may still be running,
or was made in this same run, holds it back as ever.

An assistant repeats a call on purpose with `rerun: true` and a `reason`
(required with it, under `allOf`) on `execute_write` and
`execute_destructive`, or `{ rerun: true, reason }` in `pcp.call`'s
options (`--rerun REASON` and `rerun=True, reason=…` in the sandbox). The
request log notes `rerun` on the call's line; the reason is the assistant's
own words and stays out, as arguments do. A wrapper's tool repeated so
repeats the calls its program makes (`asRerun`). run_code's own `rerun`
is the program's duplicate guard (`DUPLICATE_RUN_MS`, in memory, below)
and does not reach its calls: a program run again after it stopped for the
owner meets `duplicate_call` on the calls that already ran.

The owner's own windows are the vault's `duplicateCalls` setting
(`calls/config.ts`), set on Settings → Repeated calls
(`components/repeated-calls-card.tsx`, `lib/actions/repeated-calls.ts`): a
default for every tool, and per tool (chosen from the vault's tools that
change things, and from PCP's own tools the guard watches, as the server
`pcp`; by server id and name) minutes between 1 and 24 hours, or `exempt`
("Never hold back").

Whether the guard watches one of PCP's own tools is a property of the tool,
declared where it is registered (`register`'s `guard`, `tools/guard.ts`):
`never` (the stores' tools and the capabilities') or `reads`, a predicate
on the arguments for a tool whose reading and changing calls differ
(memory's command, web_fetch's method). A tool that says nothing is guarded
when it is Write or Destructive and not idempotent. The gateway and the
Settings page both read it from the tool.

### Call handles

`/mcp` keeps no session, so a call handle carries what it needs
(`lib/core/call-handles.ts`): `ch_<ref>_<tag>`, where the ref is the
`mcp_tool` row's id in base32 (opaque, never a name) and the tag is an
HMAC-SHA256 under a key derived with HKDF from the vault's data key ("pcp
call handle v1"), never stored. The tag holds an identity MAC (token,
server, tool name, row id and the first bytes of the schema's hash), those
bytes, and a 128-bit call MAC over the same with the whole hash of the
tool's canonical inputSchema (`canonicalJson`). So a handle cannot be made
without the vault's key, works for its own token only, and goes stale when
the schema changes. `execute_<tier>` resolves it against the catalogue as it is
and answers, as a tool error and with nothing run or asked:

- a genuine handle for an older schema: "The tool changed since you
  described it", with the tool described again and a fresh handle;
- a name, or anything else that is not a handle: how to get one, and when
  the text names a tool the token sees (`server/tool`, or a name only one
  server has), that tool described, so recovery takes one round trip;
- a handle changed or made up, or another token's: a refusal;
- a handle for a tool the token no longer reaches (removed, its server
  gone, off or out of the token's reach): a plain refusal; a blocked one
  says it is blocked.

Then the arguments are checked (`lib/core/call-arguments.ts`: a family's
tool by its definition, any other against the stored inputSchema, both by
`lib/core/tools/validate.ts`, strict: types, required, enum, const,
properties, additionalProperties, patternProperties, lengths, patterns,
formats, bounds, items and prefixItems, a true `oneOf`, references inside
the schema) before `withPermission` asks or anything runs: arguments that
cannot work are answered with every problem and the schema, and leave no
permission request for the owner. A reference to another document is
refused (PCP fetches none), a pattern that could take exponential time is
left to the tool, OpenAPI's `nullable` is honoured, and a kept result's
handle stands for a string. A kept file's handle in an MCP server's path
argument (`tools/path-arguments.ts`: by its name, unless it says it takes
base64 or the handle says `as`) is refused the same way, naming `put_file`
and `save_file`: it would arrive as the file's base64. `run_code`'s `pcp.call` keeps naming a server
and a tool, decided by `resolveCall`, and its arguments are checked the
same way before it runs or asks.

The catalogue (`mcp_tool`) is read from each server when it is added, when
the owner refreshes it, after an OAuth connection, and lazily when the
gateway finds a server with no tools. It is a cache of the upstream's
`tools/list`; the owner's description overrides survive a refresh.

### Long answers and kept results

`runCall` (`lib/core/permissions.ts`) shapes an upstream's answer for the
assistant with `shapeAnswerKeeping` (the shaping above, and the handles
below). When that left something out (a JSON preview, a text cut at 60,000
characters), the answer shaped the same way but not cut is handed to
`lib/core/tool-results.ts`: up to 4 million characters are kept in
`tool_result`, encrypted under the vault's data key with `tool_result:<id>`
as associated data, for a day, and a notice after the shortened answer gives
the result's id and length. `read_result` decrypts it and returns one slice,
for the token whose call produced it only; another token's, another vault's
or an expired id reads as not found. A token keeps at most 300 results and
50 million characters and bytes together, its oldest going first, and
expired ones are removed by the cleanup (see "Cleanup and the
log"). A permission request's stored outcome keeps
the notice when its text is shortened, so `check_permission` names the
result too. Mail bodies and attachments use the same store from inside the
mail tools. Kept results are not part of an export, and nothing kept is
logged.

A kept result is a text or a file's bytes (`tool_result.kind`, with `name`
and any media type), encrypted the same way. A file over 10 MiB is refused
rather than cut.

**Handles** move a kept value between tools without the assistant reading it.
`shapeAnswerKeeping` (`lib/core/answers.ts`) makes them while it shapes an
answer, once, so the shown answer and the whole kept one carry the same ids:
the parts `keep` names; base64 that decodes to a file, recognised by its
first bytes or by looking like standard base64; and, when the answer is
still too long, its longest texts, longest first, up to 20. Image, audio and
embedded file blocks are kept too, and one too large to pass on is replaced
by its handle. At most 50 per answer; a note at the top names each. A handle
is `{"$result": id, type, size or length, name?, preview?, readableUntil}`;
only a text kept because the answer was too long carries a `preview` (its
start). A part `keep` names is the assistant saying it must not read it (a
token one tool mints for another), so it comes back as a handle and nothing
else (#149): no preview, no `resource_link` (a client may read one into the
conversation), never the name of a file beside it, any JSON value (an object,
a number) kept whole, and one PCP could not keep (past the 50, too large, or
deeper than it looks) is left out as `[left out: …]` with a note, never
passed on as its value. `keep` matches a path of keys at any depth, in every
item of a list, so a path with a list index is refused; where `fields` leaves
a part `keep` names out, it is picked all the same, and a path that matches
nothing is said in the note. An answer with no JSON is kept whole as one
handle (`(the answer)`); an error is never shaped, but where its text (or
what follows its first line) is JSON, what `keep` names is put out of sight.
With `keep`, the answer's `structuredContent`, which has those parts as
values, is not passed on. The same rules hold for a program's `pcp.call`
(`answerValue`, whose notes the run prints as `[PCP]` lines) and for a call
the owner allowed once: its stored outcome is the shaped answer with its
handles, which `check_permission` gives the token that asked; the handles the
shaping made are sealed with that outcome under their own label
(`permission_request:<id>:result_handles`), and the note of answered requests
names each (`path → id`) from there, never from the answer's text. Where
the same value stands in the answer's other text (a text block beside the
JSON, an embedded text resource: "Created tok_…"), it reads `[kept: <path>]`
there; an error that is not JSON is shown as it came.

What `keep` made is **pass-only** (`tool_result.pass_only`, set through the
keepers when the handle is made, the whole answer's included): PCP puts it in
a tool's arguments (`resultOpener`, `lib/core/result-handles.ts`) and shows it
to the owner on a waiting request's page, and nothing else reads it out.
read_result, the `pcp://results` resource, `pcp.read`, `pcp.image` and
`pcp.video.frames` (an error with code `pass_only` the program may catch),
view_image, a file link (`share_result`), the browser's `upload_file` (a page
could echo the file back) and a capability's input (read_image,
edit_pdf, convert_document, whose provider would read it out) refuse it with
the tool error code `pass_only` (`refusePassOnly`, `PassOnlyError`). Like
every kept result, it is not exported and `wipeVault` removes it.

A tool that echoes its input (an API that returns the body it was sent, a
search that quotes its query) or a round trip through a store could still
hand the value back, so PCP looks for it (#158, `lib/core/kept-masks.ts`):

- **In the call it was handed to.** `permissions.ts runCall` and
  `runCodeCall`, where every call with a result opener is made, wrap the
  call's opener (`passOnlyTracker`): each pass-only result it opens is
  noted with the forms it is put in as (its text, its base64). keep makes
  its handles from the answer as it came, so a part it names that holds the
  value (a connection string around a key) is kept whole, pass-only itself;
  then what the call shows (the shaped answer's texts, text resources and
  `structuredContent`, a program's value), its errors (message and stack,
  which an internal error is logged with) and the long texts it keeps that
  are not pass-only (a mail body, an answer too long to pass on) show the
  value as `[kept: <id>]`, as it is and in the forms JSON encoders write it
  (`openapi/redact.ts makeRedactor`). A call the owner allowed once shares
  its tracker with the value stored for a program's identical call
  (`programAnswer`), which is shaped and scrubbed the same way. An error that is not JSON is covered
  too.
- **For the result's life (a day).** Every answer to the token shows each of
  its live pass-only values as `[kept: <id>]`, found as the browser finds a
  typed secret (`lib/core/value-masks.ts`, which `browser/held.ts` uses too):
  each word hashed whole (and URL-decoded), then every run of the text that
  is the value once white space and separators are out and it is upper-cased,
  in one pass: a value is anchored on a short stretch of itself that does
  not overlap itself (the least by keyed fingerprint), the run around each
  place the text has an anchor is fingerprinted in O(1) from the text's
  prefix fingerprints, and only a matching one is confirmed by an HMAC. A
  value that repeats itself ("AAAA…", "ABAB…": its period at most half its
  length) is found as a whole word only, so an answer costs one pass
  whatever values an assistant made (about 13 ms for 100,000 characters
  against 300 results, where a window per length took 2.6 s, and a
  repeating value made it hang); the masker built for a token is kept
  while its set of results stays the same. A run that starts or ends
  inside a JSON escape takes the whole escape, so JSON stays JSON. The key
  and the fingerprint's base are one per process, on `globalThis` with the
  remembered hashes and the browser's record of what was typed: the gateway
  and the Server Actions are bundled apart, and each must find what the
  other remembered. It is
  applied last to every answer the gateway serves (`tools/serve.ts`'s
  `mask` hook: execute_<tier>, run_<tier>, PCP's own tools,
  `check_permission`'s replay, read_result), to a program's and a wrapper's
  `pcp.call` values and errors (`permissions.ts runCodeCall`) and to what a
  program's repeat of a call the owner allowed is handed (`askCodeCall`), to
  what the duplicate guard quotes of an earlier answer (`guardCall`), to
  `pcp.read` as text and to the `pcp://results` resource. A masking that
  fails answers that something went wrong inside PCP rather than the answer
  unmasked, and since it runs after the answer was checked against the
  tool's output schema, a structured answer it changed is checked again: one
  that no longer fits answers `pass_only` with how to ask for that part as a
  handle (`MASKED_OUT_OF_SHAPE`). Nothing new is stored: the values are
  opened from the token's own rows inside the request (one query on the
  index `tool_result (token_id, pass_only, expires_at)`), and only their
  hashes stay in memory, per result, in this process (a cache of 4,096
  results, worked out again when dropped). Every live pass-only result of
  the token counts, up to `MAX_KEPT_RESULTS_PER_TOKEN`, what a token can hold
  at all, so minting more of them never pushes one out of the mask; only the
  token's own cap removes the oldest, and with it the result. Each value is
  at most `MAX_KEPT_MASK_CHARS` (a whole kept answer rather than a
  credential is not looked for), and a value shorter than
  `MIN_KEPT_MASK_CHARS` (8) is not looked for, as it is or normalised:
  shorter ones would mask ordinary text. An expired result is no longer
  looked for, and another token's never is. This is best effort, bounded
  by those limits.
- **Through a store.** `save_file` with a pass-only handle marks the file in
  an encrypted store's index: `storage_entry.pass_only`, exported with the
  index (false in a file from before), and the same mark inside its sealed
  meta (`storage_entry:<id>`, the row's id as associated data), so a write
  to the database alone cannot clear it; either one marks the file.
  `get_file` of it answers a pass-only handle again, with no text, and
  `share_file` refuses it (`pass_only`), as the conversion to plain does
  while the store holds one (delete it first). A plain folder refuses the
  handle (`PLAIN_PASS_ONLY`), since its files are there as they are for
  whatever reads the folder. The owner's Files pages still open it.

What is still out of PCP's reach: a value a tool transforms before it
answers (encodes, splits, reverses), one shorter than the minimum, and a
copy the tool keeps on its own side (a service's files folder, a mail sent
to oneself) read back once the result has expired.
Each answer also carries a `resource_link` per handle (`pcp://results/<id>`),
the mail tools' own included; the gateway's resource template of that name
gives the text or the file's bytes to the token that kept it, and lists
none.

In arguments, an object of only `$result` (and `as`) is replaced before the
call is sent (`lib/core/result-handles.ts`, called from `upstream.ts` for MCP
servers and the browser, from `endpoints.ts` for API endpoints, whose upload
fields take a file's bytes instead, from `mail/accounts.ts`, whose
attachments do too, and from `storage/roots.ts`, whose `save_file` takes a
file's bytes the same way): a text as its text, a file as base64, or the other way
with `as`. Only the token's own results resolve; an unknown or expired id is
refused by name before anything is sent, and the gateway checks the ids
before it asks the owner. A request
waiting for the owner stores the handle, never the content, and its page
shows each one as a file chip: its name, type, size, the tool that kept it
and until when (`lib/core/permission-files.ts requestFiles`, found at any
depth in any tool's arguments, an attachment's `{"$result", name, type}`
included), with the arguments themselves folded under them as they are.

While the request waits, the owner can look at a file before answering, and
download it: `app/api/permissions/[id]/files/[result]` is a route handler (a
file needs Content-Type and Content-Disposition, which an action cannot
send) that checks the request came from PCP's own page
(`isSameOrigin`, `@kaperkunde/security`) and the owner's session, and serves only a
result that waiting call's arguments name, of the request's own token
(`openRequestFile`: pending and not expired, `requestServes`; then
`openResult` with the request's token, which also checks the day it is kept
for), decrypted with the owner's key in that request. Once the request is
answered or expires, nothing serves it. What goes out is decided by
`servedFile`: a PDF goes as itself to the browser's own viewer and an image
(PNG, JPEG, GIF, WebP, AVIF; never SVG) as itself, each only when its first
bytes say it is what it claims; text, HTML and SVG among it, goes as
`text/plain`; anything else, and every download, as an
`application/octet-stream` attachment. Every answer carries `nosniff`, no
caching, and a Content-Security-Policy that loads nothing and lets nothing
frame it (sandboxed, but for a PDF, whose viewer does not open in a sandbox).
Nothing of the file is logged.

**File links** (`lib/core/file-links.ts`, `app/api/files/[secret]/`) move a
kept file between PCP and the assistant's own computer (a sandbox or a
terminal it runs commands in), so a file's bytes never pass through the
model: handles keep them out of its answers, and a link keeps them out of
the commands it writes. Only a token the owner made with **Move files by
link** (`api_token.share_files`, off by default) gets the two tools:
`share_result` makes a download link for one of its kept results, and
`receive_file` an upload link plus the handle the file will be kept under
(and `create_upload_link` and `check_upload`, below).
The assistant runs curl with the link; nothing else signs the request.

The link's secret (256 bits, base64url) is the credential for that one file
and nothing more. `file_link` stores its SHA-256, and the file encrypted
under a key derived from the secret and the row's id (HKDF, `file_link:<id>`
as associated data), so serving a download needs no vault key and the row
alone opens nothing. An upload's key is also wrapped under the vault's data
key (`file_link_key:<id>`): the file that arrives is held under the link's
key until the token, which holds the vault's key, first uses its handle
(`openResult`, `describeResults`), and is then written to `tool_result`
under the id the handle has named from the start, in a transaction that
deletes the link. A link works for an hour (never past the result a download
serves), a download however often it is fetched and an upload for one file
within the largest-file limit; an upload that arrived waits a day, as a kept result
would. It works only while its token is live and still has the switch.
Each use is a request-log line (`file_link/download`, `file_link/upload`),
the route is rate-limited per address (what a link served does not count),
and a download is served as an attachment with `nosniff` and a `sandbox` CSP
(but for a sound or a video, below), so nothing in it runs under
PCP's address. Links are not exported, are wiped with the vault, go with
their token, and the cleanup removes them with the kept results.

**ChatGPT attachments** (`lib/core/client-files.ts`, `import_file`, the same
token option). ChatGPT hands a tool an attached file only in a top-level
argument of a tool it lists, one the tool names in
`_meta["openai/fileParams"]`, as `{download_url, file_id, mime_type?,
file_name?}`; `execute_<tier>`'s nested `arguments` cannot carry it. So
`import_file` is an entry, the one tool besides search, execute and run that a
client lists, and listed for every app, since a token's list never differs by
app. PCP downloads the file and keeps it as the token's own result, and
answers with the handle. The reference came through the model, so the address
is untrusted: https under `oaiusercontent.com` only, each redirect held to the
same rule, public addresses only (checked as the socket connects), the
largest-file limit, 45 seconds. The address is a credential: no answer, error
or log line repeats it. `file_id` is never used. Anything that fails points to
`create_upload_link`. The other way there is only `share_result`: OpenAI
documents file references out of a tool for its widgets, none for a server's
plain answer.

**Upload links** (`lib/core/upload-links.ts`, `app/upload/[secret]/`) go the
other way, for files the owner has and the assistant cannot reach: a file
dropped into a chat stays in the assistant's sandbox, and a voice
conversation cannot send one at all. The same token option gives
`create_upload_link`, which answers `needs_owner` (`reason: "upload"`) with a
link to `/upload/<secret>` for the assistant to end its reply with, as
`linkLastText` hands over every link for the owner, and `check_upload`,
which waits like `check_permission` (`waitForOwner`) and lists what arrived
as handles. The page is outside the dashboard and needs no session: the
link alone is the credential, as a file link's is, because the owner opens
it on their phone, where PCP may not be signed in. It is a file input with
`multiple` and no `capture`, so a phone offers its camera, a scan or its
files; each file goes to `app/api/files/[secret]/` as a PUT of its own (the
name percent-encoded in `X-File-Name`, cleaned of a path and of characters
that do not show), read as it comes up to the largest-file limit, and Done
is a DELETE there. No Server Action: a photo can be larger than an action
takes.

`upload_link` stores the secret's SHA-256 and the purpose the page shows,
encrypted under a key derived from the secret (`upload_link:<id>`). Each
file it may take is a `file_link` row of kind `upload` made with it
(`upload_link_id` set, not a relation, its own hash that no request looks
up): its result id fixed and its key wrapped under the vault's data key from
the start, so a file that arrives fills one such row and becomes a kept
result exactly as a `receive_file` upload does, when the token first uses
its handle (`tool_name` `create_upload_link`). A link takes 1 to 10 files
(5 by default) for up to an hour until the first arrives, then for a quarter
of an hour from it, until it has its files or the owner taps Done; then
the rows of files that never came are deleted. A token keeps at most five
open. Every file and every Done is a request-log line
(`upload_link/upload`, `upload_link/done`), the creation is logged as an
ask, the page and the route share the file links' rate limit, and the page
sends no referrer and is not indexed. The row is kept a day past its last
file time for `check_upload`; the cleanup removes it then, and the empty
rows when the link stops taking files. Not exported, wiped with the vault.

**Public links to a store's file** (`lib/core/store-links.ts`, #90) are a
third kind of `file_link`, `store`, made by the store tool `share_file`
(through PCP's own top-level `share_file`, which takes `store` like the
other store tools, at the owner's levels for that store's tool; only a
token with **Move files by link**, refused for any other before anything
connects). The link is for whoever the assistant gives it to, not only its
own computer: anyone holding it downloads that one file, whole or one
`Range` (206, `Accept-Ranges: bytes`), streamed and decrypted as it is
read, as an attachment with `nosniff` and a `sandbox` CSP. A sound or a video
goes without the `sandbox`: its type only opens the browser's own player,
which runs nothing of the file, and WebKit does not start a video in a
sandboxed document. Its secret
derives a key (HKDF of the secret and the row's id, as a file link's) that
wraps that one file's key (`file_link_file_key:<id>`); the row keeps the
secret's hash, never the store key, and serving it needs no vault key:

- A file of PCP's own store, encrypted: the key wrapped is the one the
  store sealed that object under (`StorageFolder.sealed`), and the route
  reads the object in place (`storage/encrypted.ts openSealedObject`, the
  file key alone). Before each use it checks that the index still names
  that object (`storage_entry.object_id`) and the store is still local,
  encrypted and not converting: a file changed (a new object) or deleted
  ends the link at once (410).
- Any other store's file (a storage folder on an SSH server, which a
  public request cannot reach without PCP's key; or a plain store, whose
  file has no key): copied when shared, streamed through the store's own
  confinement and sealed in the store format under a fresh key into
  `<data>/file-links/.pcp-store/<xx>/<id>`, up to the largest-file limit.
  Later changes to the file do not reach the copy.

A link works for an hour by default and at most a week
(`expires_in_minutes`, `storage/limits.ts`), however often and however much
of it is read: a player asks for range after range and drops most of them
early, so a count ended links that were barely used. It counts against the
token's live file links, works only while its token is live and has the
switch, and each use is a request-log line (`file_link/store_download`),
under the files route's per-address rate limit, which gives back every
download a link served (it is there for guesses). Not exported, wiped with
the vault (the rows; the copies with them by the cleanup), gone with its
token; the cleanup's results part removes expired rows and then every copy
no row names (`pruneLinkCopies`, by names and dates, older than ten
minutes, and part files older than a day).

**Published pages** (`lib/core/pages/`, `app/pages/[id]/`): the store tool
`publish_page` puts an HTML file, a folder or a zip of one from a store at
`/pages/<random UUID>`, for anyone with the link, with no sign-in. It is
offered and refused as `share_file` is (**Move files by link**, the store
tool's level, Ask unless the owner chose another) and counts every folder
under the path for folder levels. The files are copied when published, at
most 1000 and 100 MB (or the largest file), all pages together within the
size of PCP's own store; hidden files (`.env`, `.git`), links and
`__MACOSX` are left out and named in the answer. The zip is read by
`pages/zip.ts`, as untrusted input.

The UUID (122 random bits) is the credential. `hosted_page` keeps its hash
and a manifest under a key derived from it (`hosted_page_manifest:<id>`),
which holds each file's own key; the files are sealed in the store format in
`<data>/pages/<row id>/`. The title and the link for the owner's list (the
Files page, where they remove a page) are sealed under the vault key
(`hosted_page:<id>`). `list_pages`, a Read tool a token has with the switch,
opens the same rows for the pages that token published, so an assistant gives
the owner a link again instead of publishing another copy; never another
token's, whose link would be a way into files this one may not reach. A page
stays until removed, or for `expires_in_days`;
it stops when its token is revoked or loses the switch, not when the token
merely expires. Visits are not in the request log, which is a token's calls.
Pages are not exported, are wiped with the vault, and the cleanup's results
part removes expired ones and folders no row names.

A page's scripts are an assistant's, on PCP's own host, so they must never
run as PCP. Every file is served with a `sandbox` CSP without
`allow-same-origin`: its origin is opaque, whoever opens it and however, so
it has no session, no storage and cannot read PCP's answers. Because that
origin is "null", the files allow any origin to read them, and they alone
carry no `X-Frame-Options` (`next.config.ts`). Browsers give such an origin
no location (Safari always refuses), so `/pages/<id>` is a small page of
PCP's own that frames it: `public/hosted-page/bridge.js`, put into each HTML
file when published, stands in for `navigator.geolocation` and asks
`public/hosted-page/shell.js` around it, where the browser asks the visitor
as for any site. The browser remembers that answer for PCP's address, so for
every page published there. The sandbox also means no cookies or
localStorage, and no `Referer` to other sites.

**Uploads into a store** (`lib/core/store-uploads.ts`, #90): `receive_file`
and `create_upload_link` take `store` and `folder` (a folder alone means
PCP's own store). The store must be one the token reaches whose `save_file`
is not blocked for it (a read-only store has none); the upload page says
where the files go, from a destination encrypted under the link's key
(`upload_link.destination`). The file arrives as any upload does, held
under the link's key, and still becomes a kept result when the token uses
its handle; besides, the slot carries the store (`store_id`) and the folder
encrypted under the vault key (`file_link_store_path:<id>`), and the first
request that holds the vault's key saves it there: `check_upload` (which
answers where each file went, or why not yet), or `after()` on `/mcp` and
the owner's pages, one run per vault at a time, a failure tried again after
five minutes. It writes through the store's own `StorageFolder` (encrypted
or plain, confined, the folder made with its parents), never over a file:
a taken name gets " (2)" and so on. Then the slot keeps the path it got
(encrypted) for `check_upload` until its day is up; a slot that is both
kept and saved drops its bytes, and `claimUploads` marks such a slot
`claimed_at` instead of deleting it. Nothing is saved on a timer, and a
store made read-only since gets nothing. The link's token's folder levels
apply as they are when a file is saved, whoever's request saves it, on the
real path the folder comes to (`pathGuard`): a folder blocked since, or a
link into one, gets nothing, and `check_upload` says why. A folder that
asks takes files only from an upload page, which named it to the owner
(`namedPass`); `receive_file` refuses one, and `save_file` asks.

Kept results themselves stay what they were: `tool_result` rows for a day.
A file meant to last goes into a store with `save_file`.

### Capabilities

Some work an assistant asks for by what it is, not by a tool's name: read
the text in a picture or a scan, fill in or merge a PDF, turn a document
into Markdown or a PDF's page into a picture. Each is a capability
(`lib/core/capabilities/list.ts`, a typed list: `read_image`, `pdf_edit`,
`convert_document`, `generate_image`, `describe_image`) and one of PCP's own tools that every token has
(`read_image`, `edit_pdf`, `convert_document`). The tool does no work
itself: a provider does, one of the token's own tools.

**Providers** (`providers.ts`, pure) are found among the tools the token
can call or ask for (blocked ones are not there; the browser's never
count), by words in a tool's name and description, as search would (OCR,
convert, fill and form, flatten, merge, signature and image), or a word in
its arguments (`do_ocr`, `force_ocr`), never by a vendor's name; a server
registered by a service launched from one of the capability's common items
(its image or source tag, `candidates.ts serverOrigins`) ranks higher, an
allowed tool above one that asks. One provider per server, its best tool;
a service's own tools (status, logs, put_file, …) are never one.
How to call it is read off its input schema: a kept result's handle where
it takes one (an API endpoint's file field, as Docling's multipart
`files`), the handle where it takes base64 (PCP puts the file there), or,
for a tool that takes a path on a server with the #92 file convention
(`put_file(file_path, content_base64)` and `get_file(file_path)`), the file
step: put each file at `/data/pcp/<key>/<name>` (the key a hash of the
operation and the files, so a call the owner allowed once is the same call
when it is made again), run the tool on the paths with its `output_path` in
the same folder, and `get_file` what it wrote, which comes back as a handle.
The step is found by its tools' shape, never by their names alone (a
same-named tool of another shape is no step): where the server was
registered by a service whose definition names a files folder and the
token sees that service's own `put_file` (a handle, a `path` relative to
the folder, `overwrite`) and `get_file` (`path`), those are the step
instead, preferred: the handle goes in as it is, the file is copied in by
the engine (`pcp/<key>/<name>` in the folder), nothing passes through the
MCP server as base64, and its tools take the full path put_file answered.
A required argument the operation has nothing for leaves the tool out; a
file argument named for PDFs takes PDFs only. Options are set where the tool
has them and their enum allows (OCR forced, confidence asked for, Markdown,
images as placeholders).

**Calls** go through `gateway.ts forwardCall`, which run_code's `pcp.call`
uses too: `resolveCall` (blocked, a secret, a handle that is not the
token's), the capability tool's own tier (the owner's choice for it, else
its annotations: Write, since a converter's POST is), a provider tool above
it refused before anything is checked or asked and named with the entry
that runs it, the arguments checked by the one validator, the owner asked
where the level asks (`askCodeCall`, which hands a call they allowed once
its answer), and `runCodeCall` otherwise, paced, its answer a value with
files as handles. Each call is a request-log line of its own under the
capability tool's name. A provider that asks stops the tool: its permission
answer is passed on, with a line saying to call the tool again once the
owner answered.

`read_image` runs every provider (at most `MAX_READ_PROVIDERS`), keeps each
reading with its confidence (`readings.ts`: the text and confidence read off
the answer without knowing the provider), and flags where they disagree
(their words overlap less than `AGREEMENT_MIN`, or they read different
numbers) and a reading below `LOW_CONFIDENCE`; every answer says to check
digits and meter readings against the picture. `convert_document` and
`edit_pdf` (`form_fields`, `fill_form`, `flatten`, `merge`, `sign` with a
picture of a signature; a digital signature needs a certificate and is the
provider's own tool) try providers best first until one does it, and answer
the text, or the PDF it made, as a handle.

`convert_document` with `to: "png"` turns a PDF's page (`page`, from 1)
into a picture: a `page_image` provider, a tool that renders a page to an
image, found by its words (the page one less to an argument that counts
from 0, by its name or description), its answer an image (kept as a handle)
or a PNG it wrote through the file step; the answer is that handle, for
`view_image`, once its first bytes are a PNG, JPEG or WebP (anything else is
that provider failing: "the renderer answered with no picture"). The input
goes by its first bytes too: a picture is pointed to `view_image`, and
anything but a PDF is refused, whatever type it was kept as. No common item does it yet, so its setup answer names none.

`generate_image` makes pictures from a prompt, or changes the ones it is
given (`images`, by handle): a Write tool, the one capability that spends
money, so a repeat is held by the duplicate guard (unlike the others, it
declares no `GUARD_NEVER`). Its providers are `generate_image` and
`edit_image` operations (`providers.ts`): a tool found by its name or
description and a `prompt` argument, with no file input for a generation
and the pictures' own list (never a mask) for an edit. A setting is sent
only where the provider's argument takes it (`inEnum`: a size or quality
its enum lacks is left out and named in `ignored`); a required `model` takes
the schema's own default. The answer is read as a picture by its first bytes
(base64 PCP kept as a file on sight, or an image block) and bounded by
`MAX_GENERATED_IMAGE_BYTES`; a link to a picture is that provider failing.
`store` and `folder` also save each picture through the store's own
`save_file` (`gateway.ts runStoreTool`, the same levels, tier and
validator), checked before anything is spent; a save that fails is said in
`saved`, one that needs the owner hands over their link and says not to make
the pictures again. The common item is an API endpoint
(`endpoints/openai-images/` in the common repository: `CommonItem.kind`
"endpoint", added with the owner's own key on the import page), not a
service.

`describe_image` says in text what a picture shows, or answers a question
about it (`question`, up to `MAX_QUESTION_CHARS`), for an assistant that
cannot look at pictures itself (a voice call shows them as blank
placeholders). It is a capability of its own, not an extension of
`read_image`: that one is OCR and compares several readers, which a vision
model's answer cannot be; a description is one provider's words. A Write
tool like the others (`GUARD_NEVER`: describing one picture twice is no
harm, unlike generating). The file is checked by its first bytes (a PNG,
JPEG, WebP or GIF; a PDF is pointed to `convert_document`'s `to: "png"`)
before any provider runs. Its provider is the `describe` operation
(`providers.ts`): a tool found by what its name or description says
(describe, caption, analyse, ask about, an image, a photo) that takes a
picture as a handle or base64 (never a path in its folder without the file
step), and not one that makes, edits or reads the text of pictures
(`NOT_DESCRIBING`). The question goes where the provider takes one
(`prompt`, `question`, `query`, `instruction`), and `DEFAULT_QUESTION` where
the assistant gave none, so a provider that requires a prompt is filled;
a required `model` takes the schema's own default. At most
`MAX_DESCRIBE_PROVIDERS` are tried best first; its text is read off
`description`, `answer`, `caption`, `output_text`, `response`, `output`,
`text` or a plain text answer (`readings.ts describedText`), a provider that
answers an error or no text failing. The picture leaves PCP for that
provider, which is the owner's choice and the owner's account, so the
capability's page says so.

The owner's own model is the first provider (`capabilities/vision.ts`,
Settings → Image understanding and the capability's page): an
OpenAI-compatible chat-completions API that takes pictures, kept as the
vault's `imageVision` setting (a preset or a typed address, a model, a text
secret by id; the same checks as the AI agent's connection, which it is not
tied to). `upstream.ts imageVisionProvider` is the only place its key is
read: a preset reaches its own public address only, a typed address may be on
the owner's own network, never PCP's own. `describeWithModel` sends the
kept picture (opened by `describe_image` itself, never a pass-only result,
at most `MAX_VISION_IMAGE_BYTES`) as a data URL in one message, bounded in
body, answer and time, and fails only with a fixed reason (`VisionError`),
never the provider's words or the key. It is asked first; where it fails, a
tool among the token's own that describes pictures (the `describe` operation)
is tried, and with neither the answer is the owner's link. The saved setting
is tried once with a one-pixel picture, so a model that takes no pictures is
refused where it is chosen. The token's page counts it as a way to call
`describe_image`, and search no longer says it is not installed. A common
item (a service or endpoint) would be another way, not needed for it: an API
endpoint cannot build the data URL from a handle.

`view_image` (`lib/core/view-image.ts`) is PCP's own Read tool, not a
capability: it calls no provider. It shows the assistant one of its kept
files as MCP image content, so the model's own vision reads it rather than
an OCR reading of its text: a PNG, JPEG, WebP or GIF by its first bytes
(never an SVG, which is text), cropped (in the original's pixels), grey and
as wide as asked, its longest side at most `VIEW_IMAGE_SIDE`, decoded once
into raw pixels (`code/media.ts decodeImage`), then encoded from those
(`encodeJpeg`) as a JPEG that fits an answer inline the way a screenshot is
(`browser/screenshot.ts fitPicture` and `shotLadder`: quality, then size,
down to `INLINE_IMAGE_BYTES`), the request's signal checked between steps. A PDF is refused
with the `convert_document` call that makes its page a picture. A video's
frame is taken by ffmpeg in the sandbox, through a program of PCP's own that
calls `pcp.video.frames` (`runProgram`, no tool callable), only while the
sandbox runner is connected; without it the answer says video needs the
sandbox. The frame is kept as a result of the token's and named, so a closer
look (crop) does not take it again. `read_image` with `include_image` adds
the same picture beside its readings.

**No provider**: the answer is `needs_owner` with reason `setup` and the
capability, a markdown link labelled with the capability's own words, last,
to `/plugins/<id>`, and `noteOwnerAsked`; the assistant calls the tool again
once the owner launched one. That page (`setup.ts capabilityOffers`) says
what the capability is and offers its common items: "Add PCP's common items"
when the vault does not link them (`addCommonRepoAction` with the capability,
which comes back to the page), then "Launch <item>" to the repository's
import page at the common repository's head commit, read on the page's load
(where the owner reads the item whole, picks the SSH server and its secrets),
or a link to the service they have. Search adds a "not installed" line for a
capability its query names (`capabilitiesNamed`) with no provider, search's ref
of a capability tool lists its providers or says there is none, and
read_result's answer for a picture or a PDF names the tool that reads it.

### What PCP can set up: the catalogue

**The principle.** Talking to an assistant is a way to use PCP of its own
(#163). The owner's pages stay fully capable, but anything PCP can do should
be found from the conversation: when the owner asks for something PCP could
do but has not been set up ("I'd like to add my Gmail", "Can you connect to my
printer?"), the assistant says in a sentence what it takes and then does the
work, only ever proposing it: the owner agrees or launches on PCP's page,
asked by link as always.

**The catalogue** (`lib/core/capabilities/catalogue.ts`, pure and static)
lists it beside `CAPABILITIES`: per entry an id, a title, what it does, what
it takes (one sentence, the owner's words), query words, its kind (`builtin`:
the browser, mail and calendar accounts, SSH servers; `common_item`: PDF
tools, Docling, Text Embeddings Inference, Gluetun,
bunq, and Whisper transcription, which has no common item yet), how an
assistant goes about it and the owner's page. Search never reads PCP's common
items from GitHub to find one. Whether a token has an entry is read inside the
request from what that token reaches, never from the rest of the vault
(`catalogue-state.ts setUpEntries`, nothing stored), so a token limited to
some servers learns nothing of the others, and only the service definitions
it reaches are opened: a server of a builtin's kind among its servers (the
browser also needs Chromium on this machine); a service among them, or one
that registered a server among them, whose image or source tag is the
item's (`imageName`: the repository's last path part, without tag or digest,
matched whole against the entry's `images`, so `gluetun-webui` is not
Gluetun); for an entry that provides a capability, any provider of it among
the token's tools (`capabilityProviders`), whoever's server it is; and for
search by meaning only a provider the owner chose on Settings → Search, never
a Text Embeddings Inference service that merely runs.

`search` with a query adds a "can set up" line for each entry the query names
(`catalogueNamed`, every word of a phrase by stem) that the token has not got,
but for one whose capability already has its "not installed" line: what it
does, what it takes, how, and the page as a markdown link. How is
`register_server` for a mail or calendar account; for a common item, the link
to its page, where the owner reads the item and launches it as it is (an
assistant never retypes a common item's definition into `register_server`,
which could drift from it: digest, sign-in, files); the owner's own page for
the browser, an SSH server and a VPN exit, which an assistant never proposes
(`ownerOnly`). A token the owner limited to some servers gets the same line
with `LIMITED_TOKEN_NOTE`, whether or not the vault has it: the owner may have
it already, so ask whether to give this token access before setting up
another. `search` with no arguments lists, per token, the titles of what it
has not got, with the same caution for a limited token, and the instructions
and key rules carry the rule
(`SET_UP_RULE`), as PCP's suggested instructions do from version 8. A common
item that is no capability has its page at `/plugins/<id>` (`itemOffers`,
the capability pages' offers), Whisper's saying there is none yet. After
setup, Home shows three things to say to an assistant until the vault holds
more than PCP's own store and the browser, and so does the sheet that adds
PCP to Claude.

### Descriptions read in a few words, and client profiles

Clients that defer tools show the model very little of each before it is
loaded. Seen in Claude for iOS voice (2026-11-02): every PCP tool deferred
on its own as `name — <description cut at about 80 characters>`, of which
`[Custom connector "…", added by the user] ` takes about 50, so some 25
characters of PCP's own words; the server's `instructions` never reach the
model, nor the annotations, and the model's tool search is by keywords over
names and that text. So every PCP tool's description opens with a verb, its
object and what sets it apart, in the words a search would use ("Search
tools, skills, memory: start here", "Call a Read-tier tool by call_handle",
"START HERE: owner's rules + memories", "Save memories in PCP, not your own
memory"); the rules follow. `gateway-tools.test.ts` checks every opening
against a list of leading verbs and the keyword each needs. Names and
descriptions are the same for every client and every session: a client's
"Always allow" is keyed on them.

What does differ per client is in answers, decided by a client profile
(`lib/core/clients/profiles.ts`): a typed list with the date each app was
last looked at, so adding one is a data change. A profile says whether the
app shows the server's instructions (`mirrorInstructions`), whether it reads
an answer's `structuredContent` and not its text (`structuredAnswers`,
below), and how a link for the owner is written (`linkStyle`; every app known
today reads a markdown link). `claude-ai` (Claude's chat, voice and mobile apps) mirrors,
`claude-code` and `generic` do not, `chatgpt` is assumed to mirror until
observed. `chatgpt`, which Codex counts as too, is the one with
`structuredAnswers`: Codex runs calls from scripts that read
`structuredContent`, so the last step of every answer (`tools/serve.ts`
`withStructuredJson`, after masking) puts the JSON its text is there as well.
Words beside that JSON go under `pcp_notes` in it (a list then under
`result`); an error, an answer in words and one with a picture stay as they
are. Every other app gets it only where the text does not already say it.
`clients/detect.ts` picks the profile per request from what it
carries (`client-hello.ts requestClient`): the client's name from
`initialize`, or from a 2026-07-28 request's `_meta`; then the values of the
headers that label it (`x-anthropic-client`), its user agent, and the name
it signed in with (`api_token.oauth_client_name`). Under the older protocol
only `initialize` names the client, so the last name per token is kept in
memory (bounded) and, past a restart, read from the token's `client_seen`.
The owner can choose the profile per token on its Advanced page
(`api_token.client_profile`, null to detect), which always wins; the page
shows the client last seen ("Detected as": its name, version, profile and
time). `client_seen` is the client's own words about itself, written at
most every few minutes unless it changed, never a request's content or a
header but the client's label, and it is not the request log, which lists
calls.

Sessions are kept in memory too (`clients/sessions.ts`), as /mcp is
stateless: no request needs anything kept from the one before. A client may name the
conversation itself: OpenAI documents `_meta["openai/session"]`, an
anonymized conversation id, on ChatGPT's tool calls (and on nothing else, so
not on `initialize`), and Codex sends `_meta.sessionId` beside its
`x-codex-turn-metadata` (read only beside it, as the name is a common one;
known from reports about Codex, not seen by PCP yet). With one, a session is a token and that conversation,
whatever other conversations or an `initialize` without an id do; only the
id's hash is kept, in memory and on the requests it makes of the owner. It
decides what is said to whom, and which session an "Allow for this session"
is for (below), never more than the token may be allowed.
Without a usable one (visible ASCII, at most 200 characters), a session is a
token and its connection: PCP's answer to an `initialize` carries a random
`Mcp-Session-Id`, which MCP has a client send back on every later request.
PCP never requires it, checks it or ends it, and keeps no list of them, so a
restart or a client that ignores it breaks nothing. Without that either (a
client that connected before, and protocol revision 2026-07-28, which has no
such header), a session is a token and its client, begun again by an
`initialize`; two conversations at once then share one, which is accepted.
Either is forgotten after half an hour without a request. Which of OpenAI's
apps send the id has not been observed: the server log's `[mcp] client` line
says `"conversation":true` (never the id) for a client that does.
In it, PCP says three things once. `search` adds a line of its own, after
its answer, while neither its standing rules (no arguments) nor
`read_memory` `every` have been read ("Owner's rules: call search with no
arguments first."), for a token that keeps memories. For a profile that
mirrors, the instructions' key rules (how to find and call a tool, the
owner's link, check_permission, read_result) are in the standing rules
(for every profile), follow `read_memory` `every`'s answer, or else the
first `search` answer, as a text of its own so a JSON answer stays JSON;
with the owner's own instructions when the token keeps no memories, since
the standing rules give them otherwise. And every answer of PCP's own tools
(`execute_*` and `run_*` among them) starts with a
text naming the token's requests the owner answered that the session has
not heard of, each once (`answeredLead` in the gateway, through
`ServeHooks.lead`, `withLeadText`): in front, so an answer that asks the
owner still ends with its link, and with structuredContent as it was (the
text also in `_meta["gg.pcp/notes"]`). The session keeps where to look
from and the ids it told (`answeredCursor`, `lookedForAnswers`); its first
look reaches back `ANSWERED_WINDOW_MS`, so a conversation begun after the
owner answered still hears of it, and each later one starts
`ANSWERED_SLACK_MS` before the last, skipping what it told by id. A request
`check_permission` read or listed counts as told.

**Session handles** (`clients/session-handle.ts`). Claude's apps name no
conversation, and an `Mcp-Session-Id` is a connection's: chats may share one,
a reconnect renews it, and protocol revision 2026-07-28 has none. So a
`search` that passes no handle PCP knows, from a client that names no
conversation, is given one (`ps_…`, in a text of its own or as the standing
rules' first line), and the assistant passes it as `session` with its later
`search`, `execute_*` and `run_*` calls. Every such search is given one, not
one per session: without it PCP cannot tell a second conversation from the
first. It holds the time it was made, a random number and an HMAC under the
vault key over both and the token's id, so PCP keeps no list and a restart
changes nothing. `detect.ts` checks it with the request; one that does not
fit counts as none. It goes to no tool, log or page, and only its hash is
stored. The things said once keep to the connection, but the answers told
(`answersKey`) go by the handle, and a voice call knows its session by the
handle it last passed as well as by its conversation or connection.

**Helper handles.** A subagent that searches for itself would get a session
handle of its own, and count as another session. So a session makes one for it
first: `make_helper_handle(name)`, a Read tool behind execute, answers with
`psh_<…>_<name>`, which the helper passes as `session`. It holds the session it
was made from as its asker (the hash, so the helper cannot work out the
session's own handle), when that session was first known, a random number and
the name (letters, digits and spaces, at most `MAX_HELPER_NAME_CHARS`), all
under an HMAC with a key label of its own and the token's id. PCP keeps no list
of these either. Which session it is for comes from the call that asks and is
never an argument, so no session can make or claim another's; a call PCP knows
by its connection alone, or not at all, is refused one. A helper that makes one
makes it for the same session. Where a client names a conversation, a helper's
handle goes before it, as an app may give a subagent a conversation of its own.

**Whose request it is** (`clients/askers.ts`). A request keeps which session
asked it (`permission_request.asked_by`: the kind of id and a hash of it), or
null where nothing told. Another conversation's (both named by their client)
is left out of the note and of `check_permission`'s list. Another
connection's, or another handle's, may be this session's own from before it
connected again or lost its handle, and one
of an unknown session may be anyone's: neither is hidden, both are listed
apart under a line saying that another session may have asked (`own: false`),
to act on only with an id the session was given. The same request asked by a
second session is nobody's alone, so it becomes unknown. A subagent that uses
its parent's connection is its parent, and so is one that passes a helper handle:
`asked_by` is then the session's, and the helper's hash and name are kept beside
it (`asker_ciphertext`). The session hears of it as its own, with the helper's
name (`helper`); to the helper only what it asked itself is its own, and the
rest of that session's is told apart (`whoseOfClient`). The request's page shows the owner a
short code of the session, the same for all it asks, with its app's own name
and when it was first seen (`asker_ciphertext`); nothing where unknown.

The note takes one query per answer, on
the token's rows by `decidedAt` (an index of its own); the rows it names
are read in full only when there is something new. A scope without a
client (the owner's pages, tests) says none of these.

## Tool access and the owner's permission

Every token has a level per tool (`api_token_tool_access`,
`lib/core/tool-access.ts`): **allowed**, **blocked**, or, when there is no
row, **ask**. Rows are keyed by the tool's name, so a tool that drops out of
a refresh and comes back keeps its level. Blocked tools are left out of the
instructions, `search` and `list_tools`, and
`execute_<tier>` and `run_<tier>` refuse them. The gateway loads the levels by
token id. A wrapper's tool comes out at the strictest of its own level and
those of the tools it calls (Wrappers, above).

A tool whose level depends on one of its arguments (#232) has a **grouping**
(`lib/core/tool-groups/`, `tool_grouping` and `tool_group`, sealed under the
vault key): a JSON Pointer to the argument, a `canonical` program that turns
its value into an id, a `label` program that turns an id into a name, the
Read tools of the same server those programs may call, and groups that hold
exact ids. A group has a level per token or for all tokens
(`api_token_tool_group_access`, `vault_tool_group_access`), the token's own
winning; with none, the group is inert. `decideLevel` takes the strictest
level of the groups a call's value is in, and the tool's own level when the
value is unreadable (a handle, a secret placeholder, missing), a program
fails, or no matched group has a level; a Blocked tool stays blocked, and a
Blocked group refuses the call before the duplicate guard or any request.
The programs run in a fresh QuickJS (`code/run.ts`, `bare`), and their Read
calls run on the owner's approval of the grouping, not at the token's level.
A request that asks because of a group offers "Always allow" and "Block" for
that group (never "Allow for"). A grouping may be **per value**: it is never
inert for want of levels, and a call whose value no group with a level
decides gets the tool's own level; when that asks, the request offers
"Always allow for <name>" and "Block <name>" before the tool's own answers,
and either writes the token's level on the group that holds just that value,
made for it if none does (`writeValueGroup`). Groups made so are ordinary
groups, bounded apart (`MAX_VALUE_GROUPS_PER_GROUPING`) and kept when a
proposal is saved. An assistant only proposes a grouping
(`propose_tool_groups`, a `tool_groups_change` request shown whole and written
only as shown), never a level; assistants are told only that the level
depends on the arguments.

A grouping can be decided by a list and by several arguments (#246), such as
a mail's `/to`, `/cc` and `/bcc` (`MAX_GROUP_ARGUMENTS` pointers, sealed as
the first `argument` and the `more`, so one from before reads and hashes as
it did). Each item of a list is a value of its own; a missing or null
argument and an empty list have none, and a call with no value at all keeps
the tool's level. The canonical program runs once per distinct value, one at
a time, all of a call's runs sharing one run's time
(`GROUP_SCRIPT_TIMEOUT_MS`); each id takes the strictest level of its groups,
or the tool's when none decides it, and the call the strictest of its ids':
it runs unasked only when every value is allowed and is refused when any one
is Blocked. One item PCP cannot read (a handle, a secret, a `[kept:]`
placeholder, an object, a list in a list), one program that fails, or more
than `MAX_GROUP_CALL_VALUES` values in all makes the whole call unreadable,
never decided by the values it could read. A per-value ask is about every
value no group decides at once: its page names each, and "Always allow for"
and "Block" write the token's level on a group of its own for each of them,
in one transaction, or nothing when they would pass the bound. Where a group
that asks and values no group decides both make the call ask, no answer for a
group or a value would settle it, so the request offers Allow once and
Decline only. The owner's save and `propose_tool_groups` take text, a number
or a list of them at each pointer, and refuse a pointer into a list.

A tool can also have a level for **all tokens** (`vault_tool_access`, the
"All tokens" box on a token's page), and a token's own level wins over it:
the specific line beats the general one. So a token's own `ask` is stored
while there is a level for all tokens for it to override, and is the absence
of a row otherwise. Ticking the box makes the level that applies to that
token now the one for all tokens and removes the token's own; unticking
removes the one for all tokens and leaves the token its level as its own, so
nothing changes for it. The owner's answers to a request ("Always allow",
"Block") write the asking token's own level, as before. The web fetch levels
(above) work the same way.

**Groups of tokens** (`lib/core/token-groups.ts`) put a third layer between
the two: the token's own level, else its group's, else the one for all tokens.
A group is an `api_token` row marked `is_group`, with an empty grant and no
value, so nothing signs in with it and every table and setter that takes a
token's id holds a group's levels too; its members point at it with
`group_id`. Levels are read live. Servers, skills and switches are also read
where there is no vault key (a public link checks `share_files`), so what
applies is written into each member's own columns whenever the group or the
member changes (`token-group-rows.ts applyGroup`), and `group_own` says which
of them are the member's own, which a change to the group leaves alone. A
member kept from a server stays kept from it when its group comes to reach
every one. In a group an own `ask` is always stored, since the group's level
can change under it, and a site the token only met (`access` null) does not
hide its group's line; nor does it go into a group made from that token, since
it would hide a block for all tokens from every token that joins. What a
member left ticked while its group had every server (`picked`) is the group's,
not its own: a group narrowed to fewer takes it away, and the member keeps
only what it was given by itself. Joining replaces what the token had, blocks included,
and ends its "Allow for"s; leaving, or deleting the group, writes what the
group gave into the token, so nothing changes for it. It is the shape shared
memories have: what an assistant gets by asking is its own, and only the
owner's hand changes what is shared, on the group's page or by sharing one of
a token's own levels (`shareWithGroup`).

An assistant may propose who is in a group (`propose_token_group`,
`token-group-changes.ts`): a `token_group_change` request that makes a group
from one token, adds tokens or takes them out, and never names a level. It
always asks, and is no tool call, so the AI agent only advises. The request
holds what each token would gain and lose, worked out from what applies to it
and to the group; the owner's page shows it, the assistant is told none of it
(`ownerOnly`), and the yes works it out again and changes nothing if it came
out differently. `list_token_groups` answers names and who is in which group.

It may also propose a token's name and its end (`rename_token`, `revoke_token`,
`token-changes.ts`): a `token_change` request that always asks and changes
nothing if the token was renamed, revoked or expired since. A token may be the
one that asks, which the page says. The owner's phone is not among them.

An answer that leaves a standing rule ("Always allow", "Allow for", "Allow for
this session" (for that session's requests), or the
same for a site, an exit, scripts at a site or a secret at a site) also
settles the asking token's other waiting requests that rule now covers
(#211): `settleCovered` in `permissions.ts` reads each against the levels as
they stand after the save (`permission-cover.ts`: the gateway's tool levels
with allowances, the site lines, the exit's level, scripts and the hosts they
reach, the secret's lasting allowance), never by comparing names, claims each
as allow-once does (one winner, however many answers race) and runs it as
allow-once runs it, after the answer has gone (`after-answer.ts`), its
outcome led by the id of the answer that allowed it. The owner did not read
a settled call, though, so it runs as one at Always allow does: a browser
site the token has no line for is still asked about, and a wrapper's run is
not an approved one. A call that puts kept
values back (#208), a hand-over, a tab's pace and every proposal stay
waiting, as does another token's request (an answer writes this token's
level only); at most `MAX_SETTLED_WITH` are settled, and the owner's page
names them and counts the rest it covers.

**What a request is for** (`lib/core/ask-why.ts`). Every `execute_<tier>` and
`run_<tier>` takes `why`, one short sentence of at most `MAX_WHY_CHARS`. It
travels with the call in async context, so whatever asks the owner under it
(a tool's level, a site, a secret, a proposal, a call of a program) keeps it
with its request (`why_ciphertext`, sealed). The request's page shows it above
PCP's own lines as the assistant's words, and the owner's phone gets it with
the `approval`. It is not part of `args_hash`: the same call with other words
finds its row, whose first words stay; a change folded into a request
replaces them, or clears them when it gives none. Nothing decides by it: the
AI agent's review is not given it, and a call without it asks as ever.

A call to an "ask" tool becomes a `permission_request` row
(`lib/core/permissions.ts`): the
arguments encrypted under the vault's key with the row id as associated
data, what the assistant said the call is for (`why`, above), a hash of the
call so the same call asked twice finds the same row
(`args_hash`: an HMAC of the kind, target and canonical arguments under a key
derived from the vault's, prefixed `h1:`, so the column and a backup's copy
cannot confirm a guess at the arguments; `keyedHash` in `crypto.ts`, as
`target_key` and call handles are made), and a day to answer. The result is text for the assistant: what was asked,
the link to `/permissions/<id>` to end its reply with, and to call
`check_permission` on the owner's next message, whatever it says. The signed-in
owner answers on that page, and only there (the header's bell lists every
request still waiting, `listPendingRequests`, and links to each); `decidePermission()` claims the row (pending to running, one winner)
and runs the call once. "Always allow" and "Block" also write the tool's
level. The page waits for a run only a moment (`ANSWER_WAIT_MS`,
`lib/server/answer-wait.ts`): Next sends a page's Server Actions one at a
time, so a longer run goes on in `after()`, with the answer saying that it
does, and the request's page reads itself again until it has ended. A run lives in PCP's one process, so a request still marked running
as PCP starts, or in a restored export, has nothing running it:
`endInterruptedRuns` (`permission-close.ts`) ends it as failed with no
stored outcome, which reads as "it may have run", and `storeOutcome` does
the same for a run whose outcome could not be stored. Never by age: a
request settled by another answer may wait long for its turn.

An assistant can take back a request of its own token's while it is still
pending and unexpired (`withdraw_request`, `withdrawPermission`): one
update from pending to `withdrawn` (`closePendingRequests` in
`permission-close.ts`), so it and an answer racing it cannot both win, and
another token's request reads as none at all. Nothing runs and nothing is
written for it; in particular a memory to share is not kept for the
assistant, as the owner's Not now would. A hand-over's tab goes back to the
browser tools (`finishHandover`). The bell drops it (it lists pending rows
only), the request's page says "Withdrawn by the assistant", and the Log
shows the call that asked as withdrawn. `check_permission` with no id lists
the token's own requests still waiting (id, kind, title, age and link),
then those the owner answered in the last hour (`ANSWERED_WINDOW_MS`, at
most `MAX_ANSWERED_LISTED`, newest first: id, kind, title, when, and the
first line of what `check_permission` with its id says), and only reads.
Answered means running, executed, failed or declined, with `decidedAt` as
the time; a request withdrawn or closed is not an answer of the owner's.

What waits for the owner is one queue, oldest first
(`lib/core/owner-queue.ts`): the requests from live tokens
(`waitingRequestsWhere`, `WAITING_ORDER`, which the bell, Home and a
token's page all read) and the changes linked repositories left for
review, by when each started waiting. `queueHref` is the one place that
says where each is answered. Once the owner answers one, the answer's
action returns `nextPendingRequest` (the oldest other one, or none) and the
page (`components/answer-queue.tsx`) follows that link, carrying what came
of the answer above the next request, or says nothing else is waiting. It
only opens a page: the next request waits for its own answer. The bell's
count drops the moment the owner answers and comes back if the answer
fails; every answer revalidates the dashboard's layout, so the count PCP
reads next agrees.

The page shows a call's arguments one line each, and a long value is cut
there, saying how long it is; Show everything under the lines has each
argument whole, which is what runs when the owner allows it
(`argsInFull` in `permission-rules.ts`; web fetch's headers and body the
same way). Both write out what does not show on screen (`\u202E`), and a
line writes out a value's newlines too (`visible`), so nothing an assistant
sends can turn the text around, hide in it or pass for a line of the page's
own.

"Allow for" (15 minutes, an hour or eight hours, `ALLOW_FOR_MINUTES`) writes
no level: it leaves an allowance (`lib/core/allowances.ts`,
`api_token_tool_allowance` and `api_token_site_allowance`), the token, the
tool or site, and when it ends. It is read only where the levels come out
at "ask" (`loadGatewayServers` for tools, which `execute_<tier>` and run_code
both go through; `resolveFetchAccess` for sites, which web fetch and the
browser's page gate both go through) and lifts that to "allowed" until it
ends. It never lifts a block, and when it ends the levels decide as they
were, so a token's own "ask" over an "allowed" for all tokens asks again.
It covers every session of the token, which the page says.

"Allow for this session" is offered beside it on a tool's call where PCP
knows the one session that asked (`isOneSession`): a conversation its client
names, or a session handle; never a connection, nor a request two sessions
asked. It covers the session's helpers too, and one given on a helper's request
covers the session, which the page says before the owner chooses. It leaves a row in `api_token_session_allowance` (the token, the
session's hash, the server and tool), read as the other is and only for that
session's requests, and ends after `SESSION_ALLOW_MINUTES` (eight hours), as
nothing says a session is over. The conversation id is its client's own word,
so another client that holds the token could name it too: like every
allowance it divides what the token may do, and gives the token nothing its
owner did not allow it. The token's page lists
them, and the owner can end one early; copying access removes the target's,
cleanup removes the ended ones, and an export carries none (like kept
results, they belong to the tokens a restore replaces).

Nothing can wake an assistant from outside its conversation: an MCP server
cannot start a turn, and an answer on PCP's page reaches no app. The link
has to be the last thing in the assistant's reply, with no tool call after
it: Claude's apps fold the text an assistant writes before a tool call into
that call's row and show a summary of their own, so a link followed by
`check_permission` in the same reply was often never seen. So the result
says to end the reply with the link (`owner-link.ts: linkLastText`, the link
on its own last line as a markdown link whose label names the action, such
as `[Allow gmail-imap/send_email?](…)`: an app that reads the reply aloud
says the label rather than an address of ids, so the bare address is never
to be pasted). An assistant may keep working after a call that asks, and
gather several links in one reply: it puts every one of them at the end,
each on a line of its own, and calls no tool after them (`OWNER_LINK_RULE`).
The result also says to call `check_permission` on the owner's next message,
whatever it says, before sending the link again or assuming the request is
still open (`owner-link.ts: nextMessageCheck`): the owner's words rarely say
whether they answered, and an assistant that waited to be told sent links
again for requests already decided. Where the owner sees the link while the
assistant works on (a background task, a voice call whose link went to the chat
as a message of its own, or a turn in an app that shows progress messages as
they are written), it is told to send the link there and keep that check running
instead, without sending the link again, so the owner need not say they are
done (`backgroundCheck`). Codex is the last kind: it folds progress messages away
only when the turn ends, after which nothing wakes it. So within a turn the
assistant waits about ten minutes, then ends its reply with the link, and the
next message is the check again. Nothing a client sends says whether it can, and it
differs between surfaces of one app, so the assistant judges it and falls back
to the next message when unsure. In case they are still on it, the check holds the call while
the request is open (`waitForOwner`, `@kaperkunde/mcp/owner`: up to 45 seconds, under the
minute at which clients and proxies give up, checking every second, and
dropping out when the client goes away) and answers as soon as they have.
Which app is on the other end decides whether a link may come before a
tool call, and PCP is only told when a client connects: the gateway writes
each `initialize` to the server log (`[mcp] initialize`, from
`lib/core/client-hello.ts`: the client's name, version and capabilities, the
user agent, and header names, never another header's value), not to the
request log. Claude's connectors keep calling a stateless server without a
new `initialize` (none came after PCP restarted), so the first request from
each token with a new user agent or set of header names is written too
(`[mcp] client`, with its method). Under protocol revision 2026-07-28 there
is no `initialize` at all: each request names its client, capabilities and
protocol version in its `_meta`, which that line carries, with the values of
`x-anthropic-client` and `mcp-protocol-version`.
An OAuth server that needs signing in (a call to it, or one the owner just
agreed to add) answers with a link to its page in PCP, handed over the same
way, where Connect starts the sign-in; `check_server`, called on the
owner's next message the same way, says whether it is connected, waiting
the same way, and its tools are read (`check_upload` for an upload link
likewise). A server that needs a client from the owner first (status
`client_required`) gets the same link; its page says what to create.

The client's own prompts (form and URL elicitation, with `input_required`
rounds) and an MCP Apps panel in the conversation were tried and dropped.
Claude's apps declared both kinds of prompt and left them on "Loading…"
until the call timed out
([anthropics/claude-ai-mcp#1085](https://github.com/anthropics/claude-ai-mcp/issues/1085)).
They mounted a declared panel for every result of a tool, rebuilt it from
the original result whenever the conversation was shown again (the first
question again, after it was answered), did not let a rebuilt panel reach
PCP, and did not act on `ui/message` or `request-teardown`. A link at the
end of a reply works in every client.

That is about prompts to the owner's apps. PCP as a _client_ of Google's
Workspace MCP servers does answer elicitation, and only there
(`upstream.ts upstreamClient`, `google/approval.ts`): those servers speak
revision 2026-07-28 (negotiated, not pinned: People's still answers
`server/discover` with "Method not supported" and gets the 2025 handshake,
with the same capability) and withhold data or refuse a call (JSON-RPC -32021)
unless the client declares form elicitation, then answer some calls with
`input_required` and an `approval_choice` form. A call reaches them only
after the owner's levels allowed it, or the owner said yes on PCP's page,
so that gate is the confirmation: PCP answers `ALLOW_ONCE`, never one of
Google's standing rules (`ALLOW_*_ALWAYS`; PCP's levels are the standing
rule), and declines any other form or a URL request, the assistant being
told so with Google's words quoted as untrusted text. Nothing reaches the
owner's app. A Google tool list without the revision's cache hints is read
as having them absent (`google/wire.ts`); every other server keeps the 2025
handshake and declares no client capability.

A Google product's `scopes` are what its server needs to exist; `extra`
scopes (`google/products.ts`: Gmail's filters) are asked for with them but
only some tools need them, so a sign-in without them keeps its servers and
the Google page shows the permission as waiting. A call Google refuses for
want of a scope PCP asks for and was not granted is a `forbidden` tool error
with the link to that page (`google/permission.ts`), and the server's status
stays as it was.

`propose_tool_access` lets an assistant suggest levels for its own token,
many at once (`lib/core/access-requests.ts`): each change names a server,
tool names or `*` patterns (none for the whole server) and a level, later
changes winning, so a catalogue of hundreds of tools can be set in a call.
Blocked tools stay hidden: no name or pattern reaches them. The proposal is
a request of kind `access` holding one level per tool that would change;
the assistant is told those tools by name, by server and level
(`listAccessLevels`, up to `MAX_LISTED_TOOLS`), to check its patterns. Its
page fills the levels in over the token's current ones and marks each
change; the owner can change any of them, and only their save there writes
anything (`applyAccessRequest`, once). The kind's only decision is "Not
now", and `decidePermission` refuses any other, so an assistant cannot raise
its own access. `check_permission` waits for the save as for any answer and
says what was saved, and how it differs from what was proposed.

With `phone` the levels are for the owner's phone, by its token's name or `""`
for the only one (`resolvePhoneProposal`). The request stays the assistant's
and names the phone (`phone` in its input); the page, its checks and the save
are about the phone's token, and nothing is saved once that is revoked or
expired. The assistant may not reach what the phone does, so it names each tool
exactly and learns only whether that would change: no pattern, no list of the
phone's servers, and a blocked tool reads as not there. Levels only, since a
tier and the AI agent's rules are every token's. No other token can be named.

`register_server`, `create_wrapper` and `update_wrapper` take the same kind
of proposal with what they propose (`tool_access`,
`lib/core/proposed-access.ts`): entries of tool names or `*` patterns (none
for every tool), each with a level for the calling token, a tier, or both,
later entries winning field by field. It rides on the request itself
(`proposedAccess` on its input) and is shown, filled in and editable, in the
same page as the approval (`components/proposed-access-editor.tsx` inside
the decision); the yes sends what the owner left there
(`decidePermission`'s `access`, checked by `checkChosenAccess` before the
row is claimed, so a mistake leaves the request open), and nothing else
writes it: an answer without it writes no level, and the token's page sends
the owner to the request's page for one that has a proposal. Where the
tools are known before the server exists (a wrapper's tools, an API
endpoint's operations from the schema the owner is shown, a mail or calendar
account's fixed tools, `register-access.ts`) the proposal is one rule per
tool and a name that matches none of them is refused before the owner is
asked; a tool the token has blocked is hidden, as for `propose_tool_access`.
Where they are not (an MCP server by its address, one that signs in with
OAuth, what a service registers) the rules stay patterns, which the owner
can change, remove or add to. On the yes, `settleChosenAccess` writes them
through the access request's own checks and writes (`checkAccessLevels`,
`checkAccessTiers`, `writeAccessLevels`, `writeAccessTiers`, so tiers go
through `setToolTier` on the definition) to the tools the server has; with
none yet, they are kept on the server (`mcp_server.pending_access`: the
token's id and the rules, no secret, sealed as text under
`mcp_server:<id>:pending_access`) and `upstream.ts syncServerTools`
applies them once, after the first read that finds tools, and clears them
(over the stored text it read, so only one that applies them).
Applied later, they leave alone a tool the token has blocked since, and give
a revoked or deleted token nothing. With no proposal the approval reads as
before: a new server's tools ask the owner first, for every token.

`register_server` takes a secret's name, never its value, and always asks:
otherwise an assistant could point a stored secret at an address it chose.
Once the owner agrees, PCP adds the server (or the mail account: `executeRegister`
has a branch for each of the three kinds), adds it to the asking token when
that token is scoped to chosen servers, and reads its tools, or hands back
the link to connect it for OAuth. With `openapi_schema` or `openapi_url` the
request is an API endpoint instead: the gateway has
`endpoint-admin.ts: prepareRegistration` read the document before asking (so the owner is only asked about something that
works, and sees its address, tool count and operations), and
`executeRegister` creates it from the same text with
`createApprovedEndpoint`: on, public addresses only. An MCP server is made
public-only too (`mcp_server.public_only`, as for an endpoint): every request
PCP makes for it, the MCP transport's and its OAuth discovery, registration
and token requests, goes through `upstream.ts: serverFetch`, which sends it
over `openapi/transport.ts` with the address checked as the socket connects,
refusing private, loopback, link-local and PCP's own addresses. A redirect
is followed (`checkedFetch`) with each hop a request of its own that is
checked again, so it cannot lead past the check. The MCP transport's requests,
which carry the server's sign-in, follow one within the server's origin only
(or from http to https on the same host), for every MCP server: the SDK's
rule, which asks for each redirect back (`redirect: "manual"`). One to
elsewhere is an error that names the address. The owner clears
it with the "Public addresses only" switch on the server's page (outside
Advanced, `#public-only`), for a server on their own network; a server the
owner adds is not public-only unless they tick it on the add form.
Before the owner is asked, the server's host is resolved and a private or
local one is flagged on the approval page (an owner-only line, as for a mail
account). A request flagged so (an MCP server's resolved host, or an
endpoint's literal private base URL; never a mail or calendar account) offers
"Allow private addresses" on its page, off (`PermissionView
offersPrivateAddresses`): ticked, `decidePermission`'s `allowPrivate` makes
the server with `public_only` off; left alone, or on a request not flagged,
it is public-only whatever the stored arguments say. register_server has no
argument for it, so nothing an assistant sends sets it. Approved and left
public-only, the outcome ends with the link to the switch.
Requests are deleted at boot a week after they expire.

## The owner's AI agent

The owner can connect a model of their own (#237, `lib/core/agent/`,
Settings → AI agent) through any OpenAI-compatible chat-completions API:
presets for OpenAI, OpenRouter and Anthropic's OpenAI-compatible endpoint,
or an address they type. It is the vault's `aiAgent` setting, sealed like
every setting. The key is one of the owner's text secrets, read only in
`upstream.ts aiAgentProvider` and sent as a bearer header to that address
alone: a preset's public addresses, a custom address anywhere but PCP's
own (a model on the owner's network is the point of one). The Anthropic
preset takes an API key from the Claude Console; a Claude subscription's
sign-in token is not something PCP asks for or sends. What the provider
answers is read as untrusted, bounded JSON (`agent/client.ts`), and a
failure is said in PCP's words (`AgentError`), never the provider's text,
which could echo the key.

Its one feature so far reviews permission requests. Every waiting request
gets a review, handed on after the answer that made it (`afterAnswer`) or
found by the next look from `/mcp` or the owner's pages
(`agent/trigger.ts reviewWaiting`, throttled, a few at a time) or by the
request's own page; never by a timer, since only a request holds the vault
key. The model gets the request as the owner's page shows it, marked as
untrusted data and masked as any answer to the token is (`maskKeptText`),
and may call the Read tools the owner ticked for it, and PCP's web search
when ticked. It works on one token's request, so it reaches no further
than that token: only the picked tools the asking token reaches and is
not blocked from (nor from a group of them), and web search only for a
token that has it. Each is checked Read and in the token's reach again
when called (a tool moved to Write since, or blocked since, is refused),
refused with a handle or a placeholder in its arguments, paced and gated
as every call, its answer masked and clipped, and a request-log line
`ai_agent` for each. It also sees the list of tools it could be given
for the request (#251, `agent/catalogue.ts`: the Read tools of those kinds
the asking token reaches, and web search for a token that has it; never a
Write tool or one past the token, which it could never be given), through
PCP's own `pcp_find_tools` and `pcp_describe_tool`, which call nothing, and
asks the owner for one through `pcp_request_tools` with a reason. Asking
grants nothing: the ask is kept on the review (a review that asked never
approves), the request's page shows it unticked beside the rest of the list
(with a search box, as Settings has), and only the owner's save there
(`agent/grant.ts grantReviewTools`, a tool still in the list for that
token) adds it to their picks, after which the request is reviewed again.
The owner's instructions per tool (#252, `agent/tool-rules.ts`, an
`agent_tool_rule` row per server and tool, the name a keyed hash and
`{tool, instructions}` sealed with `agent_tool_rule:<id>`) go into the
system prompt of every review of that tool's calls, outside the request's
tags and named as the owner's; they are written only from the owner's
pages (a token's tool row, Settings → AI agent, a request's page) and are
in the export and `wipeVault`. For a tool call `submit_review` also takes
`instructions`, kept on the review as `suggested`, cleaned and bounded,
which the request's page fills its box with when the tool has none: model
output that untrusted text may have shaped, written only as the owner
leaves it and saves. The same save may put the asking token at Agent
approves for the tool (`agent/request-rule.ts saveReviewRule`, through
`setToolAccess`; never for a tool with a grouping, which the agent never
approves). With that press, a decision the agent already made on the
request as it stands is taken without asking the model again
(`agent/review.ts applyReview`: a call it recommended runs through
`approveByAgent`, any other stays the owner's), when it was made under the
instructions just saved (the review keeps the ones it `followed`) or they
are the ones it suggested, unchanged. Otherwise, and when only the
instructions are saved, the request is reviewed again, and it may approve
it.
The same rule says whether the agent reviews the tool's calls at all (#254,
`review: false` in the sealed rule; a rule from before reads as on): with it
off, `runReview` leaves the request before it takes a slot or a claim, the
catch-up (`trigger.ts reviewWaiting`) passes such requests by, and
`permission-cover.ts agentCovers` says no, so a review that was under way
when the owner turned it off approves nothing. Off is the owner's at one
press, below the review on the request's page whether a review runs or not
(`request-rule.ts setRequestToolReview`), and the agent may suggest it
(`submit_review`'s `stop_reviewing`, a call's only, kept as `suggestOff`
and shown as that same button); a review that recommends approving may
instead suggest always allowing the tool (`always_allow`, kept as
`suggestAlways`), a line that names the page's own Always allow answer,
shown only where that answer is for the tool itself and the tool is not
Destructive (`request-rule.ts alwaysOffered`), and never from a review that
was cut short or asked for tools; on is the owner's press there or on a
token's page, and Agent approves from the review turns it on. An
assistant proposes rules in bulk only through `propose_tool_access`
(`auto_review` and `instructions` per change, never for PCP's own tools):
kept on the access request with the rule each tool had (`was`), shown
whole and editable beside it, and written by the owner's save only while
each tool's rule is still that (`access-requests.ts checkAccessRules`).
Proposed instructions are kept even where they match the owner's, so a
proposal cannot test for the owner's text.
A review may end without a recommendation (#263): `defer_to_owner`, offered
on every turn with a one-sentence reason, ends it at once and wins over
anything else asked in the same turn; PCP ends it the same way when an
answer cannot be read once more (a reply cut at the output limit, text in
place of a call, a shape it cannot parse) or the turns run out. Each is
stored as `needs_you` with `deferred` (`agent`, `unreadable`, `steps`), so
it never approves. The last turn offers only `submit_review` and
`defer_to_owner` and comes early: after the agent asked the owner for a
tool, or once the time left is under two of its slowest turns. Only the
provider failing (HTTP, unreachable, a turn past the deadline) is kept as
failed. `submit_review` is read loosely only where that cannot approve
(a recommendation's case, reasons as one string, no summary for anything
but approve); approve is the word itself. Each review keeps its numbers
(`stats`: time, turns, tool calls, tokens, how it ended) sealed with it and
logs only those, never the request or the model's words.
A review stops once its request no longer waits (`agent/stop.ts`): what
ends a request (the owner's answer, the assistant withdrawing it, its tab
closing) aborts the model call under way in this process, without waiting
for it, and every review reads whether its request still waits before each
turn and tool call, which also covers another process, an expiry and a
token revoked or expired meanwhile (its requests wait for nobody, so none is
reviewed, by the catch-up or its page either). A tool
call under way ends on its own, so the stop never counts against a server
at the gate. It is kept as `stopped`, never as failed, and still counts in
the token's reviews an hour, since it spent the owner's credit: asking and
withdrawing is no way past that limit.
The request and each tool answer sit inside tags
named with a random value of that review's, which the system prompt
names; tag-like text inside is spelled out first, so untrusted text
cannot close its block. A token's requests get at most
`AGENT_REVIEWS_PER_TOKEN_HOUR` reviews an hour, and a vault at most
`AGENT_REVIEWS_AT_ONCE` at once; one past either is kept as failed for
that reason (not counted, `attempts` 0) and the owner decides as with
Ask, or presses Review again later. It ends by calling
`submit_review` (summary, recommendation, reasons, risks); no
`tool_choice` is forced and no temperature sent, since some models refuse
either. A run is bounded by its steps, its time and the calls a step may
make; one that went past a bound is `cut`. It reads at most
`AGENT_MAX_REQUEST_TEXT_CHARS` of the request; a longer one is cut there and
its review kept with `requestCut`, which the agent is told and the page says:
such a review only advises, and the call stays the owner's. Of a
`propose_tool_access` request, whose lines only count the tools, it is given
what the page lists (`access-requests.ts describeAccessReview`): each tool by
name with its level and tier now and as proposed, what would become Allowed
first, and each proposed rule for its own reviews whole. The review is a
`permission_review` row, sealed under the vault key with the request's id
as associated data, keyed by the request's `args_hash` (a changed request
reads as stale and is reviewed again), claimed so two processes never run
the same version, and deleted with its request. Only the owner's page
shows it; nothing an assistant reads carries it.

A tool's level can be **Agent approves** (`agent`, beside allowed, ask and
blocked). Everywhere but one place it is ask: the request is made, the
assistant told to wait, and the owner can answer as ever. The one place is
`permissions.ts approveByAgent`, after a review that recommends approving,
while the agent is still set up and reviewing: it claims the request
(`via` "agent"), so it and the owner's answer cannot both run it, and runs
it as allow-once runs it, the outcome led by a line saying the owner's
agent allowed it. It is never an approved run: a wrapper's inner call that
asks stops it, and the duplicate guard watches the wrapper's Write and
Destructive calls. It does so only for a plain call
(`permission-cover.ts agentCovers`): never one that puts kept values back,
one a group asked about or of a tool with groups, one whose arguments name
a kept result, one to a server switched off or not connected, or one whose
tool is no longer at Agent approves for the token; never for a revoked
token, a request that changed since the agent read it, a review cut short,
or past `AGENT_APPROVALS_PER_TOKEN` approvals a token an hour, counted from
the requests answered `via` "agent" once claimed (past it the claim is
given back). A wrapper's
inner calls still ask as they would, and so does a browser site. It writes
no level and settles no other request. Proposals of every kind get a
recommendation only.

## Reports about PCP

A problem with PCP or an idea for it (`lib/core/support/`) is a
`support_report` row: its text sealed under `support_report:<id>`, and a
keyed hash of what makes it the same report, unique in the vault. It comes
from the owner (the Support page), an assistant (`report_problem`) or the AI
agent (`agent/trouble.ts`: a function a review may call, or PCP itself when a
review fails inside it). `scrub.ts` takes out addresses, hosts, email
addresses, credentials, ids and the owner's names, and for the agent's words
the request's arguments; it is a heuristic, so the owner reads the whole
outgoing text, and a send goes through only while its hash (`basis`) is the
one they were shown.

PCP ships no key. By default, on the owner's press, PCP posts the text to the
app of the support page, whose Kaido takes reports without one (`send.ts
pageReportsUrl`: `/<org>/<app>` in the page's address). An email address goes
along only as the owner's page shows it, in a field they can change or empty:
filled in is the setting's `email`, from setup (optional there, `setupAction`),
the Support page, or an earlier send with `remember`. While there is none,
`knownEmails` offers the one given for HTTPS and those of their servers, which
were given for something else and so are never filled in. Where Kaido first wants it confirmed, the
report is `sent` with `confirm` set: it arrives once the owner opens the
mailed link, which PCP cannot see, so its page can send it again. The same
words and address go under the same `Idempotency-Key`, so a second try is not
a second report. The owner's browser can take the text to the page instead,
offered where the page's address names no app or a send failed. A report that
arrived keeps the host, its number and whether it `joined` an older issue: a
Kaido asked with a key says so, else PCP knows it only from another report of
the vault with that number there. With an address and a text secret
of theirs (the vault's `support` setting, the secret a `setting` use), PCP
posts it to that Kaido's intake API (`send.ts`, the header from
`upstream.ts supportEndpoint`), with a random id as the reporter. A report the
owner read and let go, by Send or by allowing an assistant's `send_report`
themselves (`CallOptions.ownerAllowed`), then says `reporterTrusted`, which
Kaido counts only for a key an admin there allowed to say so; one that a level,
the AI agent or "by themselves" let go never does, since nobody read it. A
Kaido from before that field answers 400, and gets the report without it. Only then
can the agent's reports be set to go by themselves, and those leave out
everything the model wrote, since a request it read may have shaped it.

What the owner reports in the voice app goes the same way, by the same setting
and with its `email`, but at once (`voice/problems.ts`): they read it on the
phone and pressed Send there, so it asks for no second press, says
`reporterTrusted` with a key, and leaves no row. Its text goes through `scrub.ts`;
its log files go in the intake's `logs` field as the phone showed them, and
Kaido takes secrets and email addresses out before it stores them. A Kaido from
before that field answers 400, and gets the report without its files.

`report_problem` is no permission request: it never leaves a standing answer
and has nothing to run. It answers `needs_owner` (reason `report`) with the
page's link, and called again with the same text says what came of it. The
bell counts waiting reports as one notice.

What an assistant may do with a report that waits is up to levels, as for any
tool: PCP Support (`support/server.ts`) is a server of PCP's own (kind
`support`, as PCP Voice is), made with the first report an assistant writes or
when the owner opens the Support page. `list_reports` and `read_report` read,
`send_report` sends and `discard_report` discards one, each at ask until the
owner chooses otherwise. They reach the reports the calling token wrote, or
every assistant's with the setting's `shared`; never the owner's or the AI
agent's, whose words only the owner lets go. A send or discard names the
`basis` that was read as its `version`, so it does nothing once the text
changed. The request's page shows the whole outgoing text and the host it goes
to, the host to the owner only. A send takes the row's status first, so of
several at once one goes out; failed, it waits again, and the answer links the
report's page. It carries the email address of the setting (`email`), which no
answer or request repeats. Assistants' reports leave at most
`SUPPORT_ASSISTANT_SENDS_PER_DAY` times a day. A trouble the agent names is kept
once per kind, request kind, server and tool, a few a day; noting one never
fails a review. Rows go after 90 days with the cleanup, are never exported,
and are in `wipeVault`.

## Settings an assistant proposes

An assistant reads and proposes a short, closed list of the owner's
settings (#264, `lib/core/settings-changes.ts`): the AI agent's model, steps
and time limit; the image model's provider, model and key; web search's
provider and key; search's embeddings model and what it embeds; the
browser's time zone and language; the default time the duplicate guard
remembers a call, and one tool's own; the cleanup's schedule and how many
days of the log are kept; the machine's resources; the update check and its
channel; the skills of voice calls; and the asking token's own instructions. `get_settings` (Read) answers each with its value now in
words, its bounds or choices, and whether it can be proposed yet (the AI
agent's and the embeddings' only once the owner set them up), with a key by
the secret's name only for a token that may list secrets (else "set").
`propose_settings_change` (Write) is a `settings_change` request that
always asks, whatever the token's levels, and that the AI agent never
answers (`approveByAgent` takes calls only): each setting before and after
in plain words, what it affects, the assistant's note on why, and a
warning where a secret would be sent to a provider; the new values are
filled in and editable beside the approval (`checkChosenSettings`), and the
yes (Save the settings; Not now; never a standing answer) writes them
through each area's own checks and writes (`checkAgentConnection`,
`checkWebSearchConfig`, `checkEmbeddingsConfig`, `checkBrowserRegion`,
`setDuplicateCallDefault`, `setDuplicateCallWindow`, `saveCleanupConfig`,
`saveResourceConfig`, `followChannel`, `saveTokenInstructions`) only while the settings shown are as they were
(`basis`). A key is named by the secret's name and found through
`resolveSecretRef` with the `setting` use and the setting as its consumer
(`secret-uses.ts SETTING_USES`): a key outside its scope is shown as "also
allows" and the owner's yes is the grant, as their pick on Settings is. A
setting that sends a key is a use of it in `secretUses` (the AI agent,
image understanding, web search, search's embeddings, Support), so the Secrets page
names it, a deletion waits until the owner changes the setting, and the
setting stays in the key's scope while it sends it; a provider at the address PCP
names itself (a preset) may be proposed with it, and changing the provider
needs its own key, so no key goes to another provider. An address someone
types, a server or a service is never proposed (search's embeddings
connection, a SearXNG address, a custom image model), and neither is
anything the owner alone changes (`OWNER_ONLY_SETTINGS`): the password,
recovery key, Touch ID and sessions; secrets' values; credentials and
public-only; how the machine is reached (dynamic DNS, HTTPS, pcp.gg, the
public address); export, restore and deleting the
vault; the persistent browser profile; every level and a token's options;
the AI agent's connection, tools, instructions and on switch; and pacing,
which is the floor an assistant's own pace never goes below.

A tool's own time is a change with a key per tool
(`repeated_calls_tool:<server id>/<tool>`), named only for a tool the token
reaches that is not blocked and that the guard watches; `get_settings` lists
the ones the owner set among those (`repeated_calls_tools`). Resources left to
PCP show what it picks on this machine. A shorter log, a check turned off,
develop's channel and a tool never held back each carry a warning. The
instructions are shown whole, now and as proposed, and are only ever the
asking token's: there is no text shared by every token's instructions, and
what every assistant should read is a shared memory (the `memory` tool's
`every`).
