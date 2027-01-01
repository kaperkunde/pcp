import path from "node:path"

import { appVitestConfig } from "@kaperkunde/config/vitest"
import { chromium } from "patchright-core"

import { nameMachineChromium } from "./scripts/machine-chromium"

// Before the workers start, which inherit it: the browser's tests look for
// their Chromium there (lib/core/browser/executable.ts).
nameMachineChromium(chromium)

// Every test file has a process of its own, and each compiled the same
// packages again: Node keeps what it compiled here for the next one. The
// test processes inherit it, and Node drops what no longer fits.
process.env.NODE_COMPILE_CACHE ??= path.join(
  import.meta.dirname,
  "node_modules/.cache/node-compile",
)

export default appVitestConfig({
  root: import.meta.dirname,
  include: [
    "lib/**/*.test.ts",
    "scripts/**/*.test.ts",
    "desktop/*.test.mjs",
    "desktop/scripts/*.test.mjs",
  ],
  overrides: {
    test: {
      // Cheaper key derivation for tests (see the file).
      setupFiles: ["./vitest.setup.ts"],
      // One file per processor, not one fewer (Vitest's default): the
      // suites that drive Chromium spend much of their time waiting on it,
      // and the whole run was about a sixth faster this way on four
      // processors.
      maxWorkers: "100%",
      // Vitest gives a test five seconds. With a file on every processor, a
      // busy CI runner takes four for a few that are right, and one that runs
      // out goes on under the next tests and fails them too. How fast code
      // must be is for a test to assert, never for this limit.
      testTimeout: 20_000,
      // A hook has a limit of its own, ten seconds, which a describe's
      // longer `timeout` does not reach, and one that runs out fails the test
      // it prepares. Most set up a vault, and the first in a file compiles
      // and warms up what that needs: seconds on a crowded processor. As
      // above, it only ends what hangs.
      hookTimeout: 60_000,
      // Tests act far faster than a person: pacing (lib/core/pacing/) is
      // off except in the tests that turn it on to check it.
      env: { PCP_PACING: "off" },
    },
  },
})
