import type { VaultContext } from "./context"
import { asBytes, decryptString, encryptString } from "./crypto"
import { db } from "./db"
import {
  DEFAULT_TOKEN_RECIPE,
  MAX_PERSONAL_NOTE,
  type PasswordRecipe,
} from "./constants"
import { invalid, notFound, PcpError } from "./errors"
import { checkPasswordRecipe, generatePassword } from "./generate-password"
import { newId } from "./ids"
import { hiddenCharacter } from "./memories"
import {
  byName,
  openSecretMeta,
  SECRET_META_SELECT,
  sealedSecretMeta,
  secretName,
  secretNameWhere,
} from "./secret-meta"
import { clearAlerts, writeServer } from "./server-meta"
import { openResult } from "./tool-results"
import {
  blockingUses,
  isServerUse,
  namesInWords,
  secretUses,
  SETTING_USES,
} from "./secret-uses"
import { voiceConfigChanged } from "./voice/config"
import { parseTotpSeed, totpCode, totpSeedProblem } from "./totp"
import { looksLikeCredential } from "./value-masks"

/**
 * The secret store. Values are ciphertext under the vault's data key
 * (lib/core/crypto.ts); this module is the only place they are decrypted.
 *
 * `text` secrets are the owner's: API keys, passwords, whatever an MCP
 * server needs to be sent. `totp` secrets are the owner's too: the seed of
 * a site's one-time codes, of which only the code of the moment ever goes
 * anywhere (typed into a page by the browser, lib/core/browser-secrets.ts).
 * `oauth`, `ssh_key`, `proxy_password` and `generated` secrets are
 * managed: the token set PCP obtained for a server through OAuth, the
 * private key PCP made for an SSH server (lib/core/ssh/), the password PCP
 * made for a VPN service's proxy (an exit, lib/core/exits/), or a value PCP
 * made for a service's variable with no step of the owner's
 * (createGeneratedSecret), kept here so they are encrypted like everything
 * else and show up in the same list.
 *
 * One of the owner's secrets can also say what sign-in it belongs to: a
 * login name (the email or user name it is the password of) and a one-line
 * note, neither of them secret but both the owner's, so encrypted too (as
 * "secret:<id>:login" and "secret:<id>:note"), and the TOTP secret whose code
 * goes with it. Assistants see those with the secret's name (list_secrets,
 * and the browser's note of the sign-ins at a page's site), never its value.
 */

export type SecretKind =
  "text" | "totp" | "oauth" | "ssh_key" | "proxy_password" | "generated"

/** The managed kinds: PCP's own, for one thing each, never named by name. */
export const MANAGED_SECRET_KINDS = [
  "oauth",
  "ssh_key",
  "proxy_password",
  "generated",
] as const

/** The kinds the owner enters themselves. */
export type OwnerSecretKind = "text" | "totp"

export function isOwnerSecretKind(kind: string): kind is OwnerSecretKind {
  return kind === "text" || kind === "totp"
}

export type SecretSummary = {
  id: string
  name: string
  description: string
  kind: SecretKind
  createdAt: Date
  updatedAt: Date
  lastUsedAt: Date | null
  /**
   * What uses it (secret-uses.ts): servers that send it or hold their
   * OAuth tokens in it, services, wrappers and linked repositories.
   */
  usedBy: Array<{ id: string; name: string }>
} & SecretSignIn

/**
 * The sign-in one of the owner's secrets belongs to, opened: what an
 * assistant may see of it beside its name. Never the value.
 */
export type SecretSignIn = {
  loginName: string | null
  note: string | null
  /** The TOTP secret whose code goes with this one. */
  totpCompanion: { id: string; name: string } | null
}

export const MAX_LOGIN_NAME = 200
const MAX_NAME = 100
const MAX_DESCRIPTION = 500
const MAX_VALUE = 64 * 1024

function aad(secretId: string): string {
  return `secret:${secretId}`
}

function detailAad(secretId: string, part: "login" | "note"): string {
  return `secret:${secretId}:${part}`
}

/**
 * A login name or note as it is saved: trimmed, on one line, with nothing
 * in it that does not show on screen, at most `max` characters. Empty is
 * none.
 */
function checkLine(
  what: "login name" | "note",
  input: string | null | undefined,
  max: number,
): string | null {
  const line = (input ?? "").trim()

  if (!line) {
    return null
  }

  if (/[\r\n\u2028\u2029]/u.test(line)) {
    throw invalid(`Keep the ${what} on one line.`)
  }

  const hidden = line.includes("\t") ? "U+0009" : hiddenCharacter(line)

  if (hidden) {
    throw invalid(
      `The ${what} holds a character that does not show on screen (${hidden}). Take it out.`,
    )
  }

  if ([...line].length > max) {
    throw invalid(`Keep the ${what} to ${max} characters.`)
  }

  return line
}

export function checkLoginName(input: string | null | undefined) {
  return checkLine("login name", input, MAX_LOGIN_NAME)
}

export function checkSecretNote(input: string | null | undefined) {
  return checkLine("note", input, MAX_PERSONAL_NOTE)
}

function sealDetail(
  ctx: VaultContext,
  id: string,
  part: "login" | "note",
  value: string | null,
): Uint8Array<ArrayBuffer> | null {
  return value === null
    ? null
    : asBytes(encryptString(ctx.dek, value, detailAad(id, part)))
}

function openDetail(
  ctx: VaultContext,
  id: string,
  part: "login" | "note",
  sealed: Uint8Array | null,
): string | null {
  if (!sealed) {
    return null
  }

  try {
    return decryptString(ctx.dek, Buffer.from(sealed), detailAad(id, part))
  } catch {
    // One that does not open is not worth failing a request for.
    return null
  }
}

/** A secret row's login name and note, opened. */
export function openSecretDetails(
  ctx: VaultContext,
  row: { id: string; loginName: Uint8Array | null; note: Uint8Array | null },
): { loginName: string | null; note: string | null } {
  return {
    loginName: openDetail(ctx, row.id, "login", row.loginName),
    note: openDetail(ctx, row.id, "note", row.note),
  }
}

/**
 * The TOTP companion a text secret may name: one of the vault's TOTP
 * secrets, by id. Null for none.
 */
async function checkTotpCompanion(
  ctx: VaultContext,
  secret: { id: string | null; kind: string },
  companionId: string | null | undefined,
): Promise<string | null> {
  if (!companionId) {
    return null
  }

  if (secret.kind !== "text") {
    throw invalid(
      "Only a text secret names the one-time codes that go with it.",
    )
  }

  const companion = await db().secret.findFirst({
    where: { id: companionId, vaultId: ctx.vaultId, kind: "totp" },
    select: { id: true },
  })

  if (!companion || companion.id === secret.id) {
    throw invalid("Choose one of your one-time code secrets.")
  }

  return companion.id
}

export function validateSecretName(name: string): string | null {
  if (!name) {
    return "Enter a name."
  }

  if (name.length > MAX_NAME) {
    return `Keep the name under ${MAX_NAME} characters.`
  }

  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._\-/]*$/u.test(name)) {
    return "Use letters, numbers, spaces, dots, dashes, underscores or slashes."
  }

  return null
}

export async function listSecrets(ctx: VaultContext): Promise<SecretSummary[]> {
  const rows = await db().secret.findMany({
    where: { vaultId: ctx.vaultId },
    include: { totpCompanion: { select: SECRET_META_SELECT } },
    orderBy: { kind: "asc" },
  })
  const uses = await secretUses(ctx)

  const summaries = rows.map((row) => {
    const usedBy = (uses.get(row.id)?.uses ?? []).map(({ id, name }) => ({
      id,
      name,
    }))

    return {
      id: row.id,
      ...openSecretMeta(ctx, row),
      kind: row.kind as SecretKind,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastUsedAt: row.lastUsedAt,
      usedBy,
      ...openSecretDetails(ctx, row),
      totpCompanion: row.totpCompanion
        ? {
            id: row.totpCompanion.id,
            name: secretName(ctx, row.totpCompanion),
          }
        : null,
    }
  })

  // By kind, then name, as the rows came before their names were sealed.
  return summaries.sort((a, b) =>
    a.kind === b.kind ? byName(a, b) : a.kind < b.kind ? -1 : 1,
  )
}

export function validateSecretValue(
  value: string,
  kind: OwnerSecretKind = "text",
): string | null {
  if (!value) {
    return kind === "totp"
      ? "Enter the seed: the base32 text, or the otpauth:// link."
      : "Enter the secret's value."
  }

  if (value.length > MAX_VALUE) {
    return "That value is too large for a secret."
  }

  return kind === "totp" ? totpSeedProblem(value) : null
}

/**
 * What the owner is told when a text secret's value they save reads like a
 * setting rather than a credential (#206): a common word, a short phrase,
 * a host name or a short number, by the rule kept results are masked by
 * (value-masks.ts looksLikeCredential). It is saved all the same; null for
 * a value that looks like a credential, and for a one-time codes seed.
 * Never quotes the value.
 */
export function settingLikeValueWarning(
  value: string,
  kind: OwnerSecretKind = "text",
): string | null {
  if (kind !== "text" || value === "" || looksLikeCredential(value)) {
    return null
  }

  return "This value reads like a setting (a common word, a name or a short number) rather than a credential such as a key or a password. Where an answer repeats a secret, PCP hides it, so ordinary text holding this value could be hidden too. If it is a setting, such as an environment name, it need not be a secret."
}

/**
 * A new secret's value from one of the requesting token's own kept results
 * (request_secret's and rotate_secret's `value_from`, #174). The one place a
 * kept result becomes a secret's value, and a sanctioned consumer of a
 * pass-only result as a tool's arguments are (`resultOpener`, never
 * `refusePassOnly`, which stops the readers): only the token's own, live
 * rows open, only inside the request that writes the secret, and the value
 * goes nowhere but to the caller that stores it. A file's bytes must be
 * valid UTF-8; the text must be a value validateSecretValue takes and
 * show on screen as it is (no control or hidden characters but a line
 * break or tab). Never quotes the value, in a problem or anywhere.
 */
export type ValueFromResult =
  { ok: true; value: string } | { ok: false; gone: boolean; problem: string }

export async function readSecretValueFromResult(
  ctx: VaultContext,
  tokenId: string,
  resultId: string,
): Promise<ValueFromResult> {
  // After the owner's yes on the page that named it (#174).
  const opened = await openResult(ctx, { tokenId, id: resultId }, new Date(), {
    as: "owner",
  })

  if (!opened) {
    return {
      ok: false,
      gone: true,
      problem:
        "The kept result the value was to come from is not there for this token any more: it expired (results are kept for a day) or was never this token's. Nothing was saved.",
    }
  }

  let value: string

  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(opened.bytes())
  } catch {
    return {
      ok: false,
      gone: false,
      problem:
        "The kept result is not text (it is not valid UTF-8), so it cannot be a secret's value. Nothing was saved.",
    }
  }

  const problem =
    validateSecretValue(value) ??
    (hiddenCharacter(value)
      ? "The kept result holds a character that does not show on screen (a control character, a carriage return or a hidden one), so it cannot be a secret's value. Nothing was saved."
      : null)

  return problem ? { ok: false, gone: false, problem } : { ok: true, value }
}

/**
 * Everything createSecret checks, without writing: a form that saves a new
 * secret along with something else checks it before either is written.
 */
export async function checkNewSecret(
  ctx: VaultContext,
  input: { name: string; value: string; kind?: OwnerSecretKind },
): Promise<void> {
  const name = input.name.trim()
  const problem =
    validateSecretName(name) ?? validateSecretValue(input.value, input.kind)

  if (problem) {
    throw invalid(problem)
  }

  if (await secretNameTaken(ctx, name)) {
    throw new PcpError("conflict", `A secret named "${name}" already exists.`)
  }
}

/** Whether one of the vault's secrets has this name (but `except`). */
export async function secretNameTaken(
  ctx: VaultContext,
  name: string,
  except?: string,
): Promise<boolean> {
  const row = await db().secret.findFirst({
    where: {
      ...secretNameWhere(ctx, name),
      ...(except ? { id: { not: except } } : {}),
    },
    select: { id: true },
  })

  return row !== null
}

export async function createSecret(
  ctx: VaultContext,
  input: {
    name: string
    value: string
    description?: string
    kind?: OwnerSecretKind
    loginName?: string | null
    note?: string | null
    totpCompanionId?: string | null
    /**
     * Where it may be used (#162, secret-scope.ts): anywhere, or (the
     * default) only by what it is made for, its sites, and what the owner
     * adds to its scope.
     */
    anywhere?: boolean
  },
): Promise<{ id: string }> {
  await checkNewSecret(ctx, input)
  const kind = input.kind ?? "text"

  const name = input.name.trim()
  const description = (input.description ?? "").trim().slice(0, MAX_DESCRIPTION)
  const loginName = checkLoginName(input.loginName)
  const note = checkSecretNote(input.note)
  const totpCompanionId = await checkTotpCompanion(
    ctx,
    { id: null, kind },
    input.totpCompanionId,
  )
  const id = newId()

  await db().secret.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      ...sealedSecretMeta(ctx, id, { name, description }),
      kind,
      loginName: sealDetail(ctx, id, "login", loginName),
      note: sealDetail(ctx, id, "note", note),
      totpCompanionId,
      scopeAnywhere: input.anywhere === true,
      ciphertext: asBytes(
        encryptString(
          ctx.dek,
          kind === "totp" ? input.value.trim() : input.value,
          aad(id),
        ),
      ),
    },
  })

  return { id }
}

/**
 * Creates one of the owner's secrets for a value they typed somewhere other
 * than the Secrets page, under a name made from `base` that is free (a
 * number is added when it is not).
 */
export async function createSecretNamedAfter(
  ctx: VaultContext,
  input: { base: string; value: string; description?: string },
): Promise<{ id: string; name: string }> {
  const base =
    input.base
      .replace(/[^\p{L}\p{N} ._\-/]+/gu, " ")
      .replace(/\s+/g, " ")
      .replace(/^[^\p{L}\p{N}]+/u, "")
      .trim()
      .slice(0, MAX_NAME - 4) || "Secret"

  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`
    if (!(await secretNameTaken(ctx, name))) {
      const { id } = await createSecret(ctx, {
        name,
        value: input.value,
        description: input.description,
      })

      return { id, name }
    }
  }
}

export async function updateSecret(
  ctx: VaultContext,
  id: string,
  input: {
    name?: string
    description?: string
    value?: string
    /** The sign-in it belongs to: each left out stays, empty takes it away. */
    loginName?: string | null
    note?: string | null
    totpCompanionId?: string | null
  },
): Promise<{ kind: string }> {
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId },
  })

  if (!row) {
    throw notFound("That secret")
  }

  const meta = openSecretMeta(ctx, row)
  let metaChanged = false
  const data: {
    meta?: Uint8Array<ArrayBuffer>
    nameKey?: string
    plainName?: string
    plainDescription?: string
    ciphertext?: Uint8Array<ArrayBuffer>
    loginName?: Uint8Array<ArrayBuffer> | null
    note?: Uint8Array<ArrayBuffer> | null
    totpCompanionId?: string | null
  } = {}

  if (
    (input.loginName !== undefined ||
      input.note !== undefined ||
      input.totpCompanionId !== undefined) &&
    !isOwnerSecretKind(row.kind)
  ) {
    throw invalid("Managed secrets belong to no sign-in of yours.")
  }

  if (input.loginName !== undefined) {
    data.loginName = sealDetail(
      ctx,
      id,
      "login",
      checkLoginName(input.loginName),
    )
  }

  if (input.note !== undefined) {
    data.note = sealDetail(ctx, id, "note", checkSecretNote(input.note))
  }

  if (input.totpCompanionId !== undefined) {
    data.totpCompanionId = await checkTotpCompanion(
      ctx,
      row,
      input.totpCompanionId,
    )
  }

  if (input.name !== undefined) {
    if (!isOwnerSecretKind(row.kind)) {
      throw invalid("Managed secrets keep their name.")
    }

    const name = input.name.trim()
    const nameProblem = validateSecretName(name)

    if (nameProblem) {
      throw invalid(nameProblem)
    }

    if (name !== meta.name && (await secretNameTaken(ctx, name, id))) {
      throw new PcpError("conflict", `A secret named "${name}" already exists.`)
    }

    meta.name = name
    metaChanged = true
  }

  if (input.description !== undefined) {
    meta.description = input.description.trim().slice(0, MAX_DESCRIPTION)
    metaChanged = true
  }

  if (metaChanged) {
    Object.assign(data, sealedSecretMeta(ctx, id, meta))
  }

  if (input.value !== undefined) {
    if (!isOwnerSecretKind(row.kind)) {
      throw invalid("Managed secrets are written by the server they belong to.")
    }

    const problem = validateSecretValue(input.value, row.kind)

    if (problem) {
      throw invalid(problem)
    }

    data.ciphertext = asBytes(
      encryptString(
        ctx.dek,
        row.kind === "totp" ? input.value.trim() : input.value,
        aad(id),
      ),
    )
  }

  // Whether the value is a different one: only that mends a rejected
  // credential.
  const valueChanged =
    input.value !== undefined &&
    decryptString(ctx.dek, Buffer.from(row.ciphertext), aad(id)) !==
      (row.kind === "totp" ? input.value.trim() : input.value)

  await db().secret.update({ where: { id }, data })

  // A new value is the fix for "rejected the credentials": those alerts of
  // every server that uses it (servers, API endpoints, mail and calendar
  // accounts, services and wrappers: secret-uses.ts) are over until a call
  // says otherwise. Other alerts (unreachable, refused) say nothing about
  // the credential.
  if (valueChanged) {
    const uses = (await secretUses(ctx, [id])).get(id)?.uses ?? []

    await clearAlerts(
      ctx,
      [...new Set(uses.filter(isServerUse).map((use) => use.id))],
      ["auth_required"],
    )

    // A phone holds a copy of a voice key: it hears that there is another.
    if (uses.some((use) => use.id === SETTING_USES.voice.id)) {
      voiceConfigChanged(ctx.vaultId)
    }
  }

  return { kind: row.kind }
}

export async function deleteSecret(ctx: VaultContext, id: string) {
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId },
    select: { id: true, kind: true },
  })

  if (!row) {
    throw notFound("That secret")
  }

  // Everything that sends it, whatever way (secret-uses.ts), but the
  // server whose sign-in it holds, which deleting it disconnects.
  const users = blockingUses((await secretUses(ctx, [id])).get(id), row.kind)

  if (users.length > 0) {
    throw new PcpError(
      "conflict",
      `This secret is used by ${namesInWords(
        users.map((use) => use.name),
      )}. Change those first.`,
    )
  }

  if (row.kind === "oauth") {
    // The server that held its tokens here is no longer connected.
    const connected = await db().mcpServer.findMany({
      where: { vaultId: ctx.vaultId, oauthTokensId: id },
      select: { id: true },
    })

    for (const server of connected) {
      await writeServer(ctx, server.id, {
        oauthConnectedAt: null,
        status: "unknown",
        statusMessage: "",
      })
    }

    // The Google sign-in that kept its tokens here is no longer connected,
    // nor are the servers that send them.
    const accounts = await db().oAuthAccount.findMany({
      where: { vaultId: ctx.vaultId, tokensId: id },
      select: { id: true },
    })

    for (const account of accounts) {
      await db().oAuthAccount.update({
        where: { id: account.id },
        data: { status: "disconnected", connectedAt: null },
      })

      for (const server of await db().mcpServer.findMany({
        where: { vaultId: ctx.vaultId, accountId: account.id },
        select: { id: true },
      })) {
        await writeServer(ctx, server.id, {
          oauthConnectedAt: null,
          status: "unknown",
          statusMessage: "",
        })
      }
    }
  }

  await db().secret.delete({ where: { id } })
}

/** The plain value, for showing the owner. */
export async function revealSecret(
  ctx: VaultContext,
  id: string,
): Promise<string> {
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId },
  })

  if (!row) {
    throw notFound("That secret")
  }

  return decryptString(ctx.dek, Buffer.from(row.ciphertext), aad(id))
}

/** The plain value, for sending upstream. Records that it was used. */
export async function readSecretValue(
  ctx: VaultContext,
  id: string,
): Promise<string> {
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId },
  })

  if (!row) {
    throw notFound("That secret")
  }

  void db()
    .secret.update({ where: { id }, data: { lastUsedAt: new Date() } })
    .catch(() => {})

  return decryptString(ctx.dek, Buffer.from(row.ciphertext), aad(id))
}

/**
 * What the browser types for a secret (lib/core/browser-secrets.ts): a text
 * secret's value, or a TOTP secret's code of the moment, worked out here so
 * its seed never leaves this module. Records that it was used.
 */
export async function readTypedValue(
  ctx: VaultContext,
  id: string,
  now = Date.now(),
): Promise<string> {
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId },
    select: { kind: true },
  })

  if (!row || !isOwnerSecretKind(row.kind)) {
    throw notFound("That secret")
  }

  const value = await readSecretValue(ctx, id)

  if (row.kind === "text") {
    return value
  }

  const seed = parseTotpSeed(value)

  if (typeof seed === "string") {
    throw invalid(
      "That secret's seed no longer makes codes. Enter it again on the Secrets page.",
    )
  }

  return totpCode(seed, now).code
}

/**
 * The login name the owner keeps with one of their secrets, for the browser
 * to type ({"$secret": name, "part": "username"}): opened here, as every
 * detail of a secret is. Refused when it has none.
 */
export async function readTypedLogin(
  ctx: VaultContext,
  id: string,
): Promise<string> {
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId },
    select: {
      ...SECRET_META_SELECT,
      kind: true,
      loginName: true,
      note: true,
    },
  })

  if (!row || !isOwnerSecretKind(row.kind)) {
    throw notFound("That secret")
  }

  const { loginName } = openSecretDetails(ctx, row)

  if (!loginName) {
    throw new PcpError(
      "not_found",
      `The owner keeps no login name with the secret "${secretName(ctx, row)}", so nothing was typed. Type the login name as plain text, or ask the owner to add it to the secret on the Secrets page.`,
    )
  }

  return loginName
}

/** A TOTP secret's code of the moment, for the owner's own screen. */
export async function revealTotpCode(
  ctx: VaultContext,
  id: string,
  now = Date.now(),
): Promise<{ code: string; secondsLeft: number; issuer: string | null }> {
  const row = await db().secret.findFirst({
    where: { id, vaultId: ctx.vaultId, kind: "totp" },
    select: { id: true },
  })

  if (!row) {
    throw notFound("That one-time code secret")
  }

  const seed = parseTotpSeed(await revealSecret(ctx, id))

  if (typeof seed === "string") {
    throw invalid(seed)
  }

  return { ...totpCode(seed, now), issuer: seed.issuer }
}

/**
 * Creates or replaces a managed secret (OAuth tokens for a server, or an
 * SSH server's key). Named after the owning server so it cannot collide
 * with the owner's names.
 */
export async function writeManagedSecret(
  ctx: VaultContext,
  input: {
    name: string
    description: string
    value: string
    kind?: Exclude<SecretKind, OwnerSecretKind>
  },
): Promise<{ id: string }> {
  const kind = input.kind ?? "oauth"
  const existing = await db().secret.findFirst({
    where: secretNameWhere(ctx, input.name),
    select: { id: true, kind: true },
  })

  if (existing) {
    if (existing.kind !== kind) {
      throw new PcpError(
        "conflict",
        `A secret named "${input.name}" already exists.`,
      )
    }

    await db().secret.update({
      where: { id: existing.id },
      data: {
        ...sealedSecretMeta(ctx, existing.id, {
          name: input.name,
          description: input.description,
        }),
        ciphertext: asBytes(
          encryptString(ctx.dek, input.value, aad(existing.id)),
        ),
      },
    })

    return { id: existing.id }
  }

  const id = newId()

  await db().secret.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      ...sealedSecretMeta(ctx, id, {
        name: input.name,
        description: input.description,
      }),
      kind,
      ciphertext: asBytes(encryptString(ctx.dek, input.value, aad(id))),
    },
  })

  return { id }
}

export async function deleteManagedSecret(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  await db().secret.deleteMany({
    where: {
      id,
      vaultId: ctx.vaultId,
      kind: { in: [...MANAGED_SECRET_KINDS] },
    },
  })
}

/**
 * The name of a value PCP makes for one use of one thing, as
 * createGeneratedSecret keys it: "<thing>/<use>", like "Docs/API_KEY" for
 * the variable API_KEY of the service Docs. Trimmed to a valid name.
 */
export function generatedSecretName(thing: string, use: string): string {
  const clean = (part: string) =>
    part
      .replace(/[^\p{L}\p{N} ._\-/]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
  const name = `${clean(thing)}/${clean(use)}`.replace(/^[^\p{L}\p{N}]+/u, "")

  return name.slice(0, MAX_NAME)
}

/**
 * A value PCP makes and keeps for something of its own, with no step of the
 * owner's (a service's variable its definition marks as generated): a
 * managed `generated` secret named `name`, made from `recipe` (a 48
 * character token of letters and digits by default) with the CSPRNG and
 * stored at once. The value is never returned: it goes out only as
 * upstream.ts hands it on.
 *
 * It is keyed by its name, so a caller passes a name unique to the one use
 * it is for (generatedSecretName: "<service name>/<VARIABLE>"); two uses
 * sharing a name share the value. Made once: when a generated secret of
 * that name exists, it is kept as it is and returned (`created: false`),
 * so a remake never changes it, and so is the one a call made at the same
 * time made; a secret of another kind by that name is refused. Only what a
 * call made (`created: true`) is the caller's to take back, with
 * deleteManagedSecret (takeBackGenerated).
 */
export async function createGeneratedSecret(
  ctx: VaultContext,
  input: {
    name: string
    recipe?: PasswordRecipe
    /** A value PCP made already (a service's own API token), as it is. */
    value?: string
    description?: string
  },
): Promise<{ id: string; name: string; created: boolean }> {
  const name = input.name.trim()
  const problem = validateSecretName(name)

  if (problem) {
    throw invalid(problem)
  }

  const found = async () => {
    const existing = await db().secret.findFirst({
      where: secretNameWhere(ctx, name),
      select: { id: true, kind: true },
    })

    if (existing && existing.kind !== "generated") {
      throw new PcpError("conflict", `A secret named "${name}" already exists.`)
    }

    return existing ? { id: existing.id, name, created: false } : null
  }
  const existing = await found()

  if (existing) {
    return existing
  }

  const value =
    input.value ??
    generatePassword(checkPasswordRecipe(input.recipe ?? DEFAULT_TOKEN_RECIPE))
  const id = newId()

  try {
    // Never through writeManagedSecret, which writes over one of the name.
    await db().secret.create({
      data: {
        id,
        vaultId: ctx.vaultId,
        ...sealedSecretMeta(ctx, id, {
          name,
          description: (input.description ?? "")
            .trim()
            .slice(0, MAX_DESCRIPTION),
        }),
        kind: "generated",
        // Its scope is what it was made for, its service, never anywhere
        // (#162, secret-scope.ts); nothing names it by name.
        scopeAnywhere: false,
        ciphertext: asBytes(encryptString(ctx.dek, value, aad(id))),
      },
    })
  } catch (error) {
    // Made by a call at the same time: that one is the value.
    if ((error as { code?: unknown } | null)?.code === "P2002") {
      const made = await found()

      if (made) {
        return made
      }
    }

    throw error
  }

  return { id, name, created: true }
}

/**
 * Takes back what createGeneratedSecret made for a launch that failed or a
 * thing removed: only the ones it made (`created: true`), never one that
 * was there before.
 */
export async function takeBackGenerated(
  ctx: VaultContext,
  made: Array<{ id: string; created: boolean }>,
): Promise<void> {
  for (const secret of made) {
    if (secret.created) {
      await deleteManagedSecret(ctx, secret.id)
    }
  }
}
