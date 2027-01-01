import type { VaultContext } from "../context"
import { keyedHash } from "../crypto"
import { canonicalJson } from "../permission-rules"
import type { PermissionAsk, PermissionView } from "../permissions"
import { approvalFacts, type ApprovalFacts } from "./approval-facts"

/**
 * Which requests a knock on a trusted phone may answer (knock.ts), and the
 * version of a request a knock is for. Deletions included, whatever is asked
 * is the owner's to approve this way, as long as the phone can say all of it:
 * its facts are whole and plain (approval-facts.ts), and the answer is a
 * plain yes.
 */
export type SpokenRequest = {
  facts: ApprovalFacts | null
  knock: boolean
  revision: string
}

export async function spokenRequest(
  ctx: VaultContext,
  ask: PermissionAsk,
  view: PermissionView,
): Promise<SpokenRequest> {
  const spoken = await approvalFacts(ctx, ask, view)
  const facts = spoken?.facts ?? null
  const knock = spoken !== null && spoken.plain && !needsPage(view)

  return {
    facts,
    knock,
    // Keyed, so that only a phone that was sent it knows it; over all a
    // listener is told, as it is now: a server renamed or a tool's tier
    // raised since is another version, as a change folded in is.
    revision: keyedHash(
      ctx.dek,
      "pcp voice approval v1",
      canonicalJson([
        view.id,
        view.revision,
        view.title,
        view.why,
        facts,
        knock,
      ]),
    ),
  }
}

/**
 * Whether the owner types, ticks or chooses something on the page with their
 * yes, or sees there what no yes may go without. A new part of the page that
 * does goes here.
 */
function needsPage(view: PermissionView): boolean {
  return (
    !view.decisions.some(({ value }) => value === "allow_once") ||
    // Trusting a phone's knocks is never for a knock; a tab handed over is
    // answered on the tab, once they did what was asked there.
    view.kind === "knock_trust" ||
    view.kind === "browser_handover" ||
    view.secretToEnter !== null ||
    view.valueFrom !== null ||
    view.secretSites !== null ||
    view.secretChange?.action === "rotate" ||
    view.secretChange?.action === "scope" ||
    view.alsoAllows.length > 0 ||
    view.scriptReach.length > 0 ||
    view.offersPrivateAddresses ||
    view.proposedAccess !== null ||
    view.proposedLimits !== null ||
    view.settingsChange !== null ||
    view.pcpAccess !== null ||
    view.shareHref !== null
  )
}
