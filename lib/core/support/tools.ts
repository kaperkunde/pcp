import { z } from "zod"

import {
  defineInnerTool,
  type InnerTool,
  type ListedTool,
} from "../tools/family"
import { SUPPORT_MAX_REASON_CHARS } from "./limits"

/**
 * The tools of PCP Support, a server of PCP's own (server.ts): the reports
 * about PCP that assistants wrote, listed, read, sent and discarded. None
 * takes a text or an address: what is sent is the report PCP keeps, to
 * where the owner set, and `version` names the text that was read.
 */

export const LIST_REPORTS = "list_reports"
export const READ_REPORT = "read_report"
export const SEND_REPORT = "send_report"
export const DISCARD_REPORT = "discard_report"

const Head = z.object({
  id: z.string(),
  kind: z.enum(["problem", "idea"]),
  status: z.enum(["waiting", "sending", "sent", "carried", "discarded"]),
  /** Whether this token wrote it, rather than another assistant's. */
  yours: z.boolean(),
  created_at: z.string(),
  /** Its number at PCP's support, where PCP was told it. */
  issue: z.number().nullable(),
})

const LISTED = z.object({
  reports: z.array(Head.extend({ starts: z.string() })),
  /** More of them than are listed. */
  more: z.boolean(),
})

const READ = Head.extend({
  /** Everything that leaves PCP when it is sent, to the letter. */
  text: z.string(),
  version: z.string(),
})

const DONE = z.object({
  id: z.string(),
  status: z.enum(["sent", "discarded"]),
  issue: z.number().nullable(),
  /** The owner has to open a link that was mailed to them first. */
  needs_mail_link: z.boolean(),
})

export type ReportsListed = z.infer<typeof LISTED>
export type ReportRead = z.infer<typeof READ>
export type ReportDone = z.infer<typeof DONE>

const report = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe("The report's id, from list_reports.")
const version = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe(
    "The version read_report answered with: the text you read. Refused if the owner changed the report since.",
  )

const READS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

const TOOLS: ReadonlyMap<string, InnerTool> = new Map(
  [
    defineInnerTool({
      name: LIST_REPORTS,
      title: "List reports about PCP",
      description:
        "Lists the support reports about PCP (drafts of problems and ideas) that report_problem wrote and that wait to be sent to PCP's support, with how each starts. status all also lists the ones sent, with their issue number where PCP has it, and the ones discarded. Yours only, unless the owner lets assistants handle each other's.",
      input: z.object({
        status: z
          .enum(["waiting", "all"])
          .optional()
          .describe("waiting (the default): not sent yet. all: every one."),
      }),
      output: LISTED,
      annotations: READS,
    }),
    defineInnerTool({
      name: READ_REPORT,
      title: "Read a report about PCP",
      description:
        "Reads one support report about PCP in full: exactly the text that is sent, with what PCP took out of it in [brackets], and its version, which send_report and discard_report take.",
      input: z.object({ report }),
      output: READ,
      annotations: READS,
    }),
    defineInnerTool({
      name: SEND_REPORT,
      title: "Send a report about PCP",
      description:
        "Sends one waiting support report about PCP to PCP's support, exactly as read_report shows it, to the place the owner set. Read it first, and send only a real, new problem or idea with nothing private in it; discard_report is for one that is filed already. A report is sent once: a second call says that it was sent.",
      input: z.object({ report, version }),
      output: DONE,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    }),
    defineInnerTool({
      name: DISCARD_REPORT,
      title: "Discard a report about PCP",
      description:
        "Discards (dismisses) one waiting support report about PCP, for good and unsent: a duplicate of one that is filed already, or one that no longer holds. Compare it with what was filed first (list_reports with status all, and the issues you can see elsewhere), and say in reason which one it repeats.",
      input: z.object({
        report,
        version,
        reason: z
          .string()
          .trim()
          .min(1)
          .max(SUPPORT_MAX_REASON_CHARS)
          .describe(
            "Why, in a sentence, for the owner when they are asked: which filed report it repeats, or why it no longer holds.",
          ),
      }),
      output: DONE,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    }),
  ].map((tool) => [tool.name, tool as InnerTool]),
)

export function supportTool(name: string): InnerTool | undefined {
  return TOOLS.get(name)
}

export function supportTools(): ListedTool[] {
  return [...TOOLS.values()].map((tool) => tool.listed())
}
