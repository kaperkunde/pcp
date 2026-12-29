import { z } from "zod"

import { MAX_LOG_PAGE_SIZE, MAX_LOG_SEARCH_CHARS } from "../log-limits"
import {
  defineInnerTool,
  type InnerTool,
  type ListedTool,
} from "../tools/family"

/**
 * The tools of PCP Log, a server of PCP's own (server.ts): the request log
 * as the Log page shows it, a token's own lines and other assistants' as two
 * tools, so each has a level of its own.
 */

export const READ_OWN_LOG = "read_own_log"
export const READ_OTHER_LOGS = "read_other_logs"

/** Lines an answer holds unless the call names a number. */
export const ASSISTANT_LOG_LINES = 50

const outcome = z.enum(["ok", "error", "asked"])

const Line = z.object({
  at: z.string(),
  /** PCP's own tool that was called; execute_<tier> for a server's. */
  tool: z.string(),
  server: z.string().nullable(),
  server_tool: z.string().nullable(),
  /** asked: it stopped to ask the owner. */
  outcome,
  ms: z.number(),
})

const OWN = z.object({
  calls: z.array(
    Line.extend({
      error: z.string().nullable(),
      /** The permission request it made, for check_permission. */
      request: z.string().nullable(),
      /** The secret the browser typed, by name, and where. */
      secret: z.string().nullable(),
      typed_at: z.string().nullable(),
      exit: z.string().nullable(),
      repeated: z.boolean(),
    }),
  ),
  next: z.string().nullable(),
})

const OTHERS = z.object({
  calls: z.array(Line.extend({ assistant: z.string() })),
  next: z.string().nullable(),
})

export type OwnLog = z.infer<typeof OWN>
export type OtherLogs = z.infer<typeof OTHERS>

const FILTERS = {
  outcome: outcome
    .optional()
    .describe(
      "Only calls that ended so: ok, error, or asked (it stopped to ask the owner).",
    ),
  text: z
    .string()
    .trim()
    .max(MAX_LOG_SEARCH_CHARS)
    .optional()
    .describe("Only calls whose tool or server has this in its name."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LOG_PAGE_SIZE)
    .optional()
    .describe(`How many calls to list; ${ASSISTANT_LOG_LINES} if left out.`),
  before: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}:\d{1,9}$/)
    .optional()
    .describe("next of the answer before, for older calls."),
}

const READS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}

const TOOLS: ReadonlyMap<string, InnerTool> = new Map(
  [
    defineInnerTool({
      name: READ_OWN_LOG,
      title: "Read your own request log",
      description:
        "Reads your own request log at PCP (activity, history): the calls made with this token, newest first, with the tool and server, when, how long it took and whether it went well, failed or asked the owner. Never arguments or results, which PCP does not log. A short or empty answer with a next has older calls behind it.",
      input: z.object(FILTERS),
      output: OWN,
      annotations: READS,
    }),
    defineInnerTool({
      name: READ_OTHER_LOGS,
      title: "Read other assistants' request logs",
      description:
        "Reads the request logs of the owner's other assistants (activity, history): which tools of which servers they called, when, how long it took and how it ended, newest first. Shows the names of servers and tools this token may not reach itself. Never arguments, results, error texts or secrets. All of them, or one by its name in list_token_groups. A short or empty answer with a next has older calls behind it.",
      input: z.object({
        assistant: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Only this assistant's calls: its name as list_token_groups has it. Every other assistant's if left out.",
          ),
        ...FILTERS,
      }),
      output: OTHERS,
      annotations: READS,
    }),
  ].map((tool) => [tool.name, tool as InnerTool]),
)

export function logTool(name: string): InnerTool | undefined {
  return TOOLS.get(name)
}

export function logTools(): ListedTool[] {
  return [...TOOLS.values()].map((tool) => tool.listed())
}
