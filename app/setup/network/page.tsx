import type { Metadata } from "next"
import { redirect } from "next/navigation"

import { AuthShell } from "@/components/auth-shell"
import { DdnsCard, HttpsCard, PcpggCard } from "@/components/network-forms"
import { UpdateCheckCard } from "@/components/updates-card"
import { ButtonLink } from "@kaperkunde/ui/button"
import { hostSettingsManaged } from "@/lib/core/edition"
import { networkOverview } from "@/lib/core/network/runtime"
import { getSetting, SETTING_PUBLIC_URL } from "@/lib/core/settings"
import { getUpdateConfig } from "@/lib/core/updates/state"
import { getVault } from "@/lib/core/vault"
import { requireContext } from "@/lib/server/session"
import { featureOn } from "@/lib/core/edition"

export const metadata: Metadata = { title: "Reach PCP from anywhere" }
export const dynamic = "force-dynamic"

/**
 * The optional step after setup: pcp.gg, or dynamic DNS and HTTPS, for an
 * owner running PCP at home. The same forms are rows under Settings › Network.
 */
export default async function SetupNetworkPage() {
  const ctx = await requireContext()

  // pcp.gg keeps a hosted PCP reachable (lib/core/edition.ts): nothing here
  // is the owner's to set.
  if (hostSettingsManaged()) {
    redirect("/home")
  }
  const [network, pinned, updates, vault] = await Promise.all([
    networkOverview(),
    getSetting(ctx, SETTING_PUBLIC_URL),
    getUpdateConfig(),
    getVault(ctx.vaultId),
  ])

  return (
    <AuthShell
      title="Reach PCP from anywhere (optional)"
      intro={
        <p>
          If PCP runs at home and assistants should reach it from outside,
          connect it to pcp.gg, or let PCP keep a name pointed at your
          connection and serve itself over HTTPS. Skip this if PCP is only for
          this network, or if you put your own proxy in front of it. You can
          change it later under Settings.
        </p>
      }
    >
      <ButtonLink href="/home" variant="secondary" size="lg">
        Skip for now — open PCP
      </ButtonLink>
      <PcpggCard
        pcpgg={network.pcpgg}
        ports={network.ports}
        pinnedPublicUrl={pinned}
        username={vault.name}
      />
      <DdnsCard ddns={network.ddns} />
      <HttpsCard
        https={network.https}
        turnedOff={network.httpsTurnedOff}
        ddnsName={network.ddnsName}
        ports={network.ports}
        pinnedPublicUrl={pinned}
        username={vault.name}
        pcpggName={network.pcpgg ? network.pcpgg.name : undefined}
      />
      {featureOn("updates") ? <UpdateCheckCard check={updates.check} /> : null}
      <ButtonLink href="/home" size="lg">
        Done — open PCP
      </ButtonLink>
    </AuthShell>
  )
}
