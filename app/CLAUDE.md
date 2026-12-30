# Routes: when a route handler may exist

Read with the root [CLAUDE.md](../CLAUDE.md). How it works: ARCHITECTURE.md,
[Layers](../ARCHITECTURE.md#layers).

- Route handlers exist only for the gateway, OAuth
  (redirects and PCP's client metadata document), PCP's own authorization
  server (`app/oauth/token`, `register`, `revoke`, and the discovery
  documents under `app/.well-known/`), the health check (which, in
  the desktop app only, also carries the version and the owner's install
  request for the wrapper to read), the export download (`app/api/export/route.ts`: a file needs
  `Content-Disposition`, which an action cannot send; it checks the request's
  origin itself, `isSameOrigin` from `@kaperkunde/security`), file links
  (`app/api/files/[secret]/`: curl from an assistant's own computer, a
  `share_file` link's download with its Range, and the upload page's PUTs
  and Done, the link's secret its only credential),
  the voice app's API (`app/api/voice/v1/`: a stream and its posts, which a
  Server Action cannot carry; a bearer token of a voice device, no session,
  no cookie),
  the browser's live view
  (`app/api/browser/tabs/[id]/`: a stream of a tab's pictures and the
  owner's input, which an action cannot carry; the same origin check and
  session), a store's download and preview
  (`app/api/storage/[id]/download/`: a file needs `Content-Disposition` and
  can be larger than an action's answer, a sound or a video a byte range;
  streamed from the SSH server or the data folder, decrypted as it is read,
  kept nowhere; `?inline=1` as `storage/browse.ts servedPreview` says,
  sandboxed and nosniff; the same origin check and session), the files a waiting call
  carries (`app/api/permissions/[id]/files/[result]/`: a preview or download
  needs Content-Type and Content-Disposition; the same origin check and
  session), and published pages (`app/pages/[id]/`: PCP's own page around
  one, which must carry none of the app, its styles or its scripts;
  `app/pages/[id]/site/`: its files, each with its own Content-Type, the
  sandbox of `PAGE_CSP` and byte ranges; no session, the random id the
  credential), and a service's public address (`app/services/[secret]/`, and
  its sign-in documents under `app/.well-known/`: any method, streamed both
  ways, no session, the random secret the credential).
