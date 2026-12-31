# PCP Log

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Cleanup and the
log](../../../ARCHITECTURE.md#cleanup-and-the-log). Related rules:
[lib/core/cleanup/CLAUDE.md](../cleanup/CLAUDE.md).

- PCP Log (`lib/core/log-server/`, kind `log`, an ordinary server's tools at
  the owner's levels, one per vault, always there): `read_own_log`, allowed for
  all tokens when it is made, and `read_other_logs`, ask to start. Which lines
  a token gets is decided by its own id, never by an argument. Another
  assistant's line is its name, the tool, time, outcome and duration: never the
  error, secret, site, exit or request, nor a filter that would tell of one.
  The AI agent's lines (`ai_agent`), a phone's and a deleted token's are in
  neither. A new field gets a test (`log-server/server.test.ts`).
