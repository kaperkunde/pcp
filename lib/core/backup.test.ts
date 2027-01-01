import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { TOOL_ABOUT, TOOL_OVERRIDE, TOOL_SCHEMA } from "./tool-rows"
import type { SealedGroup } from "./sealed-fields"
import { gunzipSync } from "node:zlib"
import { readToolInstructions, writeToolInstructions } from "./agent/tool-rules"

import {
  createApiToken,
  deleteApiToken,
  resolveApiToken,
  revokeApiToken,
  setVoiceKeys,
} from "./api-tokens"
import {
  encodeExport,
  exportFileName,
  exportVault,
  readExport,
  restoreExport,
} from "./backup"
import {
  bindOrigin,
  grantSecretUse,
  listBrowserOrigins,
} from "./browser-secrets"
import {
  EXPORT_AAD,
  ExitRow,
  ServiceSpecRow,
  StorageRootRow,
  WrapperSpecRow,
  type ExportPayloadJson,
} from "./backup-format"
import { storeTools } from "./catalogue"
import {
  asBytes,
  decrypt,
  decryptString,
  deriveKek,
  encryptString,
  type ScryptParams,
} from "./crypto"
import {
  storePersistentArchive,
  writePersistentSites,
} from "./browser/persistent"
import { db } from "./db"
import { cloneServer, readServerNote, setPersonalNote } from "./definitions"
import { createDeviceKey, unlockWithDeviceKey } from "./device-keys"
import { replacePasswordGrant } from "./keys"
import { getHostJson, setHostJson } from "./host-settings"
import { getTokenInstructions, saveTokenInstructions } from "./instructions"
import { currentTemplate } from "./instructions-defaults"
import { createMailAccount } from "./mail/accounts"
import { createMemory, listMemories, runMemoryCommand } from "./memories"
import { openRequestFor } from "./permission-fold"
import { withPermission } from "./permissions"
import { DDNS_CONFIG_KEY, DDNS_STATUS_KEY } from "./network/ddns"
import { UPDATE_CONFIG_KEY, UPDATE_STATUS_KEY } from "./updates/state"
import {
  createSecret,
  deleteSecret,
  listSecrets,
  revealSecret,
  updateSecret,
} from "./secrets"
import { createServer, getServer, getServerBySlug } from "./servers"
import {
  byServerName,
  openServer,
  SERVER_META,
  writeServer,
} from "./server-meta"
import { readFields } from "./sealed-fields"
import { openDefinition } from "./definition-rows"
import type { VaultContext } from "./context"
import {
  createSkill,
  deleteSkill,
  listSkills,
  runSkillCommand,
  setTokenSkills,
} from "./skills"
import { addChatGateway, readChatGateways } from "./voice/chat-config"
import {
  addChat,
  chatIdOf,
  type ChatRecord,
  readChat,
} from "./voice/chat-store"
import { newVoiceId } from "./voice/ids"
import { saveWrapperByOwner } from "./wrappers/admin"
import { createSshExit, writeExitAccess } from "./exits/exits"
import { createSshServer } from "./ssh/hosts"
import { openEncryptedFolder } from "./storage/encrypted"
import { localFs } from "./storage/local"
import {
  ensureOwnStore,
  loadStorageRoot,
  storeKeyOf,
  storePath,
} from "./storage/roots"
import { addLinkedRepo } from "./repos/test-vault"
import {
  getRepo,
  listExclusions,
  listRepoItems,
  listRepos,
  setExcluded,
} from "./repos/store"
import { createSession, resolveSession } from "./sessions"
import { getSetting, SETTING_PUBLIC_URL, setSetting } from "./settings"
import { scratchDatabase } from "./test-db"
import { keepResult, readResult } from "./tool-results"
import {
  readOwnToolTiers,
  setOwnToolTier,
  setToolTier,
  toolTier,
} from "./tool-tiers"
import {
  ownerVault,
  resetPasswordWithRecoveryKey,
  rotateRecoveryKey,
  setupVault,
  unlockOwnerVault,
} from "./vault"
import {
  createTokenGroup,
  deleteTokenGroup,
  listTokenGroups,
} from "./token-groups"
import { tokenName } from "./token-names"
import { ensureSealed } from "./sealing/convert"
import { toolNamed, toolsWhere } from "./test-servers"
import { readDevice } from "./voice/device/server"
import { announce, signInPhone } from "./voice/fake-phone"
import { endKnockTrust, readKnock, trustKnocks } from "./voice/knock-trust"

// Export and restore against a scratch database: the file carries the
// vault's rows as they are, a restore puts them back whole, and every way a
// file can be wrong is refused with a reason. Every file costs a scrypt run
// to make and one to open, so the suites get more than the default 5 s.

let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
})

afterEach(async () => {
  await cleanup()
})

const PASSWORD = "correct horse battery staple"
const EXPORT_PASSWORD = "a long export password"

/** A vault with one of everything, and the facts a test checks afterwards. */
async function populate() {
  const { vaultId, dek, recoveryKey } = await setupVault({
    name: "Ada",
    password: PASSWORD,
  })
  const ctx = { vaultId, dek }
  const secret = await createSecret(ctx, { name: "api-key", value: "s3cret" })
  const spare = await createSecret(ctx, { name: "spare", value: "unused" })
  const server = await createServer(ctx, {
    name: "Upstream",
    url: "https://upstream.example/mcp",
    authType: "header",
    authHeaderName: "Authorization",
    authValueTemplate: "Bearer {{secret}}",
    authSecretId: secret.id,
  })
  await storeTools(ctx, server.id, [
    { name: "alpha", description: "First", inputSchema: { type: "object" } },
    { name: "beta", description: "Second", inputSchema: { type: "object" } },
  ])
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  })
  await createMemory(ctx, { path: "notes.md", text: "Remember this." })
  await setSetting(ctx, SETTING_PUBLIC_URL, "https://pcp.example")
  await setHostJson(DDNS_CONFIG_KEY, {
    provider: "duckdns",
    subdomain: "ada",
    token: "duck-token",
  })
  await setHostJson(DDNS_STATUS_KEY, { lastIp: "203.0.113.5" })
  await setHostJson(UPDATE_CONFIG_KEY, { check: false })
  await setHostJson(UPDATE_STATUS_KEY, {
    lastCheckedAt: "2026-01-01T00:00:00.000Z",
  })

  return {
    ctx,
    recoveryKey,
    secretId: secret.id,
    spareId: spare.id,
    serverId: server.id,
    token,
  }
}

/** The payload as the file holds it, for tests that bend it. */
async function openRaw(file: Buffer, password: string) {
  const envelope = JSON.parse(file.toString("utf8")) as {
    kdf: ScryptParams
    data: string
  }
  const key = await deriveKek(password, envelope.kdf)
  const packed = decrypt(key, Buffer.from(envelope.data, "base64"), EXPORT_AAD)

  return JSON.parse(gunzipSync(packed).toString("utf8")) as ExportPayloadJson
}

describe("the export file", { timeout: 60_000 }, () => {
  it("holds the rows as they are, under the export password, without sessions or Touch ID", async () => {
    const { ctx, token } = await populate()
    await createSession(ctx)
    await createDeviceKey(ctx)

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const text = file.toString("utf8")
    expect(text).not.toContain("s3cret")
    expect(text).not.toContain(token)

    const payload = await openRaw(file, EXPORT_PASSWORD)
    expect(payload.vault.name).toBe("Ada")
    expect(payload.publicUrl).toBe("https://pcp.example")
    expect(payload.tables.keyGrants.map((grant) => grant.kind).sort()).toEqual([
      "api_token",
      "password",
      "recovery",
    ])
    expect(payload.tables.secrets).toHaveLength(2)
    expect(payload.tables.tools).toHaveLength(2)
    expect(payload.tables.memories).toHaveLength(1)
    expect(payload.host.map((row) => row.key).sort()).toEqual(
      [DDNS_CONFIG_KEY, UPDATE_CONFIG_KEY].sort(),
    )
    // A machine's status never travels.
    expect(JSON.stringify(payload)).not.toContain("2026-01-01T00:00:00.000Z")
    // Ciphertext, not values: the secret is as unreadable here as on disk.
    expect(JSON.stringify(payload)).not.toContain("s3cret")
    expect(JSON.stringify(payload)).not.toContain("Remember this.")

    const { preview } = await readExport(file, EXPORT_PASSWORD)
    expect(preview.vaultName).toBe("Ada")
    expect(preview.counts).toMatchObject({
      servers: 1,
      endpoints: 0,
      tools: 2,
      secrets: 2,
      tokens: 1,
      memories: 1,
    })
    expect(preview.host).toEqual({
      ddns: true,
      ddnsName: "ada.duckdns.org",
      https: false,
      updateCheck: false,
    })
  })

  it("asks at least as much of the export password as of the owner's", async () => {
    const { ctx } = await populate()
    await expect(exportVault(ctx, "short")).rejects.toThrow(/at least/)
  })

  it("is named after the day", () => {
    expect(exportFileName(new Date("2026-10-04T23:59:00Z"))).toBe(
      "pcp-export-2026-10-04.pcpexport",
    )
  })
})

describe("restoring", { timeout: 60_000 }, () => {
  it("puts everything back, and the password, recovery key and tokens keep working", async () => {
    const { ctx, recoveryKey, secretId, spareId, token } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const before = await toolNamed(ctx, "alpha")

    // Changes after the export: gone once it is restored.
    await deleteSecret(ctx, spareId)
    const marker = await createSecret(ctx, { name: "marker", value: "later" })
    const session = await createSession(ctx)
    const deviceKey = await createDeviceKey(ctx)
    await setHostJson(DDNS_CONFIG_KEY, {
      provider: "duckdns",
      subdomain: "changed",
      token: "other",
    })
    await setHostJson(UPDATE_CONFIG_KEY, { check: true })

    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    const unlocked = await unlockOwnerVault(PASSWORD)
    expect(unlocked?.vaultId).toBe(ctx.vaultId)
    expect(await revealSecret(unlocked!, secretId)).toBe("s3cret")
    expect(await revealSecret(unlocked!, spareId)).toBe("unused")
    await expect(revealSecret(unlocked!, marker.id)).rejects.toThrow(
      /not found/,
    )
    expect((await resolveApiToken(token))?.tokenName).toBe("Claude")
    expect(await resolveSession(session.cookieValue)).toBeNull()
    expect(await unlockWithDeviceKey(deviceKey)).toBeNull()
    expect(await getSetting(unlocked!, SETTING_PUBLIC_URL)).toBe(
      "https://pcp.example",
    )
    expect(
      (await listMemories(unlocked!)).map((memory) => memory.text),
    ).toEqual(["Remember this."])
    // Timestamps are the file's, not the restore's.
    const after = await toolNamed(ctx, "alpha")
    expect(after?.updatedAt.toISOString()).toBe(before?.updatedAt.toISOString())
    expect(after?.id).toBe(before?.id)
    // Host settings stayed as they were: they were not asked for.
    expect(await getHostJson(DDNS_CONFIG_KEY)).toMatchObject({
      subdomain: "changed",
    })
    expect(await getHostJson(UPDATE_CONFIG_KEY)).toEqual({ check: true })

    // The recovery key, not changed since the export, still opens it.
    const recovered = await resetPasswordWithRecoveryKey(
      recoveryKey,
      "another good password",
    )
    expect(recovered.vaultId).toBe(ctx.vaultId)
  })

  it("brings a mail account back as it was, without the answers PCP kept for a day", async () => {
    const { ctx, secretId } = await populate()
    const imap = await createMailAccount(ctx, {
      protocol: "imap",
      name: "Post",
      url: "imaps://mail.example:993",
      smtpUrl: "smtps://mail.example:465",
      readOnly: false,
      authType: "basic",
      authUsername: "ada@example.com",
      authSecretId: secretId,
      mailFrom: "Ada <ada@example.com>",
      mailSaveSent: "never",
    })
    await db().mcpServer.update({
      where: { id: imap.id },
      data: { mailServerFilesSent: true },
    })
    const jmap = await createMailAccount(ctx, {
      protocol: "jmap",
      name: "Stalwart",
      url: "https://mail.example/.well-known/jmap",
      readOnly: true,
      authType: "basic",
      authUsername: "ada",
      authSecretId: secretId,
    })
    // What the session document said, as a check writes it.
    await writeServer(ctx, jmap.id, {
      mailApiUrl: "https://mail.example/jmap/",
      mailDownloadUrl:
        "https://mail.example/jmap/download/{accountId}/{blobId}/{name}",
      mailAccountId: "a1",
      mailSubmission: true,
    })
    const tokenId = (await db().apiToken.findFirstOrThrow()).id
    const kept = await keepResult(ctx, {
      tokenId,
      serverId: imap.id,
      toolName: "get_email",
      text: "a long body ".repeat(10_000),
      mediaType: "text/plain",
    })
    expect((await readResult(ctx, { tokenId, id: kept.id })).total).toBe(
      kept.length,
    )
    const mail = await db().mcpServer.findMany({
      where: { id: { in: [imap.id, jmap.id] } },
      orderBy: { id: "asc" },
    })

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const payload = await openRaw(file, EXPORT_PASSWORD)
    expect(payload.tables).not.toHaveProperty("toolResults")
    expect(JSON.stringify(payload)).not.toContain(kept.id)
    const { payload: read, preview } = await readExport(file, EXPORT_PASSWORD)
    expect(preview.counts).toMatchObject({
      servers: 1,
      endpoints: 0,
      mailAccounts: 2,
    })

    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(
      await db().mcpServer.findMany({
        where: { id: { in: [imap.id, jmap.id] } },
        orderBy: { id: "asc" },
      }),
    ).toEqual(mail)
    await expect(
      readResult(ctx, { tokenId, id: kept.id }),
    ).rejects.toMatchObject({ code: "not_found" })
  })

  it("carries the browser's sign-ins as they are, and restores a file from before the browser", async () => {
    const { ctx } = await populate()
    const state = JSON.stringify({
      cookies: [{ name: "sid", value: "very-secret-cookie" }],
      origins: [],
    })
    await db().browserProfile.create({
      data: {
        vaultId: ctx.vaultId,
        ciphertext: asBytes(
          encryptString(ctx.dek, state, `browser_profile:${ctx.vaultId}`),
        ),
        sites: 3,
        cookies: 1,
        size: state.length,
        savedAt: new Date("2026-10-05T12:00:00Z"),
      },
    })
    const before = await db().browserProfile.findUniqueOrThrow({
      where: { vaultId: ctx.vaultId },
    })

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const payload = await openRaw(file, EXPORT_PASSWORD)
    expect(payload.tables.browserProfiles).toHaveLength(1)
    expect(JSON.stringify(payload)).not.toContain("very-secret-cookie")
    const { payload: read, preview } = await readExport(file, EXPORT_PASSWORD)
    expect(preview.counts.browserSites).toBe(3)

    await db().browserProfile.delete({ where: { vaultId: ctx.vaultId } })
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const after = await db().browserProfile.findUniqueOrThrow({
      where: { vaultId: ctx.vaultId },
    })
    expect(after).toEqual(before)
    expect(
      decryptString(
        ctx.dek,
        Buffer.from(after.ciphertext),
        `browser_profile:${ctx.vaultId}`,
      ),
    ).toBe(state)

    // A file from before the browser has no such table, and restores
    // without sign-ins.
    const older = structuredClone(payload) as {
      tables: Record<string, unknown>
    }
    delete older.tables.browserProfiles
    const { payload: oldRead, preview: oldPreview } = await readExport(
      await encodeExport(older as ExportPayloadJson, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    expect(oldPreview.counts.browserSites).toBe(0)
    await restoreExport(
      oldRead,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().browserProfile.count()).toBe(0)
  })

  it("never carries the persistent profile or its sites, and a restore drops them (#205)", async () => {
    const { ctx } = await populate()
    await writePersistentSites(ctx, ["accounts.google.com"])
    await storePersistentArchive(ctx, {
      entries: [{ path: "Default/Cookies", data: Buffer.from("cookie-db") }],
      cookies: [],
      bytes: 9,
    })
    const row = await db().browserPersistentProfile.findUniqueOrThrow({
      where: { vaultId: ctx.vaultId },
    })

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const payload = await openRaw(file, EXPORT_PASSWORD)
    const text = JSON.stringify(payload)
    expect(Object.keys(payload.tables)).not.toContain(
      "browserPersistentProfiles",
    )
    expect(text).not.toContain("accounts.google.com")
    for (const sealed of [row.archive!, row.sites!]) {
      const bytes = Buffer.from(sealed)
      expect(text).not.toContain(bytes.toString("base64").slice(0, 40))
      expect(text).not.toContain(bytes.toString("hex").slice(0, 40))
    }

    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().browserPersistentProfile.count()).toBe(0)
  })

  it("restores a file from before mail accounts, with their columns empty", async () => {
    const { ctx, serverId } = await populate()
    const payload = await openRaw(
      await exportVault(ctx, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    const older = structuredClone(payload)
    for (const row of older.tables.servers as Record<string, unknown>[]) {
      asBeforeSealing(ctx, row)
      for (const column of [
        "authUsername",
        "mailApiUrl",
        "mailDownloadUrl",
        "mailAccountId",
        "mailSubmission",
        "smtpUrl",
        "mailFrom",
        "mailSaveSent",
        "mailServerFilesSent",
      ]) {
        delete row[column]
      }
    }

    const { payload: read } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(await getServer(ctx, serverId)).toMatchObject({
      kind: "mcp",
      authUsername: null,
      mailApiUrl: null,
      mailSubmission: false,
      smtpUrl: null,
      mailFrom: null,
      mailSaveSent: "auto",
      mailServerFilesSent: null,
    })
  })

  it("carries a server's version in a linked repository, and restores a file from before it as none", async () => {
    const { ctx, serverId } = await populate()
    await db().mcpServer.update({
      where: { id: serverId },
      data: { syncVersion: 4 },
    })
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await db().mcpServer.update({
      where: { id: serverId },
      data: { syncVersion: 9 },
    })
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(
      await db().mcpServer.findUniqueOrThrow({ where: { id: serverId } }),
    ).toMatchObject({ syncVersion: 4 })

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const row of older.tables.servers as Record<string, unknown>[]) {
      delete row.syncVersion
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(
      await db().mcpServer.findUniqueOrThrow({ where: { id: serverId } }),
    ).toMatchObject({ syncVersion: null })
  })

  it("restores a file that still has a token's memory migration switch", async () => {
    const { ctx, token } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const row of older.tables.apiTokens as Record<string, unknown>[]) {
      expect(row).not.toHaveProperty("memoryMigration")
      row.memoryMigration = true
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await resolveApiToken(token)).not.toBeNull()
  })

  it("carries a token's Search the web, ignores the boxes it once held, and restores a file from before them as none", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    await db().apiToken.update({
      where: { id: tokenId },
      data: { builtinTools: '["web_search","move"]' },
    })
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    await db().apiToken.update({
      where: { id: tokenId },
      data: { builtinTools: "[]" },
    })
    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    // "move" was a box for programs once (#164): kept in the row, read as
    // nothing.
    expect((await resolveApiToken(token))!.builtinTools).toEqual(["web_search"])

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const row of older.tables.apiTokens as Record<string, unknown>[]) {
      delete row.builtinTools
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect((await resolveApiToken(token))!.builtinTools).toEqual([])
  })

  it("carries what a waiting request is about, and restores a file from before it as nothing", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    const scope = { ctx, tokenId }
    const outcome = await runMemoryCommand(scope, {
      command: "str_replace",
      path: "/memories/shared/notes.md",
      old_str: "this",
      new_str: "that",
    })
    if (!("ask" in outcome)) {
      throw new Error("expected a request")
    }
    await withPermission(
      { ...scope, publicUrl: "https://pcp.example" },
      outcome.ask,
    )
    const [row] = await db().permissionRequest.findMany()
    expect(row?.targetKey).toMatch(/^[0-9a-f]{64}$/)
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const [memory] = await listMemories(ctx)
    expect(
      (
        await openRequestFor(
          ctx,
          tokenId,
          "memory_change",
          `memory:${memory!.id}`,
        )
      )?.id,
    ).toBe(row!.id)

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const request of older.tables.permissionRequests as Record<
      string,
      unknown
    >[]) {
      delete request.targetKey
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect((await db().permissionRequest.findFirst())?.targetKey).toBeNull()
  })

  it("carries a call's answer kept for an identical call, and restores a file from before it as none", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    const outcome = await runMemoryCommand(
      { ctx, tokenId },
      {
        command: "str_replace",
        path: "/memories/shared/notes.md",
        old_str: "this",
        new_str: "that",
      },
    )
    if (!("ask" in outcome)) {
      throw new Error("expected a request")
    }
    await withPermission(
      { ctx, tokenId, publicUrl: "https://pcp.example" },
      outcome.ask,
    )
    const [row] = await db().permissionRequest.findMany()
    const reuseUntil = new Date(Date.now() + 60_000)
    const json = encryptString(
      ctx.dek,
      JSON.stringify({ ok: true, value: 1 }),
      `permission_request:${row!.id}:result_json`,
    )
    await db().permissionRequest.update({
      where: { id: row!.id },
      data: { reuseUntil, resultJsonCiphertext: asBytes(json) },
    })
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const restored = await db().permissionRequest.findFirstOrThrow()
    expect(restored.reuseUntil).toEqual(reuseUntil)
    expect(
      Buffer.from(restored.resultJsonCiphertext!).equals(Buffer.from(json)),
    ).toBe(true)

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const request of older.tables.permissionRequests as Record<
      string,
      unknown
    >[]) {
      delete request.reuseUntil
      delete request.resultJsonCiphertext
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().permissionRequest.findFirstOrThrow()).toMatchObject({
      reuseUntil: null,
      resultJsonCiphertext: null,
    })
  })

  it("restores a request that ran as the file was made as ended, not running", async () => {
    const { ctx } = await populate()
    const { id: tokenId } = await db().apiToken.findFirstOrThrow()
    await db().permissionRequest.create({
      data: {
        id: "ran",
        vaultId: ctx.vaultId,
        tokenId,
        kind: "call",
        toolName: "alpha",
        argsCiphertext: asBytes(
          encryptString(ctx.dek, "{}", "permission_request:ran"),
        ),
        argsHash: "h1:ran",
        status: "running",
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    const { payload } = await readExport(
      await exportVault(ctx, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(
      await db().permissionRequest.findUniqueOrThrow({ where: { id: "ran" } }),
    ).toMatchObject({ status: "failed", resultCiphertext: null })
  })

  it("carries what a tool declares it answers and its icons, and restores a file from before them as none", async () => {
    const { ctx, serverId } = await populate()
    const outputSchema = {
      type: "object",
      properties: { total: { type: "integer" } },
    }
    const icons = [{ src: "https://upstream.example/alpha.png" }]
    await storeTools(ctx, serverId, [
      {
        name: "alpha",
        description: "First",
        inputSchema: { type: "object" },
        outputSchema,
        icons,
      },
    ])
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const tool = await toolNamed(ctx, "alpha")
    expect(JSON.parse(tool.outputSchema!)).toEqual(outputSchema)
    expect(JSON.parse(tool.icons!)).toEqual(icons)

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const row of older.tables.tools as Record<string, unknown>[]) {
      unsealed(ctx, row, [TOOL_ABOUT, TOOL_SCHEMA, TOOL_OVERRIDE] as never)
      delete row.outputSchema
      delete row.icons
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await toolNamed(ctx, "alpha")).toMatchObject({
      outputSchema: null,
      icons: null,
    })
  })

  it("carries definitions and the owner's notes, and gives each server of a file from before them a definition of its own", async () => {
    const { ctx, serverId } = await populate()
    const { id: cloneId } = await cloneServer(ctx, serverId, {
      name: "Upstream staging",
      url: "https://staging.upstream.example/mcp",
      authType: "none",
      note: "staging copy",
    })
    const skill = await createSkill(ctx, {
      name: "deploy",
      description: "Deploy.",
      body: "Steps.",
      tools: [],
    })
    await setPersonalNote(ctx, "skill", skill.id, "weekdays only")
    const shared = (
      await db().mcpServer.findUniqueOrThrow({ where: { id: serverId } })
    ).definitionId
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const clone = await db().mcpServer.findUniqueOrThrow({
      where: { id: cloneId },
    })
    expect(clone.definitionId).toBe(shared)
    expect(readServerNote(ctx, clone)).toBe("staging copy")
    expect((await listSkills(ctx))[0]!.note).toBe("weekdays only")
    expect(await db().serverDefinition.count()).toBe(1)

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    delete (older.tables as Record<string, unknown>).serverDefinitions
    for (const row of older.tables.servers as Record<string, unknown>[]) {
      delete row.definitionId
      delete row.personalNote
      asBeforeSealing(ctx, row)
    }
    for (const row of older.tables.skills as Record<string, unknown>[]) {
      delete row.personalNote
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const servers = (await db().mcpServer.findMany())
      .map((row) => openServer(ctx, row))
      .sort(byServerName)
    expect(servers.map((row) => row.definitionId)).toEqual([serverId, cloneId])
    expect(
      (await db().serverDefinition.findMany())
        .map((row) => openDefinition(ctx, row))
        .sort(byServerName)
        .map((row) => [row.id, row.slug, row.kind]),
    ).toEqual([
      [serverId, "upstream", "mcp"],
      [cloneId, "upstream-staging", "mcp"],
    ])
    expect(servers.every((row) => row.personalNote === null)).toBe(true)
    // The short names of the file, in plain text, are found and then
    // sealed by the vault's next requests (#96).
    expect((await getServerBySlug(ctx, "upstream-staging"))?.id).toBe(cloneId)
    expect(await ensureSealed(ctx)).toBe(true)
    expect(
      await db().$queryRawUnsafe(`SELECT DISTINCT "slug" FROM "mcp_server"`),
    ).toEqual([{ slug: "" }])
    expect((await getServerBySlug(ctx, "upstream-staging"))?.id).toBe(cloneId)
  })

  it("carries a token's instructions as they are, and restores a file from before them as not set yet", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    await saveTokenInstructions(ctx, tokenId, "- Answer in French.")
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const payload = await openRaw(file, EXPORT_PASSWORD)
    const [row] = payload.tables.apiTokens as Array<Record<string, unknown>>
    // Ciphertext in the file, never the text.
    expect(JSON.stringify(payload)).not.toContain("Answer in French")
    expect(row).toMatchObject({ instructionsBase: currentTemplate().version })

    await saveTokenInstructions(ctx, tokenId, "- Changed since.")
    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect((await resolveApiToken(token))!.instructions).toBe(
      "- Answer in French.",
    )

    const older = structuredClone(payload)
    for (const token of older.tables.apiTokens as Record<string, unknown>[]) {
      delete token.instructions
      delete token.instructionsBase
    }
    const { payload: readOlder } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      readOlder,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect((await resolveApiToken(token))!.instructions).toBeNull()
    expect(await getTokenInstructions(ctx, tokenId)).toMatchObject({
      saved: false,
      base: null,
    })
  })

  it("never brings back a phone whose knocks were trusted", async () => {
    const { ctx } = await populate()
    const phone = await signInPhone(ctx)
    await trustKnocks(ctx, phone.tokenId, { publicKey: "key" })
    expect((await readKnock(ctx, phone.tokenId))?.state).toBe("on")
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    await endKnockTrust(ctx, phone.tokenId)

    await restoreExport(
      (await readExport(file, EXPORT_PASSWORD)).payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await readKnock(ctx, phone.tokenId)).toEqual({
      state: "ask",
      publicKey: null,
    })
  })

  it("carries the owner's phone, never one revoked since, and restores a file from before phones", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    const phone = await signInPhone(ctx, { keys: true })
    const { server } = await announce(phone)
    const flags = async (id: string) =>
      db().apiToken.findUniqueOrThrow({
        where: { id },
        select: { voiceDevice: true, voiceKeys: true, deviceServerId: true },
      })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const restore = async (from: Buffer) =>
      restoreExport(
        (await readExport(from, EXPORT_PASSWORD)).payload,
        { into: "vault", ctx },
        { restoreHostSettings: false },
      )

    await setVoiceKeys(ctx, phone.tokenId, false)
    await restore(file)
    expect(await flags(phone.tokenId)).toEqual({
      voiceDevice: true,
      voiceKeys: true,
      deviceServerId: server.id,
    })
    expect(await readDevice(ctx, server.id)).toMatchObject({
      tokenId: phone.tokenId,
      model: "iPhone 17 Pro",
    })

    // Revoked since: neither the token nor its tools come back.
    await revokeApiToken(ctx, phone.tokenId)
    await restore(file)
    expect(await flags(phone.tokenId)).toMatchObject({ deviceServerId: null })
    expect(await db().mcpServer.count({ where: { kind: "device" } })).toBe(0)

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const row of older.tables.apiTokens as Record<string, unknown>[]) {
      delete row.voiceDevice
      delete row.voiceKeys
      delete row.deviceServerId
    }
    await restore(await encodeExport(older, EXPORT_PASSWORD))
    expect(await flags(tokenId)).toEqual({
      voiceDevice: false,
      voiceKeys: false,
      deviceServerId: null,
    })

    const dangling = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const row of dangling.tables.apiTokens as Record<string, unknown>[]) {
      if (row.voiceDevice) row.deviceServerId = "nowhere"
    }
    await expect(
      readExport(
        await encodeExport(dangling, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/not consistent.*phone's server/)
  })

  it("carries groups of tokens and what a member has of its own, and restores a file from before them", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    const group = await createTokenGroup(ctx, {
      name: "Chats",
      baseId: tokenId,
    })
    const groupOwn = JSON.stringify({
      switches: { runCode: true },
      servers: { ids: {} },
      skills: { ids: {} },
    })
    await db().apiToken.update({ where: { id: tokenId }, data: { groupOwn } })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const restore = async (from: Buffer) =>
      restoreExport(
        (await readExport(from, EXPORT_PASSWORD)).payload,
        { into: "vault", ctx },
        { restoreHostSettings: false },
      )
    const row = () =>
      db().apiToken.findUniqueOrThrow({
        where: { id: tokenId },
        select: { groupId: true, groupOwn: true },
      })

    // The preview lists tokens: a group is none. Deleted since, it is back,
    // for it held no key that a restore would bring back to life.
    const { preview } = await readExport(file, EXPORT_PASSWORD)
    expect(preview.tokens).toHaveLength(1)
    await deleteTokenGroup(ctx, group.id)
    await restore(file)
    expect(await row()).toEqual({ groupId: group.id, groupOwn })
    expect((await listTokenGroups(ctx))[0]).toMatchObject({
      id: group.id,
      name: "Chats",
      members: [{ id: tokenId }],
    })

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    older.tables.apiTokens = older.tables.apiTokens.filter(
      (each) => each.id === tokenId,
    )
    for (const each of older.tables.apiTokens as Record<string, unknown>[]) {
      delete each.isGroup
      delete each.groupId
      delete each.groupOwn
    }
    await restore(await encodeExport(older, EXPORT_PASSWORD))
    expect(await row()).toEqual({ groupId: null, groupOwn: null })

    // A token is no group, so nothing can be made to follow one.
    const wrong = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    for (const each of wrong.tables.apiTokens as Record<string, unknown>[]) {
      if (each.id === tokenId) each.groupId = tokenId
    }
    await expect(
      readExport(await encodeExport(wrong, EXPORT_PASSWORD), EXPORT_PASSWORD),
    ).rejects.toThrow(/not consistent.*token's group/)
  })

  it("carries a wrapper and what it was approved as, and restores a file from before wrappers", async () => {
    const { ctx, serverId } = await populate()
    const { id: wrapperId } = await saveWrapperByOwner(ctx, null, {
      name: "Simpler",
      tools: [
        {
          name: "first",
          description: "The first tool, simpler.",
          inputSchema: { type: "object" },
          program: "return 1",
          calls: [
            `${openServer(ctx, await db().mcpServer.findUniqueOrThrow({ where: { id: serverId } })).slug}/${(await toolsWhere(ctx, { serverId }))[0]!.name}`,
          ],
        },
      ],
    })
    const before = await db().wrapperSpec.findUniqueOrThrow({
      where: { serverId: wrapperId },
    })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload: read, preview } = await readExport(file, EXPORT_PASSWORD)
    expect(preview.counts.wrappers).toBe(1)

    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(
      await db().wrapperSpec.findUniqueOrThrow({
        where: { serverId: wrapperId },
      }),
    ).toEqual(before)

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    delete (older.tables as Record<string, unknown>).wrapperSpecs
    older.tables.servers = older.tables.servers.filter(
      (row) => row.id !== wrapperId,
    )
    older.tables.tools = older.tables.tools.filter(
      (row) => row.serverId !== wrapperId,
    )
    for (const token of older.tables.apiTokens as Record<string, unknown>[]) {
      delete token.manageWrappers
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(await db().wrapperSpec.count()).toBe(0)
    expect(await db().apiToken.findFirstOrThrow()).toMatchObject({
      manageWrappers: false,
    })
  })

  it("carries the owner's tiers, and restores a file from before tiers", async () => {
    const { ctx, serverId } = await populate()
    await setToolTier(ctx, serverId, "alpha", "read")
    await setOwnToolTier(ctx, "memory", "write")
    const before = await db().toolTier.findMany()
    expect(before).toHaveLength(1)

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().toolTier.findMany()).toEqual(before)
    expect(await toolTier(ctx, serverId, "alpha")).toBe("read")
    expect(await readOwnToolTiers(ctx)).toEqual({ memory: "write" })

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    delete (older.tables as Record<string, unknown>).toolTiers
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().toolTier.count()).toBe(0)
    expect(await toolTier(ctx, serverId, "alpha")).toBe("destructive")
  })

  it("carries the owner's instructions to their AI agent, and restores a file from before them as none (#252)", async () => {
    const { ctx, serverId } = await populate()
    await writeToolInstructions(ctx, serverId, "alpha", "Fine for tests.")
    const before = await db().agentToolRule.findMany()
    expect(before).toHaveLength(1)

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().agentToolRule.findMany()).toEqual(before)
    expect(await readToolInstructions(ctx, serverId, "alpha")).toBe(
      "Fine for tests.",
    )

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    delete (older.tables as Record<string, unknown>).agentToolRules
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().agentToolRule.count()).toBe(0)
    expect(await readToolInstructions(ctx, serverId, "alpha")).toBeNull()
  })

  it("carries plain voice chats and their gateways, and restores a file from before them as none", async () => {
    const { ctx } = await populate()
    const { id: secretId } = await createSecret(ctx, {
      name: "Chat key",
      value: "sk-chat-0123456789",
    })
    const gateway = await addChatGateway(ctx, { kind: "orq", secretId })
    const voiceId = newVoiceId()
    const record: ChatRecord = {
      gateway: gateway.id,
      model: "small-1",
      prompt: "You are Bo.",
      firstLine: false,
      lang: "en",
      taken: [["t1", 1]],
      due: null,
      entries: [{ by: "owner", id: "t1", n: 1, text: "My cat is Mia." }],
    }
    const chatId = chatIdOf(ctx, voiceId, null)
    await addChat(ctx, voiceId, chatId, record)
    const before = await db().voiceChat.findMany()

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().voiceChat.findMany()).toEqual(before)
    expect(await readChatGateways(ctx)).toEqual([gateway])
    expect((await readChat(ctx, voiceId, chatId))?.record).toEqual(record)

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    delete (older.tables as Record<string, unknown>).voiceChats
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().voiceChat.count()).toBe(0)
  })

  it("carries a store's key and index but never its files, and restores a file from before stores", async () => {
    const { ctx } = await populate()
    const own = await ensureOwnStore(ctx)
    const loaded = await loadStorageRoot(ctx, own)
    const folder = await openEncryptedFolder(
      ctx,
      {
        serverId: own,
        storeKey: storeKeyOf(ctx, loaded),
        rootReal: await storePath(loaded),
        umask: 0o077,
      },
      localFs(),
    )
    await folder.makeFolder("tax", { parents: false })
    await folder.save("tax/return.pdf", Buffer.from("%PDF"), {
      overwrite: false,
    })
    // Saved from a part keep named: its mark goes with the index (#158).
    await folder.save("tax/token.txt", Buffer.from("tok_8f3KdPq2ZxW91mLr"), {
      overwrite: false,
      passOnly: true,
    })
    const entries = await db().storageEntry.findMany({ orderBy: { id: "asc" } })
    const root = await db().storageRoot.findUniqueOrThrow({
      where: { serverId: own },
    })
    expect(entries).toHaveLength(3)
    expect(entries.filter((entry) => entry.passOnly)).toHaveLength(1)

    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const raw = await openRaw(file, EXPORT_PASSWORD)
    expect(JSON.stringify(raw)).not.toContain("%PDF")

    const { payload: read } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(
      await db().storageEntry.findMany({ orderBy: { id: "asc" } }),
    ).toEqual(entries)
    expect(
      await db().storageRoot.findUniqueOrThrow({ where: { serverId: own } }),
    ).toEqual(root)
    // The objects stayed in the data folder: the file reads as it did.
    const again = await openEncryptedFolder(
      ctx,
      {
        serverId: own,
        storeKey: storeKeyOf(ctx, await loadStorageRoot(ctx, own)),
        rootReal: await storePath(loaded),
        umask: 0o077,
      },
      localFs(),
    )
    expect((await again.read("tax/return.pdf", 100)).bytes.toString()).toBe(
      "%PDF",
    )

    // A file from before #158 names no mark: none of its files has one.
    const unmarked = structuredClone(raw)
    for (const row of (unmarked.tables as { storageEntries: object[] })
      .storageEntries as Array<Record<string, unknown>>) {
      delete row.passOnly
    }
    const { payload: before158 } = await readExport(
      await encodeExport(unmarked, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    expect(before158.tables.storageEntries).toHaveLength(3)
    expect(
      before158.tables.storageEntries.every((row) => row.passOnly === false),
    ).toBe(true)

    const older = structuredClone(raw)
    delete (older.tables as Record<string, unknown>).storageEntries
    for (const row of (older.tables as { storageRoots: object[] })
      .storageRoots as Array<Record<string, unknown>>) {
      delete row.backend
      delete row.mode
      delete row.storeKey
      delete row.converting
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    expect(old.tables.storageEntries).toEqual([])
    expect(old.tables.storageRoots[0]).toMatchObject({
      backend: "sftp",
      mode: "plain",
      storeKey: null,
      converting: "",
    })
  })

  it("carries exits and their levels, and restores a file from before exits", async () => {
    const { ctx } = await populate()
    const { id: sshId } = await createSshServer(ctx, {
      name: "VPS",
      host: "vps.example",
      username: "deploy",
    })
    const { id: exitId } = await createSshExit(ctx, {
      serverId: sshId,
      name: "us-vps",
      label: "US — home VPS",
    })
    await writeExitAccess(ctx.vaultId, null, exitId, "ask")
    const before = await db().exit.findUniqueOrThrow({ where: { id: exitId } })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload: read } = await readExport(file, EXPORT_PASSWORD)

    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(
      await db().exit.findUniqueOrThrow({ where: { id: exitId } }),
    ).toEqual(before)
    expect(
      await db().webFetchRule.findFirstOrThrow({
        where: { kind: "exit", key: exitId },
      }),
    ).toMatchObject({ scope: "all", access: "ask" })

    const older = structuredClone(await openRaw(file, EXPORT_PASSWORD))
    delete (older.tables as Record<string, unknown>).exits
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(await db().exit.count()).toBe(0)
  })

  it("carries linked repositories and their items, and restores a file from before them", async () => {
    const { ctx, secretId } = await populate()
    const { id: skillId } = await createSkill(ctx, {
      name: "release-notes",
      description: "Write release notes.",
      body: "List the changes.",
      tools: [],
    })
    await addLinkedRepo(ctx, { skillId, secretId })
    const repos = await listRepos(ctx)
    const items = await listRepoItems(ctx)
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const raw = await openRaw(file, EXPORT_PASSWORD)
    // Ciphertext in the file: which repository is not readable from it.
    expect(JSON.stringify(raw.tables.repos)).not.toContain("shared")
    expect(raw.tables.repoItems).toHaveLength(1)

    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await listRepos(ctx)).toEqual(repos)
    expect(await listRepoItems(ctx)).toEqual(items)

    const older = structuredClone(raw)
    delete (older.tables as Record<string, unknown>).repos
    delete (older.tables as Record<string, unknown>).repoItems
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().repo.count()).toBe(0)
    expect(await db().repoItem.count()).toBe(0)

    // A linked item that names no item is refused.
    const broken = structuredClone(raw)
    broken.tables.repoItems![0]!.skillId = null
    await expect(
      readExport(await encodeExport(broken, EXPORT_PASSWORD), EXPORT_PASSWORD),
    ).rejects.toThrow(/names no item/)
  })

  it("carries what is kept out of a repository and whether it is private, and restores a file from before them", async () => {
    const { ctx, secretId } = await populate()
    const { id: skillId } = await createSkill(ctx, {
      name: "release-notes",
      description: "Write release notes.",
      body: "List the changes.",
      tools: [],
    })
    const { id: other } = await createSkill(ctx, {
      name: "private-notes",
      description: "Mine alone.",
      body: "Keep them.",
      tools: [],
    })
    const { repoId } = await addLinkedRepo(ctx, { skillId, secretId })
    await db().repo.update({ where: { id: repoId }, data: { private: true } })
    await setExcluded(ctx, repoId, { kind: "skill", id: other }, true)
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const raw = await openRaw(file, EXPORT_PASSWORD)
    expect(raw.tables.repoExclusions).toHaveLength(1)

    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await listExclusions(ctx, repoId)).toEqual(
      new Set([`skill:${other}`]),
    )
    expect((await getRepo(ctx, repoId)).visibility).toBe("private")

    // A file from before them: nothing kept out, visibility not asked yet.
    const older = structuredClone(raw)
    delete (older.tables as Record<string, unknown>).repoExclusions
    for (const repo of older.tables.repos ?? []) {
      delete (repo as Record<string, unknown>).private
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().repoExclusion.count()).toBe(0)
    expect((await getRepo(ctx, repoId)).visibility).toBe("unknown")

    // One that names no item, or two, is refused.
    const broken = structuredClone(raw)
    broken.tables.repoExclusions![0]!.skillId = null
    await expect(
      readExport(await encodeExport(broken, EXPORT_PASSWORD), EXPORT_PASSWORD),
    ).rejects.toThrow(/excluded item names no item/)
  })

  it("carries the sites a secret is typed at, never a token's allowance there, and restores a file from before them", async () => {
    const { ctx, secretId, token } = await populate()
    const tokenId = (await resolveApiToken(token))!.tokenId
    await bindOrigin(ctx, secretId, "https://shop.example")
    await bindOrigin(ctx, secretId, "https://waternet.nl", { subdomains: true })
    await grantSecretUse(ctx, {
      tokenId,
      secretId,
      origin: "https://shop.example",
      level: "always",
    })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const raw = await openRaw(file, EXPORT_PASSWORD)
    // Each site as its keyed hash, the site itself sealed beside it.
    expect(raw.tables.secretBrowserOrigins).toHaveLength(2)
    expect(JSON.stringify(raw)).not.toContain("shop.example")
    expect(JSON.stringify(raw)).not.toContain("waternet.nl")
    expect(JSON.stringify(raw)).not.toContain("api_token_secret_allowance")

    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await listBrowserOrigins(ctx)).toEqual(
      new Map([
        [
          secretId,
          [
            { origin: "https://shop.example", subdomains: false },
            { origin: "https://waternet.nl", subdomains: true },
          ],
        ],
      ]),
    )
    expect(await db().apiTokenSecretAllowance.count()).toBe(0)

    // A file from before subdomains: each site its own host only.
    const flagless = structuredClone(raw)
    for (const site of flagless.tables.secretBrowserOrigins ?? []) {
      delete (site as Record<string, unknown>).includeSubdomains
    }
    await restoreExport(
      (
        await readExport(
          await encodeExport(flagless, EXPORT_PASSWORD),
          EXPORT_PASSWORD,
        )
      ).payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(
      (await listBrowserOrigins(ctx))
        .get(secretId)
        ?.map((site) => site.subdomains),
    ).toEqual([false, false])

    const older = structuredClone(raw)
    delete (older.tables as Record<string, unknown>).secretBrowserOrigins
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await db().secretBrowserOrigin.count()).toBe(0)

    // A site of a secret the file does not hold is refused.
    const broken = structuredClone(raw)
    broken.tables.secretBrowserOrigins![0]!.secretId = "missing"
    await expect(
      readExport(await encodeExport(broken, EXPORT_PASSWORD), EXPORT_PASSWORD),
    ).rejects.toThrow(/a secret's site is missing/)
  })

  it("carries a secret's login name, note and one-time codes, and restores a file from before them as none", async () => {
    const { ctx } = await populate()
    const shop = await createSecret(ctx, {
      name: "A shop password",
      value: "hunter2",
      loginName: "ada@example.com",
      note: "The family account",
    })
    // The companion comes after the secret that names it, in the file as in
    // the vault: the restore writes both before pointing one at the other.
    // A tick between the two, so they are not made in the same millisecond.
    await new Promise((resolve) => setTimeout(resolve, 5))
    const codes = await createSecret(ctx, {
      name: "Shop code",
      value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      kind: "totp",
    })
    await updateSecret(ctx, shop.id, { totpCompanionId: codes.id })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const raw = await openRaw(file, EXPORT_PASSWORD)
    const order = raw.tables.secrets.map((secret) => secret.id)
    expect(order.indexOf(shop.id)).toBeLessThan(order.indexOf(codes.id))
    // Encrypted in the file as in the vault.
    expect(JSON.stringify(raw)).not.toContain("ada@example.com")
    expect(JSON.stringify(raw)).not.toContain("family account")

    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    const restored = (await listSecrets(ctx)).find(
      (secret) => secret.id === shop.id,
    )
    expect(restored).toMatchObject({
      loginName: "ada@example.com",
      note: "The family account",
      totpCompanion: { id: codes.id, name: "Shop code" },
    })

    const older = structuredClone(raw)
    for (const row of older.tables.secrets as Array<Record<string, unknown>>) {
      delete row.loginName
      delete row.note
      delete row.totpCompanionId
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(
      (await listSecrets(ctx)).find((secret) => secret.id === shop.id),
    ).toMatchObject({ loginName: null, note: null, totpCompanion: null })

    // A companion the file does not hold is refused.
    const broken = structuredClone(raw)
    const row = (
      broken.tables.secrets as Array<{ id: string; totpCompanionId: string }>
    ).find((secret) => secret.id === shop.id)!
    row.totpCompanionId = "missing"
    await expect(
      readExport(await encodeExport(broken, EXPORT_PASSWORD), EXPORT_PASSWORD),
    ).rejects.toThrow(/a secret's one-time codes is missing/)
  })

  it("carries skills and which tokens see them, and restores a file from before skills", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    const { id: skillId } = await createSkill(ctx, {
      name: "release-notes",
      description: "Write release notes from merged pull requests.",
      body: "1. List the merged pull requests.\n2. Group them.",
      tools: ["upstream/alpha"],
      files: [{ path: "template.md", text: "## Changes" }],
    })
    await createSkill(ctx, {
      name: "other",
      description: "Another one.",
      body: "Do the other thing.",
      tools: [],
    })
    await setTokenSkills(ctx, tokenId, { all: false, skillIds: [skillId] })
    const before = await listSkills(ctx)
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const payload = await openRaw(file, EXPORT_PASSWORD)
    // Ciphertext in the file, never the text.
    expect(JSON.stringify(payload)).not.toContain("merged pull requests")
    const { payload: read, preview } = await readExport(file, EXPORT_PASSWORD)
    expect(preview.counts.skills).toBe(2)

    await deleteSkill(ctx, skillId)
    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await listSkills(ctx)).toEqual(before)
    expect((await resolveApiToken(token))!.skillIds).toEqual([skillId])

    const older = structuredClone(payload)
    delete (older.tables as Record<string, unknown>).skills
    delete (older.tables as Record<string, unknown>).apiTokenSkills
    for (const row of older.tables.apiTokens as Record<string, unknown>[]) {
      delete row.allSkills
    }
    const { payload: old, preview: oldPreview } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    expect(oldPreview.counts.skills).toBe(0)
    await restoreExport(
      old,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(await db().skill.count()).toBe(0)
    expect(await db().apiTokenSkill.count()).toBe(0)
    // Every token of an older file sees every skill, as before skills.
    expect((await resolveApiToken(token))!.skillIds).toBeNull()
  })

  it("carries a token's own skills with their token, and reads an older file's as shared", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    await runSkillCommand(
      { ctx, tokenId, skillIds: null },
      {
        command: "create",
        path: "/skills/mine/diary/SKILL.md",
        file_text: "---\nname: diary\ndescription: Keep a diary.\n---\nWrite.",
      },
    )
    const before = await listSkills(ctx)
    expect(before[0]).toMatchObject({ visibility: "private", tokenId })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload: read } = await readExport(file, EXPORT_PASSWORD)

    await restoreExport(
      read,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect(await listSkills(ctx)).toEqual(before)

    const raw = await openRaw(file, EXPORT_PASSWORD)
    const older = structuredClone(raw)
    for (const row of older.tables.skills as Record<string, unknown>[]) {
      delete row.visibility
      delete row.tokenId
    }
    const { payload: old } = await readExport(
      await encodeExport(older, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    expect(old.tables.skills[0]).toMatchObject({
      visibility: "shared",
      tokenId: null,
    })

    const broken = structuredClone(raw)
    ;(broken.tables.skills as Record<string, unknown>[])[0]!.tokenId = "gone"
    await expect(
      readExport(await encodeExport(broken, EXPORT_PASSWORD), EXPORT_PASSWORD),
    ).rejects.toThrow("a token is missing")
  })

  it("carries what a group keeps with its group, and refuses one no group keeps", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    const { id: groupId } = await createTokenGroup(ctx, {
      name: "Chats",
      baseId: tokenId,
    })
    await runMemoryCommand(
      { ctx, tokenId },
      { command: "create", path: "/memories/@group/a.md", file_text: "Hi." },
    )
    await runSkillCommand(
      { ctx, tokenId, skillIds: null },
      {
        command: "create",
        path: "/skills/@group/diary/SKILL.md",
        file_text: "---\nname: diary\ndescription: Keep a diary.\n---\nWrite.",
      },
    )
    const before = [await listMemories(ctx), await listSkills(ctx)]
    expect(before[1]![0]).toMatchObject({ visibility: "group", groupId })
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )
    expect([await listMemories(ctx), await listSkills(ctx)]).toEqual(before)

    for (const [groupIdNow, visibility] of [
      [tokenId, "group"],
      [groupId, "shared"],
    ]) {
      const broken = await openRaw(file, EXPORT_PASSWORD)
      Object.assign((broken.tables.skills as Record<string, unknown>[])[0]!, {
        groupId: groupIdNow,
        visibility,
      })
      await expect(
        readExport(
          await encodeExport(broken, EXPORT_PASSWORD),
          EXPORT_PASSWORD,
        ),
      ).rejects.toThrow(/group/)
    }
  })

  it("refuses a file whose token sees a skill it does not carry", async () => {
    const { ctx, token } = await populate()
    const { tokenId } = (await resolveApiToken(token))!
    const payload = await openRaw(
      await exportVault(ctx, EXPORT_PASSWORD),
      EXPORT_PASSWORD,
    )
    ;(payload.tables as Record<string, unknown>).apiTokenSkills = [
      { tokenId, skillId: "gone" },
    ]

    await expect(
      readExport(await encodeExport(payload, EXPORT_PASSWORD), EXPORT_PASSWORD),
    ).rejects.toThrow("a skill is missing")
  })

  it("replaces the host's network settings only when asked, and drops their status", async () => {
    const { ctx } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    await setHostJson(DDNS_CONFIG_KEY, null)
    await setHostJson(DDNS_STATUS_KEY, { lastIp: "198.51.100.9" })
    await setHostJson(UPDATE_CONFIG_KEY, { check: true })
    await setHostJson(UPDATE_STATUS_KEY, {
      lastCheckedAt: "2026-02-02T00:00:00.000Z",
    })

    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: true },
    )

    expect(await getHostJson(DDNS_CONFIG_KEY)).toMatchObject({
      subdomain: "ada",
    })
    expect(await getHostJson(DDNS_STATUS_KEY)).toBeNull()
    // The owner's choice comes back; what GitHub said here stays.
    expect(await getHostJson(UPDATE_CONFIG_KEY)).toEqual({ check: false })
    expect(await getHostJson(UPDATE_STATUS_KEY)).toEqual({
      lastCheckedAt: "2026-02-02T00:00:00.000Z",
    })
  })

  it("keeps a token revoked that was revoked or deleted after the export", async () => {
    const { ctx, token } = await populate()
    const before = await createApiToken(ctx, {
      name: "Revoked before",
      allowAllServers: true,
    })
    await revokeApiToken(ctx, before.id)
    const revoked = await createApiToken(ctx, {
      name: "Revoked since",
      allowAllServers: true,
    })
    const deleted = await createApiToken(ctx, {
      name: "Deleted since",
      allowAllServers: true,
    })
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    await revokeApiToken(ctx, revoked.id)
    const revokedAt = (
      await db().apiToken.findUniqueOrThrow({ where: { id: revoked.id } })
    ).revokedAt
    await deleteApiToken(ctx, deleted.id)
    const later = await createApiToken(ctx, {
      name: "Made since",
      allowAllServers: true,
    })

    const target = { into: "vault", ctx } as const
    const { payload, preview } = await readExport(
      file,
      EXPORT_PASSWORD,
      target,
      // The names are sealed in the file: shown with its vault's password.
      { vaultPassword: PASSWORD },
    )
    expect(
      Object.fromEntries(preview.tokens.map((t) => [t.name, t.status])),
    ).toEqual({
      Claude: "works",
      "Revoked before": "revoked",
      "Revoked since": "revoked_here",
      "Deleted since": "revoked_here",
    })
    expect(preview.tokens.find((t) => t.name === "Claude")).toMatchObject({
      prefix: token.slice(0, 12),
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    })
    expect(preview.counts.tokens).toBe(1)

    await restoreExport(payload, target, { restoreHostSettings: false })

    expect((await resolveApiToken(token))?.tokenName).toBe("Claude")
    expect(await resolveApiToken(revoked.token)).toBeNull()
    expect(await resolveApiToken(deleted.token)).toBeNull()
    expect(await resolveApiToken(before.token)).toBeNull()
    // Made after the export: not in the file, so gone.
    expect(await resolveApiToken(later.token)).toBeNull()
    const rows = await db().apiToken.findMany({ include: { grant: true } })
    expect(rows.map((row) => tokenName(ctx, row))).not.toContain("Made since")
    const byName = Object.fromEntries(
      rows.map((row) => [tokenName(ctx, row), row]),
    )
    // Revoked here: when the vault revoked it. Deleted here: revoked now.
    expect(byName["Revoked since"]?.revokedAt).toEqual(revokedAt)
    expect(byName["Deleted since"]?.revokedAt).not.toBeNull()
    expect(byName["Claude"]?.revokedAt).toBeNull()

    // Revoked tokens hold no copy of the key, as when they are revoked.
    for (const name of ["Revoked before", "Revoked since", "Deleted since"]) {
      expect(byName[name]?.grant.lookupHash).toBeNull()
      expect(byName[name]?.grant.wrappedDek.length).toBe(0)
    }
    expect(byName["Claude"]?.grant.lookupHash).not.toBeNull()
    expect(byName["Claude"]?.grant.wrappedDek.length).toBeGreaterThan(0)

    // The same file at setup, where nothing is known of them, is unchanged.
    const fresh = await readExport(file, EXPORT_PASSWORD)
    expect(fresh.preview.counts.tokens).toBe(3)
    await cleanup()
    ;({ cleanup } = await scratchDatabase())
    await restoreExport(
      fresh.payload,
      { into: "fresh" },
      { restoreHostSettings: false },
    )
    expect((await resolveApiToken(revoked.token))?.tokenName).toBe(
      "Revoked since",
    )
    expect((await resolveApiToken(deleted.token))?.tokenName).toBe(
      "Deleted since",
    )
    expect(await resolveApiToken(before.token)).toBeNull()
  })

  it("keeps the password and recovery key in use now when the vault's own older export is restored", async () => {
    const { ctx, recoveryKey, secretId, token } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    const newKey = await rotateRecoveryKey(ctx)
    await replacePasswordGrant(ctx.vaultId, ctx.dek, "a newer password")
    const ownerGrants = () =>
      db().keyGrant.findMany({
        where: { kind: { in: ["password", "recovery"] } },
        orderBy: { kind: "asc" },
      })
    const before = await ownerGrants()

    // The file's names still open with the password it was made under.
    const { payload } = await readExport(
      file,
      EXPORT_PASSWORD,
      { into: "vault", ctx },
      { vaultPassword: PASSWORD },
    )
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(await ownerGrants()).toEqual(before)
    expect(await unlockOwnerVault(PASSWORD)).toBeNull()
    const unlocked = await unlockOwnerVault("a newer password")
    expect(await revealSecret(unlocked!, secretId)).toBe("s3cret")
    expect((await resolveApiToken(token))?.tokenName).toBe("Claude")
    await expect(
      resetPasswordWithRecoveryKey(recoveryKey, "another good password"),
    ).rejects.toThrow(/not right/)
    const recovered = await resetPasswordWithRecoveryKey(
      newKey,
      "another good password",
    )
    expect(await revealSecret(recovered, secretId)).toBe("s3cret")
  })

  it("restores into a PCP not set up yet, which then opens with the exported credentials", async () => {
    const { ctx, recoveryKey, token } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const { payload } = await readExport(file, EXPORT_PASSWORD)

    await expect(
      restoreExport(payload, { into: "fresh" }, { restoreHostSettings: false }),
    ).rejects.toThrow(/already set up/)

    // A new machine: an empty database.
    await cleanup()
    ;({ cleanup } = await scratchDatabase())
    expect(await ownerVault()).toBeNull()

    await expect(
      restoreExport(
        payload,
        { into: "vault", ctx },
        { restoreHostSettings: false },
      ),
    ).rejects.toThrow(/gone/)

    await restoreExport(
      payload,
      { into: "fresh" },
      { restoreHostSettings: true },
    )

    expect((await ownerVault())?.id).toBe(ctx.vaultId)
    expect((await unlockOwnerVault(PASSWORD))?.vaultId).toBe(ctx.vaultId)
    expect((await resolveApiToken(token))?.tokenName).toBe("Claude")
    expect(await getHostJson(DDNS_CONFIG_KEY)).toMatchObject({
      subdomain: "ada",
    })
    const recovered = await resetPasswordWithRecoveryKey(
      recoveryKey,
      "another good password",
    )
    expect(recovered.vaultId).toBe(ctx.vaultId)
  })

  it("replaces a vault with another one's export", async () => {
    const first = await populate()
    const file = await exportVault(first.ctx, EXPORT_PASSWORD)
    const { payload } = await readExport(file, EXPORT_PASSWORD)

    await cleanup()
    ;({ cleanup } = await scratchDatabase())
    const second = await setupVault({
      name: "Eve",
      password: "eve's own password",
    })
    await createSecret(second, { name: "eve-secret", value: "eve" })

    // Another PCP's tokens are not this vault's to compare: none comes back
    // revoked for not being here.
    expect(
      (
        await readExport(file, EXPORT_PASSWORD, {
          into: "vault",
          ctx: second,
        })
      ).preview.tokens.map((t) => t.status),
    ).toEqual(["works"])

    await restoreExport(
      payload,
      { into: "vault", ctx: second },
      { restoreHostSettings: false },
    )

    expect(await db().vault.count()).toBe(1)
    expect((await resolveApiToken(first.token))?.tokenName).toBe("Claude")
    expect((await ownerVault())?.name).toBe("Ada")
    expect(await unlockOwnerVault("eve's own password")).toBeNull()
    expect((await unlockOwnerVault(PASSWORD))?.vaultId).toBe(first.ctx.vaultId)
    expect(await db().secret.count()).toBe(2)
  })

  it("writes a large catalogue in chunks", async () => {
    const { ctx, serverId } = await populate()
    await storeTools(
      ctx,
      serverId,
      Array.from({ length: 1200 }, (_, index) => ({
        name: `tool_${index}`,
        description: `Tool ${index}`,
        inputSchema: { type: "object" },
      })),
    )
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    await db().mcpTool.deleteMany({})

    const { payload } = await readExport(file, EXPORT_PASSWORD)
    await restoreExport(
      payload,
      { into: "vault", ctx },
      { restoreHostSettings: false },
    )

    expect(await db().mcpTool.count()).toBe(1200)
  })
})

describe("refusing a file", { timeout: 60_000 }, () => {
  it("with the wrong export password, or a changed byte", async () => {
    const { ctx } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)

    await expect(readExport(file, "not the export password")).rejects.toThrow(
      /export password/,
    )

    const envelope = JSON.parse(file.toString("utf8")) as { data: string }
    const data = Buffer.from(envelope.data, "base64")
    data[Math.floor(data.length / 2)] ^= 0xff
    envelope.data = data.toString("base64")
    await expect(
      readExport(Buffer.from(JSON.stringify(envelope)), EXPORT_PASSWORD),
    ).rejects.toThrow(/export password/)
  })

  it("that is not an export, or asks for too much memory", async () => {
    await expect(
      readExport(Buffer.from("hello"), EXPORT_PASSWORD),
    ).rejects.toThrow(/not a PCP export/)
    await expect(
      readExport(Buffer.from('{"format":"other"}'), EXPORT_PASSWORD),
    ).rejects.toThrow(/not a PCP export/)

    const { ctx } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const envelope = JSON.parse(file.toString("utf8")) as {
      kdf: ScryptParams
    }
    envelope.kdf.N = 1 << 24
    await expect(
      readExport(Buffer.from(JSON.stringify(envelope)), EXPORT_PASSWORD),
    ).rejects.toThrow(/damaged/)
  })

  it("made by a newer PCP", async () => {
    const { ctx } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const payload = await openRaw(file, EXPORT_PASSWORD)

    const newerEnvelope = JSON.parse(file.toString("utf8")) as {
      version: number
    }
    newerEnvelope.version = 2
    await expect(
      readExport(Buffer.from(JSON.stringify(newerEnvelope)), EXPORT_PASSWORD),
    ).rejects.toThrow(/newer/)

    const withColumn = structuredClone(payload)
    ;(withColumn.tables.secrets[0] as Record<string, unknown>).colour = "red"
    await expect(
      readExport(
        await encodeExport(withColumn, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/newer/)

    const withMigration = structuredClone(payload)
    withMigration.schema = "99991231000000_from_the_future"
    await expect(
      readExport(
        await encodeExport(withMigration, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/newer/)
  })

  it("whose rows do not hold together", async () => {
    const { ctx } = await populate()
    const file = await exportVault(ctx, EXPORT_PASSWORD)
    const payload = await openRaw(file, EXPORT_PASSWORD)

    const noPassword = structuredClone(payload)
    noPassword.tables.keyGrants = noPassword.tables.keyGrants.filter(
      (grant) => grant.kind !== "password",
    )
    await expect(
      readExport(
        await encodeExport(noPassword, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/not consistent.*password/)

    const danglingKey = structuredClone(payload)
    danglingKey.tables.apiTokens[0]!.grantId = "nowhere"
    await expect(
      readExport(
        await encodeExport(danglingKey, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/not consistent.*token's key/)

    const sessionGrant = structuredClone(payload)
    sessionGrant.tables.keyGrants[0]!.kind = "session"
    await expect(
      readExport(
        await encodeExport(sessionGrant, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/not consistent/)

    const deviceGrant = structuredClone(payload)
    deviceGrant.tables.keyGrants[0]!.kind = "device"
    await expect(
      readExport(
        await encodeExport(deviceGrant, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/kind "device" does not belong/)

    const otherVault = structuredClone(payload)
    otherVault.tables.secrets[0]!.vaultId = "someone-else"
    await expect(
      readExport(
        await encodeExport(otherVault, EXPORT_PASSWORD),
        EXPORT_PASSWORD,
      ),
    ).rejects.toThrow(/another vault/)
  })
})

/**
 * A row of a file as a PCP from before #96 wrote it: each group's sealed
 * values in their plain columns, by their old names, and nothing sealed.
 */
function unsealed(
  ctx: VaultContext,
  row: Record<string, unknown>,
  groups: Array<SealedGroup<Record<string, unknown>, string, string>>,
) {
  for (const group of groups) {
    const sealed = row[group.column]

    if (typeof sealed === "string") {
      const values = readFields(ctx.dek, group, {
        ...row,
        [group.column]: Buffer.from(sealed, "base64"),
      } as never)

      for (const [key, value] of Object.entries(values)) {
        if (group.sealedOnly?.includes(key)) {
          continue
        }

        delete row[`plain${key.charAt(0).toUpperCase()}${key.slice(1)}`]
        row[key] = value
      }
    }

    delete row[group.column]
  }

  // The keyed hashes a name is found by came with it.
  delete row.slugKey
  delete row.nameKey
}

/** A server row of a file from before #96. */
function asBeforeSealing(ctx: VaultContext, row: Record<string, unknown>) {
  unsealed(ctx, row, [SERVER_META as never])
}

describe("rows of an older file", () => {
  it("reads a service's container name and publish under their plain names, and a wrapper's untouched", () => {
    const service = ServiceSpecRow.parse({
      serverId: "s1",
      definition: "{}",
      hash: "0",
      hostId: null,
      engine: "docker",
      containerName: "pcp-old",
      publish: '{"address":"127.0.0.1","ports":[]}',
      env: "{}",
      registeredId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }) as Record<string, unknown>

    expect(service).toMatchObject({
      plainContainerName: "pcp-old",
      plainPublish: '{"address":"127.0.0.1","ports":[]}',
      sealedOwn: null,
    })
    expect(
      WrapperSpecRow.safeParse({
        serverId: "w1",
        definition: "{}",
        hash: "0",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }).success,
    ).toBe(true)
  })

  it("reads an exit's and a store's plain columns under their plain names", () => {
    expect(
      ExitRow.parse({
        id: "e1",
        vaultId: "v",
        name: "old-exit",
        label: "Old",
        kind: "ssh",
        serverId: "s",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toMatchObject({ plainName: "old-exit", plainLabel: "Old", about: null })
    expect(
      StorageRootRow.parse({
        serverId: "s",
        hostId: null,
        path: "/srv/old",
        writeAs: "me",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toMatchObject({ plainPath: "/srv/old", plainWriteAs: "me", sealed: null })
  })
})
