# Definitions and instances

Read with the root [CLAUDE.md](../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Definitions and
instances](../../ARCHITECTURE.md#definitions-and-instances). Related rules:
[lib/core/openapi/CLAUDE.md](../../lib/core/openapi/CLAUDE.md),
[lib/core/wrappers/CLAUDE.md](../../lib/core/wrappers/CLAUDE.md),
[lib/core/services/CLAUDE.md](../../lib/core/services/CLAUDE.md).

- Definitions (`lib/core/definitions.ts`, `definition-rows.ts`): an MCP
  server, endpoint, wrapper or service is an instance of a
  `server_definition`, and what instances share (description, schema and
  edits, wrapper program, a service's definition, tool descriptions) is
  copied on each of them. Anything that writes shared content goes through
  `endpoints.ts applySpec`, `shareDescription`, `setToolDescription`,
  `writeWrapper` or `services.ts writeServiceDefinition`, so every instance gets it and
  rebuilds its tools; the owner's tool tiers are the definition's own rows
  (`tool_tier`), written only through `tool-tiers.ts setToolTier`, which
  every instance reads (a detach copies them, a merge keeps the kept
  definition's); a server made on a definition takes its content, never
  its own. An endpoint shares the owner's rules with its siblings: it is the
  assistant's only while every instance is. Merge is the owner's alone. An
  assistant only proposes the rest, each a permission request that writes
  nothing until the owner agrees: another server of a definition it sees
  (`definition` on `register_server` and `create_wrapper`: the instance's
  own part only, made on the definition while `definitionBasis` holds, no
  levels copied), detach (`detach` on `update_endpoint`/`update_wrapper`)
  and the owner's note (`personal-notes.ts`: one line, at most 300
  characters, encrypted, never in a repository document; `note` there, or
  `/skills/<name>/.note`, a `note_change` the owner reads whole, written
  only over the note they had when asked).
