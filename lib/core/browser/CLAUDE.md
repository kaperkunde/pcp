# The browser

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Browser](../../../ARCHITECTURE.md#browser). Related rules:
[docs/rules/secrets.md](../../../docs/rules/secrets.md),
[lib/core/pacing/CLAUDE.md](../pacing/CLAUDE.md).

- The browser (`lib/core/browser/`) runs Chromium for the vault and keeps
  no sign-in on disk in the clear: its sign-ins are the vault's
  `browser_profile`, encrypted, saved only by a save a request started with
  its key (one the request stopped waiting for finishes within
  `PROFILE_SAVE_TIMEOUT_MS`, then lets the key go; never a timer's). They
  come from the browser's use or from the owner's import on the Browser page
  (`sign-in-import.ts`: storage state or a cookie export, checked as
  Chromium takes a cookie, PCP's own site left out, merged per site as
  previewed, with the browser closed); never a tool. The one exception is
  the persistent profile (#205, `persistent.ts`): the sites the owner lists
  on the Browser page (only there: no tool, argument or linked repository
  sets them; `persistent-sites.ts`, a host or its subdomains by
  `siteCovers`'s rule) open in Chromium's own default context, a real
  profile (`launchPersistentContext`, one Chromium, the same gate,
  address checks and downloads policy). While the browser runs, that
  profile is plaintext in a folder of kind `profile` (`scratch.ts`, mode 0700) under a folder in memory (`memoryBase`: a tmpfs, the container's
  `/tmp` or `/dev/shm`; none on a Mac, and then there is no persistent
  profile), removed when it closes and by the cleanup after a crash. At
  rest it is `browser_persistent_profile`: the sites and the folder as an
  archive (`profile-archive.ts`: caches, history and sessions left out, the
  cookie jar beside it, bounded by `MAX_PERSISTENT_PROFILE_BYTES`), each
  sealed under the vault key with the vault id, saved only as the snapshot
  is (`saveVaultProfile`), with Chromium's processes stopped while the
  folder is read; in `wipeVault`, never exported. The address PCP opens in
  a tab (navigate, tabs open, the owner's Open) decides its context
  (`placeTab`, which moves the tab as a reset does); what a page does
  itself stays in its tab's; an exit's tab never uses it. The idle close
  never closes a browser whose persistent profile has unsaved changes
  (`closeIfIdle`): the next request with the key saves and closes it
  (`settleIdleBrowser`, `after()` from `/mcp` and the owner's pages). A
  close without a key (PCP stopping, a crash) loses what changed since the
  last save. Its languages are Chromium's own switches (`--lang`,
  `--accept-lang`, and `LANG` where the owner chose one), never
  Playwright's `locale`, and its time zone the contexts' `timezoneId`:
  the owner's on the Browser page (`region.ts`), else the host's. Every connection goes
  through its proxy (`proxy.ts`), which checks the address it dials as web
  fetch does, and every page a tab's main frame opens passes the gate in
  `runtime.ts`: the driving token's web fetch site lines, a site the owner
  allowed for that tab, or the owner's own control; PCP's own site never. A
  proxy knows the context, not the tab, so every context has its own and
  reaches private addresses only while every tab in it may
  (`recomputePrivate`): the snapshot context never, the private context
  (`placementOf`; sign-ins shared by `shared-sign-ins.ts`) for the tabs that
  may, an exit's and web_fetch's one of each. A new context gets its proxy
  from `contextProxy` and a test in `private-reach.test.ts`. Service
  workers are refused at that gate, not by a browser option. No tool
  reads or sets cookies or storage directly. JavaScript runs only through
  `evaluate` (`browser/evaluate.ts`): Destructive, asked of the owner per
  site with the whole script shown (`script_use`, with `noteOwnerAsked`;
  Run it once, or a level for the site kept as a `web_fetch_rule` of kind
  `script`, `browser-scripts.ts`), refused in a document PCP typed a
  secret into or that shows one, as `type` refuses a secret in a document a
  script ran in (`browser/traces.ts`: by the main frame's loader id, a window
  and its opener sharing one record until a reset), and while it runs the tab reaches its own site's registrable
  domain (`scriptReaches` in `browser-scripts.ts`: any host of the same
  eTLD+1 by the public suffix list, never an IP address, localhost, a
  public suffix or PCP's own address) and the extra hosts the owner allowed
  for that site, and nothing else (its DevTools session fails every request
  elsewhere, the gate keeps its main frame and popups at the site itself,
  and the proxies hold new connections elsewhere until it is done, then
  refuse the ones it reached for; the address checks of web fetch and the
  proxy still apply to every host it may reach, and the answer names what
  was refused by site only). The extra hosts are `web_fetch_rule` rows of
  kind `script_reach` (one per token, site and host, sealed like a
  script's), written only by the owner's yes to a `script_use` request: an
  assistant names hosts in `evaluate`'s `reach` (names only, at most ten,
  never an IP address), and a host nothing allows yet makes the call ask,
  even where scripts are allowed, showing the owner each host as a box;
  Run it once lets that run reach the ticked ones, Allow scripts at this
  site keeps them, and nothing the answer carries adds a host the request
  did not show. Add a test for each new way a script can reach a host; its result is
  masked and a long one kept as a result. The logs (`console_log`,
  `network_log`, `browser/devtools.ts`) are DevTools events only, never
  page script; the page's own console calls only from the first
  `console_log` on a tab (Runtime is a domain pages can detect); headers
  that carry a credential are dropped, token-like values in addresses
  masked, and bodies kept as results only when asked for, never a request
  body from a page PCP typed a secret into. A point (`x`, `y` on `click`,
  `scroll`, `drag`) is viewport CSS pixels, sent as DevTools mouse events
  through `input.ts` as the owner's input is. Files cross only
  as the token's kept results, never a path on the machine: Chromium refuses
  every download but while `download` waits for one (`downloads.ts`, on a
  DevTools session of PCP's own), which takes the first from its tab or a
  popup of it (known by its opener even once closed, never through another
  token's tab) at an address the tab may open, or a PDF or picture one of
  them is shown whose first bytes agree, held at the gate, read in chunks
  and handed back to the page within `MAX_HELD_DOCUMENT_BYTES` (never an
  aborted load), cancels every other and one past the largest file, and
  reads and removes the file before answering; every window a page opens
  is named in its tab's next answer (the newest `MAX_WINDOW_NOTES`),
  closed or refused ones too, a refused one by its site only;
  `upload_file` reads kept results as bytes, and no file chooser ever opens
  a window. A
  refusal that names a site is a tool error, never a thrown `PcpError` (the
  request log keeps those). The owner's input enters through the DevTools
  protocol with each event's own time (`input.ts`), never as page script.
  In the container image Chromium runs with windows on a virtual display PCP
  starts itself (`display.ts`: Xvfb, its own cookie, stopped with the last
  browser), with the host's GPU when it has a render node PCP may use and
  in software otherwise; never in the desktop app, which starts no child
  process: there Chromium has a window of its own kept off the screen,
  its pages opened in the background (`launch.ts`). A
  tool that needs the owner throws `OwnerNeeded`, which `runCall` turns into
  a permission request (`browse`, `browser_handover`, `script_use`,
  `tab_pace`); a site is asked
  about only for the address in the call's arguments, so a call the owner
  allowed opens it without a second ask. `navigate` waits for a check that
  passes on its own; one that does not is the owner's, through `hand_over`,
  and nothing asks them by itself. A call waits its turn per tab and
  within its own time (`timeout_ms`, `clock.ts`): past it, a `timeout` tool
  error naming the step; a lane too full for it, `browser_busy` with
  `retryAfterMs`. Tabs that are done with (idle past a TTL, or their run
  ended) are closed by the next browser call inside its request
  (`sweep.ts`), never by a timer. What the tree cannot read (empty iframes,
  closed shadow roots, canvases, `unseen.ts`) is found through Playwright
  and DevTools in PCP's own world, never page script. Pages read for web_fetch are not tabs. The
  limits go in `browser/limits.ts`; the Dockerfile's Chromium is the version
  `patchright-core` drives (`scripts/docker.test.ts`). Chromium is installed
  only by the owner's click (`browser/install.ts`), only from the addresses
  Playwright pins for that version, in PCP's process: never with a child
  process, which the desktop app's fuses forbid.
