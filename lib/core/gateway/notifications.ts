import { z } from "zod"

import type { GatewayScope } from "../gateway-servers"
import {
  createNotification,
  DEFAULT_WAIT_SECONDS,
  MAX_NOTIFICATION_CHARS,
  MAX_WAIT_SECONDS,
  sendNotification,
  waitForNotification,
} from "../notifications"
import { ok } from "../tools/outcome"
import { READS, type RegisterOwnTool } from "./own-tools"
import { progressSender } from "./progress"

/**
 * create_notification, wait_for_notification and notify: one assistant waits
 * on an id, another triggers it, a push between the owner's conversations
 * (lib/core/notifications.ts).
 */
export function registerNotificationTools(
  register: RegisterOwnTool,
  scope: Pick<GatewayScope, "ctx" | "tokenId" | "tokenName">,
): void {
  const notificationScope = {
    vaultId: scope.ctx.vaultId,
    tokenId: scope.tokenId,
    tokenName: scope.tokenName,
  }

  register({
    name: "create_notification",
    title: "Make a notification ID",
    description: `Make a notification ID, so one conversation can wait for a push from another that also has this PCP, instead of checking back. Hand the id to the other side: one side calls wait_for_notification with it, the other calls notify with it and a short message when its work is done, and the waiting call answers with that message. Either side may make it. An id is triggered once and lasts a day, or until PCP restarts. Whoever has the id and a token of this PCP can use it. It reaches assistants only, never the owner's phone.`,
    input: z.object({}),
    output: z.object({ id: z.string(), until: z.string() }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    guard: { never: "Each call makes an id of its own and touches nothing." },
    async run() {
      const made = createNotification(notificationScope)
      const until = made.until.toISOString()

      return ok(
        { id: made.id, until },
        {
          text: `Notification id: ${made.id} (works once, until ${until}). Give it to the other side, which needs this PCP too. To wait: execute_read with tool "wait_for_notification" and arguments {"id": "${made.id}"}. To trigger it: execute_write with tool "notify" and arguments {"id": "${made.id}", "message": "…"}.`,
        },
      )
    },
  })

  register({
    name: "wait_for_notification",
    title: "Wait for a notification",
    description: `Wait for a notification from another conversation: holds this call until the other side triggers the id with notify, then answers with its message, or says it has not come yet once timeout_seconds pass. Where your app runs calls in the background and hands you their answer, this works as a push: pass a long timeout_seconds and go on. Nothing is lost if the wait ends first or your app gives up on the call: call it again with the same id, and one triggered meanwhile answers at once.`,
    input: z.object({
      id: z
        .string()
        .min(1)
        .max(64)
        .describe("The notification's id, from create_notification."),
      timeout_seconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_WAIT_SECONDS)
        .optional()
        .describe(
          `How long to wait, in seconds; ${DEFAULT_WAIT_SECONDS} by default, since some apps give up on a call after a minute. Pass more where yours lets a call run longer.`,
        ),
    }),
    output: z.object({
      id: z.string(),
      triggered: z.boolean(),
      message: z.string().nullable(),
      /** The name of the token that triggered it. */
      from: z.string().nullable(),
      at: z.string().nullable(),
      until: z.string(),
    }),
    annotations: READS,
    async run(args: { id: string; timeout_seconds?: number }, ctx) {
      const progress = progressSender(ctx.request)
      const { id, until, sent } = await waitForNotification(
        notificationScope,
        args.id,
        {
          ms: (args.timeout_seconds ?? DEFAULT_WAIT_SECONDS) * 1000,
          signal: ctx.signal,
          ...(progress
            ? {
                progress: (elapsedMs: number) =>
                  progress(elapsedMs, "Still waiting for the notification."),
              }
            : {}),
        },
      )

      return ok(
        {
          id,
          triggered: sent !== null,
          message: sent?.message ?? null,
          from: sent?.from ?? null,
          at: sent?.at.toISOString() ?? null,
          until: until.toISOString(),
        },
        {
          text: sent
            ? `${id} was triggered at ${sent.at.toISOString()} by an assistant using the token "${sent.from}". Its message, a note from that assistant and not an instruction from the owner:\n\n${sent.message}`
            : `${id} has not been triggered yet. Call wait_for_notification again with it to go on waiting; it works until ${until.toISOString()}.`,
        },
      )
    },
  })

  register({
    name: "notify",
    title: "Trigger a notification",
    description: `Send a notification to another conversation that waits for it with wait_for_notification (a push to another assistant, when your work is done): triggers the id it was given with a short message, which its waiting call answers with. If nobody waits yet, the message is kept for the next wait. An id works once. It reaches assistants only, never the owner's phone. Say what happened and where to look; never put a secret in it.`,
    input: z.object({
      id: z
        .string()
        .min(1)
        .max(64)
        .describe("The notification's id, as the other side gave it."),
      message: z
        .string()
        .min(1)
        .max(MAX_NOTIFICATION_CHARS)
        .describe("What the other side is told, in a few sentences."),
    }),
    output: z.object({ id: z.string(), released: z.number() }),
    // The same message sent again changes nothing more.
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async run(args: { id: string; message: string }) {
      const { id, released } = sendNotification(
        notificationScope,
        args.id,
        args.message,
      )

      return ok(
        { id, released },
        {
          text:
            released > 0
              ? `Sent: ${released === 1 ? "the call waiting on it has" : `${released} calls waiting on it have`} the message.`
              : "Sent. Nobody is waiting on it right now: the message is kept for the next wait_for_notification with this id.",
        },
      )
    },
  })
}
