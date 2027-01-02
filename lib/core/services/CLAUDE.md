# Services

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Services](../../../ARCHITECTURE.md#services). Related rules:
[lib/core/ssh/CLAUDE.md](../ssh/CLAUDE.md).

- Services (`lib/core/services/`) run with the Docker or Podman the owner
  already has on an SSH server PCP holds, through the engine's command line
  over SSH `exec` only: PCP installs no engine, never touches a socket and
  starts no child process. Every command is built from checked fields (the
  patterns in `services/definition.ts`) and quoted by `services/shell.ts`,
  the one quoting helper, then run as `sh -c '<script>'`; never a shell
  string from anyone. Variable values come from the vault, decrypted only in
  `upstream.ts` (a `ServiceEnv`, beside the `ServiceHost` that runs commands
  with PCP's key, only on a pinned host), and reach the engine over standard
  input as an env file the same command deletes, never on a command line;
  they are scrubbed from logs and errors, and `inspect` reads only state,
  image (and its id) and labels. Images are pinned by digest; volumes are named volumes,
  never a host path. Folders of the SSH server (`services/folders.ts`) are
  the instance's own (`sealed_own`), never in a definition, an update or a
  repository's document: only what the owner typed, or a request showing
  each folder, its path in the container and its access, gives one, a
  changed path or access included. Each is refused by its words (the
  system's, a hidden one, a whole home) and looked at on the host, links
  refused, before a running container is touched and again right before the
  engine mounts it, for a proposal only after the yes; always `--mount
type=bind` (never `--volume`, which makes a missing one), and PCP never
  makes, moves, removes, chowns or relabels one (no `:z`). Never for an
  exit's service. The owner (never an assistant, a `register_server`
  proposal or a linked repository's document) can have one built instead
  (`build`: a public GitHub repository, a 40-hex commit, a Containerfile
  path and context matched by patterns, build arguments as checked fields):
  `engine.ts buildScript` downloads the tarball at that commit over HTTPS
  with the host's curl or wget into a `mktemp -d` folder it removes, keeps
  the Containerfile and context inside the repository, builds with the
  engine and pins the image id (`localhost/pcp-<repo>@sha256:…`), which is
  never pulled; time and sizes in `services/limits.ts`. A container gets nothing beyond the engine's default
  but one with folders (`label=disable` where there is SELinux, the login's
  user when the owner chose it) and an exit's, which may get NET_ADMIN and /dev/net/tun only (`cap_add`
  and `devices`, allow-lists in `definition.ts`, checked again in
  `engine.ts`); a variable marked `plain` takes a value the owner types per
  instance (`service_spec.plain_values`, no secret). A service is published
  on the SSH server's 127.0.0.1 unless the owner opts into its network on
  the launch form, and PCP reaches it, calls and health checks alike,
  through the SSH connection (`reach` "tunnel": `services.ts serviceDial`,
  a direct-tcpip channel to a port it publishes, at the address it is bound
  to there, on a pinned host with the key a request handed in, built in
  `upstream.ts serviceTunnel`); a server it registered is never reached from
  PCP's machine instead. One launched before ("direct") moves over when it
  is updated or made again. What the owner asked last is
  `service_spec.intended_state`: `stop` (theirs or an assistant's) writes
  "stopped", start, restart, launch and remake "running"; only while it is
  "running" does a call to what it serves that finds its container stopped
  start it in that request (bounded, `START_ON_DEMAND_WAIT_MS`), try once
  more and say so, and does the reconcile pass (`reconcileServices`, only
  through `after()` from `/mcp` and the owner's pages, throttled, never a
  timer or a stored key) bring it back up. Only the owner
  launches, changes, updates or removes one, an assistant only proposing it; it gets `status`, `logs`, `start`, `stop`, `restart` at the
  owner's levels, and with a files folder in the definition (`files`: a
  volume of its own and a path in it) `put_file` and `get_file`, which copy
  a kept file in and out with the engine's own `cp` and a tar stream PCP
  builds and reads (`services/files.ts`), over standard input and output:
  no program in the container, the name confined to that folder before
  anything connects, a file replaced only with `overwrite` and a folder
  never, bounded by `resourceLimits().fileBytes`, and a file holding a
  value PCP handed the service never kept, and proposes one only through `register_server` (kind
  `service`, `services/proposals.ts`): a `service_change` request that shows
  everything it runs in full (image, ports and address, variables and their
  secrets by name, volumes, folders, health, what it registers, the SSH server) and
  launches only that once the owner agrees; a new secret is typed in on
  PCP's page; never one that adds an exit or builds. It proposes an image
  update through the service's `update` tool (`services/updates.ts`): a
  `service_change` request showing the image it runs and the one it would
  (the newest of its source tag, or a digest it names in the same
  repository), both by digest, applied only to the definition as it was
  (`basis`); never for a built one. An update that does not come up healthy,
  the owner's own too, leaves the image that ran running and the definition as
  it was (`upstream.ts updateTo`). Only where the owner allows the token
  that tool (its own level read in `upstream.ts`, never the gateway's lifted
  one) and turned automatic updates on does the call first look at once
  (`updateServiceNow`, once a minute a service) and deploy what their choice
  covers, under every rule below; what it does not is the same request, with
  why. It proposes other ports, variables,
  secrets (stored ones, by name), volumes, folders and the secret header of
  the MCP server it registered for a service that runs through
  `change_service` (`services/changes.ts`): a `service_change` request that
  shows each now and after and is made by `upstream.ts changeService` alone,
  while its `basis` holds, which puts back what the service had when the
  change does not come up healthy; never the published address, the image,
  the health check, what else it registers, an exit's service or a failed
  launch, nor what another service of the definition could not be made
  again with. That header (`services/register-auth.ts`, `mcp_auth`; the
  owner's on the service's page) goes only to the server the service
  registered, never to an endpoint or in place of an OAuth sign-in, and is
  kept only once its tools were read with it: alone, tried before anything is
  written and the container left as it is; with a change of the container,
  taken back with it, the server's credential too. The owner's "Check for a newer image"
  resolves the source's digest on their click only, never polled. The one
  update without a request is automatic (`services/auto-updates.ts`), off
  until the owner chose for that service the tag, GitHub repository,
  workflow and ref (an assistant proposes it, `change_service`'s
  `automatic_updates`): only through `after()` like the reconcile pass, the
  owner's "Look now" or an allowed `update`, only a digest whose signed provenance cosign verified against that choice
  (`provenance.ts`; never a tag, a label or what the image says), newer
  than what runs, asking for nothing more (`addedNeeds`), through
  `updateTo`, as the owner's own update, which leaves or puts the old image
  back when the new one does not come up. An update runs the new container
  beside the old one (`services/beside.ts`) only where `runsBeside` says two
  at once are safe: no volume, no folder it writes, no host port the owner
  named, nothing without a port, never an exit. Nothing of the service's rows
  changes before the new one is proven (healthy, and what it registered
  read from it), then all of it in one transaction, its public address
  included, so PCP may stop at any point; what is left is found by name and
  label (`settleBeside`), in the service's turn only. Any other service is
  stopped first: two containers never write one volume. Anything else is held
  for the owner: page and bell, never deployed. The choice is the owner's
  column and the log PCP's, never written together. Whatever makes a
  container again runs in `upstream.ts serviceTurn`, never one in another. Status is read only inside a request (page, `check_server`, a failing call), never
  polled; a saved secret remakes the services that take it through
  `after()`. A `publish_ports` host (and the launch form's port) may be
  left out: PCP picks a free port at launch (`engine.ts runPublished`:
  `ss` over `exec`, a random port below the ephemeral range published
  explicitly, picked again if the engine finds it taken), only on the SSH
  server's loopback, stored with `auto`, kept by a remake while free and
  picked again otherwise; a host port that was named and is taken is refused
  before anything is made, naming what holds it, never moved. A launch that
  fails takes back what it did: the
  container (also one `run` made but could not start) and only the volumes
  it made, `removeContainer` reporting what the engine would not remove, the
  container's first and last lines in the error, and keeps the service
  (`KeptFailedLaunch`): its definition and settings, no container, marked
  failed (`service_spec`'s sealed `failure`, `intended_state` stopped, so
  nothing starts it). Its page changes only its loopback host ports, plain
  values and the secrets bound to its variables and launches it again
  (`saveFailedService`, `relaunchService`: the same launch, on the same
  rows, no new approval); another image, ports, address, variable or SSH
  server is a fresh proposal. An assistant's calls to it answer `needs_owner`
  (link last, check_server next), a proposal's token and chosen levels wait
  with it and are given by the relaunch (`settleLaunch`), a remake that picks
  another port moves what it registered (`followPublishedPort`), and an
  exit's service is not kept. A failed remake of a service that ran marks it
  failed and says that Start makes it again. A variable marked `generated`
  gets a random value at launch, or when its definition gains it, before
  the next remake (`services/generated.ts`): a managed `generated` secret
  (`secrets.ts createGeneratedSecret`, named `generatedSecretName`, the
  service's own: kept by a remake, never one that exists by that name,
  bound for a gained variable only where a remake may follow), bound only where PCP bound it (`generatedEnv`),
  never a choice among the owner's secrets on any form or proposal
  (`env_secrets` naming one is refused), kept and bound to the failed
  service a launch that fails past the engine's first command keeps (a
  launch that fails before it, taken back with `takeBackGenerated`), removed with its service unless something
  still sends it, and kept as it is when the owner saves the service or
  the server it registered.
  Two variables marked `pcp` (`address`, `token`; `services/pcp-access.ts`)
  are for what runs in it to use PCP: an API token of the service's own,
  its value a managed `generated` secret nobody sees. It is a new token, so
  every way in runs `confirmOwner` before core gets a `pcpAccess` or
  `giveServiceAccess` is called; an assistant proposes the access
  (`change_service`'s `pcp_access`), never what the token reaches. Taking it
  away or removing the service revokes it, before the container is touched
  when taken away. A call at a service that lacks it says so
  (`voice/pcp-reach.ts`) instead of staying silent.
  A service's public address (`services/publication.ts`,
  `/services/<secret>/…`) is off until the owner turns it on, for that
  service alone; an assistant only proposes it (`change_service`'s
  `public_address`) and gets the address only in that request's answer
  (`get_service` says whether there is one). The secret in it is the
  credential and the key: what a request without the vault's key needs is
  sealed under it, true only while `basis` holds, and never stored where it
  opens otherwise. It leads to one port of the service and nothing else,
  never adds a secret of PCP's, never starts anything, and never logs the
  address. Every answer keeps `PAGE_CSP`, and cookies pass neither way:
  never loosen either. Never exported, never for an exit's service.
  A definition's `signin` (`services/signin.ts`) is PCP's own sign-in step:
  PCP calls its status tool by itself only while that tool's tier is Read;
  `/servers/<id>/sign-in`, the owner's page, starts a sign-in only on the
  owner's press (and once more by itself when it runs out, by the time
  left PCP worked out), calls its start tool (an https address only, its
  host shown; its `next` text shown as the service's words, one line,
  bounded, nothing hidden), then its finish tool with the code the owner pastes, from
  `upstream.ts finishServiceSignin`: never stored, in no request-log line
  or answer, scrubbed from errors; no token's levels apply to the page's
  calls. An assistant gets `connect_account` (Write; who is signed in only
  for a token with a tool of that server not blocked) and, when a call
  fails while the status says signed out, the same `needs_owner` reason
  `signin`, quoting the service only for an unshaped answer, with the
  page's link last and check_server on the next message. Limits go in
  `services/limits.ts`; a new command, tool or argument gets a test against
  the fake engine (`services/fake-docker.ts`, `services.test.ts`).
