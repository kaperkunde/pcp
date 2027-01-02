# What an assistant may propose about access, settings, servers and tokens

Read with the root [CLAUDE.md](../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Settings an assistant
proposes](../../ARCHITECTURE.md#settings-an-assistant-proposes) and [Tool
access and the owner's
permission](../../ARCHITECTURE.md#tool-access-and-the-owners-permission).
Related rules: [docs/rules/token-groups.md](token-groups.md).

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
  check and its channel, whether voice calls are measured, the skills of voice calls (only ones the token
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
