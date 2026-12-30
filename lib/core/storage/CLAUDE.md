# Stores and storage folders

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Stores and storage
folders](../../../ARCHITECTURE.md#stores-and-storage-folders). Related rules:
[lib/core/ssh/CLAUDE.md](../ssh/CLAUDE.md),
[docs/rules/kept-results.md](../../../docs/rules/kept-results.md).

- Stores (`lib/core/storage/`, kind `storage`, a `storage_root` row) are
  where assistants list, find, get, save, move and delete files: a storage
  folder on an SSH server PCP holds (backend `sftp`), or PCP's own store in
  its data folder (backend `local`, `<data>/storage/<server id>/`, one per
  vault, made by `ensureOwnStore` at setup and on a vault's first request,
  never removed). A storage folder the owner adds is `encrypted` unless
  they choose plain on its add form (`newStoreMode`); one from before
  stores stays plain until converted. Each is `plain` (the files as they are, for other apps
  too) or `encrypted`: opaque objects (`.pcp-store/<xx>/<random id>`) and
  an index in `storage_entry` (names, folders, sizes, times encrypted under
  the vault key as `storage_entry:<id>`; a name found by a keyed hash).
  `storage/crypt.ts` (pure) holds the keys and the format: the store key
  wrapped under the vault key (`storage_store:<id>`), a new random key per
  file write wrapped under it (`storage_object:<store>:<object>`), and the
  content sealed in 64 KiB AES-256-GCM chunks, nonce the index, the object
  id, index and last-chunk flag as associated data, so a range opens only
  its chunks and a change, swap, cut or extension is refused. A new format
  bumps the header's version and keeps reading the old one. Decryption
  happens only inside a request; an object is written under a part name,
  renamed, then pointed at in one transaction, and until then sits in
  `storage_pending`, swept by the next request that opens the store (and
  by the cleanup for the local store). Only the owner converts a store
  either way (`storage/convert.ts`, a batch per request, never a timer,
  each file removed only once its replacement is whole, every tool refused
  while `converting` is set); an encrypted store with files is not removed.
  PCP's own tools `list_folder`, `find_files`, `get_file`, `share_file`
  (only for a token with `shareFiles`), `save_file`,
  `make_folder`, `move` and `delete` take `store` (a short name; without
  it, PCP's own) and run that store's own tool through `gateway.ts
callResolved`, the same path, levels, tier gate and validator as
  execute_<tier>; the family stays the one implementation. The local store's
  size is `resourceLimits().storeBytes`. An export carries store rows, keys
  and the index, never a file. Storage folders' files travel over SFTP on
  the SSH server's pooled connection (`ssh/client.ts openSftp`): a pinned
  host only, opened with the key a request handed in (`upstream.ts
storageConnect`), never in the background, and SFTP for nothing else;
  the local store is the data folder (`storage/local.ts`, the same
  `RemoteFs`). Every path is confined by
  `storage/files.ts`: `..` refused before anything connects, the folder a
  name is in resolved by its real path on the server and refused unless it
  is the root's or inside it, the name itself never followed (a link is
  followed only to read or list through, and only into the root; delete
  and move act on the link). A write goes to `<name>.<random>.pcp-part`
  with exclusive create, gets the root's umask, and is renamed into place;
  a file there is replaced only with `overwrite`. SFTP writes as the login:
  `write_as` is what the owner wants, said on the page when it differs,
  never sudo or chown. Files leave as kept results (`get_file`, bounded by
  `resourceLimits().fileBytes`) and come in as the token's own
  (`save_file`'s `file`, read before anything connects). A read-only folder
  offers and runs the reading tools only; `delete` is Destructive. Only
  the owner adds one (on the SSH server's page) or changes it;
  `register_server` has no kind for it. The owner's Files pages
  (`/files`, every store with its mode and reach; `/files/<id>`, a store's
  file browser) go through the same confinement, and a preview goes out
  only as `storage/browse.ts` decides: an image (never SVG), a PDF, a sound
  or a video as itself only when its first bytes agree, text as plain text,
  anything else as a download. A folder of a store can have a level
  (#238, `storage/folder-levels.ts`, `folder_level`: per store, its path
  sealed under `folder_level:<id>` and found by a keyed hash, a token's own
  or for all tokens, the token's own winning; the nearest folder with one
  decides, NFC, case and all), set only by the owner (the store's file
  browser, the token's page, or their Always allow or Block on a request
  that asked because of one); an assistant never sets, proposes or is
  told of one. The stricter of it and the tool's level decides, in one
  place (`decideCallFolders`, from `gateway.ts` callResolved and
  forwardCall, a wrapper's `innerCall` and `permission-cover.ts`): a store
  tool's paths (a move's both ends, a move or delete with everything under
  them) and, for any tool, the kept files its arguments hand on, by their
  sealed `tool_result.origin` (a store and path, stamped by `get_file` and
  carried to what a call makes from them). Blocked refuses without saying
  whether anything is there; ask is a `call` request whose sealed
  `folder_ciphertext` names the store, folder and file to the owner only
  (`ownerOnly`), answered Allow once (a `FolderPass` for that call alone,
  only on the owner's own answer), Always allow or Block (the token's
  folder level, never the tool's), never Allow for, never by the AI agent.
  Underneath, the store checks the real path each name resolves to
  (`pathGuard` in `files.ts` and `encrypted.ts`), its names as the server
  lists them (`storedNames`: a server may ignore case, and REALPATH may
  answer the spelling it was given): a link never leads past
  a level, a listing or find never shows a blocked folder, and a find does
  not enter one that asks (`not_searched`); and `openResult` refuses a
  kept file whose folder no longer allows the use (`as`: "use" for a
  call's arguments, "read" for the readers, "owner" for the owner's own).
  The owner's Files pages are not limited. Limits go in
  `storage/limits.ts`, and a new tool, argument or way a path is resolved
  gets a test against the test server's SFTP (`storage/storage.test.ts`)
  or a temporary data folder (`storage/stores.test.ts`); a change to the
  format, a test in `storage/crypt.test.ts`.
