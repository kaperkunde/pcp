# The update check

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Updates](../../../ARCHITECTURE.md#updates). Related rules:
[desktop/CLAUDE.md](../../../desktop/CLAUDE.md).

- The update check (`lib/core/updates/`) asks GitHub's latest-release address
  (on the develop channel, its list of the newest releases, of which the
  latest version counts) and nothing else, sends nothing but PCP's version in
  its user agent, reads
  the answer as untrusted input (never rendered as HTML, never a link taken
  from it), and runs no timer and no request while the owner has it off; it
  asks nothing before setup. It tells the owner how to update for the way PCP
  was installed; in a container or a checkout PCP never pulls, builds or
  restarts itself. Install and restart in the Linux installer's container is
  a file in the data folder (`updates/host-signal.ts`: an id and a time,
  nothing of the vault) that the installer's `watch` reads through `exec` and
  checks as untrusted input before it runs its own `update`, which runs the
  installer read out of the image it pulled (`/app/install.sh`), never out
  of the running container; PCP never addresses the host. A build of develop (`X.Y.Z-dev.N`, a pre-release that
  `.github/workflows/develop.yml` makes on every push to develop) is never
  offered on the stable channel. An assistant reads it through `get_version`
  (the last check's answer, never a new request) and asks for an install only
  through `update_pcp`, which checks first (`checkForAssistant`: not while the
  owner has checking off, nor within two minutes of the last check) and names
  the version and a develop build's commit, a `pcp_update` request whose yes is the owner's
  button's `installNewest` (`updates/install.ts`) after a fresh check that
  the newest is still the version shown, every time, never a standing allow.
