# Contributing

## Setup

Node 24 (`nvm use` reads `.nvmrc`) and pnpm 12. The desktop app runs the
server on the Node inside Electron (24 in Electron 45), so `.nvmrc`, the
Docker image and `engines` follow Electron's Node major: what CI tests is
what both ship. `pnpm-workspace.yaml` has `engineStrict`, so an older Node
stops the install rather than half-working.

```bash
pnpm install
pnpm db:generate
pnpm dev             # http://localhost:3000, data in ./data
```

No environment variables. The first visit sets up the owner; `./data` holds
the database and can be deleted to start over.

### Cloud sessions

A Claude Code cloud container starts with an older Node and no dependencies.
`scripts/cloud-setup.sh` installs the Node `.nvmrc` names and the pnpm
`package.json` names, puts them first on the PATH, then runs the two commands
above. A session runs it itself where `node --version` is not what `.nvmrc`
says, or `node_modules` or the Prisma client is missing; it is safe to run
again. `desktop/` needs no install of its own for `pnpm test`.

To have it done before a session starts, the cloud environment can run it too:
these lines go under Setup script in the environment's settings, in place of
any Node install there, so that a version bump here needs no change there.

```bash
if [ -f pcp/scripts/cloud-setup.sh ]; then
  bash pcp/scripts/cloud-setup.sh || echo "PCP's cloud setup failed" >&2
fi
```

## Checks

```bash
pnpm lint            # ESLint
pnpm format          # Prettier, writing
pnpm format:check    # Prettier, reporting — what the hook and CI run
pnpm typecheck       # tsc --noEmit
pnpm build           # next build --webpack (see Desktop app)
pnpm test            # unit tests (vitest; the browser's skip without Chromium)
pnpm test:e2e        # Playwright: a production build, then a fresh e2e database
pnpm test:e2e:screens   # how the pages look, against the base, on this machine
shellcheck --shell=sh install.sh   # the install script, which the tests run
```

Husky runs lint-staged (eslint --fix + prettier on the staged files, refusing
any warning left) on every commit, then `pnpm typecheck` and
`pnpm format:check` over the whole tree. Fix what the hook reports;
`pnpm format` settles the formatting ones.

The ESLint, Prettier, TypeScript, Vitest, Playwright and lint-staged settings
are the shared presets of `@kaperkunde/config` (kaperkunde/common-public).
`eslint.config.mjs` adds PCP's own rules to it (`lib/core` kept free of the
Next.js host, and a few rules off with the reason beside them), and
`vitest.config.mts` and `playwright.config.ts` add PCP's tests and projects;
a change every app should have goes upstream.

TypeScript is installed twice: `@typescript/native` is TypeScript 7, whose
`tsc` is what `pnpm typecheck` runs, and `typescript` is Microsoft's
`@typescript/typescript6`, the TypeScript 6 API that typescript-eslint and
`next build` load, which 7 no longer has. Once typescript-eslint takes 7,
`typescript` alone is enough again.

GitHub Actions runs the checks (`.github/workflows/ci.yml`) on pull requests
and on every push to `develop`, in jobs side by side: lint, format,
shellcheck, typecheck and build; the unit tests (with Chromium installed for
the browser's); the Playwright suite; and the desktop app under Electron on
Linux (the crypto, SSH and TLS tests on Electron's Node, then the app started
from the checkout until `/api/health` answers). Two more run only for a pull
request that touches what they build (a push to `develop` does not run them;
a release builds both with the desktop apps): the Touch ID keychain module,
built for both Mac architectures and loaded once on a macOS runner, and the
Windows app, packaged without its installer. A pull request that changes the
`Dockerfile`, a file it takes by name or the Node version also builds the
Docker image, for amd64, and takes a database snapshot in it, without
publishing it (`.github/workflows/docker-build.yml`). A push to `develop` then builds
its images, and a push to `main` runs the release workflow (both below); a
push to any other branch runs nothing.

`pnpm lint`, `pnpm format:check` and `pnpm test` cover `desktop/` too (its
scripts and its modules' tests: settings, updates, Touch ID's store, the
keychain profile check); the packaged app is built by hand or by the release
workflow, see "Desktop app" below.

## Branches and releases

`main` is the stable line; every push to it is a release. Work happens on
`develop`: branch from it, open pull requests against it, and merge it into
`main` when it is ready to ship.

To ship, cut a release branch: run the **release branch** workflow
(`.github/workflows/release-branch.yml`, Actions → release branch → Run
workflow) with the commit of `develop` to release, or none for the newest. It
makes `release/X.Y.Z` there and its summary links to the form for the pull
request to `main`, which you open yourself (one opened by the workflow would
start no checks). Later merges into `develop` leave that branch alone, so its
checks run once; a pull request from `develop` itself works too, but starts
them again on every merge. Merge it with a merge commit, never a squash, so
`develop` and `main` keep their common history. A fix the release still needs
goes to `develop` first, and then a new cut: delete the branch and run the
workflow again. After the release the branch can be deleted.

Versions are `MAJOR.MINOR.PATCH`, held in `package.json` and read by the app
(`lib/core/version.ts`). On each push to `main`, `.github/workflows/release.yml`
raises the patch (`0.1.0` → `0.1.1`), commits it to `main` as
`Release vX.Y.Z` with the release's section of [CHANGELOG.md](CHANGELOG.md)
(below), tags it, drafts a GitHub Release whose notes are that section, and
merges it into `develop`: a fast-forward, or a merge commit when `develop` has
commits `main` lacks by then. When the two conflict (a MINOR or MAJOR bump made
on `develop` after the cut does: keep the higher version), the run warns;
merge `main` into `develop` by hand before the next release.
The desktop apps are then built on macOS and Windows runners and
attached to the draft under stable names (`PCP-mac-arm64.dmg`,
`PCP-mac-x64.dmg`, `PCP-windows-x64.exe`, so the README's
`releases/latest/download/…` links keep working), with the files the app's
own updater reads beside them (`latest-<arch>[-mac].yml`, and on macOS the
zip it installs from), and the release is published. An app build that
fails does not hold the release back: the publish job warns, and re-running
the failed job attaches the app. A Mac of the organization's own can stand in
for GitHub's macOS runners when they are short
([desktop/README.md](desktop/README.md#a-mac-of-our-own-as-backup)).

The same run builds the container image from the tag, for amd64 and arm64
(each on a runner of its own kind, then joined in one manifest list, which
gets the tags), and pushes it to `ghcr.io/kaperkunde/pcp` as `<version>` and `latest`, which
`install.sh` and `docker-compose.yaml` pull, and run_code's sandbox
(`sandbox/`) to `ghcr.io/kaperkunde/pcp-sandbox` the same way, which
`docker-compose.sandbox.yaml` pulls. It is held to the same rule: a
failed build warns and `latest` stays at the previous release until the job
is re-run. The package's visibility is set on GitHub, not here: a package
takes the repository's visibility when it is first pushed, and anonymous
pulls need it public.

The same build also pushes the hosted image pcp.gg runs (the Dockerfile's
`runner-hosted` target, without Chromium) as `<version>-hosted`,
`latest-hosted` and, from develop, `develop-hosted`, signed and attested like
the others; the release run tells pcp.gg its digest.

The images are signed by the job that joined and tagged them
(`build-images.yml`):
cosign, keyless, with the run's GitHub OIDC token, over each image's digest
and each platform's (`--recursive`), and GitHub's build provenance is
attested and pushed beside them (`id-token: write` and `attestations: write`,
granted by both callers). The publish job adds both digests to the release
notes, with the command that checks them. `install.sh` checks that signature
before it runs an image, accepting only `build-images.yml` run from `main`
or `develop`; so the workflow's file name and those branches are part of
what installs trust, and renaming either is a change to `IMAGE_SIGNER` in
`install.sh` in the same release (`scripts/docker.test.ts` checks they
agree). The actions are pinned by commit, as everywhere here. Right after
signing, the job checks both digests with `install.sh verify-image`, the
same function, cosign image, identity and issuer installs use, so a build
whose signature an install would refuse fails there; that check reads the
signatures anonymously, as installs do, so the packages stay public.
`release.yml` runs only from `main` (`if: github.ref == 'refs/heads/main'`),
so a run started by hand on another branch neither signs nor moves `latest`.

When this reaches a release, its notes have to say what an existing install
does not get by itself: a Quadlet install that left its daily update to
Podman's `podman-auto-update.timer` (`PCP_AUTO_UPDATE=1` under Podman 4.4
or newer) keeps that timer, which pulls and restarts with no signature
checked, until the owner runs the install line again or uses **Install and
restart**; then the installer's own timer takes over. Put that in the
pull request's `## Changelog` section, which is where the release notes
come from.

Every push to `develop` gets the same, ahead of the releases
(`.github/workflows/develop.yml`): the checks a pull request runs (`ci.yml`),
and once they pass, the images built from that commit as a GitHub
pre-release tagged `vX.Y.Z-dev.N`, X.Y.Z being the release `develop` leads to
and N the run number. The desktop apps are built for releases only, so an app
on the develop channel is offered the next version that has them. Nothing is committed: the version is written into the
build's checkout only. The images are pushed as `<version>` and `develop`
(never `latest`), which `PCP_CHANNEL=develop` in `install.sh` and
`PCP_TAG=develop` with compose pull. A pre-release is never GitHub's latest
release, so the stable channel, the README's links and the app's updater keep
to `main`'s releases; an owner on the develop channel (Settings → Updates) is
offered each build, then the release (in the desktop app, the release). So a release later than every build of
`develop` moves the `develop` tag as well as `latest` (`release.yml`,
`scripts/version.mjs leads`): the merge into `develop` builds nothing,
and that channel would otherwise be offered the release and pull the build it
already runs. Not when `develop` moved on since the release was cut: the
release is then older code than that channel runs, on data newer code may have
migrated, so the tag stays until the next push to `develop` builds (or the
develop workflow is run by hand). Only the newest five builds stay on the
release page. `release.yml` and `develop.yml` share the image build
(`build-images.yml`), and `release.yml` ignores the `-dev`
tags, so merging a commit of `develop` that has one still releases.

**The changelog** is written from pull requests, never by hand
(`scripts/changelog.mjs`, tested in `scripts/changelog.test.ts`). The
workflow lists the commits since the release before and the pull requests
merged into `develop` around them (`gh pr list`), and the script keeps
those whose merge commit is in the range: each gives the lines of its
`## Changelog` section (the pull request template has one), or its title when
that is empty; a section that says `none` leaves it out. Commits pushed to
`develop` without a pull request are listed by subject. So write that
section for the people who run PCP: a line or a few, plain words, what they
will notice. Each build of `develop` gets the same lines, from the build
before, as its pre-release's notes (`develop.yml`, which commits nothing);
a release's section covers every build that led to it. `CHANGELOG.md` is
left out of Prettier, so the file stays as the script wrote it.

The releases before the changelog existed are filled in once, by hand, from
a checkout with every tag (`git fetch --tags`) and `gh` signed in:

```bash
gh pr list --repo kaperkunde/pcp --base develop --state merged --limit 1000 \
  --json number,title,body,url,mergedAt,mergeCommit > /tmp/prs.json
node scripts/changelog.mjs backfill --repo kaperkunde/pcp --prs /tmp/prs.json > CHANGELOG.md
```

then committed on `develop` like any change; the next release adds its
section on top.

MAJOR and MINOR are raised by hand, in a commit on `develop`, when the
maintainer decides a release warrants one; a contributor does not bump, and
an automated assistant does so only when asked to in so many words:

```bash
pnpm version:bump minor   # 0.1.4 → 0.2.0
pnpm version:bump major   # 0.2.0 → 1.0.0
```

The next merge to `main` releases that version as written, and patches count
up from there. Never set the patch or push a `v*` tag by hand.

The workflow pushes with the workflow token and asks for `contents: write`
itself, so the read-only default under Settings → Actions → "Workflow
permissions" can stay. What would stop it is a branch rule on `main` that
refuses pushes from GitHub Actions.

Since a signature from `main` or `develop` is what installs accept, who can
push there is who can ship. The repository's settings (not in this
repository) should hold to that: rulesets on `main`, `develop` and the `v*`
tags that require a reviewed pull request and refuse force pushes and
deletion, with GitHub Actions as a bypass actor (`release.yml` pushes the
release commit, the tag and the merge into `develop` with the workflow
token, `release-branch.yml` pushes a new `release/*` branch, and
`develop.yml` deletes old builds' tags); and the packages'
**Manage Actions access** limited to this repository, so no other
repository's workflow can push to `ghcr.io/kaperkunde/pcp`.

## Desktop app

`desktop/` wraps the production build in Electron for Mac and Windows: the
same `next build --output standalone` the Docker image runs, started in an
Electron utility process with its data in the system's application data
folder, and a window on it. It is its own pnpm project, so Electron is never
part of a root install. The wrapper imports nothing from the app and the app
knows the wrapper only as `PCP_DESKTOP=1` (and `PCP_DESKTOP_UPDATER`, whether
it can install an update itself); a change to PCP reaches the app through
`pnpm build`, and a change to how the server is laid out (what the Dockerfile
copies) is mirrored in `desktop/scripts/stage.mjs`.

`pnpm build` is `next build --webpack`, not Next 16's default Turbopack: a
Turbopack build reaches the packages in `serverExternalPackages` through
symlinks it makes in `.next/node_modules` whatever the linker, which the
staged app refuses. `pnpm dev` is Turbopack.

```bash
pnpm install --frozen-lockfile --config.node-linker=hoisted   # flat node_modules: no symlinks in the output
pnpm db:generate && pnpm build
cd desktop && pnpm install
pnpm start                     # stage the server and open the app
pnpm dist                      # an installer for this machine, in desktop/dist
```

`desktop/README.md` has the details: where the data lives per system, what
the menu offers, which better-sqlite3 binary the app ships, why Electron is
pinned to the major it is, and which repository secrets sign and notarize
the release builds (unsigned without them).

## Database

- Edit `prisma/schema.prisma`, then `pnpm db:generate` and
  `pnpm db:migrate --name <what-changed>`. Commit the migration directory.
- Migrations are applied at boot by `lib/core/migrate.ts` (the production
  image has no Prisma CLI). It writes the same `_prisma_migrations` rows the
  CLI does, so both can be used on one database.
- Keep migrations additive where you can; SQLite's `ALTER TABLE` is limited
  and Prisma rewrites tables for anything else. Read the SQL it writes: a
  rewrite (`RedefineTables`) drops the table, and with foreign keys on the
  drop cascades to every row that points at it. Drop a column with
  `ALTER TABLE … DROP COLUMN` instead.

## Tests

Two kinds, held to different bars:

- **Unit tests** (`lib/**/*.test.ts`, `scripts/*.test.ts`,
  `desktop/**/*.test.mjs`) for pure and near-pure code: the crypto, the
  migrator, tool search, the core against a scratch SQLite file, and the
  files around the app (the Dockerfile, the sandbox's compose file,
  `install.sh`, the version script). New code gets one when it has logic
  worth pinning down, not by default.
- **E2E tests** (`e2e/`) for the happy paths a person actually walks: setup,
  secrets, adding a server and calling it through the gateway, OAuth, API
  endpoints, mail accounts, calendar accounts, permission requests, memories, web fetch,
  run_code, the browser, updates, Touch ID, recovery, export and restore.
  One project per spec; `e2e/README.md` has the mechanics. The suite runs
  against a production build (`pnpm test:e2e` builds it with
  `PCP_TEST_BUILD=1`, then serves it as the image does), not the dev server:
  pages arrive compiled and hydrate at once. Set `PCP_E2E_DEV=1` to run a
  project against `pnpm dev` while you change the app.

What each test file is kept for, and what was pruned, is in
[docs/test-review.md](docs/test-review.md). A test earns its place by pinning
a boundary from CLAUDE.md or the rules files it lists, a bug that happened, or
logic with branches; e2e keeps one path per flow; and a test waits on state,
never on time.

A bug that regressed gets a test that fails before the fix and passes after
(red, then green), whichever kind fits. That bar is low on purpose.

## Key files

Code Kaperkunde's apps share lives in the `@kaperkunde/*` packages
([kaperkunde/common-public](https://github.com/kaperkunde/common-public)):
pcp.gg's protocol and connector (`pcpgg-protocol`), the rate limiter,
client address, same-origin check and public-address check (`security`),
the MCP tool factory, validator and owner links (`mcp`, under PCP's layer
in `lib/core/tools/`), the Server Action state (`next-kit`), and the lint,
format and TypeScript settings (`config`). Check there before writing a
helper, and change it there.

| Path                                 | Purpose                                                                |
| ------------------------------------ | ---------------------------------------------------------------------- |
| `lib/core/crypto.ts`                 | Envelope encryption, KEK derivation, wrapping the data key             |
| `lib/core/keys.ts`                   | Key grants: password, recovery, session, API token, Touch ID           |
| `lib/core/vault.ts`                  | Setup, sign-in, password change, recovery                              |
| `lib/core/sessions.ts`               | Browser sessions (cookie secret → grant)                               |
| `lib/core/device-keys.ts`            | The Mac app's Touch ID key: making it, unlocking, confirming           |
| `lib/core/api-tokens.ts`             | Bearer tokens for the gateway and their scope                          |
| `lib/core/secrets.ts`                | The secret store; the only place values are decrypted                  |
| `lib/core/servers.ts`                | The MCP server registry and its auth configuration                     |
| `lib/core/upstream.ts`               | Connecting to upstreams; the OAuth client provider                     |
| `lib/core/oauth.ts`                  | The authorization flow (start, callback, disconnect)                   |
| `lib/core/sign-in-failure.ts`        | Why an OAuth sign-in failed; the plain http rule                       |
| `lib/core/oauth-client.ts`           | How PCP gets a client ID; redirect URI; sign-in parameters             |
| `lib/core/oauth-server/`             | PCP's own OAuth server, for apps that sign in to `/mcp`                |
| `lib/core/endpoints.ts`              | API endpoints: reading a schema, creating them, calling them           |
| `lib/core/openapi/`                  | OpenAPI → tools and call plans; building and sending requests          |
| `lib/core/answers.ts`                | Shaping an answer: fields, decode, handles, preview                    |
| `lib/core/endpoint-admin.ts`         | What an assistant may do to endpoints through the gateway              |
| `lib/core/mail/`                     | Mail accounts: JMAP and IMAP/SMTP behind one set of tools              |
| `lib/core/caldav/`                   | Calendar accounts: CalDAV, iCalendar, time zones, the tools            |
| `lib/core/ssh/`                      | SSH servers: PCP's key, the pinned host key, `run_command`             |
| `lib/core/register-rules.ts`         | What register_server accepts for each kind                             |
| `lib/core/tool-results.ts`           | Kept answers and files, encrypted; `read_result`, handles              |
| `lib/core/result-handles.ts`         | Handles in a call's arguments, replaced before sending                 |
| `lib/core/file-links.ts`             | Links an assistant's own computer moves a kept file by                 |
| `lib/core/media-types.ts`            | Text types, charsets, and a file's type from its first bytes           |
| `lib/core/memories.ts`               | Memories an assistant keeps; what needs the owner to share             |
| `lib/core/skills.ts`                 | Skills the owner approved; an assistant's change waits for them        |
| `lib/core/web-fetch.ts`              | Web fetch levels per method and site, for a token or all               |
| `lib/core/fetch/`                    | web_fetch: the request, sending it, HTML to Markdown, limits           |
| `lib/core/browser/`                  | Browser: Chromium, proxy, tabs, tools; web_fetch past a check          |
| `lib/core/code/`                     | run_code: QuickJS, the bridge, the sandbox executor, limits            |
| `lib/core/wrappers/`                 | Wrappers: definition, run, secret placeholders, requests               |
| `lib/core/repos/`                    | Repository items: layout, documents, review, apply, push review        |
| `sandbox/`                           | The sandbox container: its runner and the `pcp` command                |
| `components/browser-tabs.tsx`        | The tabs view: every tab, its state, its hand-over answered on it      |
| `app/api/browser/tabs/[id]/`         | A tab's live view: the frame stream and the owner's input              |
| `components/browser-tab-view.tsx`    | The live view: frames on a canvas, timed input sent back               |
| `lib/browser-keyboard.ts`            | A phone's keyboard as input: edits of a hidden box into keys           |
| `lib/core/catalogue.ts`              | Writing a server's tool list into the catalogue                        |
| `lib/core/search.ts`, `gateway.ts`   | Ranking tools, skills and memories; the MCP server the gateway serves  |
| `lib/core/gateway/`                  | PCP's own tools by family, each module registering its own             |
| `lib/core/tool-access.ts`            | Tool levels per token and for all tokens; copying them                 |
| `lib/core/token-groups.ts`           | Groups of tokens that share permissions; `token-group-rows.ts` below   |
| `lib/core/token-group-changes.ts`    | An assistant's proposal of a group, and what each token gains or loses |
| `lib/core/tool-groups/`              | A tool's groups by argument value, their levels, the programs (#232)   |
| `lib/core/access-requests.ts`        | Tool levels an assistant proposes; the owner's save                    |
| `lib/core/permissions.ts`            | Asking the owner before a call runs; running it once                   |
| `lib/core/request-log.ts`            | One line per gateway call, never its arguments or results              |
| `lib/core/connect.ts`                | The link an assistant hands over to connect an OAuth server            |
| `lib/core/migrate.ts`                | Boot-time migrations                                                   |
| `lib/core/backup.ts`                 | Export to one file and restore from one; backup-format.ts              |
| `lib/core/host-settings.ts`          | Settings of the machine (not a vault), stored unencrypted              |
| `lib/core/network/`                  | Optional pcp.gg, dynamic DNS and HTTPS (Let's Encrypt, edge)           |
| `lib/core/updates/`                  | The daily check for a newer release; what it found                     |
| `lib/core/version.ts`                | `PCP_VERSION`, read from `package.json`                                |
| `scripts/version.mjs`                | The next release's version; `pnpm version:bump`                        |
| `scripts/mac-runner.mjs`             | Which Mac builds a release's app: GitHub's, or our own as backup       |
| `scripts/changelog.mjs`              | CHANGELOG.md and the release notes, from merged pull requests          |
| `lib/core/request-log.ts`            | The request log: writing, reading a page, pruning old days             |
| `lib/core/activity.ts`               | The Log page's lines: token names, how a request was answered          |
| `lib/core/cleanup/`                  | The scheduled cleanup (node-cron): schedule, parts, status             |
| `proxy.ts`                           | Tells a page its address, for going back to it after signing in        |
| `lib/server/install-kind.ts`         | App, container or checkout: how Settings says to update                |
| `lib/server/`                        | Next-specific glue: session cookie, public URL, action state           |
| `lib/actions/`                       | Server Actions the forms call                                          |
| `app/mcp/route.ts`                   | The gateway endpoint                                                   |
| `app/api/oauth/`                     | OAuth callback; PCP's client metadata document                         |
| `app/oauth/`, `app/.well-known/`     | PCP's OAuth server: sign-in page, token, register, discovery           |
| `app/api/servers/[id]/oauth/`        | OAuth start; the per-server callback older clients use                 |
| `app/api/export/route.ts`            | The export download (a file needs `Content-Disposition`)               |
| `app/api/files/[secret]/route.ts`    | A file link: GET downloads, PUT sends (`file-links.ts`)                |
| `app/api/health/route.ts`            | Health check; in the app, the version and an install request           |
| `e2e/fixtures/upstream.ts`           | The fake MCP, OAuth, REST and JMAP servers the e2e suite uses          |
| `app/manifest.ts`, `public/icons/`   | The manifest and icon set; `assets/icon.png` is the master             |
| `lib/core/local-address.ts`          | Whether PCP's own address is one only a home network reaches           |
| `components/outside-access-card.tsx` | The Settings guide to tunnels and the router                           |
| `desktop/main.mjs`                   | The desktop app: starts the server, opens the window                   |
| `desktop/preload.cjs`                | `window.pcpDesktop`, for PCP's own pages only                          |
| `desktop/touch-id.mjs`               | Touch ID in the app: answers `preload.cjs`, keeps the key              |
| `desktop/updates.mjs`                | When the app installs an update the owner asked for                    |
| `desktop/native/keychain/`           | Touch ID's keychain item; `scripts/keychain-profile.mjs`               |
| `desktop/scripts/stage.mjs`          | Stages the server for the app, as the Dockerfile lays it out           |
| `.github/workflows/release.yml`      | Publishes a release (its branch: `release-branch.yml` beside it)       |
| `install.sh`                         | The one-line Linux install: Docker or Podman, published image          |

## Licence

MIT. By opening a pull request you agree that your contribution is licensed
the same way.

## Stack

Next.js 16 (App Router, Server Actions), React 19, TypeScript, Tailwind CSS 4
with shadcn/ui primitives, Prisma 7 on SQLite (`better-sqlite3`), the
`@modelcontextprotocol` v2 SDK for both the gateway and the upstream client,
Kaperkunde's shared `@kaperkunde/*` packages, QuickJS in WebAssembly for
the `run` tools, `patchright-core` driving Chromium for
the browser, Electron for the desktop apps, Vitest, Playwright, pnpm.
