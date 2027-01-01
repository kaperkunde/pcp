import type { VaultContext } from "../context"
import { visible } from "../permission-rules"
import type { OpenServer } from "../server-meta"
import { isMailKind } from "../servers"
import { callServerTool } from "../upstream"
import { imapFrom, pickIdentity } from "./identity"
import { SENDER_LOOKUP_MS } from "./limits"
import type { MailIdentity } from "./types"

/**
 * The From address of an email an assistant asks to send or draft, for the
 * owner to read before they allow it (permissions.ts). The arguments name at
 * most an identity by its id, and mostly nothing, so PCP works out what the
 * account would choose when the owner is asked, keeps it with the request,
 * and holds the call to it when it runs (`holdToSender`).
 */
export type MailSender = {
  /** The JMAP identity it is sent as; null where the account has none. */
  identity: string | null
  name: string | null
  /** Null: the account has no address, which only a draft allows. */
  email: string | null
}

/** Whether a tool of this server writes an email, and so has a sender. */
export function hasSender(
  server: Pick<OpenServer, "kind"> | null,
  toolName: string,
): boolean {
  return (
    server !== null &&
    isMailKind(server.kind) &&
    (toolName === "send_email" || toolName === "create_draft")
  )
}

/**
 * The sender where PCP knows it without the mail server: an IMAP account's,
 * and a draft's on a JMAP account that cannot send, which has no identities.
 * Null when the account's identities decide.
 */
function settledSender(
  server: OpenServer,
  toolName: string,
): MailSender | null {
  if (server.kind === "imap") {
    return {
      identity: null,
      name: null,
      email: imapFrom(server.mailFrom, server.authUsername),
    }
  }

  return toolName === "create_draft" &&
    server.mailApiUrl !== null &&
    !server.mailSubmission
    ? { identity: null, name: null, email: server.mailFrom }
    : null
}

/**
 * Who an email would go from, with the identity its arguments name, if any.
 * Null when PCP cannot tell: the mail server did not answer in time, or has
 * no such identity. Never throws, since the owner is asked either way.
 */
export async function findSender(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  named: unknown,
  { publicUrl }: { publicUrl: string },
): Promise<MailSender | null> {
  const settled = settledSender(server, toolName)

  if (settled) {
    return settled
  }

  // A handle to a kept result: what it stands for is read when the call runs.
  if (named !== undefined && typeof named !== "string") {
    return null
  }

  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    // As any call of the account's goes: its limits, its sign-in, its errors.
    const answer = await Promise.race([
      callServerTool(
        ctx,
        server,
        "list_identities",
        {},
        { publicUrl, deadline: Date.now() + SENDER_LOOKUP_MS },
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SENDER_LOOKUP_MS)
        timer.unref?.()
      }),
    ])
    const [part] = answer?.content ?? []

    if (!answer || answer.isError || part?.type !== "text") {
      return null
    }

    const { identities } = JSON.parse(part.text) as {
      identities: MailIdentity[]
    }
    const identity = pickIdentity(identities, named, server.mailFrom)

    return identity?.email
      ? {
          identity: identity.id,
          name: identity.name || null,
          email: identity.email,
        }
      : null
  } catch (error) {
    console.error("[mail] finding who an email goes from failed", {
      serverId: server.id,
      error: error instanceof Error ? error.name : "unknown",
    })
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The call's arguments, held to the sender the owner was shown: its identity
 * named, so that a default changed since picks no other. Null when the email
 * would go from another address now, and so must not.
 */
export function holdToSender(
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  sender: MailSender,
): Record<string, unknown> | null {
  if (sender.identity !== null) {
    return { ...args, identity: sender.identity }
  }

  return settledSender(server, toolName)?.email === sender.email ? args : null
}

/** A sender in words: the address first, which a name cannot pass for. */
export function senderText(sender: MailSender): string {
  if (sender.email === null) {
    return "no address (this account has none set)"
  }

  const email = visible(sender.email, { oneLine: true })

  return sender.name
    ? `${email} (${visible(sender.name, { oneLine: true })})`
    : email
}

export const SENDER_UNKNOWN =
  "not known: PCP could not read from the mail server which address this goes from"
