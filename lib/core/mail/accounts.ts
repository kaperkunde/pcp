import { createHmac, randomBytes } from "node:crypto"

import type { CallToolResult } from "@modelcontextprotocol/server"

import { afterAnswer } from "../after-answer"
import { storeTools, type SyncResult } from "../catalogue"
import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid, isPcpError, PcpError } from "../errors"
import { newId } from "../ids"
import { errorToolResult, jsonToolResult } from "../json-result"
import {
  argumentsResult,
  familyError,
  refusalOf,
  withNotes,
} from "../tools/family"
import { makeRedactor } from "../openapi/redact"
import { throttleOf, withThrottle } from "../throttle-signal"
import {
  getServer,
  isMailKind,
  kindNoun,
  normalizeBasicAuth,
  normalizeHeaderAuth,
  normalizeNameAndDescription,
  normalizeOAuthClient,
  oauthTokensObsolete,
  secretColumns,
  setServerStatus,
  slugify,
  uniqueSlug,
  withNewSecret,
  type MailKind,
  type NewSecret,
  type OAuthClientInput,
} from "../servers"
import { deleteManagedSecret } from "../secrets"
import { missingResultMessage, resolveHandles } from "../result-handles"
import { loadResourceLimits } from "../resources/state"
import {
  handleOf,
  type BytesKeeper,
  type ResultHandle,
  type ResultKeeper,
  type ResultOpener,
} from "../tool-results"
import { bareType, charsetOf, decodeText, isTextType } from "../media-types"
import {
  formatMailServer,
  parseImapAddress,
  parseRecipient,
  parseSmtpAddress,
  requireEncryptedOrPrivate,
  validateSessionUrl,
} from "./addresses"
import {
  checkImapAccount,
  defaultImapDeps,
  openImapBackend,
  type ImapConfig,
  type ImapDeps,
  type ImapSendHooks,
} from "./imap"
import { CallTrace } from "./diagnostics"
import { dropMailSession } from "./imap-pool"
import { fetchJmapSession, openJmapBackend } from "./jmap"
import { noticeThrottle } from "./throttle"
import {
  DEFAULT_SEARCH_LIMIT,
  MAIL_CALL_TIMEOUT_MS,
  MAX_ATTACHMENT_TEXT_CHARS,
  MAX_BODY_CHARS,
  MAX_SEND_ATTACHMENT_BYTES,
  MAX_FULL_BODY_BYTES,
} from "./limits"
import { mailTool, mailToolSpec, mailTools, parseRecipients } from "./tools"
import {
  MAIL_SAVE_SENT,
  MailAuthError,
  MailRequestError,
  type BulkResult,
  type MailBackend,
  type MailCredential,
  type MailSaveSent,
  type SearchQuery,
  type SendInput,
} from "./types"
import { type OpenServer, serverCreateData, writeServer } from "../server-meta"
import { needsSignInMessage } from "../sign-in-failure"

/**
 * Mail accounts: servers of kind "jmap" and "imap". The owner adds one in
 * PCP with the account's address and how to sign in, or agrees to one an
 * assistant proposed through register_server (permissions.ts: executeRegister
 * calls createMailAccount once they have answered on PCP's page, typing in a
 * password or token PCP does not hold yet); PCP then offers the fixed mail
 * tools (tools.ts) through the gateway like any server's.
 *
 * Secrets never come here: upstream.ts hands in a MailCredential with the
 * header or login already made, as it does for an API endpoint. Assistants
 * never change a mail account; only the owner can, in PCP.
 */

export type MailAccountInput = OAuthClientInput & {
  protocol: MailKind
  name: string
  description?: string
  /** jmap: the session URL. imap: the IMAP server. */
  url: string
  /** imap: the SMTP server; empty when the account does not send. */
  smtpUrl?: string | null
  readOnly: boolean
  /** jmap: basic, header (a bearer token) or oauth. imap: basic. */
  authType: "basic" | "header" | "oauth"
  authUsername?: string | null
  authSecretId?: string | null
  mailFrom?: string | null
  /**
   * imap: whether PCP files a copy of what it sends in Sent (auto, always
   * or never). Left out: auto for a new account, unchanged for one there.
   */
  mailSaveSent?: string | null
}

const EMPTY_AUTH = {
  authUsername: null as string | null,
  authSecretId: null as string | null,
  authHeaderName: null as string | null,
  authValueTemplate: null as string | null,
  oauthClientId: null as string | null,
  oauthClientSecretId: null as string | null,
  oauthScope: null as string | null,
  oauthAuthorizeParams: null as string | null,
}

/** The owner's choice for the copy in Sent; undefined when not given. */
function saveSentOf(
  value: string | null | undefined,
): MailSaveSent | undefined {
  const chosen = value?.trim()

  if (!chosen) {
    return undefined
  }

  if (!(MAIL_SAVE_SENT as readonly string[]).includes(chosen)) {
    throw invalid(
      "Choose whether PCP saves a copy in Sent: automatically, always or never.",
    )
  }

  return chosen as MailSaveSent
}

async function normalizeMailAccount(
  ctx: VaultContext,
  input: MailAccountInput,
) {
  const { name, description } = normalizeNameAndDescription(input)
  const imap = input.protocol === "imap"
  const url = imap
    ? formatMailServer("imap", parseImapAddress(input.url))
    : validateSessionUrl(input.url)

  if (!imap) {
    await requireEncryptedOrPrivate(url)
  }

  const smtpUrl =
    imap && input.smtpUrl?.trim()
      ? formatMailServer("smtp", parseSmtpAddress(input.smtpUrl))
      : null
  const mailFrom = input.mailFrom?.trim()
    ? parseRecipient(input.mailFrom, "The mail_from address").email
    : null
  // Only an IMAP account files its own copy; a JMAP server does that.
  const mailSaveSent = imap ? saveSentOf(input.mailSaveSent) : undefined
  const auth = { ...EMPTY_AUTH }
  let newSecret: NewSecret | null = null

  if (imap && input.authType !== "basic") {
    throw invalid("An IMAP account signs in with a user name and password.")
  }

  switch (input.authType) {
    case "basic": {
      const basic = await normalizeBasicAuth(ctx, input, { name })
      auth.authUsername = basic.authUsername
      auth.authSecretId = basic.authSecretId
      newSecret = basic.newSecret
      break
    }
    case "header": {
      // A bearer token, the way JMAP servers take one.
      const header = await normalizeHeaderAuth(
        ctx,
        {
          authSecretId: input.authSecretId,
          authHeaderName: "Authorization",
          authValueTemplate: "Bearer {{secret}}",
        },
        { name },
      )
      auth.authSecretId = header.authSecretId
      auth.authHeaderName = header.authHeaderName
      auth.authValueTemplate = header.authValueTemplate
      newSecret = header.newSecret
      break
    }
    case "oauth": {
      const client = await normalizeOAuthClient(ctx, input, { name })
      auth.oauthClientId = client.oauthClientId
      auth.oauthClientSecretId = client.oauthClientSecretId
      auth.oauthScope = client.oauthScope
      auth.oauthAuthorizeParams = client.oauthAuthorizeParams
      newSecret = client.newSecret
      break
    }
    default:
      throw invalid("Choose how PCP signs in to the mail server.")
  }

  if (smtpUrl && !mailFrom && !(auth.authUsername ?? "").includes("@")) {
    throw invalid(
      "Enter the From address to send as: the user name is not an email address.",
    )
  }

  return {
    data: {
      name,
      description,
      url,
      smtpUrl,
      mailFrom,
      // Undefined leaves the column as it is (or at its default).
      mailSaveSent,
      readOnly: input.readOnly,
      authType: input.authType,
      ...auth,
    },
    /** A client secret typed into the form, saved with the row. */
    newSecret,
  }
}

export async function createMailAccount(
  ctx: VaultContext,
  input: MailAccountInput,
): Promise<{ id: string }> {
  if (!isMailKind(input.protocol)) {
    throw invalid("Choose JMAP or IMAP.")
  }

  const { data, newSecret } = await normalizeMailAccount(ctx, input)
  const id = newId()
  const slug = await uniqueSlug(ctx, slugify(data.name))

  await withNewSecret(ctx, newSecret, async (secretId) => {
    await db().mcpServer.create({
      data: serverCreateData(ctx, {
        id,
        vaultId: ctx.vaultId,
        kind: input.protocol,
        slug,
        ...data,
        ...secretColumns(data, secretId),
      }),
    })
  })

  return { id }
}

/** Which server PCP learned files its own copy in Sent (or does not). */
const SENDING_FIELDS = ["url", "smtpUrl", "authUsername"] as const

/** What reaching the account depends on; a change means checking it again. */
const CONNECTION_FIELDS = [
  "url",
  "smtpUrl",
  "authType",
  "authUsername",
  "authSecretId",
  "oauthClientId",
  "oauthClientSecretId",
  "oauthScope",
  "readOnly",
  "mailFrom",
] as const

/**
 * Saves an account's settings. `reconnect` says it should be checked again:
 * its address, sign-in or what it may do changed.
 */
export async function updateMailAccount(
  ctx: VaultContext,
  id: string,
  input: Omit<MailAccountInput, "protocol">,
): Promise<{ reconnect: boolean }> {
  const existing = await getServer(ctx, id)

  if (!isMailKind(existing.kind)) {
    throw new PcpError(
      "state",
      `This is ${kindNoun(existing.kind)}; change it in its own settings.`,
    )
  }

  const { data, newSecret } = await normalizeMailAccount(ctx, {
    ...input,
    protocol: existing.kind,
  })
  const dropTokens = oauthTokensObsolete(existing, data)
  const reconnect =
    newSecret !== null ||
    CONNECTION_FIELDS.some((key) => data[key] !== existing[key])
  // What PCP learned of the copy in Sent was of another server or login.
  const relearn = SENDING_FIELDS.some((key) => data[key] !== existing[key])

  await withNewSecret(ctx, newSecret, (secretId) =>
    writeServer(ctx, id, {
      ...data,
      ...secretColumns(data, secretId),
      // What the last session said belongs to the old address or sign-in.
      ...(reconnect
        ? {
            mailApiUrl: null,
            mailDownloadUrl: null,
            mailUploadUrl: null,
            mailAccountId: null,
            mailSubmission: false,
          }
        : {}),
      ...(dropTokens
        ? { oauthTokensId: null, oauthConnectedAt: null, status: "unknown" }
        : {}),
      ...(relearn ? { mailServerFilesSent: null } : {}),
    }),
  )

  if (dropTokens && existing.oauthTokensId) {
    await deleteManagedSecret(ctx, existing.oauthTokensId)
  }

  // A changed address or login is another session, never the old one.
  await dropMailSession(id)

  return { reconnect }
}

function imapConfig(server: OpenServer): ImapConfig {
  return {
    imap: parseImapAddress(server.url),
    smtp: server.smtpUrl ? parseSmtpAddress(server.smtpUrl) : null,
    from: server.mailFrom,
    saveSent: (MAIL_SAVE_SENT as readonly string[]).includes(
      server.mailSaveSent,
    )
      ? (server.mailSaveSent as MailSaveSent)
      : "auto",
    serverFilesSent: server.mailServerFilesSent,
  }
}

/**
 * Keeps what a look in Sent found out about the account's server, which
 * shapes how long the next one waits. Not a secret, and only the owner's
 * own server's habit.
 */
async function learnServerFilesSent(
  serverId: string,
  serverFilesSent: boolean,
): Promise<void> {
  await db().mcpServer.updateMany({
    where: { id: serverId, kind: "imap" },
    data: { mailServerFilesSent: serverFilesSent },
  })
}

function loginOf(server: OpenServer, credential: MailCredential) {
  if (!credential.login) {
    throw new PcpError(
      "state",
      `${server.name} has no user name and password configured.`,
    )
  }

  return credential.login
}

/** The account's status and what the gateway is told, from a failure. */
async function fail(
  ctx: VaultContext,
  server: OpenServer,
  error: unknown,
  credential: MailCredential,
): Promise<{ status: "auth_required" | "error"; message: string }> {
  const scrub = makeRedactor(credential.redact)

  if (error instanceof MailAuthError) {
    const message =
      server.authType === "oauth"
        ? needsSignInMessage(server)
        : `${server.name} refused the credentials PCP sent: ${scrub.text(error.message)}`
    await setServerStatus(ctx, server.id, "auth_required", message)
    return { status: "auth_required", message }
  }

  const message = scrub
    .text(
      error instanceof Error
        ? `${server.name}: ${error.message}`
        : `${server.name} could not be reached.`,
    )
    .slice(0, 500)

  // A server asking for time is not a server in error: its status stays.
  if (!throttleOf(error)) {
    await setServerStatus(ctx, server.id, "error", message)
  }

  return { status: "error", message }
}

/**
 * Checks the account (the JMAP session, or the IMAP and SMTP logins) and
 * writes its tools into the catalogue. A failure keeps the tools it had.
 */
export async function syncMailTools(
  ctx: VaultContext,
  server: OpenServer,
  credential: MailCredential,
  { imap = defaultImapDeps }: { imap?: ImapDeps } = {},
): Promise<SyncResult> {
  const kind = server.kind as MailKind

  try {
    let canSend: boolean
    let canVacation = false

    if (kind === "jmap") {
      const session = await fetchJmapSession(server.url, credential, server.id)
      await writeServer(ctx, server.id, {
        mailApiUrl: session.apiUrl,
        mailDownloadUrl: session.downloadUrl,
        mailUploadUrl: session.uploadUrl,
        mailAccountId: session.accountId,
        mailSubmission: session.submission,
      })
      canSend = session.submission
      canVacation = session.vacation
    } else {
      await checkImapAccount(
        imapConfig(server),
        loginOf(server, credential),
        imap,
      )
      canSend = server.smtpUrl !== null
    }

    const toolCount = await storeTools(
      ctx,
      server.id,
      mailTools({ kind, readOnly: server.readOnly, canSend, canVacation }),
    )
    await setServerStatus(ctx, server.id, "ok", "", {
      lastSyncedAt: new Date(),
    })

    return { status: "ok", message: "", toolCount }
  } catch (error) {
    if (isPcpError(error)) {
      await setServerStatus(ctx, server.id, "error", error.message)
      return { status: "error", message: error.message, toolCount: 0 }
    }

    return { ...(await fail(ctx, server, error, credential)), toolCount: 0 }
  }
}

/**
 * What makes a pooled IMAP connection another one: the address and the
 * login it was made with. An HMAC under a key made for this run (never a bare
 * hash of the password), kept in memory only, never shown. The key is on
 * globalThis, as the pool is (imap-pool.ts): the gateway and the Server
 * Actions are bundled apart, and with a key each they would take the other's
 * sessions for another login's and close them.
 */
const FINGERPRINT_KEY = Symbol.for("pcp.mail.imap-fingerprint-key")

function fingerprintKey(): Buffer {
  const holder = globalThis as unknown as { [FINGERPRINT_KEY]?: Buffer }

  return (holder[FINGERPRINT_KEY] ??= randomBytes(32))
}

function sessionFingerprint(
  config: ImapConfig,
  login: { username: string; password: string },
  timeoutMs?: number,
): string {
  // How long its connection waits for the server: only a limit above the
  // usual one changes it (imap.ts connect).
  const waits =
    timeoutMs !== undefined && timeoutMs > MAIL_CALL_TIMEOUT_MS
      ? [timeoutMs]
      : []

  return createHmac("sha256", fingerprintKey())
    .update(
      JSON.stringify([
        config.imap.host,
        config.imap.port,
        config.imap.secure,
        login.username,
        login.password,
        ...waits,
      ]),
    )
    .digest("hex")
}

async function openBackend(
  ctx: VaultContext,
  server: OpenServer,
  credential: MailCredential,
  imap: ImapDeps,
  defer: ImapSendHooks["defer"],
  trace: CallTrace,
): Promise<MailBackend> {
  if (server.kind === "imap") {
    const config = imapConfig(server)
    const login = loginOf(server, credential)

    return openImapBackend(config, login, imap, {
      defer,
      learned: (serverFilesSent) =>
        learnServerFilesSent(server.id, serverFilesSent),
      session: {
        account: server.id,
        // A longer time limit than a pooled connection waits for gets a
        // connection of its own (imap.ts connect's socketTimeoutMs).
        fingerprint: sessionFingerprint(config, login, credential.timeoutMs),
      },
      trace,
      ...(credential.timeoutMs !== undefined
        ? { timeoutMs: credential.timeoutMs }
        : {}),
    })
  }

  let session =
    server.mailApiUrl && server.mailAccountId
      ? {
          apiUrl: server.mailApiUrl,
          downloadUrl: server.mailDownloadUrl,
          uploadUrl: server.mailUploadUrl,
          accountId: server.mailAccountId,
          submission: server.mailSubmission,
        }
      : null

  // Not read since the address or sign-in changed: read it now.
  if (!session) {
    session = await fetchJmapSession(server.url, credential, server.id)
    await writeServer(ctx, server.id, {
      mailApiUrl: session.apiUrl,
      mailDownloadUrl: session.downloadUrl,
      mailUploadUrl: session.uploadUrl,
      mailAccountId: session.accountId,
      mailSubmission: session.submission,
    })
  }

  return openJmapBackend(
    { ...session, from: server.mailFrom, scope: server.id },
    credential,
  )
}

/** Text an answer carries the start of, with the whole kept when longer. */
async function firstChars(
  text: string,
  {
    keep,
    server,
    toolName,
  }: { keep?: ResultKeeper; server: OpenServer; toolName: string },
): Promise<{ text: string; truncated: boolean; result?: ResultHandle }> {
  if (text.length <= MAX_BODY_CHARS) {
    return { text, truncated: false }
  }

  const shown = text.slice(0, MAX_BODY_CHARS)

  if (!keep) {
    return { text: shown, truncated: true }
  }

  const kept = await keep({
    text,
    mediaType: "text/plain",
    serverId: server.id,
    toolName,
  })

  return { text: shown, truncated: true, result: handleOf(kept) }
}

async function runTool(
  backend: MailBackend,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  {
    keep,
    keepBytes,
    attachments,
    scrub,
  }: {
    keep?: ResultKeeper
    keepBytes?: BytesKeeper
    /** The email's attachments, read from the token's kept results. */
    attachments?: SendInput["attachments"]
    scrub: ReturnType<typeof makeRedactor>
  },
): Promise<unknown> {
  switch (toolName) {
    case "list_mailboxes":
      return { mailboxes: await backend.listMailboxes() }

    case "search_emails": {
      const query: SearchQuery = {
        ...searchQuery(args),
        offset: (args.offset as number | undefined) ?? 0,
        limit: (args.limit as number | undefined) ?? DEFAULT_SEARCH_LIMIT,
      }
      return backend.searchEmails(query)
    }

    case "get_email": {
      const email = await backend.getEmail(String(args.id), {
        bodyBytes: keep ? MAX_FULL_BODY_BYTES : MAX_BODY_CHARS * 4,
      })
      const body = await firstChars(scrub.text(email.body.text), {
        keep,
        server,
        toolName,
      })

      return {
        ...email,
        body: {
          ...body,
          source: email.body.source,
          ...(body.result
            ? {
                note: `text holds the first ${MAX_BODY_CHARS} characters. body.result is the whole of it, kept: read_result reads it, and any tool takes {"$result": its id} in its place.`,
              }
            : {}),
          ...(email.body.truncated
            ? {
                cut: `PCP read only the first ${Math.round((keep ? MAX_FULL_BODY_BYTES : MAX_BODY_CHARS * 4) / 1024)} KB of the body.`,
              }
            : {}),
        },
      }
    }

    case "get_attachment": {
      const attachment = await backend.getAttachment(
        String(args.id),
        String(args.attachment),
        { maxBytes: (await loadResourceLimits()).fileBytes },
      )

      const isText = isTextType(attachment.type)
      // Text is scrubbed of the credential before anything keeps or shows
      // it, and kept as UTF-8; a file is kept as it came.
      const text = isText
        ? scrub.text(decodeText(attachment.bytes, attachment.charset))
        : null
      const meta = {
        name: attachment.name,
        type: attachment.type,
        size: attachment.size,
      }

      if (!keepBytes) {
        if (text === null) {
          throw new MailRequestError(
            `${attachment.name ?? "That attachment"} is ${attachment.type}; PCP passes on a file like this only as a kept result, which this call cannot make.`,
          )
        }

        return {
          ...meta,
          ...(await firstChars(text, { keep, server, toolName })),
        }
      }

      const kept = await keepBytes({
        bytes: text === null ? attachment.bytes : Buffer.from(text, "utf8"),
        mediaType:
          text === null
            ? attachment.type
            : `${bareType(attachment.type)}; charset=utf-8`,
        name: attachment.name,
        serverId: server.id,
        toolName,
      })

      return {
        ...meta,
        result: handleOf(kept),
        ...(text === null
          ? {
              note: `PCP keeps this file for you: pass this answer's "result" handle, {"$result": "${kept.id}"}, never the whole answer, where a tool wants it (send_email's or create_draft's attachments, the browser's upload_file, or a field that takes base64), or get it onto your own computer with share_result's link where this token has it.`,
            }
          : {
              text: text.slice(0, MAX_ATTACHMENT_TEXT_CHARS),
              truncated: text.length > MAX_ATTACHMENT_TEXT_CHARS,
            }),
      }
    }

    case "get_thread": {
      if (!backend.getThread) break
      return {
        threadId: args.thread_id,
        emails: await backend.getThread(String(args.thread_id)),
      }
    }

    case "list_identities": {
      if (!backend.listIdentities) break
      return { identities: await backend.listIdentities() }
    }

    case "send_email": {
      if (!backend.sendEmail) break
      return { sent: await backend.sendEmail(composed(args, attachments)) }
    }

    case "create_draft":
      return { draft: await backend.createDraft(composed(args, attachments)) }

    case "move_email":
      return oneOrMany(args, (ids) =>
        backend.moveEmails(ids, String(args.mailbox)),
      )

    case "mark_email":
      return oneOrMany(args, (ids) =>
        backend.markEmails(ids, {
          ...(args.read !== undefined ? { read: Boolean(args.read) } : {}),
          ...(args.flagged !== undefined
            ? { flagged: Boolean(args.flagged) }
            : {}),
          ...(args.answered !== undefined
            ? { answered: Boolean(args.answered) }
            : {}),
          ...(Array.isArray(args.add_keywords)
            ? { addKeywords: args.add_keywords.map(String) }
            : {}),
          ...(Array.isArray(args.remove_keywords)
            ? { removeKeywords: args.remove_keywords.map(String) }
            : {}),
        }),
      )

    case "delete_email":
      return oneOrMany(args, (ids) => backend.deleteEmails(ids))

    case "create_mailbox":
      return {
        mailbox: await backend.createMailbox(
          String(args.name),
          args.parent === undefined ? undefined : String(args.parent),
        ),
      }

    case "rename_mailbox":
      return {
        mailbox: await backend.renameMailbox(String(args.mailbox), {
          ...(args.name !== undefined ? { name: String(args.name) } : {}),
          ...(args.parent !== undefined
            ? { parent: args.parent === null ? null : String(args.parent) }
            : {}),
        }),
      }

    case "delete_mailbox":
      return { deleted: await backend.deleteMailbox(String(args.mailbox)) }

    case "get_vacation_response": {
      if (!backend.getVacationResponse) break
      return { vacationResponse: await backend.getVacationResponse() }
    }

    case "set_vacation_response": {
      if (!backend.setVacationResponse) break
      const text = (key: string) =>
        args[key] === undefined
          ? {}
          : { [key]: args[key] === null ? null : String(args[key]) }

      return {
        vacationResponse: await backend.setVacationResponse({
          enabled: Boolean(args.enabled),
          ...text("from"),
          ...text("to"),
          ...text("subject"),
          ...text("text"),
        }),
      }
    }
  }

  throw new PcpError(
    "state",
    `${server.name} cannot ${toolName.replace(/_/g, " ")}.`,
  )
}

/**
 * A change to one email (id) or several (ids): one answers as it always
 * has, its refusal a refusal; several answer with done and failed.
 */
async function oneOrMany<T>(
  args: Record<string, unknown>,
  run: (ids: string[]) => Promise<BulkResult<T>>,
): Promise<unknown> {
  if (Array.isArray(args.ids)) {
    return run(args.ids.map(String))
  }

  const { done, failed } = await run([String(args.id)])

  if (failed[0] || !done[0]) {
    throw new MailRequestError(failed[0]?.error ?? "No email with that id.")
  }

  return done[0]
}

/** search_emails' arguments as the backends take a query. */
function searchQuery(args: Record<string, unknown>): Partial<SearchQuery> {
  const {
    all_mailboxes: allMailboxes,
    has_attachment: hasAttachment,
    not_keyword: notKeyword,
    ...rest
  } = args

  return {
    ...(rest as Partial<SearchQuery>),
    ...(allMailboxes !== undefined
      ? { allMailboxes: allMailboxes as boolean }
      : {}),
    ...(hasAttachment !== undefined
      ? { hasAttachment: hasAttachment as boolean }
      : {}),
    ...(notKeyword !== undefined ? { notKeyword: notKeyword as string } : {}),
  }
}

/** The email send_email and create_draft write, from their arguments. */
function composed(
  args: Record<string, unknown>,
  attachments: SendInput["attachments"],
): SendInput {
  return {
    to: parseRecipients(args.to, "to"),
    cc: parseRecipients(args.cc, "cc"),
    bcc: parseRecipients(args.bcc, "bcc"),
    subject: String(args.subject ?? ""),
    text: String(args.text ?? ""),
    ...(args.in_reply_to ? { inReplyTo: String(args.in_reply_to) } : {}),
    ...(args.identity ? { identity: String(args.identity) } : {}),
    ...(attachments?.length ? { attachments } : {}),
  }
}

/** The tools that write an email, and take kept results as attachments. */
const COMPOSES: ReadonlySet<string> = new Set(["send_email", "create_draft"])

/**
 * A kept result's media type as an attachment carries it: the bare type,
 * with its charset when it is text and names a plain one, or
 * application/octet-stream when it is not a media type at all.
 */
function sendableType(type: string): string {
  const bare = bareType(type)

  if (!/^[\w.+-]+\/[\w.+-]+$/.test(bare)) {
    return "application/octet-stream"
  }

  const charset = charsetOf(type)

  return isTextType(bare) && charset && /^[\w.-]+$/.test(charset)
    ? `${bare}; charset=${charset}`
    : bare
}

/**
 * send_email's or create_draft's attachments, read as bytes from the
 * token's kept results.
 */
async function openAttachments(
  toolName: string,
  list: unknown,
  open: ResultOpener | undefined,
): Promise<SendInput["attachments"]> {
  if (!Array.isArray(list) || list.length === 0) {
    return undefined
  }

  if (!open) {
    throw invalid(
      `${toolName}'s attachments are results PCP kept for this token, and this call cannot read them.`,
    )
  }

  const out: NonNullable<SendInput["attachments"]> = []
  let total = 0

  for (const entry of list as Array<{
    $result: string
    name?: string
    type?: string
  }>) {
    const opened = await open(entry.$result)

    if (!opened) {
      throw invalid(missingResultMessage())
    }

    const bytes = opened.bytes()
    total += bytes.length

    if (total > MAX_SEND_ATTACHMENT_BYTES) {
      throw invalid(
        `The attachments come to more than ${Math.round(MAX_SEND_ATTACHMENT_BYTES / (1024 * 1024))} MB, more than PCP sends in one email.`,
      )
    }

    out.push({
      name: entry.name ?? opened.name ?? "attachment",
      type: entry.type ?? sendableType(opened.mediaType),
      bytes,
    })
  }

  return out
}

/** Runs one mail tool for an assistant. */
export async function callMailTool(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  rawArgs: Record<string, unknown>,
  {
    credential,
    keep,
    keepBytes,
    open,
    imap = defaultImapDeps,
    defer = afterAnswer,
  }: {
    credential: MailCredential
    keep?: ResultKeeper
    /** Keeps a file's bytes for the token: an attachment read. */
    keepBytes?: BytesKeeper
    /** Opens a result the token kept: handles in the arguments. */
    open?: ResultOpener
    imap?: ImapDeps
    /**
     * Runs work once the call has answered (an IMAP send's look for the
     * copy in Sent): the request's own, lib/core/after-answer.ts.
     */
    defer?: ImapSendHooks["defer"]
  },
): Promise<CallToolResult> {
  const kind = server.kind as MailKind
  const spec = mailToolSpec(toolName)
  const tool = mailTool(kind, toolName)

  if (!spec || !tool) {
    return familyError(
      `${server.name} has no tool called ${toolName}.`,
      "not_found",
    )
  }

  if (server.readOnly && spec.writes) {
    return familyError(
      `${server.name} is read-only in PCP; ${toolName} would change mail.`,
      "forbidden",
    )
  }

  // Checked before anything is opened: a bad argument never reaches the
  // server. A handle is replaced by what it stands for first, so the limits
  // apply to the real text; an attachment is resolved as bytes, later.
  const checked = tool.check(
    open
      ? await resolveHandles(rawArgs, open, { skip: ["attachments"] })
      : rawArgs,
  )

  if (!checked.fits) {
    return argumentsResult(`${server.slug}/${toolName}`, checked.problems, {
      notes: checked.notes,
    })
  }

  const args = checked.args

  if (COMPOSES.has(toolName)) {
    const problems = (["to", "cc", "bcc"] as const).flatMap((key) => {
      try {
        parseRecipients(args[key], key)
        return []
      } catch (error) {
        if (isPcpError(error) && error.code === "validation") {
          return [error.message]
        }

        throw error
      }
    })

    if (problems.length > 0) {
      return argumentsResult(`${server.slug}/${toolName}`, problems, {
        notes: checked.notes,
      })
    }
  }

  // Read before anything connects: an unknown id sends or writes nothing.
  const attachments = COMPOSES.has(toolName)
    ? await openAttachments(toolName, args.attachments, open)
    : undefined
  let backend: MailBackend | null = null
  const trace = new CallTrace(server.id, toolName)
  const started = Date.now()
  let outcome: "ok" | "error" | "throttled" = "ok"

  try {
    backend = await openBackend(ctx, server, credential, imap, defer, trace)
    const scrub = makeRedactor(credential.redact)
    const value = await runTool(backend, server, toolName, args, {
      keep,
      keepBytes,
      attachments,
      scrub,
    })

    const answer = withNotes(
      jsonToolResult(value, { redact: credential.redact }),
      checked.notes,
    )
    // Answered, but marked [THROTTLED]: the server is slowing PCP down.
    const marked = server.kind === "imap" ? noticeThrottle(trace.notices) : null

    if (marked) {
      outcome = "throttled"
    }

    return withThrottle(answer, marked)
  } catch (error) {
    outcome = throttleOf(error) ? "throttled" : "error"

    if (error instanceof MailRequestError) {
      return errorToolResult(error.message, { redact: credential.redact })
    }

    const refused = refusalOf(
      error,
      `${server.slug}/${toolName}`,
      checked.notes,
    )

    if (refused) {
      return refused
    }

    if (isPcpError(error)) {
      throw error
    }

    const failure = await fail(ctx, server, error, credential)
    const thrown = new PcpError(
      failure.status === "auth_required" ? "unauthorized" : "upstream",
      failure.message,
    )
    const slow = throttleOf(error)

    // The server's own "slow down" rides on the error, for the call gate.
    throw slow ? withThrottle(thrown, slow) : thrown
  } finally {
    await backend?.close().catch(() => {})

    // JMAP has no phases of its own: the whole call is one command.
    if (server.kind !== "imap") {
      trace.add("command", Date.now() - started)
    }

    trace.finish(outcome)
  }
}
