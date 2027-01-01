# PCP's own authorization server

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Letting assistants sign in: PCP's authorization
server](../../../ARCHITECTURE.md#letting-assistants-sign-in-pcps-authorization-server).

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
