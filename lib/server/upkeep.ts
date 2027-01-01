import "server-only"

import { after } from "next/server"

import { reviewWaiting } from "@/lib/core/agent/trigger"
import { settleIdleBrowser } from "@/lib/core/browser/runtime"
import type { VaultContext } from "@/lib/core/context"
import { runDueSyncs } from "@/lib/core/repos/sync"
import { ensureSealed } from "@/lib/core/sealing/convert"
import {
  autoUpdateServices,
  deliverUploads,
  reconcileServices,
} from "@/lib/core/upstream"
import { catchUpVault } from "@/lib/core/vault-upkeep"

/**
 * What a token's request does for the vault once its answer is sent, with
 * the key it brought (/mcp, and the voice app's API): nothing holds a key
 * in between, and nothing here runs on a timer.
 */
export function requestUpkeep(ctx: VaultContext, publicUrl: string): void {
  // Linked repositories due a sync are synced once this answer is sent,
  // with the key this request brought: nothing holds one in between.
  after(() => runDueSyncs(ctx, { publicUrl }))
  // What an older PCP kept in plain text is sealed, a batch at a time;
  // and what once ran at boot (endpoints another version built, the
  // browser's tools) runs once per process, now that a key is here.
  after(() =>
    Promise.all([
      ensureSealed(ctx).catch((error) =>
        console.error("[sealing] could not seal the vault's rows", error),
      ),
      catchUpVault(ctx),
    ]),
  )
  // A browser the idle close left open for its persistent profile's
  // unsaved changes is saved and closed with this request's key (#205).
  after(() => settleIdleBrowser(ctx))
  // Services the owner left running whose container stopped are started
  // again the same way, throttled: never on a timer.
  // And those that update by themselves are looked at for a new image.
  after(async () => {
    await reconcileServices(ctx, { publicUrl })
    await autoUpdateServices(ctx, { publicUrl })
  })
  // Requests the owner's AI agent has not reviewed yet (none could be
  // handed on when they were made) are reviewed the same way (#237).
  after(() => reviewWaiting(ctx, { publicUrl }))
  // Files that arrived by an upload link for a store are saved there the
  // same way: the link holds no key that opens the store.
  after(() =>
    deliverUploads(ctx, { publicUrl }).catch((error) =>
      console.error("[uploads] saving into a store failed", error),
    ),
  )
}
