export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Which PCP this is (lib/core/edition.ts): a PCP_EDITION, PCP_FEATURES
    // or PCP_LIMITS it cannot use stops it here, before it serves anything
    // with the hosted limits off.
    const { checkEditionConfig } = await import("@/lib/core/edition")
    const which = checkEditionConfig()

    if (which === "hosted") {
      console.log("[edition] hosted by pcp.gg")
    }

    // The schema is brought up to date before the first request: a single
    // container with a SQLite file has nowhere else to do it. See
    // lib/core/migrate.ts for why this is not `prisma migrate deploy`.
    const { applyMigrations } = await import("@/lib/core/migrate")
    const result = applyMigrations()

    if (result.applied.length > 0) {
      console.log(
        `[db] applied ${result.applied.length} migration(s): ${result.applied.join(", ")}`,
      )
    }

    // A request the owner allowed whose run ended with the last process
    // would say it is running for good (lib/core/permission-close.ts).
    const { endInterruptedRuns } = await import("@/lib/core/permission-close")
    await endInterruptedRuns().catch((error) =>
      console.error("[permissions] could not end interrupted runs", error),
    )

    // How much of the machine PCP may use (lib/core/resources/): read once
    // now, so what reads it synchronously starts from the owner's settings.
    const { loadResourceLimits } = await import("@/lib/core/resources/state")
    await loadResourceLimits().catch((error) =>
      console.error("[resources] could not read the settings", error),
    )

    // What PCP keeps only for a while (ended sign-ins, kept results, old
    // permission requests, old days of the request log): removed once now,
    // then on the owner's schedule (lib/core/cleanup/runtime.ts).
    const { startCleanup } = await import("@/lib/core/cleanup/runtime")
    await startCleanup()

    // Endpoints another version built, and the browser's tools, are
    // caught up by each vault's first request: their tools are sealed
    // under its key, which nothing here holds (lib/core/vault-upkeep.ts).

    // Dynamic DNS and HTTPS, if the owner turned them on: off by default,
    // so nothing listens or runs here for anyone with a proxy of their own.
    const { setNetworkRestart, startNetwork } =
      await import("@/lib/core/network/runtime")
    // In the Linux installer's container, PCP restarts itself when pcp.gg
    // stays out of reach (lib/server/restart.ts).
    const { installerRestart } = await import("@/lib/server/restart")
    setNetworkRestart(installerRestart())
    await startNetwork()

    // A call with the owner's phone goes on over a restart: as PCP stops,
    // both ends are told (lib/core/voice/restart.ts).
    const { watchStop } = await import("@/lib/core/voice/restart")
    watchStop()

    // The daily check for a newer release, unless the owner turned it off:
    // then there is no timer and no request (lib/core/updates/runtime.ts).
    const { startUpdates } = await import("@/lib/core/updates/runtime")
    await startUpdates()

    // run_code's sandbox container, when the compose file for it set
    // PCP_SANDBOX_SOCKET: PCP listens there for its runner. Without it
    // nothing listens (lib/core/code/sandbox.ts).
    const { startSandbox } = await import("@/lib/core/code/sandbox")
    await startSandbox().catch((error) =>
      console.error("[sandbox] could not listen for the runner", error),
    )
  }
}
