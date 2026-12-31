import { z } from "zod"

import type { VaultContext } from "../context"
import { db } from "../db"
import { invalid } from "../errors"
import { newId } from "../ids"
import { byName, SECRET_META_SELECT, secretName } from "../secret-meta"
import { getSetting, setSetting } from "../settings"
import {
  DEFAULT_SUPPORT_PAGE,
  SUPPORT_MAX_EMAIL_CHARS,
  SUPPORT_MAX_URL_CHARS,
} from "./limits"

/**
 * Where reports about PCP go, kept as the vault's setting SETTING_SUPPORT
 * and the owner's alone to change. PCP ships no key: on the owner's press a
 * report goes to the support page's app without one (`send.ts
 * pageReportsUrl`), or they take it there themselves. With an address and a
 * key of the owner's own (a Kaido they run or have an app on), PCP sends it
 * there instead, and only then may the AI agent's reports go by themselves.
 */

export const SETTING_SUPPORT = "support"

export const AGENT_REPORTS = ["off", "ask", "auto"] as const

/** The AI agent's reports: none, once the owner agrees, or by themselves. */
export type AgentReports = (typeof AGENT_REPORTS)[number]

export type SupportConfig = {
  on: boolean
  /** The page of the app reports go to, sent by PCP or taken by the owner. */
  page: string
  /** Sends a report from PCP: Kaido's address and the key, a text secret. */
  direct: { url: string; secretId: string } | null
  agent: AgentReports
  /** Who this PCP is to the support system: random, says nothing else. */
  reporter: string | null
  /** For answers: goes along to the support page, never with a key. */
  email: string | null
  /** Whether an assistant may handle what the others wrote (server.ts). */
  shared: boolean
}

export const DEFAULT_SUPPORT: SupportConfig = {
  on: true,
  page: DEFAULT_SUPPORT_PAGE,
  direct: null,
  agent: "ask",
  reporter: null,
  email: null,
  shared: false,
}

const Url = z.string().min(1).max(SUPPORT_MAX_URL_CHARS)

const ConfigSchema = z.strictObject({
  on: z.boolean(),
  page: Url,
  direct: z
    .strictObject({ url: Url, secretId: z.string().min(1).max(100) })
    .nullable(),
  agent: z.enum(AGENT_REPORTS),
  reporter: z.string().min(1).max(100).nullable(),
  // Added later: a setting from before them reads as it did.
  email: z
    .string()
    .min(1)
    .max(SUPPORT_MAX_EMAIL_CHARS)
    .nullable()
    .default(null),
  shared: z.boolean().default(false),
})

/**
 * The vault's setting, or the defaults for none. A value that does not read
 * (a hand-edited export) counts as switched off: it may have been.
 */
export async function readSupportConfig(
  ctx: VaultContext,
): Promise<SupportConfig> {
  const raw = await getSetting(ctx, SETTING_SUPPORT)

  if (!raw) {
    return DEFAULT_SUPPORT
  }

  try {
    const parsed = ConfigSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : { ...DEFAULT_SUPPORT, on: false }
  } catch {
    return { ...DEFAULT_SUPPORT, on: false }
  }
}

/** An address the owner typed, as http(s) with nothing secret in it. */
function checkUrl(input: string, what: string): string {
  const trimmed = input.trim()
  let url: URL

  try {
    url = new URL(trimmed)
  } catch {
    throw invalid(
      `Enter ${what} as a full address, like https://support.example.com.`,
    )
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("The address must start with http:// or https://.")
  }

  if (url.username || url.password || url.search || url.hash) {
    throw invalid(
      "Leave user names, passwords, query strings and fragments out of the address.",
    )
  }

  if (trimmed.length > SUPPORT_MAX_URL_CHARS) {
    throw invalid(`Keep the address under ${SUPPORT_MAX_URL_CHARS} characters.`)
  }

  return trimmed.replace(/\/+$/, "")
}

/** An email address the owner typed; empty for none. */
export function checkEmail(input: string): string {
  const email = input.trim()

  if (
    email &&
    (email.length > SUPPORT_MAX_EMAIL_CHARS ||
      !z.email().safeParse(email).success)
  ) {
    throw invalid("Enter a whole email address, or none.")
  }

  return email
}

/** The setting as the owner filled it in, checked and written. */
export async function saveSupportConfig(
  ctx: VaultContext,
  input: {
    on: boolean
    page: string
    directUrl: string
    secretId: string | null
    agent: string
    email?: string
    shared?: boolean
  },
): Promise<SupportConfig> {
  const agent = AGENT_REPORTS.find((known) => known === input.agent)

  if (!agent) {
    throw invalid("Choose what happens with the AI agent's reports.")
  }

  const page = input.page.trim()
    ? checkUrl(input.page, "the support page")
    : DEFAULT_SUPPORT_PAGE
  let direct: SupportConfig["direct"] = null

  if (input.directUrl.trim() || input.secretId) {
    if (!input.directUrl.trim() || !input.secretId) {
      throw invalid(
        "To send from PCP, fill in both the support system's address and its key.",
      )
    }

    const secret = await db().secret.findFirst({
      where: { id: input.secretId, vaultId: ctx.vaultId },
      select: { kind: true },
    })

    if (secret?.kind !== "text") {
      throw invalid("Choose the key from your secrets.")
    }

    direct = {
      url: checkUrl(input.directUrl, "the support system"),
      secretId: input.secretId,
    }
  }

  if (agent === "auto" && !direct) {
    throw invalid(
      "Reports can only go by themselves with a key of yours: fill in the support system's address and key too.",
    )
  }

  const { reporter } = await readSupportConfig(ctx)
  const config: SupportConfig = {
    on: input.on,
    page,
    direct,
    agent,
    reporter: reporter ?? (direct ? `pcp-${newId()}` : null),
    email: checkEmail(input.email ?? "") || null,
    shared: input.shared ?? false,
  }

  await setSetting(
    ctx,
    SETTING_SUPPORT,
    JSON.stringify(ConfigSchema.parse(config)),
  )
  return config
}

/** Keeps the address given at setup, or sent with a report, for the next ones. */
export async function rememberSupportEmail(
  ctx: VaultContext,
  email: string,
): Promise<void> {
  const config = await readSupportConfig(ctx)
  await setSetting(
    ctx,
    SETTING_SUPPORT,
    JSON.stringify(ConfigSchema.parse({ ...config, email })),
  )
}

/** The vault's text secrets, to choose the key from. */
export async function supportSecretChoices(
  ctx: VaultContext,
): Promise<Array<{ id: string; name: string }>> {
  const rows = await db().secret.findMany({
    where: { vaultId: ctx.vaultId, kind: "text" },
    select: SECRET_META_SELECT,
  })

  return rows
    .map((row) => ({ id: row.id, name: secretName(ctx, row) }))
    .sort(byName)
}
