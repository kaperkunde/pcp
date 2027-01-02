import { gunzipSync, gzipSync } from "node:zlib"

import type {
  HostSetting,
  KeyGrant,
  Prisma,
} from "@/lib/generated/prisma/client"

import { blankGrant } from "./api-tokens"
import {
  checkReferences,
  EnvelopeSchema,
  EXPORT_AAD,
  EXPORT_FORMAT,
  EXPORT_VERSION,
  EXPORTED_HOST_KEYS,
  type ExportedHostKey,
  type ExportPayload,
  type ExportPayloadJson,
  type ExportPreview,
  isExportedHostKey,
  PayloadSchema,
  previewOf,
  RESTORE_CHUNK_ROWS,
  RESTORE_SPEC_CHUNK_ROWS,
  rowJson,
  ScryptParamsSchema,
} from "./backup-format"
import {
  EXPORT_FILE_SUFFIX,
  MAX_EXPORT_FILE_BYTES,
  MAX_EXPORT_PAYLOAD_BYTES,
} from "./constants"
import type { VaultContext } from "./context"
import {
  CryptoError,
  decrypt,
  deriveKek,
  encrypt,
  newScryptParams,
  unwrapDek,
} from "./crypto"
import { withBrowserClosed } from "./browser/runtime"
import { scrubFreedPages } from "./cleanup/runtime"
import { forgetSealedVault } from "./sealing/state"
import { forgetVaultUpkeep } from "./vault-upkeep"
import { endVaultChannels } from "./voice/channel"
import { db } from "./db"
import { backfillDefinitions } from "./definition-rows"
import { invalid, isPcpError, PcpError } from "./errors"
import { listMigrations } from "./migrate"
import { DDNS_CONFIG_KEY, DDNS_STATUS_KEY } from "./network/ddns"
import { TLS_CONFIG_KEY, TLS_STATUS_KEY } from "./network/tls"
import { endInterruptedRuns } from "./permission-close"
import { UPDATE_CONFIG_KEY } from "./updates/state"
import { SETTING_PUBLIC_URL } from "./settings"
import { hostSettingsManaged } from "./edition"
import { validatePassword } from "./vault"
import { PCP_VERSION } from "./version"

/**
 * Exporting everything PCP holds to one file, and restoring from one.
 *
 * The export is the vault's rows as they are (lib/core/backup-format.ts):
 * nothing is decrypted to make it, and the data key leaves only wrapped, in
 * the grants for the password, the recovery key and the API tokens, so those
 * three keep working wherever the file is restored. The rows are compressed
 * and encrypted under the export password, with scrypt as for the password
 * grant. Reading the file takes that password; reading what is in it then
 * takes one of the vault's own credentials, as it does on disk.
 *
 * A restore replaces: the vault it is aimed at (or the empty database of a
 * PCP not set up yet) is wiped and the file's rows written in its place, in
 * one transaction. Sessions are not in a file and do not survive one, and a
 * token the vault revoked or deleted since the file was made stays revoked:
 * a restore never brings an assistant back that the owner cut off. Nor does
 * an older export of this same vault change how its owner gets in: the
 * password and recovery key stay the ones in use now.
 */

const NOT_AN_EXPORT = "That is not a PCP export."
const DAMAGED = "That export file is damaged."
const NEWER = "This export was made by a newer PCP. Update PCP, then try again."
const WRONG_PASSWORD =
  "That export password is not right, or the file is damaged."

export type RestoreTarget =
  /** A PCP not set up yet: the file's vault becomes its owner's. */
  | { into: "fresh" }
  /** A signed-in owner's vault, replaced whole. */
  | { into: "vault"; ctx: VaultContext }

/**
 * Whether the file is an export of the very vault it replaces: a restore
 * keeps the vault's id and its data key, so an older export of it has both.
 */
function isOwnExport(
  payload: ExportPayload,
  target: RestoreTarget,
): target is Extract<RestoreTarget, { into: "vault" }> {
  return target.into === "vault" && payload.vault.id === target.ctx.vaultId
}

type TokenState = { id: string; revokedAt: Date | null }

/**
 * The tokens of the vault a restore replaces, when the file is an export of
 * that same vault (`isOwnExport`: the one case where this vault knows what
 * happened to the file's tokens since). Null for a restore at setup, or of
 * another PCP's export, where it knows nothing.
 */
async function replacedTokens(
  client: Pick<Prisma.TransactionClient, "apiToken">,
  payload: ExportPayload,
  target: RestoreTarget,
): Promise<TokenState[] | null> {
  if (!isOwnExport(payload, target)) {
    return null
  }

  return client.apiToken.findMany({
    where: { vaultId: target.ctx.vaultId },
    select: { id: true, revokedAt: true },
  })
}

/**
 * The tokens a restore keeps revoked though the file has them live, and
 * when they were revoked: those the vault being replaced revoked since the
 * export, and those it no longer has (deleted). Writing the file as it is
 * would bring such a token back with a working key, undoing a revocation
 * the owner made to cut an assistant off.
 */
export function carriedRevocations(
  payload: ExportPayload,
  replacing: TokenState[] | null,
  now = new Date(),
): Map<string, Date> {
  const carried = new Map<string, Date>()

  if (!replacing) {
    return carried
  }

  const here = new Map(replacing.map((token) => [token.id, token.revokedAt]))

  for (const token of payload.tables.apiTokens) {
    // A group of tokens has no key to cut off (token-groups.ts).
    if (token.revokedAt !== null || token.isGroup) {
      continue
    }

    const revokedAt = here.has(token.id) ? here.get(token.id) : now

    if (revokedAt) {
      carried.set(token.id, revokedAt)
    }
  }

  return carried
}

/**
 * The password and recovery grants a restore of the vault's own export
 * keeps, in place of the file's: the owner may have changed either since,
 * and one they replaced stays replaced. They wrap the same data key, so
 * they open the file's rows. Null for a restore at setup, or of another
 * PCP's export, whose own password and recovery key come with it.
 */
async function keptOwnerGrants(
  client: Pick<Prisma.TransactionClient, "keyGrant">,
  payload: ExportPayload,
  target: RestoreTarget,
): Promise<KeyGrant[] | null> {
  if (!isOwnExport(payload, target)) {
    return null
  }

  return client.keyGrant.findMany({
    where: { vaultId: target.ctx.vaultId, kind: { in: [...OWNER_GRANTS] } },
  })
}

/** The grants that decide who gets in as the owner. */
const OWNER_GRANTS: readonly string[] = ["password", "recovery"]

export function exportFileName(at: Date): string {
  return `pcp-export-${at.toISOString().slice(0, 10)}${EXPORT_FILE_SUFFIX}`
}

/** The export file. Needs the vault id only: no row is decrypted. */
export async function exportVault(
  ctx: VaultContext,
  exportPassword: string,
): Promise<Buffer> {
  const problem = validatePassword(exportPassword)

  if (problem) {
    throw invalid(problem)
  }

  const payload = await readVault(ctx.vaultId)

  return encodeExport(payload, exportPassword)
}

/**
 * The vault's rows, read in one transaction so they agree with each other
 * (a token made while this runs is in the file with its key, or not at all).
 */
async function readVault(vaultId: string): Promise<ExportPayloadJson> {
  const byVault = { where: { vaultId } }
  const byServer = { where: { server: { vaultId } } }
  const byToken = { where: { token: { vaultId } } }

  return db().$transaction(
    async (tx) => {
      const vault = await tx.vault.findUniqueOrThrow({ where: { id: vaultId } })
      const settings = await tx.setting.findMany(byVault)
      const host = await tx.hostSetting.findMany({
        where: { key: { in: [...EXPORTED_HOST_KEYS] } },
      })

      return {
        format: EXPORT_FORMAT,
        version: EXPORT_VERSION,
        pcp: PCP_VERSION,
        schema: latestMigration(),
        exportedAt: new Date().toISOString(),
        publicUrl:
          settings.find((row) => row.key === SETTING_PUBLIC_URL)?.value ?? null,
        vault: rowJson(vault),
        tables: {
          keyGrants: (
            await tx.keyGrant.findMany({
              where: {
                vaultId,
                kind: { in: ["password", "recovery", "api_token"] },
              },
            })
          ).map(rowJson),
          apiTokens: (await tx.apiToken.findMany(byVault)).map(rowJson),
          apiTokenServers: (await tx.apiTokenServer.findMany(byToken)).map(
            rowJson,
          ),
          apiTokenSkills: (await tx.apiTokenSkill.findMany(byToken)).map(
            rowJson,
          ),
          apiTokenToolAccess: (
            await tx.apiTokenToolAccess.findMany(byToken)
          ).map(rowJson),
          vaultToolAccess: (await tx.vaultToolAccess.findMany(byVault)).map(
            rowJson,
          ),
          webFetchRules: (await tx.webFetchRule.findMany(byVault)).map(rowJson),
          permissionRequests: (
            await tx.permissionRequest.findMany(byVault)
          ).map(rowJson),
          memories: (await tx.memory.findMany(byVault)).map(rowJson),
          skills: (await tx.skill.findMany(byVault)).map(rowJson),
          secrets: (
            await tx.secret.findMany({
              ...byVault,
              // Two made in the same millisecond still come out in one order.
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            })
          ).map(rowJson),
          secretBrowserOrigins: (
            await tx.secretBrowserOrigin.findMany({
              where: { secret: { vaultId } },
            })
          ).map(rowJson),
          secretScopes: (
            await tx.secretScope.findMany({
              where: { secret: { vaultId } },
            })
          ).map(rowJson),
          serverDefinitions: (await tx.serverDefinition.findMany(byVault)).map(
            rowJson,
          ),
          oauthAccounts: (await tx.oAuthAccount.findMany(byVault)).map(rowJson),
          servers: (await tx.mcpServer.findMany(byVault)).map(rowJson),
          serverAuthHeaders: (await tx.serverAuthHeader.findMany(byServer)).map(
            rowJson,
          ),
          tools: (await tx.mcpTool.findMany(byServer)).map(rowJson),
          openApiSpecs: (await tx.openApiSpec.findMany(byServer)).map(rowJson),
          wrapperSpecs: (await tx.wrapperSpec.findMany(byServer)).map(rowJson),
          serviceSpecs: (await tx.serviceSpec.findMany(byServer)).map(rowJson),
          storageRoots: (await tx.storageRoot.findMany(byServer)).map(rowJson),
          // The index of encrypted stores and their keys, never the files.
          storageEntries: (await tx.storageEntry.findMany(byServer)).map(
            rowJson,
          ),
          exits: (await tx.exit.findMany(byVault)).map(rowJson),
          repos: (await tx.repo.findMany(byVault)).map(rowJson),
          repoItems: (
            await tx.repoItem.findMany({ where: { repo: { vaultId } } })
          ).map(rowJson),
          repoExclusions: (
            await tx.repoExclusion.findMany({ where: { repo: { vaultId } } })
          ).map(rowJson),
          toolTiers: (await tx.toolTier.findMany(byVault)).map(rowJson),
          agentToolRules: (await tx.agentToolRule.findMany(byVault)).map(
            rowJson,
          ),
          voiceChats: (await tx.voiceChat.findMany(byVault)).map(rowJson),
          toolGroupings: (await tx.toolGrouping.findMany(byVault)).map(rowJson),
          toolGroups: (
            await tx.toolGroup.findMany({
              where: { grouping: { vaultId } },
              orderBy: [{ groupingId: "asc" }, { position: "asc" }],
            })
          ).map(rowJson),
          apiTokenToolGroupAccess: (
            await tx.apiTokenToolGroupAccess.findMany(byToken)
          ).map(rowJson),
          vaultToolGroupAccess: (
            await tx.vaultToolGroupAccess.findMany(byVault)
          ).map(rowJson),
          folderLevels: (await tx.folderLevel.findMany(byVault)).map(rowJson),
          settings: settings.map(rowJson),
          browserProfiles: (await tx.browserProfile.findMany(byVault)).map(
            rowJson,
          ),
        },
        host: host.filter(isExportedHostRow).map(rowJson),
      }
    },
    { timeout: 60_000 },
  )
}

function isExportedHostRow(
  row: HostSetting,
): row is HostSetting & { key: ExportedHostKey } {
  return isExportedHostKey(row.key)
}

function latestMigration(): string {
  const names = listMigrations()
  const last = names[names.length - 1]

  if (!last) {
    throw new Error("prisma/migrations is empty")
  }

  return last
}

/** Compresses and encrypts a payload into the file. Split out for tests. */
export async function encodeExport(
  payload: ExportPayloadJson,
  exportPassword: string,
): Promise<Buffer> {
  const packed = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"))
  const kdf = newScryptParams()
  const key = await deriveKek(exportPassword, kdf)
  const envelope = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    kdf,
    data: encrypt(key, packed, EXPORT_AAD).toString("base64"),
  }

  return Buffer.from(JSON.stringify(envelope), "utf8")
}

/**
 * Opens an export file: the rows it holds, checked, and what to tell the
 * owner about them. Every way it can fail is a message for the owner. The
 * target says which tokens the preview shows as coming back revoked.
 */
export async function readExport(
  file: Buffer,
  exportPassword: string,
  target: RestoreTarget = { into: "fresh" },
  {
    vaultPassword,
  }: {
    /**
     * The password of the vault in the file: the names sealed in it (#96)
     * are shown only with it. A wrong one is refused.
     */
    vaultPassword?: string
  } = {},
): Promise<{ payload: ExportPayload; preview: ExportPreview }> {
  if (file.length > MAX_EXPORT_FILE_BYTES) {
    throw invalid(
      `That file is larger than ${MAX_EXPORT_FILE_BYTES / 1024 / 1024} MB.`,
    )
  }

  const raw = parseJson(file, NOT_AN_EXPORT)

  if (
    typeof raw !== "object" ||
    raw === null ||
    (raw as { format?: unknown }).format !== EXPORT_FORMAT
  ) {
    throw invalid(NOT_AN_EXPORT)
  }

  const { version } = raw as { version?: unknown }

  if (typeof version === "number" && version > EXPORT_VERSION) {
    throw new PcpError("state", NEWER)
  }

  const envelope = EnvelopeSchema.safeParse(raw)

  if (!envelope.success) {
    throw invalid(DAMAGED)
  }

  const key = await deriveKek(exportPassword, envelope.data.kdf)
  let packed: Buffer

  try {
    packed = decrypt(key, Buffer.from(envelope.data.data, "base64"), EXPORT_AAD)
  } catch (error) {
    if (error instanceof CryptoError) {
      throw new PcpError("unauthorized", WRONG_PASSWORD)
    }

    throw error
  }

  let json: Buffer

  try {
    json = gunzipSync(packed, { maxOutputLength: MAX_EXPORT_PAYLOAD_BYTES })
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw invalid("That export is too large to restore.")
    }

    throw invalid(DAMAGED)
  }

  const parsed = PayloadSchema.safeParse(parseJson(json, DAMAGED))

  if (!parsed.success) {
    if (
      parsed.error.issues.some((issue) => issue.code === "unrecognized_keys")
    ) {
      throw new PcpError("state", NEWER)
    }

    const first = parsed.error.issues[0]
    throw invalid(
      `${DAMAGED} (${first ? `${first.path.join(".")}: ${first.message}` : "unreadable"})`,
    )
  }

  if (!listMigrations().includes(parsed.data.schema)) {
    throw new PcpError("state", NEWER)
  }

  checkReferences(parsed.data)

  const carried = carriedRevocations(
    parsed.data,
    await replacedTokens(db(), parsed.data, target),
  )

  const dek = vaultPassword
    ? await fileVaultKey(parsed.data, vaultPassword)
    : null

  const preview = previewOf(parsed.data, carried, dek)

  return {
    payload: parsed.data,
    // Where pcp.gg keeps the machine's settings, the file's are not offered.
    preview: hostSettingsManaged() ? { ...preview, host: null } : preview,
  }
}

export const WRONG_VAULT_PASSWORD =
  "That is not the password of the vault in this file."

/**
 * The file's vault key, unwrapped from its password grant: only to show the
 * owner what the file holds by name, never kept. The grant's parameters
 * come from the file, so they are held to what an export's own may be.
 */
async function fileVaultKey(
  payload: ExportPayload,
  password: string,
): Promise<Buffer> {
  const grant = payload.tables.keyGrants
    .filter((row) => row.kind === "password")
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]
  let params: unknown

  try {
    params = grant ? JSON.parse(grant.kdfParams) : null
  } catch {
    params = null
  }

  const kdf = ScryptParamsSchema.safeParse(params)

  if (!grant || !kdf.success) {
    throw new PcpError("unauthorized", WRONG_VAULT_PASSWORD)
  }

  try {
    return unwrapDek(
      Buffer.from(grant.wrappedDek),
      await deriveKek(password, kdf.data),
      grant.id,
    )
  } catch (error) {
    if (error instanceof CryptoError) {
      throw new PcpError("unauthorized", WRONG_VAULT_PASSWORD)
    }

    throw error
  }
}

function parseJson(buffer: Buffer, orElse: string): unknown {
  try {
    return JSON.parse(buffer.toString("utf8"))
  } catch {
    throw invalid(orElse)
  }
}

/**
 * Writes the file's rows in place of the target's, in one transaction: the
 * target is wiped table by table (never relying on cascades alone), then
 * the rows go in, parents before children. The host's network settings are
 * replaced only when asked; the status rows describing this machine go
 * either way, since the settings they describe may be new. A token the
 * replaced vault revoked or deleted after the file was made is written
 * revoked, with its key blanked as revoking does (`carriedRevocations`),
 * and the vault's own export leaves its password and recovery key as they
 * are now (`keptOwnerGrants`).
 */
export async function restoreExport(
  payload: ExportPayload,
  target: RestoreTarget,
  options: { restoreHostSettings: boolean },
): Promise<void> {
  if (target.into === "fresh") {
    await writeExport(payload, target, options)
    // What this process knew of the vault's sealing was of rows now gone.
    forgetSealedVault(payload.vault.id)
    forgetVaultUpkeep(payload.vault.id)
    return
  }

  // The vault's browser holds sign-ins from before and would save them over
  // the profile written here: closed first (its profile saved, so a restore
  // that fails loses nothing) and kept from starting until the rows are in.
  await withBrowserClosed(target.ctx, () =>
    writeExport(payload, target, options),
  )
  // What this process knew of the vault's sealing was of the rows replaced.
  forgetSealedVault(target.ctx.vaultId)
  forgetSealedVault(payload.vault.id)
  forgetVaultUpkeep(target.ctx.vaultId)
  endVaultChannels(target.ctx.vaultId)
  forgetVaultUpkeep(payload.vault.id)
  // The replaced vault's rows were zeroed as they went; the log's older
  // pages and anything freed before secure_delete go with a rebuild.
  await scrubFreedPages({ rebuild: true }).catch((error) =>
    console.error("[restore] could not rebuild the database file", error),
  )
}

async function writeExport(
  payload: ExportPayload,
  target: RestoreTarget,
  options: { restoreHostSettings: boolean },
): Promise<void> {
  const { vault, host } = payload
  const managed = hostSettingsManaged()
  // Where pcp.gg keeps the machine's settings (lib/core/edition.ts), the
  // file's dynamic DNS, HTTPS and update settings never come in, and
  // neither does the public address it pinned: pcp.gg's is the one. The
  // rows of features this edition does not have come in as they are,
  // inert here, so a later export takes them back whole.
  const restoreHostSettings = options.restoreHostSettings && !managed
  const tables = managed
    ? {
        ...payload.tables,
        settings: payload.tables.settings.filter(
          (row) => row.key !== SETTING_PUBLIC_URL,
        ),
      }
    : payload.tables

  try {
    await db().$transaction(
      async (tx) => {
        let carried = new Map<string, Date>()
        let ownerGrants: KeyGrant[] | null = null

        if (target.into === "fresh") {
          if ((await tx.vault.count()) > 0) {
            throw new PcpError("state", "PCP is already set up.")
          }
        } else {
          const existing = await tx.vault.findUnique({
            where: { id: target.ctx.vaultId },
            select: { id: true },
          })

          if (!existing) {
            throw new PcpError("state", "The vault to replace is gone.")
          }

          // Both read before the wipe takes the answer away.
          carried = carriedRevocations(
            payload,
            await replacedTokens(tx, payload, target),
          )
          ownerGrants = await keptOwnerGrants(tx, payload, target)
          await wipeVault(tx, target.ctx.vaultId)
        }

        if (restoreHostSettings) {
          await tx.hostSetting.deleteMany({
            where: {
              key: {
                in: [
                  DDNS_CONFIG_KEY,
                  DDNS_STATUS_KEY,
                  TLS_CONFIG_KEY,
                  TLS_STATUS_KEY,
                  // The update status stays: what GitHub said is true here too.
                  UPDATE_CONFIG_KEY,
                ],
              },
            },
          })
          await tx.hostSetting.createMany({ data: host })
        }

        // A revoked token has no key: its grant is blanked the way revoking
        // blanks it, whether it was revoked before the export or since.
        // No phone's knock is trusted by a restore: the owner may have taken
        // that away since, and the phone can ask again.
        const apiTokens = tables.apiTokens.map((token) => ({
          ...token,
          knockKey: null,
          ...(carried.has(token.id)
            ? { revokedAt: carried.get(token.id)!, deviceServerId: null }
            : {}),
        }))
        const revokedGrants = new Set(
          apiTokens.filter((token) => token.revokedAt).map((t) => t.grantId),
        )
        const fileGrants = ownerGrants
          ? tables.keyGrants.filter((g) => !OWNER_GRANTS.includes(g.kind))
          : tables.keyGrants
        const keyGrants = [
          ...fileGrants.map((grant) =>
            revokedGrants.has(grant.id) ? { ...grant, ...blankGrant() } : grant,
          ),
          ...(ownerGrants ?? []),
        ]

        await tx.vault.create({ data: vault })
        await inChunks(keyGrants, (data) => tx.keyGrant.createMany({ data }))
        await inChunks(apiTokens, (data) => tx.apiToken.createMany({ data }))
        // A secret names its TOTP companion, another secret: each is written
        // first, then pointed at the other.
        await inChunks(tables.secrets, (data) =>
          tx.secret.createMany({
            data: data.map((secret) => ({ ...secret, totpCompanionId: null })),
          }),
        )
        for (const secret of tables.secrets) {
          if (secret.totpCompanionId) {
            await tx.secret.update({
              where: { id: secret.id },
              data: {
                totpCompanionId: secret.totpCompanionId,
                updatedAt: secret.updatedAt,
              },
            })
          }
        }
        await inChunks(tables.secretBrowserOrigins, (data) =>
          tx.secretBrowserOrigin.createMany({ data }),
        )
        await inChunks(tables.serverDefinitions, (data) =>
          tx.serverDefinition.createMany({ data }),
        )
        // After the secrets they name, before the servers that use them.
        await inChunks(tables.oauthAccounts, (data) =>
          tx.oAuthAccount.createMany({ data }),
        )
        await inChunks(tables.servers, (data) =>
          tx.mcpServer.createMany({ data }),
        )
        // After both the secrets and the servers it names.
        await inChunks(tables.secretScopes, (data) =>
          tx.secretScope.createMany({ data }),
        )
        // A file from before definitions: each server its own. A sealed row
        // is opened only with the vault's own key (the same vault's file);
        // otherwise it gets one on its first use.
        await backfillDefinitions(
          tx,
          vault.id,
          // The same vault's own file is under the key the owner holds.
          isOwnExport(payload, target) ? target.ctx : null,
        )
        await inChunks(tables.serverAuthHeaders, (data) =>
          tx.serverAuthHeader.createMany({ data }),
        )
        await inChunks(tables.tools, (data) => tx.mcpTool.createMany({ data }))
        await inChunks(
          tables.openApiSpecs,
          (data) => tx.openApiSpec.createMany({ data }),
          RESTORE_SPEC_CHUNK_ROWS,
        )
        await inChunks(tables.wrapperSpecs, (data) =>
          tx.wrapperSpec.createMany({ data }),
        )
        await inChunks(tables.serviceSpecs, (data) =>
          tx.serviceSpec.createMany({ data }),
        )
        await inChunks(tables.storageRoots, (data) =>
          tx.storageRoot.createMany({ data }),
        )
        await inChunks(tables.storageEntries, (data) =>
          tx.storageEntry.createMany({ data }),
        )
        await inChunks(tables.exits, (data) => tx.exit.createMany({ data }))
        await inChunks(tables.apiTokenServers, (data) =>
          tx.apiTokenServer.createMany({ data }),
        )
        await inChunks(tables.apiTokenToolAccess, (data) =>
          tx.apiTokenToolAccess.createMany({ data }),
        )
        await inChunks(tables.vaultToolAccess, (data) =>
          tx.vaultToolAccess.createMany({ data }),
        )
        await inChunks(tables.toolGroupings, (data) =>
          tx.toolGrouping.createMany({ data }),
        )
        await inChunks(tables.toolGroups, (data) =>
          tx.toolGroup.createMany({ data }),
        )
        await inChunks(tables.apiTokenToolGroupAccess, (data) =>
          tx.apiTokenToolGroupAccess.createMany({ data }),
        )
        await inChunks(tables.vaultToolGroupAccess, (data) =>
          tx.vaultToolGroupAccess.createMany({ data }),
        )
        await inChunks(tables.folderLevels, (data) =>
          tx.folderLevel.createMany({ data }),
        )
        await inChunks(tables.webFetchRules, (data) =>
          tx.webFetchRule.createMany({ data }),
        )
        await inChunks(tables.permissionRequests, (data) =>
          tx.permissionRequest.createMany({ data }),
        )
        // One that ran as the file was made: nothing here runs it.
        await endInterruptedRuns({ vaultId: vault.id }, tx)
        await inChunks(tables.memories, (data) =>
          tx.memory.createMany({ data }),
        )
        // A skill carries up to MAX_SKILL_CHARS in ciphertext.
        await inChunks(
          tables.skills,
          (data) => tx.skill.createMany({ data }),
          RESTORE_SPEC_CHUNK_ROWS,
        )
        await inChunks(tables.apiTokenSkills, (data) =>
          tx.apiTokenSkill.createMany({ data }),
        )
        await inChunks(tables.repos, (data) => tx.repo.createMany({ data }))
        // A linked item carries an assistant's drafts in its ciphertext.
        await inChunks(
          tables.repoItems,
          (data) => tx.repoItem.createMany({ data }),
          RESTORE_SPEC_CHUNK_ROWS,
        )
        await inChunks(tables.repoExclusions, (data) =>
          tx.repoExclusion.createMany({ data }),
        )
        await inChunks(tables.toolTiers, (data) =>
          tx.toolTier.createMany({ data }),
        )
        await inChunks(tables.agentToolRules, (data) =>
          tx.agentToolRule.createMany({ data }),
        )
        // A long chat's whole text is in its ciphertext.
        await inChunks(
          tables.voiceChats,
          (data) => tx.voiceChat.createMany({ data }),
          RESTORE_SPEC_CHUNK_ROWS,
        )
        await inChunks(tables.settings, (data) =>
          tx.setting.createMany({ data }),
        )
        // A phone revoked since the export stays without its tools, as
        // revoking it left them.
        await tx.mcpServer.deleteMany({
          where: {
            kind: "device",
            id: {
              in: tables.apiTokens.flatMap((token) =>
                carried.has(token.id) ? (token.deviceServerId ?? []) : [],
              ),
            },
          },
        })
        // One row of up to MAX_PROFILE_BYTES of ciphertext.
        await inChunks(
          tables.browserProfiles,
          (data) => tx.browserProfile.createMany({ data }),
          1,
        )
      },
      { timeout: 60_000 },
    )
  } catch (error) {
    if (isPcpError(error)) {
      throw error
    }

    throw new PcpError(
      "state",
      `The export could not be written: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Everything of one vault, children before parents: for a restore, and for
 * deleting the vault (lib/core/vault-reset.ts).
 */
export async function wipeVault(
  tx: Prisma.TransactionClient,
  vaultId: string,
): Promise<void> {
  const byVault = { where: { vaultId } }
  const byServer = { where: { server: { vaultId } } }
  const byToken = { where: { token: { vaultId } } }

  await tx.setting.deleteMany(byVault)
  await tx.browserProfile.deleteMany(byVault)
  // The browser's persistent profile and its sites are not exported (#205):
  // a restore starts without them, signed out of those sites.
  await tx.browserPersistentProfile.deleteMany(byVault)
  // Answers kept for read_result are not exported: a day's cache, bound to
  // the tokens this restore replaces.
  await tx.toolResult.deleteMany(byVault)
  // Nor are the calls the duplicate guard remembers, half an hour's worth.
  await tx.callRecord.deleteMany(byVault)
  // Nor are reports about PCP, kept for a while only.
  await tx.supportReport.deleteMany(byVault)
  // Nor is what was measured of voice calls, kept as long as the log is.
  await tx.voiceTurn.deleteMany(byVault)
  // Nor are the links that move them to and from an assistant's computer,
  // or the pages the owner uploads them from.
  await tx.fileLink.deleteMany(byVault)
  await tx.uploadLink.deleteMany(byVault)
  // Nor are published pages, whose files are not in the export; the cleanup
  // removes the files.
  await tx.hostedPage.deleteMany(byVault)
  // Nor are search's cached embeddings, which a search makes again.
  await tx.embeddingVector.deleteMany(byVault)
  // Nor are tools and sites allowed for a while: an answer to a request,
  // for the tokens this restore replaces, and over within hours.
  await tx.apiTokenToolAllowance.deleteMany(byToken)
  await tx.apiTokenSessionAllowance.deleteMany(byToken)
  await tx.apiTokenSiteAllowance.deleteMany(byToken)
  await tx.apiTokenSecretAllowance.deleteMany(byToken)
  await tx.memory.deleteMany(byVault)
  await tx.repoItem.deleteMany({ where: { repo: { vaultId } } })
  await tx.repoExclusion.deleteMany({ where: { repo: { vaultId } } })
  await tx.repo.deleteMany(byVault)
  await tx.toolTier.deleteMany(byVault)
  await tx.agentToolRule.deleteMany(byVault)
  await tx.voiceChat.deleteMany(byVault)
  await tx.apiTokenSkill.deleteMany(byToken)
  await tx.skill.deleteMany(byVault)
  // Nor are the AI agent's reviews of requests (#237): its advice on
  // requests the restore replaces.
  await tx.permissionReview.deleteMany(byVault)
  await tx.permissionRequest.deleteMany(byVault)
  await tx.webFetchRule.deleteMany(byVault)
  await tx.vaultToolAccess.deleteMany(byVault)
  await tx.apiTokenToolAccess.deleteMany(byToken)
  await tx.vaultToolGroupAccess.deleteMany(byVault)
  await tx.folderLevel.deleteMany(byVault)
  await tx.apiTokenToolGroupAccess.deleteMany(byToken)
  await tx.toolGroup.deleteMany({ where: { grouping: { vaultId } } })
  await tx.toolGrouping.deleteMany(byVault)
  await tx.apiTokenServer.deleteMany(byToken)
  // An assistant's OAuth sign-ins are not exported (their grants are like a
  // session's): it signs in again after a restore.
  await tx.oAuthCredential.deleteMany(byVault)
  await tx.oAuthState.deleteMany(byServer)
  // Google's sign-in: the account, its sign-ins in flight, and (below) the
  // servers bound to it and the secrets it names.
  await tx.oAuthAccountState.deleteMany({ where: { account: { vaultId } } })
  await tx.openApiSpec.deleteMany(byServer)
  await tx.wrapperSpec.deleteMany(byServer)
  await tx.serviceSpec.deleteMany(byServer)
  // Public addresses are not exported: a restore starts with none.
  await tx.servicePublication.deleteMany(byServer)
  // Nor is what updates by itself: two PCPs must not both deploy it.
  await tx.serviceUpdates.deleteMany(byServer)
  // Objects a store may hold with no entry: the next request or cleanup
  // that opens the store removed them; a restore starts without.
  await tx.storagePending.deleteMany(byServer)
  await tx.storageEntry.deleteMany(byServer)
  await tx.storageRoot.deleteMany(byServer)
  await tx.exit.deleteMany(byVault)
  await tx.mcpTool.deleteMany(byServer)
  await tx.serverAuthHeader.deleteMany(byServer)
  await tx.secretScope.deleteMany({ where: { secret: { vaultId } } })
  await tx.mcpServer.deleteMany(byVault)
  await tx.oAuthAccount.deleteMany(byVault)
  await tx.secretBrowserOrigin.deleteMany({ where: { secret: { vaultId } } })
  await tx.serverDefinition.deleteMany(byVault)
  await tx.secret.deleteMany(byVault)
  await tx.apiToken.deleteMany(byVault)
  await tx.session.deleteMany(byVault)
  await tx.keyGrant.deleteMany(byVault)
  await tx.vault.delete({ where: { id: vaultId } })
}

async function inChunks<T>(
  rows: T[],
  write: (chunk: T[]) => Promise<unknown>,
  size = RESTORE_CHUNK_ROWS,
): Promise<void> {
  for (let at = 0; at < rows.length; at += size) {
    await write(rows.slice(at, at + size))
  }
}
