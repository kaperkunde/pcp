import { realpathSync } from "fs"
import { createRequire } from "module"
import type { NextConfig } from "next"
import path from "path"

// Next.js 16 compiles this file to CommonJS before it runs it, where
// `import.meta` is a syntax error; __dirname and __filename are there in
// CommonJS and in Vitest alike (scripts/standalone.test.ts imports it).
const requireHere = createRequire(__filename)

/**
 * A file in an installed package, by its real path: through pnpm's
 * node_modules/<package> link, the tracing would copy it into a folder of
 * that name, which then holds nothing else. `manifest` is how the package
 * lets its package.json be required.
 */
function packageFile(manifest: string, file: string): string {
  return (
    "./" +
    path
      .relative(
        __dirname,
        path.join(
          path.dirname(realpathSync(requireHere.resolve(manifest))),
          file,
        ),
      )
      .split(path.sep)
      .join("/")
  )
}

/** patchright-core's list of browser builds. */
export const patchrightBrowsersJson = packageFile(
  "patchright-core/package.json",
  "browsers.json",
)

/**
 * sharp's WebAssembly, which its loader reads by a path it works out at
 * runtime (lib/core/code/media.ts): the tracing finds the script, not this.
 */
/**
 * The worker thread that reads a YAML schema off the main thread
 * (lib/core/openapi/yaml-json.ts) is a plain file started by its path, which
 * the tracing cannot follow; js-yaml, which it requires, is external so it
 * is in the output's node_modules beside it.
 */
export const yamlWorker = "./lib/core/openapi/yaml-worker.cjs"

/**
 * The worker thread a program runs in (lib/core/code/quickjs.ts): a plain
 * file started by its path, as yamlWorker is. The engine it requires is
 * external and imported by quickjs.ts, so it is in the output too.
 */
export const programWorker = "./lib/core/code/quickjs-worker.cjs"

export const sharpWasm = packageFile(
  "@img/sharp-wasm32/package",
  `lib/sharp-wasm32-${(requireHere("@img/sharp-wasm32/package") as { version: string }).version}.node.wasm`,
)

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.join(__dirname),
  poweredByHeader: false,
  // A build for the e2e suite (PCP_TEST_BUILD=1 pnpm build) may be pointed
  // at the fake GitHub (lib/core/repos/github.ts fakeGitHubAllowed) and a
  // fake Orq (lib/core/upstream.ts voiceProviderHeader). The
  // value is written into the build here, so a release, built without it,
  // ignores the variable when it runs.
  // The commit and the time of a release's or a build of develop's build
  // (lib/core/version.ts PCP_COMMIT, PCP_BUILT_AT), from the Dockerfile's
  // build arguments or build-desktop.yml; empty, so unknown, anywhere else.
  env: {
    PCP_TEST_BUILD: process.env.PCP_TEST_BUILD === "1" ? "1" : "",
    PCP_COMMIT: process.env.PCP_COMMIT?.trim() ?? "",
    PCP_BUILT_AT: process.env.PCP_BUILT_AT?.trim() ?? "",
  },
  // Required at runtime, not bundled: better-sqlite3 is a native module;
  // acme-client (HTTPS, lib/core/network/tls.ts) brings axios and
  // node-forge, which are happier required than bundled, and @peculiar/x509,
  // which PCP makes its challenge certificate with; the mail libraries
  // (lib/core/mail/imap.ts) load parts of themselves dynamically and only
  // ever run on the server; patchright-core drives the browser's Chromium
  // (lib/core/browser/) and is never bundled; QuickJS (run_code,
  // lib/core/code/) carries its WebAssembly engine in a large script that
  // gains nothing from bundling; node-cron (the cleanup's schedule,
  // lib/core/cleanup/) ships a forking mode PCP never uses, whose worker
  // file a bundle would lose track of; ssh2 (SSH servers, lib/core/ssh/)
  // looks for optional native parts at runtime and runs without them; sharp
  // (run_code's pcp.image, lib/core/code/media.ts) finds its WebAssembly
  // build (@img/sharp-wasm32) at runtime, which loads its .wasm by path;
  // js-yaml is required by the YAML schema worker's own file (yamlWorker);
  // @kaperkunde/security's stampPeer is required by docker/peer-stamp.cjs,
  // which runs outside the bundle.
  serverExternalPackages: [
    "better-sqlite3",
    "@prisma/adapter-better-sqlite3",
    "acme-client",
    "@peculiar/x509",
    "imapflow",
    "nodemailer",
    "patchright-core",
    "quickjs-emscripten-core",
    "@jitl/quickjs-singlefile-cjs-release-sync",
    "node-cron",
    "ssh2",
    "sharp",
    "@img/sharp-wasm32",
    "js-yaml",
    "@kaperkunde/security",
  ],
  // patchright-core reads its list of browser builds with a path it works
  // out at runtime, which the file tracing cannot follow; without the file,
  // every import of it throws and the browser never starts
  // (scripts/standalone.test.ts). sharp's WebAssembly is read the same way:
  // without it, pcp.image fails in the image and the app.
  outputFileTracingIncludes: {
    "/**": [patchrightBrowsersJson, sharpWasm, yamlWorker, programWorker],
  },
  experimental: {
    // Next.js keeps what it renders again (a static page after a
    // revalidatePath, an optimised image) in memory only, never in .next: in
    // the image the app's files are root's and read-only for PCP's user
    // (Dockerfile), and in the desktop app they are part of the signed app.
    isrFlushToDisk: false,
    // An uploaded OpenAPI schema (up to the owner's limit, `resourceLimits().specBytes`) and an export
    // file to restore (up to MAX_EXPORT_FILE_BYTES, 64 MB) travel in a
    // Server Action's body; Next's default limit is 1 MB. This applies to
    // every action, and each checks its own file's size again before
    // reading it (lib/actions/endpoints.ts, lib/actions/backup.ts).
    serverActions: { bodySizeLimit: "70mb" },
  },
  // Next.js takes a slash at the end off every address before a route sees
  // it. A service behind a public address (app/services/) gets its path as
  // the client sent it: many answer /mcp with a redirect to /mcp/, and the
  // two would send a client back and forth. Everywhere else it is as it was.
  skipTrailingSlashRedirect: true,
  async redirects() {
    return [
      {
        source: "/:first((?!services/|\\.well-known/)[^/]+)/:rest*/",
        destination: "/:first/:rest*",
        permanent: true,
      },
    ]
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // Browsers ignore HSTS over plain http, so this is inert on a LAN
          // and only takes effect behind a TLS proxy.
          {
            key: "Strict-Transport-Security",
            value: "max-age=31536000; includeSubDomains",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        // Not a published page's own files (app/pages/[id]/site/): PCP's
        // page around them frames them, and they may frame each other. Their
        // sandbox makes them no page of PCP's (lib/core/pages/pages.ts).
        source: "/((?!pages/[^/]+/site/).*)",
        headers: [{ key: "X-Frame-Options", value: "DENY" }],
      },
    ]
  },
}

export default nextConfig
