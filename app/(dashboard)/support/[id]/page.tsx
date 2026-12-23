import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { FormNote } from "@kaperkunde/ui/form-status"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import { ReportActions } from "@/components/support-forms"
import { readSupportConfig } from "@/lib/core/support/config"
import { readReport, type Report } from "@/lib/core/support/reports"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "Report" }

const FROM: Record<Report["source"], string> = {
  owner: "You wrote this.",
  assistant: "An assistant wrote this for you.",
  agent: "Your AI agent ran into this while it reviewed a request.",
}

function outcome(report: Report): string | null {
  switch (report.status) {
    case "sent":
      return `It arrived${report.issue ? ` as number ${report.issue}` : ""}.${report.auto ? " It went by itself, as you set." : ""}`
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

  const open = report.status === "waiting" || report.status === "carried"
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
              ? `Send gives it to ${new URL(config.direct.url).host} with your key and a random ID of this PCP.`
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
          direct={config.direct !== null}
          carried={report.status === "carried"}
        />
      ) : (
        <p className="text-muted-foreground">Reporting is off.</p>
      )}
    </PageColumn>
  )
}
