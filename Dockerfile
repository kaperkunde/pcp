# PCP production image: one container, one SQLite file under /data.
#
#   docker compose up -d      # see docker-compose.yaml
#
# Nothing has to be configured: the first visit to the site sets up the
# owner. Keep the /data volume — it is the vault.
#
# HTTPS is optional and off until turned on in Settings. When it is on, PCP
# also listens on 8080 (plain HTTP, for Let's Encrypt and the redirect) and
# 8443 (HTTPS): docker-compose.https.yaml maps them to 80 and 443.

FROM node:24.24.0-bookworm-slim AS base

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    NEXT_TELEMETRY_DISABLED=1

RUN corepack disable \
  && npm install -g --no-update-notifier pnpm@12.31.0

FROM base AS deps

# better-sqlite3 ships prebuilt binaries for linux x64 and arm64, so nothing
# is compiled for it (pnpm-workspace.yaml). Only this stage has a toolchain,
# for a native module that has none; the runner copies the finished modules.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
RUN pnpm install --frozen-lockfile

FROM base AS builder

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NODE_ENV=production

RUN pnpm db:generate
# The commit and the time of the build, which Settings → Updates and
# get_version show (lib/core/version.ts): build-images.yml passes them, and
# next.config.ts writes them into the build. Left empty, they are unknown.
ARG PCP_COMMIT=
ARG PCP_BUILT_AT=
RUN PCP_COMMIT="${PCP_COMMIT}" PCP_BUILT_AT="${PCP_BUILT_AT}" pnpm build

# What both images share: the user, the folders, and how PCP is run.
FROM base AS runtime

WORKDIR /app

# PCP runs as an unprivileged user, so its own HTTPS listeners use ports
# above 1024; the compose file maps 80 and 443 onto them. PCP_CONTAINER lets
# Settings say how a container is updated (lib/server/install-kind.ts).
# HOSTNAME=:: listens on IPv6 and IPv4, falling back to IPv4 alone on a
# kernel without IPv6 (docker/start.cjs).
ENV NODE_ENV=production \
    PCP_CONTAINER=1 \
    PORT=3000 \
    HOSTNAME=:: \
    PCP_DATA_DIR=/data \
    PCP_HTTP_PORT=8080 \
    PCP_HTTPS_PORT=8443

# /run/pcp-sandbox is where PCP listens for run_code's sandbox, when
# docker-compose.sandbox.yaml adds it: a volume there takes this directory's
# owner and mode, so only PCP and its group reach the socket.
RUN groupadd --system --gid 1001 nodejs \
  && useradd --system --uid 1001 --gid nodejs pcp \
  && mkdir -p /data /run/pcp-sandbox \
  && chown pcp:nodejs /data /run/pcp-sandbox \
  && chmod 0770 /run/pcp-sandbox

VOLUME ["/data"]
EXPOSE 3000 8080 8443

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "start.cjs"]

# The app itself, the same in both images.
FROM scratch AS app

WORKDIR /app

# The app is root's, and PCP's user only reads it: what PCP keeps goes to
# /data and /tmp. Next.js writes nothing beside its code either
# (isrFlushToDisk in next.config.ts), so no folder here is opened up for it.
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
# Applied at boot by instrumentation.ts (lib/core/migrate.ts).
COPY --from=builder /app/prisma/migrations ./prisma/migrations
COPY docker/start.cjs ./start.cjs
COPY docker/peer-stamp.cjs ./peer-stamp.cjs
# A consistent copy of the database while PCP runs, for a host's backups
# (`docker exec <container> node /app/scripts/snapshot.mjs <out>`). WORKDIR
# makes the folder first, open to PCP's user: a folder COPY makes itself gets
# the file's --chmod, and without its x bit nothing in it can be opened.
WORKDIR /app/scripts
WORKDIR /app
COPY --chmod=0644 scripts/snapshot.mjs ./scripts/snapshot.mjs
# The Linux installer (install.sh), for the installer on the host: when it
# updates PCP, it reads this file out of the image it has just pulled, in a
# container of its own with no network, and runs it in place of the copy it
# saved at install time, so the unit is written as this version's installer
# writes it (kaperkunde/pcp#38: the graphics card). Root's and read-only, and
# never read out of a running PCP. Nothing in the image runs it.
COPY --chmod=0644 install.sh ./install.sh

# The image pcp.gg runs for hosted PCPs (published as <version>-hosted): the
# same app without Chromium, Xvfb or Mesa (hosted PCP has no browser,
# lib/core/edition.ts), so there is nothing of them to exploit and about
# 600 MB less to pull. It is hosted unless told otherwise: a browser could
# not start in it.
FROM runtime AS runner-hosted

ENV PCP_EDITION=hosted

COPY --from=app /app/ ./

USER pcp

# The image self-hosted PCPs run, and the default (the last stage).
FROM runtime AS runner

# The browser (lib/core/browser/): Playwright's build of Chromium and the
# libraries it needs, the version the app's patchright-core drives
# (scripts/docker.test.ts keeps the two the same). It only runs once the
# owner adds the browser and a page is opened. An unprivileged container
# has no user namespaces for Chromium's own sandbox, so it runs without
# one; PCP's proxy and address checks are not that sandbox's job. PCP
# runs the full Chromium, never Playwright's separate headless shell, so
# the shell is not downloaded. In the image Chromium runs with windows on
# a virtual display PCP starts itself (Xvfb, lib/core/browser/display.ts),
# as a desktop's Chrome does; Playwright's dependencies bring Xvfb, and it
# is named here so they cannot drop it unnoticed.
#
# What a site's check reads of the machine (kaperkunde/pcp#38):
# - Fonts. Playwright's dependencies bring only the fonts its tests need,
#   a set no person's computer has; DejaVu, Noto Sans and Serif and
#   Cantarell are what Linux desktops have besides (about 45 MB). fc-cache
#   indexes them once here, so Chromium does not on every start.
# - The GPU. Mesa's Vulkan drivers (radv for AMD, anv for Intel) let
#   Chromium draw with the machine's graphics card when the container is
#   given its render node (/dev/dri, which install.sh passes in where the
#   host has one; display.ts then switches ANGLE to Vulkan). Without one
#   it draws in software (SwiftShader), as before. Mesa's own software
#   driver (lavapipe) is taken out of the loader's list: on a card Mesa
#   has no driver for (NVIDIA's), Chromium would pick it, block it as
#   software and leave pages no WebGL at all, rather than SwiftShader's.
#   About 50 MB; Mesa's LLVM is already there for Xvfb. Mesa wants a
#   python3 for a script PCP never runs: naming python3-minimal settles
#   that with it, not the whole of Python (20 MB less).
ARG PLAYWRIGHT_VERSION=1.66.1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PCP_BROWSER_SANDBOX=off
RUN npx -y --no-update-notifier patchright-core@${PLAYWRIGHT_VERSION} install --with-deps --no-shell chromium \
  && apt-get install -y --no-install-recommends xvfb \
    fontconfig fonts-dejavu-core fonts-noto-core fonts-cantarell \
    python3-minimal mesa-vulkan-drivers libvulkan1 \
  && rm -f /usr/share/vulkan/icd.d/lvp_icd.*.json \
  && fc-cache -f \
  && chmod -R a+rX /ms-playwright \
  && rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache

COPY --from=app /app/ ./

USER pcp
