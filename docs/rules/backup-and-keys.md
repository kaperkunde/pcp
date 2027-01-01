# Export, restore, deleting the vault and Touch ID

Read with the root [CLAUDE.md](../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Export and
restore](../../ARCHITECTURE.md#export-and-restore) and [Touch ID in the Mac
app](../../ARCHITECTURE.md#touch-id-in-the-mac-app). Related rules:
[lib/core/network/CLAUDE.md](../../lib/core/network/CLAUDE.md),
[desktop/CLAUDE.md](../../desktop/CLAUDE.md).

- An export (`lib/core/backup.ts`) is the vault's rows as they are, under the
  export password: nothing is decrypted to make it, and it never carries a
  session grant or the Touch ID key. A restore replaces the vault whole, in
  one transaction, after the owner has seen what the file holds and
  confirmed it with their password (or Touch ID). It never undoes a
  revocation: into an existing vault, a token the file has live that the
  vault revoked or deleted since is written revoked with its grant blanked
  (`carriedRevocations`), and the preview marks it; and the vault's own
  export never changes its password or recovery key, which stay the ones in
  use now (`keptOwnerGrants`). A
  migration that adds a column fails `pnpm typecheck` in
  `lib/core/backup-format.ts` until the format carries it, with the column's
  default so older files still restore.
- Deleting the vault (`lib/core/vault-reset.ts`, Settings → Delete vault)
  wipes it as a restore does (`wipeVault`), with the request log, after
  `confirmOwner`, and leaves PCP not set up. The machine's settings stay. A
  new table that holds a vault's rows goes in `wipeVault`
  (`vault-reset.test.ts` counts every table).
- The Touch ID key (`lib/core/device-keys.ts`) is a credential the Mac app
  keeps and hands to PCP's page only after Touch ID. It is made only with
  the typed password (Settings, or the box on the sign-in page), a vault has
  at most one, an export never carries it, and recovery, signing out
  everywhere and a restore remove it. It stands in for the password to
  unlock and in `confirmOwner` (a new API token or an app's sign-in, an
  export, a restore, deleting the vault, the public address, a new expiry
  for an expired API token),
  never for a new password, a new recovery key or another Touch ID key:
  only the password and the recovery key decide who gets in. A new place
  that accepts it goes through `confirmOwner`, with a test.
