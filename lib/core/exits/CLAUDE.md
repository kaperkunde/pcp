# Exits

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Exits](../../../ARCHITECTURE.md#exits). Related rules:
[lib/core/ssh/CLAUDE.md](../ssh/CLAUDE.md).

- Exits (`lib/core/exits/`) let web_fetch (`exit`) and a new browser tab
  (`tabs` open with `exit`) go out from somewhere else than PCP's machine:
  an SSH server PCP holds (kind `ssh`), or a VPN container PCP started on one
  (kind `service`). An assistant names an exit, never a destination: every
  connection goes through `exits/dial.ts dial`, which looks the name up by
  DNS-over-HTTPS through the exit (`exits/doh.ts`: resolvers by IP, their
  certificates checked, answers cached per exit within bounds), checks
  every address from the exit's side (`exits/check.ts`: never its loopback,
  its own address, link-local or a cloud metadata address, whatever the
  levels; its private ranges only with the token's `private` line; never
  PCP's own) and opens a channel to the address it checked; a container's
  exit is a channel to the loopback port PCP published for it (on
  127.0.0.1 only, `parsePublish`), then CONNECT or SOCKS5
  (`exits/handshake.ts`) to that address, signed in with a random password
  PCP made for that instance (a managed `proxy_password` secret, decrypted
  only in `upstream.ts`, handed to the container over standard input). The SSH connection is pooled per server
  (`ssh/client.ts openChannel`), opened only with the key a request handed
  in (`upstream.ts openExit`, a pinned host only), idled out, and never
  reopened in the background: the browser's exit proxy dials keyless. A tab
  with an exit has its own context through its own proxy (`proxy.ts` with
  `connect`), signed in to nothing, saved nowhere, no downloads. Exits are
  vault rows (`exit`), the owner's alone to add, rename or remove (on the SSH
  server's page; a VPN exit is made by launching its service, never proposed
  by an assistant); a token's level for one is a `web_fetch_rule` of kind
  `exit` keyed by its id (own or for all tokens), blocked without one; an
  ask is an `exit_use` request showing the exit, its label and the request.
  The request log names the exit, never the site. Limits go in
  `exits/limits.ts`.
