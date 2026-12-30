# Host settings and how PCP is reached

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Reaching PCP: pcp.gg, dynamic DNS and
HTTPS](../../../ARCHITECTURE.md#reaching-pcp-pcpgg-dynamic-dns-and-https).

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
