import type { Metadata } from "next"

import { Card, CardContent } from "@kaperkunde/ui/card"
import { Disclosure } from "@kaperkunde/ui/disclosure"
import { List, ListRow, ListSection } from "@kaperkunde/ui/list"
import { PageColumn, PageHeader } from "@kaperkunde/ui/page"
import { LocalDate } from "@/components/local-date"
import {
  SupportSettingsForm,
  WriteReportForm,
} from "@/components/support-forms"
import {
  readSupportConfig,
  supportSecretChoices,
} from "@/lib/core/support/config"
import { DEFAULT_SUPPORT_PAGE } from "@/lib/core/support/limits"
import { listReports, sendsBy, type Report } from "@/lib/core/support/reports"
import { ensureSupportServer } from "@/lib/core/support/server"
import { requireContext } from "@/lib/server/session"

export const metadata: Metadata = { title: "Support" }

const FROM: Record<Report["source"], string> = {
  owner: "You",
  assistant: "An assistant",
  agent: "Your AI agent",
}

const STATUS: Record<Report["status"], string> = {
  waiting: "Not sent yet",
  sending: "Sending",
  sent: "Sent",
  carried: "Taken to the support page",
  discarded: "Discarded",
}

export default async function SupportPage() {
  const ctx = await requireContext()
  const [config, secrets, reports] = await Promise.all([
    readSupportConfig(ctx),
    supportSecretChoices(ctx),
    listReports(ctx),
  ])
  const server = await ensureSupportServer(ctx, { now: true })

  return (
    <PageColumn width="narrow">
      <PageHeader
        title="Support"
        description="Report a problem with PCP, or send an idea for it. You see the whole report before it leaves your PCP."
      />

      {config.on ? (
        <Card>
          <CardContent>
            <WriteReportForm />
          </CardContent>
        </Card>
      ) : (
        <p className="text-muted-foreground">
          Reporting is off. Turn it on under Where reports go.
        </p>
      )}

      {reports.length > 0 ? (
        <ListSection
          title="Reports"
          footer="PCP forgets a report after 90 days."
        >
          <List as="ul">
            {reports.map((report) => (
              <ListRow
                as="li"
                key={report.id}
                href={`/support/${report.id}`}
                title={report.body.split("\n")[0]!.slice(0, 120)}
                description={
                  <>
                    {FROM[report.source]} ·{" "}
                    {report.status === "sent" &&
                    report.confirm?.for === "arrives"
                      ? "Waits for the link in your mail"
                      : STATUS[report.status]}{" "}
                    · <LocalDate value={report.createdAt} />
                  </>
                }
              />
            ))}
          </List>
        </ListSection>
      ) : null}

      <List>
        {server ? (
          <ListRow
            href={`/servers/${server}`}
            title="What assistants may do"
            description="Read, send or discard the reports assistants wrote. They ask you first until you set a level."
          />
        ) : null}
        <Disclosure
          inList
          title="Where reports go"
          description={
            config.on
              ? sendsBy(config)
                ? `Sent from PCP${config.direct ? " with your key" : ""}, once you agree`
                : "You take them to the support page yourself"
              : "Off"
          }
          defaultOpen={!config.on}
        >
          <SupportSettingsForm
            config={config}
            secrets={secrets}
            defaultPage={DEFAULT_SUPPORT_PAGE}
          />
        </Disclosure>
      </List>
    </PageColumn>
  )
}
