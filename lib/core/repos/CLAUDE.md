# Linked repositories

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Shared items in
repositories](../../../ARCHITECTURE.md#shared-items-in-repositories).

- Linked repositories (`lib/core/repos/`) share items, never secrets, and
  are never a backup. Their documents carry `pcp_format` and change only
  backward compatibly (add fields with defaults, never repurpose one).
  `github.ts` is the only client: GitHub's REST API, and github.com for the
  device flow only; no redirect, public addresses only, every answer bounded
  (`repos/limits.ts`) and read against a schema, every file checked against
  its git id. It never reads a secret: `upstream.ts githubCredential` hands
  it the header, from a text secret or PCP's own sign-in (`oauth/github`).
  A token's own skill is never an item: not listed, pushed, imported onto
  or kept out. A server's document is its definition only (`PCP_FORMAT`
  2): sync never writes an instance's own fields (name and short name, address,
  credential and secrets, read-only, public-only, enabled, pace, limits,
  levels, note; a service's SSH server, publish address, variables' secrets and
  typed values, container, what it registered, its exit), and what a format-1 document says of its
  server only fills in a first instance. Format 3 adds `services/<name>.yaml`
  (a service's definition); every other kind is still written in the
  format that first held it (`FORMAT_OF_KIND`), so an older PCP reads them
  and leaves `services/` alone. Format 4 adds `auth` on a service's MCP
  server and a service's `files`; only a service document that has either
  is written as format 4 (`serviceFormat`), and a format-3 one naming
  either is refused. Format 5 adds a wrapper's or flow's own `pace`
  (snake_case, as `create_wrapper` takes it); only one that has a pace is
  written as format 5 (`wrapperFormat`), an older-format one naming it is
  refused, and a pace change is never `textOnly` (its review flags it, and
  says where it goes past the owner's bounds). Format 6 adds a service's
  `signin` and a variable's `generated`; only a service document that has
  either is written as format 6 (`serviceFormat`), and an older-format one
  naming either is refused. Format 7 adds an endpoint's signed requests
  (`auth: {kind: signed, signing}`, the recipe or scheme, never its
  secrets); only an endpoint document that signs is written as format 7
  (`endpointFormat`), an older-format one naming it is refused, and a
  change to it is shown whole on the review. Format 8 adds its `jwt`
  scheme, never whose key it is; only a document with it is written so. Format
  9 adds `pcp` on a service's variables (never that it has access, nor its
  token), written and refused the same way (`serviceFormat`). PCP's common items,
  `kaperkunde/pcp-gg-common` (`repos/common.ts`), are offered in one click,
  linked read-only and untrusted (pinned imports), read without a sign-in.
  A push is one commit per item, fast-forward only, and
  only through the push's review (`repos/share-review.ts`): every file in
  full, what stays private, and the personal-data check
  (`repos/personal-data.ts`, pure), which a public repository waits on
  until each hit is fixed or ticked; Confirm pushes exactly what was shown
  (its `basis`) or opens the review again. Never a push of several items
  at once. An item linked two-way is pushed by sync after that (`sync.ts`:
  a due sync, keep mine, an approved merge), and each of those pushes asks
  `needsShareReview` first: where the repository is not private and a file
  it would change has a hit, nothing is pushed and the item waits as
  `local`, its note saying so, for the push's review.
  From a trusted read-and-write repository only a `textOnly` change applies by itself; an item imported from a read-only repository
  is pinned, and everything else waits on the item (`pending`, named by
  its git id) and applies only as the owner was shown it, while its
  `basis` holds. Nothing syncs without a
  request's key: `runDueSyncs` runs only through `after()` from `/mcp` and
  the owner's pages; never a timer, a webhook or a stored key. An assistant
  (manage-endpoints only) helps through `search` (and its ref) and
  `/repos/<id>/` in the memory tool, as one `repo_change` request, and
  proposes one item it sees for a push through `/repos/share/…`
  (`repos/assist-share.ts`): a `repo_share` request whose only yes is
  Confirm on the push's review (`confirmProposedShare`, which is
  `confirmShare` unchanged). It proposes linking, unlinking or syncing a
  repository (`repos/assist-link.ts`) as a `repo_link` request that always
  asks and does only what it shows, unlink and sync while their `basis`
  holds: no secret goes to GitHub before the yes, and items are named to the
  owner only, a sync's answer being counts. A new way in gets a test against
  `fake-github.ts`.
