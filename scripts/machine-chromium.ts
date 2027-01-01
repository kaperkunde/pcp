import { existsSync } from "node:fs"

import { chromiumExecutable } from "@kaperkunde/config/playwright"

/**
 * A cloud container comes with a Chromium of its own, linked as `chromium` in
 * PLAYWRIGHT_BROWSERS_PATH. Its build is the image's, so after an update of
 * Playwright here it is not in the folder Playwright looks in: the e2e suite
 * fails to start and the browser's unit tests skip themselves. The Playwright
 * and Vitest configs call this to name that Chromium in
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE, which both suites read and hand on to what
 * they start: the shared Playwright preset finds that Chromium by itself, but
 * only for its own launches. The variable is left alone where it is set, also
 * to nothing (the preset's word for Playwright's own build), and where the
 * build this Playwright wants is installed, as in CI.
 */
export function nameMachineChromium(
  playwright: { executablePath(): string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.PLAYWRIGHT_CHROMIUM_EXECUTABLE !== undefined) return

  const machines = chromiumExecutable(env)
  if (!machines || existsSync(playwright.executablePath())) return

  env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = machines
}
