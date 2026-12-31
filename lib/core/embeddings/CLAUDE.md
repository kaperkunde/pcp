# Search and its embeddings

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Search's
embeddings](../../../ARCHITECTURE.md#searchs-embeddings). Related rules:
[lib/core/tools/CLAUDE.md](../tools/CLAUDE.md).

- Search (`lib/core/search.ts`, pure) finds a tool by keywords with no
  provider: stems, a short synonym table, and for PCP's own tools what
  their description's lead says they are for (task phrases there, in a
  search's words). Embeddings (`lib/core/embeddings/`) are optional and the
  owner's: a provider chosen on Settings → Search (Voyage AI, an
  OpenAI-compatible address, or one of their API endpoints such as a
  text-embeddings-inference service), kept as the vault's `embeddings`
  setting, never a host setting. Only what the owner ticked leaves PCP,
  with the query: tools' names and descriptions, skills, memories
  (`itemsToEmbed`, nothing else of the vault: no server description, note,
  argument or secret); a provider elsewhere starts at tools only
  (`defaultEmbedded`). The secret is read in `upstream.ts
embeddingProvider`, which hands `embeddings/provider.ts` the header;
  Voyage AI at public addresses only, an address the owner typed never PCP's
  own, an endpoint by its own rules. Vectors are cached encrypted
  (`embedding_vector:<id>`) under a keyed hash of the provider and the text,
  rebuilt when either changes, embedded only inside a search's request
  within `embeddings/limits.ts` (never on a timer), removed by the cleanup
  once unused, in `wipeVault`, never exported. Any provider failure or
  timeout is keyword search, quietly; a name given exactly stays first.
- Search lifts what the token itself uses (`request-log.ts toolUse`), and only
  among what the query finds: never by another token's calls, which
  `read_other_logs` asks the owner about, and never so that a result drops
  under the cutoff.
