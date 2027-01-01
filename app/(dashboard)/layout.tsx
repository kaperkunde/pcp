import { after } from "next/server"
import type { ReactNode } from "react"

import { OwnerQueueProvider } from "@/components/answer-queue"
import { reviewWaiting } from "@/lib/core/agent/trigger"
import { AppSidebar } from "@/components/app-sidebar"
import { FeaturesProvider } from "@/components/features-context"
import { SiteFooter } from "@/components/site-footer"
import { findBrowserServer } from "@/lib/core/browser/server"
import { listOwnerNotices } from "@/lib/core/owner-notices"
import { listPendingRequests } from "@/lib/core/permissions"
import { runDueSyncs } from "@/lib/core/repos/sync"
import { ensureSealed } from "@/lib/core/sealing/convert"
import { catchUpVault } from "@/lib/core/vault-upkeep"
import { settleIdleBrowser } from "@/lib/core/browser/runtime"
import {
  autoUpdateServices,
  deliverUploads,
  reconcileServices,
} from "@/lib/core/upstream"
import { availableUpdate } from "@/lib/core/updates/state"
import { featureOn, features } from "@/lib/core/edition"
import { getVault } from "@/lib/core/vault"
import { PCP_VERSION } from "@/lib/core/version"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireSession } from "@/lib/server/session"

export const dynamic = "force-dynamic"

/**
 * Every signed-in page: the sidebar (DESIGN.md › Navigation) and the
 * content column beside it, 960px at most; a single thing's page narrows
 * itself with PageColumn.
 */
export default async function DashboardLayout({
  children,
}: {
  children: ReactNode
}) {
  const { ctx } = await requireSession()
  const publicUrl = await publicUrlFor(ctx)
  const [vault, pending, notices, update, browser] = await Promise.all([
    getVault(ctx.vaultId),
    listPendingRequests(ctx, publicUrl),
    listOwnerNotices(ctx),
    availableUpdate(),
    findBrowserServer(ctx),
  ])

  // Linked repositories due a sync are synced once this page is sent, with
  // the key the owner's session brought: nothing holds one in between.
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
  // Services you left running whose container stopped (the SSH server
  // restarted) are started again the same way, throttled.
  // Those you let update by themselves are looked at for a new image.
  after(async () => {
    await reconcileServices(ctx, { publicUrl })
    await autoUpdateServices(ctx, { publicUrl })
  })
  // Files an assistant's upload link took for a store are saved there.
  after(() =>
    deliverUploads(ctx, { publicUrl }).catch((error) =>
      console.error("[uploads] saving into a store failed", error),
    ),
  )
  // Requests your AI agent has not reviewed yet are reviewed the same way,
  // a few at a time, throttled (#237).
  after(() => reviewWaiting(ctx, { publicUrl }))

  return (
    <FeaturesProvider features={features()}>
      <OwnerQueueProvider
        initial={{
          total: pending.total,
          requests: pending.requests.map((request) => ({
            ...request,
            createdAt: request.createdAt.toISOString(),
          })),
          notices,
        }}
      >
        <div className="flex min-h-dvh flex-col md:flex-row">
          <AppSidebar
            vaultName={vault.name}
            version={PCP_VERSION}
            update={update}
            browser={featureOn("browser") && (browser?.enabled ?? false)}
          />
          <div className="flex min-w-0 flex-1 flex-col">
            <main className="flex w-full flex-1 flex-col px-4 py-8 text-sm sm:px-8 md:px-12 md:py-10">
              <div className="mx-auto flex w-full max-w-[960px] flex-col gap-8">
                {children}
              </div>
            </main>
            <SiteFooter />
          </div>
        </div>
      </OwnerQueueProvider>
    </FeaturesProvider>
  )
}
