import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { FormNote } from "@kaperkunde/ui/form-status"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import { ReportActions } from "@/components/support-forms"
import { readSupportConfig } from "@/lib/core/support/config"
import {
  knownEmails,
  readReport,
  sendsBy,
  type Report,
} from "@/lib/core/support/reports"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "Report" }

const FROM: Record<Report["source"], string> = {
  owner: "You wrote this.",
  assistant: "An assistant wrote this for you.",
  agent: "Your AI agent ran into this while it reviewed a request.",
}

function arrived(report: Report): string {
  const at = report.host ? ` at ${report.host}` : ""
  const number = report.issue ? ` as number ${report.issue}` : ""
  return `It arrived${at}${number}.${report.joined ? " It was reported before, and yours was added to it." : ""}`
}

function outcome(report: Report): string | null {
  switch (report.status) {
    case "sent":
      if (report.confirm?.for === "arrives") {
        return `Open the link that was mailed to ${report.confirm.email} within 48 hours: the report arrives only then. If no mail came, check the address and send it again.`
      }
      if (report.confirm) {
        return `${arrived(report)} Open the link that was mailed to ${report.confirm.email} to get answers.`
      }
      return `${arrived(report)}${report.auto ? " It went by itself, as you set." : ""}`
    case "carried":
      return "You took this to the support page, which says so there once it arrived."
    case "discarded":
      return "Discarded. It was not sent."
    case "sending":
      return "Being sent now. Open this page again in a moment."
    case "waiting":
      return null
  }
}

export default async function ReportPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const ctx = await requireContext()
  const [report, config] = await Promise.all([
    readReport(ctx, (await params).id),
    readSupportConfig(ctx),
  ])

  if (!report) {
    notFound()
  }

  const again = report.status === "sent" && report.confirm?.for === "arrives"
  const open =
    report.status === "waiting" || report.status === "carried" || again
  const sends = sendsBy(config)
  const saved = report.confirm?.email ?? config.email ?? ""
  const offered =
    open && sends === "page" && !saved ? await knownEmails(ctx) : []
  const site = new URL(config.page).host

  return (
    <PageColumn width="narrow">
      <PageHeader
        back={{ href: "/support", label: "Support" }}
        title={
          report.kind === "idea" ? "An idea for PCP" : "A problem with PCP"
        }
        description={`${FROM[report.source]} ${
          report.status === "waiting" ? "Nothing has been sent yet." : ""
        }`}
      />
      <FormNote message={outcome(report)} />
      <section className="flex flex-col gap-2" aria-label="What is sent">
        <h2 className="text-[13px] font-semibold text-muted-foreground">
          {open ? "All that is sent" : "The report"}
        </h2>
        <pre className="rounded-xl bg-field p-4 font-sans text-sm break-words whitespace-pre-wrap">
          {report.outgoing}
        </pre>
        {report.removed > 0 ? (
          <p className="text-xs text-muted-foreground">
            PCP took out {report.removed}{" "}
            {report.removed === 1 ? "thing" : "things"} that looked private,
            shown in [brackets].
          </p>
        ) : null}
        {open ? (
          <p className="text-xs text-muted-foreground">
            {config.direct
              ? `Send gives it to ${new URL(config.direct.url).host} with your key and a random ID of this PCP, as read by you.`
              : sends
                ? `Send gives it to ${site}, with the email address below, if there is one, and nothing else about you.`
                : `It goes to ${site}, by your own hand: PCP copies the text and opens the page, where you paste it and can leave an email address for answers.`}
          </p>
        ) : null}
      </section>
      {!open ? null : config.on ? (
        <ReportActions
          id={report.id}
          basis={report.basis}
          outgoing={report.outgoing}
          body={report.body}
          page={config.page}
          sends={sends}
          email={saved}
          savedEmail={config.email ?? ""}
          offered={offered}
          carried={report.status === "carried"}
          again={again}
        />
      ) : (
        <p className="text-muted-foreground">Reporting is off.</p>
      )}
    </PageColumn>
  )
}
