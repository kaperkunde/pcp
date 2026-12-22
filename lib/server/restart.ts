import { installHost } from "@/lib/core/updates/install"

/**
 * How long the shutdown gets before the process is ended outright: it waits
 * for requests in flight, and a live view of the browser never ends by
 * itself.
 */
export const SHUTDOWN_GRACE_MS = 30_000

/**
 * How PCP ends to be started again, or null where nothing would start it.
 * Only the Linux installer's container: install.sh sets PCP_INSTALLER and
 * gives the container a restart policy (the Quadlet unit's Restart=always,
 * or --restart unless-stopped). Never the desktop app, a checkout or an
 * image someone else runs.
 */
export function installerRestart(
  env: Record<string, string | undefined> = process.env,
): (() => void) | null {
  if (env.PCP_INSTALLER !== "1" || installHost(env).kind !== "container") {
    return null
  }

  return () => {
    // The shutdown a stop of the container runs: Next.js closes its server
    // and database work and exits, Playwright closes its browsers.
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref()
    process.kill(process.pid, "SIGTERM")
  }
}
