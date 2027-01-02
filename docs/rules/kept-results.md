# Kept results, file links and upload links

Read with the root [CLAUDE.md](../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Long answers and kept
results](../../ARCHITECTURE.md#long-answers-and-kept-results). Related rules:
[lib/core/storage/CLAUDE.md](../../lib/core/storage/CLAUDE.md).

- Long tool answers and files are kept only through
  `lib/core/tool-results.ts`: text or bytes, encrypted with
  `tool_result:<id>`, readable by the token whose call produced them, gone
  after a day, never logged and never exported. A handle (`{"$result": id}`)
  in a call's arguments is replaced only in `upstream.ts`, `endpoints.ts`,
  `mail/accounts.ts`, `storage/roots.ts`, `services/services.ts` and
  `browser/call.ts`
  (`lib/core/result-handles.ts`), with the token's own
  results, before anything is sent; a waiting request stores the handle,
  never the content. A part `keep` names (`answers.ts` `Handles`) comes
  back as a handle only, on every path (execute_<tier>, `pcp.call`, a call
  the owner allowed once and its `check_permission`): no `preview`, never
  its value or a `resource_link`, left out with a note when it cannot be
  kept, an answer with no JSON kept whole, `[kept: <path>]` in the text
  beside the JSON, and out of sight in an error's JSON (one that is not
  JSON shows as it came). Its result is `pass_only`: only a tool's arguments
  (`resultOpener`), a secret's value on the owner's yes (`secrets.ts
readSecretValueFromResult`, #174) and the owner's page open it; every reader (read_result,
  the resource, `pcp.read`/`image`/`frames`, view_image, links, a
  capability's input, the browser's `upload_file`) refuses it with code `pass_only`, and a new reader
  calls `refusePassOnly`. A tool that echoes it is masked (#158,
  `kept-masks.ts`): the call it was handed to (`permissions.ts runCall`
  and `runCodeCall`, `passOnlyTracker`) shows it as `[kept: <id>]` in what
  it shows and its errors (message and stack), after keep made its handles
  from the answer as it came, and for the result's life every answer to the
  token does too (the gateway's `mask` hook, failing closed and checking a
  changed structured answer against the tool's output again,
  `runCodeCall`, `pcp.read`, the resource), found by keyed hashes and a
  keyed rolling fingerprint (`value-masks.ts`, as `maskTyped`), the values
  opened from the token's rows inside a request and only their hashes held
  in memory, never stored; at least `MIN_KEPT_MASK_CHARS`, every live one
  up to what a token can hold, and only a value that looks like a credential
  (`value-masks.ts looksLikeCredential`, #206: not a common word, a short
  phrase, a host name or a short number), case-insensitive and normalised
  as `maskTyped` (whose typed secrets keep masking whatever they look
  like). The masking reaches what a program reads too, so an answer that
  shows one starts with `maskedNotice`, and a Write or Destructive call
  whose arguments hold `[kept: …]` or `[secret: …]` text is refused before
  anything runs or asks (`masked-placeholders.ts`, in `checkCallArguments`
  and for PCP's own tools `withoutPlaceholders`): a handle passes, the
  placeholder is never written back. Write both texts with `@kaperkunde/mcp`'s
  `keptText` and `secretText`, never by hand, so other apps' check finds them
  (`placeholder-forms.test.ts`). The one exception (#208): where every
  placeholder is a `[kept: <id>]` for a live result of the calling token
  (execute, `pcp.call`, a wrapper's call outside an owner-approved run;
  never a store or PCP's own tools), the call is a `call` request with
  `restoreKept`, the placeholders stored as they are, its page naming each
  result (never its value), allowed once only, and on the yes
  `executeCall` puts the values back through the request's own opener
  (`result-handles.ts restoreKeptPlaceholders`), or runs nothing once one
  expired. A new way an answer reaches an
  assistant goes through `maskKeptResult`. `save_file` of one marks the file in an
  encrypted store's index (`storage_entry.pass_only` and its sealed meta,
  either one counting), so `get_file` answers a pass-only handle again and
  `share_file` and a conversion to plain refuse it; a plain folder refuses
  it. File links (`lib/core/file-links.ts`, only for a token
  with `shareFiles`) move one kept file to or from the assistant's own
  computer: the link's secret is the credential for that file alone, stored
  only as its hash, the file encrypted under a key derived from it (an
  upload's key also wrapped under the vault's, so it becomes a kept result
  only when the token uses its handle); an hour, one upload
  but any number of downloads, its token live, every use in the request log, never exported, and
  pruned by the cleanup. A store's file goes out by a public link
  (`lib/core/store-links.ts`, `share_file`, a store tool at the owner's
  levels, same option): a `file_link` of kind `store` that holds that one
  file's key wrapped under the link's key (`file_link_file_key:<id>`),
  never the store key; a file of PCP's own store, encrypted, is read in
  place with that key alone (`openSealedObject`) and the link ends when the
  index no longer names its object; any other store's file is copied when
  shared, sealed the same way, into `<data>/file-links/` (a public request
  holds no SSH key). Ranges are served; a link lasts at most
  a week (`storage/limits.ts`), and nothing counts or ends a download link by
  how often or how much it is read (a player drops most of the ranges it asks
  for), the route's rate limit included: it counts only what no link served.
  Every file goes out sandboxed but a sound or a video, whose player the
  sandbox breaks (`app/api/files/[secret]/route.ts typeHeaders`). The cleanup removes
  copies no link names. Upload links (`lib/core/upload-links.ts`, same
  option) are the one link for the owner: `create_upload_link` hands the
  assistant `/upload/<secret>` (a page outside the dashboard, no session,
  the link alone its credential) to give the owner as a markdown link, and
  `check_upload` waits for what arrived; it takes a few files for an hour,
  then a quarter of an hour from the first or until Done, each file a
  `file_link` slot made with it (result id and wrapped key up front), so it
  too becomes a kept result only when the token uses its handle. Made with
  a `store` and `folder` (also `receive_file`; a store whose save_file is
  not blocked for the token, shown on the page), each file is saved there
  too by the next request that holds the vault's key
  (`lib/core/store-uploads.ts`: check_upload, or `after()` from `/mcp` and
  the owner's pages; never a timer, never over a file there), its folder
  and path encrypted (`file_link_store_path:<id>`). A file the owner sends along
  from their phone in a voice conversation comes in by
  `lib/core/voice/files.ts` (rules in `lib/core/voice/CLAUDE.md`), never by a
  link. Kept results stay rows
  for a day: a file kept for good is `save_file`'s, into a store. The one
  other way a kept result goes over HTTP is to the owner's own page, while
  a call that names it waits for them (`lib/core/permission-files.ts`,
  `permissions.ts openRequestFile`): only a result that waiting request's
  arguments name, of its own token, PDF and images as themselves when their
  bytes agree, text (HTML and SVG too) as plain text, the rest as a
  download, sandboxed and nosniff. Nothing else serves a kept result over
  HTTP.
