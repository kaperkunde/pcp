# The request log and the cleanup

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Cleanup and the
log](../../../ARCHITECTURE.md#cleanup-and-the-log). Related rules:
[lib/core/log-server/CLAUDE.md](../log-server/CLAUDE.md),
[lib/core/resources/CLAUDE.md](../resources/CLAUDE.md).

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
