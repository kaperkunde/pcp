# API endpoints

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [API endpoints](../../../ARCHITECTURE.md#api-endpoints) and
[Registering and managing endpoints through the
gateway](../../../ARCHITECTURE.md#registering-and-managing-endpoints-through-the-gateway).
Related rules: [lib/core/signing/CLAUDE.md](../signing/CLAUDE.md),
[docs/rules/definitions.md](../../../docs/rules/definitions.md).

- An API endpoint's calls
  (`lib/core/endpoints.ts`, `lib/core/openapi/`) are handed their finished
  header by `upstream.ts` and never read a secret; `openapi/call.ts` scrubs
  the secret from what the API answers, and refuses a file answer (kept as
  a result, its handle answered) whose bytes hold it.
- `lib/core/openapi` never fetches a remote `$ref`, never follows a redirect
  on a call, and never lets an argument set a header or leave the base URL.
  A schema is untrusted input: new limits go in `openapi/limits.ts`.
  An MCP server's requests follow a redirect within its origin only, the
  SDK's rule (`redirect: "manual"`, which `checkedFetch` honours): never set
  the transport's `redirectPolicy` to `follow`.
  The size of a schema is the owner's limit (`resourceLimits().specBytes`,
  Settings → Resources), never a constant; YAML is read by js-yaml in a worker
  thread (`prepareSpecText`, `openapi/yaml-worker.cjs`) and kept as JSON text
  for the parse, and a stored schema or a request's arguments are compressed
  from 64 KB (`spec-rows.ts`, `sealed-args.ts`; old rows still open).
- What an assistant may do to an endpoint through the gateway
  (`lib/core/endpoint-admin.ts`) is narrower than what the owner may do, on
  purpose. It registers one through `register_server` with OpenAPI text or a
  schema URL (downloaded at once, public addresses only, and approved as that
  copy), which is a permission request like any new server: the owner is shown
  the address, the tools and the secret (by name, with the user name for a
  basic login), and nothing exists until they agree. A secret PCP does not
  hold yet is typed in by the owner on PCP's
  permission page, and its value never reaches the assistant. OAuth at a
  provider that lets apps register is found out by PCP when the owner
  connects (the metadata counts only when it names the approved sign-in and
  token addresses), so `client_id` is only for one that does not. It changes a schema with edits (a JSON Patch, `openapi/patch.ts`)
  rather than resending it, and a changed document at a URL it proposed is not
  taken without the owner.
  It never changes a credential and never clears `publicOnly`: only the
  owner does. A credential (an MCP server's or endpoint's sign-in, #249)
  an assistant only proposes with `change_sign_in` (`sign-in-changes.ts`):
  a `sign_in_change` request that always asks, names every secret by name
  (a new one typed in by the owner on the page, a stored one through
  `resolveSecretRef` with the server as consumer and its "also allows"),
  shows the sign-in now and after and the address, which stays, and is made
  only through the owner's own `updateEndpoint`/`updateServer` while its
  `basis` holds, keeping the tools, their levels and tiers, groups and note;
  never a mail or calendar account, signed requests, the Google sign-in or
  a service's server. `publicOnly` is cleared with the switch on the server's page (`#public-only`), or by
  ticking "Allow private addresses" on a request for a server or endpoint
  flagged as private (`allowPrivate`, offered only then, never an
  argument). On an
  endpoint that is the owner's (it sends a secret or an OAuth token, or private
  addresses are allowed) it can turn read-only on, and anything else it may change there
  (name, description, edits, tool descriptions, a re-read of the schema URL)
  is a permission request (`endpoint_change`) that shows the owner every new
  edit and description in full and what it does to the tools, and makes only
  that, to the endpoint as it was when they were asked; never the address or
  a whole new schema. On its own endpoint a change others would see disables
  it until the owner enables it. Its changes go through `changeEndpoint`,
  which writes only the columns it is given and never the credential. Keep
  all of that when adding to it, and add a test for each new field an
  assistant can set.
