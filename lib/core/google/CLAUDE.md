# The Google sign-in

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Connecting OAuth
servers](../../../ARCHITECTURE.md#connecting-oauth-servers).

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
