import { existsSync } from "node:fs"
import path from "node:path"

import { chromiumExecutable } from "@kaperkunde/config/playwright"

/**
 * A cloud container comes with a Chromium of its own, linked as `chromium` in
 * PLAYWRIGHT_BROWSERS_PATH. Its build is the image's, so after an update of
 * Playwright here it is not in the folder Playwright looks in: the e2e suite
 * fails to start and the browser's unit tests skip themselves. The Playwright
 * and Vitest configs call this to name that Chromium in
 * PLAYWRIGHT_CHROMIUM_EXECUTABLE, which both suites read and hand on to what
 * they start. Nothing changes where the variable is set, or where the build
 * this Playwright wants is installed, as in CI.
 */
export function nameMachineChromium(
  playwright: { executablePath(): string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (chromiumExecutable(env) || !env.PLAYWRIGHT_BROWSERS_PATH) return

  const machines = path.join(env.PLAYWRIGHT_BROWSERS_PATH, "chromium")
  if (!existsSync(machines) || existsSync(playwright.executablePath())) return

  env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = machines
}
