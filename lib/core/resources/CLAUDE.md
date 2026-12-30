# Limits on the machine

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Data on disk](../../../ARCHITECTURE.md#data-on-disk).
Related rules: [lib/core/cleanup/CLAUDE.md](../cleanup/CLAUDE.md).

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
