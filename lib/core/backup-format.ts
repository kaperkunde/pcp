import { z } from "zod"

import type {
  ApiToken,
  ApiTokenServer,
  ApiTokenSkill,
  ApiTokenToolAccess,
  BrowserProfile,
  HostSetting,
  KeyGrant,
  McpServer,
  McpTool,
  Memory,
  OAuthAccount,
  OpenApiSpec,
  PermissionRequest,
  Repo,
  RepoExclusion,
  RepoItem,
  Secret,
  SecretBrowserOrigin,
  SecretScope,
  ServerAuthHeader,
  ServerDefinition,
  ServiceSpec,
  StorageEntry,
  StorageRoot,
  Exit,
  Setting,
  Skill,
  ToolGroup,
  ToolGrouping,
  ToolTier,
  AgentToolRule,
  VoiceChat,
  Vault,
  VaultToolAccess,
  VaultToolGroupAccess,
  FolderLevel,
  ApiTokenToolGroupAccess,
  WebFetchRule,
  WrapperSpec,
} from "@/lib/generated/prisma/client"

import { asBytes } from "./crypto"
import { invalid } from "./errors"
import { DDNS_CONFIG_KEY, ddnsHostname, type DdnsConfig } from "./network/ddns"
import { TLS_CONFIG_KEY } from "./network/tls"
import { tokenName } from "./token-names"
import { UPDATE_CONFIG_KEY } from "./updates/state"

/**
 * The shape of an export file (lib/core/backup.ts): what is in it, and the
 * checks a file goes through before anything is written from it.
 *
 * The file is a JSON envelope: the format's name and version, the scrypt
 * parameters the export password was run through, and `data`, which is
 * AES-256-GCM ciphertext (nonce || ciphertext || tag) of the gzip-compressed
 * payload. The payload is the vault's rows as they are in the database —
 * ciphertext stays ciphertext under the vault's own key, and the key itself
 * travels only wrapped, in the password, recovery and API token grants — so
 * reading it takes the export password and one of the vault's credentials,
 * and restoring it is writing rows, not re-encrypting them.
 *
 * Every row schema names every column of its table, strictly: a column the
 * running PCP does not know means the file came from a newer one, and the
 * guard at the end fails `pnpm typecheck` when a migration adds a column the
 * format does not carry yet. Add it here with a `.default(...)` (the
 * column's own), so older exports still restore. EXPORT_VERSION changes only
 * when a file could no longer be read this way.
 */

export const EXPORT_FORMAT = "pcp-export"
export const EXPORT_VERSION = 1
/** Binds the ciphertext to this format, so an envelope cannot be relabelled. */
export const EXPORT_AAD = `${EXPORT_FORMAT}:${EXPORT_VERSION}`

/** Rows per createMany on a restore: SQLite allows 999 variables a query. */
export const RESTORE_CHUNK_ROWS = 50
/** openapi_spec rows carry a schema each, compressed from 64 KB (spec-rows.ts). */
export const RESTORE_SPEC_CHUNK_ROWS = 10

// ---- Scalars -------------------------------------------------------------

const str = z.string()
const id = z.string().min(1).max(200)
const iso = z.iso.datetime()
/** A column of type DateTime: an ISO string in the file, a Date in a row. */
const date = iso.transform((value) => new Date(value))
const dateOrNull = date.nullable()
/** A column of type Bytes: base64 in the file, what Prisma takes in a row. */
const bytes = z
  .base64()
  .transform((value) => asBytes(Buffer.from(value, "base64")))
const bytesOrNull = bytes.nullable()

/**
 * A row whose columns were renamed in PCP when their values were sealed
 * (#96): an older file names them by their old names, which are read as
 * the new ones. The column itself is the same. `dropped` are columns PCP no
 * longer has: an older file still names them, and they are left out.
 */
function renamedFrom<T extends z.ZodType>(
  names: Record<string, string>,
  schema: T,
  dropped: string[] = [],
): T {
  // Typed as the row it reads into: what a file of this PCP holds.
  return z.preprocess((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return value
    }

    const row: Record<string, unknown> = { ...value }

    for (const [old, now] of Object.entries(names)) {
      if (old in row && !(now in row)) {
        row[now] = row[old]
        delete row[old]
      }
    }

    for (const column of dropped) {
      delete row[column]
    }

    return row
  }, schema) as unknown as T
}

/**
 * The scrypt parameters a file may ask for. `deriveKek` sizes its memory
 * from them, so a hostile file could otherwise ask for gigabytes; these
 * bounds allow a quarter of one.
 */
export const ScryptParamsSchema = z
  .strictObject({
    kdf: z.literal("scrypt"),
    salt: z.base64().min(1),
    N: z
      .number()
      .int()
      .min(1 << 14)
      .max(1 << 20),
    r: z.number().int().min(1).max(32),
    p: z.number().int().min(1).max(4),
  })
  .refine((params) => (params.N & (params.N - 1)) === 0, {
    message: "N must be a power of two",
  })
  .refine((params) => params.N * params.r <= 1 << 20, {
    message: "N × r is too large",
  })

export const EnvelopeSchema = z.strictObject({
  format: z.literal(EXPORT_FORMAT),
  version: z.number().int().positive(),
  kdf: ScryptParamsSchema,
  data: z.base64(),
})

// ---- Tables ---------------------------------------------------------------

const VaultRow = z.strictObject({
  id,
  name: str,
  createdAt: date,
  updatedAt: date,
})

const KeyGrantRow = z.strictObject({
  id,
  vaultId: id,
  kind: str,
  lookupHash: str.nullable(),
  kdf: str,
  kdfParams: str,
  wrappedDek: bytes,
  createdAt: date,
  lastUsedAt: dateOrNull,
})

const ApiTokenRow = renamedFrom(
  {
    name: "plainName",
    oauthClientName: "plainOauthClientName",
    clientSeen: "plainClientSeen",
  },
  z.strictObject({
    id,
    vaultId: id,
    grantId: id,
    // The name in plain text, from before it was sealed: "" once sealed into
    // sealedName (absent from older files).
    plainName: str,
    sealedName: bytesOrNull.default(null),
    prefix: str,
    allowAllServers: z.boolean(),
    // Skills, added in 0.4: an older file's tokens see every skill (it has none).
    allSkills: z.boolean().default(true),
    manageEndpoints: z.boolean(),
    keepMemories: z.boolean(),
    webFetch: z.boolean(),
    runCode: z.boolean().default(false),
    manageWrappers: z.boolean().default(false),
    shareFiles: z.boolean().default(false),
    // "Search the web" (a JSON array of names, ["web_search"] when on; a
    // file from when it listed boxes for programs keeps them, and they are
    // ignored on read); an older file's tokens have none.
    builtinTools: z.string().default("[]"),
    expiresAt: dateOrNull,
    revokedAt: dateOrNull,
    createdAt: date,
    lastUsedAt: dateOrNull,
    // A token an assistant got by signing in with OAuth. Its credentials
    // (oauth_credential) are not exported, as a session's are not: after a
    // restore the assistant signs in again.
    oauthClientId: str.nullable().default(null),
    // Sealed into clientMeta since (#96): null once sealed.
    plainOauthClientName: str.nullable().default(null),
    clientMeta: bytesOrNull.default(null),
    // The owner's instructions for the assistant, as ciphertext under the
    // vault's key, and the suggested instructions' version they came from.
    // An older file has neither: the token shows them as not set yet.
    instructions: bytesOrNull.default(null),
    instructionsBase: z.number().int().positive().nullable().default(null),
    // Client profiles, added in 0.5: the owner's choice for the token (null
    // detects it per request) and the client last seen using it. An older
    // file has neither: the token detects its client again.
    clientProfile: str.nullable().default(null),
    plainClientSeen: str.nullable().default(null),
    // The owner's phones (lib/core/voice/), added after 0.7.2: an older file
    // has none. The phone signs in again after a restore, as every app does.
    voiceDevice: z.boolean().default(false),
    voiceKeys: z.boolean().default(false),
    // Approving with a knock, added in 1.0: an older file's phones were never
    // asked. A restore never brings the trusted key back (backup.ts).
    knockKey: bytesOrNull.default(null),
    knockOff: z.boolean().default(false),
    deviceServerId: id.nullable().default(null),
    // Groups of tokens (lib/core/token-groups.ts), added after 0.7.3: an
    // older file has none.
    isGroup: z.boolean().default(false),
    groupId: id.nullable().default(null),
    groupOwn: str.nullable().default(null),
  }),
  // The memory migration offer, from 0.5 until it was removed.
  ["memoryMigration"],
)

const ApiTokenServerRow = z.strictObject({ tokenId: id, serverId: id })

// Skills, added in 0.4: absent from older files.
const ApiTokenSkillRow = z.strictObject({ tokenId: id, skillId: id })

const ApiTokenToolAccessRow = z.strictObject({
  tokenId: id,
  serverId: id,
  // The tool's name as a keyed hash, the name itself sealed (#96): absent
  // from older files, whose names are in toolName as they are.
  toolName: str,
  sealed: bytesOrNull.default(null),
  access: str,
  updatedAt: date,
})

const VaultToolAccessRow = z.strictObject({
  vaultId: id,
  serverId: id,
  // The tool's name as a keyed hash, the name itself sealed (#96): absent
  // from older files, whose names are in toolName as they are.
  toolName: str,
  sealed: bytesOrNull.default(null),
  access: str,
  updatedAt: date,
})

// A tool's groups (#232), added in 0.9: absent from older files.
const ToolGroupingRow = z.strictObject({
  id,
  vaultId: id,
  serverId: id,
  // The tool's name as a keyed hash; the name is in the sealed JSON.
  toolName: str,
  sealed: bytes,
  updatedAt: date,
})

const ToolGroupRow = z.strictObject({
  id,
  groupingId: id,
  position: z.number().int(),
  sealed: bytes,
})

const ApiTokenToolGroupAccessRow = z.strictObject({
  tokenId: id,
  groupId: id,
  access: str,
  updatedAt: date,
})

const VaultToolGroupAccessRow = z.strictObject({
  groupId: id,
  vaultId: id,
  access: str,
  updatedAt: date,
})

// A store folder's level (#238), added in 0.9: absent from older files.
const FolderLevelRow = z.strictObject({
  id,
  vaultId: id,
  serverId: id,
  tokenId: id.nullable(),
  tokenKey: str,
  // The folder's path as a keyed hash; the path itself is in sealed.
  pathKey: str,
  sealed: bytes,
  access: str,
  updatedAt: date,
})

const WebFetchRuleRow = z.strictObject({
  id,
  vaultId: id,
  tokenId: id.nullable(),
  scope: str,
  kind: str,
  key: str,
  // A site's host, sealed, with its keyed hash in key: absent from older
  // files, whose sites are in key as they are.
  sealed: bytesOrNull.default(null),
  access: str.nullable(),
  addedBy: str,
  createdAt: date,
  updatedAt: date,
  lastFetchedAt: dateOrNull,
})

const PermissionRequestRow = z.strictObject({
  id,
  vaultId: id,
  tokenId: id,
  kind: str,
  serverId: id.nullable(),
  toolName: str,
  // The tool's name sealed (#96), `toolName` then its keyed hash: absent
  // from older files, whose names are in toolName as they are.
  toolSealed: bytesOrNull.default(null),
  argsCiphertext: bytes,
  argsHash: str,
  // Added with folding changes to one skill or memory: absent from older
  // files, whose requests then fold into nothing and conflict with nothing.
  targetKey: str.nullable().default(null),
  fields: str.nullable(),
  decode: str.nullable(),
  // Added in 0.2: absent from older files.
  keep: str.nullable().default(null),
  status: str,
  via: str.nullable(),
  // Added with approving by a knock: absent from older files.
  knockedBy: str.nullable().default(null),
  resultCiphertext: bytesOrNull,
  resultIsError: z.boolean(),
  // Added with answering an identical call from a run allowed once: absent
  // from older files, whose calls then answer nothing again.
  resultJsonCiphertext: bytesOrNull.default(null),
  reuseUntil: dateOrNull.default(null),
  // Added with putting kept values back on the owner's yes (#208): absent
  // from older files, whose calls put nothing back.
  restoreKept: z.boolean().default(false),
  // Added with a tool's groups (#232): absent from older files, whose calls
  // then came of the tool's own level.
  groupCiphertext: bytesOrNull.default(null),
  // Added with folder levels (#238): absent from older files, whose calls
  // asked because of no folder.
  folderCiphertext: bytesOrNull.default(null),
  // Added with showing who an email goes from: absent from older files,
  // whose requests say they do not know.
  sendersCiphertext: bytesOrNull.default(null),
  // Added with telling a token's sessions apart: absent from older files,
  // whose requests are of no known session.
  askedBy: str.nullable().default(null),
  // Added with an assistant saying what a request is for: absent from older
  // files, whose requests say nothing of it.
  whyCiphertext: bytesOrNull.default(null),
  // Added with naming that session's app: absent from older files.
  askerCiphertext: bytesOrNull.default(null),
  createdAt: date,
  expiresAt: date,
  decidedAt: dateOrNull,
})

const MemoryRow = z.strictObject({
  id,
  vaultId: id,
  tokenId: id.nullable(),
  author: str,
  visibility: str,
  always: z.boolean(),
  // Added with memories a group keeps: absent from older files.
  groupId: id.nullable().default(null),
  ciphertext: bytes,
  createdAt: date,
  updatedAt: date,
})

// Skills, added in 0.4: absent from older files.
const SkillRow = z.strictObject({
  id,
  vaultId: id,
  author: str,
  // A token's own skill, added with private skills: an older file's are all
  // shared.
  visibility: str.default("shared"),
  tokenId: id.nullable().default(null),
  // Added with skills a group keeps: absent from older files.
  groupId: id.nullable().default(null),
  ciphertext: bytes,
  // The owner's note, added with definitions: absent from older files.
  personalNote: bytesOrNull.default(null),
  createdAt: date,
  updatedAt: date,
})

const SecretRow = renamedFrom(
  { name: "plainName", description: "plainDescription" },
  z.strictObject({
    id,
    vaultId: id,
    // The name and description in plain text, from before they were sealed:
    // "" once sealed into meta, with the name's keyed hash in nameKey.
    plainName: str,
    plainDescription: str,
    meta: bytesOrNull.default(null),
    nameKey: str.nullable().default(null),
    kind: str,
    ciphertext: bytes,
    keyVersion: z.number().int(),
    createdAt: date,
    updatedAt: date,
    lastUsedAt: dateOrNull,
    // The owner's login name and note (encrypted) and the TOTP secret that goes
    // with the sign-in, added with sign-in hints: absent from older files.
    loginName: bytesOrNull.default(null),
    note: bytesOrNull.default(null),
    totpCompanionId: id.nullable().default(null),
    // Where it may be used (#162): absent from older files, whose secrets
    // get their uses as their scope (or anywhere, with none) on the first
    // request after the restore, as at the migration.
    scopeAnywhere: z.boolean().nullable().default(null),
  }),
)

// The servers, services and wrappers a secret's scope names, added with
// the scope (#162): absent from older files.
const SecretScopeRow = z.strictObject({
  secretId: id,
  serverId: id,
  createdAt: date,
})

// The sites a secret is typed at in the browser, added with typed secrets:
// absent from older files. A token's allowances to have one typed are not
// exported.
const SecretBrowserOriginRow = z.strictObject({
  secretId: id,
  origin: str,
  // The origin, sealed, with its keyed hash in origin: absent from older
  // files, whose origins are in origin as they are.
  sealed: bytesOrNull.default(null),
  // "This domain and its subdomains": absent from older files.
  includeSubdomains: z.boolean().default(false),
  createdAt: date,
})

// A server's name, address and the rest of what it is were sealed into
// meta (#96): an older file names their plain columns by their old names.
const McpServerRow = renamedFrom(
  {
    name: "plainName",
    slug: "plainSlug",
    description: "plainDescription",
    url: "plainUrl",
    statusMessage: "plainStatusMessage",
    authUsername: "plainAuthUsername",
    oauthClientId: "plainOauthClientId",
    oauthScope: "plainOauthScope",
    oauthAuthorizeParams: "plainOauthAuthorizeParams",
    oauthAuthorizationUrl: "plainOauthAuthorizationUrl",
    oauthTokenUrl: "plainOauthTokenUrl",
    specUrl: "plainSpecUrl",
    mailApiUrl: "plainMailApiUrl",
    mailDownloadUrl: "plainMailDownloadUrl",
    mailUploadUrl: "plainMailUploadUrl",
    mailAccountId: "plainMailAccountId",
    smtpUrl: "plainSmtpUrl",
    mailFrom: "plainMailFrom",
    sshPublicKey: "plainSshPublicKey",
    sshHostKey: "plainSshHostKey",
    davHomeUrl: "plainDavHomeUrl",
    authHeaderName: "plainAuthHeaderName",
    authValueTemplate: "plainAuthValueTemplate",
  },
  z.strictObject({
    id,
    vaultId: id,
    plainName: str,
    // "" once sealed into meta (#96), with its keyed hash in slugKey.
    plainSlug: str,
    slugKey: str.nullable().default(null),
    plainDescription: str,
    plainUrl: str,
    enabled: z.boolean(),
    authType: str,
    // Sealed into meta since (#96): null once sealed.
    plainAuthHeaderName: str.nullable(),
    plainAuthValueTemplate: str.nullable(),
    authSecretId: id.nullable(),
    plainOauthClientId: str.nullable(),
    oauthClientSecretId: id.nullable(),
    plainOauthScope: str.nullable(),
    plainOauthAuthorizeParams: str.nullable(),
    oauthTokensId: id.nullable(),
    oauthConnectedAt: dateOrNull,
    plainOauthAuthorizationUrl: str.nullable(),
    plainOauthTokenUrl: str.nullable(),
    status: str,
    plainStatusMessage: str,
    // Added after 0.5: when the status was last written with something to say.
    statusAt: dateOrNull.default(null),
    lastSyncedAt: dateOrNull,
    createdAt: date,
    updatedAt: date,
    kind: str,
    specSource: str.nullable(),
    plainSpecUrl: str.nullable(),
    readOnly: z.boolean(),
    publicOnly: z.boolean(),
    specUrlFromAssistant: z.boolean(),
    // Mail accounts (kinds jmap and imap), added in 0.2: absent from older
    // exports, which hold none.
    plainAuthUsername: str.nullable().default(null),
    plainMailApiUrl: str.nullable().default(null),
    plainMailDownloadUrl: str.nullable().default(null),
    plainMailUploadUrl: str.nullable().default(null),
    plainMailAccountId: str.nullable().default(null),
    mailSubmission: z.boolean().default(false),
    plainSmtpUrl: str.nullable().default(null),
    plainMailFrom: str.nullable().default(null),
    // Whether an IMAP account's sent email gets a copy in Sent from PCP, and
    // what PCP learned of its server, added after 0.4.3: absent from older
    // exports, whose accounts take the defaults.
    mailSaveSent: str.default("auto"),
    mailServerFilesSent: z.boolean().nullable().default(null),
    // SSH servers, added in 0.3: absent from older exports, which hold none.
    plainSshPublicKey: str.nullable().default(null),
    plainSshHostKey: str.nullable().default(null),
    // Calendar accounts (kind caldav), added in 0.4: absent from older
    // exports, which hold none.
    plainDavHomeUrl: str.nullable().default(null),
    // The version of its document in a linked repository, added with them:
    // absent from older exports, which never synced one.
    syncVersion: z.number().int().nullable().default(null),
    // Definitions and the owner's note, added together: absent from older
    // exports, whose servers each get a definition of their own on restore.
    definitionId: id.nullable().default(null),
    personalNote: bytesOrNull.default(null),
    // Levels the owner saved with an approval, waiting for the server's first
    // read of its tools: absent from older exports, which had none.
    pendingAccess: str.nullable().default(null),
    // The server's own call limits, sealed (lib/core/gate/): absent from
    // older exports, whose servers follow their kind's defaults.
    limits: bytesOrNull.default(null),
    // The Google sign-in a server sends the token of (lib/core/google/),
    // added with it: absent from older exports, which had none.
    accountId: id.nullable().default(null),
    // Signed requests' other secrets (#228, lib/core/signing/), added with
    // them: absent from older exports, which had none.
    signKeyIdSecretId: id.nullable().default(null),
    signTokenSecretId: id.nullable().default(null),
    signTokenSecretSecretId: id.nullable().default(null),
    // The sealed values: absent from older files, whose servers hold them in
    // the plain columns until the vault's rows are sealed.
    meta: bytesOrNull.default(null),
  }),
)

// The vault's Google sign-in (lib/core/google/), added with it: absent from
// older exports, which had none. Its meta is sealed under the vault's key;
// the client's secret and its tokens are secret rows of the same file. A
// sign-in in flight (oauth_account_state) is not exported.
const OAuthAccountRow = z.strictObject({
  id,
  vaultId: id,
  provider: str,
  meta: bytes,
  clientSecretId: id.nullable(),
  tokensId: id.nullable(),
  status: str,
  connectedAt: dateOrNull,
  createdAt: date,
  updatedAt: date,
})

// Definitions, added with the owner's notes: absent from older exports.
const ServerDefinitionRow = renamedFrom(
  { name: "plainName", slug: "plainSlug", description: "plainDescription" },
  z.strictObject({
    id,
    vaultId: id,
    kind: str,
    plainSlug: str,
    slugKey: str.nullable().default(null),
    plainName: str,
    plainDescription: str,
    // Sealed since (#96): absent from older files.
    meta: bytesOrNull.default(null),
    formatVersion: z.number().int(),
    createdAt: date,
    updatedAt: date,
  }),
)

// A header's name and template were sealed (#96): an older file names their
// plain columns by their old names.
const ServerAuthHeaderRow = renamedFrom(
  { headerName: "plainHeaderName", valueTemplate: "plainValueTemplate" },
  z.strictObject({
    id,
    serverId: id,
    position: z.number().int(),
    plainHeaderName: str,
    plainValueTemplate: str,
    // Both sealed: absent from older files.
    sealed: bytesOrNull.default(null),
    secretId: id.nullable(),
  }),
)

// A tool's words and shapes were sealed (#96): an older file names their
// plain columns by their old names.
const McpToolRow = renamedFrom(
  {
    name: "plainName",
    title: "plainTitle",
    description: "plainDescription",
    descriptionOverride: "plainDescriptionOverride",
    inputSchema: "plainInputSchema",
    operation: "plainOperation",
    output: "plainOutput",
    outputSchema: "plainOutputSchema",
    icons: "plainIcons",
  },
  z.strictObject({
    id,
    serverId: id,
    // "" once sealed into about (#96), with its keyed hash in nameKey.
    plainName: str,
    nameKey: str.nullable().default(null),
    plainTitle: str.nullable(),
    plainDescription: str,
    plainDescriptionOverride: str.nullable(),
    plainInputSchema: str,
    annotations: str.nullable(),
    plainOperation: str.nullable(),
    plainOutput: str.nullable(),
    // Added after the rest: a tool from an older file declares none until
    // its server is read again.
    plainOutputSchema: str.nullable().default(null),
    // Sealed into about since (#96): null once sealed.
    plainIcons: str.nullable().default(null),
    // The sealed values: absent from older files.
    about: bytesOrNull.default(null),
    schema: bytesOrNull.default(null),
    override: bytesOrNull.default(null),
    createdAt: date,
    updatedAt: date,
  }),
)

// The schema and its edits were sealed (#96): an older file names their
// plain columns by their old names.
const OpenApiSpecRow = renamedFrom(
  { text: "plainText", patches: "plainPatches" },
  z.strictObject({
    serverId: id,
    plainText: str,
    plainPatches: str,
    sealedText: bytesOrNull.default(null),
    sealedPatches: bytesOrNull.default(null),
    // How the endpoint's requests are signed (#228): absent from older
    // exports, whose endpoints signed none.
    sealedSigning: bytesOrNull.default(null),
    hash: str,
    fetchedAt: date,
    builtWith: str.nullable(),
  }),
)

// Wrappers, added in 0.4: absent from older files.
export const WrapperSpecRow = renamedFrom(
  { definition: "plainDefinition" },
  z.strictObject({
    serverId: id,
    plainDefinition: str,
    // Sealed since (#96): absent from older files.
    sealedDefinition: bytesOrNull.default(null),
    hash: str,
    updatedAt: date,
  }),
)

// Services, added with the service kind: absent from older files.
export const ServiceSpecRow = renamedFrom(
  {
    definition: "plainDefinition",
    containerName: "plainContainerName",
    publish: "plainPublish",
  },
  z.strictObject({
    serverId: id,
    plainDefinition: str,
    // Sealed since (#96): absent from older files.
    sealedDefinition: bytesOrNull.default(null),
    hash: str,
    hostId: id.nullable(),
    engine: str,
    engineVersion: str.default(""),
    // The owner's own values, sealed into sealedOwn since (#96): "" and "{}"
    // once sealed.
    plainContainerName: str,
    plainPublish: str.default("{}"),
    env: str.default("{}"),
    // Added with exits' VPN services: absent from older files.
    plainValues: str.default("{}"),
    sealedOwn: bytesOrNull.default(null),
    registeredId: id.nullable(),
    // Added with services reached through the SSH connection and started on
    // demand: absent from older files, whose services are reached directly.
    reach: str.default("direct"),
    intendedState: str.default("running"),
    createdAt: date,
    updatedAt: date,
  }),
)

/** A text column that holds one of a few words. */
const oneOf = (words: string[]) =>
  str.refine((value) => words.includes(value), {
    message: `One of ${words.join(", ")}.`,
  })

// Storage roots, added with the storage kind: absent from older files.
// The folder and the login were sealed into `sealed` (#96): an older file
// names their plain columns by their old names.
export const StorageRootRow = renamedFrom(
  { path: "plainPath", writeAs: "plainWriteAs" },
  z.strictObject({
    serverId: id,
    hostId: id.nullable(),
    plainPath: str,
    plainWriteAs: str.default(""),
    sealed: bytesOrNull.default(null),
    umask: z.number().int().min(0).max(0o777).default(2),
    // Stores (#90): absent from older files, whose roots are plain folders
    // over SFTP.
    backend: oneOf(["sftp", "local"]).default("sftp"),
    mode: oneOf(["plain", "encrypted"]).default("plain"),
    storeKey: bytesOrNull.default(null),
    converting: oneOf(["", "plain", "encrypted"]).default(""),
    createdAt: date,
    updatedAt: date,
  }),
)

// An encrypted store's index, added with stores: absent from older files.
// The objects themselves stay on the store's backend, never in a file.
const StorageEntryRow = z.strictObject({
  id,
  serverId: id,
  parentId: z.string().max(200).default(""),
  nameKey: str,
  folder: z.boolean().default(false),
  objectId: z.string().max(200).default(""),
  fileKey: bytesOrNull.default(null),
  meta: bytes,
  storedBytes: z.number().min(0).default(0),
  // Added with #158: absent from older files.
  passOnly: z.boolean().default(false),
  createdAt: date,
})

// Exits, added with exits: absent from older files.
// The name and label were sealed into `about` (#96), the name found by
// `nameKey`: an older file names their plain columns by their old names.
export const ExitRow = renamedFrom(
  { name: "plainName", label: "plainLabel" },
  z.strictObject({
    id,
    vaultId: id,
    plainName: str,
    plainLabel: str.default(""),
    nameKey: str.nullable().default(null),
    about: bytesOrNull.default(null),
    kind: str,
    serverId: id,
    serviceId: id.nullable().default(null),
    createdAt: date,
    updatedAt: date,
  }),
)

// Linked repositories, added in 0.5: absent from older files.
const RepoRow = z.strictObject({
  id,
  vaultId: id,
  ciphertext: bytes,
  trust: str,
  access: str,
  secretId: id.nullable(),
  // Whether GitHub says it is private, added with sharing per item: absent
  // from older files, read as not asked yet.
  private: z.boolean().nullable().default(null),
  createdAt: date,
  updatedAt: date,
})

const RepoItemRow = z.strictObject({
  id,
  repoId: id,
  itemKind: str,
  skillId: id.nullable(),
  serverId: id.nullable(),
  ciphertext: bytes,
  frequency: str.default("off"),
  bidirectional: z.boolean().default(false),
  lastSyncAt: dateOrNull,
  state: str.default("ok"),
  createdAt: date,
  updatedAt: date,
})

// Items kept out of a repository, added with sharing per item: absent from
// older files.
const RepoExclusionRow = z.strictObject({
  id,
  repoId: id,
  skillId: id.nullable(),
  definitionId: id.nullable(),
  createdAt: date,
})

// The owner's tiers for tools (lib/core/tool-tiers.ts), added with tiers:
// absent from older files.
const ToolTierRow = z.strictObject({
  id,
  vaultId: id,
  definitionId: id.nullable().default(null),
  serverId: id.nullable().default(null),
  toolName: str,
  // The tool's name sealed (#96), `toolName` then its keyed hash: absent
  // from older files, whose names are in toolName as they are.
  sealed: bytesOrNull.default(null),
  tier: str,
  seenTier: str.nullable().default(null),
  updatedAt: date,
})

// The owner's instructions to their AI agent per tool (#252): absent from
// older files.
const AgentToolRuleRow = z.strictObject({
  id,
  vaultId: id,
  serverId: id,
  nameKey: str,
  sealed: bytes,
  updatedAt: date,
})

// The owner's plain chats from the voice app (lib/core/voice/chat-store.ts):
// absent from older files.
const VoiceChatRow = z.strictObject({
  id,
  vaultId: id,
  voiceKey: str,
  current: z.boolean(),
  sealed: bytes,
  createdAt: date,
  updatedAt: date,
})

const SettingRow = z.strictObject({ vaultId: id, key: str, value: str })

// The browser's sign-ins, added in 0.3: absent from older files.
const BrowserProfileRow = z.strictObject({
  vaultId: id,
  ciphertext: bytes,
  sites: z.number().int().default(0),
  cookies: z.number().int().default(0),
  size: z.number().int().default(0),
  partial: z.boolean().default(false),
  savedAt: date,
})

/** The host settings that travel: the configuration, never a machine's status. */
export const EXPORTED_HOST_KEYS = [
  DDNS_CONFIG_KEY,
  TLS_CONFIG_KEY,
  UPDATE_CONFIG_KEY,
] as const

export type ExportedHostKey = (typeof EXPORTED_HOST_KEYS)[number]

export function isExportedHostKey(key: string): key is ExportedHostKey {
  return (EXPORTED_HOST_KEYS as readonly string[]).includes(key)
}

const HostSettingRow = z.strictObject({
  key: z.enum(EXPORTED_HOST_KEYS),
  value: str,
  updatedAt: date,
})

// ---- The payload ----------------------------------------------------------

export const PayloadSchema = z.strictObject({
  format: z.literal(EXPORT_FORMAT),
  version: z.literal(EXPORT_VERSION),
  /** The PCP_VERSION that wrote it. */
  pcp: str,
  /** The last migration applied where it was written. */
  schema: str,
  exportedAt: iso,
  publicUrl: str.nullable(),
  vault: VaultRow,
  tables: z.strictObject({
    keyGrants: z.array(KeyGrantRow),
    apiTokens: z.array(ApiTokenRow),
    apiTokenServers: z.array(ApiTokenServerRow),
    apiTokenSkills: z.array(ApiTokenSkillRow).default([]),
    apiTokenToolAccess: z.array(ApiTokenToolAccessRow),
    vaultToolAccess: z.array(VaultToolAccessRow),
    webFetchRules: z.array(WebFetchRuleRow),
    permissionRequests: z.array(PermissionRequestRow),
    memories: z.array(MemoryRow),
    skills: z.array(SkillRow).default([]),
    secrets: z.array(SecretRow),
    secretBrowserOrigins: z.array(SecretBrowserOriginRow).default([]),
    secretScopes: z.array(SecretScopeRow).default([]),
    serverDefinitions: z.array(ServerDefinitionRow).default([]),
    oauthAccounts: z.array(OAuthAccountRow).default([]),
    servers: z.array(McpServerRow),
    serverAuthHeaders: z.array(ServerAuthHeaderRow),
    tools: z.array(McpToolRow),
    openApiSpecs: z.array(OpenApiSpecRow),
    wrapperSpecs: z.array(WrapperSpecRow).default([]),
    serviceSpecs: z.array(ServiceSpecRow).default([]),
    storageRoots: z.array(StorageRootRow).default([]),
    storageEntries: z.array(StorageEntryRow).default([]),
    exits: z.array(ExitRow).default([]),
    repos: z.array(RepoRow).default([]),
    repoItems: z.array(RepoItemRow).default([]),
    repoExclusions: z.array(RepoExclusionRow).default([]),
    toolTiers: z.array(ToolTierRow).default([]),
    agentToolRules: z.array(AgentToolRuleRow).default([]),
    voiceChats: z.array(VoiceChatRow).default([]),
    toolGroupings: z.array(ToolGroupingRow).default([]),
    toolGroups: z.array(ToolGroupRow).default([]),
    apiTokenToolGroupAccess: z.array(ApiTokenToolGroupAccessRow).default([]),
    vaultToolGroupAccess: z.array(VaultToolGroupAccessRow).default([]),
    folderLevels: z.array(FolderLevelRow).default([]),
    settings: z.array(SettingRow),
    browserProfiles: z.array(BrowserProfileRow).default([]),
  }),
  host: z.array(HostSettingRow),
})

/** The payload as it is in the file: dates as strings, bytes as base64. */
export type ExportPayloadJson = z.input<typeof PayloadSchema>
/** The payload as read: rows ready to be written. */
export type ExportPayload = z.output<typeof PayloadSchema>

/** An API token in a file, as the owner is shown it before a restore. */
export type ExportedToken = {
  /**
   * The name the owner gave it; null when it is sealed in the file and the
   * password of the file's vault was not given (#96).
   */
  name: string | null
  /** The first characters of the token; empty for an assistant's OAuth sign-in. */
  prefix: string
  createdAt: string
  /**
   * Whether it works once restored: "revoked" was revoked when the file was
   * made, "revoked_here" is revoked or gone in the vault the restore
   * replaces, so it comes back revoked.
   */
  status: "works" | "revoked" | "revoked_here"
}

/** What the owner is shown before a restore replaces anything. */
export type ExportPreview = {
  exportedAt: string
  pcp: string
  vaultName: string
  publicUrl: string | null
  counts: {
    servers: number
    endpoints: number
    mailAccounts: number
    sshServers: number
    services: number
    calendarAccounts: number
    wrappers: number
    tools: number
    secrets: number
    tokens: number
    memories: number
    skills: number
    webFetchRules: number
    pendingRequests: number
    /** Sites the browser keeps sign-ins for; 0 without any. */
    browserSites: number
  }
  /** Every API token in the file, oldest first. */
  tokens: ExportedToken[]
  /** Null when the file carries no settings of the machine. */
  host: {
    ddns: boolean
    ddnsName: string | null
    https: boolean
    /** Whether PCP looks for new releases; null when the file does not say. */
    updateCheck: boolean | null
  } | null
}

/**
 * A database row as the file holds it: Date columns as ISO strings, Bytes
 * columns as base64, everything else as it is. (`JSON.stringify` would turn
 * a Uint8Array into an object of numbered keys.)
 */
export type RowJson<T> = {
  [K in keyof T]: T[K] extends Date
    ? string
    : T[K] extends Date | null
      ? string | null
      : T[K] extends Uint8Array
        ? string
        : T[K] extends Uint8Array | null
          ? string | null
          : T[K]
}

export function rowJson<T extends object>(row: T): RowJson<T> {
  const out: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(row)) {
    out[key] =
      value instanceof Date
        ? value.toISOString()
        : value instanceof Uint8Array
          ? Buffer.from(value).toString("base64")
          : value
  }

  return out as RowJson<T>
}

const GRANT_KINDS = new Set(["password", "recovery", "api_token"])

/**
 * Whether the rows point at each other the way the tables require, before
 * any of them is written: a file put together by hand, or cut short, is
 * refused with a reason rather than a rolled-back foreign key error. Also
 * where the kinds the schema leaves as text are pinned down: a key grant is
 * one the owner may carry (never a session's or the Touch ID key, which stay
 * with the PCP that made them).
 */
export function checkReferences(payload: ExportPayload): void {
  const { vault, tables } = payload
  const problem = (what: string) =>
    invalid(`The export is not consistent: ${what}.`)

  const idsOf = (rows: Array<{ id: string }>, what: string) => {
    const seen = new Set<string>()

    for (const row of rows) {
      if (seen.has(row.id)) {
        throw problem(`a ${what} appears twice`)
      }

      seen.add(row.id)
    }

    return seen
  }

  const tokens = idsOf(tables.apiTokens, "token")
  const secrets = idsOf(tables.secrets, "secret")
  const servers = idsOf(tables.servers, "server")
  const accounts = idsOf(tables.oauthAccounts, "Google sign-in")
  const definitions = idsOf(tables.serverDefinitions, "server definition")
  idsOf(tables.keyGrants, "key")
  idsOf(tables.tools, "tool")
  idsOf(tables.memories, "memory")
  const skills = idsOf(tables.skills, "skill")
  idsOf(tables.webFetchRules, "web fetch rule")
  idsOf(tables.permissionRequests, "request")
  idsOf(tables.serverAuthHeaders, "header")
  const repos = idsOf(tables.repos, "repository")
  idsOf(tables.repoItems, "linked item")
  idsOf(tables.repoExclusions, "excluded item")
  idsOf(tables.toolTiers, "tool's tier")
  idsOf(tables.agentToolRules, "agent's instructions")
  idsOf(tables.voiceChats, "chat")
  const groupings = idsOf(tables.toolGroupings, "tool's grouping")
  const groups = idsOf(tables.toolGroups, "tool's group")

  for (const grant of tables.keyGrants) {
    if (!GRANT_KINDS.has(grant.kind)) {
      throw problem(
        `a key of kind "${grant.kind}" does not belong in an export`,
      )
    }
  }

  if (!tables.keyGrants.some((grant) => grant.kind === "password")) {
    throw problem("it holds no password")
  }

  const ownedBy = (rows: Array<{ vaultId: string }>, what: string) => {
    for (const row of rows) {
      if (row.vaultId !== vault.id) {
        throw problem(`a ${what} belongs to another vault`)
      }
    }
  }

  ownedBy(tables.keyGrants, "key")
  ownedBy(tables.apiTokens, "token")
  ownedBy(tables.vaultToolAccess, "tool level")
  ownedBy(tables.webFetchRules, "web fetch rule")
  ownedBy(tables.permissionRequests, "request")
  ownedBy(tables.memories, "memory")
  ownedBy(tables.skills, "skill")
  ownedBy(tables.secrets, "secret")
  ownedBy(tables.servers, "server")
  ownedBy(tables.serverDefinitions, "server definition")
  ownedBy(tables.settings, "setting")
  ownedBy(tables.browserProfiles, "browser profile")
  ownedBy(tables.repos, "repository")
  ownedBy(tables.toolTiers, "tool's tier")
  ownedBy(tables.agentToolRules, "agent's instructions")
  ownedBy(tables.voiceChats, "chat")
  ownedBy(tables.toolGroupings, "tool's grouping")
  ownedBy(tables.vaultToolGroupAccess, "group level")
  ownedBy(tables.folderLevels, "folder level")

  if (tables.browserProfiles.length > 1) {
    throw problem("it holds more than one browser profile")
  }

  const pointsAt = (ref: string | null, known: Set<string>, what: string) => {
    if (ref !== null && !known.has(ref)) {
      throw problem(`${what} is missing`)
    }
  }

  const tokenKeys = new Set(
    tables.keyGrants
      .filter((grant) => grant.kind === "api_token")
      .map((grant) => grant.id),
  )

  const tokenGroups = new Set(
    tables.apiTokens.filter((token) => token.isGroup).map((token) => token.id),
  )

  for (const token of tables.apiTokens) {
    pointsAt(token.grantId, tokenKeys, "a token's key")
    pointsAt(token.deviceServerId, servers, "a phone's server")
    pointsAt(token.groupId, tokenGroups, "a token's group")

    if (token.isGroup && token.groupId !== null) {
      throw problem("a group of tokens is in another group")
    }
  }

  for (const link of tables.apiTokenServers) {
    pointsAt(link.tokenId, tokens, "a token")
    pointsAt(link.serverId, servers, "a server")
  }

  for (const link of tables.apiTokenSkills) {
    pointsAt(link.tokenId, tokens, "a token")
    pointsAt(link.skillId, skills, "a skill")
  }

  for (const level of tables.apiTokenToolAccess) {
    pointsAt(level.tokenId, tokens, "a token")
    pointsAt(level.serverId, servers, "a server")
  }

  for (const level of tables.vaultToolAccess) {
    pointsAt(level.serverId, servers, "a server")
  }

  for (const grouping of tables.toolGroupings) {
    pointsAt(grouping.serverId, servers, "a server")
  }

  for (const group of tables.toolGroups) {
    pointsAt(group.groupingId, groupings, "a grouping")
  }

  for (const level of tables.apiTokenToolGroupAccess) {
    pointsAt(level.tokenId, tokens, "a token")
    pointsAt(level.groupId, groups, "a group")
  }

  for (const level of tables.vaultToolGroupAccess) {
    pointsAt(level.groupId, groups, "a group")
  }

  for (const level of tables.folderLevels) {
    pointsAt(level.serverId, servers, "a store")
    pointsAt(level.tokenId, tokens, "a token")
  }

  for (const rule of tables.webFetchRules) {
    pointsAt(rule.tokenId, tokens, "a token")
  }

  for (const request of tables.permissionRequests) {
    pointsAt(request.tokenId, tokens, "a token")
    pointsAt(request.serverId, servers, "a server")
  }

  for (const memory of tables.memories) {
    pointsAt(memory.tokenId, tokens, "a token")
    pointsAt(memory.groupId, tokenGroups, "a memory's group")

    if (memory.visibility !== "group" && memory.groupId !== null) {
      throw problem("a memory no group keeps names one")
    }
  }

  for (const skill of tables.skills) {
    pointsAt(skill.tokenId, tokens, "a token")
    pointsAt(skill.groupId, tokenGroups, "a skill's group")

    if (skill.visibility !== "group" && skill.groupId !== null) {
      throw problem("a skill no group keeps names one")
    }

    if (skill.visibility === "shared" && skill.tokenId !== null) {
      throw problem("a shared skill names a token")
    }
  }

  for (const account of tables.oauthAccounts) {
    pointsAt(account.clientSecretId, secrets, "a Google client's secret")
    pointsAt(account.tokensId, secrets, "a Google sign-in's tokens")
  }

  for (const server of tables.servers) {
    pointsAt(server.accountId, accounts, "a server's Google sign-in")
    pointsAt(server.authSecretId, secrets, "a server's secret")
    pointsAt(server.oauthClientSecretId, secrets, "a server's client secret")
    pointsAt(server.oauthTokensId, secrets, "a server's OAuth tokens")
    pointsAt(server.signKeyIdSecretId, secrets, "a server's key id")
    pointsAt(server.signTokenSecretId, secrets, "a server's signing token")
    pointsAt(
      server.signTokenSecretSecretId,
      secrets,
      "a server's signing token secret",
    )
    pointsAt(server.definitionId, definitions, "a server's definition")
  }

  for (const header of tables.serverAuthHeaders) {
    pointsAt(header.serverId, servers, "a server")
    pointsAt(header.secretId, secrets, "a header's secret")
  }

  for (const tool of tables.tools) {
    pointsAt(tool.serverId, servers, "a server")
  }

  for (const spec of tables.openApiSpecs) {
    pointsAt(spec.serverId, servers, "a server")
  }

  for (const spec of tables.wrapperSpecs) {
    pointsAt(spec.serverId, servers, "a server")
  }

  for (const spec of tables.serviceSpecs) {
    pointsAt(spec.serverId, servers, "a server")
    pointsAt(spec.hostId, servers, "a service's SSH server")
    pointsAt(spec.registeredId, servers, "the server a service registered")
  }

  for (const root of tables.storageRoots) {
    pointsAt(root.serverId, servers, "a server")
    pointsAt(root.hostId, servers, "a storage root's SSH server")
  }

  for (const entry of tables.storageEntries) {
    pointsAt(entry.serverId, servers, "a stored file's store")
  }

  for (const exit of tables.exits) {
    pointsAt(exit.serverId, servers, "an exit's SSH server")
    pointsAt(exit.serviceId, servers, "an exit's service")
  }

  for (const repo of tables.repos) {
    pointsAt(repo.secretId, secrets, "a repository's secret")
  }

  for (const rule of tables.agentToolRules) {
    pointsAt(rule.serverId, servers, "the agent's instructions' server")
  }

  for (const tier of tables.toolTiers) {
    pointsAt(tier.definitionId, definitions, "a tier's definition")
    pointsAt(tier.serverId, servers, "a tier's server")

    if ((tier.definitionId === null) === (tier.serverId === null)) {
      throw problem("a tool's tier names neither or both of its places")
    }
  }

  for (const secret of tables.secrets) {
    pointsAt(secret.totpCompanionId, secrets, "a secret's one-time codes")
  }

  for (const site of tables.secretBrowserOrigins) {
    pointsAt(site.secretId, secrets, "a secret's site")
  }

  for (const scope of tables.secretScopes) {
    pointsAt(scope.secretId, secrets, "a secret's scope")
    pointsAt(scope.serverId, servers, "a server in a secret's scope")
  }

  for (const item of tables.repoItems) {
    pointsAt(item.repoId, repos, "a repository")
    pointsAt(item.skillId, skills, "a linked skill")
    pointsAt(item.serverId, servers, "a linked server")

    if ((item.skillId === null) === (item.serverId === null)) {
      throw problem("a linked item names no item, or two")
    }
  }

  for (const exclusion of tables.repoExclusions) {
    pointsAt(exclusion.repoId, repos, "a repository")
    pointsAt(exclusion.skillId, skills, "an excluded skill")
    pointsAt(exclusion.definitionId, definitions, "an excluded definition")

    if ((exclusion.skillId === null) === (exclusion.definitionId === null)) {
      throw problem("an excluded item names no item, or two")
    }
  }
}

/**
 * `revoked` holds the tokens a restore keeps revoked though the file has
 * them live (`carriedRevocations` in lib/core/backup.ts).
 */
/** A token's name in a file, or null when it does not open: shown hidden. */
function openedName(
  ctx: { vaultId: string; dek: Buffer },
  row: { id: string; plainName: string; sealedName: Uint8Array | null },
): string | null {
  try {
    return tokenName(ctx, row)
  } catch {
    return null
  }
}

export function previewOf(
  payload: ExportPayload,
  revoked: ReadonlyMap<string, Date> = new Map(),
  /**
   * The file's vault key, unwrapped with the password of its vault: what
   * opens the names sealed in it. Without it, sealed names are not shown.
   */
  dek: Buffer | null = null,
): ExportPreview {
  const { tables, host } = payload
  const ctx = dek ? { vaultId: payload.vault.id, dek } : null
  const tokens = tables.apiTokens
    .filter((token) => !token.isGroup)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((row): ExportedToken => ({
      name: ctx ? openedName(ctx, row) : row.sealedName ? null : row.plainName,
      prefix: row.prefix,
      createdAt: row.createdAt.toISOString(),
      status:
        row.revokedAt !== null
          ? "revoked"
          : revoked.has(row.id)
            ? "revoked_here"
            : "works",
    }))
  const ddns = host.find((row) => row.key === DDNS_CONFIG_KEY)
  const tls = host.find((row) => row.key === TLS_CONFIG_KEY)
  const update = host.find((row) => row.key === UPDATE_CONFIG_KEY)

  return {
    exportedAt: payload.exportedAt,
    pcp: payload.pcp,
    vaultName: payload.vault.name,
    publicUrl: payload.publicUrl,
    counts: {
      servers: tables.servers.filter((row) => row.kind === "mcp").length,
      endpoints: tables.servers.filter((row) => row.kind === "openapi").length,
      mailAccounts: tables.servers.filter(
        (row) => row.kind === "jmap" || row.kind === "imap",
      ).length,
      sshServers: tables.servers.filter((row) => row.kind === "ssh").length,
      services: tables.servers.filter((row) => row.kind === "service").length,
      calendarAccounts: tables.servers.filter((row) => row.kind === "caldav")
        .length,
      wrappers: tables.servers.filter((row) => row.kind === "wrapper").length,
      tools: tables.tools.length,
      secrets: tables.secrets.filter(
        (row) => row.kind === "text" || row.kind === "totp",
      ).length,
      tokens: tokens.filter((token) => token.status === "works").length,
      memories: tables.memories.length,
      skills: tables.skills.length,
      webFetchRules: tables.webFetchRules.length,
      pendingRequests: tables.permissionRequests.filter(
        (row) => row.status === "pending",
      ).length,
      browserSites: tables.browserProfiles[0]?.sites ?? 0,
    },
    tokens,
    host:
      ddns || tls || update
        ? {
            ddns: !!ddns,
            ddnsName: ddns ? ddnsNameOf(ddns.value) : null,
            https: !!tls,
            updateCheck: update ? updateCheckOf(update.value) : null,
          }
        : null,
  }
}

function updateCheckOf(value: string): boolean | null {
  try {
    const check = (JSON.parse(value) as { check?: unknown }).check
    return typeof check === "boolean" ? check : null
  } catch {
    return null
  }
}

function ddnsNameOf(value: string): string | null {
  try {
    return ddnsHostname(JSON.parse(value) as DdnsConfig)
  } catch {
    return null
  }
}

// ---- Coverage -------------------------------------------------------------

type Covers<Model, Row> = [Exclude<keyof Model, keyof Row>] extends [never]
  ? true
  : never

/**
 * Every column of each exported table has a field in its row schema. A
 * migration that adds one fails `pnpm typecheck` here until the format
 * carries it (see the top of the file for how).
 */
export const FORMAT_COVERS_SCHEMA: {
  vault: Covers<Vault, z.output<typeof VaultRow>>
  keyGrant: Covers<KeyGrant, z.output<typeof KeyGrantRow>>
  apiToken: Covers<ApiToken, z.output<typeof ApiTokenRow>>
  apiTokenServer: Covers<ApiTokenServer, z.output<typeof ApiTokenServerRow>>
  apiTokenSkill: Covers<ApiTokenSkill, z.output<typeof ApiTokenSkillRow>>
  apiTokenToolAccess: Covers<
    ApiTokenToolAccess,
    z.output<typeof ApiTokenToolAccessRow>
  >
  vaultToolAccess: Covers<VaultToolAccess, z.output<typeof VaultToolAccessRow>>
  webFetchRule: Covers<WebFetchRule, z.output<typeof WebFetchRuleRow>>
  permissionRequest: Covers<
    PermissionRequest,
    z.output<typeof PermissionRequestRow>
  >
  memory: Covers<Memory, z.output<typeof MemoryRow>>
  skill: Covers<Skill, z.output<typeof SkillRow>>
  secret: Covers<Secret, z.output<typeof SecretRow>>
  secretBrowserOrigin: Covers<
    SecretBrowserOrigin,
    z.output<typeof SecretBrowserOriginRow>
  >
  secretScope: Covers<SecretScope, z.output<typeof SecretScopeRow>>
  oauthAccount: Covers<OAuthAccount, z.output<typeof OAuthAccountRow>>
  server: Covers<McpServer, z.output<typeof McpServerRow>>
  serverDefinition: Covers<
    ServerDefinition,
    z.output<typeof ServerDefinitionRow>
  >
  serverAuthHeader: Covers<
    ServerAuthHeader,
    z.output<typeof ServerAuthHeaderRow>
  >
  tool: Covers<McpTool, z.output<typeof McpToolRow>>
  openApiSpec: Covers<OpenApiSpec, z.output<typeof OpenApiSpecRow>>
  wrapperSpec: Covers<WrapperSpec, z.output<typeof WrapperSpecRow>>
  serviceSpec: Covers<ServiceSpec, z.output<typeof ServiceSpecRow>>
  storageRoot: Covers<StorageRoot, z.output<typeof StorageRootRow>>
  storageEntry: Covers<StorageEntry, z.output<typeof StorageEntryRow>>
  exit: Covers<Exit, z.output<typeof ExitRow>>
  repo: Covers<Repo, z.output<typeof RepoRow>>
  repoItem: Covers<RepoItem, z.output<typeof RepoItemRow>>
  repoExclusion: Covers<RepoExclusion, z.output<typeof RepoExclusionRow>>
  toolTier: Covers<ToolTier, z.output<typeof ToolTierRow>>
  agentToolRule: Covers<AgentToolRule, z.output<typeof AgentToolRuleRow>>
  voiceChat: Covers<VoiceChat, z.output<typeof VoiceChatRow>>
  toolGrouping: Covers<ToolGrouping, z.output<typeof ToolGroupingRow>>
  toolGroup: Covers<ToolGroup, z.output<typeof ToolGroupRow>>
  apiTokenToolGroupAccess: Covers<
    ApiTokenToolGroupAccess,
    z.output<typeof ApiTokenToolGroupAccessRow>
  >
  vaultToolGroupAccess: Covers<
    VaultToolGroupAccess,
    z.output<typeof VaultToolGroupAccessRow>
  >
  folderLevel: Covers<FolderLevel, z.output<typeof FolderLevelRow>>
  setting: Covers<Setting, z.output<typeof SettingRow>>
  browserProfile: Covers<BrowserProfile, z.output<typeof BrowserProfileRow>>
  hostSetting: Covers<HostSetting, z.output<typeof HostSettingRow>>
} = {
  vault: true,
  keyGrant: true,
  apiToken: true,
  apiTokenServer: true,
  apiTokenSkill: true,
  apiTokenToolAccess: true,
  vaultToolAccess: true,
  webFetchRule: true,
  permissionRequest: true,
  memory: true,
  skill: true,
  secret: true,
  secretBrowserOrigin: true,
  secretScope: true,
  oauthAccount: true,
  server: true,
  serverDefinition: true,
  serverAuthHeader: true,
  tool: true,
  openApiSpec: true,
  wrapperSpec: true,
  serviceSpec: true,
  storageRoot: true,
  storageEntry: true,
  exit: true,
  repo: true,
  repoItem: true,
  repoExclusion: true,
  toolTier: true,
  agentToolRule: true,
  voiceChat: true,
  toolGrouping: true,
  toolGroup: true,
  apiTokenToolGroupAccess: true,
  vaultToolGroupAccess: true,
  folderLevel: true,
  setting: true,
  browserProfile: true,
  hostSetting: true,
}
