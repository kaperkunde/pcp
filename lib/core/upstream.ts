import { authOf, searxngSearchUrl } from "@kaperkunde/mcp/web"
import type { Readable } from "node:stream"
import { randomBytes } from "node:crypto"
import { isIP } from "node:net"

import { checkRateLimit } from "@kaperkunde/security"
import {
  auth,
  Client,
  discoverAuthorizationServerMetadata,
  extractWWWAuthenticateParams,
  InsufficientScopeError,
  ProtocolError,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type AuthProvider,
  type CallToolResult,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type FetchLike,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client"

import { storeTools, type SyncResult } from "./catalogue"
import type { VaultContext } from "./context"
import { asBytes, decryptString, encryptString } from "./crypto"
import { db } from "./db"
import { admitSecretUse } from "./browser-secrets"
import { callBrowserTool } from "./browser/call"
import { syncBrowserTools } from "./browser/server"
import { isOwnerNeeded, type SecretTyper } from "./browser/types"
import {
  callEndpointTool,
  downloadSpec,
  generateEndpointTools,
  syncEndpointTools,
} from "./endpoints"
import { invalid, isPcpError, notFound, PcpError } from "./errors"
import { callCalendarTool, syncCalendarTools } from "./caldav/accounts"
import { callMailTool, syncMailTools } from "./mail/accounts"
import { callDeviceTool } from "./voice/device/dispatch"
import { syncDeviceTools } from "./voice/device/server"
import {
  callVoiceSettingsTool,
  syncVoiceSettingsTools,
} from "./voice/settings-server"
import { callLogTool, syncLogTools } from "./log-server/server"
import { callSupportTool, syncSupportTools } from "./support/server"
import type { MailCredential } from "./mail/types"
import { fakeGitHubAllowed, type GitHubCredential } from "./repos/github"
import { GITHUB_SIGNIN_SECRET } from "./repos/limits"
import {
  ensureSshConnection,
  openChannel,
  openChannelsTo,
  openSftp,
  sshConnectionAddress,
  sshExec,
  type SshIdentity,
} from "./ssh/client"
import { convertStoreStep, type ConversionStep } from "./storage/convert"
import { deliverStoreUploads, type Delivery } from "./store-uploads"
import { type OpenedFile, type StorageFolder } from "./storage/files"
import { zipStore } from "./storage/zip"
import {
  callStorageTool,
  isLocalStore,
  loadStorageRoot,
  localConnect,
  openStoreFolder,
  syncStorageTools,
  unreachableReason,
  withFolder,
  type LoadedStorage,
  type StorageConnect,
  type StoreMode,
} from "./storage/roots"
import {
  folderNames,
  loadStoreLevels,
  namedPass,
  pathGuard,
  type FolderPass,
  type PathGuard,
} from "./storage/folder-levels"
import { remoteFs } from "./storage/sftp"
import {
  makeExitDialer,
  proxiedTransport,
  type ExitDialer,
  type ExitTransport,
} from "./exits/dial"
import { assertExitOn, deleteExit, getExit, type ExitView } from "./exits/exits"
import type { ProxyAuth } from "./exits/handshake"
import { browserExits } from "./exits/use"
import { callSshTool, sshTarget, syncSshTools } from "./ssh/hosts"
import { effectiveLevel, loadToolAccess } from "./tool-access"
import {
  EXIT_PUBLISH_ADDRESS,
  imageRepository,
  pcpEnv,
  serviceOrigin,
  type ServiceDefinition,
} from "./services/definition"
import type {
  ContainerAction,
  ServiceEnv,
  ServiceHost,
} from "./services/engine"
import { containerLogs } from "./services/engine"
import {
  callServiceTool,
  EXIT_PROXY_USER,
  launchServiceOn,
  loadService,
  prepareLaunch,
  reconcileServicesWith,
  failedWords,
  haveImage,
  lookAtFolders,
  publishedWords,
  KeptFailedLaunch,
  recreateServiceOn,
  runningImage,
  relaunchFailedOn,
  saveFailedService,
  removeServiceOn,
  serviceActionOn,
  serviceBehind,
  serviceDial,
  servicesUsingSecret,
  serviceStatusOn,
  startOnDemand,
  statusWords,
  stoppedServiceMessage,
  syncServiceTools,
  runsBeside,
  updatedDefinition,
  writeServiceDefinition,
  type LaunchResult,
  type LoadedService,
  type ReconcileRun,
  type ServiceAccess,
  type ServiceLaunchInput,
  type ServiceStatus,
  type ServiceUpdateChoice,
} from "./services/services"
import { settleLaunch } from "./services/proposals"
import { checkServiceFolders, type ServiceFolders } from "./services/folders"
import { newerImageOn, type NewerImage } from "./services/updates"
import {
  changeLog,
  checkChoice,
  failedReason,
  holdImage,
  lookForImage,
  readUpdates,
  recorded,
  recordOwnUpdate,
  sameChoice,
  writeChoice,
  type HeldImage,
  type UpdateLook,
  type UpdateRecord,
} from "./services/auto-updates"
import {
  BesideFailed,
  sendsSameHeader,
  settleBeside,
  updateBeside,
} from "./services/beside"
import {
  giveHeader,
  headerOnly,
  type RegisterAuthChange,
  requireSentAsShown,
} from "./services/register-auth"
import {
  requireBasis,
  requireChangeable,
  ownRegisterAuth,
  restoreService,
  writePcpAccess,
  writeServiceChange,
  writeServiceFolders,
  type ServiceChange,
} from "./services/changes"
import {
  bindGeneratedEnv,
  dropGeneratedSecrets,
  dropUnusedGeneratedSecrets,
  generatedSecretsOf,
  makeGeneratedSecrets,
  type MadeSecret,
} from "./services/generated"
import {
  checkPcpAccess,
  definitionWithPcp,
  dropPcpAccess,
  followPcpVariable,
  makePcpAccess,
  revokePcpAccess,
  serviceShortName,
  type PcpAccess,
  type PcpVariables,
} from "./services/pcp-access"
import {
  dropPublication,
  makePublication,
  publicationView,
  sealPublications,
  type IdentityOf,
} from "./services/publication"
import {
  HEALTH_INTERVAL_MS,
  HEALTH_WAIT_MS,
  SERVICE_UPDATE_CHECK_BUDGET_MS,
  SERVICE_UPDATE_CHECK_INTERVAL_MS,
  SERVICE_UPDATE_NOW_INTERVAL_MS,
  SIGNIN_CALL_TIMEOUT_MS,
} from "./services/limits"
import {
  checkSigninCode,
  finishProblem,
  signinTools,
  readSignin,
  scrubCode,
  signinTarget,
  statusReadable,
  startSignin,
  type SigninCall,
  type SigninStart,
  type SigninState,
  type SigninTarget,
} from "./services/signin"
import {
  AddressBlockedError,
  isOwnAddress,
  isPublicAddress,
  privateAddressesAllowed,
} from "./openapi/address"
import { makeRedactor } from "./openapi/redact"
import { gateServerCall } from "./gate"
import { httpThrottle, withThrottle, type Throttle } from "./throttle-signal"
import { paceEmbeddings } from "./pacing"
import { PACING_DEADLINE_MARGIN_MS, type PaceRange } from "./pacing/limits"
import { pacingNow } from "./pacing/pace"
import { VOYAGE_EMBEDDINGS_URL } from "./constants"
import { embeddingsUrl, type EmbeddingsConfig } from "./embeddings/config"
import {
  agentBaseUrl,
  chatCompletionsUrl,
  type AiAgentConfig,
} from "./agent/config"
import { AgentError, type ChatEndpoint } from "./agent/client"
import { reportsUrl, SupportError, type SupportEndpoint } from "./support/send"
import {
  VisionError,
  visionBaseUrl,
  type VisionConfig,
} from "./capabilities/vision"
import { EMBED_PACE_WAIT_MS } from "./embeddings/limits"
import {
  requestEmbeddings,
  type EmbeddingProvider,
  type EmbeddingsRequest,
} from "./embeddings/provider"
import { checkedFetch, type SendOptions } from "./openapi/transport"
import { linkLastText, markdownLink } from "./owner-link"
import { PublicOnlyRefusal, withPublicOnlyLink } from "./public-only"
import {
  applyAuthorizeParams,
  applySignInDefaults,
  oauthRedirectUrl,
  registrationMetadata,
  signInDefaults,
  type RecordedRegistration,
  tokenLifetime,
} from "./oauth-client"
import {
  deleteManagedSecret,
  readSecretValue,
  readTypedLogin,
  readTypedValue,
  revealSecret,
  writeManagedSecret,
} from "./secrets"
import {
  clearAlertAfterSuccess,
  extraAuthHeaders,
  isCalendarKind,
  isDeviceKind,
  isMailKind,
  isServiceKind,
  isSshKind,
  isStorageKind,
  isLogKind,
  isSupportKind,
  isVoiceKind,
  kindNoun,
  renderAuthValue,
  setServerStatus,
  putBackMcpCredential,
} from "./servers"
import {
  appendRequestLog,
  noteExitUsed,
  noteSecretTyped,
  VOICE_KEY_LOG_TOOL,
} from "./request-log"
import { resolveHandles } from "./result-handles"
import type { BytesKeeper, ResultKeeper, ResultOpener } from "./tool-results"
import { TOOL_NAME_SELECT, toolName } from "./tool-rows"
import { isToolName } from "./tools/define"
import { familyError } from "./tools/family"
import {
  MAX_ICON_SRC_CHARS,
  MAX_OUTPUT_SCHEMA_CHARS,
  MAX_TOOL_ICONS,
} from "./tools/limits"
import { applyPendingAccess } from "./proposed-access"
import { PCP_VERSION } from "./version"
import {
  answerGoogleElicitation,
  declinedMessage,
  unansweredRequest,
} from "./google/approval"
import { googleEndpoints, googleFetch } from "./google/endpoints"
import { insufficientScope, missingPermission } from "./google/permission"
import { withListDefaults } from "./google/wire"
import {
  RECONNECT_MESSAGE,
  requireGoogleAccountById,
  syncBoundServers,
  writeGoogleAccount,
  type GoogleAccount,
} from "./google/meta"
import { syncWrapperTools } from "./wrappers/catalogue"
import type { WebSearchConfig } from "./websearch/config"
import { PROVIDER_INFO } from "./websearch/providers"
import type { PreparedSearch } from "./websearch/request"
import {
  findPlaceholders,
  matchGrant,
  placeValues,
  scrubResult,
  type SecretGrant,
} from "./wrappers/placeholders"
import { SECRET_META_SELECT, secretName } from "./secret-meta"
import { resolveSecretRef } from "./secret-refs"
import { SETTING_USES } from "./secret-uses"
import { findServer, type OpenServer, writeServer } from "./server-meta"
import { needsSignInMessage, requireSecureSignIn } from "./sign-in-failure"
import { checkJwtValues, type JwtValues } from "./signing/config"
import { storedJwtValues, storedSigning } from "./signing/rows"
import { makeSigner, type RequestSigner } from "./signing/signer"
import type { ChatGateway } from "./voice/chat-config"
import { chatTarget } from "./voice/chat-target"
import {
  noteVoiceHandoff,
  requireVoiceProvider,
  type VoiceProvider,
} from "./voice/config"
import type { VoiceScope } from "./voice/device-token"
import { VoiceError } from "./voice/errors"
import { KEY_HANDOFF_RATE } from "./voice/limits"
import {
  orqOrigin,
  VOICE_KIND_INFO,
  type VoiceAuth,
  type VoiceDriver,
} from "./voice/providers"
import {
  type SpeechEndpoint,
  voiceTarget,
  type VoiceTarget,
} from "./voice/target"
import { featureOn, requireFeature } from "./edition"
import { familyNotInEdition } from "./tools/family"
import { offServers } from "./off-servers"

/**
 * Talking to the servers in the registry: opening a connection with the
 * right credentials, reading their tool lists and calling their tools. API
 * endpoints (kind "openapi") branch off to lib/core/endpoints.ts, which
 * makes plain HTTP calls with the header this module builds; mail accounts
 * (kinds "jmap" and "imap") to lib/core/mail/accounts.ts, with the header
 * or login this module builds, or an OAuth token it renews; calendar
 * accounts (kind "caldav") to lib/core/caldav/accounts.ts, the same way;
 * SSH servers (kind "ssh") to lib/core/ssh/hosts.ts, with PCP's key for the
 * server, decrypted here; services (kind "service") to
 * lib/core/services/, with a way to run commands on their SSH server and
 * their variables' values (ServiceAccess), built here; storage roots (kind
 * "storage") to lib/core/storage/, with a way to open an SFTP session on
 * their SSH server (StorageConnect), built here with PCP's key. Linked
 * repositories' GitHub client
 * (lib/core/repos/github.ts) gets its Authorization header from
 * githubCredential, the same way, and search's embeddings provider
 * (lib/core/embeddings/) its header from embeddingProvider.
 *
 * Credentials are decrypted here, used for the one connection and dropped.
 * Nothing in this module returns a secret to a caller.
 */

export const PCP_CLIENT_INFO = { name: "pcp", version: PCP_VERSION }

const CONNECT_TIMEOUT_MS = 20_000
const CALL_TIMEOUT_MS = 120_000
const OAUTH_STATE_TTL_MS = 15 * 60 * 1000

export function managedSecretName(server: Pick<OpenServer, "id">): string {
  return `oauth/${server.id}`
}

/**
 * An OAuth server without a live token set: never connected, disconnected,
 * or its refresh failed (the provider clears oauthConnectedAt then).
 */
export function needsConnecting(
  server: Pick<OpenServer, "authType" | "oauthConnectedAt">,
): boolean {
  return (
    (server.authType === "oauth" || server.authType === "google") &&
    server.oauthConnectedAt === null
  )
}

/** Where the owner's browser starts connecting an OAuth server. */
export function oauthStartUrl(publicUrl: string, serverId: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/api/servers/${serverId}/oauth/start`
}

/** What an authorization in flight needs on the callback leg. */
type FlowState = {
  verifier?: string
  discovery?: OAuthDiscoveryState
}

type OAuthStore = {
  client?: StoredOAuthClientInformation
  /**
   * What PCP sent when it registered `client`: the redirect address. Rows
   * from before it was recorded have none, and the client is then judged by
   * what the server echoed back, or not at all.
   */
  clientRegistration?: RecordedRegistration
  /**
   * The authorization server the owner's own client was first used with.
   * The SDK refuses to send the client to any other (SEP-2352), so a server
   * that later points somewhere else never gets the client secret.
   */
  clientIssuer?: { clientId: string; issuer: string }
  tokens?: StoredOAuthTokens
  tokensSavedAt?: string
}

/**
 * The SDK's view of PCP as an OAuth client for one server. Registration and
 * tokens live in a managed secret; the PKCE verifier of an authorization in
 * flight lives in an OAuthState row keyed by the state parameter, so the
 * callback (a different request) can find it.
 */
export class PcpOAuthProvider implements OAuthClientProvider {
  /** Set when the flow needs the person's browser: where to send it. */
  authorizationUrl: URL | null = null

  /**
   * Set when a renewal found the server at another authorization server than
   * the one PCP is signed in to, as its own metadata says: only the owner can
   * sign in there.
   */
  issuerMoved = false

  /**
   * An API endpoint's token is not bound to a resource (RFC 8707): the
   * schema names no resource identifier, and providers that do not know the
   * parameter can refuse it. Left undefined for MCP servers, where the SDK
   * uses the resource their metadata names.
   */
  validateResourceURL?: OAuthClientProvider["validateResourceURL"]

  constructor(
    private readonly ctx: VaultContext,
    private readonly server: OpenServer,
    private readonly options: {
      redirectUrl: string
      publicUrl: string
      stateId?: string
      /**
       * PCP's client metadata document, offered as the client ID. Set only
       * when startOAuth chose it (lib/core/oauth-client.ts says when).
       */
      clientMetadataUrl?: string
      /** Set for the retry after a provider refused the shared registration. */
      uniqueNonce?: string
      /**
       * Set for a renewal (renewOAuthTokens): the refresh token it spends.
       * What comes of it is written only while PCP still holds that one, so
       * it never undoes a sign-in, or a disconnect, of the owner's meanwhile.
       */
      renews?: string
    },
  ) {
    this.renews = options.renews

    if (server.kind === "openapi") {
      this.validateResourceURL = async () => undefined
    }
  }

  get redirectUrl(): string {
    return this.options.redirectUrl
  }

  get clientMetadataUrl(): string | undefined {
    return this.options.clientMetadataUrl
  }

  get clientMetadata(): OAuthClientMetadata {
    return registrationMetadata({
      publicUrl: this.options.publicUrl,
      redirectUrl: this.options.redirectUrl,
      version: PCP_CLIENT_INFO.version,
      confidential: Boolean(this.server.oauthClientSecretId),
      scope: this.server.oauthScope,
      ...(this.options.uniqueNonce
        ? {
            unique: {
              host: new URL(this.options.publicUrl).host,
              serverId: this.server.id,
              nonce: this.options.uniqueNonce,
            },
          }
        : {}),
    })
  }

  /**
   * Interactive when started from the owner's browser (a state id names
   * the authorization in flight). A gateway call or a tool refresh has no
   * browser to send anywhere: without tokens it stops as "needs
   * connecting" rather than starting a flow nobody can finish.
   */
  private get interactive(): boolean {
    return Boolean(this.options.stateId)
  }

  state(): string {
    return this.options.stateId ?? ""
  }

  async clientInformation(info?: {
    issuer?: string
  }): Promise<StoredOAuthClientInformation | undefined> {
    const client = await this.heldClient()
    const issuer = (client as { issuer?: unknown } | undefined)?.issuer

    // The SDK drops a client bound to another authorization server (SEP-2352)
    // and registers a new one, which only the owner's browser may do. Without
    // metadata the issuer is a guess, so a server that is down looks the same.
    if (
      !this.interactive &&
      info?.issuer !== undefined &&
      typeof issuer === "string" &&
      bareIssuer(issuer) !== bareIssuer(info.issuer)
    ) {
      this.issuerMoved =
        this.pendingDiscovery?.authorizationServerMetadata?.issuer !== undefined
      throw new UnauthorizedError(
        `${this.server.name} needs to be connected in PCP.`,
      )
    }

    return client
  }

  private async heldClient(): Promise<
    StoredOAuthClientInformation | undefined
  > {
    if (this.server.oauthClientId) {
      const { clientIssuer } = await this.readStore()

      return {
        client_id: this.server.oauthClientId,
        ...(clientIssuer?.clientId === this.server.oauthClientId
          ? { issuer: clientIssuer.issuer }
          : {}),
        ...(this.server.oauthClientSecretId
          ? {
              client_secret: await readSecretValue(
                this.ctx,
                this.server.oauthClientSecretId,
              ),
            }
          : {}),
      }
    }

    const { client } = await this.readStore()

    // Without the owner's browser nothing can be signed in to, so there is
    // nothing to register for either: say it needs connecting rather than
    // register in the background (or fail to, on a server that does not
    // allow it).
    if (!client && !this.interactive) {
      throw new UnauthorizedError(
        `${this.server.name} needs to be connected in PCP.`,
      )
    }

    return client
  }

  /** The client PCP registered earlier (dynamically or by its document). */
  async storedClient(): Promise<StoredOAuthClientInformation | undefined> {
    return this.server.oauthClientId
      ? undefined
      : (await this.readStore()).client
  }

  /** Whether the sign-in a renewal is for was replaced or ended meanwhile. */
  private async superseded(): Promise<boolean> {
    return (
      this.renews !== undefined &&
      (await this.readStore()).tokens?.refresh_token !== this.renews
    )
  }

  async saveClientInformation(
    clientInformation: StoredOAuthClientInformation,
  ): Promise<void> {
    if (await this.superseded()) {
      return
    }

    if (this.server.oauthClientId) {
      // Only the stamp of which authorization server it belongs to; the
      // client itself is the owner's settings.
      const { client_id: clientId, issuer } = clientInformation

      if (
        clientId === this.server.oauthClientId &&
        typeof issuer === "string"
      ) {
        await this.updateStore((store) => ({
          ...store,
          clientIssuer: { clientId, issuer },
        }))
      }

      return
    }

    await this.updateStore((store) => ({
      ...store,
      client: clientInformation,
      // Only a new client records the address; the SDK also saves the same
      // one again to stamp its issuer, which says nothing new about it.
      clientRegistration:
        store.client?.client_id === clientInformation.client_id
          ? store.clientRegistration
          : { redirectUri: this.options.redirectUrl },
    }))
  }

  /** The client PCP registered, and what it recorded with it. */
  async registration(): Promise<{
    client: StoredOAuthClientInformation
    recorded: RecordedRegistration | undefined
  } | null> {
    const { client, clientRegistration } = await this.readStore()

    return this.server.oauthClientId || !client
      ? null
      : { client, recorded: clientRegistration }
  }

  /**
   * Forgets the client PCP registered, and the tokens made with it, so the
   * next sign-in registers afresh. The owner's own client is never touched.
   */
  async forgetRegisteredClient(): Promise<void> {
    if (this.server.oauthClientId) {
      return
    }

    await this.updateStore((store) => {
      const {
        client: _client,
        clientRegistration: _registration,
        tokens: _tokens,
        tokensSavedAt: _savedAt,
        ...rest
      } = store

      return rest
    })
    await db().mcpServer.update({
      where: { id: this.server.id },
      data: { oauthConnectedAt: null },
    })
  }

  async tokens(): Promise<StoredOAuthTokens | undefined> {
    const { tokens } = await this.readStore()

    // The SDK tries again after a refusal: never with the refresh token of a
    // sign-in the owner made meanwhile, which it would spend.
    if (
      this.renews !== undefined &&
      tokens &&
      tokens.refresh_token !== this.renews
    ) {
      throw new UnauthorizedError(
        `${this.server.name}'s sign-in was replaced while it was renewed.`,
      )
    }

    return tokens
  }

  async tokenSet(): Promise<{
    tokens: StoredOAuthTokens | undefined
    savedAt: string | undefined
    /** The authorization server the client is bound to, when known. */
    issuer: string | undefined
  }> {
    const store = await this.readStore()
    const issuer =
      store.clientIssuer?.issuer ??
      (store.client as { issuer?: unknown } | undefined)?.issuer
    return {
      tokens: store.tokens,
      savedAt: store.tokensSavedAt,
      issuer: typeof issuer === "string" ? issuer : undefined,
    }
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    if (await this.superseded()) {
      return
    }

    await this.updateStore((store) => ({
      ...store,
      tokens,
      tokensSavedAt: new Date().toISOString(),
    }))

    if (this.renews !== undefined) {
      this.renews = tokens.refresh_token
    }

    await db().mcpServer.update({
      where: { id: this.server.id },
      data: { oauthConnectedAt: new Date() },
    })
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.interactive) {
      throw new UnauthorizedError(
        `${this.server.name} needs to be connected in PCP.`,
      )
    }

    // The owner's browser, or the desktop app's window, is sent here, and
    // the address is whatever the server published: only a web page, as for
    // an endpoint's sign-in, never a file share or another app's scheme.
    if (
      authorizationUrl.protocol !== "https:" &&
      authorizationUrl.protocol !== "http:"
    ) {
      throw new PcpError(
        "upstream",
        `${this.server.name}'s sign-in address is not an http:// or https:// address, so PCP does not open it.`,
      )
    }

    this.authorizationUrl = applySignInDefaults(
      applyAuthorizeParams(authorizationUrl, this.server.oauthAuthorizeParams),
    )
  }

  /**
   * Discovery results (which authorization server the flow is bound to)
   * are kept with the PKCE verifier, so the callback leg can check the
   * code came from the server the redirect went to (SEP-2352).
   */
  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    // Before the owner is sent to sign in, and before a client is registered.
    if (this.interactive) {
      requireSecureSignIn(this.server, state)
    }

    this.pendingDiscovery = state

    if (this.interactive) {
      await this.writeFlowState({ discovery: state })
    }
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const saved = this.interactive
      ? ((await this.readFlowState())?.discovery ?? this.pendingDiscovery)
      : this.pendingDiscovery
    // An endpoint's sign-in is the one its owner approved, never discovered:
    // what an authorization server published is taken only when it names
    // those same addresses (verifiedEndpointDiscovery), and adds what the
    // schema cannot say, such as where PCP registers itself.
    const fixed = endpointDiscovery(this.server)

    if (fixed) {
      return saved &&
        endpointAddressesMatch(saved.authorizationServerMetadata, this.server)
        ? saved
        : fixed
    }

    return saved
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    if (!this.interactive) {
      return
    }

    await this.writeFlowState({ verifier: codeVerifier })
  }

  async codeVerifier(): Promise<string> {
    const flow = await this.readFlowState()

    if (!flow?.verifier) {
      throw new PcpError(
        "state",
        "This authorization has expired. Start again.",
      )
    }

    return flow.verifier
  }

  private pendingDiscovery: OAuthDiscoveryState | undefined
  private renews: string | undefined

  private async readFlowState(): Promise<FlowState | null> {
    const id = this.state()
    const row = id ? await db().oAuthState.findUnique({ where: { id } }) : null

    if (!row || row.serverId !== this.server.id) {
      return null
    }

    try {
      return JSON.parse(
        decryptString(
          this.ctx.dek,
          Buffer.from(row.codeVerifier),
          `oauth-state:${id}`,
        ),
      ) as FlowState
    } catch {
      return null
    }
  }

  private async writeFlowState(patch: Partial<FlowState>): Promise<void> {
    const id = this.state()
    const next: FlowState = {
      ...((await this.readFlowState()) ?? {}),
      ...(this.pendingDiscovery ? { discovery: this.pendingDiscovery } : {}),
      ...patch,
    }
    const blob = asBytes(
      encryptString(this.ctx.dek, JSON.stringify(next), `oauth-state:${id}`),
    )
    const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS)

    await db().oAuthState.upsert({
      where: { id },
      create: {
        id,
        serverId: this.server.id,
        codeVerifier: blob,
        redirectUri: this.options.redirectUrl,
        expiresAt,
      },
      update: { codeVerifier: blob, expiresAt },
    })
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (
      scope === "verifier" ||
      scope === "discovery" ||
      (await this.superseded())
    ) {
      return
    }

    await this.updateStore((store) => {
      const next = { ...store }

      if (scope === "tokens" || scope === "all") {
        delete next.tokens
        delete next.tokensSavedAt
      }

      if (
        (scope === "client" || scope === "all") &&
        !this.server.oauthClientId
      ) {
        delete next.client
        delete next.clientRegistration
      }

      return next
    })

    if (scope === "tokens" || scope === "all") {
      await db().mcpServer.updateMany({
        where: { id: this.server.id },
        data: { oauthConnectedAt: null },
      })
    }
  }

  private async readStore(): Promise<OAuthStore> {
    if (!this.server.oauthTokensId) {
      return {}
    }

    try {
      return JSON.parse(
        await revealSecret(this.ctx, this.server.oauthTokensId),
      ) as OAuthStore
    } catch {
      return {}
    }
  }

  private async updateStore(
    change: (store: OAuthStore) => OAuthStore,
  ): Promise<void> {
    const next = change(await this.readStore())
    const { id } = await writeManagedSecret(this.ctx, {
      name: managedSecretName(this.server),
      description: `OAuth tokens PCP holds for ${this.server.name}.`,
      value: JSON.stringify(next),
    })

    if (this.server.oauthTokensId !== id) {
      this.server.oauthTokensId = id
      await db().mcpServer.update({
        where: { id: this.server.id },
        data: { oauthTokensId: id },
      })
    }
  }
}

/** An issuer without the one trailing slash the SDK looks past as well. */
function bareIssuer(issuer: string): string {
  return issuer.endsWith("/") ? issuer.slice(0, -1) : issuer
}

/**
 * An API endpoint's sign-in, as discovery would have found it: the addresses
 * stored from its schema's oauth2 flow when the owner approved it. There is
 * no issuer: a schema names addresses, not the server's identity, so the SDK
 * takes the sign-in address's origin as the authorization server, which is
 * also what the owner's client is bound to (SEP-2352). And a resource of the
 * API's own address, so the SDK does not look for metadata the API does not
 * publish.
 */
export function endpointDiscovery(
  server: Pick<
    OpenServer,
    "kind" | "url" | "oauthAuthorizationUrl" | "oauthTokenUrl"
  >,
): OAuthDiscoveryState | undefined {
  if (
    server.kind !== "openapi" ||
    !server.oauthAuthorizationUrl ||
    !server.oauthTokenUrl
  ) {
    return undefined
  }

  return {
    authorizationServerUrl: new URL(server.oauthAuthorizationUrl).origin,
    authorizationServerMetadata: {
      authorization_endpoint: server.oauthAuthorizationUrl,
      token_endpoint: server.oauthTokenUrl,
      response_types_supported: ["code"],
    } as OAuthDiscoveryState["authorizationServerMetadata"],
    resourceMetadata: { resource: server.url },
  }
}

/**
 * Whether metadata an authorization server published names the sign-in and
 * token addresses an endpoint was approved with, and no others. PCP signs in
 * only where the owner saw, so this is the test for taking anything else the
 * metadata says.
 */
export function endpointAddressesMatch(
  metadata:
    { authorization_endpoint?: string; token_endpoint?: string } | undefined,
  server: Pick<OpenServer, "oauthAuthorizationUrl" | "oauthTokenUrl">,
): boolean {
  const same = (given: string | undefined, approved: string | null) => {
    try {
      return (
        given !== undefined &&
        approved !== null &&
        new URL(given).href === new URL(approved).href
      )
    } catch {
      return false
    }
  }

  return (
    same(metadata?.authorization_endpoint, server.oauthAuthorizationUrl) &&
    same(metadata?.token_endpoint, server.oauthTokenUrl)
  )
}

/**
 * An endpoint's sign-in, with what its authorization server publishes about
 * itself (RFC 8414) when that agrees with the addresses the owner approved:
 * the registration endpoint, the client authentication methods, the scopes.
 * That is how PCP finds out a provider lets it register itself, which an
 * OpenAPI schema has no way to say. Metadata that names other addresses is
 * not used; `elsewhere` says where it pointed, for the owner. Anything that
 * goes wrong reading it leaves the approved sign-in as it was. The request
 * goes under the endpoint's address rule, like its other OAuth requests.
 */
export async function verifiedEndpointDiscovery(
  server: OpenServer,
  fixed: OAuthDiscoveryState,
): Promise<{
  discovery: OAuthDiscoveryState
  elsewhere: { authorization: string; token: string } | null
}> {
  let metadata: Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>

  try {
    metadata = await discoverAuthorizationServerMetadata(
      fixed.authorizationServerUrl,
      { fetchFn: serverFetch(server) },
    )
  } catch {
    return { discovery: fixed, elsewhere: null }
  }

  if (!metadata) {
    return { discovery: fixed, elsewhere: null }
  }

  if (endpointAddressesMatch(metadata, server)) {
    return {
      discovery: { ...fixed, authorizationServerMetadata: metadata },
      elsewhere: null,
    }
  }

  return {
    discovery: fixed,
    elsewhere: {
      authorization: String(metadata.authorization_endpoint),
      token: String(metadata.token_endpoint),
    },
  }
}

/**
 * An address a public-only MCP server may reach: a public one, and never
 * PCP's own.
 */
function publicServerAddress(address: string, port: number): boolean {
  return isPublicAddress(address) && !isOwnAddress(address, port)
}

/**
 * How PCP talks to a server under its address rule: an MCP server's
 * requests and the OAuth requests of either kind. A public-only server (one
 * an assistant proposed, until the owner allows private addresses) reaches
 * public addresses only, checked as the socket connects (see
 * openapi/transport.ts). An endpoint follows no redirect, like its calls. An
 * MCP server's own requests follow one within its origin only, which is the
 * SDK transport's rule and applies with or without a fetch from here; its
 * OAuth lookups follow them as fetch does, each hop checked again.
 * Undefined means the SDK's own fetch.
 *
 * On a hosted PCP (no private addresses, lib/core/edition.ts) every server
 * is public-only, whatever its switch says: one the owner added, one from
 * before, one a restore brought. Any other kind that asks gets the checked
 * fetch too, following redirects as fetch would, each hop checked again.
 */
export function serverFetch(
  server: Pick<OpenServer, "kind" | "publicOnly">,
): FetchLike | undefined {
  const hosted = !privateAddressesAllowed()

  if (!server.publicOnly && !hosted) {
    return undefined
  }

  if (server.kind === "openapi") {
    return checkedFetch({ publicOnly: true })
  }

  if (server.kind !== "mcp" && !hosted) {
    return undefined
  }

  const checked = checkedFetch(
    { publicOnly: true, addressCheck: publicServerAddress },
    { followRedirects: true },
  )

  return async (url, init) => {
    try {
      return await checked(url, init)
    } catch (error) {
      throw error instanceof AddressBlockedError
        ? new AddressBlockedError(error.host, error.address, "server")
        : error
    }
  }
}

/**
 * serverFetch for a lookup that must not be led anywhere: a redirect is not
 * followed (it comes back as the 3xx, which the caller treats as a failure),
 * under the same address rule. Used to read the metadata a server's 401
 * points to.
 */
export function unredirectedServerFetch(
  server: Pick<OpenServer, "publicOnly">,
): FetchLike {
  if (server.publicOnly || !privateAddressesAllowed()) {
    const checked = checkedFetch({
      publicOnly: true,
      addressCheck: publicServerAddress,
    })

    return async (url, init) => {
      try {
        return await checked(url, init)
      } catch (error) {
        throw error instanceof AddressBlockedError
          ? new AddressBlockedError(error.host, error.address, "server")
          : error
      }
    }
  }

  return (url, init) => fetch(url, { ...init, redirect: "manual" })
}

/** Renewed this long before it runs out, so a call does not race the clock. */
const RENEW_MARGIN_MS = 60_000

/**
 * A sign-in that could not be renewed for now: its sign-in server is down,
 * restarting or answers nonsense, which says nothing about the sign-in. PCP
 * keeps it, and the next call tries again.
 */
class RenewalUnavailable extends PcpError {
  constructor(
    server: Pick<OpenServer, "name">,
    status: number | undefined,
    /** What a request failed with, such as the public-only rule's refusal. */
    readonly cause?: unknown,
  ) {
    super(
      "upstream",
      `${server.name}'s sign-in could not be renewed just now: its sign-in server ${status === undefined ? "could not be reached" : `answered HTTP ${status}`}. PCP keeps the sign-in and tries again with the next call.`,
    )
  }
}

/** The answers of a token address that mean no, also without an OAuth error. */
const RENEWAL_REFUSALS = [400, 401, 403]

type RenewOptions = {
  publicUrl: string
  /** The access token the server refused, or that has run out. */
  refused: string | undefined
  /** What the server's 401 named, for an MCP server. */
  resourceMetadataUrl?: URL
  fetchFn?: FetchLike
}

/** Renewals under way, by server: a refresh token may work only once. */
const oauthRenewals = new Map<string, Promise<StoredOAuthTokens>>()

/**
 * New tokens for a server whose access token was refused or has run out: one
 * renewal at a time for each server, which calls that come in meanwhile wait
 * for. One that finds the token replaced already takes that one.
 */
async function renewedOAuthTokens(
  ctx: VaultContext,
  server: OpenServer,
  options: RenewOptions,
): Promise<StoredOAuthTokens> {
  for (;;) {
    const running = oauthRenewals.get(server.id)

    if (running) {
      const tokens = await running

      // Unless it ended with the very token this call was refused with.
      if (tokens.access_token !== options.refused) {
        return tokens
      }

      continue
    }

    const renewal = renewOAuthTokens(ctx, server, options).finally(() =>
      oauthRenewals.delete(server.id),
    )
    oauthRenewals.set(server.id, renewal)

    return renewal
  }
}

/** The tokens PCP holds now, whatever `server` was read with. */
async function heldOAuthTokens(ctx: VaultContext, server: OpenServer) {
  const row = await db().mcpServer.findFirst({
    where: { id: server.id, vaultId: ctx.vaultId },
    select: { oauthTokensId: true, oauthConnectedAt: true },
  })
  const current: OpenServer = {
    ...server,
    oauthTokensId: null,
    oauthConnectedAt: null,
    ...row,
  }

  return {
    current,
    ...(await new PcpOAuthProvider(ctx, current, {
      redirectUrl: "",
      publicUrl: "",
    }).tokenSet()),
  }
}

function runsOut(
  tokens: StoredOAuthTokens,
  savedAt: string | undefined,
  marginMs = RENEW_MARGIN_MS,
): boolean {
  const { expiresAt } = tokenLifetime(tokens, savedAt)

  return expiresAt !== null && expiresAt.getTime() - marginMs <= Date.now()
}

/**
 * One renewal. UnauthorizedError only when the owner has to connect: there is
 * nothing to renew with, or the sign-in server refused. Any other failure is
 * RenewalUnavailable, and the sign-in stays.
 */
async function renewOAuthTokens(
  ctx: VaultContext,
  server: OpenServer,
  { publicUrl, refused, resourceMetadataUrl, fetchFn }: RenewOptions,
): Promise<StoredOAuthTokens> {
  const signIn = () =>
    new UnauthorizedError(`${server.name} needs to be connected in PCP.`)
  const { current, tokens: held, savedAt } = await heldOAuthTokens(ctx, server)

  if (!held?.access_token) {
    throw signIn()
  }

  if (held.access_token !== refused && !runsOut(held, savedAt)) {
    return held
  }

  if (!held.refresh_token) {
    // Nothing to renew with: what PCP holds is over, and saying it is
    // connected would be untrue. An MCP server's token is sent to its last
    // moment, so it is over only then.
    if (runsOut(held, savedAt, current.kind === "mcp" ? 0 : undefined)) {
      await db().mcpServer.updateMany({
        where: { id: server.id, oauthTokensId: current.oauthTokensId },
        data: { oauthConnectedAt: null },
      })
    }

    throw signIn()
  }

  const provider = new PcpOAuthProvider(ctx, current, {
    redirectUrl: oauthRedirectUrl(publicUrl),
    publicUrl,
    renews: held.refresh_token,
  })
  // A client PCP registered itself renews with the methods its server
  // published; the owner's client keeps the approved sign-in as it is.
  const fixed = current.oauthClientId ? undefined : endpointDiscovery(current)

  if (fixed) {
    await provider.saveDiscoveryState(
      (await verifiedEndpointDiscovery(current, fixed)).discovery,
    )
  }

  // The SDK takes any failed renewal for a sign-in that is over and starts a
  // new one, which nobody can finish here. What the token address answered
  // (the one POST of a renewal) says which it was.
  const send = fetchFn ?? serverFetch(current) ?? fetch
  let answered: number | undefined
  let failed: unknown

  try {
    // A refresh token is spent on the way: the SDK saves the new set, or
    // forgets the old one when the server says it is no longer good.
    await auth(provider, {
      serverUrl: current.url,
      scope: current.oauthScope ?? undefined,
      ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
      fetchFn: async (url, init) => {
        try {
          const response = await send(url, init)

          if (init?.method === "POST") {
            answered = response.status
          }

          return response
        } catch (error) {
          failed = error
          throw error
        }
      },
    })
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) {
      throw error
    }

    const { tokens: left } = await heldOAuthTokens(ctx, server)

    if (
      left?.access_token === held.access_token &&
      !provider.issuerMoved &&
      !(answered !== undefined && RENEWAL_REFUSALS.includes(answered))
    ) {
      throw new RenewalUnavailable(server, answered, failed)
    }

    // Else forgotten as refused, or the owner connected it meanwhile.
    if (!left?.access_token || left.access_token === held.access_token) {
      throw signIn()
    }

    return left
  }

  const { tokens } = await heldOAuthTokens(ctx, server)

  // Disconnected by the owner while it was renewed.
  if (!tokens?.access_token) {
    throw signIn()
  }

  return tokens
}

/**
 * The access token an OAuth endpoint's call carries, renewed first when it
 * has run out (or `renew` says the API refused `refused`). Without a token,
 * or one that cannot be renewed, the endpoint needs connecting:
 * UnauthorizedError, as for an MCP server.
 */
async function endpointToken(
  ctx: VaultContext,
  server: OpenServer,
  {
    publicUrl,
    renew = false,
    refused,
  }: { publicUrl: string; renew?: boolean; refused?: string },
): Promise<{ access: string; refresh: string | undefined }> {
  const held = await new PcpOAuthProvider(ctx, server, {
    redirectUrl: oauthRedirectUrl(publicUrl),
    publicUrl,
  }).tokenSet()
  let tokens = held.tokens

  if (!server.oauthConnectedAt || !tokens?.access_token) {
    throw new UnauthorizedError(`${server.name} needs to be connected in PCP.`)
  }

  if (renew || runsOut(tokens, held.savedAt)) {
    tokens = await renewedOAuthTokens(ctx, server, {
      publicUrl,
      refused: (renew ? refused : undefined) ?? tokens.access_token,
    })
  }

  return { access: tokens.access_token, refresh: tokens.refresh_token }
}

/**
 * What the owner is told about a connection: whether PCP can renew it on
 * its own, and when the access it has runs out. Null when not connected.
 */
export type OAuthConnection = {
  renewable: boolean
  expiresAt: Date | null
  /** Not renewable, but a new sign-in would be: PCP asks for it now. */
  reconnectRenews: boolean
}

export async function describeOAuthConnection(
  ctx: VaultContext,
  server: OpenServer,
): Promise<OAuthConnection | null> {
  if (server.authType !== "oauth" || !server.oauthConnectedAt) {
    return null
  }

  const provider = new PcpOAuthProvider(ctx, server, {
    redirectUrl: "",
    publicUrl: "",
  })
  const { tokens, savedAt, issuer } = await provider.tokenSet()

  if (!tokens) {
    return null
  }

  const lifetime = tokenLifetime(tokens, savedAt)

  return {
    ...lifetime,
    // A sign-in from before PCP asked this provider for renewable access
    // (signInDefaults) is fixed by signing in again.
    reconnectRenews:
      !lifetime.renewable && issuer !== undefined && !!signInDefaults(issuer),
  }
}

export async function forgetOAuthTokens(
  ctx: VaultContext,
  server: OpenServer,
): Promise<void> {
  if (server.oauthTokensId) {
    await deleteManagedSecret(ctx, server.oauthTokensId)
  }

  await writeServer(ctx, server.id, {
    oauthTokensId: null,
    oauthConnectedAt: null,
    status: "unknown",
    statusMessage: "",
  })
}

// ---- Google account -------------------------------------------------------

/**
 * The vault's Google sign-in (lib/core/google/): the tokens are a managed
 * secret, read here and nowhere else, and the client's secret is the one
 * the owner picked on the Google page. Every Google server bound to the
 * account sends its access token as a bearer header; the token is renewed
 * here, one renewal at a time, and a refusal of the refresh token
 * (`invalid_grant`) marks the account as needing the owner and the bound
 * servers as not connected. A refusal of the client (`invalid_client`: its
 * secret was changed at Google, say) leaves the tokens alone: they are good
 * again once the owner corrects the client.
 */

/** Google refused the client ID or secret, not the sign-in made with them. */
class GoogleClientRefusal extends PcpError {
  constructor(message: string) {
    super("upstream", message)
  }
}

type GoogleTokens = {
  access_token: string
  refresh_token?: string
  /** When the access token runs out, ms since the epoch. */
  expires_at: number
  /** Space-separated scopes it carries, as Google said. */
  scope: string
  /** When it was obtained, ms since the epoch. */
  obtained_at: number
}

const GOOGLE_TOKEN_TIMEOUT_MS = 20_000
/** A token newer than this is not renewed again because a call was refused. */
const GOOGLE_FRESH_MS = 5_000

const googleRenewals = new Map<string, Promise<GoogleTokens>>()

async function readGoogleTokens(
  ctx: VaultContext,
  account: Pick<GoogleAccount, "tokensId">,
): Promise<GoogleTokens | null> {
  if (!account.tokensId) {
    return null
  }

  try {
    const parsed = JSON.parse(
      await revealSecret(ctx, account.tokensId),
    ) as Partial<GoogleTokens>

    return typeof parsed.access_token === "string" && parsed.access_token
      ? {
          access_token: parsed.access_token,
          ...(typeof parsed.refresh_token === "string" && parsed.refresh_token
            ? { refresh_token: parsed.refresh_token }
            : {}),
          expires_at: Number(parsed.expires_at) || 0,
          scope: typeof parsed.scope === "string" ? parsed.scope : "",
          obtained_at: Number(parsed.obtained_at) || 0,
        }
      : null
  } catch {
    return null
  }
}

async function storeGoogleTokens(
  ctx: VaultContext,
  account: GoogleAccount,
  tokens: GoogleTokens,
): Promise<void> {
  const { id } = await writeManagedSecret(ctx, {
    name: `google/${account.id}`,
    description: "Tokens PCP holds for your Google sign-in.",
    value: JSON.stringify(tokens),
  })

  if (account.tokensId !== id) {
    await writeGoogleAccount(ctx, account.id, { tokensId: id })
  }
}

/** Google refused the sign-in: the owner connects it again. */
async function googleNeedsReconnect(
  ctx: VaultContext,
  account: GoogleAccount,
): Promise<never> {
  if (account.tokensId) {
    await deleteManagedSecret(ctx, account.tokensId)
  }

  await writeGoogleAccount(ctx, account.id, {
    status: "needs_reconnect",
    tokensId: null,
  })
  await syncBoundServers(ctx, account.id, {
    connected: false,
    message: RECONNECT_MESSAGE,
  })

  throw new UnauthorizedError("Google needs to be connected in PCP.")
}

type GoogleAnswer = {
  access_token?: unknown
  refresh_token?: unknown
  expires_in?: unknown
  scope?: unknown
  error?: unknown
  error_description?: unknown
}

/**
 * A request to Google's token address with the owner's client. The answer's
 * tokens are never echoed in a message: an error says what Google called
 * the problem, in its short words.
 */
async function googleTokenRequest(
  ctx: VaultContext,
  account: GoogleAccount,
  params: Record<string, string>,
): Promise<GoogleAnswer & { access_token: string; expires_in: number }> {
  if (!account.clientId || !account.clientSecretId) {
    throw new PcpError(
      "state",
      "Google needs its client ID and secret on its page in PCP.",
    )
  }

  const secret = await readSecretValue(ctx, account.clientSecretId)
  const redact = makeRedactor([secret, ...Object.values(params)])
  let response: Response

  try {
    response = await googleFetch()(googleEndpoints().token, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: account.clientId,
        client_secret: secret,
        ...params,
      }).toString(),
      signal: AbortSignal.timeout(GOOGLE_TOKEN_TIMEOUT_MS),
    })
  } catch (error) {
    throw new PcpError(
      "upstream",
      redact.text(
        `Google could not be reached to sign in: ${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }

  let body: GoogleAnswer = {}

  try {
    body = (await response.json()) as GoogleAnswer
  } catch {
    // Not JSON: only the status is said.
  }

  if (!response.ok) {
    const code = typeof body.error === "string" ? body.error : ""
    const description =
      typeof body.error_description === "string" ? body.error_description : ""
    const throttle = httpThrottle(response.status, response.headers, "Google")

    // The client is wrong, which says nothing about the refresh token.
    if (code === "invalid_client") {
      throw new GoogleClientRefusal(
        redact.text(
          `Google refused the client ID or secret PCP sent (${code}${description ? `: ${description.slice(0, 200)}` : ""}). Check both on the Google page in PCP.`,
        ),
      )
    }

    // The refresh token or the code is no longer good: nothing the owner
    // did not do, or a code used twice. Not a throttle, not a failure to
    // reach Google.
    if (code === "invalid_grant") {
      throw Object.assign(
        new PcpError(
          "unauthorized",
          redact.text(
            `Google refused PCP's sign-in (${code}${description ? `: ${description.slice(0, 200)}` : ""}).`,
          ),
        ),
        { googleCode: code },
      )
    }

    throw withThrottle(
      new PcpError(
        "upstream",
        redact.text(
          `Google refused the sign-in request (HTTP ${response.status}${code ? `: ${code}` : ""}${description ? `, ${description.slice(0, 200)}` : ""}).`,
        ),
      ),
      throttle,
    )
  }

  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new PcpError("upstream", "Google's answer had no access token.")
  }

  return {
    ...body,
    access_token: body.access_token,
    expires_in: Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600,
  }
}

function googleTokensFrom(
  answer: Awaited<ReturnType<typeof googleTokenRequest>>,
  previous: GoogleTokens | null,
  now = Date.now(),
): GoogleTokens {
  const refresh =
    typeof answer.refresh_token === "string" && answer.refresh_token
      ? answer.refresh_token
      : previous?.refresh_token

  return {
    access_token: answer.access_token,
    ...(refresh ? { refresh_token: refresh } : {}),
    expires_at: now + answer.expires_in * 1000,
    scope:
      typeof answer.scope === "string" ? answer.scope : (previous?.scope ?? ""),
    obtained_at: now,
  }
}

/**
 * The sign-in's last step: the code Google sent back, exchanged for tokens
 * (kept as a managed secret), and the account's email when Google says it.
 * A new sign-in that brings no refresh token keeps the old one.
 */
export async function exchangeGoogleCode(
  ctx: VaultContext,
  accountId: string,
  {
    code,
    verifier,
    redirectUri,
  }: { code: string; verifier: string; redirectUri: string },
): Promise<{ granted: string[]; email: string | null }> {
  const account = await requireGoogleAccountById(ctx, accountId)
  const previous = await readGoogleTokens(ctx, account)
  const answer = await googleTokenRequest(ctx, account, {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  })
  const tokens = googleTokensFrom(answer, previous)

  if (!tokens.refresh_token) {
    throw new PcpError(
      "upstream",
      "Google did not give PCP a way to stay signed in (no refresh token). Remove PCP under your Google account's third-party access and connect again.",
    )
  }

  await storeGoogleTokens(ctx, account, tokens)

  let email: string | null = null

  try {
    const reply = await googleFetch()(googleEndpoints().userinfo, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
      signal: AbortSignal.timeout(GOOGLE_TOKEN_TIMEOUT_MS),
    })
    const info = reply.ok
      ? ((await reply.json()) as { email?: unknown })
      : undefined

    email =
      typeof info?.email === "string" && info.email.length <= 320
        ? info.email
        : null
  } catch {
    // The email is a nicety: the sign-in stands without it.
  }

  return { granted: tokens.scope.split(/\s+/).filter(Boolean), email }
}

/**
 * The access token a Google server's call carries. Renewed first when it is
 * about to run out, or when a call was refused with it (`renew`); concurrent
 * renewals share one request, and a token Google gave a moment ago is not
 * renewed again for a refusal. Without a sign-in, or one Google no longer
 * honours, the account needs connecting (UnauthorizedError); a client Google
 * refuses keeps the sign-in (GoogleClientRefusal).
 */
export async function googleAccessToken(
  ctx: VaultContext,
  accountId: string | null,
  { renew = false }: { renew?: boolean } = {},
): Promise<{ access: string; refresh: string | undefined }> {
  const signIn = "Google needs to be connected in PCP."

  if (!accountId) {
    throw new UnauthorizedError(signIn)
  }

  const account = await requireGoogleAccountById(ctx, accountId)

  if (account.status !== "connected") {
    throw new UnauthorizedError(signIn)
  }

  const held = await readGoogleTokens(ctx, account)

  if (!held) {
    return googleNeedsReconnect(ctx, account)
  }

  const usable = (tokens: GoogleTokens) =>
    tokens.expires_at - RENEW_MARGIN_MS > Date.now()

  if (!renew && usable(held)) {
    return { access: held.access_token, refresh: held.refresh_token }
  }

  if (
    renew &&
    usable(held) &&
    Date.now() - held.obtained_at < GOOGLE_FRESH_MS
  ) {
    return { access: held.access_token, refresh: held.refresh_token }
  }

  let flight = googleRenewals.get(account.id)

  if (!flight) {
    flight = (async () => {
      if (!held.refresh_token) {
        return googleNeedsReconnect(ctx, account)
      }

      try {
        const answer = await googleTokenRequest(ctx, account, {
          grant_type: "refresh_token",
          refresh_token: held.refresh_token,
        })
        // Rotated refresh tokens are kept; the usual answer has none.
        const tokens = googleTokensFrom(answer, held)
        await storeGoogleTokens(ctx, account, tokens)

        return tokens
      } catch (error) {
        if (
          error instanceof PcpError &&
          (error as { googleCode?: string }).googleCode !== undefined
        ) {
          return googleNeedsReconnect(ctx, account)
        }

        throw error
      }
    })().finally(() => googleRenewals.delete(account.id))
    googleRenewals.set(account.id, flight)
  }

  const tokens = await flight

  return { access: tokens.access_token, refresh: tokens.refresh_token }
}

/**
 * Ends PCP's sign-in: Google is asked to revoke it (best effort: PCP's copy
 * goes either way), the tokens are deleted, and the account and its servers
 * read as not connected.
 */
export async function revokeGoogleSignIn(
  ctx: VaultContext,
  accountId: string,
): Promise<{ revoked: boolean }> {
  const account = await requireGoogleAccountById(ctx, accountId)
  const held = await readGoogleTokens(ctx, account)
  let revoked = false

  if (held) {
    try {
      const reply = await googleFetch()(googleEndpoints().revoke, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: held.refresh_token ?? held.access_token,
        }).toString(),
        signal: AbortSignal.timeout(GOOGLE_TOKEN_TIMEOUT_MS),
      })
      revoked = reply.ok
    } catch {
      // Revoking is Google's to do; PCP lets go of its copy regardless.
    }
  }

  if (account.tokensId) {
    await deleteManagedSecret(ctx, account.tokensId)
  }

  await writeGoogleAccount(ctx, account.id, {
    status: "disconnected",
    connectedAt: null,
    tokensId: null,
    granted: [],
    email: null,
  })
  await syncBoundServers(ctx, account.id, {
    connected: false,
    message: "Google is not connected: open Google in PCP and choose Connect.",
  })

  return { revoked }
}

/**
 * What PCP sends to authenticate to a server: the headers its secrets go in
 * (the first on the server row, any further ones after it), and the values
 * that would give a secret away if an answer repeated them (each secret
 * itself, and each header as sent). A login (basic authentication) also
 * carries the user name and password, for a protocol that signs in with
 * them rather than with a header (IMAP, SMTP).
 */
export type Credential = {
  headers: Record<string, string>
  redact: string[]
  login: { username: string; password: string } | null
}

async function credential(
  ctx: VaultContext,
  server: OpenServer,
  {
    publicUrl,
    renew = false,
    refused,
  }: {
    /** Needed for an OAuth token PCP sends itself, which may be renewed. */
    publicUrl?: string
    renew?: boolean
    /** With renew: the headers that were refused, as this answered them. */
    refused?: Record<string, string>
  } = {},
): Promise<Credential> {
  if (server.authType === "basic") {
    return basicCredential(ctx, server)
  }

  // A Google server sends the access token of the vault's Google sign-in,
  // renewed here; the SDK's OAuth is not involved.
  if (server.authType === "google") {
    const token = await googleAccessToken(ctx, server.accountId, { renew })
    const value = `Bearer ${token.access}`

    return {
      headers: { Authorization: value },
      redact: [token.access, value, ...(token.refresh ? [token.refresh] : [])],
      login: null,
    }
  }

  // An MCP server's OAuth token is the SDK transport's to send; an API
  // endpoint's, a mail account's and a calendar account's, PCP's own.
  if (
    server.authType === "oauth" &&
    (server.kind === "openapi" ||
      isMailKind(server.kind) ||
      isCalendarKind(server.kind))
  ) {
    const token = await endpointToken(ctx, server, {
      publicUrl: publicUrl ?? "",
      renew,
      refused: refused?.Authorization?.replace(/^Bearer /, ""),
    })
    const value = `Bearer ${token.access}`

    return {
      headers: { Authorization: value },
      redact: [token.access, value, ...(token.refresh ? [token.refresh] : [])],
      login: null,
    }
  }

  if (server.authType !== "header") {
    return { headers: {}, redact: [], login: null }
  }

  if (!server.authSecretId || !server.authHeaderName) {
    throw new PcpError("state", `${server.name} has no secret configured.`)
  }

  const parts = [
    {
      secretId: server.authSecretId,
      headerName: server.authHeaderName,
      valueTemplate: server.authValueTemplate ?? "{{secret}}",
    },
    ...(await extraAuthHeaders(ctx, server.id)),
  ]
  const headers: Record<string, string> = {}
  const redact: string[] = []

  for (const part of parts) {
    // A secret deleted from under a header leaves it without one.
    if (!part.secretId) {
      throw new PcpError(
        "state",
        `${server.name} has no secret configured for its ${part.headerName} header.`,
      )
    }

    const secret = await readSecretValue(ctx, part.secretId)
    const value = renderAuthValue(part.valueTemplate, secret)

    // fetch refuses these, and its error message quotes the whole value: the
    // key would end up in the status shown on the Servers page, in the log
    // and in what the assistant is told. Say it without the value.
    if (/[\u0000\r\n]/.test(value)) {
      throw new PcpError(
        "state",
        `${server.name}'s secret has a line break or another character a header cannot carry, so PCP cannot send it. Check the secret's value.`,
      )
    }

    headers[part.headerName] = value
    redact.push(secret, value)
  }

  return { headers, redact, login: null }
}

/**
 * What signs an API endpoint's requests (#228): its signing configuration
 * (the definition's) and the owner's secrets it names, decrypted here and
 * handed to the signer, never to the call: endpoints.ts gets the finished
 * headers for each request and the values to scrub from the answer.
 */
async function endpointSigner(
  ctx: VaultContext,
  server: OpenServer,
  reach?: Pick<SendOptions, "dial">,
): Promise<RequestSigner> {
  const config = await storedSigning(ctx, server.id)

  if (!config) {
    throw new PcpError(
      "state",
      `${server.name} signs its requests but has no signing configuration. Choose how it signs on its page in PCP.`,
    )
  }

  const endpoint = {
    id: server.id,
    name: server.name,
    url: server.url,
    publicOnly: server.publicOnly,
  }

  if (config.scheme === "jwt") {
    if (!server.authSecretId) {
      throw new PcpError(
        "state",
        `${server.name} has no private key configured. Choose it on its page in PCP.`,
      )
    }

    let jwt: JwtValues

    try {
      // Again: another of the definition's servers may have changed the
      // settings to ones that take other values.
      jwt = checkJwtValues(config.jwt, await storedJwtValues(ctx, server.id))
    } catch (error) {
      throw new PcpError(
        "state",
        `${server.name} cannot sign in: ${error instanceof Error ? error.message : String(error)} Change it on its page in PCP.`,
      )
    }

    return makeSigner(
      config,
      {
        keyId: "",
        secret: await readSecretValue(ctx, server.authSecretId),
        token: "",
        tokenSecret: "",
        jwt,
      },
      endpoint,
      { reach },
    )
  }

  // A secret deleted from under the endpoint leaves it without one.
  if (!server.signKeyIdSecretId || !server.authSecretId) {
    throw new PcpError(
      "state",
      `${server.name} has no ${server.signKeyIdSecretId ? "secret to sign with" : "key id"} configured. Choose it on its page in PCP.`,
    )
  }

  const optional = (id: string | null) =>
    id ? readSecretValue(ctx, id) : Promise.resolve("")

  return makeSigner(
    config,
    {
      keyId: await readSecretValue(ctx, server.signKeyIdSecretId),
      secret: await readSecretValue(ctx, server.authSecretId),
      token: await optional(server.signTokenSecretId),
      tokenSecret: await optional(server.signTokenSecretSecretId),
    },
    endpoint,
  )
}

/**
 * What PCP signs in to GitHub with for a linked repository
 * (lib/core/repos/github.ts): the Authorization header made from the secret
 * the owner chose for it, and the values to keep out of what is repeated.
 * Only a text secret (a personal access token) or the token of PCP's own
 * GitHub sign-in is sent: no other server's OAuth tokens ever go to GitHub.
 * Null for a repository read without one.
 */
export async function githubCredential(
  ctx: VaultContext,
  secretId: string | null,
): Promise<GitHubCredential | null> {
  if (!secretId) {
    return null
  }

  const row = await db().secret.findFirst({
    where: { id: secretId, vaultId: ctx.vaultId },
    select: { ...SECRET_META_SELECT, kind: true },
  })

  if (
    !row ||
    !(
      row.kind === "text" ||
      (row.kind === "oauth" && secretName(ctx, row) === GITHUB_SIGNIN_SECRET)
    )
  ) {
    throw new PcpError(
      "state",
      "The repository's secret is gone or is not one PCP sends to GitHub. Choose its sign-in again.",
    )
  }

  const value = await readSecretValue(ctx, secretId)
  let token = value.trim()

  if (row.kind === "oauth") {
    try {
      token = String(
        (JSON.parse(value) as { access_token?: unknown }).access_token ?? "",
      )
    } catch {
      token = ""
    }
  }

  if (!token || /[\u0000-\u001f\u007f\s]/.test(token)) {
    throw new PcpError(
      "state",
      "The repository's secret is empty or has a character a header cannot carry. Check its value.",
    )
  }

  const header = `Bearer ${token}`

  return { headers: { Authorization: header }, redact: [token, header, value] }
}

/**
 * A text secret as a bearer header, for a provider PCP calls itself (search's
 * embeddings), with the values to keep out of what is repeated.
 */
async function bearerFromTextSecret(
  ctx: VaultContext,
  secretId: string,
  what = "The embeddings provider's API key",
): Promise<{ headers: Record<string, string>; redact: string[] }> {
  const row = await db().secret.findFirst({
    where: { id: secretId, vaultId: ctx.vaultId },
    select: { kind: true },
  })

  if (row?.kind !== "text") {
    throw new PcpError("state", `${what} is gone. Choose it again on Settings.`)
  }

  const value = await readSecretValue(ctx, secretId)
  const token = value.trim()

  if (!token || /[\u0000-\u001f\u007f\s]/.test(token)) {
    throw new PcpError(
      "state",
      `${what} is empty or has a character a header cannot carry.`,
    )
  }

  const header = `Bearer ${token}`
  return { headers: { Authorization: header }, redact: [token, header, value] }
}

/**
 * Search's embeddings provider, as the owner set it on Settings: the
 * request it takes (address, model, the header made from its secret here)
 * and the addresses it may reach. Voyage AI at its own public address
 * only; an OpenAI-compatible address the owner typed anywhere but PCP's own;
 * an API endpoint (a service's text-embeddings-inference) with its own
 * credential and public-only rule, as its calls go. Paced as a read
 * (paceEmbeddings); a turn too far off fails the request, and search goes
 * on with keywords. The header goes to requestEmbeddings and nowhere else.
 */
export async function embeddingProvider(
  ctx: VaultContext,
  config: EmbeddingsConfig,
  publicUrl = "",
): Promise<EmbeddingProvider> {
  let request: EmbeddingsRequest
  let pace: { serverId?: string; name: string } = {
    name: "the embeddings provider",
  }
  // A service's endpoint (text-embeddings-inference): reached through its
  // SSH server when PCP reaches the service that way, and started again
  // once if a request finds it stopped and the owner left it running.
  let service: OpenServer | null = null
  const notOwn = (address: string, port: number) => !isOwnAddress(address, port)

  switch (config.provider) {
    case "voyage":
      request = {
        url: VOYAGE_EMBEDDINGS_URL,
        style: "voyage",
        model: config.model,
        ...(await bearerFromTextSecret(ctx, config.secretId)),
        sendOptions: { publicOnly: true },
      }
      break
    case "openai": {
      const { headers, redact } = config.secretId
        ? await bearerFromTextSecret(ctx, config.secretId)
        : { headers: {}, redact: [] }
      request = {
        url: embeddingsUrl(config.url),
        style: "openai",
        inputType: config.inputType,
        model: config.model,
        headers: config.tokenUser
          ? { ...headers, "x-token-user": config.tokenUser }
          : headers,
        redact,
        sendOptions: { publicOnly: true, addressCheck: notOwn },
      }
      break
    }
    case "endpoint": {
      const server = await findServer(ctx, {
        id: config.serverId,
        vaultId: ctx.vaultId,
        kind: "openapi",
      })

      if (!server || !server.enabled) {
        throw new PcpError(
          "state",
          "The embeddings provider's API endpoint is gone or turned off.",
        )
      }

      const { headers, redact } = await credential(ctx, server)
      const tunnel = await serviceTunnel(ctx, server, publicUrl)
      request = {
        url: embeddingsUrl(server.url),
        style: "openai",
        inputType: config.inputType,
        model: config.model,
        headers,
        redact,
        sendOptions:
          tunnel ??
          (server.publicOnly
            ? { publicOnly: true }
            : { publicOnly: true, addressCheck: notOwn }),
      }
      pace = { serverId: server.id, name: server.name }
      service = server
      break
    }
  }

  return {
    fingerprint: [
      config.provider,
      config.provider === "endpoint" ? config.serverId : "",
      request.url,
      config.model,
      // Another input_type setting is another vector space: embedded again.
      ...(request.inputType ? ["input_type"] : []),
    ].join("\n"),
    async embed(texts, input, signal) {
      const paced = await paceEmbeddings(ctx, pace, {
        signal,
        deadline: pacingNow() + EMBED_PACE_WAIT_MS + PACING_DEADLINE_MARGIN_MS,
      })

      if (paced) {
        throw new PcpError("upstream", paced.message)
      }

      try {
        return await requestEmbeddings(request, texts, input, signal)
      } catch (error) {
        const woke =
          service && !signal?.aborted
            ? await wakeService(ctx, service, publicUrl)
            : null

        if (!woke?.started) {
          throw error
        }

        return requestEmbeddings(request, texts, input, signal)
      }
    },
  }
}

/**
 * The owner's AI agent (#237, Settings → AI agent): the chat-completions
 * address, the model, and the header made here from its text secret, which
 * goes to agent/client.ts requestChat and nowhere else. A preset reaches
 * its own public address only; an address the owner typed may be on their
 * own network (a model they run), never PCP's own. A key that is gone or
 * cannot be sent is an AgentError of its own, never the secret's words.
 */
export async function aiAgentProvider(
  ctx: VaultContext,
  config: AiAgentConfig,
): Promise<ChatEndpoint> {
  const notOwn = (address: string, port: number) => !isOwnAddress(address, port)
  let auth: { headers: Record<string, string> } = { headers: {} }

  if (config.secretId) {
    try {
      auth = await bearerFromTextSecret(
        ctx,
        config.secretId,
        "The AI agent's API key",
      )
    } catch {
      throw new AgentError("key_gone")
    }
  }

  return {
    url: chatCompletionsUrl(agentBaseUrl(config)),
    model: config.model,
    headers: auth.headers,
    sendOptions:
      config.provider === "custom"
        ? { publicOnly: true, addressCheck: notOwn }
        : { publicOnly: true },
  }
}

/**
 * Where PCP sends a report about itself (Support → Where reports go): the
 * owner's own Kaido address and the header made here from their text
 * secret, which goes to support/send.ts requestReport and nowhere else. The
 * address may be on their own network, never PCP's own.
 */
export async function supportEndpoint(
  ctx: VaultContext,
  direct: { url: string; secretId: string },
): Promise<SupportEndpoint> {
  let headers: Record<string, string>

  try {
    ;({ headers } = await bearerFromTextSecret(
      ctx,
      direct.secretId,
      "The support system's key",
    ))
  } catch {
    throw new SupportError(
      "The support system's key is gone or cannot be sent. Choose it again under Where reports go.",
      "setup",
    )
  }

  return {
    url: reportsUrl(direct.url),
    headers,
    sendOptions: {
      publicOnly: true,
      addressCheck: (address, port) => !isOwnAddress(address, port),
    },
  }
}

/**
 * describe_image's vision model (Settings → Image understanding): the
 * chat-completions address, the model, and the header made here from its
 * text secret, which goes to capabilities/vision.ts describeWithModel and
 * nowhere else. A preset reaches its own public address only; an address the
 * owner typed may be on their own network (a model they run), never PCP's
 * own. A key that is gone or cannot be sent is a VisionError of its own,
 * never the secret's words.
 */
export async function imageVisionProvider(
  ctx: VaultContext,
  config: VisionConfig,
): Promise<ChatEndpoint> {
  const notOwn = (address: string, port: number) => !isOwnAddress(address, port)
  let auth: { headers: Record<string, string> } = { headers: {} }

  if (config.secretId) {
    try {
      auth = await bearerFromTextSecret(
        ctx,
        config.secretId,
        "The image model's API key",
      )
    } catch {
      throw new VisionError("key_gone")
    }
  }

  return {
    url: chatCompletionsUrl(visionBaseUrl(config)),
    model: config.model,
    headers: auth.headers,
    sendOptions:
      config.provider === "custom"
        ? { publicOnly: true, addressCheck: notOwn }
        : { publicOnly: true },
  }
}

/**
 * web_search's provider, as the owner set it on Settings → Web search: the
 * key read from its text secret here and made into the header's value
 * (never a value the assistant, a log or an error holds), and the
 * addresses it may reach: a hosted provider at its own public address
 * only; a search the owner runs at the address they typed, public or on
 * their own network, never PCP's own. The header goes to requestSearch
 * and nowhere else.
 */
export async function webSearchProvider(
  ctx: VaultContext,
  config: WebSearchConfig,
  publicUrl = "",
): Promise<PreparedSearch> {
  const info = PROVIDER_INFO[config.provider]
  const notOwn = (address: string, port: number) => !isOwnAddress(address, port)
  let key: string | null = null
  const redact: string[] = []

  if (config.secretId) {
    const row = await db().secret.findFirst({
      where: { id: config.secretId, vaultId: ctx.vaultId },
      select: { kind: true },
    })

    if (row?.kind !== "text") {
      throw new PcpError(
        "state",
        "The web search provider's API key is gone. The owner can choose it again on Settings → Web search.",
      )
    }

    const value = await readSecretValue(ctx, config.secretId)
    const token = value.trim()

    if (!token || /[\u0000-\u001f\u007f\s]/.test(token)) {
      throw new PcpError(
        "state",
        "The web search provider's API key is empty or has a character a header cannot carry.",
      )
    }

    key = `${authOf(config.provider).prefix}${token}`
    redact.push(token, key, value)
  }

  if (info.ownAddress && config.service !== undefined) {
    return searchService(ctx, config, config.service, publicUrl, key, redact)
  }

  if (info.ownAddress) {
    if (!config.url) {
      throw new PcpError("state", "The web search address is missing.")
    }

    const url = searxngSearchUrl(config.url)

    return {
      provider: config.provider,
      host: url.host,
      label: url.host,
      fingerprint: `${config.provider}\n${url.origin}${url.pathname}`,
      base: config.url,
      key,
      redact,
      sendOptions: { publicOnly: true, addressCheck: notOwn },
    }
  }

  return {
    provider: config.provider,
    host: info.host!,
    label: info.title,
    fingerprint: config.provider,
    key,
    redact,
    sendOptions: { publicOnly: true },
  }
}

/**
 * web_search at a search server run as one of the owner's services (a
 * SearXNG container on an SSH server PCP holds): reached only through the
 * SSH connection (a channel to the port it publishes there, on a pinned
 * host, with the key a request handed in), never from PCP's machine, so
 * its address needs no public-only exception. The port is the one the
 * definition's health check names, else its first. The place pacing and the
 * gate keep is the service. Started again once when a request finds its
 * container stopped and the owner left it running (wake).
 */
async function searchService(
  ctx: VaultContext,
  config: WebSearchConfig,
  id: string,
  publicUrl: string,
  key: string | null,
  redact: string[],
): Promise<PreparedSearch> {
  const { name, origin, dial, wake } = await reachOwnService(
    ctx,
    id,
    publicUrl,
    {
      gone: "The web search service is gone or turned off. The owner can choose it again on Settings → Web search.",
      use: "web_search can use it",
      portFor: "search at",
    },
  )

  return {
    provider: config.provider,
    host: `service.${id}`,
    label: name,
    fingerprint: `${config.provider}\nservice:${id}\n${origin}`,
    base: origin,
    key,
    redact,
    sendOptions: { dial },
    wake,
  }
}

/** One of the owner's services as PCP itself asks it something. */
export type OwnService = {
  name: string
  /** The origin of its requests, at the port it publishes. */
  origin: string
  /** The only way to it: a channel through the SSH connection. */
  dial: NonNullable<SendOptions["dial"]>
  /** Starts its container when the owner left it running; whether it did. */
  wake: () => Promise<boolean>
}

/**
 * A service PCP uses for itself (web_search's SearXNG, a self-hosted voice):
 * the port its definition's health check names, else its first, reached only
 * through the SSH connection, on a pinned host.
 */
async function reachOwnService(
  ctx: VaultContext,
  id: string,
  publicUrl: string,
  words: { gone: string; use: string; portFor: string },
): Promise<OwnService> {
  const loaded = await loadService(ctx, id).catch(() => null)

  if (!loaded || !loaded.server.enabled) {
    throw new PcpError("state", words.gone)
  }

  if (loaded.reach !== "tunnel") {
    throw new PcpError(
      "state",
      `${loaded.server.name} was launched before PCP reached services through SSH. The owner updates it on its page, and ${words.use}.`,
    )
  }

  const { health, ports } = loaded.definition
  const port = health.kind === "http" ? health.port : ports[0]?.container
  const { dial, sshHost } = await tunnelToService(
    ctx,
    loaded,
    loaded.server.name,
    publicUrl,
  )
  const origin =
    port === undefined
      ? null
      : serviceOrigin(loaded.publish, sshHost, port, "tunnel")

  if (!origin) {
    throw new PcpError(
      "state",
      `${loaded.server.name} publishes no port PCP can ${words.portFor}. The owner can check its page.`,
    )
  }

  return {
    name: loaded.server.name,
    origin,
    dial,
    wake: async () =>
      (await wakeLoaded(ctx, loaded, publicUrl))?.started === true,
  }
}

// ---- The owner's voice (lib/core/voice/) ------------------------------------

/** What a voice key may hold: what fits in one header, and no more. */
const HEADER_SAFE = /^[\x21-\x7e]+$/

/**
 * The value of a voice provider's key, for the two places below and no
 * other: found by the secret's name for the voice setting (its scope is
 * checked there), and only when that is still the secret the setting has.
 */
async function voiceKey(
  ctx: VaultContext,
  secret: NonNullable<VoiceTarget["secret"]>,
): Promise<string> {
  const found = await resolveSecretRef(ctx, secret.name, {
    kind: "setting",
    consumer: SETTING_USES.voice,
  })

  if (found?.id !== secret.id) {
    throw new PcpError(
      "forbidden",
      "That secret is not the voice provider's key.",
    )
  }

  return headerValue(ctx, found.id)
}

async function headerValue(ctx: VaultContext, id: string): Promise<string> {
  const value = (await readSecretValue(ctx, id)).trim()

  if (!HEADER_SAFE.test(value)) {
    throw new PcpError(
      "state",
      "The API key is empty or has a character a header cannot carry.",
    )
  }

  return value
}

/**
 * How PCP itself asks a voice provider for its voices (ElevenLabs) or its
 * models (Orq): only a preset that has such a list, at the public address
 * PCP names. An address someone typed, in the app or on Settings, is never
 * requested by PCP; an API endpoint at Orq's is orqEndpointHeader's. The e2e
 * suite's build, and no release, takes a fake Orq's address from
 * PCP_ORQ_API_URL, as linked repositories do GitHub's.
 */
export async function voiceProviderHeader(
  ctx: VaultContext,
  provider: VoiceProvider,
): Promise<{
  base: string
  headers: Record<string, string>
  sendOptions: SendOptions
}> {
  const { baseUrl, auth } = VOICE_KIND_INFO[provider.kind]
  const target = await voiceTarget(ctx, provider)

  if (
    (provider.kind !== "elevenlabs" && provider.kind !== "orq") ||
    !baseUrl ||
    !auth ||
    !target.secret
  ) {
    throw new PcpError("state", "PCP cannot ask this voice provider itself.")
  }

  const fake = provider.kind === "orq" ? fakeOrq() : undefined

  return {
    base: fake || baseUrl,
    headers: {
      [auth.header]: `${auth.prefix}${await voiceKey(ctx, target.secret)}`,
    },
    sendOptions: { publicOnly: !fake },
  }
}

/**
 * Where PCP asks a chat gateway of the owner's, for its models and its
 * answers (voice/chat-models.ts, chat-client.ts) and nothing else: the
 * address it has now and its key, in its own header, by the rules above with
 * the chats setting as what uses it. Never for a phone. The e2e suite's fake
 * Orq stands in here too.
 */
export async function chatGatewayAccess(
  ctx: VaultContext,
  gateway: ChatGateway,
): Promise<{
  base: string
  headers: Record<string, string>
  sendOptions: SendOptions
  /** The secret's name, for the request log. */
  secret: string
}> {
  const { baseUrl, auth, secret, problem } = await chatTarget(ctx, gateway)

  if (problem || !baseUrl || !auth || !secret) {
    throw new PcpError("state", problem ?? "This chat gateway has no address.")
  }

  const found = await resolveSecretRef(ctx, secret.name, {
    kind: "setting",
    consumer: SETTING_USES.voiceChats,
  })

  if (found?.id !== secret.id) {
    throw new PcpError("forbidden", "That secret is not the gateway's key.")
  }

  const fake = gateway.kind === "orq" ? fakeOrq() : undefined

  return {
    base: fake ? `${fake.replace(/\/+$/, "")}/v3/router` : baseUrl,
    headers: {
      [auth.header]: `${auth.prefix}${await headerValue(ctx, found.id)}`,
    },
    sendOptions: { publicOnly: !fake },
    secret: secret.name,
  }
}

function fakeOrq(): string | undefined {
  return fakeGitHubAllowed() ? process.env.PCP_ORQ_API_URL?.trim() : undefined
}

/**
 * The same for one of the owner's API endpoints whose address is Orq's
 * router: its own secret, in its own header, to the origin it goes to
 * already, and only for Orq's lists of models.
 */
export async function orqEndpointHeader(
  ctx: VaultContext,
  endpoint: SpeechEndpoint,
): Promise<Awaited<ReturnType<typeof voiceProviderHeader>>> {
  const origin = orqOrigin(endpoint.baseUrl)
  if (!origin) throw new PcpError("state", "That endpoint is not Orq's.")
  const { header, prefix } = endpoint.auth
  const fake = fakeOrq()

  return {
    base: fake || origin,
    headers: {
      [header]: `${prefix}${await headerValue(ctx, endpoint.secretId)}`,
    },
    sendOptions: { publicOnly: !fake },
  }
}

/** What a phone is handed (POST /voice/providers/{id}/key). */
export type VoiceKeyHandoff = {
  provider_id: string
  driver: VoiceDriver
  base_url: string
  auth: VoiceAuth
  key: string
  version: string
}

/**
 * The one place PCP gives out a secret's value: a voice provider's API key,
 * to the owner's own phone, because it speaks to the provider itself. Only
 * for a live phone whose "Share voice keys" the owner ticked, read again
 * from its row here; only for a provider of the voice setting that phones
 * speak to directly; only its text secret, in scope for that setting. Each
 * is in the request log by the secret's name before the value is answered,
 * at most VOICE_KEY_HANDOFFS_PER_HOUR an hour for one phone. The value goes
 * in that one answer: no error or log line here quotes it.
 */
export async function voiceKeyForDevice(
  scope: Pick<VoiceScope, "ctx" | "tokenId">,
  providerId: string,
): Promise<VoiceKeyHandoff> {
  const started = Date.now()
  const { ctx, tokenId } = scope
  const phone = await db().apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId },
    select: {
      voiceDevice: true,
      voiceKeys: true,
      revokedAt: true,
      expiresAt: true,
    },
  })

  if (
    !phone ||
    phone.revokedAt ||
    (phone.expiresAt && phone.expiresAt.getTime() <= started)
  ) {
    throw new VoiceError("unauthorized", "This phone is no longer signed in.")
  }

  if (!phone.voiceDevice) {
    throw new VoiceError(
      "not_voice_device",
      "A voice key goes to the owner's phone only.",
    )
  }

  if (!phone.voiceKeys) {
    throw new VoiceError(
      "keys_not_shared",
      "The owner does not share voice keys with this phone.",
    )
  }

  if (!checkRateLimit(`voice-key:${tokenId}`, KEY_HANDOFF_RATE).allowed) {
    throw new VoiceError("paced", "Too many keys asked for in an hour.", {
      retry_after_ms: KEY_HANDOFF_RATE.windowMs / KEY_HANDOFF_RATE.max,
    })
  }

  const provider = await requireVoiceProvider(ctx, providerId)
  const target = await voiceTarget(ctx, provider)

  if (target.driver === "pcp_relay") {
    throw new VoiceError(
      "forbidden",
      "PCP speaks with this provider itself: it has no key for a phone.",
    )
  }

  const { secret, baseUrl, auth, version } = target

  if (target.problem || !secret || !baseUrl || !auth || !version) {
    throw new PcpError(
      "state",
      `This voice provider cannot be used as it is. ${target.problem ?? ""}`.trim(),
    )
  }

  const key = await voiceKey(ctx, secret)
  await appendRequestLog({
    vaultId: ctx.vaultId,
    dek: ctx.dek,
    tokenId,
    tool: VOICE_KEY_LOG_TOOL,
    ok: true,
    ms: Date.now() - started,
    secret: secret.name,
  })
  await noteVoiceHandoff(ctx, {
    providerId: provider.id,
    tokenId,
    at: new Date().toISOString(),
  })

  return {
    provider_id: provider.id,
    driver: target.driver,
    base_url: baseUrl,
    auth,
    key,
    version,
  }
}

/** A self-hosted voice: one of the owner's services, through SSH only. */
export async function voiceService(
  ctx: VaultContext,
  provider: VoiceProvider,
  publicUrl: string,
): Promise<OwnService> {
  if (provider.kind !== "service" || !provider.serviceId) {
    throw new PcpError("state", "That voice provider is no service.")
  }

  return reachOwnService(ctx, provider.serviceId, publicUrl, {
    gone: "The voice's service is gone or turned off. The owner can choose it again on Settings → Voice.",
    use: "PCP Voice can use it",
    portFor: "speak with",
  })
}

async function basicCredential(
  ctx: VaultContext,
  server: OpenServer,
): Promise<Credential> {
  if (!server.authSecretId || !server.authUsername) {
    throw new PcpError(
      "state",
      `${server.name} has no user name and secret configured.`,
    )
  }

  const password = await readSecretValue(ctx, server.authSecretId)

  // A line break would end an IMAP login line early, and a header cannot
  // carry one: say so without the value.
  if (/[\u0000\r\n]/.test(password)) {
    throw new PcpError(
      "state",
      `${server.name}'s secret has a line break or another character PCP cannot send. Check the secret's value.`,
    )
  }

  const token = Buffer.from(`${server.authUsername}:${password}`).toString(
    "base64",
  )

  return {
    headers: { Authorization: `Basic ${token}` },
    redact: [password, token, `Basic ${token}`],
    login: { username: server.authUsername, password },
  }
}

/**
 * What a mail or calendar account signs in with: its login, its bearer
 * token, or the OAuth token PCP holds for it, renewed by onUnauthorized when
 * the server refuses it (null then means the owner has to connect it again).
 */
async function mailCredential(
  ctx: VaultContext,
  server: OpenServer,
  { publicUrl }: { publicUrl: string },
): Promise<MailCredential> {
  const { headers, redact, login } = await credential(ctx, server, {
    publicUrl,
  })

  if (server.authType !== "oauth") {
    return { headers, redact, login }
  }

  let sent = headers

  return {
    headers,
    redact,
    login: null,
    onUnauthorized: async () => {
      try {
        const renewed = await credential(ctx, server, {
          publicUrl,
          renew: true,
          refused: sent,
        })
        sent = renewed.headers
        return { headers: renewed.headers, redact: renewed.redact }
      } catch (error) {
        if (error instanceof UnauthorizedError) {
          return null
        }

        throw error
      }
    },
  }
}

export type UpstreamConnection = {
  client: Client
  transport: StreamableHTTPClientTransport
  provider: PcpOAuthProvider | null
  /** The server's last answer that was not a success, if any. */
  refusal: () => Refusal | undefined
  /**
   * What the server's answers must not repeat: its secrets and headers as
   * sent, and an OAuth server's tokens, the ones it was sent and any the
   * SDK renewed since.
   */
  secrets: () => Promise<string[]>
  /**
   * What a Google server asked during this connection's calls that PCP
   * declined (google/approval.ts), in its own words, made plain.
   */
  declined: () => string[]
  close: () => Promise<void>
}

/**
 * What the server said when it turned a request down. The SDK's error keeps
 * the status and the body, but not the WWW-Authenticate header, which is
 * where a server says why it refused a token.
 */
type Refusal = {
  status: number
  challenge: string | null
  /** A request to slow down (429, or 503 with Retry-After), for the gate. */
  throttle: Throttle | null
  /** Where it redirects to, when that was not followed. */
  movedTo: string | null
}

/** The refusal behind an error thrown while connecting. */
const refusals = new WeakMap<object, Refusal>()

/** Where a redirect leads, without its query: plain text of a URL's own. */
function redirectAddress(response: Response, from: URL): string | null {
  const location = response.headers.get("location")

  if (response.status < 300 || response.status > 399 || !location) {
    return null
  }

  try {
    const { origin, pathname } = new URL(location, from)
    return origin === "null" ? null : `${origin}${pathname}`.slice(0, 200)
  } catch {
    return null
  }
}

/** The secrets of the connection an error was thrown while opening. */
const connectSecrets = new WeakMap<object, () => Promise<string[]>>()

/** An OAuth server's tokens as PCP holds them now. */
async function oauthTokens(
  provider: PcpOAuthProvider | null,
): Promise<string[]> {
  const tokens = provider
    ? await provider.tokens().catch(() => undefined)
    : undefined
  return [tokens?.access_token, tokens?.refresh_token].filter(
    (value): value is string => typeof value === "string",
  )
}

/** The secrets to take out of an error from a server, opened or not. */
async function failureSecrets(
  error: unknown,
  connection: UpstreamConnection | null,
): Promise<string[]> {
  const secrets =
    connection?.secrets ??
    (error !== null && typeof error === "object"
      ? connectSecrets.get(error)
      : undefined)
  return secrets ? secrets() : []
}

/**
 * How the SDK's transport signs in to an OAuth server: with the token PCP
 * holds, renewed when the server refuses it (renewedOAuthTokens) rather than
 * by the SDK, which would renew once for every call that is refused.
 */
function transportSignIn(
  ctx: VaultContext,
  server: OpenServer,
  provider: PcpOAuthProvider,
  publicUrl: string,
): AuthProvider {
  let sent: string | undefined
  let renewed: string | undefined

  return {
    token: async () =>
      (sent = renewed ?? (await provider.tokens())?.access_token),
    onUnauthorized: async ({ response, fetchFn }) => {
      const { resourceMetadataUrl } = extractWWWAuthenticateParams(response)
      renewed = (
        await renewedOAuthTokens(ctx, server, {
          publicUrl,
          refused: sent,
          ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
          fetchFn,
        })
      ).access_token
    },
  }
}

/**
 * A connected client for one server. The caller closes it. An OAuth server
 * without tokens throws UnauthorizedError; the owner connects it from the UI.
 */
export async function openUpstream(
  ctx: VaultContext,
  server: OpenServer,
  {
    publicUrl,
    renew = false,
    reach: given,
  }: {
    publicUrl: string
    renew?: boolean
    /** The way in, where the service's rows do not say it yet (readTrial). */
    reach?: Pick<SendOptions, "dial">
  },
): Promise<UpstreamConnection> {
  const provider =
    server.authType === "oauth"
      ? new PcpOAuthProvider(ctx, server, {
          redirectUrl: oauthRedirectUrl(publicUrl),
          publicUrl,
        })
      : null

  const { headers, redact } = await credential(ctx, server, { renew })
  const sent = await oauthTokens(provider)
  const secrets = async () => [
    ...redact,
    ...sent,
    ...(await oauthTokens(provider)),
  ]
  const endpoint = new URL(server.url)
  // A service's MCP server is reached through its SSH server; a public-only
  // server's requests, and its OAuth requests (the SDK makes those through
  // this too), reach public addresses only.
  const tunnel = given ?? (await serviceTunnel(ctx, server, publicUrl))
  const reach = tunnel
    ? checkedFetch(tunnel, { followRedirects: true })
    : (serverFetch(server) ?? fetch)
  let refusal: Refusal | undefined
  const transport = new StreamableHTTPClientTransport(endpoint, {
    // Never cached: these are live calls carrying credentials. It also keeps
    // a host that wraps fetch with a cache (Next.js) out of the way when the
    // SDK aborts its event stream on close.
    requestInit: { headers, cache: "no-store" },
    ...(provider
      ? { authProvider: transportSignIn(ctx, server, provider, publicUrl) }
      : {}),
    fetch: async (url, init) => {
      const response = await reach(url, init)

      // Only the server's own answers: not the sign-in's discovery or token
      // requests, which the SDK reports itself.
      if (!response.ok && String(url) === endpoint.href) {
        refusal = {
          status: response.status,
          challenge: response.headers.get("www-authenticate"),
          throttle: httpThrottle(
            response.status,
            response.headers,
            server.name,
          ),
          movedTo: redirectAddress(response, endpoint),
        }
      }

      return response
    },
  })
  const declined: string[] = []
  const client = upstreamClient(server, declined)

  try {
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS })
  } catch (error) {
    await transport.close().catch(() => {})

    if (error !== null && typeof error === "object") {
      if (refusal) {
        refusals.set(error, refusal)
      }

      connectSecrets.set(error, secrets)
    }

    throw error
  }

  // A Google tool list without the revision's cache hints is read as one
  // that has them absent (google/wire.ts), JSON or event stream alike.
  if (server.authType === "google") {
    const deliver = transport.onmessage

    transport.onmessage = (message) => deliver?.(withListDefaults(message))
  }

  return {
    client,
    transport,
    provider,
    refusal: () => refusal,
    secrets,
    declined: () => [...declined],
    close: async () => {
      await client.close().catch(() => {})
    },
  }
}

/**
 * The MCP client for a server. Every server but Google's gets the plain
 * one, as always: the 2025 handshake and no client capabilities. Google's
 * servers (`authType` "google") mostly speak the 2026-07-28 revision and ask
 * for a confirmation on some calls with a form elicitation, without which
 * they withhold data or refuse the call (google/approval.ts). For them alone
 * PCP negotiates (`server/discover`, then the per-request `_meta` envelope
 * with the client's capabilities), declares form elicitation and answers it:
 * the SDK fulfils an `input_required` answer through the handler and calls
 * again with Google's `requestState` and the answer. Negotiation, not a pin:
 * People's server still answers `server/discover` with "Method not
 * supported" and speaks only the 2025 handshake, which `auto` falls back to
 * on that definite answer (a pin refused it, kaperkunde/pcp#230).
 */
function upstreamClient(server: OpenServer, declined: string[]): Client {
  if (server.authType !== "google") {
    return new Client(PCP_CLIENT_INFO)
  }

  const client = new Client(PCP_CLIENT_INFO, {
    capabilities: { elicitation: { form: {} } },
    versionNegotiation: { mode: "auto" },
  })

  client.setRequestHandler("elicitation/create", (request) => {
    const decision = answerGoogleElicitation(request.params)

    if (decision.declined !== undefined) {
      declined.push(decision.declined)
    }

    return decision.answer
  })

  return client
}

export type { SyncResult }

/**
 * PCP's private key for an SSH server. Decrypted here, for the one
 * connection, and handed to the ssh module's client, never further.
 */
async function sshIdentity(
  ctx: VaultContext,
  server: OpenServer,
): Promise<SshIdentity> {
  // Everything that signs in over SSH asks for the key here.
  requireFeature("ssh")

  if (!server.authSecretId) {
    throw new PcpError(
      "state",
      `${server.name} has no key of PCP's: make a new one on its page in PCP.`,
    )
  }

  return { privateKey: await readSecretValue(ctx, server.authSecretId) }
}

/**
 * How a storage root opens an SFTP session: on its SSH server's long-lived
 * connection, made with PCP's key for that server, decrypted here when the
 * session is opened and handed to the ssh module, never further. A host
 * whose key the owner has not pinned is not connected to (openSftp refuses).
 */
export function storageConnect(
  ctx: VaultContext,
  loaded: LoadedStorage,
): StorageConnect {
  // PCP's own store is in its data folder: no SSH server, no key.
  if (isLocalStore(loaded.root)) {
    return localConnect
  }

  return async () => {
    const host = loaded.host

    if (!host || !isSshKind(host.kind)) {
      throw new PcpError(
        "state",
        `${loaded.server.name}'s SSH server is no longer in PCP, so PCP cannot reach the folder.`,
      )
    }

    const session = await openSftp(
      host.id,
      sshTarget(host),
      await sshIdentity(ctx, host),
    )
    return remoteFs(session.sftp, session.release)
  }
}

/**
 * A storage root's folder for the owner's file browser, opened for one
 * request: `run` gets it, and the session is closed after. Refused while
 * the root's SSH server is gone or its host key not pinned. What is done
 * there for a token takes its `guard`; the owner's own pages have none.
 */
export async function withStorageFolder<T>(
  ctx: VaultContext,
  serverId: string,
  { publicUrl, guard }: { publicUrl: string; guard?: PathGuard },
  run: (folder: StorageFolder, loaded: LoadedStorage) => Promise<T>,
): Promise<T> {
  const loaded = await loadStorageRoot(ctx, serverId)
  const unreachable = unreachableReason(loaded, publicUrl)

  if (unreachable) {
    throw new PcpError("state", unreachable.split("\n")[0]!)
  }

  return withFolder(
    ctx,
    loaded,
    storageConnect(ctx, loaded),
    (folder) => run(folder, loaded),
    guard,
  )
}

/**
 * Saves files that arrived by upload links made with a store as their
 * destination (store-uploads.ts), each store opened with the key this
 * request holds, whoever's it is, and at the levels the link's own token has
 * for its folders now (#238). A folder that asks takes a file only where the
 * owner's upload page named it. Run by check_upload and, after the answer,
 * by any request that brings the vault's key.
 */
export function deliverUploads(
  ctx: VaultContext,
  {
    publicUrl,
    ...options
  }: {
    publicUrl: string
    tokenId?: string
    uploadLinkId?: string
    retryNow?: boolean
  },
): Promise<Delivery[]> {
  return deliverStoreUploads(ctx, {
    ...options,
    open: async ({ storeId, tokenId, folder: into, shown }, run) => {
      const levels = await loadStoreLevels(ctx, tokenId, storeId)
      const names = folderNames(into)
      const guard = pathGuard(
        storeId,
        levels,
        shown ? namedPass(storeId, levels, names) : undefined,
      )
      // As it is named, before anything connects or is made; the store
      // checks what the name leads to.
      guard.reach(names)

      return withStorageFolder(
        ctx,
        storeId,
        { publicUrl, guard },
        (folder, loaded) => {
          if (loaded.server.readOnly) {
            throw new PcpError(
              "state",
              `${loaded.server.name} is read-only in PCP now, so nothing is saved there.`,
            )
          }
          return run(folder)
        },
      )
    },
  })
}

/**
 * One batch of the owner's conversion of a store, encrypted or plain
 * (storage/convert.ts), on its backend opened for this request.
 */
export async function convertStore(
  ctx: VaultContext,
  serverId: string,
  to: StoreMode,
  { publicUrl }: { publicUrl: string },
  options?: { budgetMs?: number; maxFiles?: number },
): Promise<ConversionStep> {
  const loaded = await loadStorageRoot(ctx, serverId)
  const unreachable = unreachableReason(loaded, publicUrl)

  if (unreachable) {
    throw new PcpError("state", unreachable.split("\n")[0]!)
  }

  return convertStoreStep(ctx, loaded, storageConnect(ctx, loaded), to, options)
}

/**
 * One file of a store as a stream, whole or a range (`offset`, `length`),
 * for the owner's download: decrypted as it is read when the store is
 * encrypted. The session stays open while the stream is read and closes
 * when it ends.
 */
export async function openStorageDownload(
  ctx: VaultContext,
  serverId: string,
  path: string,
  { publicUrl }: { publicUrl: string },
  range?: { offset?: number; length?: number },
): Promise<OpenedFile> {
  const loaded = await loadStorageRoot(ctx, serverId)
  const unreachable = unreachableReason(loaded, publicUrl)

  if (unreachable) {
    throw new PcpError("state", unreachable.split("\n")[0]!)
  }

  const { folder, end: close } = await openStoreFolder(
    ctx,
    loaded,
    storageConnect(ctx, loaded),
  )

  try {
    const file = await folder.open(path, range)
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      close()
    }
    file.stream.once("close", end)
    file.stream.once("error", end)
    file.stream.once("end", end)
    return file
  } catch (error) {
    close()
    throw error
  }
}

/**
 * PCP's own store as one zip, for the owner's Files page (storage/zip.ts).
 * Only PCP's own disk: a storage folder is on the owner's server already.
 */
export async function openStorageZip(
  ctx: VaultContext,
  serverId: string,
  { publicUrl }: { publicUrl: string },
): Promise<{ name: string; stream: Readable }> {
  const loaded = await loadStorageRoot(ctx, serverId)

  if (!isLocalStore(loaded.root)) {
    throw new PcpError(
      "forbidden",
      "Only PCP's own files download as one zip: a storage folder's files are on your server already.",
    )
  }

  const unreachable = unreachableReason(loaded, publicUrl)

  if (unreachable) {
    throw new PcpError("state", unreachable.split("\n")[0]!)
  }

  const { folder, end } = await openStoreFolder(
    ctx,
    loaded,
    storageConnect(ctx, loaded),
  )

  return {
    name: `${loaded.server.name}.zip`,
    stream: await zipStore(folder, loaded.server.name, end),
  }
}

/**
 * An upstream tool's outputSchema as the catalogue keeps it: an object
 * schema of a bounded size, else nothing (describe then shows none).
 */
function keptOutputSchema(schema: unknown): unknown {
  return schema !== null &&
    typeof schema === "object" &&
    !Array.isArray(schema) &&
    JSON.stringify(schema).length <= MAX_OUTPUT_SCHEMA_CHARS
    ? schema
    : undefined
}

/**
 * The icons an upstream gave a tool, as the catalogue keeps them: an https
 * address or an image as a data: URI, of a bounded length, with its type,
 * sizes and theme, and nothing else.
 */
function keptIcons(icons: unknown): unknown {
  if (!Array.isArray(icons)) {
    return undefined
  }

  const kept = icons
    .filter(
      (icon): icon is Record<string, unknown> =>
        icon !== null &&
        typeof icon === "object" &&
        typeof icon.src === "string" &&
        icon.src.length <= MAX_ICON_SRC_CHARS &&
        /^(https:|data:image\/)/i.test(icon.src),
    )
    .slice(0, MAX_TOOL_ICONS)
    .map((icon) => ({
      src: icon.src,
      ...(typeof icon.mimeType === "string" ? { mimeType: icon.mimeType } : {}),
      ...(Array.isArray(icon.sizes) &&
      icon.sizes.every((size) => typeof size === "string")
        ? { sizes: icon.sizes.slice(0, 8) }
        : {}),
      ...(icon.theme === "light" || icon.theme === "dark"
        ? { theme: icon.theme }
        : {}),
    }))

  return kept.length > 0 ? kept : undefined
}

/**
 * An exit, ready for one request: the SSH connection it leaves through
 * opened (or found open) with PCP's key, decrypted here and handed to the
 * ssh module, never further.
 *
 * `dialer` may open the connection again with that key while the request
 * runs; `background` never does (it is the browser's proxy, which dials
 * between requests holding no key: when the connection has closed, its
 * dials fail until the next call that uses the exit opens it again).
 *
 * A host whose key the owner has not pinned is not connected to.
 */
export type OpenedExit = { dialer: ExitDialer; background: ExitDialer }

export async function openExit(
  ctx: VaultContext,
  exit: ExitView,
  { publicUrl }: { publicUrl: string },
): Promise<OpenedExit> {
  if (exit.kind !== "ssh" && exit.kind !== "service") {
    throw new PcpError(
      "state",
      `The exit ${exit.name} is a kind this version of PCP cannot open yet.`,
    )
  }

  requireFeature("ssh")

  if (exit.kind === "service") {
    requireFeature("services")
  }

  // A VPN service's exit: its container, its proxy and its login, all read
  // here, before anything connects.
  const proxy = exit.kind === "service" ? await exitProxy(ctx, exit) : null

  const server = await findServer(ctx, {
    id: exit.serverId,
    vaultId: ctx.vaultId,
  })

  if (!server || !isSshKind(server.kind)) {
    throw new PcpError(
      "state",
      `The exit ${exit.name}'s SSH server is no longer in PCP.`,
    )
  }

  const target = sshTarget(server)
  const page = `${publicUrl.replace(/\/+$/, "")}/servers/${server.id}`

  if (!target.hostKey) {
    throw new PcpError(
      "state",
      `PCP has not pinned ${server.name}'s host key yet, so the exit ${exit.name} does not connect: the owner checks the server on its page first.\n${page}`,
    )
  }

  if (!server.enabled) {
    throw new PcpError(
      "state",
      `${server.name} is turned off in PCP, so the exit ${exit.name} is closed.`,
    )
  }

  const identity = await sshIdentity(ctx, server)
  let remote: string | null

  try {
    ;({ remoteAddress: remote } = await ensureSshConnection(
      server.id,
      target,
      identity,
    ))
  } catch (error) {
    throw new PcpError(
      "upstream",
      `The exit ${exit.name} could not be opened: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`,
    )
  }

  const own = () => {
    const now = sshConnectionAddress(server.id, target) ?? remote
    return [now, isIP(target.host) ? target.host : null].filter(
      (address): address is string => !!address,
    )
  }
  const info = { id: exit.id, name: exit.name, label: exit.label }

  // Kind "ssh": a channel from the SSH server to the checked address.
  // Kind "service": a channel to the one loopback port PCP published the
  // container's proxy on, then the proxy's handshake to the checked
  // address; nothing else on the SSH server's loopback is ever reached.
  const transport = (key: SshIdentity | null): ExitTransport =>
    proxy
      ? proxiedTransport(
          async (signal) => {
            await assertExitOn(exit.id, exit.name)
            return openChannel(
              server.id,
              target,
              key,
              EXIT_PUBLISH_ADDRESS,
              proxy.port,
              { signal },
            )
          },
          { protocol: proxy.protocol, auth: proxy.auth },
          own,
        )
      : {
          own,
          open: async (address, port, signal) => {
            await assertExitOn(exit.id, exit.name)
            return openChannel(server.id, target, key, address, port, {
              signal,
            })
          },
        }

  return {
    dialer: makeExitDialer(info, transport(identity)),
    background: makeExitDialer(info, transport(null)),
  }
}

/**
 * A VPN service's exit as it is dialed: the loopback port its proxy is
 * published on, its protocol, and the login PCP made for it (the managed
 * secret, decrypted here). A service that is gone, off, moved or not an
 * exit's is not dialed.
 */
async function exitProxy(
  ctx: VaultContext,
  exit: ExitView,
): Promise<{ port: number; protocol: "http" | "socks5"; auth?: ProxyAuth }> {
  const loaded = exit.serviceId
    ? await loadService(ctx, exit.serviceId).catch(() => null)
    : null

  if (!loaded) {
    throw new PcpError(
      "state",
      `The exit ${exit.name}'s service is no longer in PCP.`,
    )
  }

  const registers = loaded.definition.registers

  if (registers.kind !== "exit" || loaded.host?.id !== exit.serverId) {
    throw new PcpError(
      "state",
      `${loaded.server.name} does not serve the exit ${exit.name} any more.`,
    )
  }

  if (!loaded.server.enabled) {
    throw new PcpError(
      "state",
      `${loaded.server.name} is turned off in PCP, so the exit ${exit.name} is closed.`,
    )
  }

  const port = loaded.publish.ports.find(
    (entry) => entry.container === registers.port,
  )?.host

  if (port === undefined || loaded.publish.address !== EXIT_PUBLISH_ADDRESS) {
    throw new PcpError(
      "state",
      `${loaded.server.name}'s proxy is not published on its SSH server's loopback, so the exit ${exit.name} does not open.`,
    )
  }

  return {
    port,
    protocol: registers.protocol,
    ...(registers.auth ? { auth: await exitProxyAuth(ctx, loaded) } : {}),
  }
}

/** The login of an exit service's proxy, from the password PCP made for it. */
async function exitProxyAuth(
  ctx: VaultContext,
  loaded: LoadedService,
): Promise<ProxyAuth> {
  if (!loaded.server.authSecretId) {
    throw new PcpError(
      "state",
      `${loaded.server.name} has lost the password PCP made for its proxy: remove it and launch it again.`,
    )
  }

  return {
    username: EXIT_PROXY_USER,
    password: await readSecretValue(ctx, loaded.server.authSecretId),
  }
}

/**
 * The owner removes an exit. A VPN service's exit takes its service with
 * it when asked (its container removed from the SSH server first, then the
 * service, whose exit and levels go with it); otherwise the service keeps
 * running, its proxy still on the SSH server's loopback only.
 */
export async function removeExit(
  ctx: VaultContext,
  exitId: string,
  { service = false }: { service?: boolean },
  options: ServiceOptions,
): Promise<string> {
  requireFeature("ssh")

  const exit = await getExit(ctx, exitId)

  if (exit.kind === "service" && exit.serviceId && service) {
    const said = await removeService(
      ctx,
      exit.serviceId,
      { volumes: true, registered: false },
      options,
    )
    return `Removed the exit ${exit.name} and its service. ${said}`
  }

  await deleteExit(ctx, exitId)
  return exit.kind === "service" && exit.service
    ? `Removed the exit ${exit.name}. ${exit.service.name} keeps running: remove it on its page.`
    : `Removed the exit ${exit.name}.`
}

/**
 * Opens an exit for a token's call and notes its name on the call's line
 * in the request log (never the site).
 */
export async function openExitForCall(
  ctx: VaultContext,
  tokenId: string,
  exit: ExitView,
  { publicUrl, tool }: { publicUrl: string; tool: string },
): Promise<OpenedExit> {
  const opened = await openExit(ctx, exit, { publicUrl })
  noteExitUsed({
    vaultId: ctx.vaultId,
    dek: ctx.dek,
    tokenId,
    tool,
    exit: exit.name,
  })
  return opened
}

/** The exits a browser call may use, opened here when a tab needs one. */
export function browserExitsFor(
  ctx: VaultContext,
  tokenId: string,
  publicUrl: string,
  options: { ownerAllowed?: string } = {},
) {
  return browserExits(ctx, tokenId, publicUrl, {
    ...options,
    open: openExitForCall,
  })
}

/**
 * Reads the server's tool list into the catalogue. Tools that disappeared
 * are removed; the owner's description overrides survive a resync. A read
 * that found tools applies, once, the levels and tiers the owner saved by
 * name with their approval of the server (proposed-access.ts).
 */
export async function syncServerTools(
  ctx: VaultContext,
  server: OpenServer,
  options: Parameters<typeof readServerTools>[2],
): Promise<SyncResult> {
  const result = await readServerTools(ctx, server, options)

  // Read from the row: the server handed in may be from before they were
  // saved.
  if (result.status === "ok") {
    await applyPendingAccess(ctx, server.id)
  }

  return result
}

async function readServerTools(
  ctx: VaultContext,
  server: OpenServer,
  {
    publicUrl,
    byOwner = false,
  }: {
    publicUrl: string
    /**
     * The owner asked for this read (see syncEndpointTools). An SSH server's
     * host key is pinned only by one (see syncSshTools).
     */
    byOwner?: boolean
  },
): Promise<SyncResult> {
  if (server.kind === "openapi") {
    let reach: Pick<SendOptions, "dial"> | null

    try {
      reach = await serviceTunnel(ctx, server, publicUrl)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await setServerStatus(ctx, server.id, "error", message)
      return {
        status: "error",
        message,
        toolCount: await db().mcpTool.count({ where: { serverId: server.id } }),
      }
    }

    return syncEndpointTools(ctx, server, {
      byOwner,
      ...(reach ? { reach } : {}),
    })
  }

  const off = (await offServers(ctx, [server])).get(server.id)

  if (off) {
    requireFeature(off)
  }

  if (server.kind === "browser") {
    return syncBrowserTools(ctx, server)
  }

  if (server.kind === "wrapper") {
    return syncWrapperTools(ctx, server)
  }

  if (isDeviceKind(server.kind)) {
    return syncDeviceTools(ctx, server)
  }

  if (isVoiceKind(server.kind)) {
    return syncVoiceSettingsTools(ctx, server)
  }

  if (isSupportKind(server.kind)) {
    return syncSupportTools(ctx, server)
  }

  if (isLogKind(server.kind)) {
    return syncLogTools(ctx, server)
  }

  if (isSshKind(server.kind)) {
    return syncSshTools(ctx, server, await sshIdentity(ctx, server), {
      publicUrl,
      byOwner,
    })
  }

  if (isStorageKind(server.kind)) {
    const loaded = await loadStorageRoot(ctx, server.id)

    return syncStorageTools(
      ctx,
      loaded,
      // Only the owner's check connects: a read for an assistant stores
      // the tools as they are.
      byOwner && !unreachableReason(loaded, publicUrl)
        ? storageConnect(ctx, loaded)
        : null,
      { publicUrl },
    )
  }

  if (isServiceKind(server.kind)) {
    const loaded = await loadService(ctx, server.id)
    let access: ServiceAccess | null = null

    try {
      access = byOwner ? await serviceAccess(ctx, loaded, { publicUrl }) : null
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await setServerStatus(ctx, server.id, "error", message)
      return { status: "error", message, toolCount: 0 }
    }

    return syncServiceTools(loaded, access, { byOwner })
  }

  if (isMailKind(server.kind) || isCalendarKind(server.kind)) {
    let signIn: MailCredential

    try {
      signIn = await mailCredential(ctx, server, { publicUrl })
    } catch (error) {
      const result = describeFailure(server, error, null)
      await setServerStatus(ctx, server.id, result.status, result.message)
      return { ...result, toolCount: 0 }
    }

    return isCalendarKind(server.kind)
      ? syncCalendarTools(ctx, server, signIn)
      : syncMailTools(ctx, server, signIn)
  }

  let connection: UpstreamConnection | null = null

  try {
    connection = await openUpstream(ctx, server, { publicUrl })
    const { tools } = await connection.client.listTools(undefined, {
      timeout: CONNECT_TIMEOUT_MS,
    })
    // Assistants read these words too, so the credential is taken out.
    const scrub = makeRedactor(await connection.secrets())
    const toolCount = await storeTools(
      ctx,
      server.id,
      tools.map((tool) => ({
        name: tool.name,
        title: tool.title === undefined ? undefined : scrub.text(tool.title),
        description:
          tool.description === undefined
            ? undefined
            : scrub.text(tool.description),
        inputSchema: scrub.value(tool.inputSchema) as typeof tool.inputSchema,
        annotations: tool.annotations,
        outputSchema: keptOutputSchema(scrub.value(tool.outputSchema)),
        icons: keptIcons(tool.icons),
      })),
    )
    // A name MCP does not allow is kept (the server answers to it), and
    // said in the server's status, for the owner to take up with its makers.
    const misnamed = tools
      .map((tool) => tool.name)
      .filter((name) => !isToolName(name))

    // The upstream's own description is a fallback for a server the owner
    // has not described yet.
    const given = connection.client.getInstructions()?.trim()
    const instructions = given === undefined ? undefined : scrub.text(given)
    if (instructions && !server.description) {
      await writeServer(ctx, server.id, {
        description: instructions.slice(0, 1000),
      })
    }

    const message =
      misnamed.length > 0
        ? `Some of its tools have names MCP does not allow (1 to 128 letters, digits, "_", "." or "-"), which some apps refuse: ${misnamed
            .slice(0, 5)
            .map((name) => JSON.stringify(name.slice(0, 80)))
            .join(
              ", ",
            )}${misnamed.length > 5 ? ` and ${misnamed.length - 5} more` : ""}.`
        : ""

    await setServerStatus(ctx, server.id, "ok", message, {
      lastSyncedAt: new Date(),
    })

    return { status: "ok", message, toolCount }
  } catch (error) {
    const result = describeFailure(server, error, connection)
    result.message = makeRedactor(await failureSecrets(error, connection)).text(
      result.message,
    )
    await setServerStatus(ctx, server.id, result.status, result.message)

    return { ...result, toolCount: 0 }
  } finally {
    await connection?.close()
  }
}

/**
 * One API endpoint call with its credential. An OAuth endpoint whose token
 * the API refuses (401) gets one renewed token and one more try: a refused
 * request did nothing, so sending it again is safe.
 */
async function callEndpoint(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  {
    publicUrl,
    open,
    keepBytes,
    placed = [],
    timeoutMs,
  }: {
    publicUrl: string
    open?: ResultOpener
    /** Keeps a file the API answers for the token (a PDF, an image). */
    keepBytes?: BytesKeeper
    /** Secrets a wrapper's call carries in its arguments (placeSecrets). */
    placed?: string[]
    /** The server's time limit for a call (lib/core/gate/). */
    timeoutMs?: number
  },
): Promise<CallToolResult> {
  try {
    const { headers, redact } = await credential(ctx, server, { publicUrl })
    const reach = await serviceTunnel(ctx, server, publicUrl)
    const signer =
      server.authType === "signed"
        ? await endpointSigner(ctx, server, reach ?? undefined)
        : undefined

    return await callEndpointTool(ctx, server, toolName, args, {
      authHeaders: headers,
      redact: [...redact, ...placed],
      ...(signer ? { signer } : {}),
      open,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(keepBytes ? { keepBytes } : {}),
      ...(reach ? { reach } : {}),
      ...(server.authType === "oauth"
        ? {
            renew: async () => {
              const renewed = await credential(ctx, server, {
                publicUrl,
                renew: true,
                refused: headers,
              })
              return { ...renewed, redact: [...renewed.redact, ...placed] }
            },
          }
        : {}),
    })
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      const message = needsSignInMessage(server)
      await setServerStatus(ctx, server.id, "auth_required", message)
      throw new PcpError("unauthorized", message)
    }

    // Its address rule at work: the assistant hands the owner the switch.
    if (error instanceof PublicOnlyRefusal) {
      throw new PcpError(
        "forbidden",
        withPublicOnlyLink(error.message, server, publicUrl),
      )
    }

    throw error
  }
}

export type CallOptions = {
  publicUrl: string
  /** The token the call is made for: the browser drives tabs as it. */
  tokenId?: string
  /** Keeps a long text whole for read_result (mail bodies, attachments). */
  keep?: ResultKeeper
  /** Keeps a file's bytes for the token (a mail attachment read). */
  keepBytes?: BytesKeeper
  /**
   * Opens a result the token kept, for the handles in the arguments
   * ({"$result": id}): they are replaced by what they stand for before
   * anything is sent, and an id the token has no result for is refused.
   */
  open?: ResultOpener
  /**
   * The store folders the owner allowed once for this call (#238): a
   * store's tool reaches them (storage/folder-levels.ts pathGuard).
   */
  folderPass?: FolderPass
  /**
   * The owner read this very call and allowed it (runCall). Only a report
   * about PCP looks at it (support/server.ts).
   */
  ownerAllowed?: boolean
  /**
   * Where a wrapper's call may carry the owner's secrets
   * (lib/core/wrappers/placeholders.ts): each {"$secret": name} in the
   * arguments is replaced here, only at a place this names, and the values
   * are scrubbed from the answer. Without it a placeholder is refused.
   */
  secrets?: SecretGrant
  /** The run_code or wrapper run the call is made for (code/runs.ts). */
  runId?: string
  /**
   * Told the id of the run a wrapper's tool starts for this call
   * (wrappers/run.ts), so the calling run's trace names it. Only a
   * wrapper's tool looks at it.
   */
  onRun?: (runId: string) => void
  /**
   * Aborts when the run the call is made for is over (its own limit, or it
   * ended), never because its client went away. The browser honours it: a
   * call waiting its turn on a tab, or running, stops waiting, is rejected
   * with the signal's reason, and its turn passes on. A call waiting for
   * its turn under pacing stops waiting too. Other kinds of server do not
   * look at it yet.
   */
  signal?: AbortSignal
  /**
   * The latest the call may still go, in epoch milliseconds: how long it
   * waits for its turn under pacing (lib/core/pacing/), the run's end for
   * a program's call, pacing's callDeadline() for one straight from a
   * request. Without it a call waits PACING_MAX_WAIT_MS at most.
   */
  deadline?: number
  /**
   * A browser call's pace, chosen by the wrapper whose run made it
   * (wrappers/run.ts): the browser paces the call by it, unless its tab has
   * a pace of its own (lib/core/pacing/). Nothing else looks at it.
   */
  pace?: PaceRange
  /**
   * The call's time limit under the gate (lib/core/gate/), set by
   * callServerTool: a kind that can stop itself at it does (an MCP call).
   */
  timeoutMs?: number
}

/**
 * Runs one tool of a server. Every real call passes here, whatever made it
 * (execute, run_code, a wrapper, the owner's answer to a request), so
 * this is where a server's calls go through the gate (lib/core/gate/: its
 * cool-down, pace, calls at once and time limit, by the server, before
 * anything is read or sent). The browser paces and gates its actions by
 * the tab's site instead (browser/call.ts), and a wrapper's tool by the
 * calls its program makes.
 */
export async function callServerTool(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  options: CallOptions,
): Promise<CallToolResult> {
  // Every way a tool of a server this PCP does not offer would run comes
  // through here: the browser's, an SSH server's, a service's.
  const off = (await offServers(ctx, [server])).get(server.id)

  if (off) {
    return familyNotInEdition(off)
  }

  if (server.kind === "browser") {
    return callBrowser(ctx, server, toolName, args, options)
  }

  return gateServerCall(
    ctx,
    server,
    toolName,
    { signal: options.signal, deadline: options.deadline },
    (timeoutMs) =>
      callPlaced(ctx, server, toolName, args, {
        ...options,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }),
  )
}

/** A server's call once the gate let it through, its secrets in place. */
async function callPlaced(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  options: CallOptions,
): Promise<CallToolResult> {
  const { args: sent, redact } = await placeSecrets(
    ctx,
    server,
    toolName,
    args,
    options.secrets,
  )

  if (redact.length === 0) {
    return dispatchCall(ctx, server, toolName, sent, options, [])
  }

  const scrub = makeRedactor(redact)

  try {
    return scrubResult(
      await dispatchCall(ctx, server, toolName, sent, options, redact),
      redact,
    )
  } catch (error) {
    if (isPcpError(error)) {
      throw new PcpError(error.code, scrub.text(error.message))
    }

    throw new PcpError(
      "upstream",
      `${server.name} could not be reached: ${scrub.text(error instanceof Error ? error.message : String(error))}`.slice(
        0,
        500,
      ),
    )
  }
}

/**
 * A browser call. A secret goes into the browser only as type's text,
 * {"$secret": name}, and never as an argument: the browser asks for the
 * value at the moment of typing (browser/call.ts), for the origin the
 * field is at then, and only here is it let through (browser-secrets.ts
 * admitSecretUse: the secret's origins and the token's allowance, or a
 * request to the owner) and decrypted (secrets.ts; a TOTP secret's code of
 * the moment). That is every way a type call comes: execute, run_code, a
 * wrapper or a browser flow (which needs the owner's binding for it too),
 * and the owner's own answer. The value is taken out of the answer and any
 * error, and the request log notes the secret's name and the origin.
 */
async function callBrowser(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  options: CallOptions,
): Promise<CallToolResult> {
  const found = findPlaceholders(args)

  if (found.length === 0) {
    return dispatchCall(ctx, server, toolName, args, options, [])
  }

  if (
    toolName !== "type" ||
    found.length !== 1 ||
    found[0]!.pointer !== "/text"
  ) {
    throw invalid(
      'A secret goes into the browser only as type\'s text, {"$secret": "<name>"}, which PCP types itself; no other tool or argument takes one.',
    )
  }

  // A wrapper's or a flow's call carries one only where the owner's
  // approval of it says so.
  // The secret that place was approved for, by id: the scope's gate is
  // passed only for that very secret, never for one that took its name.
  let boundSecretId: string | undefined

  if (options.secrets !== undefined) {
    for (const binding of matchGrant(
      found,
      options.secrets,
      `${server.slug}/${toolName}`,
    )) {
      boundSecretId = binding.secretId

      if (binding.url !== server.url) {
        throw invalid(
          `${server.name}'s address has changed since the owner allowed the secret "${binding.name}" there, so the call was not made.`,
        )
      }
    }
  }

  const { tokenId } = options

  if (!tokenId) {
    throw new PcpError("state", "The browser is used through a token.")
  }

  const { name, part } = found[0]!
  const typed: string[] = []
  const secret: SecretTyper = {
    name,
    part,
    async value(use) {
      if (part === "username") {
        // Refused before the owner is asked when there is none to type.
        const named = await resolveSecretRef(ctx, name, {
          kind: "browser_type",
        })
        if (named) await readTypedLogin(ctx, named.id)
      }

      const admitted = await admitSecretUse(ctx, {
        tokenId,
        serverId: server.id,
        name,
        use,
        part,
        // A wrapper's or flow's place for it, which matchGrant found above.
        ...(boundSecretId ? { boundSecretId } : {}),
      })

      // The login name is no secret from the assistant (the page's sign-in
      // note names it), so it is typed through the same gate but not
      // scrubbed from the answer.
      if (part === "username") {
        const login = await readTypedLogin(ctx, admitted.id)
        noteSecretTyped({
          vaultId: ctx.vaultId,
          dek: ctx.dek,
          tokenId,
          server: server.slug,
          secret: admitted.name,
          origin: use.origin,
        })
        return login
      }

      const value = await readTypedValue(ctx, admitted.id)
      typed.push(value)
      noteSecretTyped({
        vaultId: ctx.vaultId,
        dek: ctx.dek,
        tokenId,
        server: server.slug,
        secret: admitted.name,
        origin: use.origin,
      })
      return value
    },
  }

  try {
    const result = await callBrowserTool(ctx, server, toolName, args, {
      tokenId,
      exits: browserExitsFor(ctx, tokenId, options.publicUrl),
      publicUrl: options.publicUrl,
      open: options.open,
      keep: options.keep,
      keepBytes: options.keepBytes,
      signal: options.signal,
      deadline: options.deadline,
      runId: options.runId,
      ...(options.pace ? { pace: options.pace } : {}),
      secret,
    })

    return scrubResult(result, typed)
  } catch (error) {
    if (isOwnerNeeded(error) || !(error instanceof Error)) {
      throw error
    }

    const scrubbed = makeRedactor(typed).text(error.message)

    if (isPcpError(error)) {
      throw new PcpError(error.code, scrubbed)
    }

    if (scrubbed !== error.message) {
      throw new PcpError("upstream", scrubbed.slice(0, 500))
    }

    throw error
  }
}

/**
 * The arguments with a wrapper's secrets in place, and the values to take
 * out of what comes back. A placeholder needs a binding the owner approved
 * for this very argument, on this server as it was when they approved it.
 * The browser takes one only through callBrowser, typed into a page.
 */
async function placeSecrets(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  grant: SecretGrant | undefined,
): Promise<{ args: Record<string, unknown>; redact: string[] }> {
  const found = findPlaceholders(args)

  if (found.length === 0) {
    return { args, redact: [] }
  }

  if (
    server.kind === "browser" ||
    server.kind === "wrapper" ||
    isDeviceKind(server.kind) ||
    isVoiceKind(server.kind) ||
    isSupportKind(server.kind) ||
    isLogKind(server.kind)
  ) {
    throw invalid(`A secret cannot go to ${kindNoun(server.kind)}.`)
  }

  if (found.some((placeholder) => placeholder.part === "username")) {
    throw invalid(
      'A secret\'s login name ("part": "username") goes only into a page, as the browser\'s type text.',
    )
  }

  const bindings = matchGrant(found, grant, `${server.slug}/${toolName}`)
  const values = new Map<string, string>()
  const redact: string[] = []

  for (const binding of bindings) {
    if (binding.url !== server.url) {
      throw invalid(
        `${server.name}'s address has changed since the owner allowed the secret "${binding.name}" there, so the call was not made.`,
      )
    }

    const secret = await readSecretValue(ctx, binding.secretId)
    const value = renderAuthValue(binding.template, secret)
    values.set(binding.pointer, value)
    redact.push(secret, value)
  }

  return { args: placeValues(args, values), redact }
}

/**
 * A call, and when it fails for a server a service registered: a service
 * the owner left running whose container stopped is started, in this
 * request, and the call tried once more (nothing went through the first
 * time: what it serves was not there), its answer saying so; otherwise the
 * service's state in place of a bare "could not be reached", a stopped
 * service said to be stopped.
 */
async function dispatchCall(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  options: CallOptions,
  placed: string[],
): Promise<CallToolResult> {
  const startedAt = new Date()

  try {
    const result = await dispatchKind(
      ctx,
      server,
      toolName,
      args,
      options,
      placed,
    )

    // It went well: an alert about the server (its credentials were
    // rejected, it could not be reached) is over.
    if (!result.isError) {
      await clearAlertAfterSuccess(ctx, server, startedAt)
    }

    return result
  } catch (error) {
    if (!isPcpError(error) || error.code !== "upstream") {
      throw error
    }

    const woken = await wakeService(ctx, server, options.publicUrl)

    if (woken?.started) {
      try {
        const again = await dispatchKind(
          ctx,
          server,
          toolName,
          args,
          options,
          placed,
        )
        // After the answer, so a client that reads its first block still
        // gets the answer there.
        return {
          ...again,
          content: [...again.content, { type: "text", text: woken.note }],
        }
      } catch (retried) {
        if (!isPcpError(retried) || retried.code !== "upstream") {
          throw retried
        }

        throw new PcpError(
          "upstream",
          `${woken.note} The call failed again: ${retried.message}`,
        )
      }
    }

    const said = woken?.reason
      ? `${server.name} could not be reached. ${woken.reason}`
      : await serviceFailure(ctx, server, options.publicUrl)
    throw said ? new PcpError("upstream", said) : error
  }
}

async function dispatchKind(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  {
    publicUrl,
    tokenId,
    keep,
    keepBytes,
    open,
    signal,
    deadline,
    runId,
    pace,
    timeoutMs,
    folderPass,
    ownerAllowed,
  }: CallOptions,
  placed: string[],
  /** A Google server's call again, with its token renewed first. */
  googleRenewed = false,
): Promise<CallToolResult> {
  if (server.kind === "wrapper") {
    throw new PcpError(
      "state",
      "A wrapper's tools run through the gateway, for a token.",
    )
  }

  if (server.kind === "browser") {
    if (!tokenId) {
      throw new PcpError("state", "The browser is used through a token.")
    }

    // The browser resolves its own handles: upload_file's files are read
    // as bytes, not as base64.
    return callBrowserTool(ctx, server, toolName, args, {
      tokenId,
      exits: browserExitsFor(ctx, tokenId, publicUrl),
      publicUrl,
      open,
      keep,
      keepBytes,
      signal,
      deadline,
      runId,
      ...(pace ? { pace } : {}),
    })
  }

  if (isDeviceKind(server.kind)) {
    // Nothing a phone's tool takes is a file: a handle stands for its text.
    return callDeviceTool(
      ctx,
      server,
      toolName,
      open ? await resolveHandles(args, open) : args,
      signal ? { signal } : {},
    )
  }

  if (isVoiceKind(server.kind)) {
    return callVoiceSettingsTool(
      ctx,
      server,
      toolName,
      open ? await resolveHandles(args, open) : args,
      { publicUrl },
    )
  }

  if (isSupportKind(server.kind)) {
    return callSupportTool(
      ctx,
      server,
      toolName,
      open ? await resolveHandles(args, open) : args,
      { tokenId, publicUrl, ownerAllowed },
    )
  }

  if (isLogKind(server.kind)) {
    return callLogTool(
      ctx,
      server,
      toolName,
      open ? await resolveHandles(args, open) : args,
      { tokenId },
    )
  }

  if (isSshKind(server.kind)) {
    // Before anything connects: an unknown id never reaches the server.
    const resolved = open ? await resolveHandles(args, open) : args

    return callSshTool(ctx, server, toolName, resolved, {
      identity: await sshIdentity(ctx, server),
      publicUrl,
      redact: placed,
    })
  }

  if (isStorageKind(server.kind)) {
    const loaded = await loadStorageRoot(ctx, server.id)

    // The root reads a file to save from the token's kept results itself,
    // as bytes, before anything connects.
    return callStorageTool(ctx, loaded, toolName, args, {
      connect: storageConnect(ctx, loaded),
      publicUrl,
      tokenId,
      keepBytes,
      open,
      ...(folderPass ? { folderPass } : {}),
    })
  }

  if (isServiceKind(server.kind)) {
    const loaded = await loadService(ctx, server.id)
    const access = await serviceAccess(ctx, loaded, { publicUrl })

    if (!access) {
      throw new PcpError(
        "state",
        `${server.name}'s SSH server is no longer in PCP, so PCP cannot reach it.`,
      )
    }

    return callServiceTool(
      loaded,
      toolName,
      args,
      {
        ...access,
        env: { ...access.env, redact: [...access.env.redact, ...placed] },
      },
      // put_file reads its file from the token's kept results itself, as
      // bytes, before anything connects; get_file keeps what it reads.
      {
        publicUrl,
        open,
        keepBytes,
        // The token's own level as it is now, whichever way the call came:
        // at Ask the gateway lets `update` through for the request it makes
        // (proposal-tools.ts), which must be all it does then.
        ...(toolName === "update" &&
        tokenId &&
        effectiveLevel(
          await loadToolAccess(ctx, tokenId),
          server.id,
          toolName,
        ) === "allowed"
          ? {
              updateNow: (digest?: string) =>
                updateServiceNow(ctx, server.id, { publicUrl }, digest),
            }
          : {}),
      },
    )
  }

  // The endpoint resolves its own handles: an upload's file fields take
  // the kept file's bytes, not its base64.
  if (server.kind === "openapi") {
    return callEndpoint(ctx, server, toolName, args, {
      publicUrl,
      open,
      ...(keepBytes ? { keepBytes } : {}),
      placed,
      timeoutMs,
    })
  }

  if (isMailKind(server.kind) || isCalendarKind(server.kind)) {
    let signIn: MailCredential

    try {
      signIn = await mailCredential(ctx, server, { publicUrl })
    } catch (error) {
      if (isPcpError(error)) {
        throw error
      }

      const failure = describeFailure(server, error, null)
      await setServerStatus(ctx, server.id, failure.status, failure.message)
      throw new PcpError(
        failure.status === "auth_required" ||
          failure.status === "client_required"
          ? "unauthorized"
          : "upstream",
        failure.message,
      )
    }

    if (isCalendarKind(server.kind)) {
      // Nothing a calendar tool takes is a file: a handle stands for its text.
      return callCalendarTool(
        ctx,
        server,
        toolName,
        open ? await resolveHandles(args, open) : args,
        {
          credential: {
            ...signIn,
            redact: [...signIn.redact, ...placed],
            timeoutMs,
          },
        },
      )
    }

    return callMailTool(ctx, server, toolName, args, {
      credential: {
        ...signIn,
        redact: [...signIn.redact, ...placed],
        timeoutMs,
      },
      keep,
      keepBytes,
      open,
    })
  }

  // Before a connection is opened: an unknown id never reaches the server.
  const resolved = open ? await resolveHandles(args, open) : args
  let connection: UpstreamConnection | null = null

  try {
    connection = await openUpstream(ctx, server, {
      publicUrl,
      renew: googleRenewed,
    })
    const result = await connection.client.callTool(
      { name: toolName, arguments: resolved },
      // A moment past the gate's limit, so the gate answers first and the
      // request is still stopped.
      { timeout: (timeoutMs ?? CALL_TIMEOUT_MS) + 1_000 },
    )

    // Google asked for something PCP does not answer and PCP declined it:
    // Google's own answer would read as if the owner had said no.
    const declined = connection.declined()

    if (declined.length > 0) {
      return familyError(
        makeRedactor([...placed, ...(await connection.secrets())]).text(
          declinedMessage(server.name, toolName, declined),
        ),
        "upstream",
      )
    }

    const unpermitted = result.isError
      ? await googlePermissionError(
          ctx,
          server,
          toolName,
          publicUrl,
          result.content.flatMap((part) =>
            part.type === "text" ? [part.text] : [],
          ),
        )
      : null

    if (unpermitted) {
      return unpermitted
    }

    // A server that echoes what it was sent (a debugging tool, an error
    // quoting the request) must not hand its credential to the assistant.
    return scrubResult(result, await connection.secrets())
  } catch (error) {
    // Google took the access token it was sent for one that has run out: it
    // is renewed once and the call made again (a second refusal is its own).
    if (
      server.authType === "google" &&
      !googleRenewed &&
      SdkHttpError.isInstance(error) &&
      error.data?.status === 401
    ) {
      await connection?.close()
      connection = null

      return dispatchKind(
        ctx,
        server,
        toolName,
        args,
        {
          publicUrl,
          tokenId,
          keep,
          keepBytes,
          open,
          signal,
          deadline,
          runId,
          pace,
          timeoutMs,
        },
        placed,
        true,
      )
    }

    // Google asked mid-call for something the MCP client could not take
    // (a URL, a form it cannot read): the server is fine, the call did not
    // run, and the assistant is told so as it is for a declined form.
    const unanswered =
      server.authType === "google" ? unansweredRequest(error) : null

    if (unanswered !== null) {
      return familyError(
        makeRedactor([
          ...placed,
          ...(await failureSecrets(error, connection)),
        ]).text(declinedMessage(server.name, toolName, [unanswered])),
        "upstream",
      )
    }

    // A permission the owner has not given at Google: the server is fine.
    const unpermitted = await googlePermissionError(
      ctx,
      server,
      toolName,
      publicUrl,
      [
        error instanceof Error ? error.message : "",
        SdkHttpError.isInstance(error) ? String(error.data?.text ?? "") : "",
        connection?.refusal()?.challenge ?? "",
      ],
    )

    if (unpermitted) {
      return unpermitted
    }

    // The server answered, with a JSON-RPC error: it is up, and the call
    // got there and was turned down. A tool error in its words, never "could
    // not be reached", and nothing about the server's state changes.
    if (ProtocolError.isInstance(error)) {
      return familyError(
        makeRedactor([
          ...placed,
          ...(await failureSecrets(error, connection)),
        ]).text(
          `${server.name} answered ${toolName} with an error (JSON-RPC ${error.code}): ${error.message}`.slice(
            0,
            1000,
          ),
        ),
        error.code === -32602
          ? "invalid_arguments"
          : error.code === -32601
            ? "not_found"
            : "upstream",
      )
    }

    // The server is up and turned this one call down for its size: nothing
    // about its state changes, and the assistant can send less.
    if (SdkHttpError.isInstance(error) && error.data?.status === 413) {
      return familyError(
        `${server.name} refused ${toolName}: the call is larger than it takes (HTTP 413). Send less in its arguments; a picture can be made smaller with pcp.image.compress in a program.`,
        "invalid_arguments",
      )
    }

    const failure = describeFailure(server, error, connection)
    failure.message = makeRedactor([
      ...placed,
      ...(await failureSecrets(error, connection)),
    ]).text(failure.message)
    await setServerStatus(ctx, server.id, failure.status, failure.message)

    // "unauthorized" tells the gateway the server needs connecting (or its
    // credential was refused), not that it could not be reached. A server
    // that turned a signed-in request down needs the owner, but not a
    // sign-in. A public-only server refusing a private address hands the
    // owner its switch (the status above stays plain text, for its page).
    throw withThrottle(
      new PcpError(
        failure.status === "auth_required" ||
          failure.status === "client_required"
          ? "unauthorized"
          : "upstream",
        addressBlocked(error)
          ? withPublicOnlyLink(failure.message, server, publicUrl)
          : error instanceof GoogleClientRefusal && publicUrl
            ? `${failure.message}\n${linkLastText(`${publicUrl.replace(/\/+$/, "")}/servers/google`, "Check the Google client in PCP")}`
            : failure.message,
      ),
      (
        connection?.refusal() ??
        (error !== null && typeof error === "object"
          ? refusals.get(error)
          : undefined)
      )?.throttle ?? null,
    )
  } finally {
    await connection?.close()
  }
}

/**
 * The tool error for a Google call refused for want of a scope the owner has
 * not granted, with the link to the Google page; null when `said` (what
 * Google answered) is anything else, or nothing PCP asks for is lacking.
 */
async function googlePermissionError(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  publicUrl: string,
  said: string[],
): Promise<CallToolResult | null> {
  const text = said.join("\n")

  if (
    server.authType !== "google" ||
    !server.accountId ||
    !insufficientScope(text)
  ) {
    return null
  }

  const { granted } = await requireGoogleAccountById(ctx, server.accountId)
  const message = missingPermission(server, toolName, {
    said: text,
    granted,
    publicUrl,
  })

  return message ? familyError(message, "forbidden") : null
}

/**
 * Whether a failure is a public-only server's address rule at work: the
 * refusal itself, or one the MCP client wrapped (`cause`).
 */
function addressBlocked(error: unknown): boolean {
  for (let at = error, depth = 0; at && depth < 5; depth++) {
    if (at instanceof AddressBlockedError) {
      return true
    }
    at = at instanceof Error ? at.cause : undefined
  }

  return false
}

function describeFailure(
  server: OpenServer,
  error: unknown,
  connection: UpstreamConnection | null,
): {
  status: "auth_required" | "client_required" | "refused" | "error"
  message: string
} {
  if (SdkHttpError.isInstance(error)) {
    const { status, text } = error.data ?? { status: 0 }
    const refusal =
      connection?.refusal() ??
      (typeof error === "object" ? refusals.get(error) : undefined)
    const reason = refusalReason(
      refusal?.status === status ? refusal.challenge : null,
      typeof text === "string" ? text : null,
    )
    const said = `HTTP ${status}${reason ? `: ${reason}` : ""}`

    if (status === 401 || status === 403) {
      return { status: "refused", message: refusedMessage(server, said) }
    }

    if (refusal?.status === status && refusal.movedTo) {
      return {
        status: "error",
        message: `${server.name} redirects to ${refusal.movedTo} (${said}), which PCP does not follow. If that is the server you want, change its address on its page.`,
      }
    }

    return {
      status: "error",
      message: `${server.name} could not be reached (${said}).`,
    }
  }

  // A request that needs more than the sign-in allows is the owner's too:
  // they sign in again.
  if (
    error instanceof UnauthorizedError ||
    error instanceof InsufficientScopeError
  ) {
    // Still true until the owner gives it a client: a sync or a call does
    // not change what the server allows.
    if (
      server.authType === "oauth" &&
      server.status === "client_required" &&
      !server.oauthClientId
    ) {
      return { status: "client_required", message: server.statusMessage }
    }

    return {
      status: "auth_required",
      message:
        server.authType === "google"
          ? RECONNECT_MESSAGE
          : server.authType === "oauth"
            ? needsSignInMessage(server)
            : `${server.name} rejected the credentials PCP sent.`,
    }
  }

  if (error instanceof GoogleClientRefusal) {
    return {
      status: "refused",
      message: `${error.message} The sign-in is kept: with the right secret saved, calls work again.`,
    }
  }

  if (error instanceof RenewalUnavailable) {
    return { status: "error", message: error.message }
  }

  const message = error instanceof Error ? error.message : String(error)

  // It was reached, and answered with a JSON-RPC error.
  if (ProtocolError.isInstance(error)) {
    return {
      status: "error",
      message:
        `${server.name} answered with an error (JSON-RPC ${error.code}): ${message}`.slice(
          0,
          500,
        ),
    }
  }

  return {
    status: "error",
    message: `${server.name} could not be reached: ${message}`.slice(0, 500),
  }
}

/**
 * Why a server turned a request down, in its own words: the reason in its
 * WWW-Authenticate challenge, or an error object in the body. Never the body
 * itself, which can be a whole answer (Google sends the tool list with its
 * 401).
 */
export function refusalReason(
  challenge: string | null,
  body: string | null,
): string | null {
  const fromChallenge =
    challenge?.match(/error_description="([^"]*)"/)?.[1] ??
    challenge?.match(/error="([^"]*)"/)?.[1]
  let fromBody: unknown

  try {
    const parsed = JSON.parse(body ?? "") as {
      error?: unknown
      error_description?: unknown
    }
    fromBody =
      typeof parsed.error === "string"
        ? (parsed.error_description ?? parsed.error)
        : (parsed.error as { message?: unknown } | undefined)?.message
  } catch {
    // Not JSON: nothing PCP can quote safely.
  }

  const reason = fromChallenge ?? (typeof fromBody === "string" ? fromBody : "")
  const clean = reason
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 200)

  return clean || null
}

/** What to tell the owner about a server that refused a request. */
function refusedMessage(server: OpenServer, said: string): string {
  if (server.authType === "header") {
    return `${server.name} refused the secret PCP sent (${said}). Check the secret under Advanced on its page, then choose Refresh tools.`
  }

  if (server.authType === "google" && said.startsWith("HTTP 401")) {
    return `${server.name} did not accept the sign-in PCP sent (${said}). Open Google in PCP and connect it again.`
  }

  if (server.authType === "google") {
    return `${server.name} refused PCP's request although PCP is signed in to Google (${said}). Enable both this product's API and its MCP API (${new URL(server.url).hostname}) in the Google Cloud project your client belongs to (APIs & Services, then Library), and check that its permission was granted on Google's page in PCP. Then choose Refresh tools.`
  }

  if (server.authType !== "oauth") {
    return `${server.name} refused PCP's request (${said}). It may need a secret or a sign-in: set one under Advanced on its page.`
  }

  // Google's MCP servers are APIs of their own (gmailmcp.googleapis.com
  // next to gmail.googleapis.com), and refuse with a bare 403 until both
  // are enabled in the project of the client the token came from.
  const host = new URL(server.url).hostname
  const google = host.endsWith(".googleapis.com")
    ? ` With Google, enable both the service's API and its MCP API (${host}) in the Google Cloud project your OAuth client belongs to (APIs & Services, then Library); some MCP APIs need the project enrolled in Google's preview first.`
    : ""

  return `${server.name} refused PCP's request although PCP is signed in (${said}). The account or OAuth client you signed in with is not allowed to use it yet.${google} Once that is fixed, choose Refresh tools.`
}

// ---- Services -----------------------------------------------------------------

/** How long a launch or restart waits for health; tests shorten it. */
export type ServiceOptions = {
  publicUrl: string
  timing?: ServiceAccess["timing"]
  /**
   * The owner asked for this (their action, their secret saved, an update
   * they approved): the read of a registered server's tools after a remake
   * is theirs too. An assistant's start, a call that wakes the service and
   * the reconcile pass leave it off.
   */
  byOwner?: boolean
  /**
   * The way in may make the container again (a start, a restart, a remake,
   * an update, the reconcile pass): a generated variable its definition
   * gained gets its value first. Never on a read (status, logs, a newer
   * image, a failure's reason) or a removal.
   */
  bindGenerated?: boolean
}

/**
 * A way to run commands on an SSH server for a service, and channels
 * through the SSH connection: to a port on its own loopback (an exit's
 * proxy, published there only), and to what a service publishes (checked
 * by services.ts serviceDial). PCP's key for it, decrypted here, and its
 * pinned host key. A server whose host key the owner has not pinned is not
 * connected to, whoever asks.
 */
async function serviceConnection(
  ctx: VaultContext,
  host: OpenServer,
  { publicUrl }: { publicUrl: string },
): Promise<{
  host: ServiceHost
  loopback: NonNullable<ServiceAccess["loopback"]>
  forward: NonNullable<ServiceAccess["forward"]>
  channelsTo: NonNullable<ServiceAccess["channelsTo"]>
}> {
  requireFeature("services")

  if (!isSshKind(host.kind)) {
    throw invalid("A service runs on one of your SSH servers.")
  }

  const target = sshTarget(host)

  if (!target.hostKey) {
    throw new PcpError(
      "state",
      `PCP has not pinned ${host.name}'s host key yet, so it does not connect: the owner checks the server on its page first.\n${markdownLink(`Open ${host.name}'s page in PCP`, `${publicUrl.replace(/\/+$/, "")}/servers/${host.id}`)}`,
    )
  }

  const identity = await sshIdentity(ctx, host)

  return {
    host: {
      name: host.name,
      address: target.host,
      exec: (command, { stdin, timeoutMs, maxOutputBytes }) =>
        // A service's command never pins a host key.
        sshExec(
          target,
          identity,
          { command, stdin, timeoutMs, maxOutputBytes },
          async () => {},
        ),
    },
    // The same pooled connection the exit itself uses (ssh/client.ts).
    loopback: (port, signal) =>
      openChannel(host.id, target, identity, EXIT_PUBLISH_ADDRESS, port, {
        signal,
      }),
    forward: (address, port, signal) =>
      openChannel(host.id, target, identity, address, port, { signal }),
    channelsTo: (address, port) => openChannelsTo(host.id, address, port),
  }
}

/**
 * The variables' values: the definition's fixed ones, and the bound
 * secrets', decrypted here for the one command that sends them over
 * standard input, and scrubbed from whatever the engine answers.
 */
async function serviceEnv(
  ctx: VaultContext,
  definition: ServiceDefinition,
  bindings: Record<string, string>,
  {
    typed = {},
    pcpUrl,
    proxyAuth,
  }: {
    /** What the owner typed for the plain variables. */
    typed?: Record<string, string>
    /** PCP's MCP address, for a service with a token of its own. */
    pcpUrl?: string
    /** An exit's proxy login, made by PCP, into registers.auth's variables. */
    proxyAuth?: ProxyAuth
  } = {},
): Promise<ServiceEnv> {
  const values: Record<string, string> = {}
  const redact: string[] = []

  for (const entry of definition.env) {
    if (entry.value !== undefined) {
      values[entry.name] = entry.value
    }

    if (entry.plain && typed[entry.name]) {
      values[entry.name] = typed[entry.name]!
    }

    if (entry.pcp === "address" && pcpUrl) {
      values[entry.name] = pcpUrl
    }
  }

  const exitAuth =
    definition.registers.kind === "exit" ? definition.registers.auth : null

  if (exitAuth && proxyAuth) {
    values[exitAuth.user_env] = proxyAuth.username
    values[exitAuth.password_env] = proxyAuth.password
    redact.push(proxyAuth.password)
  }

  for (const [name, secretId] of Object.entries(bindings)) {
    const value = await readSecretValue(ctx, secretId)
    values[name] = value
    redact.push(value)
  }

  return { values, redact }
}

/** What the services module needs for a service; null once its SSH server is gone. */
async function serviceAccess(
  ctx: VaultContext,
  given: LoadedService,
  { publicUrl, timing, byOwner = false, bindGenerated = false }: ServiceOptions,
): Promise<ServiceAccess | null> {
  if (!given.host) {
    return null
  }

  // A generated variable its definition gained since it launched gets its
  // value before the container is made again with its variables.
  const loaded = bindGenerated ? await bindGeneratedEnv(ctx, given) : given

  if (bindGenerated) {
    await followPcpVariable(loaded)
  }

  const registers = loaded.definition.registers

  const connection = await serviceConnection(ctx, given.host, { publicUrl })
  const exitAuth =
    loaded.definition.registers.kind === "exit" &&
    loaded.definition.registers.auth
  const proxyAuth = exitAuth ? await exitProxyAuth(ctx, loaded) : undefined

  return {
    host: connection.host,
    forward: connection.forward,
    env: await serviceEnv(ctx, loaded.definition, loaded.env, {
      typed: loaded.values,
      pcpUrl: loaded.access?.url,
      proxyAuth,
    }),
    ...(loaded.definition.registers.kind === "exit"
      ? { loopback: connection.loopback, ...(proxyAuth ? { proxyAuth } : {}) }
      : {}),
    ...(timing ? { timing } : {}),
    ...(registers.kind === "mcp" || registers.kind === "openapi"
      ? {
          afterRemake: (remade) =>
            rereadRegisteredTools(ctx, remade, { publicUrl, byOwner }),
        }
      : {}),
    readTrial: (trial, registered) =>
      readTrial(ctx, trial, registered, publicUrl),
    channelsTo: connection.channelsTo,
    identityOf: publicationIdentity(ctx),
  }
}

/**
 * The tools of the server a service registered, read again once the service
 * was made again (an update, a saved secret, Start on a missing container):
 * its image may serve others now. A read that fails is the remake's note,
 * not its failure. The gateway reads rows per request and goes by the
 * server's own lastSyncedAt, so the new list is the next answer's.
 */
async function rereadRegisteredTools(
  ctx: VaultContext,
  loaded: LoadedService,
  { publicUrl, byOwner }: { publicUrl: string; byOwner: boolean },
): Promise<string | null> {
  const id = loaded.spec.registeredId

  if (!id) {
    return null
  }

  try {
    const server = await findServer(ctx, { id })

    if (!server) {
      return null
    }

    const sync = await syncServerTools(ctx, server, { publicUrl, byOwner })

    return sync.status === "ok"
      ? null
      : `${loaded.server.name} was made again, but PCP could not read its tools yet: ${sync.message}`
  } catch (error) {
    return `${loaded.server.name} was made again, but PCP could not read its tools yet: ${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * Reads what a service registered from a container that is not the
 * service's yet (services/beside.ts), as its tools are read, and stores
 * nothing. Throws when that does not work.
 */
async function readTrial(
  ctx: VaultContext,
  trial: LoadedService,
  registered: OpenServer,
  publicUrl: string,
): Promise<void> {
  const { dial } = await tunnelToService(ctx, trial, registered.name, publicUrl)

  if (registered.kind === "openapi") {
    if (registered.specSource === "url" && registered.specUrl) {
      const { text } = await downloadSpec(registered, { dial })
      generateEndpointTools(text, {
        readOnly: registered.readOnly,
        authHeaderNames: [],
        patches: [],
      })
    }
    return
  }

  const connection = await openUpstream(ctx, registered, {
    publicUrl,
    reach: { dial },
  })

  try {
    await connection.client.listTools(undefined, {
      timeout: CONNECT_TIMEOUT_MS,
    })
  } catch (error) {
    throw new Error(
      makeRedactor(await connection.secrets()).text(
        error instanceof Error ? error.message : String(error),
      ),
    )
  } finally {
    await connection.close()
  }
}

/**
 * How a request reaches a server a service registered, when PCP reaches
 * that service through its SSH server (`reach` "tunnel"): a dial through
 * the SSH connection to one of the ports it publishes there, with PCP's
 * key decrypted here. Null for any other server, which is reached as its
 * address rule says. A tunnelled service's server is never reached from
 * PCP's machine instead: without its SSH server, or before its host key is
 * pinned, this throws.
 */
async function serviceTunnel(
  ctx: VaultContext,
  server: Pick<OpenServer, "id" | "kind" | "name">,
  publicUrl: string,
): Promise<Pick<SendOptions, "dial"> | null> {
  if (server.kind !== "mcp" && server.kind !== "openapi") {
    return null
  }

  const spec = await db().serviceSpec.findFirst({
    where: {
      registeredId: server.id,
      reach: "tunnel",
      server: { vaultId: ctx.vaultId },
    },
    select: { serverId: true },
  })

  if (!spec) {
    return null
  }

  const loaded = await loadService(ctx, spec.serverId)
  const { dial } = await tunnelToService(ctx, loaded, server.name, publicUrl)

  return { dial }
}

/**
 * The SSH channel to a loaded service's published ports (services.ts
 * serviceDial), with PCP's key decrypted here and a pinned host only, and
 * the host the SSH server is addressed as (for the origin of a URL).
 */
async function tunnelToService(
  ctx: VaultContext,
  loaded: LoadedService,
  name: string,
  publicUrl: string,
): Promise<{
  dial: NonNullable<SendOptions["dial"]>
  sshHost: string
}> {
  if (!loaded.host) {
    throw new PcpError(
      "upstream",
      `${name} runs as the service ${loaded.server.name}, whose SSH server is no longer in PCP, so PCP cannot reach it.`,
    )
  }

  const connection = await serviceConnection(ctx, loaded.host, { publicUrl })

  return {
    dial: serviceDial(
      loaded.publish,
      connection.host.address,
      connection.forward,
      loaded.server.id,
    ),
    sshHost: connection.host.address,
  }
}

async function requireAccess(
  ctx: VaultContext,
  loaded: LoadedService,
  options: ServiceOptions,
): Promise<ServiceAccess> {
  const access = await serviceAccess(ctx, loaded, options)

  if (!access) {
    throw new PcpError(
      "state",
      `${loaded.server.name}'s SSH server is no longer in PCP, so PCP cannot reach its container.`,
    )
  }

  return access
}

/**
 * The owner's launch (services/services.ts launchServiceOn): checked before
 * anything connects, then run with the SSH server's key and the variables'
 * values. An MCP server it registers has its tools read here.
 */
export async function launchService(
  ctx: VaultContext,
  input: ServiceLaunchInput,
  options: ServiceOptions,
): Promise<LaunchResult & { message: string }> {
  const asked = await prepareLaunch(ctx, input)
  const connection = await serviceConnection(ctx, asked.host, options)
  const registers = asked.definition.registers
  // An exit's proxy gets a login of its own, made here for this instance:
  // a random password the container reads among its variables and the
  // exit signs in with; launchServiceOn keeps it as a managed secret.
  const proxyAuth =
    registers.kind === "exit" && registers.auth
      ? {
          username: EXIT_PROXY_USER,
          password: randomBytes(24).toString("base64url"),
        }
      : undefined
  let result: LaunchResult
  let prepared = asked
  // The values made for its generated variables: taken back, every one
  // this launch made so far, when anything after fails.
  const made: MadeSecret[] = []
  let pcp: PcpAccess | null = null

  try {
    // The variables PCP makes a value for (generated): a secret each,
    // bound like one the owner chose.
    // services.ts takes a generated secret only for the variables named in
    // generatedEnv (its launch checks), and the server it registers sends
    // it as such.
    const generated = await makeGeneratedSecrets(ctx, {
      service: asked.name,
      definition: asked.definition,
      bindings: asked.env,
      made,
    })
    prepared = {
      ...asked,
      env: generated.bindings,
      generatedEnv: [
        ...new Set([...asked.generatedEnv, ...generated.generated]),
      ],
    }

    // A token of its own, which the owner confirmed: made now, bound the
    // same way, and taken back with the rest.
    if (asked.pcpAccess) {
      const { token } = pcpEnv(asked.definition)!
      pcp = await makePcpAccess(ctx, {
        service: asked.name,
        variable: token,
        choice: asked.pcpAccess,
      })
      prepared = {
        ...prepared,
        access: pcp,
        env: { ...prepared.env, [token]: pcp.secretId },
        generatedEnv: [...prepared.generatedEnv, token],
      }
    }

    const access: ServiceAccess = {
      host: connection.host,
      forward: connection.forward,
      env: await serviceEnv(ctx, prepared.definition, prepared.env, {
        typed: prepared.values,
        pcpUrl: pcp?.url,
        proxyAuth,
      }),
      ...(registers.kind === "exit"
        ? {
            loopback: connection.loopback,
            ...(proxyAuth ? { proxyAuth } : {}),
          }
        : {}),
      ...(options.timing ? { timing: options.timing } : {}),
    }
    result = await launchServiceOn(ctx, prepared, access)
  } catch (error) {
    // A failed launch PCP kept still takes the values it made, and its page
    // is where the owner goes on: the link is last.
    if (error instanceof KeptFailedLaunch) {
      throw new KeptFailedLaunch(
        error.code,
        `${error.message}\nThe service's page: ${markdownLink(`Open ${prepared.name}'s page in PCP`, `${options.publicUrl.replace(/\/+$/, "")}/servers/${error.serviceId}`)}`,
        error.serviceId,
      )
    }

    await dropGeneratedSecrets(ctx, made)
    await dropPcpAccess(ctx, pcp)
    throw error
  }

  let message =
    `${prepared.name} is running on ${prepared.host.name}. ${publishedWords(result.publish ?? { address: prepared.publish.address, ports: [] })}`.trim()

  if (result.exitId && prepared.exit) {
    message += ` Its exit ${prepared.exit.name} is ready: allow it for a token on the token's page.`
  }

  if (pcp) {
    message += ` ${PCP_ACCESS_WORDS}`
  }

  if (result.registeredId && result.registeredKind === "mcp") {
    const registered = await findServer(ctx, { id: result.registeredId })

    if (!registered) {
      throw notFound("The server it registered")
    }

    const sync = await syncServerTools(ctx, registered, {
      publicUrl: options.publicUrl,
      byOwner: true,
    })

    if (sync.status !== "ok") {
      message += ` PCP could not read its tools yet: ${sync.message}`
    }
  }

  // Its sign-in calls tools of what it registered: say so when one is not
  // there, rather than on the owner's sign-in page later.
  const signin = prepared.definition.signin

  if (signin && result.registeredId) {
    const served = await db().mcpTool.findMany({
      where: { serverId: result.registeredId },
      select: TOOL_NAME_SELECT,
    })
    const names = new Set(served.map((tool) => toolName(ctx, tool)))
    const missing = signinTools(signin).filter((name) => !names.has(name))

    if (served.length > 0 && missing.length > 0) {
      message += ` Its sign-in names ${missing.join(", ")}, which it does not serve: signing in to its account will not work until its definition names its own tools.`
    } else if (missing.length === 0) {
      message += " Sign in to its account on its page to use it."
    }
  }

  return { ...result, message }
}

/**
 * The owner's change to a service whose launch failed (its host ports,
 * plain values, secrets) and, with `launch`, its launch again: the same
 * launch, on the rows PCP kept. A second failure keeps it failed.
 */
export async function relaunchService(
  ctx: VaultContext,
  id: string,
  input: Parameters<typeof saveFailedService>[2],
  options: ServiceOptions & { launch?: boolean },
): Promise<(LaunchResult & { message: string }) | null> {
  const loaded = await saveFailedService(ctx, id, input)

  if (!options.launch) {
    return null
  }

  const access = await requireAccess(ctx, loaded, {
    ...options,
    byOwner: true,
    bindGenerated: true,
  })
  const carry = loaded.carry
  const result = await relaunchFailedOn(loaded, access)
  const registers = loaded.definition.registers
  let message =
    `${loaded.server.name} is running on ${loaded.host?.name ?? "its SSH server"}. ${publishedWords(result.publish ?? loaded.publish)}`.trim()

  if (result.registeredId && registers.kind === "mcp") {
    const registered = await findServer(ctx, { id: result.registeredId })

    if (registered) {
      const sync = await syncServerTools(ctx, registered, {
        publicUrl: options.publicUrl,
        byOwner: true,
      })

      if (sync.status !== "ok") {
        message += ` PCP could not read its tools yet: ${sync.message}`
      }
    }
  }

  // A service an assistant proposed: its token gets what the owner chose
  // when they agreed to it, now that it runs.
  if (carry) {
    const levels = await settleLaunch(ctx, {
      tokenId: carry.tokenId,
      serviceId: result.id,
      registeredId: result.registeredId,
      access: carry.access,
    }).catch(() => "")

    if (levels) {
      message += ` ${levels}`
    }
  }

  return { ...result, message }
}

// ---- Signing in to a service's account (services/signin.ts) -----------------

/**
 * How the sign-in reaches the server a service registered: callServerTool,
 * paced and through the service's tunnel like any call, with no token's
 * levels: what PCP calls for its own sign-in step, or for the owner's page.
 */
export function signinCaller(ctx: VaultContext, publicUrl: string): SigninCall {
  return (server, tool, args) =>
    callServerTool(ctx, server, tool, args, {
      publicUrl,
      deadline: Date.now() + SIGNIN_CALL_TIMEOUT_MS,
    })
}

/** The service that signs in behind this server id, or not found. */
export async function requireSigninTarget(
  ctx: VaultContext,
  serverId: string,
): Promise<SigninTarget> {
  const server = await findServer(ctx, { id: serverId, vaultId: ctx.vaultId })
  const target = server ? await signinTarget(ctx, server) : null

  if (!target) {
    throw notFound("A service that signs in to an account")
  }

  return target
}

/** Whether a service is signed in, for the owner's sign-in page. */
export async function readServiceSignin(
  ctx: VaultContext,
  serverId: string,
  { publicUrl }: { publicUrl: string },
): Promise<SigninState> {
  const target = await requireSigninTarget(ctx, serverId)
  return readSignin(ctx, target, signinCaller(ctx, publicUrl))
}

/** Starts a sign-in, for the owner's sign-in page: the provider's address. */
export async function startServiceSignin(
  ctx: VaultContext,
  serverId: string,
  { publicUrl }: { publicUrl: string },
): Promise<SigninStart> {
  const target = await requireSigninTarget(ctx, serverId)
  return startSignin(target, signinCaller(ctx, publicUrl))
}

/**
 * The owner's code, handed to the service's finish tool, then its status
 * read. The code goes into that one call's arguments here and nowhere
 * else: never stored, never logged (the owner's page writes no request-log
 * line), and taken out of whatever error comes back.
 */
export async function finishServiceSignin(
  ctx: VaultContext,
  serverId: string,
  pasted: unknown,
  { publicUrl }: { publicUrl: string },
): Promise<SigninState> {
  const code = checkSigninCode(pasted)
  const target = await requireSigninTarget(ctx, serverId)
  const call = signinCaller(ctx, publicUrl)
  let answer: CallToolResult

  try {
    answer = await call(target.server, target.signin.finish.tool, {
      [target.signin.finish.argument]: code,
    })
  } catch (error) {
    throw new PcpError(
      isPcpError(error) ? error.code : "upstream",
      scrubCode(error instanceof Error ? error.message : String(error), code),
    )
  }

  const problem = finishProblem(target, answer, code)

  if (problem) {
    throw new PcpError("upstream", problem)
  }

  // Its finish tool took the code. Its status tool, when it is not a Read
  // tool, is not called: signed in, as whom not known.
  if (!(await statusReadable(ctx, target))) {
    return { signedIn: true, who: null }
  }

  return readSignin(ctx, target, call)
}

/** The service's state now, read on its SSH server for the owner's page. */
export async function readServiceStatus(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
): Promise<ServiceStatus> {
  const loaded = await loadService(ctx, id)
  return serviceStatusOn(loaded, await requireAccess(ctx, loaded, options))
}

/** The service's last lines, with its secrets taken out. */
export async function readServiceLogs(
  ctx: VaultContext,
  id: string,
  lines: number,
  options: ServiceOptions,
): Promise<{ text: string; truncated: boolean }> {
  const loaded = await loadService(ctx, id)
  const access = await requireAccess(ctx, loaded, options)

  try {
    return await containerLogs(
      access.host,
      loaded.engine,
      loaded.spec.containerName,
      { lines },
      access.env.redact,
    )
  } catch (error) {
    throw new PcpError(
      "upstream",
      makeRedactor(access.env.redact).text(
        error instanceof Error ? error.message : String(error),
      ),
    )
  }
}

const SERVICE_TURNS = Symbol.for("pcp.service-turns")

type ServiceTurns = {
  /** What is under way for a service, or waits: the next one's wait. */
  turns: Map<string, Promise<unknown>>
  /** Services whose newest image is being looked at. */
  looking: Set<string>
  /** When a vault's services were looked at last. */
  looked: Map<string, number>
  /** When an assistant had a service looked at last (updateServiceNow). */
  asked: Map<string, number>
}

/** One per process, on globalThis: the pages and /mcp are bundled apart. */
function serviceTurns(): ServiceTurns {
  const holder = globalThis as unknown as { [SERVICE_TURNS]?: ServiceTurns }
  holder[SERVICE_TURNS] ??= {
    turns: new Map(),
    looking: new Set(),
    looked: new Map(),
    asked: new Map(),
  }
  return holder[SERVICE_TURNS]
}

/**
 * What makes a service's container again, one at a time: an update PCP
 * makes by itself never crosses what the owner does at that moment. Never
 * taken inside another turn of the same service, which would wait for
 * itself: the exported functions take it, and share what is below them.
 */
async function serviceTurn<T>(id: string, run: () => Promise<T>): Promise<T> {
  const { turns } = serviceTurns()
  const turn = (turns.get(id) ?? Promise.resolve()).then(run)
  const settled = turn.catch(() => {})
  turns.set(id, settled)

  try {
    return await turn
  } finally {
    if (turns.get(id) === settled) {
      turns.delete(id)
    }
  }
}

/** Start, stop or restart, for the owner. */
export async function runServiceAction(
  ctx: VaultContext,
  id: string,
  action: ContainerAction,
  options: ServiceOptions,
): Promise<ServiceStatus> {
  return serviceTurn(id, async () => {
    await tidyBeside(ctx, id, options).catch(() => {})
    const loaded = await loadService(ctx, id)
    return serviceActionOn(
      loaded,
      action,
      await requireAccess(ctx, loaded, {
        ...options,
        byOwner: true,
        bindGenerated: action !== "stop",
      }),
    )
  })
}

/** Makes the container again with the variables as they are now. */
export async function recreateService(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
): Promise<ServiceStatus> {
  return serviceTurn(id, () => remakeService(ctx, id, options))
}

/** The same inside a turn there is. */
async function remakeService(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
): Promise<ServiceStatus> {
  const loaded = await loadService(ctx, id)
  return recreateServiceOn(
    loaded,
    await requireAccess(ctx, loaded, {
      ...options,
      byOwner: true,
      bindGenerated: true,
    }),
  )
}

/**
 * A new image pinned and a container made from it (services.ts
 * updatedDefinition): the newest of the definition's source, the image an
 * approved proposal names, or for one built from a repository, a commit.
 * One that does not come up healthy is taken back: the image that ran runs
 * and the definition is as it was, as with an automatic update.
 */
export async function updateService(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
  choice: ServiceUpdateChoice = {},
): Promise<{ status: ServiceStatus; image: string; changed: boolean }> {
  return serviceTurn(id, async () => {
    const before = await loadService(ctx, id)
    const pinned = before.definition.image ?? ""
    const access = await requireAccess(ctx, before, {
      ...options,
      byOwner: true,
      bindGenerated: true,
    })
    const definition = await updatedDefinition(before, access, choice)
    const changed = definition !== before.definition
    const ran = await runningImage(before, access)
    const from = ran ?? pinned
    const record = (
      to: string,
      outcome: UpdateRecord["outcome"],
      failure?: string,
    ) =>
      to === from
        ? undefined
        : recordOwnUpdate(
            ctx,
            id,
            {
              from,
              to,
              by: choice.basis === undefined ? "owner" : "request",
              outcome,
            },
            failure,
          ).catch((error) =>
            console.error("[services] could not note an update", error),
          )

    try {
      const { status, image } = await updateTo(
        ctx,
        before,
        definition,
        { ...options, byOwner: true },
        ran ?? undefined,
      )
      await record(image, "updated")
      return { status, image, changed: changed || image !== pinned }
    } catch (error) {
      // Only one that got as far as a container.
      if (error instanceof ChangeUndone) {
        await record(
          definition.image ?? "",
          error.restored ? "restored" : "failed",
          error.message,
        )
      }
      throw error
    }
  })
}

/**
 * Moves a service to a definition whose image, had on its SSH server, may
 * be another: beside the container that runs where it can be
 * (services/beside.ts), else in its place. A failure after the service's
 * containers were touched is a ChangeUndone. In the service's turn only.
 */
async function updateTo(
  ctx: VaultContext,
  before: LoadedService,
  /** `before.definition` itself when it stays. */
  definition: ServiceDefinition,
  options: ServiceOptions,
  /** The image it ran, where that is not the one its definition pins. */
  ran = before.definition.image,
): Promise<{ status: ServiceStatus; image: string }> {
  const access = await requireAccess(ctx, before, {
    ...options,
    byOwner: options.byOwner ?? true,
    bindGenerated: true,
  })
  const made = await updateBeside(before, definition, access).catch((error) => {
    throw error instanceof BesideFailed
      ? new ChangeUndone(error.code, error.message, true)
      : error
  })

  if (made.status) {
    return made
  }

  const noted = (status: ServiceStatus): ServiceStatus =>
    made.note
      ? { ...status, note: [made.note, status.note].filter(Boolean).join(" ") }
      : status
  const changed = definition !== before.definition

  // The same image again: there is no other to go back to.
  if (!changed && ran === definition.image) {
    const status = await recreateServiceOn(before, access)
    // One built there and gone since was built again, and pinned.
    return { status: noted(status), image: before.definition.image ?? "" }
  }

  // What can fail before the running container is touched does so here.
  if (!changed) {
    // Pinned by another service's update, so perhaps not had here yet.
    await haveImage(before, access)
  }
  await lookAtFolders(before, access, definition.image)

  const { status, image } = await remakeOrUndo(
    ctx,
    before,
    async () => {
      if (changed) {
        await writeServiceDefinition(ctx, before.server.id, definition)
      }
    },
    options,
    ran,
  )
  return { status: noted(status), image }
}

/**
 * Takes away what an update that PCP did not finish left on the SSH server
 * (services/beside.ts settleBeside). In the service's turn only.
 */
async function tidyBeside(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
): Promise<void> {
  const loaded = await loadService(ctx, id)

  if (runsBeside({ ...loaded, intent: "running" })) {
    const access = await serviceAccess(ctx, loaded, options)

    if (access) {
      await settleBeside(loaded, access)
    }
  }
}

// ---- Updates PCP makes by itself (services/auto-updates.ts) -------------------

/**
 * The owner's choice of which new images a service is updated to without
 * asking; null: every update asks. Only for the owner's own action or
 * their yes to a request that showed it.
 */
export async function setAutoUpdates(
  ctx: VaultContext,
  id: string,
  given: unknown,
): Promise<void> {
  const loaded = await loadService(ctx, id)
  await writeChoice(ctx, id, given === null ? null : checkChoice(loaded, given))
}

/** Pauses a service's automatic updates, or goes on with them. */
export async function pauseAutoUpdates(
  ctx: VaultContext,
  id: string,
  paused: boolean,
): Promise<void> {
  await loadService(ctx, id)
  const { choice } = await readUpdates(ctx, id)

  if (!choice) {
    throw new PcpError("state", "It does not update by itself.")
  }

  await writeChoice(ctx, id, { ...choice, paused })
}

/** The owner runs the image PCP held, as they were shown it. */
export async function runHeldImage(
  ctx: VaultContext,
  id: string,
  image: string,
  options: ServiceOptions,
): Promise<{ status: ServiceStatus; image: string }> {
  const { held } = (await readUpdates(ctx, id)).log

  if (held?.image !== image) {
    throw new PcpError(
      "state",
      "PCP holds another image now, or none. Look at the page again.",
    )
  }

  return updateService(ctx, id, options, { image })
}

export type AutoUpdateOutcome =
  | { did: "nothing" | "updated" }
  | { did: "held"; held: HeldImage }
  | { did: "failed"; message: string }

/**
 * The same look for an assistant, at once (the service's `update` tool), at
 * most once in SERVICE_UPDATE_NOW_INTERVAL_MS a service: only where the
 * owner's automatic updates are on, and only what they cover is deployed.
 * With a digest, only while that is the newest of the tag they follow.
 */
export async function updateServiceNow(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
  digest?: string,
): Promise<UpdateLook> {
  const { choice } = await readUpdates(ctx, id)

  if (!choice || choice.paused) {
    return { did: "skipped" }
  }

  const { asked } = serviceTurns()
  const now = Date.now()
  const waitMs =
    (asked.get(id) ?? -Infinity) + SERVICE_UPDATE_NOW_INTERVAL_MS - now

  if (waitMs > 0) {
    return { did: "too_soon", waitMs }
  }

  asked.set(id, now)
  return lookOnce(
    ctx,
    id,
    options,
    digest && `${imageRepository(choice.image)}@${digest}`,
  )
}

/**
 * Looks for a new image of one service and deploys it when the owner's
 * choice covers it. Never throws for what it finds: that is in the
 * service's log, which its page and the bell read.
 */
export async function autoUpdateService(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
): Promise<AutoUpdateOutcome> {
  const look = await lookOnce(ctx, id, options)

  switch (look.did) {
    case "updated":
      return { did: "updated" }
    case "failed":
      return look
    case "held":
      return look.now ? { did: "held", held: look.held } : { did: "nothing" }
    default:
      return { did: "nothing" }
  }
}

/** One look at a service at a time, what it could not finish in the log. */
async function lookOnce(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
  named?: string,
): Promise<UpdateLook> {
  const { looking } = serviceTurns()

  if (looking.has(id)) {
    return { did: "busy" }
  }

  looking.add(id)
  const asked = { ...options, byOwner: false }

  try {
    await settleStoppedUpdate(ctx, id, asked)
    return await lookAndUpdate(ctx, id, asked, named)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const at = new Date().toISOString()
    await changeLog(ctx, id, () => ({
      checkedAt: at,
      problem: { at, message: message.slice(0, 2000) },
    })).catch(() => {})
    return { did: "failed", message }
  } finally {
    looking.delete(id)
  }
}

async function lookAndUpdate(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
  named?: string,
): Promise<UpdateLook> {
  const loaded = await loadService(ctx, id)
  const { choice, log } = await readUpdates(ctx, id)

  if (
    !choice ||
    choice.paused ||
    loaded.failure ||
    loaded.intent !== "running"
  ) {
    return { did: "skipped" }
  }

  const access = await requireAccess(ctx, loaded, options)
  const status = await serviceStatusOn(loaded, access)
  const from = status.image

  // One that is down is the reconcile pass's, and the owner's.
  if (status.foreign || status.state !== "running" || !from) {
    return { did: "skipped" }
  }

  const tag = choice.image
  const look = await lookForImage(loaded, access.host, from, choice, log, named)
  const done = { checkedAt: new Date().toISOString(), problem: null }

  if (look.found === "other") {
    await changeLog(ctx, id, () => done)
    return { did: "skipped" }
  }

  if (look.found === "current") {
    await changeLog(ctx, id, () => ({ ...done, held: null }))
    return { did: "current", running: from, tag }
  }

  if (look.found === "held") {
    await changeLog(ctx, id, () => done)
    return { did: "held", held: log.held!, now: false, tag }
  }

  if (look.found === "hold") {
    const held = holdImage(log, look)
    await changeLog(ctx, id, () => ({ ...done, held }))
    return { did: "held", held, now: true, tag }
  }

  const to = look.image

  return serviceTurn(id, async (): Promise<UpdateLook> => {
    // As it is now: a pause, a stop or a change meanwhile wins.
    const before = await loadService(ctx, id)
    const now = await readUpdates(ctx, id)

    if (
      !sameChoice(now.choice, choice) ||
      before.spec.hash !== loaded.spec.hash ||
      before.failure ||
      before.intent !== "running"
    ) {
      return { did: "skipped" }
    }

    // What runs, which another instance's update may have left behind what
    // the definition pins: that is what a failure goes back to.
    const was: LoadedService = {
      ...before,
      definition: { ...before.definition, image: from },
    }
    await changeLog(ctx, id, () => ({ pending: { from, to } }))

    try {
      await updateTo(ctx, was, { ...before.definition, image: to }, options)
    } catch (error) {
      if (!(error instanceof ChangeUndone)) {
        // Nothing was touched yet.
        await changeLog(ctx, id, () => ({ pending: null }))
        throw error
      }

      const held = holdImage(now.log, {
        image: to,
        kind: "failed",
        reason: failedReason(error.restored),
        detail: error.message,
      })
      await changeLog(ctx, id, (log) => ({
        ...done,
        held,
        pending: null,
        history: recorded(log, {
          from,
          to,
          by: "automatic",
          outcome: error.restored ? "restored" : "failed",
        }),
      }))
      return { did: "held", held, now: true, tag }
    }

    await changeLog(ctx, id, (log) => ({
      ...done,
      held: null,
      pending: null,
      built: { image: to, run: look.run },
      history: recorded(log, {
        from,
        to,
        by: "automatic",
        outcome: "updated",
      }),
    }))
    return { did: "updated", from, to, tag }
  })
}

/**
 * An update PCP was making by itself when it stopped (a restart, a crash):
 * the log still says so, and nothing in this process makes it. The new
 * image stays when it runs and is healthy; else the one from before is
 * made again, unless the owner changed or stopped the service since.
 */
async function settleStoppedUpdate(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
): Promise<void> {
  if (!(await readUpdates(ctx, id)).log.pending) {
    return
  }

  await serviceTurn(id, async () => {
    const { pending } = (await readUpdates(ctx, id)).log
    const loaded = await loadService(ctx, id)

    if (!pending) {
      return
    }

    const { from, to } = pending
    const end = (outcome: "updated" | "restored" | "failed", reason = "") =>
      changeLog(ctx, id, (log) => ({
        pending: null,
        history: recorded(log, { from, to, by: "automatic", outcome }),
        ...(reason
          ? { held: holdImage(log, { image: to, kind: "failed", reason }) }
          : {}),
      }))

    if (loaded.intent !== "running" || loaded.failure) {
      await changeLog(ctx, id, () => ({ pending: null }))
      return
    }

    const status = await serviceStatusOn(
      loaded,
      await requireAccess(ctx, loaded, options),
    )
    const fine = status.state === "running" && status.health !== "unhealthy"

    // Still on its way up: the next look says.
    if (!status.foreign && fine && status.health === "starting") {
      return
    }

    // It had not begun, was done, or the owner moved on since.
    if (
      status.foreign ||
      (fine && status.image !== to) ||
      ![from, to].includes(loaded.definition.image ?? "")
    ) {
      await changeLog(ctx, id, () => ({ pending: null }))
      return
    }

    if (fine) {
      await end("updated")
      return
    }

    await writeServiceDefinition(ctx, id, { ...loaded.definition, image: from })

    try {
      await remakeService(ctx, id, options)
    } catch {
      await end(
        "failed",
        "PCP stopped while it updated, and the image from before did not come up healthy: look at the service.",
      )
      return
    }

    await end(
      "restored",
      "PCP stopped while it updated, so it put the image from before back.",
    )
  })
}

/**
 * The vault's services that update by themselves, looked at after a
 * request that brought the vault's key (as reconcileServices), at most
 * once in SERVICE_UPDATE_CHECK_INTERVAL_MS, the one looked at longest ago
 * first. Never on a timer, never throws.
 */
export async function autoUpdateServices(
  ctx: VaultContext,
  options: ServiceOptions,
  {
    now = Date.now(),
    budgetMs = SERVICE_UPDATE_CHECK_BUDGET_MS,
  }: { now?: number; budgetMs?: number } = {},
): Promise<void> {
  const { looked } = serviceTurns()

  if (
    !featureOn("services") ||
    !featureOn("ssh") ||
    now - (looked.get(ctx.vaultId) ?? -Infinity) <
      SERVICE_UPDATE_CHECK_INTERVAL_MS
  ) {
    return
  }

  looked.set(ctx.vaultId, now)
  const began = Date.now()

  try {
    const rows = await db().serviceUpdates.findMany({
      where: {
        choice: { not: null },
        server: { vaultId: ctx.vaultId, enabled: true },
      },
      select: { serverId: true },
    })
    const due = await Promise.all(
      rows.map(async ({ serverId }) => ({
        serverId,
        at: (await readUpdates(ctx, serverId)).log.checkedAt ?? "",
      })),
    )

    for (const { serverId } of due.sort((a, b) => (a.at < b.at ? -1 : 1))) {
      if (Date.now() - began > budgetMs) {
        break
      }

      await autoUpdateService(ctx, serverId, options)
    }
  } catch (error) {
    console.error("[services] could not look for new images", error)
  }
}

/**
 * A change the owner agreed to (services/changes.ts), written and the
 * container made again with it, while the service is as they were shown it.
 */
export async function changeService(
  ctx: VaultContext,
  id: string,
  { basis, ...change }: ServiceChange,
  options: ServiceOptions,
): Promise<{
  status: ServiceStatus
  publish: LoadedService["publish"]
  remade: boolean
}> {
  return serviceTurn(id, async () => {
    const before = await loadService(ctx, id)
    requireBasis(before, basis)
    const { auth } = change

    if (auth) {
      await requireSentAsShown(before, auth)

      if (headerOnly(before, change)) {
        return changeHeader(ctx, before, auth, options)
      }
    }

    const made = await changeAndRemake(
      ctx,
      before,
      () => writeServiceChange(before, change),
      options,
      change.folders,
      auth && ((loaded) => proveHeader(ctx, loaded, options)),
    )

    // Its tools were read in the end, whatever the first read said.
    return auth
      ? { ...made, status: { ...made.status, note: undefined }, remade: true }
      : { ...made, remade: true }
  })
}

/**
 * The secret header of a service's MCP server, as the owner set it on the
 * service's page (services/register-auth.ts).
 */
export async function setServiceMcpAuth(
  ctx: VaultContext,
  id: string,
  given: Parameters<typeof ownRegisterAuth>[2],
  options: ServiceOptions,
): Promise<string> {
  requireFeature("services")
  requireFeature("ssh")
  const change = await ownRegisterAuth(ctx, id, given)

  if (!change) {
    return "Nothing changed."
  }

  const { status, remade } = await changeService(ctx, id, change, options)

  return `Saved: PCP read its tools with it${remade ? ", and the service was made again" : ""}. ${status.note ?? ""}`.trim()
}

/** A header alone: tried first, then written, the container left as it is. */
async function changeHeader(
  ctx: VaultContext,
  before: LoadedService,
  auth: RegisterAuthChange,
  options: ServiceOptions,
): Promise<{
  status: ServiceStatus
  publish: LoadedService["publish"]
  remade: boolean
}> {
  const { publicUrl } = options
  const access = await requireAccess(ctx, before, options)
  await giveHeader(before, auth, access, async (server) => {
    let connection: UpstreamConnection | null = null

    try {
      connection = await openUpstream(ctx, server, { publicUrl })
      await connection.client.listTools(undefined, {
        timeout: CONNECT_TIMEOUT_MS,
      })
    } catch (error) {
      throw new Error(
        makeRedactor(await failureSecrets(error, connection)).text(
          describeFailure(server, error, connection).message,
        ),
      )
    } finally {
      await connection?.close()
    }
  })

  const registered = await findServer(ctx, { id: before.spec.registeredId! })
  const sync = registered
    ? await syncServerTools(ctx, registered, { publicUrl, byOwner: true })
    : null
  const status = await serviceStatusOn(before, access)

  return {
    status:
      sync && sync.status !== "ok"
        ? { ...status, note: `PCP could not read its tools: ${sync.message}` }
        : status,
    publish: before.publish,
    remade: false,
  }
}

/**
 * After a remake that gave the MCP server a service registered its header:
 * throws unless it sends it and its tools are read with it. A service with
 * no health check may not listen yet, so it is given the time one has.
 */
async function proveHeader(
  ctx: VaultContext,
  loaded: LoadedService,
  { publicUrl, timing }: ServiceOptions,
): Promise<void> {
  const { waitMs, intervalMs } = timing ?? {
    waitMs: HEALTH_WAIT_MS,
    intervalMs: HEALTH_INTERVAL_MS,
  }
  const deadline = Date.now() + waitMs

  for (;;) {
    const registered = await findServer(ctx, { id: loaded.spec.registeredId! })

    if (!registered || !sendsSameHeader(loaded, registered)) {
      throw new PcpError(
        "upstream",
        registered?.statusMessage ||
          "Its MCP server could not take the header.",
      )
    }

    if (registered.status === "ok") {
      return
    }

    if (
      loaded.definition.health.kind !== "none" ||
      Date.now() + intervalMs > deadline
    ) {
      throw new PcpError(
        "upstream",
        `PCP could not read its tools with the header: ${registered.statusMessage}`,
      )
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs))
    await syncServerTools(ctx, registered, { publicUrl, byOwner: true })
  }
}

/**
 * The owner's own choice of the folders a service is given
 * (services/folders.ts), as they typed it on its page: looked at on the SSH
 * server, written, and the container made again with them. A service whose
 * launch failed only keeps them for its next launch.
 */
export async function setServiceFolders(
  ctx: VaultContext,
  id: string,
  given: unknown,
  options: ServiceOptions,
): Promise<string> {
  return serviceTurn(id, async () => {
    const before = await loadService(ctx, id)
    const folders = checkServiceFolders(given, before.definition)

    if (JSON.stringify(folders) === JSON.stringify(before.folders)) {
      return "Nothing changed."
    }

    if (before.failure) {
      await writeServiceFolders(before, folders)
      return "Saved: Launch again uses them."
    }

    requireChangeable(before)
    const { status } = await changeAndRemake(
      ctx,
      before,
      () => writeServiceFolders(before, folders),
      options,
      folders,
    )

    return `Saved, and the service was made again with them. ${status.note ?? ""}`.trim()
  })
}

/** Said once a service has a token of its own. */
const PCP_ACCESS_WORDS =
  "What runs in it can use PCP, as an assistant of its own: its levels are on its page under Assistants."

/**
 * Gives a service there is access to PCP (services/pcp-access.ts), or a new
 * token in place of the one it has: the token made, its variables written
 * and the container made again with them. When that does not come up, what
 * it had is put back and the new token is gone; the old one ends only once
 * the new one runs. It makes an API token: whoever calls this confirmed the
 * owner first.
 */
export async function giveServiceAccess(
  ctx: VaultContext,
  id: string,
  {
    choice: given,
    variables,
    basis,
  }: {
    choice: unknown
    /** Left out: the ones its definition names. */
    variables?: PcpVariables
    /** The service as the owner was shown it, for a request's answer. */
    basis?: string
  },
  options: ServiceOptions,
): Promise<{ status: ServiceStatus; message: string }> {
  return serviceTurn(id, async () => {
    const choice = checkPcpAccess(given)
    const before = await loadService(ctx, id)
    requireChangeable(before)

    if (basis !== undefined) {
      requireBasis(before, basis)
    }

    const named = variables ?? pcpEnv(before.definition)

    if (!named) {
      throw invalid(
        `${before.server.name} does not say which variables take PCP's address and token: name them.`,
      )
    }

    const definition = await definitionWithPcp(before, named)
    const made = await makePcpAccess(ctx, {
      service: serviceShortName(before),
      variable: named.token,
      choice,
    })

    try {
      const { status } = await changeAndRemake(
        ctx,
        before,
        () => writePcpAccess(before, definition, made),
        options,
      )

      await revokePcpAccess(ctx, before.access)
      return {
        status,
        message:
          `${before.server.name} was made again with it. ${PCP_ACCESS_WORDS} ${status.note ?? ""}`.trim(),
      }
    } catch (error) {
      await dropPcpAccess(ctx, made)
      throw error
    }
  })
}

/**
 * Takes a service's access to PCP away: its token ends at once, whatever
 * becomes of the container, which is then made again without the variables
 * while it runs. A stopped one keeps values that open nothing.
 */
export async function takeServiceAccess(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions & { basis?: string },
): Promise<string> {
  return serviceTurn(id, async () => {
    const before = await loadService(ctx, id)

    if (options.basis !== undefined) {
      requireBasis(before, options.basis)
    }

    if (!before.access) {
      throw new PcpError(
        "state",
        `${before.server.name} has no access to PCP to take away.`,
      )
    }

    const held = await generatedSecretsOf(ctx, before.env)
    await revokePcpAccess(ctx, before.access)
    await writePcpAccess(before, before.definition, null)
    await dropUnusedGeneratedSecrets(ctx, held).catch(() => {})
    const done = `${before.server.name} no longer has access to PCP: its token is revoked.`

    if (before.failure || before.intent === "stopped" || !before.host) {
      return done
    }

    try {
      const status = await remakeService(ctx, id, options)
      return `${done} Its container was made again without it. ${status.note ?? ""}`.trim()
    } catch (error) {
      throw new PcpError(
        isPcpError(error) ? error.code : "upstream",
        `${done} Its container still has the old address and token, which open nothing: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })
}

/** PCP's key for a service's SSH server, for its public address to seal. */
function publicationIdentity(ctx: VaultContext): IdentityOf {
  requireFeature("services")
  return (host) => sshIdentity(ctx, host)
}

/**
 * Makes a service reachable from outside, at an address of its own on PCP
 * (services/publication.ts). Only for the owner's own action or their yes
 * to a request that showed what it opens. Nothing of the service changes.
 */
export async function publishService(
  ctx: VaultContext,
  id: string,
  { publicUrl, basis }: { publicUrl: string; basis?: string },
): Promise<string> {
  const loaded = await loadService(ctx, id)
  requireChangeable(loaded)

  if (basis !== undefined) {
    requireBasis(loaded, basis)
  }

  if (!sshTarget(loaded.host!).hostKey) {
    throw new PcpError(
      "state",
      `PCP has not pinned ${loaded.host!.name}'s host key yet, so it does not connect: check the server on its page first.`,
    )
  }

  await makePublication(ctx, loaded, publicationIdentity(ctx))
  const view = (await publicationView(loaded))!

  return `${loaded.server.name} is public now, at ${publicUrl.replace(/\/+$/, "")}${view.path}\nWhoever has this address reaches the service directly, with no levels and no question from PCP: share it as you would a password.${loaded.intent === "stopped" ? " The service is stopped, so the address answers once it is started." : ""}`
}

/** Takes a service's public address away: it answers nothing from now on. */
export async function unpublishService(
  ctx: VaultContext,
  id: string,
): Promise<string> {
  const { server } = await loadService(ctx, id)

  return (await dropPublication(ctx, id))
    ? `${server.name} is no longer public: its address answers nothing any more, and what was open through it was ended.`
    : `${server.name} has no public address.`
}

/** A change whose container did not come up, taken back again. */
class ChangeUndone extends PcpError {
  constructor(
    code: PcpError["code"],
    message: string,
    /** What the service had runs again. */
    readonly restored: boolean,
  ) {
    super(code, message)
  }
}

/**
 * Writes a change of a service and makes its container again with it, once
 * what it has now can be had again; taken back when it does not come up
 * (remakeOrUndo).
 */
async function changeAndRemake(
  ctx: VaultContext,
  before: LoadedService,
  write: () => Promise<void>,
  options: ServiceOptions,
  /** The folders it is to have; left out when they stay. */
  folders: ServiceFolders = before.folders,
  prove?: (made: LoadedService) => Promise<void>,
): Promise<{ status: ServiceStatus; publish: LoadedService["publish"] }> {
  // What can fail before the running container is touched does so here.
  const access = await requireAccess(ctx, before, options)
  await haveImage(before, access)
  await lookAtFolders({ ...before, folders }, access)

  return remakeOrUndo(ctx, before, write, options, undefined, prove)
}

/**
 * Writes a change and makes the container again with it. When it does not
 * come up, what the service had is written back and its container made
 * again from that (and left stopped if it was): the error says what went
 * wrong and whether the service runs as before.
 */
async function remakeOrUndo(
  ctx: VaultContext,
  before: LoadedService,
  write: () => Promise<void>,
  options: ServiceOptions,
  /** The image it ran, where that is not the one its definition pins. */
  ran = before.definition.image,
  /** What else has to work once it is healthy; throws when it does not. */
  prove?: (made: LoadedService) => Promise<void>,
): Promise<{
  status: ServiceStatus
  publish: LoadedService["publish"]
  image: string
}> {
  const { id } = before.server
  // The remake may give the MCP server it registered another header.
  const registered =
    before.definition.registers.kind === "mcp" && before.spec.registeredId
      ? await findServer(ctx, { id: before.spec.registeredId })
      : null

  const remake = async (loaded: LoadedService, published = loaded.publish) =>
    recreateServiceOn(
      loaded,
      await requireAccess(ctx, loaded, {
        ...options,
        byOwner: options.byOwner ?? true,
        bindGenerated: true,
      }),
      published,
    )
  let made: LoadedService | null = null

  try {
    await write()
    made = await loadService(ctx, id)
    const status = await remake(made, before.publish)
    await prove?.(made)

    await dropUnusedGeneratedSecrets(
      ctx,
      await generatedSecretsOf(ctx, before.env),
    ).catch(() => {})
    return {
      status,
      publish: made.publish,
      image: made.definition.image ?? "",
    }
  } catch (error) {
    const failed = error instanceof Error ? error.message : String(error)
    let outcome: string
    let restored = true

    try {
      await restoreService(before)

      if (registered) {
        await putBackMcpCredential(ctx, registered.id, registered)
      }

      const again = await loadService(ctx, id)
      again.definition = { ...again.definition, image: ran }
      await remake(again, made?.publish)

      if (before.intent === "stopped") {
        await serviceActionOn(
          again,
          "stop",
          await requireAccess(ctx, again, options),
        )
      }

      outcome = `PCP put back what ${before.server.name} had and made its container again from that: it is ${before.intent === "stopped" ? "stopped" : "running"} as before.`
    } catch (undo) {
      restored = false
      outcome = `PCP put back what ${before.server.name} had, but could not make its container again from that: ${undo instanceof Error ? undo.message : String(undo)}`
    }

    await dropUnusedGeneratedSecrets(
      ctx,
      await generatedSecretsOf(ctx, made?.env ?? {}),
    ).catch(() => {})

    throw new ChangeUndone(
      isPcpError(error) ? error.code : "upstream",
      `The change was not made. ${outcome}\nWhat stopped it: ${failed}`,
      restored,
    )
  }
}

/** The owner's look for a newer image of a service's source, changing nothing. */
export async function checkServiceImage(
  ctx: VaultContext,
  id: string,
  options: ServiceOptions,
): Promise<NewerImage> {
  const loaded = await loadService(ctx, id)
  return newerImageOn(loaded, await requireAccess(ctx, loaded, options))
}

/** Removes the service, its container first (see removeServiceOn). */
export async function removeService(
  ctx: VaultContext,
  id: string,
  choices: { volumes?: boolean; registered?: boolean },
  options: ServiceOptions,
): Promise<string> {
  return serviceTurn(id, async () => {
    await tidyBeside(ctx, id, options).catch(() => {})
    const loaded = await loadService(ctx, id)
    const made = await generatedSecretsOf(ctx, loaded.env)
    const said = await removeServiceOn(
      ctx,
      loaded,
      await serviceAccess(ctx, loaded, options),
      choices,
    )

    // The secrets it made for its generated variables, unless the server it
    // registered (kept) still sends one.
    await dropUnusedGeneratedSecrets(ctx, made)

    if (loaded.access) {
      await revokePcpAccess(ctx, loaded.access)
      return `${said} Revoked the token what ran in it used PCP with.`
    }

    return said
  })
}

/**
 * After a secret's value changed: every service whose variables take it is
 * made again with the new value (a restart alone would keep the old one).
 * One that fails says so on its row; the others go on.
 */
export async function restartServicesUsingSecret(
  ctx: VaultContext,
  secretId: string,
  options: ServiceOptions,
): Promise<Array<{ id: string; ok: boolean; message: string }>> {
  const outcomes: Array<{ id: string; ok: boolean; message: string }> = []

  for (const id of await servicesUsingSecret(ctx, secretId)) {
    try {
      const message = await serviceTurn(id, async () => {
        const loaded = await loadService(ctx, id)

        // A launch that failed has no container: it takes the new value
        // when the owner launches it again.
        if (loaded.failure) {
          return null
        }

        const status = await recreateServiceOn(
          loaded,
          await requireAccess(ctx, loaded, {
            ...options,
            byOwner: true,
            bindGenerated: true,
          }),
        )
        return statusWords(loaded.server.name, status)
      })

      if (message !== null) {
        outcomes.push({ id, ok: true, message })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await setServerStatus(ctx, id, "error", message).catch(() => {})
      outcomes.push({ id, ok: false, message })
    }
  }

  return outcomes
}

/**
 * After a call to a server a service registered failed: the service
 * started again when the owner left it running and its container stopped
 * (services.ts startOnDemand). Null for any other server, or one whose
 * service cannot be reached.
 */
async function wakeService(
  ctx: VaultContext,
  server: OpenServer,
  publicUrl: string,
): Promise<Awaited<ReturnType<typeof startOnDemand>> | null> {
  try {
    const loaded = await serviceBehind(ctx, server.id)
    return loaded ? await wakeLoaded(ctx, loaded, publicUrl) : null
  } catch {
    return null
  }
}

/** The same for a service itself (web_search's own search server). */
async function wakeLoaded(
  ctx: VaultContext,
  loaded: LoadedService,
  publicUrl: string,
): Promise<Awaited<ReturnType<typeof startOnDemand>> | null> {
  try {
    if (loaded.intent === "stopped") {
      return null
    }

    const access = await serviceAccess(ctx, loaded, {
      publicUrl,
      bindGenerated: true,
    })
    return access ? await startOnDemand(loaded, access) : null
  } catch {
    return null
  }
}

/**
 * The vault's services the owner left running, brought back up when their
 * container stopped (services.ts reconcileServicesWith): only after a
 * request that brought the vault's key (app/mcp/route.ts, the owner's
 * pages, through after()), throttled, never on a timer.
 */
export async function reconcileServices(
  ctx: VaultContext,
  { publicUrl }: { publicUrl: string },
  options: { now?: number; budgetMs?: number } = {},
): Promise<ReconcileRun> {
  if (featureOn("services")) {
    // A service whose port moved, or whose SSH server changed, answers at
    // its public address again from here on.
    await sealPublications(ctx, publicationIdentity(ctx)).catch((error) =>
      console.error("[services] could not renew the public addresses", error),
    )
  }

  return reconcileServicesWith(
    ctx,
    async (loaded) => {
      const { id } = loaded.server

      // What an update left when PCP stopped in the middle of it; not while
      // one is under way, whose containers are its own.
      if (runsBeside(loaded) && !serviceTurns().turns.has(id)) {
        await serviceTurn(id, () => tidyBeside(ctx, id, { publicUrl })).catch(
          (error) =>
            console.error("[services] could not tidy up an update", error),
        )
      }

      return serviceAccess(ctx, loaded, { publicUrl, bindGenerated: true })
    },
    options,
  ).catch(() => ({ started: [] }))
}

/**
 * Why a call to a server a service registered failed, when the service is
 * the reason; null otherwise. Read live, inside the failing call's request.
 */
async function serviceFailure(
  ctx: VaultContext,
  server: OpenServer,
  publicUrl: string,
): Promise<string | null> {
  try {
    const loaded = await serviceBehind(ctx, server.id)

    if (!loaded) {
      return null
    }

    const access = await serviceAccess(ctx, loaded, { publicUrl }).catch(
      () => null,
    )
    const said = await stoppedServiceMessage(loaded, access, { publicUrl })
    return said ? `${server.name} could not be reached. ${said}` : null
  } catch {
    return null
  }
}

/**
 * One line for check_server about a service, or a server a service
 * registered: its state, read now. Null for any other server.
 */
export async function serviceStateLine(
  ctx: VaultContext,
  server: Pick<OpenServer, "id" | "kind" | "name">,
  publicUrl: string,
): Promise<string | null> {
  try {
    const loaded = isServiceKind(server.kind)
      ? await loadService(ctx, server.id)
      : await serviceBehind(ctx, server.id)

    if (!loaded) {
      return null
    }

    if (loaded.failure) {
      return failedWords(loaded)
    }

    const access = await serviceAccess(ctx, loaded, { publicUrl })

    if (!access) {
      return `It runs as the service ${loaded.server.name}, whose SSH server is no longer in PCP.`
    }

    const words = statusWords(
      loaded.server.name,
      await serviceStatusOn(loaded, access),
    )
    return isServiceKind(server.kind)
      ? words
      : `It runs as the service ${loaded.server.slug}: ${words}`
  } catch (error) {
    return `Its service could not be read: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`
  }
}
