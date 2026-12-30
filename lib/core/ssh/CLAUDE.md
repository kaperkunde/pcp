# SSH servers

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [SSH servers](../../../ARCHITECTURE.md#ssh-servers). Related
rules: [lib/core/storage/CLAUDE.md](../storage/CLAUDE.md),
[lib/core/exits/CLAUDE.md](../exits/CLAUDE.md),
[lib/core/services/CLAUDE.md](../services/CLAUDE.md).

- SSH servers (`lib/core/ssh/`) sign in with PCP's own key, never a
  password: an Ed25519 key made in PCP per server, a managed `ssh_key` secret
  decrypted only in `upstream.ts`, which hands the ssh module an
  `SshIdentity`; the owner puts its public half in `authorized_keys`. The
  host key is pinned the first time a key exchange finishes (after `ssh2`'s
  `handshake` event, never from `hostVerifier`, which runs before the
  signature is checked) in a check the owner started (`byOwner` on
  `syncServerTools`), and any other key is refused until the owner
  forgets it; a new address forgets it too. An assistant's call or the
  gateway's re-read never pins one and never connects to a server with
  none: it answers with a link to the server's page. The protocol is `ssh2`'s, pure
  JavaScript (its native parts stay out of `allowBuilds`), narrowed to the
  algorithms in `client.ts`; no child process, no `ssh` binary. One tool,
  `run_command` (`ssh/tools.ts`), its arguments checked before anything
  connects: `exec` only, never a terminal, an agent or a file transfer.
  SFTP is for storage folders only (`openSftp`, `lib/core/storage/CLAUDE.md`), confined to the
  folder. Forwarding is open for exits and services only (`openChannel`, `lib/core/exits/CLAUDE.md`):
  outbound direct-tcpip, never remote forwarding (`tcpip-forward`),
  streamlocal, the agent or X11. Only the owner adds or changes one; `register_server` has
  no kind for it. Its limits go in `ssh/limits.ts`, and a change to how a host
  is trusted, PCP signs in or a channel opens gets a test against the test
  server (`ssh/client.test.ts`).
