import {
  BookOpen,
  ChevronLeft,
  Download,
  FolderGit2,
  Gauge,
  Globe,
  KeyRound,
  ListChecks,
  Play,
  Server,
  Settings,
  SlidersHorizontal,
  SquareCode,
  StickyNote,
  Timer,
  TriangleAlert,
} from "lucide-react"
import type { Metadata } from "next"
import { after } from "next/server"
import Link from "next/link"
import { redirect } from "next/navigation"

import { AccessReview } from "@/components/access-review"
import { AllClearAfter, AnsweredBefore } from "@/components/answer-queue"
import { RelativeDate } from "@/components/local-date"
import { MemoryReview } from "@/components/memory-review"
import { PageHeader } from "@kaperkunde/ui/page"
import { PageColumn } from "@kaperkunde/ui/page"
import { PermissionConflicts } from "@/components/permission-conflicts"
import { PermissionDecision } from "@/components/permission-decision"
import { PermissionFiles } from "@/components/permission-files"
import { PermissionKeptValues } from "@/components/permission-kept-values"
import { PermissionLines } from "@/components/permission-lines"
import { PermissionOutcome } from "@/components/permission-outcome"
import { PermissionWhy } from "@/components/permission-why"
import { RefreshWhileRunning } from "@/components/refresh-while-running"
import { PermissionReview } from "@/components/permission-review"
import { AGENT_MAX_INSTRUCTIONS_CHARS } from "@/lib/core/agent/limits"
import { reviewRuleFor } from "@/lib/core/agent/request-rule"
import { RepoReview } from "@/components/repo-review"
import { RunReview } from "@/components/run-review"
import { ButtonLink, buttonVariants } from "@kaperkunde/ui/button"
import { Card } from "@kaperkunde/ui/card"
import { IconTile } from "@/components/ui/icon-tile"
import { ShownInFull } from "@/components/shown-in-full"
import { SkillReview } from "@/components/skill-review"
import { SecretChangeReview } from "@/components/secret-change-review"
import { TokenGroupReview } from "@/components/token-group-review"
import { ToolGroupsReview } from "@/components/tool-groups-review"
import { WrapperReview } from "@/components/wrapper-review"
import { readAgentConfig, reviewsOn } from "@/lib/core/agent/config"
import { reviewToolChoices } from "@/lib/core/agent/grant"
import { readReview, reviewRequest, stillWaits } from "@/lib/core/agent/review"
import { getTab } from "@/lib/core/browser/runtime"
import { listOwnToolTiers } from "@/lib/core/own-tool-tiers"
import { getAccessProposal, getPermissionView } from "@/lib/core/permissions"
import type { PermissionView } from "@/lib/core/permissions"
import type { ServerKind } from "@/lib/core/servers"
import { publicUrlFor } from "@/lib/server/public-url"
import { requireContext } from "@/lib/server/session"
import { pcpAccessSetup } from "@/lib/server/pcp-access-setup"
import { cn } from "@/lib/utils"

export const metadata: Metadata = {
  title: "Permission",
  robots: { index: false, follow: false },
}

export const dynamic = "force-dynamic"

const STATUS: Record<string, string> = {
  executed: "You allowed this and it ran.",
  running: "You allowed this; it is running now.",
  failed: "You allowed this, but it did not go through.",
  declined: "You said no, so nothing ran.",
  withdrawn: "Withdrawn by the assistant, so nothing ran.",
  closed: "The tab was closed before you were done, so nothing more happens.",
  expired: "This expired without an answer, so nothing ran.",
}

/** The same, for one run of a program (#226): the yes runs nothing itself. */
const RUN_STATUS: Record<string, string> = {
  ...STATUS,
  executed:
    "You allowed this run. It goes ahead when the assistant sends the program again.",
  failed: "You allowed this run, but it could not be recorded.",
}

/** The same, for tool levels an assistant proposed. */
const ACCESS_STATUS: Record<string, string> = {
  // The same words the save itself shows (access-review.tsx): the page
  // re-renders as answered right after, and the two must not differ.
  executed: "You saved these changes.",
  running: "Saving now.",
  failed: "You saved, but the levels and tiers were not written.",
  declined: "You said no, so no tool's level changed.",
  withdrawn: "Withdrawn by the assistant, so no tool's level changed.",
  expired: "This expired without an answer, so no tool's level changed.",
}

const STATUS_TONE: Record<string, "ok" | "warning" | "error" | "off"> = {
  executed: "ok",
  running: "warning",
  failed: "error",
  declined: "off",
  withdrawn: "off",
  closed: "off",
  expired: "off",
}

/** Nothing for the assistant to hear: it ended without your answer. */
const UNANSWERED = new Set(["expired", "withdrawn", "closed"])

/**
 * Where an assistant sends you to answer something it asked PCP for
 * (lib/core/permissions.ts): when its app cannot show the question itself,
 * or you would rather decide here. A hand-over whose tab is open is
 * answered on the tab, in the Browser page's tabs view, which this sends
 * you on to; once answered, or with its tab gone, it is shown here.
 */
export default async function PermissionPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const ctx = await requireContext()
  const { id } = await params
  const publicUrl = await publicUrlFor(ctx)
  const [view, review, agent] = await Promise.all([
    getPermissionView(ctx, id, { publicUrl }),
    readReview(ctx, id),
    readAgentConfig(ctx),
  ])

  if (!view) {
    return (
      <PageColumn width="narrow">
        <PageHeader title="Permission" />
        <p className="text-muted-foreground" role="alert">
          There is no request waiting for you at this link.
        </p>
      </PageColumn>
    )
  }

  const pending = view.status === "pending"
  const knocked = view.knockedOn
    ? `You approved it with a knock on ${view.knockedOn.name ?? "a phone since removed"}.`
    : null

  // A hand-over is answered on its tab while the tab is open. Only whether
  // it is open is asked: nothing here waits for its page to answer.
  if (
    view.kind === "browser_handover" &&
    pending &&
    view.browserTabId &&
    getTab(ctx.vaultId, view.browserTabId)
  ) {
    redirect(`/browser?tab=${encodeURIComponent(view.browserTabId)}`)
  }

  // Your AI agent reviews every request (#237): one it has not reviewed at
  // this version yet (none could be handed on, PCP restarted) is reviewed
  // once this page is sent, with this request's key.
  // A tool call's instructions to your agent and its level (#252), and
  // whether it reviews the tool's calls at all (#254).
  const agentRule =
    (pending && reviewsOn(agent)) || review
      ? await reviewRuleFor(ctx, view)
      : null
  // A revoked or expired token's request is not reviewed.
  const reviewing =
    pending &&
    reviewsOn(agent) &&
    agentRule?.review !== false &&
    (await stillWaits(ctx, id))

  if (reviewing && (!review || review.stale)) {
    after(() => reviewRequest(ctx, id, { publicUrl }))
  }
  // What it could be given for this request, for you to give it (#251).
  const agentTools = reviewing ? await reviewToolChoices(ctx, id) : null
  const memory = view.kind === "memory_share" || view.kind === "memory_change"
  const access = view.kind === "access"
  // A memory's outcome says what was done, whichever answer it was. Saved
  // levels' outcome is written for the assistant; the status says it here.
  const showOutcome =
    (!access || view.interrupted) &&
    (view.status === "executed" ||
      view.status === "failed" ||
      (memory && view.status === "declined")) &&
    view.outcome

  const proposal =
    access && pending
      ? await getAccessProposal(ctx, id, await listOwnToolTiers(ctx))
      : null
  // A long list of levels (an access request's, or a new server's beside
  // its approval), a wrapper's programs or a skill want room.
  const roomy = Boolean(
    (access && pending) ||
    view.proposedAccess !== null ||
    view.proposedLimits !== null ||
    view.settingsChange !== null ||
    view.wrapper !== null ||
    view.toolGroups !== null ||
    view.tokenGroup !== null ||
    view.skill !== null ||
    view.repo !== null,
  )

  return (
    <PageColumn width={roomy ? "wide" : "narrow"}>
      <Link
        href="/home"
        className="-mb-4 -ml-1 inline-flex items-center gap-0.5 self-start text-sm text-primary hover:text-accent-foreground"
      >
        <ChevronLeft aria-hidden className="size-4" />
        Home
      </Link>
      <AnsweredBefore
        className={cn("mx-auto w-full", !roomy && "max-w-[720px]")}
      />
      <Card
        className={cn(
          "mx-auto w-full gap-6 rounded-[18px] p-5 sm:p-8",
          pending && "ring-1 ring-warning/25",
          !roomy && "max-w-[720px]",
        )}
      >
        <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
          <span
            aria-hidden
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground"
          >
            {view.tokenName.slice(0, 1).toUpperCase()}
          </span>
          <span className="min-w-0">
            <Link
              href={`/tokens/${view.tokenId}`}
              className="font-semibold text-foreground break-words hover:text-primary"
            >
              {view.tokenName}
            </Link>{" "}
            {pending ? "is asking" : "asked"} ·{" "}
            <RelativeDate value={view.createdAt} />
            {view.asker ? (
              <>
                {view.asker.helper
                  ? ` · Helper “${view.asker.helper.name}” of session ${view.asker.code}`
                  : ` · Session ${view.asker.code}`}
                {view.asker.app ? ` of ${view.asker.app}` : null}
                {view.asker.since ? (
                  <>
                    , first seen <RelativeDate value={view.asker.since} />
                  </>
                ) : null}
              </>
            ) : null}
          </span>
        </div>

        <div className="flex items-center gap-4">
          <RequestTile view={view} />
          <h1 className="min-w-0 text-[22px] leading-tight font-bold tracking-[-0.015em] break-words sm:text-[26px]">
            {view.title}
          </h1>
        </div>

        {view.why ? <PermissionWhy why={view.why} /> : null}

        {/* Your agent's review first, over the request's details (#252). */}
        {reviewing || review || (pending && agentRule) ? (
          <PermissionReview
            id={view.id}
            initial={reviewing && review?.stale ? null : review}
            pending={reviewing}
            waiting={pending}
            tools={agentTools}
            rule={agentRule}
            agentOn={reviewsOn(agent)}
          />
        ) : null}

        {view.memory ? (
          <MemoryReview memory={view.memory} asking={view.kind} />
        ) : view.run ? (
          <>
            <RunReview shown={view.run} />
            {/* The lines after the calls the review lists. */}
            <PermissionLines
              lines={view.lines.slice(view.run.entries.length)}
            />
          </>
        ) : (
          <PermissionLines
            lines={
              // What each token gains and loses has a review of its own.
              view.tokenGroup
                ? view.lines.filter((line) => !view.ownerOnly.includes(line))
                : view.lines
            }
          />
        )}
        {view.files.length > 0 ? (
          <PermissionFiles
            requestId={view.id}
            files={view.files}
            pending={pending}
          />
        ) : null}
        {view.keptValues.length > 0 ? (
          <PermissionKeptValues values={view.keptValues} />
        ) : null}
        {view.skill ? <SkillReview skill={view.skill} /> : null}
        {view.full ? (
          <ShownInFull
            parts={view.full}
            open={
              view.kind === "script_use" ||
              view.kind === "pcp_update" ||
              view.kind === "run" ||
              view.kind === "settings_change" ||
              view.serverKind === "support"
            }
          />
        ) : null}
        {view.warning && view.memory ? (
          // The text is what to check; the warning says what to look for,
          // under it, without drawing the eye away from it.
          <p
            className="border-l-2 border-separator pl-3 text-sm text-muted-foreground"
            role="note"
          >
            {view.warning}
          </p>
        ) : view.warning ? (
          <p
            className="flex items-start gap-3 rounded-xl bg-warning/10 p-4 ring-1 ring-warning/30"
            role="note"
          >
            <TriangleAlert
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-warning"
            />
            <span className="min-w-0 break-words">{view.warning}</span>
          </p>
        ) : null}
        {view.wrapper ? <WrapperReview shown={view.wrapper} /> : null}
        {view.toolGroups ? <ToolGroupsReview shown={view.toolGroups} /> : null}
        {view.tokenGroup ? <TokenGroupReview shown={view.tokenGroup} /> : null}
        {view.secretChange ? (
          <SecretChangeReview shown={view.secretChange} />
        ) : null}
        {view.repo ? <RepoReview shown={view.repo} /> : null}
        {pending && proposal ? (
          <>
            <p className="text-muted-foreground">
              The assistant&apos;s levels and tiers are filled in below and
              every change is marked. Change any of them, then save; you can
              change levels again on the token&apos;s page, and tiers on each
              server&apos;s.
              {proposal.gone > 0
                ? ` ${proposal.gone} of the proposed tools are no longer on this token and are left out.`
                : null}
            </p>
            <AccessReview
              id={view.id}
              servers={proposal.servers}
              proposed={proposal.proposed}
              tiers={proposal.tiers}
              proposedTiers={proposal.proposedTiers}
              ownTools={proposal.ownTools}
              sharedWith={proposal.sharedWith}
              rules={proposal.rules}
              maxInstructions={AGENT_MAX_INSTRUCTIONS_CHARS}
            />
          </>
        ) : pending ? (
          <>
            <PermissionConflicts conflicts={view.conflicts} />
            <PendingNote view={view} />
            {view.shareHref ? (
              // A push is agreed to on its review, after every file.
              <div>
                <ButtonLink href={view.shareHref} size="lg">
                  Open the push&apos;s review
                </ButtonLink>
              </div>
            ) : null}
            <PermissionDecision
              id={view.id}
              revision={view.revision}
              decisions={view.decisions}
              session={view.asker?.code ?? null}
              secret={
                view.secretChange?.action === "rotate"
                  ? {
                      name: view.secretChange.secretName,
                      exists: false,
                      kind: view.secretChange.kind === "totp" ? "totp" : "text",
                      generate: view.secretChange.generate,
                      defaultRecipe: view.secretChange.defaultRecipe,
                      label:
                        view.secretChange.kind === "totp"
                          ? `New seed of "${view.secretChange.secretName}"`
                          : `New value of "${view.secretChange.secretName}"`,
                      hint: "It replaces the value the secret has now, encrypted, and everything that uses it gets the new one. The assistant never sees it.",
                    }
                  : view.secretToEnter
              }
              valueFrom={view.valueFrom}
              allowForFixed={
                view.kind === "secret_use" || view.kind === "secret_request"
              }
              every={
                view.kind === "memory_share" && view.memory
                  ? { asked: view.memory.always }
                  : null
              }
              privateAddresses={view.offersPrivateAddresses}
              access={view.proposedAccess}
              limits={view.proposedLimits}
              settings={view.settingsChange}
              sites={view.secretSites}
              scopeChanges={
                view.secretChange?.action === "scope"
                  ? {
                      secretName: view.secretChange.secretName,
                      changes: view.secretChange.changes,
                      stale: view.secretChange.stale,
                    }
                  : null
              }
              alsoAllows={view.alsoAllows}
              scriptReach={view.scriptReach}
              pcpAccess={
                view.pcpAccess
                  ? { offer: view.pcpAccess, setup: await pcpAccessSetup(ctx) }
                  : null
              }
            />
          </>
        ) : (
          <PermissionOutcome
            status={
              memory && showOutcome
                ? knocked
                : view.interrupted
                  ? "You allowed this, but how it ended was not recorded."
                  : ((access
                      ? ACCESS_STATUS
                      : view.kind === "run"
                        ? RUN_STATUS
                        : STATUS)[view.status] ?? view.status) +
                    (knocked ? ` ${knocked}` : "")
            }
            tone={STATUS_TONE[view.status] ?? "off"}
            outcome={showOutcome ? view.outcome : null}
            outcomeIsError={view.outcomeIsError}
            tell={!UNANSWERED.has(view.status) && view.kind !== "knock_trust"}
          />
        )}
        {view.status === "running" ? <RefreshWhileRunning /> : null}
        {view.connect ? (
          <div className="flex flex-wrap items-center gap-3">
            {/* A plain anchor, not next/link: the route redirects to the
                server's sign-in page, which must be a full page load. */}
            <a
              href={`/api/servers/${view.connect.serverId}/oauth/start`}
              className={buttonVariants({ size: "sm" })}
            >
              Connect {view.connect.name}
            </a>
            <span className="text-muted-foreground">
              {view.connect.name} needs you to sign in before it can be used.
            </span>
          </div>
        ) : null}
      </Card>
      <AllClearAfter
        className={cn("mx-auto w-full", !roomy && "max-w-[720px]")}
      />
    </PageColumn>
  )
}

/** The tile before the title: the server's kind, or what the request is about. */
function RequestTile({ view }: { view: PermissionView }) {
  const tile = "max-sm:size-11 max-sm:rounded-xl"

  if (view.serverKind) {
    return (
      <IconTile
        size="lg"
        kind={view.serverKind as ServerKind}
        className={tile}
      />
    )
  }

  switch (view.kind) {
    case "memory_share":
    case "memory_change":
      return <IconTile size="lg" icon={BookOpen} className={tile} />
    case "skill_change":
      return <IconTile size="lg" icon={ListChecks} className={tile} />
    case "repo_change":
    case "repo_share":
    case "repo_link":
      return <IconTile size="lg" icon={FolderGit2} className={tile} />
    case "note_change":
      return <IconTile size="lg" icon={StickyNote} className={tile} />
    case "service_change":
      return <IconTile size="lg" kind="service" className={tile} />
    case "access":
      return <IconTile size="lg" icon={SlidersHorizontal} className={tile} />
    case "fetch":
    case "browse":
    case "browser_handover":
    case "exit_use":
      return <IconTile size="lg" icon={Globe} className={tile} />
    case "secret_use":
    case "secret_request":
    case "secret_sites_change":
    case "secret_change":
      return <IconTile size="lg" icon={KeyRound} className={tile} />
    case "script_use":
      return <IconTile size="lg" icon={SquareCode} className={tile} />
    case "tab_pace":
      return <IconTile size="lg" icon={Timer} className={tile} />
    case "limits_change":
      return <IconTile size="lg" icon={Gauge} className={tile} />
    case "settings_change":
      return <IconTile size="lg" icon={Settings} className={tile} />
    case "pcp_update":
      return <IconTile size="lg" icon={Download} className={tile} />
    case "run":
      return <IconTile size="lg" icon={Play} className={tile} />
    default:
      return <IconTile size="lg" icon={Server} className={tile} />
  }
}

/** What the answers do, in the owner's words, before the buttons. */
function PendingNote({ view }: { view: PermissionView }) {
  const note = "text-[13px] leading-relaxed text-muted-foreground"

  switch (view.kind) {
    case "call":
      return (
        <p className={note}>
          Always allow and Block also decide the calls after this one; Allow for
          lets them run without asking you until that time is up. You can change
          that on the token&apos;s page.
          {view.serverKind === "browser" &&
          (view.tool === "navigate" || view.tool === "tabs")
            ? " Allowing it also lets the tab open the site it names, unless you blocked that site for this token, and keep to its pages while the tab is open; other sites are asked about on their own."
            : null}
        </p>
      )
    case "fetch":
      return (
        <p className={note}>
          Always allow this site and Block this site also decide this
          token&apos;s later requests to the site, and Allow this site for lets
          them through without asking until that time is up.{" "}
          <Link href={`/tokens/${view.tokenId}`} className="underline">
            The token&apos;s page
          </Link>{" "}
          lists every site it reached for, and its method settings.
        </p>
      )
    case "browse":
      return (
        <p className={note}>
          Allow once lets this tab open the site&apos;s pages while it is open.
          Allow this site for, Always allow this site and Block this site decide
          for the token, in the browser and in web fetch, as on{" "}
          <Link href={`/tokens/${view.tokenId}`} className="underline">
            the token&apos;s page
          </Link>
          .
        </p>
      )
    case "exit_use":
      return (
        <p className={note}>
          Allow once sends this one through the exit. Always allow this exit and
          Block this exit decide for the token&apos;s later requests that name
          the exit, in web fetch and the browser; sites are still decided on
          their own, as on{" "}
          <Link href={`/tokens/${view.tokenId}`} className="underline">
            the token&apos;s page
          </Link>
          .
        </p>
      )
    case "browser_handover":
      // Its tab is open no longer: an open one is answered on the tab.
      return (
        <p className={note}>
          The tab this is about is closed, or the browser has closed since, so
          there is nothing left to do in it: say Not now. The{" "}
          <Link href="/browser" className="underline">
            Browser
          </Link>{" "}
          page lists the tabs that are open.
        </p>
      )
    case "secret_use":
      return (
        <p className={note}>
          Allow once types it this time. Allow for 1 hour and Always allow let
          this token have it typed at this site without asking you, for an hour
          or until you end it; Always allow also adds the site to the
          secret&apos;s. You can end either on the token&apos;s page or under{" "}
          <Link href="/secrets" className="underline">
            Secrets
          </Link>
          . While a field holds it, the assistant reads the field as [secret:{" "}
          name] and gets no screenshots of the tab.
        </p>
      )
    case "script_use":
      return (
        <p className={note}>
          Run it once runs this script, in this tab, reaching the other hosts
          you tick, if it asked for any. Allow scripts at this site and Block
          scripts at this site decide this token&apos;s later scripts there
          without asking you (Allow keeps the hosts you ticked for them); you
          can take either back on{" "}
          <Link href={`/tokens/${view.tokenId}`} className="underline">
            the token&apos;s page
          </Link>
          . A script is never run while a field holds a secret PCP typed.
        </p>
      )
    case "tab_pace":
      return (
        <p className={note}>
          Use this pace in the tab sets it for that tab alone, until it closes;
          nothing else changes. What assistants may set without asking you is
          under{" "}
          <Link href="/settings#pacing" className="underline">
            Settings → Pacing
          </Link>
          .
        </p>
      )
    case "run":
      return (
        <p className={note}>
          Allow this run lets this one run of the program make the calls above,
          each up to its count, without stopping to ask you. It sets no level:
          the next run asks again, unless this one fails and certainly did
          nothing: then the same run may be tried again on your yes while it
          lasts. A call the program did not declare still asks you on its own.
          Your levels on{" "}
          <Link href={`/tokens/${view.tokenId}`} className="underline">
            the token&apos;s page
          </Link>{" "}
          stay as they are, and a tool you block there is refused even in this
          run.
        </p>
      )
    case "pcp_update":
      return (
        <p className={note}>
          Install and restart first checks again which version is the newest on
          your channel, then installs it as{" "}
          <Link href="/settings#updates" className="underline">
            Settings → Updates
          </Link>{" "}
          does. If a newer one than this came out since, nothing is installed
          and the assistant can ask again with it. Each install is asked anew.
          The release notes are GitHub&apos;s, shown as they are.
        </p>
      )
    case "secret_request":
      return view.secretToEnter?.origins?.length === 0 ? (
        <p className={note}>
          Saving stores the secret under{" "}
          <Link href="/secrets" className="underline">
            Secrets
          </Link>
          , with no sites yet: the browser types it only after asking you each
          time (Once, or Always at this site, which adds the site), and it is
          sent to a server, service or wrapper only once you approve one that
          names it.
        </p>
      ) : (
        <p className={note}>
          Saving stores the secret under{" "}
          <Link href="/secrets" className="underline">
            Secrets
          </Link>{" "}
          with these sites. Allow one use lets this token have it typed once;
          the others let it, at these sites, for an hour or until you end it.
          Any other use asks you first.
        </p>
      )
    case "secret_sites_change":
      return (
        <p className={note}>
          Applying makes only the changes you ticked, to the sites as shown
          here; the secret&apos;s value stays as it is. A site you take away
          ends every token&apos;s allowance there. You can change its sites any
          time under{" "}
          <Link href="/secrets" className="underline">
            Secrets
          </Link>
          .
        </p>
      )
    case "secret_change":
      return (
        <p className={note}>
          {view.secretChange?.action === "rotate"
            ? "Saving replaces its value; every server, account and wrapper that uses it sends the new one, and a service that takes it is made again with it."
            : view.secretChange?.action === "delete"
              ? "Deleting it cannot be undone; it is deleted only once nothing uses it."
              : view.secretChange?.action === "scope"
                ? "Applying makes only the changes you ticked. A site you take away ends every token's allowance there."
                : "Applying changes only what is shown; its value stays as it is."}{" "}
          Nothing is changed if the secret changed since the assistant asked.
          You can change any secret yourself under{" "}
          <Link href="/secrets" className="underline">
            Secrets
          </Link>
          .
        </p>
      )
    case "skill_change":
      return (
        <p className={note}>
          Allowing it writes the skill exactly as shown above, and only if
          nobody changed it since the assistant asked. Every assistant that sees
          it follows it from then on. You can read, edit and delete every skill
          under{" "}
          <Link href="/skills" className="underline">
            Skills
          </Link>
          .
        </p>
      )
    case "repo_change":
      return (
        <p className={note}>
          Applying it writes the item exactly as shown above, and only if
          neither your vault&apos;s item nor the repository&apos;s change moved
          since the assistant asked. Linked repositories are under{" "}
          <Link href="/settings/repositories" className="underline">
            Settings › Repositories
          </Link>
          .
        </p>
      )
    case "repo_share":
      return (
        <p className={note}>
          Nothing is pushed from here. The push&apos;s review shows every file
          in full, what stays private and what looks personal; Confirm there
          pushes exactly what it shows, as one commit that names the assistant.
          Linked repositories are under{" "}
          <Link href="/settings/repositories" className="underline">
            Settings › Repositories
          </Link>
          .
        </p>
      )
    case "repo_link":
      return (
        <p className={note}>
          Nothing happens until you agree, and then only what is shown above.
          Linked repositories, and what each may do, are under{" "}
          <Link href="/settings/repositories" className="underline">
            Settings › Repositories
          </Link>
          .
        </p>
      )
    case "note_change":
      return (
        <p className={note}>
          Saving it writes the note exactly as shown above, and only if your
          note did not change since the assistant asked. It is yours from then
          on: you can change it on the item&apos;s page.
        </p>
      )
    case "service_change":
      // Access to PCP alone runs nothing new: its lines say it all.
      return view.pcpAccess?.required ? null : (
        <p className={note}>
          Agreeing runs it on that SSH server exactly as shown above: the image
          by its digest, with the secrets named there. Nothing changes until you
          agree. You can stop, update or remove it on its page under{" "}
          <Link href="/servers" className="underline">
            Servers
          </Link>
          .
        </p>
      )
    case "settings_change":
      return (
        <p className={note}>
          Saving writes the values above, and only if these settings did not
          change since the assistant asked; nothing else in Settings changes.
          Each answer is about this change alone: the next one asks you again.
        </p>
      )
    case "server_change":
      return (
        <p className={note}>
          Your yes makes exactly what is shown above, and only if the server did
          not change since the assistant asked. You can do the same yourself on{" "}
          {view.serverId ? (
            <Link href={`/servers/${view.serverId}`} className="underline">
              the server&apos;s page
            </Link>
          ) : (
            <>
              its page under{" "}
              <Link href="/servers" className="underline">
                Servers
              </Link>
            </>
          )}
          .
        </p>
      )
    case "knock_trust":
      return (
        <p className={note}>
          No is remembered: the phone asks again only when you turn it on in the
          app. Either way you can change it on{" "}
          <Link href={`/tokens/${view.tokenId}`} className="underline">
            the phone&apos;s page
          </Link>
          .
        </p>
      )
    case "met_sites_clear":
      return (
        <p className={note}>
          You can see and clear these sites yourself on an assistant&apos;s
          Advanced page, under Web pages; one you want to decide for good gets a
          level there. A site met after the assistant asked stays.
        </p>
      )
    case "token_change":
      return (
        <p className={note}>
          Your yes makes only this, and only if the token is still as shown. You
          can do the same yourself under{" "}
          <Link href="/tokens" className="underline">
            Assistants
          </Link>
          .
        </p>
      )
    case "token_group_change":
      return (
        <p className={note}>
          Applying it makes only this, and only if every line above is still so.
          You can change a group, and what an assistant in it has of its own,
          any time under{" "}
          <Link href="/tokens" className="underline">
            Assistants
          </Link>
          .
        </p>
      )
    case "sign_in_change":
      return (
        <p className={note}>
          Changing it makes the sign-in exactly as shown above, and only if it
          did not change since the assistant asked. To send another secret than
          the one named, say Not now and change it on{" "}
          {view.serverId ? (
            <Link href={`/servers/${view.serverId}`} className="underline">
              the server&apos;s page
            </Link>
          ) : (
            "the server's page"
          )}
          , under Advanced.
        </p>
      )
    case "memory_share":
      return (
        <p className={note}>
          Kept for this assistant only, it is saved where only the assistant
          that asked reads it. You can read, edit and delete every memory under{" "}
          <Link href="/memories" className="underline">
            Memories
          </Link>
          .
        </p>
      )
    default:
      return null
  }
}
