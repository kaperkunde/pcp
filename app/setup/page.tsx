import type { Metadata } from "next"
import { redirect } from "next/navigation"

import { AuthShell } from "@/components/auth-shell"
import { SetupForm } from "@/components/setup-form"
import { SubmitButton } from "@kaperkunde/ui/submit-button"
import { claimSetupAction } from "@/lib/actions/auth"
import {
  claimAllows,
  claimRefusal,
  setupClaimState,
} from "@/lib/core/setup-claim"
import { isSetUp } from "@/lib/core/vault"
import { currentSession } from "@/lib/server/session"
import { currentClaimState } from "@/lib/server/setup-claim"

export const metadata: Metadata = { title: "Set up" }
export const dynamic = "force-dynamic"

export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const alreadySetUp = await isSetUp()

  // Setting the session cookie in the setup action re-renders this page,
  // so the owner who just set up must not be bounced away before they
  // have read their recovery key: only strangers are sent to sign in.
  if (alreadySetUp && !(await currentSession())) {
    redirect("/login")
  }

  if (!alreadySetUp) {
    // A PCP pcp.gg hosts is set up only from the link pcp.gg showed the
    // buyer (lib/core/setup-claim.ts): its claim goes into a cookie first,
    // so the address no longer holds it. A self-hosted PCP is open.
    const { claim } = await searchParams
    const linked = typeof claim === "string" ? claim : null
    const state = linked
      ? await setupClaimState(linked)
      : await currentClaimState()

    if (!claimAllows(state)) {
      return <SetupClaimRefused message={claimRefusal(state)} />
    }

    if (linked && state === "valid") {
      return <SetupClaimStep claim={linked} />
    }
  }

  return <SetupForm alreadySetUp={alreadySetUp} />
}

function SetupClaimRefused({ message }: { message: string }) {
  return (
    <AuthShell title="Set up your PCP" intro={<p>{message}</p>}>
      {null}
    </AuthShell>
  )
}

function SetupClaimStep({ claim }: { claim: string }) {
  return (
    <AuthShell
      title="Set up your PCP"
      intro={
        <p>
          pcp.gg made this PCP for you. Continue to choose the password that
          locks it, or to restore an export of another PCP.
        </p>
      }
    >
      <form action={claimSetupAction}>
        <input type="hidden" name="claim" value={claim} />
        <SubmitButton size="lg" className="w-full">
          Continue
        </SubmitButton>
      </form>
    </AuthShell>
  )
}
