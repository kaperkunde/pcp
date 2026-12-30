# Capabilities

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Capabilities](../../../ARCHITECTURE.md#capabilities) and
[What PCP can set up: the
catalogue](../../../ARCHITECTURE.md#what-pcp-can-set-up-the-catalogue).
Related rules: [lib/core/tools/CLAUDE.md](../tools/CLAUDE.md).

- Capabilities (`lib/core/capabilities/`): `read_image`, `edit_pdf` and
  `convert_document` (also a PDF's page to a picture, `to: "png"`) and
  `generate_image` (Write, spends money: held by the duplicate guard, its
  `store`/`folder` saving through the store's own `save_file`; its common
  item is an API endpoint, `CommonItem.kind`) and
  `describe_image` (Write: a picture's description, or the answer to a
  question about it, as text from a vision provider tried best first; no
  common item yet, so its setup answer names none) are
  PCP's own tools for every token; `view_image` (`view-image.ts`) is PCP's
  own Read tool beside them, not a capability: it shows a kept picture
  itself and calls no provider. The work is a
  provider's, a tool among the token's own found by words in its name,
  description or arguments (`providers.ts`, pure, never a vendor's name;
  the common item a server was launched from only ranks it), called how its
  schema says (a handle, base64, or a file step `put_file` → tool →
  `get_file`, found by its tools' shape, never their names: the service's
  own when a service with `files` registered the server, else the #92
  shape on the server itself; a service's own tools are never a provider). Every call goes through `gateway.ts forwardCall` (as
  run_code's): the token's own levels, the capability tool's own tier with
  a provider above it refused naming the entry that runs it, the one
  validator, `askCodeCall` where a level asks, paced, a request-log line
  each. With no provider the answer is `needs_owner` reason `setup`: a
  markdown link, last, to `/plugins/<capability>`, `noteOwnerAsked`, and the
  tool called again once the owner launched one; that page offers the
  capability's common items (add PCP's common items first if needed, then
  the import page at the common repository's head). A new capability is a
  row in `list.ts`, its operations in `providers.ts`, and a test against
  fake providers (`capabilities.test.ts`).
  What PCP can set up when the owner asks in a conversation is the
  catalogue (`catalogue.ts`, static: search never reads the common items
  from GitHub), set up or not as what the token reaches says, never the
  rest of the vault (`catalogue-state.ts`); search names what it has not
  got, a common item by the link to its page (never retyped into
  `register_server`), and an assistant never proposes an SSH server or an
  exit. A new entry gets a test in `catalogue.test.ts`.
