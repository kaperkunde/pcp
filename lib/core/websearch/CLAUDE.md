# Web search

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Web search and PCP's own tools in
programs](../../../ARCHITECTURE.md#web-search-and-pcps-own-tools-in-programs).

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
