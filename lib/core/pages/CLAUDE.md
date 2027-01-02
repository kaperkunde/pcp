# Published pages

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Long answers and kept
results](../../../ARCHITECTURE.md#long-answers-and-kept-results). Related
rules: [app/CLAUDE.md](../../../app/CLAUDE.md).

- Published pages (`lib/core/pages/`, `app/pages/`) are an assistant's
  scripts on PCP's own host: every file under `/pages/<id>/site/` goes out
  with `PAGE_CSP`, a sandbox that never has `allow-same-origin`, and PCP's
  page around it hands in only the visitor's location
  (`public/hosted-page/`). Anything new a page may do is added there, never
  by loosening the sandbox. The id is the credential, kept as a hash; hidden
  files are never published; only the owner removes a page. `list_pages`
  gives a token the links of its own pages only.
