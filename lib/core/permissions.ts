import { OWN_SERVER_ID, OWN_SERVER_SLUG } from "./program-tools"
import { hasRanLead, ranOutcomeLead } from "./call-outcome"
import { afterAnswer } from "./after-answer"
import { agentCovers, COVERABLE_KINDS, coverage } from "./permission-cover"
import {
  AGENT_APPROVALS_PER_TOKEN,
  AGENT_APPROVALS_WINDOW_MS,
  AGENT_INLINE_WAIT_MS,
} from "./agent/limits"
import { stopReview } from "./agent/stop"
import type { CallToolResult } from "@modelcontextprotocol/server"

import { openArgs, sealArgs } from "./sealed-args"
import {
  approvedRunText,
  describeRunAsk,
  entryName,
  runShown,
  type RunAsk,
  type RunShown,
} from "./code/declared"
import { RUN_APPROVAL_MS } from "./code/limits"
import type { PermissionRequest, Prisma } from "@/lib/generated/prisma/client"

import {
  openServer,
  openServers,
  type OpenServer,
  SERVER_NAME_SELECT,
  SERVER_META_SELECT,
  serverSlug,
} from "./server-meta"
import {
  answerValue,
  readFields,
  shapeAnswerKeeping,
  type AnswerShape,
} from "./answers"
import {
  accessReview,
  checkAccessLevels,
  checkAccessRules,
  checkAccessTiers,
  type OwnToolNames,
  describeAccessAsk,
  accessTokenOf,
  describeSavedAccess,
  listAccessLevels,
  phoneIsLive,
  writeSavedAccess,
  type AccessAsk,
} from "./access-requests"
import {
  allowSiteFor,
  allowToolFor,
  allowToolForSession,
  parseAllowForMinutes,
} from "./allowances"
import { openRequestTool, sealedLevelName } from "./level-names"
import { canRereadTools, type SyncResult } from "./catalogue"
import {
  DEFAULT_PASSWORD_RECIPE,
  DEFAULT_TOKEN_RECIPE,
  type PasswordRecipe,
  type PermissionDecision,
  type ToolAccess,
  type PermissionKind,
} from "./constants"
import type { VaultContext } from "./context"
import { asBytes, decryptString, encryptString } from "./crypto"
import {
  MAX_GROUP_CALL_VALUES,
  MAX_VALUE_GROUPS_PER_GROUPING,
} from "./tool-groups/limits"
import {
  readGrouping,
  valueAnswer,
  writeGroupLevel,
  writeValueGroup,
} from "./tool-groups/rows"
import {
  applyToolGroupsChange,
  showToolGroupsChange,
  type ToolGroupsChangeAsk,
  type ToolGroupsShown,
} from "./tool-groups/admin"
import { db } from "./db"
import { openTool, toolNameWhere } from "./tool-rows"
import { definitionBasis } from "./definitions"
import type { ServerLimits } from "./gate/config"
import { gateClassOf, type GateClass } from "./gate/limits"
import {
  checkChosenLimits,
  describeLimitsAsk,
  limitsShown,
  saveProposedLimits,
  type LimitsChangeAsk,
  type LimitsShown,
} from "./gate/proposals"
import { writeServerLimits } from "./gate/store"
import {
  checkChosenSettings,
  describeSettingsAsk,
  saveSettingsChange,
  settingsChangeShown,
  type SettingsChangeAsk,
  type SettingsChangeShown,
} from "./settings-changes"
import {
  applyServerChange,
  describeServerChangeAsk,
  type ServerChangeAsk,
} from "./server-changes"
import {
  applyTokenChange,
  describeTokenChangeAsk,
  type TokenChangeAsk,
} from "./token-changes"
import {
  applyTokenGroupChange,
  describeTokenGroupAsk,
  type TokenGroupChangeAsk,
  type TokenGroupShown,
} from "./token-group-changes"
import {
  applySignInChange,
  describeSignInChangeAsk,
  signInNewSecret,
  type SignInChangeAsk,
} from "./sign-in-changes"
import {
  applyPcpUpdate,
  describePcpUpdateAsk,
  type PcpUpdateAsk,
} from "./updates/tools"
import {
  applyNoteChange,
  setPersonalNote,
  type NoteChangeAsk,
} from "./personal-notes"
import { shareReviewHref, type RepoShareAsk } from "./repos/assist-share"
import type { ItemKind } from "./repos/layout"
import { confirmShare, type ShareResult } from "./repos/share-review"
import {
  applyEndpointChange,
  createApprovedEndpoint,
  type EndpointChangeAsk,
  type EndpointRegistration,
} from "./endpoint-admin"
import { MAX_CALLS_PER_RUN } from "./code/limits"
import type { CallRun } from "./code/run"
import { featureOn, notInEditionMessage, requireFeature } from "./edition"
import { invalid, isPcpError, notFound, PcpError } from "./errors"
import { internalFault } from "./internal-fault"
import { fetchWeb } from "./fetch/fetch"
import type { FetchArgs } from "./fetch/request"
import { newId } from "./ids"
import {
  applyMetSitesClear,
  describeMetSitesAsk,
  type MetSitesAsk,
} from "./met-sites"
import { callDeadline } from "./pacing"
import { createCalendarAccount } from "./caldav/accounts"
import { createMailAccount } from "./mail/accounts"
import {
  findSender,
  hasSender,
  holdToSender,
  SENDER_UNKNOWN,
  senderText,
  type MailSender,
} from "./mail/sender"
import {
  decideMemoryAsk,
  describeMemoryAsk,
  type MemoryAsk,
  type MemoryChoice,
  type MemoryDecision,
  type MemoryShown,
} from "./memories"
import {
  connectLinks,
  connectResult,
  isConnectResult,
  linkLastText,
  type ConnectLinks,
  type ServerState,
} from "./connect"
import {
  backgroundCheck,
  OWNER_LINK_RULE,
  markdownLink,
  nextMessageCheck,
} from "./owner-link"
import { withPublicOnlyLink } from "./public-only"
import {
  handoverTab,
  queueHref,
  WAITING_ORDER,
  waitingRequestsWhere,
} from "./owner-queue"
import { keptText } from "@kaperkunde/mcp"
import { waitForOwner } from "@kaperkunde/mcp/owner"
import { foldedText, isFoldingKind, targetKey } from "./permission-fold"
import {
  ANSWERED_STATUSES,
  ANSWERED_WINDOW_MS,
  argsInFull,
  canonicalJson,
  decisionsFor,
  isOpen,
  MAX_ANSWERED_LISTED,
  MAX_ANSWERED_SEEN,
  MAX_SETTLE_CANDIDATES,
  MAX_SETTLED_WITH,
  PERMISSION_KEEP_MS,
  PERMISSION_TTL_MS,
  previewArgs,
  requestHash,
  REUSE_EXECUTED_MS,
  RUNNING_CALL_WAIT_MS,
  REUSE_VALUE_MAX_CHARS,
  reusedNote,
  storedResultText,
  summaryText,
  visible,
  type PermissionStatus,
  type ShownText,
  tokenIsLive,
} from "./permission-rules"
import type { CalendarRegistration, MailRegistration } from "./register-rules"
import { summarize } from "./search"
import {
  createSecretNamedAfter,
  deleteSecret,
  readSecretValueFromResult,
  secretNameTaken,
  validateSecretValue,
} from "./secrets"
import { shownValueFrom, type SecretValueFromShown } from "./secret-from-result"
import { disconnectOAuth } from "./oauth"
import { oauthRedirectUrl } from "./oauth-client"
import { plainHttpSignInWarning } from "./sign-in-failure"
import {
  applySkillChange,
  describeSkillAsk,
  type SkillAsk,
  type SkillChangeAsk,
  type SkillShown,
} from "./skills"
import {
  createServer,
  getServer,
  type ExtraAuthHeader,
  type ServerInput,
} from "./servers"
import {
  jwtValueLines,
  type JwtValues,
  schemeWords,
  signingText,
  type SigningConfig,
} from "./signing/config"
import {
  effectiveAccess,
  effectiveLevel,
  loadToolAccess,
  writeToolAccess,
} from "./tool-access"
import { toolTier } from "./tool-tiers"
import { noteOwnerAsked } from "./request-log"
import {
  type Asker,
  type AskingHelper,
  askerCode,
  askerOf,
  askerOfClient,
  type AskingClient,
  helperOf,
  isOneSession,
  maybeAskedBy,
  type Whose,
  whoseOfClient,
} from "./clients/askers"
import { conversationId, sessionStartedAt } from "./clients/sessions"
import { placeholdersIn } from "./masked-placeholders"
import { collectHandleIds, restoreKeptPlaceholders } from "./result-handles"
import {
  describeResults,
  keepWholeAnswer,
  openResult,
  resultKeepers,
  resultNotices,
  resultOpener,
  type OpenedResult,
  type TrackedOpener,
} from "./tool-results"
import {
  folderAskLines,
  folderAskName,
  passOf,
  writeFolderAsk,
  type FolderAsk,
  type FolderPass,
} from "./storage/folder-levels"
import {
  fileLine,
  requestFiles,
  requestKeptValues,
  requestServes,
  type RequestFile,
} from "./permission-files"
import { applyTabPace, finishHandover, performNavigate } from "./browser/call"
import { noteHandoverRequest } from "./browser/runtime"
import {
  closePendingRequests,
  endInterruptedRuns,
  INTERRUPTED_OUTCOME,
} from "./permission-close"
import { RUN_COMMAND, stdinAsText } from "./ssh/tools"
import { supportCallShown } from "./support/server"
import { familyError, textAnswer } from "./tools/family"
import {
  describeBrowseAsk,
  describeHandoverAsk,
  describeSecretRequestAsk,
  describeSecretSitesChangeAsk,
  describeSecretUseAsk,
  describeScriptUseAsk,
  describeTabPaceAsk,
} from "./browser/describe"
import type { fetchThroughBrowser } from "./browser/solve"
import {
  isOwnerNeeded,
  type BrowseAsk,
  type ExitUseAsk,
  type HandoverAsk,
  type ScriptUseAsk,
  type TabPaceAsk,
  type SecretRequestAsk,
  type SecretSitesChangeAsk,
  type SecretUseAsk,
} from "./browser/types"
import {
  allowScriptOnce,
  dropScriptOnce,
  scriptDigest,
  writeScriptAccess,
  writeScriptReach,
} from "./browser-scripts"
import {
  applySecretRequest,
  applySecretSitesChange,
  checkSecretAnswer,
  checkSecretSitesAnswer,
  dropOnceAllowance,
  grantSecretUse,
  isBoundOrigin,
  showSecretSitesChange,
  type SecretSitesShown,
  type SecretUseLevel,
} from "./browser-secrets"
import {
  checkPasswordRecipe,
  describeRecipe,
  generatePassword,
} from "./generate-password"
import {
  credentialUse,
  resolveSecretRef,
  type SecretRefUse,
} from "./secret-refs"

/** What the browser types: the secrets request_secret and secret_use name. */
const BROWSER_TYPE: SecretRefUse = { kind: "browser_type" }
import { resourceLimits } from "./resources/state"
import {
  askFirstLine,
  checkChosenAccess,
  proposedAccessLine,
  proposedAccessShown,
  settleChosenAccess,
  type AccessRule,
  type ProposedAccess,
  type ProposedAccessShown,
} from "./proposed-access"
import {
  maskKeptError,
  maskKeptJson,
  maskKeptText,
  passOnlyTracker,
  type PassOnlyTracker,
} from "./kept-masks"
import { namesInWords, secretUses } from "./secret-uses"
import {
  browserExitsFor,
  callServerTool,
  restartServicesUsingSecret,
  changeService,
  giveServiceAccess,
  takeServiceAccess,
  publishService,
  unpublishService,
  launchService,
  needsConnecting,
  openExitForCall,
  syncServerTools,
  updateService,
} from "./upstream"
import {
  applyServiceChange,
  describeServiceAsk,
  type ServiceChangeAsk,
} from "./services/proposals"
import {
  applyServiceUpdate,
  describeServiceUpdate,
  isServiceUpdate,
  type ServiceUpdateAsk,
} from "./services/updates"
import { pcpEnv } from "./services/definition"
import {
  checkPcpAccess,
  pcpTokenName,
  type PcpAccessChoice,
  type PcpAccessOffer,
} from "./services/pcp-access"
import {
  applyServiceSettings,
  isServiceAccess,
  isServiceSettings,
  type ServiceAccessAsk,
  isServicePublic,
  type ServicePublicAsk,
  type ServiceSettingsAsk,
} from "./services/changes"
import {
  applyServiceAuto,
  isServiceAuto,
  type ServiceAutoAsk,
} from "./services/auto-updates"
import { applyRepoLink, type RepoLinkAsk } from "./repos/assist-link"
import { signinOffer } from "./services/signin"
import {
  applyWrapperChange,
  type WrapperChangeAsk,
  type WrapperShown,
} from "./wrappers/admin"
import { readWrapperOperation } from "./wrappers/definition"
import {
  applyRepoChange,
  repoChangeAlsoAllows,
  describeRepoAsk,
  type RepoChangeAsk,
  type RepoShown,
} from "./repos/assist"
import type { SecretGrant } from "./wrappers/placeholders"
import {
  decideExit,
  EXIT_ABOUT_SELECT,
  exitNameWhere,
  getExit,
  openExit,
  writeExitAccess,
} from "./exits/exits"
import { exitTitle } from "./exits/use"
import {
  decideFetch,
  describeFetchAsk,
  privateAllowedFor,
  fetchHostOf,
  runFetch,
  writeSiteAccess,
} from "./web-fetch"
import { currentWhy } from "./ask-why"
import { approvalDetails } from "./voice/approval-details"
import { spokenRequest, type SpokenRequest } from "./voice/knock-rules"
import {
  describeKnockTrust,
  type KnockTrustAsk,
  refuseKnocks,
  trustKnocks,
} from "./voice/knock-trust"
import { MAX_RESTORED_REQUESTS } from "./voice/limits"
import { noteOwnerAskedFor, noteRequestEnded } from "./voice/link"
import { addToReach } from "./token-group-rows"
import { TOKEN_NAME_SELECT, tokenName } from "./token-names"
import {
  applySecretChange,
  checkSecretChangeAnswer,
  describeSecretChangeAsk,
  showSecretChange,
  SECRET_CHANGE_YES,
  type RemakeServices,
  type SecretChangeAsk,
  type SecretChangeShown,
} from "./secret-changes"
import {
  alsoAllowsOf,
  beforeAllowing,
  keepAllowed,
  missingAlsoAllow,
  type AlsoAllow,
} from "./secret-scope-asks"

/**
 * The owner's say before an assistant's call runs. A call to a tool the
 * token may only "ask" about, every new server an assistant wants to add,
 * and every change to a shared memory becomes a pending request row. The
 * assistant is handed a link to /permissions/<id>, where the signed-in
 * owner answers; decidePermission() runs the call, once. Nothing here
 * trusts the assistant: only the owner's answer on that page runs anything.
 *
 * The assistant ends its reply with the link and calls check_permission
 * on the owner's next message, whatever it says (their words rarely say
 * whether they answered), or keeps it waiting where the owner sees the
 * link meanwhile (backgroundCheck); it holds the call while they are still on it (lib/core/owner-wait.ts). The link has to come last: Claude's
 * apps fold the text written before a tool call into the tool's row and
 * show a summary of their own, so a link followed by check_permission in
 * the same reply was often never seen. Prompts in the client (elicitation)
 * and PCP's own panel (MCP Apps) were tried first and dropped: Claude's
 * apps stalled on prompts, and showed a panel they rebuilt with its first
 * question again, unable to ask PCP for the answer.
 *
 * An answer can also settle the tool for the calls after it ("Always
 * allow", "Block"), and for a web request the site ("Always allow this
 * site", "Block this site"), or let them go ahead for a while ("Allow for",
 * lib/core/allowances.ts) without changing a level.
 */

/** The groups a call's level came from, as the request keeps them (#232). */
export type GroupAsk = {
  /** The groups whose level asks, by id and name; none when unreadable. */
  groups: Array<{ id: string; name: string }>
  /**
   * The canonical id every value of the call made, when they made one;
   * null when unreadable, or when the values made several ids (#246).
   */
  canonical: string | null
  /**
   * The value could not be read for grouping (a handle, a placeholder, a
   * program that failed), so the strictest group level applies: answered
   * for this call only, never for a group.
   */
  unreadable?: boolean
  /** The name shown for it; null when none could be made. */
  label: string | null
  /** The grouped argument's JSON Pointer (the first, when several). */
  argument: string
  /** Every grouped argument's JSON Pointer, when there are several (#246). */
  arguments?: string[]
  /**
   * The values the ask is about, each with the name shown for it (#246):
   * those in the groups that ask, or under a per-value grouping those no
   * group decided. A request from before has `canonical` and `label` only.
   */
  values?: Array<{ canonical: string; label: string | null }>
  /**
   * Values no group decided whose tool's level asks too, beside the groups
   * that ask (`mixed`): no answer for a group or a value settles the call,
   * so it is answered for this call only (#246).
   */
  undecided?: Array<{ canonical: string; label: string | null }>
  mixed?: boolean
  /**
   * A per-value grouping's values that no group decided (`groups` empty):
   * the owner may answer for them alone ("always_value", "block_value"),
   * which makes or finds each one's group in that grouping (rows.ts
   * writeValueGroup).
   */
  perValue?: { groupingId: string }
}

/** The values a group's ask is about, also for a request from before #246. */
export function askValues(
  group: GroupAsk,
): Array<{ canonical: string; label: string | null }> {
  return (
    group.values ??
    (group.canonical !== null
      ? [{ canonical: group.canonical, label: group.label }]
      : [])
  )
}

/** What the gateway knows about the request it is serving. */
export type PermissionScope = {
  ctx: VaultContext
  tokenId: string
  publicUrl: string
  /** The app asking and its session; none outside an assistant's request. */
  client?: SessionClient
}

/** The session, and its app's own name where it gave one. */
type SessionClient = AskingClient & { name?: string }

/** How a request stands to the session it is told to (clients/askers.ts). */
const whoseRequest = (
  scope: PermissionScope,
  { askedBy, asker }: Pick<PermissionView, "askedBy" | "asker">,
): Whose =>
  scope.client ? whoseOfClient(scope.client, askedBy, asker?.helper) : "own"

/**
 * A new server as an assistant asked for it; never a secret's value. With
 * `endpoint` it is an API from OpenAPI text, and `url` is its base URL. With
 * `newSecretName` it sends a secret PCP does not hold yet: the owner types
 * its value in on PCP's page when they agree, and it is saved by that name.
 */
/**
 * Signed requests an assistant proposed (#228): how they are signed, shown
 * to the owner in full, and the owner's secrets they take besides the one
 * in `secret` (which may be new), each by its id and name, held already.
 */
export type RegisterSigning = {
  config: SigningConfig
  /** Not for a JWT, whose key id is one of its plain values. */
  keyIdSecretId?: string | null
  keyIdSecretName?: string | null
  jwtValues?: JwtValues
  tokenSecretId?: string | null
  tokenSecretName?: string | null
  tokenSecretSecretId?: string | null
  tokenSecretSecretName?: string | null
}

export type RegisterArgs = Omit<
  ServerInput,
  "authExtraHeaders" | "authType"
> & {
  authType: ServerInput["authType"] | "signed"
  /** signed: the scheme or recipe and its other secrets. */
  signing?: RegisterSigning
  secretName?: string | null
  /** basic: the user name the secret (the password) goes with. */
  authUsername?: string | null
  /** Further headers, each with its stored secret's name for the owner. */
  authExtraHeaders?: Array<ExtraAuthHeader & { secretName: string }>
  newSecretName?: string | null
  /**
   * The new secret may be left empty: an OAuth client's secret, for a client
   * that has none. With OAuth the secret is the client's, sent only to the
   * token address; with a header it is sent with every call.
   */
  newSecretOptional?: boolean
  /**
   * The value the assistant proposed PCP make for the new secret
   * (register_server's `generate`), filled in on the page for the owner to
   * keep, change or type a value instead. Never a value.
   */
  newSecretGenerate?: PasswordRecipe | null
  endpoint?: EndpointRegistration
  /** A mail account (JMAP or IMAP) rather than an MCP server or an API. */
  mail?: MailRegistration
  /** A calendar account (CalDAV). */
  calendar?: CalendarRegistration
  /**
   * An MCP server: set when its host is, or resolves to, a private or local
   * address, for the owner. Missing on requests from before it was looked up.
   */
  privateAddress?: string | null
  /**
   * Another server of this definition (an MCP server's or an endpoint's):
   * its description, schema, edits and tool descriptions are the
   * definition's, and it is made only while the definition is as the owner
   * was shown it (`basis`, definitions.ts definitionBasis).
   */
  definition?: {
    id: string
    name: string
    basis: string
    /** Its servers when asked, by short name. */
    instances: string[]
  }
  /** The owner's note it gets, which they read whole. */
  note?: string | null
  /**
   * Levels and tiers the assistant proposed for its tools
   * (proposed-access.ts): by tool where they are known up front (an API
   * endpoint, a mail or calendar account), by name pattern otherwise.
   * Shown filled in on the page and saved only as the owner leaves them.
   */
  proposedAccess?: ProposedAccess | null
  /**
   * The server's own call limits the assistant proposed (lib/core/gate/):
   * shown filled in on the page and saved only as the owner leaves them.
   */
  proposedLimits?: ServerLimits | null
}

export type PermissionAsk =
  | ({
      kind: "call"
      server: OpenServer
      /** Only the name is read: the gateway keeps a slimmer tool than the row. */
      tool: { name: string }
      args: Record<string, unknown>
      /**
       * A Write or Destructive call whose arguments hold [kept: <id>]
       * placeholders for the token's own kept results (#208): the owner may
       * allow it once, and PCP puts the values back before it runs.
       */
      restoreKept?: boolean
      /**
       * The call asks because of the groups its argument's value falls in
       * (#232, tool-groups/decide.ts): they, the canonical id and the name
       * shown for it. "Always allow" and "Block" then write those groups'
       * levels for the token, never the tool's.
       */
      group?: GroupAsk
      /**
       * The call asks because of store folders' levels (#238,
       * storage/folder-levels.ts): a path it names, or a kept file it hands
       * on that came from one. Allow once is for this call alone; "Always
       * allow" and "Block" write those folders' levels for the token.
       */
      folder?: FolderAsk
      /** Who an email it sends or drafts goes from, read back from the request. */
      sender?: MailSender | null
    } & AnswerShape)
  | { kind: "register"; input: RegisterArgs }
  | { kind: "endpoint_change"; input: EndpointChangeAsk }
  | { kind: "wrapper_change"; input: WrapperChangeAsk }
  | { kind: "repo_change"; input: RepoChangeAsk }
  | { kind: "repo_share"; input: RepoShareAsk }
  | { kind: "note_change"; input: NoteChangeAsk }
  | { kind: "repo_link"; input: RepoLinkAsk }
  | {
      kind: "service_change"
      input:
        | ServiceChangeAsk
        | ServiceUpdateAsk
        | ServiceSettingsAsk
        | ServiceAccessAsk
        | ServicePublicAsk
        | ServiceAutoAsk
    }
  | MemoryAsk
  | SkillAsk
  | AccessAsk
  | { kind: "fetch"; input: FetchArgs }
  | { kind: "browse"; input: BrowseAsk }
  | { kind: "browser_handover"; input: HandoverAsk }
  | { kind: "secret_use"; input: SecretUseAsk }
  | { kind: "secret_request"; input: SecretRequestAsk }
  | { kind: "secret_sites_change"; input: SecretSitesChangeAsk }
  | { kind: "secret_change"; input: SecretChangeAsk }
  | { kind: "exit_use"; input: ExitUseAsk }
  | { kind: "script_use"; input: ScriptUseAsk }
  | { kind: "tab_pace"; input: TabPaceAsk }
  | { kind: "limits_change"; input: LimitsChangeAsk }
  | { kind: "sign_in_change"; input: SignInChangeAsk }
  | { kind: "server_change"; input: ServerChangeAsk }
  | { kind: "settings_change"; input: SettingsChangeAsk }
  | { kind: "tool_groups_change"; input: ToolGroupsChangeAsk }
  | { kind: "token_group_change"; input: TokenGroupChangeAsk }
  | { kind: "token_change"; input: TokenChangeAsk }
  | { kind: "pcp_update"; input: PcpUpdateAsk }
  | { kind: "met_sites_clear"; input: MetSitesAsk }
  /** PCP's own, for the owner's phone: may its knocks answer requests? */
  | { kind: "knock_trust"; input: KnockTrustAsk }
  /**
   * One run of a run_<tier> program whose declaration (`requires`, #226)
   * names calls that would ask: the owner answers once for all of them,
   * for that run only (code/declared.ts).
   */
  | { kind: "run"; input: RunAsk }

/** The requests about a secret the browser types (browser-secrets.ts). */
function isSecretKind(kind: string): kind is "secret_use" | "secret_request" {
  return kind === "secret_use" || kind === "secret_request"
}

/** A service_change of a service there is, rather than one to launch. */
function changesService(
  input: unknown,
): input is
  | ServiceUpdateAsk
  | ServiceSettingsAsk
  | ServiceAccessAsk
  | ServicePublicAsk
  | ServiceAutoAsk {
  return (
    isServiceUpdate(input) ||
    isServiceSettings(input) ||
    isServiceAccess(input) ||
    isServicePublic(input) ||
    isServiceAuto(input)
  )
}

/** The yes button of a proposal whose kind covers several; null: the kind's. */
function proposalYes(kind: PermissionKind, args: unknown): string | null {
  if (kind === "repo_link") {
    return { link: "Link it", unlink: "Unlink it", sync: "Sync now" }[
      (args as RepoLinkAsk).action
    ]
  }

  if (kind === "service_change") {
    return isServiceUpdate(args)
      ? "Update it"
      : isServiceSettings(args)
        ? "Change it"
        : isServiceAccess(args)
          ? args.give
            ? "Give it access"
            : "Take it away"
          : isServicePublic(args)
            ? args.give
              ? "Make it public"
              : "Turn it off"
            : isServiceAuto(args)
              ? args.set && !args.set.paused
                ? "Let it update"
                : args.set
                  ? "Pause them"
                  : "Turn them off"
              : null
  }

  return null
}

/** An image update or a change of settings the owner agreed to, made. */
async function applyToService(
  ctx: VaultContext,
  ask:
    | ServiceUpdateAsk
    | ServiceSettingsAsk
    | ServiceAccessAsk
    | ServicePublicAsk
    | ServiceAutoAsk,
  executor: PermissionExecutor,
  publicUrl: string,
  pcpAccess: PcpAccessChoice | null,
): Promise<string> {
  if (isServiceAuto(ask)) {
    return applyServiceAuto(ctx, ask)
  }

  if (isServicePublic(ask)) {
    return ask.give
      ? publishService(ctx, ask.serviceId, { publicUrl, basis: ask.basis })
      : unpublishService(ctx, ask.serviceId)
  }

  if (isServiceAccess(ask)) {
    const { serviceId, basis, variables } = ask

    return ask.give
      ? (
          await (executor.giveServiceAccess ?? giveServiceAccess)(
            ctx,
            serviceId,
            { choice: pcpAccess, variables, basis },
            { publicUrl },
          )
        ).message
      : (executor.takeServiceAccess ?? takeServiceAccess)(ctx, serviceId, {
          publicUrl,
          basis,
        })
  }

  return isServiceSettings(ask)
    ? applyServiceSettings(ctx, ask, {
        change: (changeCtx, id, change) =>
          (executor.changeService ?? changeService)(changeCtx, id, change, {
            publicUrl,
          }),
      })
    : applyServiceUpdate(ctx, ask, {
        update: (updateCtx, id, change) =>
          (executor.updateService ?? updateService)(
            updateCtx,
            id,
            { publicUrl },
            change,
          ),
      })
}

/** Runs what the owner allowed. Tests swap in a stub. */
export type PermissionExecutor = {
  callTool: typeof callServerTool
  syncTools: typeof syncServerTools
  /** web_fetch's request; the real one when left out. */
  fetchWeb?: typeof fetchWeb
  /** web_fetch's read through the browser past a site's check; the real one when left out. */
  solveWeb?: typeof fetchThroughBrowser
  /** The browser opening a site the owner allowed; the real one when left out. */
  browse?: typeof performNavigate
  /** A service the owner agreed to launch; the real one when left out. */
  launchService?: typeof launchService
  /** An image update the owner agreed to; the real one when left out. */
  updateService?: typeof updateService
  /** A change of a service's settings the owner agreed to; the real one when left out. */
  changeService?: typeof changeService
  /** A service given access to PCP, and it taken away; the real ones when left out. */
  giveServiceAccess?: typeof giveServiceAccess
  takeServiceAccess?: typeof takeServiceAccess
  /**
   * The services a secret's new value goes to, made again with it
   * (rotate_secret); the real ones when left out.
   */
  remakeServices?: RemakeServices
}

export const defaultExecutor: PermissionExecutor = {
  callTool: callServerTool,
  syncTools: syncServerTools,
}

/** The session that asked, for the owner to know it by. */
export type AskerShown = {
  /** Short, the same for all it asks. */
  code: string
  /** Its app, in the app's own words. */
  app: string | null
  /** When PCP first saw it, as far as it knows. */
  since: Date | null
  /** The helper of that session that asked; null for the session itself. */
  helper: AskingHelper | null
}

export type PermissionView = {
  id: string
  kind: PermissionKind
  status: PermissionStatus | "expired"
  tokenId: string
  tokenName: string
  /** Which session of the token asked, where known (clients/askers.ts). */
  askedBy: Asker
  /** That session as the owner's page shows it; null where not known. */
  asker: AskerShown | null
  serverId: string | null
  serverName: string | null
  /** The server's kind, for the page's note on what allowing does. */
  serverKind: string | null
  tool: string
  title: string
  /**
   * What the assistant said it is for (ask-why.ts), null when it did not:
   * its own words, which may be wrong, so never among PCP's `lines`.
   */
  why: string | null
  lines: string[]
  /**
   * The lines the owner reads and the assistant is not told: whether a
   * server's name resolves to an address on their network, which would
   * otherwise let a proposal map it.
   */
  ownerOnly: string[]
  warning: string | null
  /**
   * Everything the request carries, for the page to fold under the lines
   * when they cut it short or wrote out what is in it; null when they say
   * it all.
   */
  full: ShownText[] | null
  /**
   * The kept results a call's arguments name, as the page shows them: one
   * chip each, to open and download while the request waits
   * (permission-files.ts). Empty for anything but a call.
   */
  files: RequestFile[]
  /**
   * A call whose [kept: <id>] placeholders PCP puts back on a yes (#208):
   * each kept result by id, the tool that kept it, its type and length,
   * never its value, and never to open. Empty for anything else.
   */
  keptValues: RequestFile[]
  /** A memory request's memory, for the page to show its text first. */
  memory: MemoryShown | null
  /** A skill request's skill as it would be, and what changes, in full. */
  skill: SkillShown | null
  /** A wrapper request's tools and secrets, for the page to show in full. */
  wrapper: WrapperShown | null
  /** A tool's groups an assistant proposed (#232), in full beside what is there now. */
  toolGroups: ToolGroupsShown | null
  /** What a proposed change to a group of tokens does to each token. */
  tokenGroup: TokenGroupShown | null
  /**
   * A run's declared calls that ask (#226, code/declared.ts), each in full,
   * for the page to list; null for other requests and once answered.
   */
  run: RunShown | null
  /** A repository change's final files, diffs, flags and review, in full. */
  repo: RepoShown | null
  /** The browser tab a request is about, for the page to show it live. */
  browserTabId: string | null
  /**
   * A proposed push: its review's page, where the owner reads every file
   * and confirms it (there is no other way to agree).
   */
  shareHref: string | null
  url: string
  /**
   * The version of the request the owner reads: it changes when an
   * assistant folds another change into it, and an answer given on the
   * version before is refused (decidePermission's `revision`).
   */
  revision: string
  /**
   * Other requests still waiting on the same skill, shared memory or note
   * (another token's, or one that could not fold): approving one makes the
   * others fail, since each is made on the item as it is now.
   */
  conflicts: Array<{ id: string; tokenName: string; url: string }>
  createdAt: Date
  expiresAt: Date
  /** When the owner answered; for a running request, when it was allowed. */
  decidedAt: Date | null
  /**
   * Who answered: the owner, or their AI agent (#237) for a call at Agent
   * approves it recommended approving. Null while it waits.
   */
  decidedBy: "owner" | "agent" | null
  /** The phone they approved it on with a knock, by its name where it is kept. */
  knockedOn: { name: string | null } | null
  outcome: string | null
  outcomeIsError: boolean
  /** Its run ended with nothing recorded: it may have run. */
  interrupted: boolean
  decisions: Array<{ value: PermissionDecision; label: string }>
  /** Set once an allowed request left an OAuth server needing connecting. */
  connect: ConnectLinks | null
  /**
   * A proposed MCP server or API endpoint whose address is private: the page
   * offers "Allow private addresses", off, so it is public-only unless the
   * owner ticks it (decidePermission's `allowPrivate`).
   */
  offersPrivateAddresses: boolean
  /**
   * A new server that sends a secret PCP does not hold yet: the owner types
   * its value in on PCP's page, so that is the only place to agree. `exists`
   * when a secret by that name has been added since, which is then used.
   */
  secretToEnter: {
    name: string
    exists: boolean
    /** It may be left empty (a client without a secret). */
    optional: boolean
    /** Set when it is an OAuth client's secret: the client's ID. */
    clientId: string | null
    /** Set when it is the password for this user name (basic authentication). */
    login: string | null
    /**
     * A secret the browser types (request_secret): "totp" when it is the
     * seed of one-time codes, and the sites it is typed at, which the owner
     * can change before saving.
     */
    kind?: "text" | "totp"
    origins?: string[]
    /** request_secret: the login name it goes with, which the owner can change. */
    username?: string | null
    /**
     * The value the assistant asked PCP to make (request_secret, or a
     * proposal's `generate`), which the page starts from.
     */
    generate?: PasswordRecipe | null
    /**
     * What the page offers to make when the assistant asked for nothing;
     * null where PCP makes none (an OAuth client's secret, which the
     * provider issues; one-time codes, from the site's seed).
     */
    defaultRecipe: PasswordRecipe | null
    /** A private key a JWT is signed with: several lines, never sent. */
    privateKey?: boolean
  } | null
  /**
   * update_secret_sites: the secret's sites now and each change asked for,
   * with lookalikes flagged, for the owner to tick; `basis` goes back with
   * the answer (decidePermission's `sites`). Null for other requests and
   * once answered.
   */
  secretSites: SecretSitesShown | null
  /**
   * edit_secret, rotate_secret, change_secret_scope, delete_secret: the
   * secret before and after, what uses it and, for a scope, each change to
   * tick (decidePermission's `sites`). Null for other requests and once
   * answered.
   */
  secretChange: SecretChangeShown | null
  /**
   * request_secret or rotate_secret with `value_from` (#174): where the
   * value comes from and whether that kept result is still there. Never the
   * value. Null for other requests and once answered.
   */
  valueFrom: SecretValueFromShown | null
  /**
   * A proposal that names one of the owner's secrets outside its scope
   * (secret-scope.ts): "also allows <secret> for <consumer>", ticked; the
   * yes needs each ticked (decidePermission's `alsoAllow`) and adds it.
   * Empty for other requests and once answered.
   */
  alsoAllows: AlsoAllow[]
  /**
   * script_use: the hosts the script asked to reach beyond its site's own
   * domain, one box each, ticked to start; the yes sends the ones left
   * ticked (decidePermission's `sites.keep`). Empty for other requests and
   * once answered.
   */
  scriptReach: string[]
  /**
   * A new or changed server's levels and tiers the assistant proposed
   * (proposed-access.ts), for the page to show filled in and editable
   * beside the approval; null when it proposed none, or when answered.
   */
  proposedAccess: ProposedAccessShown | null
  /**
   * A server's limits the assistant proposed (lib/core/gate/proposals.ts),
   * filled in and editable beside the approval; null when none, or answered.
   */
  proposedLimits: LimitsShown | null
  /**
   * Settings the assistant proposed (#264, settings-changes.ts), filled in
   * and editable beside the approval; null for other requests and once
   * answered.
   */
  settingsChange: SettingsChangeShown | null
  /**
   * The access to PCP the owner may give a service beside their yes
   * (services/pcp-access.ts), or that is all the request asks; null for
   * other requests and once answered.
   */
  pcpAccess: PcpAccessOffer | null
}

type Row = PermissionRequest & {
  server: OpenServer | null
  token: {
    name: string
    revokedAt: Date | null
    expiresAt: Date | null
    manageEndpoints: boolean
  }
}

const ROW_INCLUDE = {
  server: true,
  token: {
    select: {
      ...TOKEN_NAME_SELECT,
      revokedAt: true,
      expiresAt: true,
      manageEndpoints: true,
    },
  },
} as const

function aad(id: string): string {
  return `permission_request:${id}`
}

/**
 * An answer in words, or a refusal of what the request is in (gone,
 * decided, not this kind), through the one mapping
 * (lib/core/tools/outcome.ts).
 */
function text(value: string, isError = false): CallToolResult {
  return isError ? familyError(value, "state") : textAnswer(value)
}

export function permissionUrl(publicUrl: string, id: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/permissions/${encodeURIComponent(id)}`
}

/**
 * One call to an upstream tool, its answer shaped for the assistant
 * (answers.ts): only `fields` when given, base64 text at `decode` decoded,
 * the parts at `keep`, files and texts too long to read kept as results and
 * shown as handles, and never more than it should read. When shaping had to leave something
 * out, the whole answer is kept for the token that asked and the assistant
 * is told how to read it (lib/core/tool-results.ts). An OAuth server that is
 * not connected (or whose sign-in expired) answers with the link to connect
 * it instead of an error.
 */
export async function runCall(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  {
    publicUrl,
    tokenId,
    fields,
    decode,
    keep,
    ownerAllowed = false,
    client,
    executor = defaultExecutor,
    deadline = callDeadline(),
    handles,
    folderPass,
    opener = resultOpener(ctx, tokenId, folderPass ? { pass: folderPass } : {}),
    tracked = passOnlyTracker(opener),
    restore = [],
  }: {
    publicUrl: string
    /** The token the call is made for: the one that may read a kept answer. */
    tokenId: string
    /** The session making it, for what it may have to ask the owner. */
    client?: SessionClient
    /**
     * The store folders and kept files the owner allowed once for this
     * call, as its request named them (#238).
     */
    folderPass?: FolderPass
    /**
     * The opener its handles are put in with, which says where what it
     * opened came from: what the call keeps carries that on (#238).
     */
    opener?: TrackedOpener
    /** The owner allowed this very call, its arguments shown to them. */
    ownerAllowed?: boolean
    /**
     * Kept results whose [kept: <id>] placeholders the owner allowed PCP to
     * put back in this call (#208): opened through `tracked`, so the answer
     * is scrubbed of each pass-only value as for a handle.
     */
    restore?: string[]
    /**
     * What watches the pass-only results the call is handed (#158), for a
     * caller that shapes the same answer again (a call the owner allowed,
     * whose value a program's identical call is handed: programAnswer).
     */
    tracked?: PassOnlyTracker
    /**
     * Where to note the handles the answer made (path and id), for a call
     * the owner allowed to name them later: from the shaping itself, never
     * read back out of the answer's text, which the upstream wrote.
     */
    handles?: Array<{ path: string; id: string }>
    executor?: PermissionExecutor
    /**
     * The latest the call may still go, under pacing: by default the budget
     * of a call straight from a request (execute, the owner's answer).
     */
    deadline?: number
  } & AnswerShape,
): Promise<CallToolResult> {
  if (needsConnecting(server)) {
    return connectResult(server, publicUrl)
  }

  // A pass-only kept result handed to the tool is taken back out of what
  // the call shows (#158), after keep has made its handles from the answer
  // as it came (`tracked`).

  try {
    const kept = resultKeepers(ctx, tokenId, opener.origins)
    const keepers = { text: tracked.keeper(kept.text)!, bytes: kept.bytes }
    const context = { serverId: server.id, toolName }
    // The values the owner allowed back in, opened here (result-handles.ts),
    // never shown to the assistant (#208).
    const sent =
      restore.length > 0 && tracked.open
        ? await restoreKeptPlaceholders(args, tracked.open, restore)
        : args
    const answer = await executor.callTool(ctx, server, toolName, sent, {
      publicUrl,
      tokenId,
      keep: keepers.text,
      keepBytes: keepers.bytes,
      open: tracked.open,
      deadline,
      ...(folderPass ? { folderPass } : {}),
      ...(ownerAllowed ? { ownerAllowed } : {}),
    })
    // A service that signs in, signed out: its sign-in link instead of the
    // bare error (services/signin.ts), its status read the same way. What
    // the service said goes with it only when nothing of the answer is to
    // be shaped (a part kept as a handle, or picked).
    const signin = await signinOffer(ctx, server, toolName, answer, {
      publicUrl,
      quote: !fields?.length && !decode?.length && !keep?.length,
      call: (target, tool, callArgs) =>
        executor.callTool(ctx, target, tool, callArgs, {
          publicUrl,
          deadline,
        }),
    })

    if (signin) {
      return tracked.scrub(signin)
    }

    const {
      shown,
      whole,
      handles: made,
    } = await shapeAnswerKeeping(
      answer,
      { fields, decode, keep },
      {
        text: (input) => keepers.text({ ...input, ...context }),
        bytes: (input) => keepers.bytes({ ...input, ...context }),
      },
      { wholeMax: resourceLimits().textChars, links: true },
    )
    handles?.push(...made)

    return await keepWholeAnswer(
      { raw: answer, shown: tracked.scrub(shown), whole },
      keepers.text,
      context,
    )
  } catch (thrown) {
    const error = tracked.scrubError(thrown)

    // A site the owner just saw: a site is asked about only for the address
    // in the call's arguments, so when they allowed the call, they allowed
    // it for this tab. Not when the arguments held a kept result: the owner
    // saw its name, not the address in it, so the site is asked about;
    // nor a kept value put back (#208).
    if (
      ownerAllowed &&
      isOwnerNeeded(error) &&
      error.ask.kind === "browse" &&
      collectHandleIds(args).length === 0 &&
      restore.length === 0
    ) {
      const { tabId, url, exit } = error.ask.input

      return (executor.browse ?? performNavigate)(
        {
          ctx,
          tokenId,
          publicUrl,
          serverId: server.id,
          deadline,
          exits: browserExitsFor(ctx, tokenId, publicUrl),
        },
        { tabId, url, ...(exit ? { exit } : {}) },
        { allowedByOwner: true },
      )
    }

    const owner = await ownerFirst(error, {
      ctx,
      tokenId,
      publicUrl,
      server,
      client,
    })

    if (owner) {
      return owner
    }

    throw error
  }
}

/**
 * A result with `note` in front of its own text, never after it: an answer
 * that ends with a link keeps it last (linkLastText), and a client that
 * reads only the first part reads the note too.
 */
export function withLeadNote(
  result: CallToolResult,
  note: string,
): CallToolResult {
  const [first, ...rest] = result.content

  return first?.type === "text"
    ? {
        ...result,
        content: [{ ...first, text: `${note}\n\n${first.text}` }, ...rest],
      }
    : { ...result, content: [{ type: "text", text: note }, ...result.content] }
}

/**
 * What the owner has to do before a call that failed this way can run, as
 * the result that hands them the link; null for any other failure.
 */
async function ownerFirst(
  error: unknown,
  { server, ...scope }: PermissionScope & { server: OpenServer },
): Promise<CallToolResult | null> {
  // The browser needs the owner first: a site to allow, or a tab handed
  // over. Asked like any other request.
  if (isOwnerNeeded(error)) {
    const asked = await withPermission(scope, error.ask)

    return error.note ? withLeadNote(asked, error.note) : asked
  }

  if (
    isPcpError(error) &&
    error.code === "unauthorized" &&
    (server.authType === "oauth" || server.authType === "google")
  ) {
    return connectResult(server, scope.publicUrl)
  }

  return null
}

/** What one call of a program run by run_code came to. */
export type CodeCallOutcome =
  | {
      ok: true
      value: unknown
      /** Said beside the value: an old argument name the call used. */
      notes?: string[]
    }
  | {
      ok: false
      error: string
      /** PCP refused it before anything was sent. */
      refused?: boolean
      /**
       * It failed on its way (the server could not be reached, or did not
       * answer in time), so it may have gone through.
       */
      transit?: boolean
      /** The tool itself answered with this error. */
      reported?: true
      /**
       * "paced": its turn under pacing was too far off; nothing was sent.
       * Otherwise the tool error's own code, when it gave one ("timeout",
       * "browser_busy", …).
       */
      code?: string
      /** When trying again may go through, where the code says so. */
      retryAfterMs?: number
    }
  /** The owner has to act first: the result with their link. */
  | { owner: CallToolResult }

/**
 * One call a program makes (lib/core/code/run.ts), through the same
 * upstream path as runCall, with the answer handed to the program as a
 * value (answers.ts answerValue) rather than shaped for an assistant to
 * read. An OAuth server to connect, or a browser site to allow, comes back
 * as `owner`: the run stops there and the assistant hands over the link.
 * What PCP refused, and what the tool answered as an error, are errors the
 * program sees.
 */
export async function runCodeCall(
  ctx: VaultContext,
  server: OpenServer,
  toolName: string,
  args: Record<string, unknown>,
  {
    publicUrl,
    tokenId,
    fields,
    decode,
    keep,
    max,
    secrets,
    run,
    client,
    executor = defaultExecutor,
    folderPass,
  }: {
    publicUrl: string
    tokenId: string
    /** The session making it, for what it may have to ask the owner. */
    client?: SessionClient
    /** The store folders and kept files the owner allowed (#238). */
    folderPass?: FolderPass
    /** The most characters of JSON the program is handed. */
    max: number
    /** A wrapper's call: where the owner allowed its secrets to go. */
    secrets?: SecretGrant
    /**
     * The run the call is made for, handed on to the upstream call: its id,
     * a signal that aborts when the run itself is over, and where a
     * wrapper's tool says the run it started.
     */
    run?: CallRun
    executor?: PermissionExecutor
  } & AnswerShape,
): Promise<CodeCallOutcome> {
  if (needsConnecting(server)) {
    return { owner: connectResult(server, publicUrl) }
  }

  // As in runCall: the value of a pass-only handle the call was given is
  // out of what the program sees, after keep made its handles (#158).
  const opener = resultOpener(
    ctx,
    tokenId,
    folderPass ? { pass: folderPass } : {},
  )
  const tracked = passOnlyTracker(opener)

  try {
    const kept = resultKeepers(ctx, tokenId, opener.origins)
    const keepers = { text: tracked.keeper(kept.text)!, bytes: kept.bytes }
    const context = { serverId: server.id, toolName }
    const answer = await executor.callTool(ctx, server, toolName, args, {
      publicUrl,
      tokenId,
      keep: keepers.text,
      keepBytes: keepers.bytes,
      open: tracked.open,
      ...(folderPass ? { folderPass } : {}),
      ...(secrets ? { secrets } : {}),
      ...(run
        ? {
            runId: run.runId,
            signal: run.signal,
            deadline: run.deadline,
            ...(run.onRun ? { onRun: run.onRun } : {}),
            ...(run.pace ? { pace: run.pace } : {}),
          }
        : {}),
    })

    // What the program sees shows the token's pass-only values as
    // [kept: <id>], after keep made its handles (#158).
    return await maskedOutcome(
      ctx,
      tokenId,
      tracked,
      await answerValue(
        answer,
        { fields, decode, keep },
        {
          text: (input) => keepers.text({ ...input, ...context }),
          bytes: (input) => keepers.bytes({ ...input, ...context }),
        },
        { max },
      ),
    )
  } catch (thrown) {
    const error = tracked.scrubError(thrown)
    const owner = await ownerFirst(error, {
      ctx,
      tokenId,
      publicUrl,
      server,
      client,
    })

    if (owner) {
      return { owner }
    }

    if (isPcpError(error)) {
      return {
        ok: false,
        error: await maskKeptText(ctx, tokenId, error.message),
        ...(isTransitFailure(error) ? { transit: true } : {}),
      }
    }

    throw await maskKeptError(ctx, tokenId, error)
  }
}

/**
 * A program's outcome with the values the call was handed and the token's
 * pass-only values masked (#158).
 */
async function maskedOutcome<T extends CodeCallOutcome>(
  ctx: VaultContext,
  tokenId: string,
  tracked: PassOnlyTracker | null,
  outcome: T,
): Promise<T> {
  if ("owner" in outcome) {
    return tracked
      ? { ...outcome, owner: tracked.scrub(outcome.owner) }
      : outcome
  }

  return outcome.ok
    ? {
        ...outcome,
        value: await maskKeptJson(
          ctx,
          tokenId,
          tracked ? tracked.scrubValue(outcome.value) : outcome.value,
        ),
      }
    : {
        ...outcome,
        error: await maskKeptText(
          ctx,
          tokenId,
          tracked ? tracked.scrubText(outcome.error) : outcome.error,
        ),
      }
}

/**
 * Whether a call failed on its way to the server or back (it could not be
 * reached, or did not answer in time): upstream.ts says so as "upstream".
 * Such a call may have gone through; a refusal before sending has not.
 */
export function isTransitFailure(error: unknown): boolean {
  return isPcpError(error) && error.code === "upstream"
}

function describeAsk(ask: PermissionAsk): {
  target: string
  args: Record<string, unknown>
} {
  switch (ask.kind) {
    case "call":
      // The same call asking for other fields, or to decode or keep other
      // paths, is another request.
      return {
        target: `${ask.server.id}/${ask.tool.name}${ask.fields ? `\n${canonicalJson(ask.fields)}` : ""}${ask.decode ? `\ndecode ${canonicalJson(ask.decode)}` : ""}${ask.keep ? `\nkeep ${canonicalJson(ask.keep)}` : ""}${ask.restoreKept ? "\nrestore kept" : ""}${ask.group ? `\ngroups ${ask.group.groups.map((group) => group.id).join(",")}` : ""}${ask.group?.perValue ? "\nper value" : ""}${ask.folder ? `\nfolders ${ask.folder.places.map((place) => `${place.storeId}:${place.folder}:${place.result ?? ""}`).join(",")}` : ""}`,
        args: ask.args,
      }
    case "register":
      return {
        target: ask.input.url,
        args: ask.input as Record<string, unknown>,
      }
    case "memory_share":
      return {
        target: `memory:${ask.input.memoryId ?? ask.input.path}`,
        args: ask.input as Record<string, unknown>,
      }
    case "memory_change":
      return {
        target: `memory:${ask.input.memoryId}`,
        args: ask.input as Record<string, unknown>,
      }
    case "skill_change":
      return {
        target: `skill:${ask.input.skillId ?? ask.input.after?.name ?? ""}`,
        args: ask.input as Record<string, unknown>,
      }
    case "access":
      return { target: "access", args: ask.input }
    case "endpoint_change":
      return {
        target: `endpoint:${ask.input.serverId}`,
        args: ask.input as Record<string, unknown>,
      }
    case "wrapper_change":
      return {
        target: `wrapper:${ask.input.serverId ?? ask.input.name}`,
        args: ask.input as Record<string, unknown>,
      }
    case "repo_change":
      return {
        target: `repo:${ask.input.repoItemId}`,
        args: ask.input as Record<string, unknown>,
      }
    case "repo_share":
      return {
        target: `repo_share:${ask.input.repoId}\n${ask.input.item.kind}:${ask.input.item.id}`,
        args: ask.input as Record<string, unknown>,
      }
    case "repo_link":
      return {
        target: `repo_link:${ask.input.action}\n${ask.input.action === "link" ? `${ask.input.coords.owner}/${ask.input.coords.name}` : ask.input.repoId}`,
        args: ask.input as Record<string, unknown>,
      }
    case "note_change":
      return {
        target: `note:${ask.input.target}:${ask.input.id}`,
        args: ask.input as Record<string, unknown>,
      }
    case "service_change":
      return {
        target: isServiceUpdate(ask.input)
          ? `service_update:${ask.input.serviceId}\n${ask.input.to}`
          : isServiceSettings(ask.input)
            ? `service_settings:${ask.input.serviceId}`
            : isServiceAccess(ask.input)
              ? `service_access:${ask.input.serviceId}`
              : isServicePublic(ask.input)
                ? `service_public:${ask.input.serviceId}`
                : isServiceAuto(ask.input)
                  ? `service_automatic:${ask.input.serviceId}`
                  : `service:${ask.input.host.id}\n${ask.input.name}`,
        args: ask.input as Record<string, unknown>,
      }
    case "fetch":
      return {
        target: `fetch:${ask.input.method} ${ask.input.url}`,
        args: ask.input as Record<string, unknown>,
      }
    case "browse":
      return {
        target: `browse:${ask.input.tabId ?? "new"} ${ask.input.url}`,
        args: ask.input as Record<string, unknown>,
      }
    case "browser_handover":
      return {
        target: `handover:${ask.input.tabId}`,
        args: ask.input as Record<string, unknown>,
      }
    case "secret_use":
      return {
        target: `secret_use:${ask.input.secretName}\n${ask.input.origin}\n${ask.input.tabId}`,
        args: ask.input as Record<string, unknown>,
      }
    case "secret_request":
      return {
        target: `secret_request:${ask.input.name}${ask.input.valueFrom ? `\n${ask.input.valueFrom.id}` : ""}`,
        args: ask.input as Record<string, unknown>,
      }
    case "secret_sites_change":
      return {
        target: `secret_sites:${ask.input.secretName}`,
        args: ask.input as Record<string, unknown>,
      }
    case "secret_change":
      return {
        // The secret as it was: asked again once it changed, a new request.
        target: `secret_change:${ask.input.action}:${ask.input.secretId}:${ask.input.basis}\n${JSON.stringify([ask.input.edit ?? null, ask.input.generate ?? null, ask.input.scope ?? null])}${ask.input.valueFrom ? `\n${ask.input.valueFrom.id}` : ""}`,
        args: ask.input as Record<string, unknown>,
      }
    case "script_use":
      return {
        target: `script_use:${ask.input.site}\n${ask.input.tabId}\n${scriptDigest(ask.input.script)}\n${[...(ask.input.reach ?? [])].sort().join(",")}`,
        args: ask.input as Record<string, unknown>,
      }
    case "tab_pace":
      return {
        target: `tab_pace:${ask.input.tabId}\n${JSON.stringify(ask.input.pace)}`,
        args: ask.input as Record<string, unknown>,
      }
    case "limits_change":
      return {
        target: `limits:${ask.input.serverId}\n${JSON.stringify(ask.input.proposed)}`,
        args: ask.input as Record<string, unknown>,
      }
    case "sign_in_change":
      return {
        // The sign-in as it was: asked again once it changed, a new request.
        target: `sign_in:${ask.input.serverId}:${ask.input.basis}\n${JSON.stringify(ask.input.after)}`,
        args: ask.input as Record<string, unknown>,
      }
    case "server_change": {
      const { action, serverId, basis, shown: _, ...change } = ask.input

      return {
        // The server as it was: asked again once it changed, a new request.
        target: `server_${action}:${serverId}:${basis}\n${JSON.stringify(change)}`,
        args: ask.input as Record<string, unknown>,
      }
    }
    case "settings_change":
      return {
        // The settings as they were: asked again once they changed, a new request.
        target: `settings:${ask.input.basis}\n${JSON.stringify(ask.input.changes.map((change) => [change.key, change.after]))}`,
        args: ask.input as Record<string, unknown>,
      }
    case "tool_groups_change":
      return {
        target: `tool_groups:${ask.input.serverId}\n${ask.input.tool}`,
        args: ask.input as Record<string, unknown>,
      }
    case "token_group_change":
      return {
        target: `token_group:${JSON.stringify([ask.input.group, ask.input.add, ask.input.remove])}`,
        args: ask.input as Record<string, unknown>,
      }
    case "token_change":
      return {
        // The token as it was: asked again once it changed, a new request.
        target: `token_${ask.input.action}:${ask.input.tokenId}\n${JSON.stringify([ask.input.tokenName, ask.input.name])}`,
        args: ask.input as Record<string, unknown>,
      }
    case "pcp_update":
      return {
        target: `pcp_update:${ask.input.to}`,
        args: ask.input as Record<string, unknown>,
      }
    case "met_sites_clear":
      return {
        target: `met_sites_clear:${ask.input.tokens}`,
        args: ask.input as Record<string, unknown>,
      }
    case "knock_trust":
      return { target: "knock_trust", args: ask.input }
    case "run":
      // The whole run is its identity: the program, its language and entry,
      // the declaration and what of it asks.
      return {
        target: `run:${ask.input.entry}:${ask.input.language}`,
        args: ask.input as Record<string, unknown>,
      }
    case "exit_use":
      return {
        target: `exit_use:${ask.input.exitId}\n${ask.input.via} ${ask.input.fetch ? `${ask.input.fetch.method} ${ask.input.fetch.url}` : (ask.input.browse?.url ?? "")}`,
        args: ask.input as Record<string, unknown>,
      }
  }
}

function isMemoryKind(kind: string): kind is MemoryAsk["kind"] {
  return kind === "memory_share" || kind === "memory_change"
}

function toolNameOf(ask: PermissionAsk): string {
  switch (ask.kind) {
    case "call":
      return ask.tool.name
    case "register":
      return "register_server"
    case "service_change":
      // An image update is asked by the service's own tool.
      return isServiceUpdate(ask.input)
        ? "update"
        : changesService(ask.input)
          ? "change_service"
          : "register_server"
    case "repo_link":
      return `${ask.input.action}_repository`
    case "access":
      return "propose_tool_access"
    case "endpoint_change":
      return "update_endpoint"
    case "wrapper_change":
      return ask.input.action === "detach"
        ? "update_wrapper"
        : `${ask.input.action}_wrapper`
    case "note_change":
      return ask.input.via
    case "fetch":
      return "web_fetch"
    case "browse":
      return ask.input.toolName
    case "browser_handover":
      return "hand_over"
    case "secret_use":
      return "type"
    case "secret_request":
      return "request_secret"
    case "secret_sites_change":
      return "update_secret_sites"
    case "secret_change":
      return ask.input.via
    case "exit_use":
      return ask.input.via === "web_fetch" ? "web_fetch" : "tabs"
    case "script_use":
      return "evaluate"
    case "tab_pace":
      return "tabs"
    case "limits_change":
      return "propose_server_limits"
    case "sign_in_change":
      return "change_sign_in"
    case "server_change":
      return ask.input.action === "remove" ? "remove_server" : "change_server"
    case "settings_change":
      return "propose_settings_change"
    case "tool_groups_change":
      return "propose_tool_groups"
    case "token_group_change":
      return "propose_token_group"
    case "token_change":
      return `${ask.input.action}_token`
    case "pcp_update":
      return "update_pcp"
    case "met_sites_clear":
      return "clear_sites"
    case "knock_trust":
      return "knock"
    case "run":
      return ask.input.entry
    // A skill is changed through the memory tool, as a memory is.
    case "skill_change":
    default:
      return "memory"
  }
}

function sealGroupAsk(
  ctx: VaultContext,
  id: string,
  group: GroupAsk,
): Uint8Array<ArrayBuffer> {
  return asBytes(
    encryptString(ctx.dek, JSON.stringify(group), `${aad(id)}:group`),
  )
}

/** What a request keeps of the session that asked it, beside its asker. */
type AskerDetails = { app?: string; since?: string; helper?: AskingHelper }

/**
 * The app and the first sight of the session asking: a handle says when it
 * was made, a conversation is as old as its earliest request or as PCP
 * remembers it.
 */
async function askerDetails(
  scope: PermissionScope,
  askedBy: Asker,
): Promise<AskerDetails | null> {
  const { client } = scope

  if (!client || !askedBy) {
    return null
  }

  let since = client.session?.since

  if (!since && conversationId(client.sessionKey)) {
    const earliest = await db().permissionRequest.findFirst({
      where: { tokenId: scope.tokenId, askedBy },
      orderBy: { createdAt: "asc" },
    })
    const kept = earliest && readAsker(scope.ctx, earliest)?.since

    since = new Date(
      Math.min(
        sessionStartedAt(client.sessionKey),
        kept?.getTime() ?? earliest?.createdAt.getTime() ?? Infinity,
      ),
    )
  }

  const helper = helperOf(client)

  return {
    ...(client.name ? { app: client.name } : {}),
    ...(helper ? { helper } : {}),
    ...(since ? { since: since.toISOString() } : {}),
  }
}

function readAsker(
  ctx: VaultContext,
  row: Pick<PermissionRequest, "id" | "askedBy" | "askerCiphertext">,
): AskerShown | null {
  const code = askerCode(row.askedBy)

  if (!code) {
    return null
  }

  const details = row.askerCiphertext
    ? (JSON.parse(
        decryptString(
          ctx.dek,
          Buffer.from(row.askerCiphertext),
          `${aad(row.id)}:asker`,
        ),
      ) as AskerDetails)
    : {}

  return {
    code,
    app: details.app ? visible(details.app, { oneLine: true }) : null,
    since: details.since ? new Date(details.since) : null,
    helper: details.helper ?? null,
  }
}

/**
 * A call's answers with "Allow for this session" after "Allow for", where
 * that is offered and PCP knows the one session that asked.
 */
function withSessionAnswer(
  row: Pick<PermissionRequest, "askedBy">,
  decisions: Array<{ value: PermissionDecision; label: string }>,
): Array<{ value: PermissionDecision; label: string }> {
  return isOneSession(row.askedBy)
    ? decisions.flatMap((decision) =>
        decision.value === "allow_for"
          ? [
              decision,
              {
                value: "allow_session" as const,
                label: "Allow for this session",
              },
            ]
          : [decision],
      )
    : decisions
}

function sealFolderAsk(
  ctx: VaultContext,
  id: string,
  folder: FolderAsk,
): Uint8Array<ArrayBuffer> {
  return asBytes(
    encryptString(ctx.dek, JSON.stringify(folder), `${aad(id)}:folder`),
  )
}

/**
 * Who each email a call or a run sends or drafts goes from (mail/sender.ts):
 * one for a call, one for each call a run asks about. Null when none has a
 * sender PCP could tell.
 */
async function sendersOf(
  { ctx, publicUrl }: PermissionScope,
  ask: PermissionAsk,
): Promise<Array<MailSender | null> | null> {
  if (ask.kind === "call") {
    const { server, tool, args } = ask

    if (!hasSender(server, tool.name)) {
      return null
    }

    const sender = await findSender(ctx, server, tool.name, args.identity, {
      publicUrl,
    })

    return sender && [sender]
  }

  if (ask.kind !== "run") {
    return null
  }

  const senders = await Promise.all(
    ask.input.asked.map(async (entry) => {
      const server = await senderServer(ctx, entry)

      return server
        ? findSender(ctx, server, entry.tool, entry.args?.identity, {
            publicUrl,
          })
        : null
    }),
  )

  return senders.some(Boolean) ? senders : null
}

/** The mail account of a run's declared call that writes an email, or null. */
async function senderServer(
  ctx: VaultContext,
  entry: RunAsk["asked"][number],
): Promise<OpenServer | null> {
  if (entry.tool !== "send_email" && entry.tool !== "create_draft") {
    return null
  }

  const row = await db().mcpServer.findFirst({
    where: { id: entry.serverId, vaultId: ctx.vaultId },
  })
  const server = row && openServer(ctx, row)

  return hasSender(server, entry.tool) ? server : null
}

function sealSenders(
  ctx: VaultContext,
  id: string,
  senders: Array<MailSender | null>,
): Uint8Array<ArrayBuffer> {
  return asBytes(
    encryptString(ctx.dek, JSON.stringify(senders), `${aad(id)}:senders`),
  )
}

function readSenders(
  ctx: VaultContext,
  row: Pick<PermissionRequest, "id" | "sendersCiphertext">,
): Array<MailSender | null> {
  return row.sendersCiphertext
    ? (JSON.parse(
        decryptString(
          ctx.dek,
          Buffer.from(row.sendersCiphertext),
          `${aad(row.id)}:senders`,
        ),
      ) as Array<MailSender | null>)
    : []
}

/** Who the emails of a run's declared calls go from, a line for each. */
async function runSenderLines(
  ctx: VaultContext,
  row: Row,
  ask: RunAsk,
): Promise<string[]> {
  const senders = readSenders(ctx, row)
  const lines = await Promise.all(
    ask.asked.map(async (entry, index) => {
      const server = await senderServer(ctx, entry)

      if (!server) {
        return []
      }

      const sender = senders[index]
      // A JMAP account sends as the identity the program names, if it does.
      const free = server.kind === "jmap" && entry.args?.identity === undefined

      return [
        `${entryName({ server: entry.slug, tool: entry.tool })} goes from: ${sender ? senderText(sender) : SENDER_UNKNOWN}${free ? "; the program may name another of the account's identities" : ""}`,
      ]
    }),
  )

  return lines.flat()
}

function sealWhy(
  ctx: VaultContext,
  id: string,
  why: string,
): Uint8Array<ArrayBuffer> {
  return asBytes(encryptString(ctx.dek, why, `${aad(id)}:why`))
}

/** What the assistant said the request is for (ask-why.ts), or null. */
function readWhy(
  ctx: VaultContext,
  row: Pick<PermissionRequest, "id" | "whyCiphertext">,
): string | null {
  return row.whyCiphertext
    ? visible(
        decryptString(
          ctx.dek,
          Buffer.from(row.whyCiphertext),
          `${aad(row.id)}:why`,
        ),
        { oneLine: true },
      )
    : null
}

/** The store folders a call's request asks because of (#238), or null. */
export function readFolderAsk(
  ctx: VaultContext,
  row: Pick<PermissionRequest, "id" | "folderCiphertext">,
): FolderAsk | null {
  return row.folderCiphertext
    ? (JSON.parse(
        decryptString(
          ctx.dek,
          Buffer.from(row.folderCiphertext),
          `${aad(row.id)}:folder`,
        ),
      ) as FolderAsk)
    : null
}

/**
 * The answers to a call that asks because of store folders (#238): Allow
 * once, or for those folders (never the tool): Always allow, Block; never
 * "Allow for".
 */
function folderDecisions(ask: FolderAsk): Array<{
  value: PermissionDecision
  label: string
}> {
  const names = folderAskName(ask)

  return decisionsFor("call").flatMap((decision) =>
    decision.value === "allow_for"
      ? []
      : decision.value === "always"
        ? [{ ...decision, label: `Always allow ${names}` }]
        : decision.value === "block"
          ? [{ ...decision, label: `Block ${names}` }]
          : [decision],
  )
}

/** The groups a call's request asks because of (#232), or null. */
export function readGroupAsk(
  ctx: VaultContext,
  row: Pick<PermissionRequest, "id" | "groupCiphertext">,
): GroupAsk | null {
  return row.groupCiphertext
    ? (JSON.parse(
        decryptString(
          ctx.dek,
          Buffer.from(row.groupCiphertext),
          `${aad(row.id)}:group`,
        ),
      ) as GroupAsk)
    : null
}

/**
 * The token's own level for each group a request asked because of, as the
 * owner answered: a group removed since is skipped.
 */
async function writeGroupAsk(
  ctx: VaultContext,
  tokenId: string,
  group: GroupAsk,
  access: ToolAccess,
): Promise<void> {
  for (const entry of group.groups) {
    try {
      await writeGroupLevel(ctx, tokenId, entry.id, access)
    } catch (error) {
      if (!isPcpError(error)) {
        throw error
      }
    }
  }
}

/** The names of a request's groups, as its buttons and lines say them. */
function groupNames(group: GroupAsk): string {
  return group.groups.map((entry) => entry.name).join(", ")
}

/**
 * Whether a per-value ask (GroupAsk `perValue`) may be answered for its
 * value alone, as the tool's groups stand now; null for any other request.
 */
async function valueAnswerOf(
  ctx: VaultContext,
  row: Pick<Row, "serverId" | "toolName">,
  group: GroupAsk | null,
): Promise<{ offer: boolean; full: boolean } | null> {
  const values = group ? askValues(group) : []

  if (!group?.perValue || values.length === 0 || !row.serverId) {
    return null
  }

  return valueAnswer(
    await readGrouping(ctx, row.serverId, row.toolName),
    group.perValue.groupingId,
    values.map((value) => value.canonical),
  )
}

/** One value as a line names it: its label and id, or its id. */
function valueShown(value: { canonical: string; label: string | null }) {
  return value.label ? `${value.label} (${value.canonical})` : value.canonical
}

/** Several things in a sentence: "a", "a and b", "a, b and c". */
function listed(items: string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

/**
 * The name a per-value answer's buttons give the values: each by its
 * name while that is short, else how many there are (the lines above
 * the buttons name every one).
 */
function valueName(group: GroupAsk): string {
  const values = askValues(group)
  const names = listed(values.map((value) => value.label ?? value.canonical))

  if (values.length > 1) {
    return names.length > 60 ? `these ${values.length}` : names
  }

  const name = names || "this value"

  return name.length > 60 ? `${name.slice(0, 59)}…` : name
}

/**
 * The answers to a call that asks because of its groups: no "Allow for".
 * One that asks about a value of a per-value grouping keeps the tool's
 * answers, after the two for the value alone where `value` offers them.
 */
function groupDecisions(
  group: GroupAsk,
  value: { offer: boolean } | null,
): Array<{
  value: PermissionDecision
  label: string
}> {
  if (group.perValue) {
    return [
      ...(value?.offer
        ? [
            {
              value: "always_value" as const,
              label: `Always allow for ${valueName(group)}`,
            },
            {
              value: "block_value" as const,
              label: `Block ${valueName(group)}`,
            },
          ]
        : []),
      ...decisionsFor("call"),
    ]
  }

  const names = groupNames(group)

  return decisionsFor("call").flatMap((decision) =>
    group.unreadable || group.mixed
      ? decision.value === "allow_once" || decision.value === "decline"
        ? [decision]
        : []
      : decision.value === "allow_for"
        ? []
        : decision.value === "always"
          ? [{ ...decision, label: `Always allow for ${names}` }]
          : decision.value === "block"
            ? [{ ...decision, label: `Block ${names}` }]
            : [decision],
  )
}

/** A request's arguments as stored, for the AI agent's review (#237). */
export async function readArgsOf(
  ctx: VaultContext,
  id: string,
): Promise<unknown> {
  const row = await db().permissionRequest.findFirst({
    where: { id, vaultId: ctx.vaultId },
  })

  return row ? readArgs(ctx, row) : {}
}

function readArgs(ctx: VaultContext, row: PermissionRequest) {
  return openArgs(ctx.dek, Buffer.from(row.argsCiphertext), aad(row.id))
}

function readResult(ctx: VaultContext, row: PermissionRequest): string | null {
  return readOutcome(ctx, row)?.text ?? null
}

/** Whether its run ended with no outcome stored (endInterruptedRuns). */
function isInterrupted(row: PermissionRequest): boolean {
  return row.status === "failed" && row.resultCiphertext === null
}

/**
 * A request's stored outcome: its text and, for a call the owner allowed,
 * the handles its answer made. Those are sealed with the text under their
 * own label (`:result_handles`), so only PCP's own record of them reads as
 * handles; a text under `:result` has none, whatever it says.
 */
function readOutcome(
  ctx: VaultContext,
  row: PermissionRequest,
): { text: string; handles: Array<{ path: string; id: string }> } | null {
  if (!row.resultCiphertext) {
    return isInterrupted(row)
      ? { text: INTERRUPTED_OUTCOME, handles: [] }
      : null
  }

  const sealed = Buffer.from(row.resultCiphertext)

  try {
    return {
      text: decryptString(ctx.dek, sealed, `${aad(row.id)}:result`),
      handles: [],
    }
  } catch {
    const opened = JSON.parse(
      decryptString(ctx.dek, sealed, `${aad(row.id)}:result_handles`),
    ) as { text: string; handles: Array<{ path: string; id: string }> }

    return { text: opened.text, handles: opened.handles }
  }
}

type LoadedRow = Prisma.PermissionRequestGetPayload<{
  include: typeof ROW_INCLUDE
}>

/** A row as loaded, its token's name opened (token-names.ts). */
function named(ctx: VaultContext, row: LoadedRow): Row {
  const { token, server, ...rest } = row
  return {
    ...rest,
    // The tool's name opens here, so every reader of a request has it.
    toolName: openRequestTool(ctx, row),
    server: server ? openServer(ctx, server) : null,
    token: {
      name: tokenName(ctx, token),
      revokedAt: token.revokedAt,
      expiresAt: token.expiresAt,
      manageEndpoints: token.manageEndpoints,
    },
  }
}

async function loadRow(
  ctx: VaultContext,
  where: {
    id: string
    vaultId: string
    tokenId?: string
  },
): Promise<Row | null> {
  const row = await db().permissionRequest.findFirst({
    where,
    include: ROW_INCLUDE,
  })
  return row ? named(ctx, row) : null
}

function toolLabel(row: Pick<Row, "server" | "toolName">): string {
  return `${row.server?.slug ?? "(removed server)"}/${row.toolName}`
}

/** What the owner is shown: read from the row, the catalogue and the args. */
/**
 * What the owner reads about a new server's OAuth: the first line is the
 * authentication, the rest where the sign-in goes and what to set up with
 * the provider. An endpoint's addresses come from someone else's schema, so
 * they are shown before anyone signs in there.
 */
function registerOAuthLines(input: RegisterArgs, publicUrl: string): string[] {
  const oauth = input.endpoint?.preview.oauth
  const scope = input.oauthScope ?? oauth?.scope ?? null
  const plainHttp = plainHttpSignInWarning({
    url: input.url,
    tokenUrl: oauth?.tokenUrl,
  })
  const client = input.oauthClientId
    ? input.newSecretName
      ? ` with your client "${input.oauthClientId}"; enter its client secret here when you agree (leave it empty for a client without one)`
      : ` with your client "${input.oauthClientId}" and the secret "${input.secretName ?? "?"}"`
    : ""

  return [
    `Authentication: OAuth${client}; you sign in when you connect it${scope ? ` (scope ${scope})` : ""}`,
    ...(plainHttp ? [plainHttp] : []),
    ...(oauth
      ? [
          `Sign-in at: ${oauth.authorizationUrl}`,
          `Tokens from: ${oauth.tokenUrl}${input.oauthClientId ? "; your client secret goes there" : ""}`,
        ]
      : []),
    ...(input.oauthClientId
      ? [`Redirect URI your client needs: ${oauthRedirectUrl(publicUrl)}`]
      : input.mail || input.calendar
        ? [
            `Sign-in: PCP finds where the ${input.mail ? "mail" : "calendar"} server signs you in when you connect it, and registers itself there if the server allows it; otherwise its page asks you for an OAuth client`,
          ]
        : input.endpoint
          ? [
              "Client: none given. When you connect it, PCP registers itself with the provider if the provider allows that; otherwise its page asks you for an OAuth client",
            ]
          : []),
  ]
}

/**
 * For a register request still open: a line for each secret the owner
 * already holds that it would send, naming what already uses it.
 */
/** Signed requests' other secrets a request names, by id: their names. */
export function signingSecrets(input: RegisterArgs): Array<[string, string]> {
  const signing = input.signing

  if (!signing) {
    return []
  }

  return [
    [signing.keyIdSecretId, signing.keyIdSecretName],
    [signing.tokenSecretId, signing.tokenSecretName],
    [signing.tokenSecretSecretId, signing.tokenSecretSecretName],
  ]
    .filter((pair): pair is [string, string] => Boolean(pair[0]))
    .map(([id, name]) => [id, name ?? "?"])
}

/**
 * What signed requests are, for the owner: the scheme, each secret by name
 * and what it is for, and a recipe in full.
 */
function signingLines(input: RegisterArgs): string[] {
  const signing = input.signing

  if (!signing) {
    return []
  }

  const secret = input.newSecretName
    ? `a new secret, saved as "${input.newSecretName}", which you enter here when you agree`
    : `your secret "${input.secretName ?? "?"}"`
  const tokenWords =
    signing.config.scheme === "aws-sigv4" ? "session token" : "token"

  return [
    `Authentication: signed requests, with ${schemeWords(signing.config)}`,
    ...(signing.keyIdSecretName
      ? [`Key id: your secret "${signing.keyIdSecretName}"`]
      : []),
    ...jwtValueLines(signing.jwtValues ?? {}),
    `Signed with: ${secret} (never sent itself)`,
    ...(signing.tokenSecretName
      ? [`The ${tokenWords}: your secret "${signing.tokenSecretName}"`]
      : []),
    ...(signing.tokenSecretSecretName
      ? [`The token secret: your secret "${signing.tokenSecretSecretName}"`]
      : []),
    ...(signing.config.scheme === "recipe"
      ? [
          `The recipe, which says what PCP signs and sends in which header (shared by every server of its definition):\n${signingText(signing.config)}`,
        ]
      : []),
    ...(signing.config.scheme === "jwt" &&
    signing.config.jwt.preset === "custom"
      ? [
          `How the JWT is made (shared by every server of its definition):\n${signingText(signing.config)}`,
        ]
      : []),
  ]
}

async function reusedSecretLines(
  ctx: VaultContext,
  row: Row,
  input: RegisterArgs,
): Promise<string[]> {
  if (row.status !== "pending") {
    return []
  }

  const named = new Map<string, string>()

  if (input.authSecretId) {
    named.set(input.authSecretId, input.secretName ?? "?")
  }

  if (input.oauthClientSecretId) {
    named.set(input.oauthClientSecretId, input.secretName ?? "?")
  }

  for (const extra of input.authExtraHeaders ?? []) {
    named.set(extra.secretId, extra.secretName)
  }

  for (const [id, name] of signingSecrets(input)) {
    named.set(id, name)
  }

  if (named.size === 0) {
    return []
  }

  const uses = await secretUses(ctx, [...named.keys()])

  return [...named]
    .filter(([id]) => uses.has(id))
    .map(([id, name]) => {
      const by = uses.get(id)!.uses.map((use) => use.name)

      return by.length > 0
        ? `Reuses your secret "${name}", already used by ${namesInWords(by)}: you do not enter it again`
        : `Reuses your secret "${name}", not used by anything yet: you do not enter it again`
    })
}

async function summarizeRow(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
): Promise<{
  title: string
  lines: string[]
  warning: string | null
  full?: ShownText[] | null
  files?: RequestFile[]
  kept?: RequestFile[]
  memory?: MemoryShown
  skill?: SkillShown
  wrapper?: WrapperShown
  repo?: RepoShown
  toolGroups?: ToolGroupsShown
  tokenGroup?: TokenGroupShown
  ownerOnly?: string[]
}> {
  const args = readArgs(ctx, row)
  const asker = `Asked by the token "${row.token.name}"`

  if (isMemoryKind(row.kind)) {
    const asked = describeMemoryAsk({
      kind: row.kind,
      input: args,
    } as MemoryAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "skill_change") {
    const asked = describeSkillAsk({
      kind: "skill_change",
      input: args as SkillChangeAsk,
    })

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "endpoint_change") {
    const { shown } = args as EndpointChangeAsk

    return { ...shown, lines: [...shown.lines, asker] }
  }

  if (row.kind === "wrapper_change") {
    const { shown } = args as WrapperChangeAsk

    return {
      title: shown.title,
      lines: [...shown.lines, asker],
      warning: shown.warning,
      wrapper: shown,
    }
  }

  if (row.kind === "repo_change") {
    const input = args as RepoChangeAsk
    const asked = describeRepoAsk(input)

    return { ...asked, lines: [...asked.lines, asker], repo: input.shown }
  }

  if (row.kind === "repo_share") {
    const { shown } = args as RepoShareAsk

    return {
      title: shown.title,
      lines: [...shown.lines, ...shown.ownerOnly, asker],
      warning: shown.warning,
      ownerOnly: shown.ownerOnly,
    }
  }

  if (row.kind === "repo_link") {
    const { shown } = args as RepoLinkAsk

    return { ...shown, lines: [...shown.lines, asker] }
  }

  if (row.kind === "note_change") {
    const { shown } = args as NoteChangeAsk

    return { ...shown, lines: [...shown.lines, asker] }
  }

  if (row.kind === "service_change") {
    const asked = isServiceUpdate(args)
      ? describeServiceUpdate(args)
      : isServiceSettings(args) ||
          isServiceAccess(args) ||
          isServicePublic(args) ||
          isServiceAuto(args)
        ? args.shown
        : describeServiceAsk(args as ServiceChangeAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "browse") {
    const asked = describeBrowseAsk(args as BrowseAsk, {
      privateAllowed: await privateAllowedFor(ctx, row.tokenId),
    })

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "browser_handover") {
    const asked = describeHandoverAsk(args as HandoverAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "secret_use") {
    const ask = args as SecretUseAsk
    const secret = await resolveSecretRef(ctx, ask.secretName, BROWSER_TYPE)
    const asked = describeSecretUseAsk(ask, {
      bound: secret ? await isBoundOrigin(ctx, secret.id, ask.origin) : false,
    })

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "script_use") {
    const asked = describeScriptUseAsk(args as ScriptUseAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "tab_pace") {
    const asked = describeTabPaceAsk(args as TabPaceAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "limits_change") {
    const asked = describeLimitsAsk(args as LimitsChangeAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "settings_change") {
    const asked = describeSettingsAsk(args as SettingsChangeAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "sign_in_change") {
    const asked = await describeSignInChangeAsk(
      ctx,
      args as SignInChangeAsk,
      row.status === "pending",
    )

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "server_change") {
    const asked = await describeServerChangeAsk(
      ctx,
      args as ServerChangeAsk,
      row.status === "pending",
    )

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "token_group_change") {
    const asked = await describeTokenGroupAsk(
      ctx,
      args as TokenGroupChangeAsk,
      row.status === "pending",
    )

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "token_change") {
    const asked = await describeTokenChangeAsk(
      ctx,
      args as TokenChangeAsk,
      row.status === "pending",
    )

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "tool_groups_change") {
    const shown = await showToolGroupsChange(ctx, args as ToolGroupsChangeAsk)

    return {
      title: shown.title,
      lines: [...shown.lines, asker],
      warning: null,
      toolGroups: shown,
    }
  }

  if (row.kind === "met_sites_clear") {
    const asked = await describeMetSitesAsk(ctx, args as MetSitesAsk, row)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "knock_trust") {
    // Nobody asks but the phone it names.
    return describeKnockTrust(row.token.name)
  }

  if (row.kind === "pcp_update") {
    const asked = describePcpUpdateAsk(args as PcpUpdateAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "run") {
    const asked = describeRunAsk(args as RunAsk)

    return {
      ...asked,
      lines: [
        ...asked.lines,
        ...(await runSenderLines(ctx, row, args as RunAsk)),
        asker,
      ],
    }
  }

  if (row.kind === "secret_request") {
    const asked = describeSecretRequestAsk(args as SecretRequestAsk)

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "secret_change") {
    const ask = args as SecretChangeAsk
    const asked = describeSecretChangeAsk(
      ask,
      row.status === "pending" ? await showSecretChange(ctx, ask) : undefined,
    )

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "secret_sites_change") {
    const ask = args as SecretSitesChangeAsk
    const asked = describeSecretSitesChangeAsk(
      ask,
      await showSecretSitesChange(ctx, ask),
    )

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "fetch") {
    const fetchArgs = args as FetchArgs
    const exit = fetchArgs.exit
      ? await findExitLabel(ctx, fetchArgs.exit)
      : undefined
    const asked = describeFetchAsk(fetchArgs, {
      privateAllowed: await privateAllowedFor(ctx, row.tokenId),
      ...(exit ? { exitLabel: exit } : {}),
    })

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "exit_use") {
    const asked = describeExitUseAsk(args as ExitUseAsk, {
      privateAllowed: await privateAllowedFor(ctx, row.tokenId),
    })

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "access") {
    const { levels, tiers = [], rules = [], phone } = args as AccessAsk["input"]
    const servers = await db().mcpServer.findMany({
      where: {
        vaultId: ctx.vaultId,
        id: {
          in: [
            ...new Set([
              ...levels.map((level) => level.serverId),
              ...tiers.flatMap((entry) =>
                entry.serverId ? [entry.serverId] : [],
              ),
              ...rules.map((rule) => rule.serverId),
            ]),
          ],
        },
      },
      select: SERVER_NAME_SELECT,
    })
    const asked = describeAccessAsk(
      levels,
      openServers(ctx, servers),
      tiers,
      rules,
      phone
        ? {
            name: visible(phone.name, { oneLine: true }),
            live: !isOpen(row) || (await phoneIsLive(ctx, phone)),
          }
        : null,
    )

    return { ...asked, lines: [...asked.lines, asker] }
  }

  if (row.kind === "register") {
    const input = args as RegisterArgs
    const oauthLines =
      input.authType === "oauth" ? registerOAuthLines(input, publicUrl) : []
    const extras = input.authExtraHeaders ?? []
    // A credential in several parts: every secret, and the header it goes in.
    const andExtras = extras
      .map(
        (extra) =>
          `, and ${input.newSecretName ? "your secret " : ""}"${extra.secretName}" in the ${extra.headerName} header`,
      )
      .join("")
    const secrets = [
      input.secretName ?? "?",
      ...extras.map((e) => e.secretName),
    ]
      .map((name) => `"${name}"`)
      .join(" and ")
    const login = input.authUsername ?? "?"
    const mailAuth = Boolean(input.mail || input.calendar)
    const auth =
      input.authType === "basic" && input.newSecretName
        ? mailAuth
          ? `Authentication: user name and password; the password is saved as a new secret "${input.newSecretName}", and you enter it here when you agree`
          : `Authentication: sends a new secret, saved as "${input.newSecretName}", as the password for ${login} (HTTP Basic); you enter its value here when you agree`
        : input.authType === "basic"
          ? mailAuth
            ? `Authentication: user name and your secret "${input.secretName ?? "?"}" as the password`
            : `Authentication: sends your secret "${input.secretName ?? "?"}" as the password for ${login} (HTTP Basic)`
          : input.authType === "header" && mailAuth
            ? input.newSecretName
              ? `Authentication: a bearer token, saved as a new secret "${input.newSecretName}"; you enter it here when you agree`
              : `Authentication: your secret "${input.secretName ?? "?"}" as a bearer token`
            : input.authType === "header" && input.newSecretName
              ? `Authentication: sends a new secret, saved as "${input.newSecretName}", in the ${input.authHeaderName || "Authorization"} header${andExtras}; you enter its value here when you agree`
              : input.authType === "header"
                ? `Authentication: sends your secret "${input.secretName ?? "?"}" in the ${input.authHeaderName || "Authorization"} header${andExtras}`
                : input.authType === "oauth"
                  ? oauthLines[0]!
                  : input.authType === "signed"
                    ? signingLines(input)[0]!
                    : "Authentication: none"
    // A secret the owner already holds is sent as it is: they are told what
    // already uses it. So is the assistant, when its token may manage
    // endpoints (list_secrets tells it as much); otherwise it is the
    // owner's to read.
    const reused = await reusedSecretLines(ctx, row, input)
    const reusedHidden = row.token.manageEndpoints ? [] : reused
    const where = input.mail
      ? "this mail server"
      : input.calendar
        ? "this calendar server"
        : "this address"
    // Another server of a definition: what it shares, and that its levels
    // start afresh.
    const bound = input.definition
    const boundLines = bound
      ? [
          `Another server of ${bound.name}, beside ${bound.instances.join(", ") || "(none)"}: it shares their description${input.endpoint ? ", schema, edits" : ""} and tool descriptions, so a change to those changes every one of them`,
          askFirstLine(Boolean(input.proposedAccess)),
        ]
      : []
    // The owner's words once they agree: shown whole.
    const noteLines = input.note
      ? [
          `Your note on it, which every assistant that sees it reads as yours:\n${input.note}`,
        ]
      : []
    const warning =
      input.authType === "basic"
        ? `PCP will send the user name ${login} and the secret "${input.secretName ?? "?"}" to ${where} with every call. Only add it if you trust the address.`
        : input.authType === "header"
          ? `PCP will send the ${extras.length > 0 ? "secrets" : "secret"} ${secrets} to ${where} with every call. Only add it if you trust the address.`
          : input.authType === "oauth" &&
              (input.endpoint || input.mail || input.calendar)
            ? `PCP will send your OAuth token for this account to ${where} with every call. Only add it if you trust the address${input.endpoint ? " and the sign-in addresses" : ""}.`
            : input.authType === "signed" &&
                input.signing?.config.scheme === "jwt"
              ? `PCP will sign in to ${where} as you, with a token it makes with your private key; the key itself is never sent. Only add it if you trust the address${"exchange" in input.signing.config.jwt ? " and the one the token comes from" : ""}.`
              : input.authType === "signed" && input.signing
                ? `PCP will sign every call to ${where} with your secrets and send what the ${input.signing.config.scheme === "recipe" ? "recipe" : "scheme"} places there, your key id "${input.signing.keyIdSecretName}" among it. Only add it if you trust the address.`
                : null

    if (input.mail) {
      const { protocol, smtpUrl, readOnly, mailFrom, checked, privateAddress } =
        input.mail
      const jmap = protocol === "jmap"
      const flagged = privateAddress
        ? `${privateAddress} ${onOwnNetwork("If you agree, PCP signs in there from your own network.")}`
        : null

      return {
        title: `Add the mail account ${input.name}?`,
        lines: [
          jmap
            ? "Protocol: JMAP"
            : smtpUrl
              ? "Protocol: IMAP, sending through SMTP"
              : "Protocol: IMAP (it cannot send: no SMTP server was named)",
          jmap ? `Session URL: ${input.url}` : `IMAP server: ${input.url}`,
          ...(jmap && input.url.startsWith("http:")
            ? [
                "Not encrypted: the session URL starts with http://, so your sign-in travels unprotected across your network. Only agree if you trust every device on it.",
              ]
            : []),
          ...(smtpUrl ? [`SMTP server: ${smtpUrl}`] : []),
          ...(checked ? [`Checked: ${checked}`] : []),
          ...(flagged ? [flagged] : []),
          ...(input.authType === "basic" ? [`User name: ${login}`] : []),
          auth,
          ...reused,
          ...oauthLines.slice(1),
          readOnly
            ? "Read-only: only the tools that read mail"
            : "Can change things: its tools may send as you where the server allows it, move and flag mail, and delete into the Trash (never for good)",
          ...(mailFrom ? [`From address: ${mailFrom}`] : []),
          ...(input.description ? [`Description: ${input.description}`] : []),
          ...noteLines,
          asker,
        ],
        warning,
        ownerOnly: [...(flagged ? [flagged] : []), ...reusedHidden],
      }
    }

    if (input.calendar) {
      const { readOnly, privateAddress } = input.calendar
      const flagged = privateAddress
        ? `${privateAddress} ${onOwnNetwork("If you agree, PCP signs in there from your own network.")}`
        : null

      return {
        title: `Add the calendar account ${input.name}?`,
        lines: [
          `CalDAV server: ${input.url}`,
          ...(input.url.startsWith("http:")
            ? [
                "Not encrypted: the address starts with http://, so your sign-in travels unprotected across your network. Only agree if you trust every device on it.",
              ]
            : []),
          ...(flagged ? [flagged] : []),
          ...(input.authType === "basic" ? [`User name: ${login}`] : []),
          auth,
          ...reused,
          ...oauthLines.slice(1),
          readOnly
            ? "Read-only: only the tools that read calendars and reminders"
            : "Can change things: its tools may add, change, move and delete events and reminders, and make calendars; they invite nobody",
          ...(input.description ? [`Description: ${input.description}`] : []),
          ...noteLines,
          asker,
        ],
        warning,
        ownerOnly: [...(flagged ? [flagged] : []), ...reusedHidden],
      }
    }

    if (input.endpoint) {
      const { preview, readOnly, specUrl, patches } = input.endpoint
      const edits = patches?.length ?? 0

      return {
        title: `Add the API endpoint ${input.name}?`,
        lines: [
          `Address: ${input.url}`,
          ...(preview.privateAddress
            ? [`${preview.privateAddress} ${onOwnNetwork()}`.trimEnd()]
            : []),
          ...boundLines,
          bound
            ? "Schema: the one they share"
            : specUrl
              ? `Schema: downloaded from ${specUrl}; a later change to it waits for you`
              : "Schema: supplied as text",
          ...(edits > 0
            ? [
                `Edits: ${edits} change${edits === 1 ? "" : "s"} to the schema, applied before the tools are made`,
              ]
            : []),
          `Tools: ${preview.toolCount} from the OpenAPI schema ${bound ? "they share" : "it supplied"} (${preview.methods})`,
          `Operations: ${preview.operations.join(", ")}${preview.more > 0 ? `, and ${preview.more} more` : ""}`,
          ...(preview.skipped ? [`Left out: ${preview.skipped}`] : []),
          readOnly
            ? "Read-only: only GET operations become tools"
            : "Can change things: its tools may create, change and delete at this address",
          auth,
          ...signingLines(input).slice(1),
          ...reused,
          ...oauthLines.slice(1),
          ...(input.description ? [`Description: ${input.description}`] : []),
          ...noteLines,
          asker,
        ],
        warning,
        ownerOnly: reusedHidden,
      }
    }

    const flagged = input.privateAddress
      ? `${input.privateAddress} ${onOwnNetwork("A server an assistant proposes reaches public addresses only: allow private addresses below as you agree, or later on its page.")}`
      : null

    return {
      title: `Add the server ${input.name}?`,
      lines: [
        `Address: ${input.url}`,
        ...(flagged ? [flagged] : []),
        ...boundLines,
        auth,
        ...reused,
        ...oauthLines.slice(1),
        ...(input.description ? [`Description: ${input.description}`] : []),
        ...noteLines,
        asker,
      ],
      warning,
      ownerOnly: [...(flagged ? [flagged] : []), ...reusedHidden],
    }
  }

  const tool = row.serverId
    ? await db()
        .mcpTool.findFirst({
          where: toolNameWhere(ctx, row.serverId, row.toolName),
        })
        .then((found) => found && openTool(ctx, found))
    : null
  // The tool's tier (tool-tiers.ts): the owner's choice, a wrapper's calls,
  // or its annotations, where hints left out count as Destructive.
  const destructive =
    tool !== null &&
    row.serverId !== null &&
    (await toolTier(ctx, row.serverId, row.toolName)) === "destructive"

  const about = tool
    ? summarize(tool.descriptionOverride ?? tool.description)
    : ""
  // Standard input sent as base64 is read as the text it is, when it is.
  const stdin =
    row.server?.kind === "ssh" && row.toolName === RUN_COMMAND
      ? stdinAsText(args)
      : null
  const files = await requestFiles(ctx, row.tokenId, args)
  // Kept values to put back (#208): what each is, never the value.
  const kept = row.restoreKept
    ? await requestKeptValues(ctx, row.tokenId, placeholdersIn(args).kept)
    : []
  // A report about PCP to send or discard: the whole text, and where to.
  const report =
    row.server?.kind === "support"
      ? await supportCallShown(
          ctx,
          row.tokenId,
          row.toolName,
          args,
          row.status === "pending",
        )
      : null
  // Who an email goes from: the arguments name an identity's id at most.
  const sends = hasSender(row.server, row.toolName)
  const [sender] = readSenders(ctx, row)
  // One from before PCP noted it, answered by now, says nothing of it.
  const senderUnknown = sends && !sender && row.status === "pending"
  const groupAsk = readGroupAsk(ctx, row)
  const shownGroups = [
    ...(report?.ownerOnly ?? []),
    ...groupLines(groupAsk, await valueAnswerOf(ctx, row, groupAsk)),
    // The folders it reaches or files it hands on that ask (#238): the
    // owner's to read, never the assistant's (which folders have levels).
    ...folderAskLines(readFolderAsk(ctx, row)),
  ]

  return {
    title: row.restoreKept
      ? `Allow ${toolLabel(row)} with your kept values put back?`
      : `Allow ${toolLabel(row)}?`,
    lines: [
      ...(row.server && row.server.kind !== "wrapper"
        ? [`Server: ${row.server.name} (${row.server.url})`]
        : []),
      ...(about ? [`What it does: ${about}`] : []),
      ...(row.server?.kind === "wrapper"
        ? await wrapperCallLines(ctx, row.server, tool?.operation ?? null)
        : []),
      ...(row.restoreKept ? restoreKeptLines(kept) : []),
      ...shownGroups,
      asker,
      ...(sends && sender
        ? [`From: ${senderText(sender)}`]
        : senderUnknown
          ? [`From: ${SENDER_UNKNOWN}`]
          : []),
      // The report itself says more than its id and version.
      ...previewArgs(
        report ? { ...args, report: undefined, version: undefined } : args,
      ),
    ],
    // What the groups are is the owner's to read; an assistant is told only
    // that the level depends on the arguments (#232).
    ownerOnly: shownGroups,
    files,
    kept,
    warning:
      report?.warning ??
      (destructive
        ? "This is a Destructive tool: it can change or delete things for good."
        : senderUnknown
          ? "PCP could not tell which address this email goes from. If you allow it, the account's own choice is used."
          : null),
    full:
      report?.full ??
      argsInFull(
        args,
        stdin === null
          ? []
          : [{ label: "stdin_base64, decoded as text", text: visible(stdin) }],
        // A call that carries files shows its arguments as they are under
        // the chips, so the owner can see where each one goes.
        { always: files.length > 0 },
      ),
  }
}

/** A request's summary as an assistant may read it: never the owner-only lines. */
function assistantSummary(view: PermissionView): string {
  return summaryText({
    ...view,
    lines: view.lines.filter((line) => !view.ownerOnly.includes(line)),
  })
}

/** What a call that asks because of its groups says of them (#232). */
function groupLines(
  group: GroupAsk | null,
  value: { offer: boolean; full: boolean } | null = null,
): string[] {
  if (!group) {
    return []
  }

  const pointers = group.arguments ?? [group.argument]
  const names = pointers.map((pointer) => pointer.split("/").at(-1) || "value")
  const argument = names.length === 1 ? names[0]! : listed(names)
  const values = askValues(group)
  const several = values.length > 1
  const shown = listed(values.map(valueShown))
  // "The to is bob", or "Among the to and cc, bob is" / "bob and eve are".
  const among = (rest: string) =>
    several || pointers.length > 1
      ? `Among the ${argument}, ${shown} ${several ? "are" : "is"} ${rest}`
      : `The ${argument} is ${shown}, ${rest}`

  if (group.unreadable || values.length === 0) {
    return [
      `The ${argument} could not be read for grouping (a kept or secret value, a value that is not text or a number, more than ${MAX_GROUP_CALL_VALUES} values, or a program that failed), so the strictest level of this tool's groups applies. Allow once answers for this call only.`,
    ]
  }

  if (group.perValue) {
    const answers = several
      ? `Always allow for ${valueName(group)} and Block ${valueName(group)} answer for each of these ${values.length} values alone (a group for each), for this token, from now on; the other answers are for the tool.`
      : `Always allow for ${valueName(group)} and Block ${valueName(group)} answer for this ${pointers.length > 1 ? "value" : argument} alone, for this token, from now on; the other answers are for the tool.`

    return [
      several || pointers.length > 1
        ? among(
            "in no group of this tool yet, so the tool's own level asks you.",
          )
        : `The ${argument} is ${shown}, which no group of this tool decides yet, so the tool's own level asks you.`,
      value?.offer
        ? answers
        : value?.full
          ? `This tool already keeps ${MAX_VALUE_GROUPS_PER_GROUPING} groups made one per value, the most it keeps, or would with these, so this answer cannot make them: remove some on the server's page, or answer for the tool.`
          : `This tool's groups changed since the assistant asked, so only answers for the tool are offered.`,
    ]
  }

  const count = group.groups.length
  const inGroups = among(
    `in the ${count === 1 ? "group" : "groups"} ${groupNames(group)}, which ${count === 1 ? "asks" : "ask"} you first.`,
  )

  if (group.mixed) {
    return [
      inGroups,
      `${listed((group.undecided ?? []).map(valueShown))} ${(group.undecided ?? []).length === 1 ? "is" : "are"} in no group, so the tool's own level asks you too. Allow once answers for this call only.`,
    ]
  }

  return [
    `${inGroups} Always allow and Block apply to ${count === 1 ? "that group" : "those groups"}, not to the tool.`,
  ]
}

/**
 * The answers to a call with kept values to put back (#208): this one
 * call, or not; never for a while, always or a level for the tool.
 */
function restoreKeptDecisions(): Array<{
  value: PermissionDecision
  label: string
}> {
  return decisionsFor("call").flatMap((decision) =>
    decision.value === "allow_once"
      ? [{ ...decision, label: "Put them back and run it once" }]
      : decision.value === "decline"
        ? [decision]
        : [],
  )
}

/**
 * What a call with kept values to put back says (#208): what PCP does with
 * them on a yes, and that it is this one call. The values themselves are
 * never shown, to the owner or the assistant; the page lists each by id,
 * the tool that kept it, its type and its length (`kept`).
 */
function restoreKeptLines(kept: RequestFile[]): string[] {
  const ids = kept.map((value) => keptText(value.id)).join(", ")

  return [
    `Puts back: ${ids}. The assistant was shown ${kept.length === 1 ? "this placeholder" : "these placeholders"} in place of ${kept.length === 1 ? "a value" : "values"} PCP keeps from it, and its call has ${kept.length === 1 ? "it" : "them"} in its arguments. If you allow it, PCP puts each value back in its place and runs the call once; the assistant never sees the values, and its answer shows them as placeholders again.`,
    ...(kept.some((value) => !value.found)
      ? [
          "A value is no longer kept, so nothing would run: answer Not now, and the assistant can ask again.",
        ]
      : []),
  ]
}

/**
 * What a call to a wrapper's tool does: the program the owner approved runs,
 * and may call these tools. One that would ask is not asked about again in
 * this run: the program calls it as often as it does, with the arguments it
 * works out, up to run_code's limit on calls in one run.
 */
async function wrapperCallLines(
  ctx: VaultContext,
  server: OpenServer,
  operation: string | null,
): Promise<string[]> {
  const { calls, callLevels } = readWrapperOperation(operation)
  const servers = await db().mcpServer.findMany({
    where: {
      vaultId: ctx.vaultId,
      id: { in: [...new Set(calls.map((call) => call.serverId))] },
    },
    select: SERVER_META_SELECT,
  })
  const slugs = new Map(
    servers.map((entry) => [entry.id, serverSlug(ctx, entry)]),
  )

  return [
    `Runs the program you approved for the wrapper ${server.name}, which may call: ${calls.map((call) => `${call.serverId === OWN_SERVER_ID ? `${OWN_SERVER_SLUG}` : (slugs.get(call.serverId) ?? "(removed server)")}/${call.tool}`).join(", ")}`,
    ...(calls.some((call) => call.serverId === OWN_SERVER_ID)
      ? [
          "pcp/… are PCP's own tools: they run only where this token can call them itself (web_search with Search the web on, web_fetch with Read web pages on), at its levels, whatever else you allow here.",
        ]
      : []),
    callLevels === "approved"
      ? `Those calls were approved with the wrapper, so they run in this call whatever the token's own levels for them are, as often as the program makes them (at most ${MAX_CALLS_PER_RUN} calls in all), with whatever arguments it works out.`
      : `Allowing this call lets those calls run in it, as the token's levels allow. Any of them that would ask you first is not asked about again in this run: the program may call it as often as it does (at most ${MAX_CALLS_PER_RUN} calls in all), with whatever arguments it works out.`,
  ]
}

async function toView(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
): Promise<PermissionView> {
  const {
    memory = null,
    skill = null,
    wrapper = null,
    toolGroups = null,
    tokenGroup = null,
    repo = null,
    full = null,
    files = [],
    kept = [],
    ownerOnly = [],
    ...summary
  } = await summarizeRow(ctx, row, publicUrl)
  const kind = row.kind as PermissionKind
  const status =
    row.status === "pending" && !isOpen(row)
      ? "expired"
      : (row.status as PermissionStatus)
  const finished = status === "executed" || status === "failed"
  const proposal = proposedAccessOf(ctx, row)
  const limitsProposal = proposedLimitsOf(ctx, row)

  return {
    id: row.id,
    kind,
    status,
    tokenId: row.tokenId,
    tokenName: row.token.name,
    askedBy: row.askedBy,
    asker: readAsker(ctx, row),
    serverId: row.serverId,
    serverName: row.server?.name ?? null,
    serverKind: row.server?.kind ?? null,
    tool: row.toolName,
    ...summary,
    // Whatever made the lines, nothing in them hides from the owner.
    title: visible(summary.title),
    why: readWhy(ctx, row),
    lines: [
      ...summary.lines,
      ...(proposal ? [proposedAccessLine(proposal, row.token.name)] : []),
    ].map((line) => visible(line)),
    ownerOnly: ownerOnly.map((line) => visible(line)),
    full,
    files,
    keptValues: kept,
    memory,
    skill,
    wrapper,
    toolGroups,
    tokenGroup,
    repo,
    run:
      kind === "run" && status === "pending"
        ? runShown(readArgs(ctx, row) as RunAsk)
        : null,
    browserTabId: browserTabOf(ctx, row),
    shareHref:
      kind === "repo_share"
        ? shareReviewHref(readArgs(ctx, row) as RepoShareAsk, row.id)
        : null,
    url: permissionUrl(publicUrl, row.id),
    revision: row.argsHash,
    conflicts:
      status === "pending" ? await conflictsOf(ctx, row, publicUrl) : [],
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt,
    decidedBy: row.decidedAt ? (row.via === "agent" ? "agent" : "owner") : null,
    knockedOn: row.knockedBy
      ? { name: await tokenNameOf(ctx, row.knockedBy) }
      : null,
    outcome: readResult(ctx, row),
    outcomeIsError: row.resultIsError,
    interrupted: isInterrupted(row),
    decisions: row.restoreKept
      ? restoreKeptDecisions()
      : kind === "call" && readFolderAsk(ctx, row)
        ? folderDecisions(readFolderAsk(ctx, row)!)
        : kind === "call" && readGroupAsk(ctx, row)
          ? withSessionAnswer(
              row,
              groupDecisions(
                readGroupAsk(ctx, row)!,
                await valueAnswerOf(ctx, row, readGroupAsk(ctx, row)),
              ),
            )
          : proposalYes(kind, readArgs(ctx, row))
            ? decisionsFor(kind).map((decision) =>
                decision.value === "allow_once"
                  ? {
                      ...decision,
                      label: proposalYes(kind, readArgs(ctx, row))!,
                    }
                  : decision,
              )
            : kind === "secret_use" &&
                (readArgs(ctx, row) as SecretUseAsk).outOfScope
              ? // Outside its scope (#162): this use, or the site for good.
                decisionsFor(kind)
                  .filter((decision) => decision.value !== "allow_for")
                  .map((decision) =>
                    decision.value === "allow_once"
                      ? { ...decision, label: "Once" }
                      : decision.value === "always"
                        ? { ...decision, label: "Always at this site" }
                        : decision,
                  )
              : kind === "server_change" &&
                  (readArgs(ctx, row) as ServerChangeAsk).action === "remove"
                ? decisionsFor(kind).map((decision) =>
                    decision.value === "allow_once"
                      ? { ...decision, label: "Remove it" }
                      : decision,
                  )
                : kind === "token_change" &&
                    (readArgs(ctx, row) as TokenChangeAsk).action === "revoke"
                  ? decisionsFor(kind).map((decision) =>
                      decision.value === "allow_once"
                        ? { ...decision, label: "Revoke it" }
                        : decision,
                    )
                  : kind === "secret_change"
                    ? decisionsFor(kind).map((decision) =>
                        decision.value === "allow_once"
                          ? {
                              ...decision,
                              label:
                                SECRET_CHANGE_YES[
                                  (readArgs(ctx, row) as SecretChangeAsk).action
                                ],
                            }
                          : decision,
                      )
                    : kind === "secret_request" &&
                        (readArgs(ctx, row) as SecretRequestAsk).origins
                          .length === 0
                      ? // No sites, so no uses to choose: it is saved, or not.
                        decisionsFor(kind)
                          .filter(
                            (decision) =>
                              decision.value === "allow_once" ||
                              decision.value === "decline",
                          )
                          .map((decision) =>
                            decision.value === "allow_once"
                              ? { ...decision, label: "Save it" }
                              : decision,
                          )
                      : kind === "call"
                        ? withSessionAnswer(row, decisionsFor(kind))
                        : decisionsFor(kind),
    connect:
      finished && row.server && needsConnecting(row.server)
        ? connectLinks(row.server, publicUrl)
        : null,
    secretToEnter: await secretToEnter(ctx, row),
    secretSites:
      kind === "secret_sites_change" && status === "pending"
        ? await showSecretSitesChange(
            ctx,
            readArgs(ctx, row) as SecretSitesChangeAsk,
          )
        : null,
    secretChange:
      kind === "secret_change" && status === "pending"
        ? await showSecretChange(ctx, readArgs(ctx, row) as SecretChangeAsk)
        : null,
    valueFrom:
      status === "pending" &&
      (kind === "secret_request" || kind === "secret_change")
        ? await shownValueFrom(
            ctx,
            row.tokenId,
            (readArgs(ctx, row) as SecretRequestAsk | SecretChangeAsk)
              .valueFrom,
          )
        : null,
    alsoAllows:
      status !== "pending"
        ? []
        : kind === "repo_change"
          ? await repoChangeAlsoAllows(ctx, readArgs(ctx, row) as RepoChangeAsk)
          : await alsoAllowsOf(ctx, kind, readArgs(ctx, row)),
    scriptReach:
      status === "pending" && kind === "script_use"
        ? ((readArgs(ctx, row) as ScriptUseAsk).reach ?? [])
        : [],
    // Never on a hosted PCP, which reaches public addresses only.
    offersPrivateAddresses:
      kind === "register" &&
      featureOn("privateAddresses") &&
      registersPrivateAddress(readArgs(ctx, row) as RegisterArgs),
    proposedAccess:
      proposal && status === "pending"
        ? proposedAccessShown(proposal, row.token.name)
        : null,
    proposedLimits:
      limitsProposal && status === "pending"
        ? limitsShown(limitsProposal.gateClass, limitsProposal.limits)
        : null,
    settingsChange:
      kind === "settings_change" && status === "pending"
        ? await settingsChangeShown(
            ctx,
            readArgs(ctx, row) as SettingsChangeAsk,
          )
        : null,
    pcpAccess: status === "pending" ? pcpAccessOfferOf(ctx, row) : null,
  }
}

/** A token's name, revoked or not; null once its row is gone. */
async function tokenNameOf(
  ctx: VaultContext,
  id: string,
): Promise<string | null> {
  const token = await db().apiToken.findFirst({
    where: { id, vaultId: ctx.vaultId },
    select: TOKEN_NAME_SELECT,
  })

  return token && tokenName(ctx, token)
}

/** A stored request as it was asked. */
function askOf(ctx: VaultContext, row: Row): PermissionAsk {
  const args = readArgs(ctx, row)

  return (
    row.kind === "call"
      ? {
          kind: "call",
          server: row.server,
          tool: { name: row.toolName },
          args,
          restoreKept: row.restoreKept,
          ...(hasSender(row.server, row.toolName)
            ? { sender: readSenders(ctx, row)[0] ?? null }
            : {}),
        }
      : { kind: row.kind, input: args }
  ) as PermissionAsk
}

/**
 * A waiting request as the owner's phone would be told of it now, for a
 * knock on it (voice/knock.ts); null for one that is over, or whose token is.
 */
export async function readSpokenRequest(
  ctx: VaultContext,
  id: string,
  publicUrl: string,
): Promise<(SpokenRequest & { view: PermissionView }) | null> {
  const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })

  if (!row || !isOpen(row) || !tokenIsLive(row.token)) {
    return null
  }

  const view = await toView(ctx, row, publicUrl)

  return { view, ...(await spokenRequest(ctx, askOf(ctx, row), view)) }
}

/**
 * The token's requests that wait for the owner, told to their phone as when
 * they were asked: PCP restarted during a call, and the phone's list of them
 * went with it. Which session asked is what the request itself keeps.
 */
export async function tellPhoneOfWaiting(
  ctx: VaultContext,
  tokenId: string,
  publicUrl: string,
): Promise<void> {
  const waiting = await db().permissionRequest.findMany({
    where: {
      vaultId: ctx.vaultId,
      tokenId,
      status: "pending",
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: "desc" },
    take: MAX_RESTORED_REQUESTS,
    select: { id: true },
  })

  for (const { id } of waiting.reverse()) {
    const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })
    if (!row || !isOpen(row) || !tokenIsLive(row.token)) continue

    const view = await toView(ctx, row, publicUrl)
    const ask = askOf(ctx, row)
    const details = await approvalDetails(ctx, ask, view)
    const spoken = await spokenRequest(ctx, ask, view)
    const now = await db().permissionRequest.findFirst({
      where: { id, vaultId: ctx.vaultId },
      select: { status: true, expiresAt: true, argsHash: true },
    })
    // Answered or changed meanwhile: that was told by itself.
    if (!now || !isOpen(now) || now.argsHash !== row.argsHash) continue

    noteOwnerAskedFor({
      vaultId: ctx.vaultId,
      tokenId,
      requestId: id,
      label: view.title,
      details,
      ...spoken,
      why: view.why,
      url: view.url,
      expiresAt: view.expiresAt.getTime(),
      asker: view.askedBy,
      helper: view.asker?.helper?.name ?? null,
    })
  }
}

/** A server the owner just turned on, its tools read again as their switch does. */
async function rereadOnceOn(
  ctx: VaultContext,
  server: Parameters<PermissionExecutor["syncTools"]>[1],
  publicUrl: string,
  executor: PermissionExecutor,
): Promise<string> {
  if (!canRereadTools(server)) {
    return ""
  }

  const sync = await executor.syncTools(ctx, server, { publicUrl })

  return sync.status === "ok" ? "Its tools were read again." : sync.message
}

/** The access to PCP a service's request lets the owner give, or null. */
function pcpAccessOfferOf(ctx: VaultContext, row: Row): PcpAccessOffer | null {
  if (row.kind !== "service_change") {
    return null
  }

  const args = readArgs(ctx, row) as unknown

  if (isServiceAccess(args)) {
    return args.give
      ? {
          tokenName: pcpTokenName(args.name.replace(/ service$/, "")),
          variables: args.variables,
          required: true,
        }
      : null
  }

  const asked = args as ServiceChangeAsk
  const variables = changesService(args) ? null : pcpEnv(asked.definition)

  return variables
    ? { tokenName: pcpTokenName(asked.name), variables, required: false }
    : null
}

/**
 * The limits a request carries from the assistant for the owner to edit
 * (lib/core/gate/proposals.ts): a new server's, or a limits_change.
 */
function proposedLimitsOf(
  ctx: VaultContext,
  row: Row,
): { gateClass: GateClass; limits: ServerLimits } | null {
  if (row.kind === "limits_change") {
    const ask = readArgs(ctx, row) as LimitsChangeAsk
    return { gateClass: ask.gateClass, limits: ask.proposed }
  }

  if (row.kind !== "register") {
    return null
  }

  const asked = readArgs(ctx, row) as RegisterArgs
  const gateClass = gateClassOf(
    asked.endpoint
      ? "openapi"
      : asked.mail
        ? asked.mail.protocol
        : asked.calendar
          ? "caldav"
          : "mcp",
  )

  return asked.proposedLimits && gateClass
    ? { gateClass, limits: asked.proposedLimits }
    : null
}

/**
 * What the owner's page adds to a proposal flagged as being at a private
 * address: `self` on a self-hosted PCP; on a hosted one, that it is not
 * offered, so its requests there are refused.
 */
function onOwnNetwork(self = ""): string {
  return featureOn("privateAddresses")
    ? self
    : `${notInEditionMessage("privateAddresses")} PCP will refuse every request there.`
}

/**
 * Whether a proposed MCP server or endpoint was flagged as being at a private
 * address: the only kind of request on which the owner may allow private
 * addresses as they agree. A mail or calendar account has no such rule.
 */
function registersPrivateAddress(asked: RegisterArgs): boolean {
  if (asked.mail || asked.calendar) {
    return false
  }

  return Boolean(
    asked.endpoint
      ? asked.endpoint.preview.privateAddress
      : asked.privateAddress,
  )
}

/**
 * The levels and tiers a request for a new or changed server carries from
 * the assistant (proposed-access.ts), or null.
 */
function proposedAccessOf(ctx: VaultContext, row: Row): ProposedAccess | null {
  if (
    row.kind !== "register" &&
    row.kind !== "wrapper_change" &&
    row.kind !== "service_change"
  ) {
    return null
  }

  return (
    (readArgs(ctx, row) as { proposedAccess?: ProposedAccess | null })
      .proposedAccess ?? null
  )
}

/** The other requests waiting on what this one changes (`conflicts`). */
async function conflictsOf(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
): Promise<PermissionView["conflicts"]> {
  if (!isFoldingKind(row.kind) || !row.targetKey) {
    return []
  }

  const others = await db().permissionRequest.findMany({
    where: {
      ...waitingRequestsWhere(ctx),
      targetKey: row.targetKey,
      id: { not: row.id },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true, token: { select: TOKEN_NAME_SELECT } },
  })

  return others.map((other) => ({
    id: other.id,
    tokenName: tokenName(ctx, other.token),
    url: permissionUrl(publicUrl, other.id),
  }))
}

/** The tab a browser request is about, if it names one. */
function browserTabOf(
  ctx: VaultContext,
  row: PermissionRequest,
): string | null {
  if (
    row.kind !== "browse" &&
    row.kind !== "browser_handover" &&
    row.kind !== "secret_use" &&
    row.kind !== "script_use" &&
    row.kind !== "tab_pace"
  ) {
    return null
  }

  const tabId = (readArgs(ctx, row) as { tabId?: unknown }).tabId
  return typeof tabId === "string" ? tabId : null
}

/**
 * A secret the owner types in, or has PCP make, to agree to a request, if
 * there is one: its name, what it is for (`use`, which says which of the
 * vault's secrets of that name would do, secret-refs.ts), and the value PCP
 * would make (`generate`: the assistant's recipe, or `defaultRecipe` for
 * the use when it asked for none).
 */
type NewSecret = {
  name: string
  optional: boolean
  clientId: string | null
  login: string | null
  use: SecretRefUse
  kind?: "text" | "totp"
  origins?: string[]
  username?: string | null
  generate?: PasswordRecipe | null
  /** Null where PCP makes none: an OAuth client's secret, one-time codes. */
  defaultRecipe: PasswordRecipe | null
  privateKey?: boolean
}

function newSecretOf(
  ctx: VaultContext,
  row: PermissionRequest,
): NewSecret | null {
  if (row.kind === "secret_request") {
    const asked = readArgs(ctx, row) as SecretRequestAsk

    return {
      name: asked.name,
      optional: false,
      clientId: null,
      login: null,
      use: BROWSER_TYPE,
      kind: asked.kind,
      origins: asked.origins,
      username: asked.username ?? null,
      generate: asked.generate ?? null,
      defaultRecipe: asked.kind === "totp" ? null : DEFAULT_PASSWORD_RECIPE,
    }
  }

  if (row.kind === "service_change") {
    const { newSecret, newSecretGenerate } = readArgs(
      ctx,
      row,
    ) as ServiceChangeAsk

    return newSecret
      ? {
          name: newSecret,
          optional: false,
          clientId: null,
          login: null,
          use: { kind: "service_env" },
          generate: newSecretGenerate ?? null,
          defaultRecipe: DEFAULT_TOKEN_RECIPE,
        }
      : null
  }

  if (row.kind === "wrapper_change") {
    const { newSecret } = readArgs(ctx, row) as WrapperChangeAsk

    return newSecret
      ? {
          name: newSecret,
          optional: false,
          clientId: null,
          login: null,
          use: { kind: "wrapper_binding" },
          defaultRecipe: DEFAULT_TOKEN_RECIPE,
        }
      : null
  }

  if (row.kind === "sign_in_change") {
    const secret = signInNewSecret(readArgs(ctx, row) as SignInChangeAsk)

    return secret ? { ...secret, optional: false } : null
  }

  if (row.kind !== "register") {
    return null
  }

  const args = readArgs(ctx, row) as RegisterArgs

  return args.newSecretName
    ? {
        name: args.newSecretName,
        optional: args.newSecretOptional === true,
        clientId:
          args.authType === "oauth" ? (args.oauthClientId ?? null) : null,
        login: args.authType === "basic" ? (args.authUsername ?? null) : null,
        use: registerSecretUse(args),
        generate: args.newSecretGenerate ?? null,
        ...(args.signing?.config.scheme === "jwt" ? { privateKey: true } : {}),
        // An OAuth client's secret, or a signing secret, is the provider's
        // to issue.
        defaultRecipe:
          args.authType === "oauth" || args.authType === "signed"
            ? null
            : args.authType === "basic"
              ? DEFAULT_PASSWORD_RECIPE
              : DEFAULT_TOKEN_RECIPE,
      }
    : null
}

/** The use of a new server's secret, as the request describes the server. */
function registerSecretUse(args: RegisterArgs): SecretRefUse {
  return credentialUse({
    authType: args.authType,
    mail: Boolean(args.mail),
    calendar: Boolean(args.calendar),
  })
}

async function secretToEnter(
  ctx: VaultContext,
  row: PermissionRequest,
): Promise<PermissionView["secretToEnter"]> {
  const secret = newSecretOf(ctx, row)

  if (!secret) {
    return null
  }

  const { use: _use, ...shown } = secret

  return {
    ...shown,
    exists: (await resolveSecretRef(ctx, secret.name, secret.use)) !== null,
  }
}

/** What the assistant is told about a request that is no longer pending. */
function outcomeOf(view: PermissionView): CallToolResult {
  // Before anything that says it did not go through: it may have.
  if (view.interrupted) {
    return text(
      `${view.decidedBy === "agent" ? "The owner's AI agent" : "The owner"} ${isMemoryKind(view.kind) ? "answered" : "allowed"} it. ${INTERRUPTED_OUTCOME}`,
      true,
    )
  }

  // A memory's or proposed levels' outcome says in full what the owner chose
  // and what happened.
  if (
    (isMemoryKind(view.kind) || view.kind === "access") &&
    view.outcome &&
    view.status !== "running"
  ) {
    return text(view.outcome, view.status === "failed")
  }

  // The owner's AI agent allowed it (#237): said so, whatever came of it.
  if (
    view.decidedBy === "agent" &&
    (view.status === "executed" || view.status === "failed")
  ) {
    return text(
      `${AGENT_ALLOWED_LEAD}${view.status === "executed" ? " It ran." : " It did not go through."}\n${view.outcome ?? ""}`,
      view.status === "failed",
    )
  }

  // A call that ran and failed, or reports a failure: its outcome says so.
  if (
    (view.status === "executed" || view.status === "failed") &&
    hasRanLead(view.outcome)
  ) {
    return text(view.outcome!, view.status === "failed")
  }

  // A run's yes runs nothing itself: its outcome says how the run gets it.
  if (view.kind === "run" && view.status === "executed" && view.outcome) {
    return text(view.outcome)
  }

  switch (view.status) {
    case "executed":
      return text(`The owner allowed it and it ran.\n${view.outcome ?? ""}`)
    case "failed":
      return text(
        `The owner allowed it, but it did not go through.\n${view.outcome ?? ""}`,
        true,
      )
    case "declined":
      return text(view.outcome ?? "The owner said no, so nothing ran.")
    case "running":
      return text(stillRunningText(view))
    case "withdrawn":
      return text(
        "You withdrew this request, so the owner was not asked any more and nothing ran.",
      )
    case "closed":
      return text(
        "The tab this was about was closed (or the browser closed) before the owner was done, so there is nothing to go on from. Open the page again if it is still needed.",
        true,
      )
    case "expired":
      return text(
        "This request expired without an answer, so nothing ran. Ask again if it is still wanted.",
      )
    default:
      return text(
        `Still waiting for the owner. They can answer until ${view.expiresAt.toISOString()}. ${nextMessageCheck(`check_permission with id "${view.id}"`)}\n\n${linkLastText(view.url, view.title)}`,
      )
  }
}

/** A request the owner allowed whose run has not finished. */
function stillRunningText(view: PermissionView): string {
  const since = view.decidedAt
    ? `, ${ageText(Date.now() - view.decidedAt.getTime()).replace(/ ago$/, "")} since it was allowed`
    : ""

  return `The owner allowed it; it is still running${since}. This is not its answer yet: call check_permission with id "${view.id}" again right away, it waits for the run to finish.`
}

async function outcomeFromRow(
  ctx: VaultContext,
  id: string,
  publicUrl: string,
): Promise<CallToolResult> {
  const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })

  return row
    ? outcomeOf(await toView(ctx, row, publicUrl))
    : text("There is no permission request with that id.", true)
}

function pendingText(view: PermissionView, detail?: string): string {
  if (view.kind === "access") {
    return `Not done yet: the owner saves tool levels themselves.\n\n${summaryText(view)}${detail ? `\n\n${detail}` : ""}\n\nThe owner opens the link below signed in to PCP. The levels you proposed are filled in there and each change is marked; they can adjust any of them, and nothing changes until they save. ${nextMessageCheck(`check_permission with id "${view.id}"`)} ${backgroundCheck("that check")} It says what they saved (and waits a little if they are still on it). The request stays open until ${view.expiresAt.toISOString()}.\n\n${linkLastText(view.url, view.title)}`
  }

  const typed = view.valueFrom
    ? ` The value is the kept result you named: PCP reads it only when they save, and they never type it; do not ask them for it here.`
    : view.secretToEnter
      ? view.secretToEnter.clientId
        ? ` They type the client secret of their OAuth client in there, if it has one; do not ask them for it here.`
        : view.secretToEnter.login
          ? ` They type the password for ${view.secretToEnter.login} in there, and it is saved as the secret "${view.secretToEnter.name}"; do not ask them for it here.`
          : ` They type the value of the secret "${view.secretToEnter.name}" in there; do not ask them for it here.`
      : ""

  const told = {
    ...view,
    lines: [
      ...view.lines.filter((line) => !view.ownerOnly.includes(line)),
      ...view.files.map(fileLine),
    ],
  }

  return `Not done yet: this needs the owner's permission.\n\n${summaryText(told)}\n\nThe owner answers on the page at the link below, signed in to PCP.${typed} ${nextMessageCheck(`check_permission with id "${view.id}"`)} ${backgroundCheck("that check")} It gives the result (and waits a little if they are still on it). The request stays open until ${view.expiresAt.toISOString()}.\n\n${linkLastText(view.url, view.title)}`
}

/**
 * Asks the owner about a call, a new server or a shared memory. The same
 * request asked again finds the row it already has.
 */
export async function withPermission(
  scope: PermissionScope,
  ask: PermissionAsk,
): Promise<CallToolResult> {
  const { target, args } = describeAsk(ask)
  const argsHash = requestHash(scope.ctx.dek, ask.kind, target, args)
  const now = new Date()
  const askedBy = askerOfClient(scope.client)
  const why = currentWhy()

  // The same call the owner just allowed once, made again (a program run
  // again after it stopped there): answered with what that run did.
  if (ask.kind === "call") {
    const running = await stillRunning(scope, argsHash)

    if (running) {
      return text(runningText(running), true)
    }

    const reused = await reuseExecuted(scope, argsHash, now)

    if (reused) {
      return text(`${reusedNote(reused.ranAt, now)}\n${reused.text}`)
    }
  }

  const key = targetKey(scope.ctx.dek, target)
  // Before the request is looked for: it may take the mail server a moment,
  // in which the same call made twice would become two.
  const senders = await sendersOf(scope, ask)

  // The same request asked again finds the row it already has, so the owner
  // is not asked twice for one thing.
  const existing = await db().permissionRequest.findFirst({
    where: {
      tokenId: scope.tokenId,
      argsHash,
      status: "pending",
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  })

  let id = existing?.id
  let folded = false

  // A change made on top of the token's own waiting request (skills.ts,
  // memories.ts: `fold`), or a note proposed again, replaces that request:
  // the owner is asked once, about everything together, and a page they
  // had open answers only after they read it again (`revision`).
  const foldInto = id ? undefined : await foldTarget(scope, ask, key, now)

  if (foldInto) {
    const { count } = await db().permissionRequest.updateMany({
      where: {
        id: foldInto,
        vaultId: scope.ctx.vaultId,
        tokenId: scope.tokenId,
        kind: ask.kind,
        status: "pending",
        expiresAt: { gt: now },
      },
      data: {
        argsCiphertext: asBytes(sealArgs(scope.ctx.dek, args, aad(foldInto))),
        argsHash,
        targetKey: key,
        // It asks for something else now: words about the version before
        // would not be about this one.
        whyCiphertext: why ? sealWhy(scope.ctx, foldInto, why) : null,
        expiresAt: new Date(now.getTime() + PERMISSION_TTL_MS),
      },
    })

    if (count !== 1) {
      return text(
        `Your open request ${foldInto}, which this change was made on top of, was answered or ended in the meantime, so this change was not added to it and the owner was not asked. Call check_permission with id "${foldInto}" to see how it went, then read the item again and propose the change anew.`,
        true,
      )
    }

    id = foldInto
    folded = true
  }

  if (id) {
    // Another session asked for it before this one: it is no longer one's
    // alone, so neither is told that it is.
    await db().permissionRequest.updateMany({
      where: { id, vaultId: scope.ctx.vaultId, askedBy: { not: askedBy } },
      data: { askedBy: null, askerCiphertext: null },
    })

    // The first words stay, which the owner may have read; asked again with
    // some, a request that had none gets them.
    if (why) {
      await db().permissionRequest.updateMany({
        where: { id, vaultId: scope.ctx.vaultId, whyCiphertext: null },
        data: { whyCiphertext: sealWhy(scope.ctx, id, why) },
      })
    }

    // So does a sender the owner may have read; one PCP could not tell
    // before is filled in.
    if (senders) {
      await db().permissionRequest.updateMany({
        where: {
          id,
          vaultId: scope.ctx.vaultId,
          status: "pending",
          sendersCiphertext: null,
        },
        data: { sendersCiphertext: sealSenders(scope.ctx, id, senders) },
      })
    }
  } else {
    id = newId()
    const details = await askerDetails(scope, askedBy)
    const requestServerId =
      ask.kind === "call"
        ? ask.server.id
        : ask.kind === "endpoint_change" ||
            ask.kind === "browse" ||
            ask.kind === "browser_handover" ||
            ask.kind === "secret_use" ||
            ask.kind === "secret_request" ||
            ask.kind === "secret_sites_change" ||
            ask.kind === "secret_change" ||
            ask.kind === "script_use" ||
            ask.kind === "tab_pace" ||
            ask.kind === "limits_change" ||
            ask.kind === "sign_in_change" ||
            ask.kind === "tool_groups_change"
          ? ask.input.serverId
          : ask.kind === "exit_use"
            ? (ask.input.browse?.serverId ?? null)
            : ask.kind === "note_change" && ask.input.target === "server"
              ? ask.input.id
              : ask.kind === "service_change" && changesService(ask.input)
                ? ask.input.serviceId
                : // A removal's row outlives the server it takes out: a row
                  // that names a server goes with it (a cascade).
                  ask.kind === "server_change" && ask.input.action === "change"
                  ? ask.input.serverId
                  : null
    const requestTool = sealedLevelName(
      scope.ctx,
      "permission_request",
      `${id}:tool`,
      requestServerId ?? "",
      toolNameOf(ask),
    )
    await db().permissionRequest.create({
      data: {
        id,
        vaultId: scope.ctx.vaultId,
        tokenId: scope.tokenId,
        kind: ask.kind,
        serverId: requestServerId,
        toolName: requestTool.key,
        toolSealed: requestTool.sealed,
        fields:
          ask.kind === "call" && ask.fields ? JSON.stringify(ask.fields) : null,
        decode:
          ask.kind === "call" && ask.decode ? JSON.stringify(ask.decode) : null,
        keep: ask.kind === "call" && ask.keep ? JSON.stringify(ask.keep) : null,
        restoreKept: ask.kind === "call" && ask.restoreKept === true,
        ...(ask.kind === "call" && ask.group
          ? { groupCiphertext: sealGroupAsk(scope.ctx, id, ask.group) }
          : {}),
        ...(ask.kind === "call" && ask.folder
          ? { folderCiphertext: sealFolderAsk(scope.ctx, id, ask.folder) }
          : {}),
        ...(senders
          ? { sendersCiphertext: sealSenders(scope.ctx, id, senders) }
          : {}),
        argsCiphertext: asBytes(sealArgs(scope.ctx.dek, args, aad(id))),
        argsHash,
        targetKey: key,
        askedBy,
        ...(why ? { whyCiphertext: sealWhy(scope.ctx, id, why) } : {}),
        ...(details
          ? {
              askerCiphertext: asBytes(
                encryptString(
                  scope.ctx.dek,
                  JSON.stringify(details),
                  `${aad(id)}:asker`,
                ),
              ),
            }
          : {}),
        expiresAt: new Date(now.getTime() + PERMISSION_TTL_MS),
      },
    })
  }

  noteOwnerAsked(id)

  // Closed with the tab it is about, if that closes before the owner answers.
  if (ask.kind === "browser_handover" || ask.kind === "tab_pace") {
    noteHandoverRequest(scope.ctx.vaultId, ask.input.tabId, id)
  }

  // The owner's AI agent reviews every request (#237), once this answer
  // has gone. A call at Agent approves waits a little for it here: if the
  // agent allowed it in that time, the assistant hears how it went at once.
  const decided = await agentReview(scope, id, ask)

  if (decided) {
    return decided
  }

  const row = await loadRow(scope.ctx, { id, vaultId: scope.ctx.vaultId })
  // The assistant hears which tools it named, to check its own patterns;
  // the page shows the owner the same levels in full.
  const detail =
    ask.kind === "access"
      ? listAccessLevels(
          ask.input.levels,
          openServers(
            scope.ctx,
            await db().mcpServer.findMany({
              where: {
                vaultId: scope.ctx.vaultId,
                id: {
                  in: [
                    ...new Set([
                      ...ask.input.levels.map((level) => level.serverId),
                      ...(ask.input.tiers ?? []).flatMap((entry) =>
                        entry.serverId ? [entry.serverId] : [],
                      ),
                      ...(ask.input.rules ?? []).map((rule) => rule.serverId),
                    ]),
                  ],
                },
              },
              select: SERVER_META_SELECT,
            }),
          ),
          ask.input.tiers ?? [],
          ask.input.rules ?? [],
        )
      : undefined

  const view = await toView(scope.ctx, row!, scope.publicUrl)
  const pending = pendingText(view, detail)
  // The owner's phone, in a call, shows the request (voice/link.ts), unless
  // it was answered while this got here.
  if (view.status === "pending") {
    noteOwnerAskedFor({
      vaultId: scope.ctx.vaultId,
      tokenId: scope.tokenId,
      requestId: id,
      label: view.title,
      details: await approvalDetails(scope.ctx, ask, view),
      // From the request as stored, so that a knock on it is held to the same.
      ...(await spokenRequest(scope.ctx, askOf(scope.ctx, row!), view)),
      why: view.why,
      url: view.url,
      expiresAt: view.expiresAt.getTime(),
      asker: view.askedBy,
      helper: view.asker?.helper?.name ?? null,
      // A session on a call may have spoken without its handle: its
      // connection then tells (voice/channel.ts). Nobody's alone has neither.
      connection:
        view.askedBy === askedBy ? askerOf(scope.client?.sessionKey) : null,
    })
  }

  return text(folded ? `${foldedText(id, ask.kind)}\n\n${pending}` : pending)
}

/**
 * Hands the request to the owner's AI agent's review (agent/trigger.ts),
 * if it reviews requests. For a call at Agent approves (its tool's level
 * as the owner set it, no group, nothing put back from kept values) the
 * review starts now and this waits for it up to AGENT_INLINE_WAIT_MS: the
 * request's outcome once the agent allowed it, else null, and the request
 * waits for the owner as with Ask. Never throws.
 */
async function agentReview(
  scope: PermissionScope,
  id: string,
  ask: PermissionAsk,
): Promise<CallToolResult | null> {
  try {
    const { startReview } = await import("./agent/trigger")
    const atAgent =
      ask.kind === "call" &&
      !ask.restoreKept &&
      !ask.group &&
      !ask.folder &&
      effectiveLevel(
        await loadToolAccess(scope.ctx, scope.tokenId),
        ask.server.id,
        ask.tool.name,
      ) === "agent"
    const started = await startReview(scope.ctx, id, {
      publicUrl: scope.publicUrl,
      now: atAgent,
    })

    if (!started) {
      return null
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const finished = await Promise.race([
      started.review.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), AGENT_INLINE_WAIT_MS)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))

    if (!finished) {
      return null
    }

    const row = await loadRow(scope.ctx, { id, vaultId: scope.ctx.vaultId })

    return row && row.via === "agent" && row.status !== "running"
      ? outcomeOf(await toView(scope.ctx, row, scope.publicUrl))
      : null
  } catch (error) {
    console.error("[permissions] handing a request to the AI agent failed", {
      id,
      error: error instanceof Error ? error.message : "unknown",
    })
    return null
  }
}

type CallAsk = Extract<PermissionAsk, { kind: "call" }>

/**
 * A program's call to a tool that asks (run_code's pcp.call): the value of
 * the run the owner allowed once, when this is that same call made again
 * within REUSE_EXECUTED_MS, and otherwise the owner asked, as for execute.
 */
export async function askCodeCall(
  scope: PermissionScope,
  ask: CallAsk,
): Promise<CodeCallOutcome> {
  const { target, args } = describeAsk(ask)
  const now = new Date()
  const argsHash = requestHash(scope.ctx.dek, ask.kind, target, args)
  const running = await stillRunning(scope, argsHash)

  if (running) {
    return { ok: false, error: runningText(running), code: "state" }
  }

  const reused = await reuseExecuted(scope, argsHash, now)

  if (reused) {
    // Too long to keep as a value: the text the assistant would read. As
    // any value a program is handed, with the token's pass-only values
    // masked (#158).
    return maskedOutcome(
      scope.ctx,
      scope.tokenId,
      null,
      reused.outcome ?? { ok: true, value: reused.text },
    )
  }

  return { owner: await withPermission(scope, ask) }
}

/**
 * The request of this same call that the owner allowed and that is running
 * now, waited for up to RUNNING_CALL_WAIT_MS: null once none runs, its id
 * when it still does. Made again meanwhile (the owner's phone does, as soon
 * as it hears of the yes) the call is not one to ask about anew.
 */
async function stillRunning(
  { ctx, tokenId }: PermissionScope,
  argsHash: string,
): Promise<string | null> {
  const until = Date.now() + RUNNING_CALL_WAIT_MS

  for (;;) {
    const found = await db().permissionRequest.findFirst({
      where: {
        vaultId: ctx.vaultId,
        tokenId,
        kind: "call",
        argsHash,
        status: "running",
        // One from long ago is of a PCP that stopped under it.
        decidedAt: { gt: new Date(Date.now() - REUSE_EXECUTED_MS) },
      },
      select: { id: true },
    })

    if (!found || Date.now() >= until) {
      return found?.id ?? null
    }

    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

const runningText = (id: string) =>
  `The owner allowed this same call and it is running now, so PCP did not make it again. check_permission with id "${id}" gives its answer.`

type Reused = {
  ranAt: Date
  /** The stored text, as check_permission gives it. */
  text: string
  /** What a program is handed, when it was short enough to keep. */
  outcome: Extract<CodeCallOutcome, { ok: boolean }> | null
}

/**
 * The run of this same call (same token, same request hash) that the owner
 * allowed once and that went through, if it ran within REUSE_EXECUTED_MS
 * and no identical call took its answer yet. Taking it clears it, so it
 * answers one call: a third asks the owner again. Never another token's,
 * and never a call allowed for a while or always, which run without asking.
 */
async function reuseExecuted(
  { ctx, tokenId }: PermissionScope,
  argsHash: string,
  now: Date,
): Promise<Reused | null> {
  const found = await db().permissionRequest.findFirst({
    where: {
      vaultId: ctx.vaultId,
      tokenId,
      kind: "call",
      argsHash,
      status: "executed",
      resultIsError: false,
      reuseUntil: { gt: now },
    },
    orderBy: { decidedAt: "desc" },
  })

  if (!found) {
    return null
  }

  // One winner, however many identical calls race for it.
  const { count } = await db().permissionRequest.updateMany({
    where: { id: found.id, reuseUntil: { gt: now } },
    data: { reuseUntil: null, resultJsonCiphertext: null },
  })

  if (count !== 1) {
    return null
  }

  return {
    ranAt: found.decidedAt ?? now,
    text: readResult(ctx, found) ?? "",
    outcome: readResultJson(ctx, found),
  }
}

/**
 * How a call this token asked the owner about went, by its request, for the
 * voice app's API (voice/sessions.ts): the phone makes the same call again
 * once they answered, whichever way (once, for a while, always). A run
 * under way is waited for, at most `waitMs`. Null when nothing ran: it still
 * waits, was declined, or is unknown. Reading it takes it, as
 * reuseExecuted does.
 */
export async function answeredCall(
  { ctx, tokenId }: PermissionScope,
  id: string,
  waitMs: number,
): Promise<Extract<CodeCallOutcome, { ok: boolean }> | "running" | null> {
  const until = Date.now() + waitMs
  const look = () =>
    db().permissionRequest.findFirst({
      where: { id, vaultId: ctx.vaultId, tokenId, kind: "call" },
    })
  let row = await look()

  while (row?.status === "running") {
    if (Date.now() >= until) return "running"
    await new Promise((resolve) => setTimeout(resolve, 250))
    row = await look()
  }

  if (row?.status !== "executed" && row?.status !== "failed") {
    return null
  }

  await db().permissionRequest.updateMany({
    where: { id, reuseUntil: { not: null } },
    data: { reuseUntil: null, resultJsonCiphertext: null },
  })
  const said = readResult(ctx, row) ?? ""

  return maskedOutcome(
    ctx,
    tokenId,
    null,
    row.status === "failed"
      ? { ok: false, error: said || "The call failed." }
      : (readResultJson(ctx, row) ?? { ok: true, value: said }),
  )
}

/**
 * The owner's yes to a run (#226): whether one is waiting for this very run
 * (the token's, the same program, entry, language and declaration, the
 * same calls asking), and if so takes it, so it covers this run and no
 * other. Null when there is none to take. The owner's own
 * answer only: nothing else answers a `run` request (permission-cover.ts
 * never settles one, and the AI agent only reviews it).
 */
export async function claimApprovedRun(
  scope: PermissionScope,
  ask: RunAsk,
  now = new Date(),
): Promise<ApprovedRun | null> {
  const found = await findApprovedRun(scope, ask, now)

  if (!found) {
    return null
  }

  // One run takes it, however many race for it.
  const { count } = await db().permissionRequest.updateMany({
    where: { id: found.id, reuseUntil: { gt: now } },
    data: { reuseUntil: null },
  })

  return count === 1 ? found : null
}

/** The owner's yes to a run: its request, when they gave it, until when. */
export type ApprovedRun = { id: string; allowedAt: Date; until: Date }

/** The yes claimApprovedRun would take, left where it is. */
export async function findApprovedRun(
  { ctx, tokenId }: PermissionScope,
  ask: RunAsk,
  now = new Date(),
): Promise<ApprovedRun | null> {
  const { target, args } = describeAsk({ kind: "run", input: ask })
  const found = await db().permissionRequest.findFirst({
    where: {
      vaultId: ctx.vaultId,
      tokenId,
      kind: "run",
      argsHash: requestHash(ctx.dek, "run", target, args),
      status: "executed",
      reuseUntil: { gt: now },
    },
    orderBy: { decidedAt: "desc" },
    select: { id: true, decidedAt: true, reuseUntil: true },
  })

  return found?.decidedAt && found.reuseUntil
    ? { id: found.id, allowedAt: found.decidedAt, until: found.reuseUntil }
    : null
}

/**
 * Gives back a yes a run took and certainly did nothing with
 * (RunCoverage.unused), for the same run to take again until the time it
 * always had. False when that time is over.
 */
export async function keepApprovedRun(
  { ctx, tokenId }: PermissionScope,
  taken: ApprovedRun,
  now = new Date(),
): Promise<boolean> {
  if (taken.until <= now) {
    return false
  }

  const { count } = await db().permissionRequest.updateMany({
    where: {
      id: taken.id,
      vaultId: ctx.vaultId,
      tokenId,
      kind: "run",
      status: "executed",
      reuseUntil: null,
    },
    data: { reuseUntil: taken.until },
  })

  return count === 1
}

function readResultJson(
  ctx: VaultContext,
  row: PermissionRequest,
): Reused["outcome"] {
  if (!row.resultJsonCiphertext) {
    return null
  }

  try {
    const parsed = JSON.parse(
      decryptString(
        ctx.dek,
        Buffer.from(row.resultJsonCiphertext),
        `${aad(row.id)}:result_json`,
      ),
    ) as { ok?: unknown; value?: unknown; error?: unknown }

    if (parsed.ok === true) {
      return { ok: true, value: parsed.value ?? null }
    }

    return typeof parsed.error === "string"
      ? { ok: false, error: parsed.error }
      : null
  } catch {
    return null
  }
}

/**
 * The answer a program would have been handed for a call the owner allowed
 * once, as JSON to keep beside its text, from the upstream's own answer:
 * shaped as runCodeCall shapes it, files and long texts kept as the token's
 * results and shown as handles. Null when there is no such answer (the
 * browser opened a site instead) or it is longer than REUSE_VALUE_MAX_CHARS.
 */
async function programAnswer(
  ctx: VaultContext,
  row: Row,
  answer: CallToolResult | undefined,
  tracked: PassOnlyTracker | undefined,
): Promise<string | null> {
  if (!answer || answer.isError) {
    return null
  }

  try {
    // As runCodeCall does: keep shapes the answer as it came, and the value
    // the call was handed for a pass-only result is out of the rest and of
    // the long texts kept beside it (#158).
    const kept = resultKeepers(ctx, row.tokenId)
    const keepers = {
      text: tracked?.keeper(kept.text) ?? kept.text,
      bytes: kept.bytes,
    }
    const context = { serverId: row.serverId ?? "", toolName: row.toolName }
    const shaped = await answerValue(
      answer,
      {
        fields: readStoredFields(row.fields),
        decode: readStoredFields(row.decode),
        keep: readStoredFields(row.keep),
      },
      {
        text: (input) => keepers.text({ ...input, ...context }),
        bytes: (input) => keepers.bytes({ ...input, ...context }),
      },
      { max: resourceLimits().answerChars },
    )
    const outcome = !tracked
      ? shaped
      : shaped.ok
        ? { ...shaped, value: tracked.scrubValue(shaped.value) }
        : { ...shaped, error: tracked.scrubText(shaped.error) }
    const json = JSON.stringify(
      outcome.ok
        ? { ok: true, value: outcome.value }
        : { ok: false, error: outcome.error },
    )

    return json.length <= REUSE_VALUE_MAX_CHARS ? json : null
  } catch {
    // Nothing to keep (the token's room for kept results is full): an
    // identical call gets the text instead.
    return null
  }
}

/**
 * The executor a call the owner allowed is run with, noting the answer of
 * the call itself (not of the calls a wrapper's program makes, which go to
 * the executor beneath).
 */
function noting(
  executor: PermissionExecutor,
  into: { answer?: CallToolResult },
): PermissionExecutor {
  return {
    ...executor,
    callTool: async (...args) => {
      const answer = await executor.callTool(...args)
      into.answer = answer
      return answer
    },
  }
}

/**
 * The waiting request an ask replaces, if it replaces one: the one a skill
 * or memory change was made on top of, or the token's note proposal still
 * waiting for the same item (a note is proposed whole, so the newer one is
 * what the assistant wants), or the phone's own about its knocks, for the
 * key it has now.
 */
async function foldTarget(
  scope: PermissionScope,
  ask: PermissionAsk,
  key: string,
  now: Date,
): Promise<string | undefined> {
  if ("fold" in ask && ask.fold) {
    return ask.fold
  }

  if (ask.kind !== "note_change" && ask.kind !== "knock_trust") {
    return undefined
  }

  const open = await db().permissionRequest.findFirst({
    where: {
      vaultId: scope.ctx.vaultId,
      tokenId: scope.tokenId,
      kind: ask.kind,
      targetKey: key,
      status: "pending",
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  })

  return open?.id
}

/**
 * The owner's answer on PCP's page. "Always allow" and "Block" also set the
 * tool's level for the token, and "Allow for" lets it run without asking
 * for `minutes`; every answer that agrees runs the call, once, however many
 * answers race for it.
 */
export async function decidePermission(
  ctx: VaultContext,
  id: string,
  decision: PermissionDecision,
  {
    publicUrl,
    tokenId,
    secretValue,
    always,
    minutes,
    origins,
    loginName,
    generate,
    sites,
    alsoAllow,
    revision,
    allowPrivate,
    access,
    limits,
    settings,
    pcpAccess,
    settled,
    onClaimed,
    knockedBy,
  }: {
    publicUrl: string
    tokenId?: string
    /**
     * The phone whose trusted knock this answer is (its token), checked by
     * voice/knock.ts; left out for the owner's own on PCP's page.
     */
    knockedBy?: string
    /**
     * A proposed server at a private address: the owner ticked "Allow
     * private addresses" on PCP's page. Taken only where the page offered it
     * (`offersPrivateAddresses`); nothing an assistant sends sets it.
     */
    allowPrivate?: boolean
    /**
     * The view's `revision` the owner answered: a request an assistant
     * changed since (a change folded in) is not answered on what they read.
     */
    revision?: string
    /** The value of a new server's secret, typed in on PCP's page. */
    secretValue?: string
    /** request_secret: the sites the owner left in, on PCP's page. */
    origins?: string[]
    /** request_secret: the login name the owner left on PCP's page. */
    loginName?: string
    /**
     * Any request that names a new secret: the owner's "Have PCP make it",
     * the recipe of a value PCP makes here in place of a typed one
     * (generate-password.ts); stored at once, never sent back.
     */
    generate?: unknown
    /**
     * update_secret_sites: the changes the owner ticked, by key, and the
     * sites as the page showed them (SecretSitesShown `basis`).
     */
    sites?: { basis?: string; keep?: string[] }
    /**
     * A proposal that names a secret outside its scope: the "also allows"
     * the owner left ticked, by key (PermissionView `alsoAllows`).
     */
    alsoAllow?: string[]
    /** A memory to share: read it in every conversation, ticked on the page. */
    always?: boolean
    /** "Allow for": how long, one of ALLOW_FOR_MINUTES. */
    minutes?: number
    /**
     * A new or changed server: the levels and tiers the owner left on the
     * page, from the assistant's proposal (proposed-access.ts). Nothing
     * else writes them, and left out, none are written.
     */
    access?: unknown
    /**
     * A server's limits the owner left on the page, from the assistant's
     * proposal (lib/core/gate/proposals.ts): register_server's `limits` or
     * a limits_change. Checked before anything is written.
     */
    limits?: unknown
    /**
     * Settings the owner left on the page, from the assistant's proposal
     * (settings-changes.ts): a settings_change. Checked before anything is
     * written.
     */
    settings?: unknown
    /**
     * A service's access to PCP, as the owner chose it on the page
     * (`pcpAccess` on the view). It makes an API token, so the caller
     * confirmed the owner (their password or Touch ID) first; nothing an
     * assistant sends sets it.
     */
    pcpAccess?: unknown
    /**
     * Filled in with the other waiting requests this answer settled, when
     * it leaves a standing rule that covers them (#211), for the owner's
     * page to name.
     */
    settled?: SettledWith
    /**
     * Told once this answer holds the request and what it allows starts:
     * from there on nothing is left for the owner to put right, and the
     * outcome is stored on the request, so their page need not wait for it.
     */
    onClaimed?: () => void
  },
  executor: PermissionExecutor = defaultExecutor,
): Promise<CallToolResult> {
  // The page never offers it on a hosted PCP; one sent anyway is refused.
  if (allowPrivate === true) {
    requireFeature("privateAddresses")
  }

  const row = await loadRow(ctx, {
    id,
    vaultId: ctx.vaultId,
    ...(tokenId ? { tokenId } : {}),
  })

  if (!row) {
    return text("There is no permission request with that id.", true)
  }

  if (!isOpen(row)) {
    return outcomeOf(await toView(ctx, row, publicUrl))
  }

  if (revision !== undefined && revision !== row.argsHash) {
    return changedSinceRead()
  }

  const kind = row.kind as PermissionKind
  // Only a tool call (for the tool) and a web request (for the site) have
  // "always", "allow_for" and "block" (and "allow_session", offered with
  // "allow_for" on a call): any other answer is about this one request.
  const settles =
    kind === "call" ||
    kind === "fetch" ||
    kind === "browse" ||
    kind === "exit_use" ||
    kind === "script_use" ||
    isSecretKind(kind)
  // A PCP update is this install alone, and a run's yes that run alone
  // (#226): an answer that would stand for later ones (always, allow_for,
  // block) is refused below, never read as a yes or a no.
  const choice: PermissionDecision =
    !settles && kind !== "pcp_update" && kind !== "run"
      ? decision === "always" || decision === "allow_for"
        ? "allow_once"
        : decision === "block"
          ? "decline"
          : decision
      : decision

  // A call that asks because of its groups answers for those groups: no
  // "Allow for", and "Always allow" and "Block" are theirs (#232). One that
  // asks about a value of a per-value grouping keeps the tool's answers,
  // and may be answered for the value alone.
  const folderAsk = kind === "call" ? readFolderAsk(ctx, row) : null
  // A folder's ask is answered for its folders, before any group's.
  const groupAsk = kind === "call" && !folderAsk ? readGroupAsk(ctx, row) : null
  const groupAnswers = groupAsk !== null && !groupAsk.perValue
  const forValue = choice === "always_value" || choice === "block_value"

  // One session's: a call's, where PCP still knows it as the only one that
  // asked. Else offered as "Allow for" is.
  const session =
    choice === "allow_session" && kind === "call" && isOneSession(row.askedBy)
      ? row.askedBy
      : null

  if (
    !(forValue
      ? (await valueAnswerOf(ctx, row, groupAsk))?.offer === true
      : session !== null ||
        decisionsFor(kind).some((offered) => offered.value === choice)) ||
    (session !== null && (groupAnswers || folderAsk !== null)) ||
    (groupAnswers && choice === "allow_for") ||
    (folderAsk !== null && choice === "allow_for") ||
    ((groupAsk?.unreadable === true || groupAsk?.mixed === true) &&
      choice !== "allow_once" &&
      choice !== "decline") ||
    // Kept values are put back for this one call, never for a while or
    // always (#208).
    (row.restoreKept &&
      !restoreKeptDecisions().some((offered) => offered.value === choice)) ||
    // A secret outside its scope is typed once, or its site added; never
    // for a while (#162).
    (kind === "secret_use" &&
      choice === "allow_for" &&
      (readArgs(ctx, row) as SecretUseAsk).outOfScope)
  ) {
    return text("That is not one of the answers to this request.", true)
  }

  // A secret's "Allow for" is an hour, not a choice (SECRET_ALLOW_MINUTES).
  const allowFor =
    choice === "allow_for" && !isSecretKind(kind)
      ? parseAllowForMinutes(minutes)
      : null

  if (!tokenIsLive(row.token)) {
    return finishUnrun(
      ctx,
      row,
      publicUrl,
      "The token that asked is no longer valid, so nothing ran.",
    )
  }

  // A repository change is a manage-endpoints token's to propose; one that
  // lost that since asking gets nothing applied.
  if (
    (kind === "repo_change" || kind === "repo_share" || kind === "repo_link") &&
    !row.token.manageEndpoints
  ) {
    return finishUnrun(
      ctx,
      row,
      publicUrl,
      "The token that asked may no longer manage endpoints, so nothing was applied.",
    )
  }

  if (isMemoryKind(kind)) {
    return decideMemory(ctx, row, choice as MemoryDecision, publicUrl, {
      always: always === true,
      knockedBy,
    })
  }

  // The site a web request goes to, for the answers that settle it.
  const host =
    kind === "fetch"
      ? fetchHostOf(readArgs(ctx, row) as FetchArgs)
      : kind === "browse"
        ? fetchHostOf(readArgs(ctx, row) as BrowseAsk)
        : null

  // An exit's answer is about the exit: never the site, never the tool.
  const exitId =
    kind === "exit_use" ? (readArgs(ctx, row) as ExitUseAsk).exitId : null

  if (exitId && choice === "block") {
    await writeExitAccess(ctx.vaultId, row.tokenId, exitId, "blocked")

    return finishUnrun(
      ctx,
      row,
      publicUrl,
      "The owner blocked that exit for this token, so nothing was sent.",
    )
  }

  if (exitId && choice === "always") {
    await writeExitAccess(ctx.vaultId, row.tokenId, exitId, "allowed")
  }

  // An answer for one value of a per-value grouping (#232): its group's
  // level for the token, made for it if need be; never the tool's.
  if (forValue && groupAsk?.perValue && askValues(groupAsk).length > 0) {
    try {
      await writeValueGroup(
        ctx,
        row.tokenId,
        {
          serverId: row.serverId ?? "",
          tool: row.toolName,
          groupingId: groupAsk.perValue.groupingId,
          values: askValues(groupAsk),
        },
        choice === "block_value" ? "blocked" : "allowed",
      )
    } catch (error) {
      if (isPcpError(error)) {
        return text(error.message, true)
      }

      throw error
    }

    if (choice === "block_value") {
      return finishUnrun(
        ctx,
        row,
        publicUrl,
        `The owner blocked ${toolLabel(row)} with these arguments for this token, so nothing ran.`,
      )
    }
  }

  // A script's answer is about scripts at its site: never the tool.
  if (kind === "script_use" && choice === "block") {
    const { site } = readArgs(ctx, row) as ScriptUseAsk
    await writeScriptAccess(ctx, row.tokenId, site, "blocked")

    return finishUnrun(
      ctx,
      row,
      publicUrl,
      `The owner blocked scripts at ${site} for this token, so the script was not run.`,
    )
  }

  if (choice === "block" || choice === "decline") {
    // Remembered before the request ends: no key stays on a no.
    if (kind === "knock_trust") {
      await refuseKnocks(ctx, row.tokenId)
    }

    if (choice === "block" && host) {
      await writeSiteAccess(ctx, row.tokenId, host, "blocked")
    } else if (choice === "block" && folderAsk) {
      await writeFolderAsk(ctx, row.tokenId, folderAsk, "blocked")
    } else if (choice === "block" && groupAnswers && groupAsk) {
      await writeGroupAsk(ctx, row.tokenId, groupAsk, "blocked")
    } else if (choice === "block" && row.serverId) {
      await writeToolAccess(
        ctx,
        row.tokenId,
        row.serverId,
        row.toolName,
        "blocked",
      )
    }

    if (kind === "browser_handover") {
      await finishHandover(ctx, (readArgs(ctx, row) as HandoverAsk).tabId)

      return finishUnrun(
        ctx,
        row,
        publicUrl,
        "The owner said not now, so they did not do it, and the tab is back with the browser tools.",
      )
    }

    return finishUnrun(
      ctx,
      row,
      publicUrl,
      choice === "block" && folderAsk
        ? "The owner blocked this for this token, so nothing ran."
        : choice === "block"
          ? `The owner blocked ${host ?? toolLabel(row)} for this token, so nothing ran.`
          : kind === "access"
            ? "The owner said no, so no tool's level changed."
            : "The owner said no, so nothing ran.",
    )
  }

  // Proposed levels are saved by applyAccessRequest, with what the owner
  // chose on the page; decisionsFor offers nothing else, and this keeps it so.
  if (kind === "access") {
    return text("Tool levels are saved on the request's page in PCP.", true)
  }

  // A proposed push is confirmed on its review (confirmProposedShare), where
  // the owner reads every file; decisionsFor offers nothing else.
  if (kind === "repo_share") {
    return text("A push is confirmed on its review in PCP.", true)
  }

  // A secret PCP does not hold yet is typed in on PCP's page; a client's
  // may be left empty, for a client without one.
  const newSecret = newSecretOf(ctx, row)

  // A secret for the browser: its value (or one the owner added since) and
  // the sites, checked before anything is written, so a mistyped seed can
  // be typed again.
  // "Have PCP make it" makes the value here, on PCP's machine, for any
  // request that names a new secret: it is stored and never passes through
  // the page, the assistant, the request's arguments or its outcome.
  let typedValue = secretValue
  // A value from one of the token's kept results (#174): read in secrets.ts,
  // here, in the request that writes it, and used as a typed one is.
  const fromAsk =
    kind === "secret_request" || kind === "secret_change"
      ? (readArgs(ctx, row) as SecretRequestAsk | SecretChangeAsk).valueFrom
      : null
  let fromResult = false

  if (fromAsk) {
    if (secretValue || (generate !== undefined && generate !== null)) {
      return text(
        "The value comes from a result the assistant kept: it is not typed or made here. Answer without one, or answer Not now.",
        true,
      )
    }

    const requested =
      kind === "secret_request"
        ? (readArgs(ctx, row) as SecretRequestAsk)
        : null

    // Never written over a name PCP holds (the owner added one since).
    if (requested && (await secretNameTaken(ctx, requested.name))) {
      return text(
        `A secret called "${requested.name}" exists now, and nothing is written over it. Answer Not now; the assistant can ask again by another name.`,
        true,
      )
    }

    // Nothing is read until the owner agreed (declines returned above).
    const read = await readSecretValueFromResult(ctx, row.tokenId, fromAsk.id)

    if (!read.ok) {
      return finishUnrun(ctx, row, publicUrl, read.problem)
    }

    typedValue = read.value
    fromResult = true
  }

  if (newSecret && generate !== undefined && generate !== null) {
    if (newSecret.defaultRecipe === null) {
      return text(
        newSecret.kind === "totp"
          ? "One-time codes come from the site's seed: PCP does not make one."
          : "PCP does not make an OAuth client's secret: the provider issues it. Type it in, or leave it empty for a client without one.",
        true,
      )
    }

    try {
      typedValue = generatePassword(checkPasswordRecipe(generate))
    } catch (error) {
      if (isPcpError(error)) {
        return text(error.message, true)
      }

      throw error
    }
  }

  if (kind === "secret_change") {
    const problem = await checkSecretChangeAnswer(
      ctx,
      readArgs(ctx, row) as SecretChangeAsk,
      { keep: sites?.keep, value: typedValue, generate },
    )

    if (problem) {
      return text(problem, true)
    }
  }

  // A proposal that names a secret outside its scope makes it allowed
  // there only with the owner's tick beside the yes, and keeps only that.
  const allowing =
    kind === "register" ||
    kind === "service_change" ||
    kind === "wrapper_change" ||
    kind === "sign_in_change"
      ? await beforeAllowing(
          ctx,
          await alsoAllowsOf(ctx, kind, readArgs(ctx, row)),
        )
      : null

  if (allowing) {
    const problem = missingAlsoAllow(allowing.shown, alsoAllow)

    if (problem) {
      return text(problem, true)
    }
  }

  // A repository's item the assistant merged: checked here, before the
  // request is used up; applyItem keeps what was ticked.
  if (kind === "repo_change") {
    const problem = missingAlsoAllow(
      await repoChangeAlsoAllows(ctx, readArgs(ctx, row) as RepoChangeAsk),
      alsoAllow,
    )

    if (problem) {
      return text(problem, true)
    }
  }

  if (kind === "secret_sites_change") {
    const problem = await checkSecretSitesAnswer(
      ctx,
      readArgs(ctx, row) as SecretSitesChangeAsk,
      sites ?? {},
    )

    if (problem) {
      return text(problem, true)
    }
  }

  if (kind === "secret_request") {
    const problem = await checkSecretAnswer(
      ctx,
      readArgs(ctx, row) as SecretRequestAsk,
      { value: typedValue, origins, loginName },
    )

    if (problem) {
      return text(problem, true)
    }
  } else if (newSecret) {
    const problem =
      typedValue ||
      !(
        newSecret.optional ||
        (await resolveSecretRef(ctx, newSecret.name, newSecret.use))
      )
        ? validateSecretValue(typedValue ?? "")
        : null

    if (problem) {
      return text(problem, true)
    }
  }

  // The levels and tiers the owner left beside the approval, checked before
  // anything is written, so a mistake can be fixed and answered again.
  const proposal = proposedAccessOf(ctx, row)
  let chosenAccess: AccessRule[] = []

  if (proposal && access !== undefined) {
    try {
      chosenAccess = checkChosenAccess(proposal, access)
    } catch (error) {
      if (isPcpError(error)) {
        return text(error.message, true)
      }

      throw error
    }
  }

  // The limits the owner left beside the approval, checked the same way.
  const limitsProposal = proposedLimitsOf(ctx, row)
  let chosenLimits: ServerLimits | null = null

  if (limitsProposal && limits !== undefined) {
    try {
      chosenLimits = checkChosenLimits(limits)
    } catch (error) {
      if (isPcpError(error)) {
        return text(error.message, true)
      }

      throw error
    }
  }

  // The settings the owner left beside the approval, checked the same way.
  let chosenSettings: ReturnType<typeof checkChosenSettings> | null = null

  if (kind === "settings_change" && settings !== undefined) {
    try {
      chosenSettings = checkChosenSettings(
        readArgs(ctx, row) as SettingsChangeAsk,
        settings,
      )
    } catch (error) {
      if (isPcpError(error)) {
        return text(error.message, true)
      }

      throw error
    }
  }

  // The access to PCP the owner gives a service, checked the same way.
  const pcpOffer = pcpAccessOfferOf(ctx, row)
  let chosenPcpAccess: PcpAccessChoice | null = null

  if (pcpOffer && pcpAccess !== undefined) {
    try {
      chosenPcpAccess = checkPcpAccess(pcpAccess)
    } catch (error) {
      if (isPcpError(error)) {
        return text(error.message, true)
      }

      throw error
    }
  }

  if (pcpOffer?.required && !chosenPcpAccess) {
    return text(
      "Choose what the service's token reaches and confirm it with your password on the request's page.",
      true,
    )
  }

  // A secret's answer is about the secret, never the browser tool's level;
  // an exit's was written above.
  if (isSecretKind(kind) || kind === "exit_use" || kind === "script_use") {
    // Written by executeSecretUse, executeScriptUse and applySecretRequest
    // below.
  } else if (choice === "always" && host) {
    await writeSiteAccess(ctx, row.tokenId, host, "allowed")
  } else if (choice === "always" && folderAsk) {
    await writeFolderAsk(ctx, row.tokenId, folderAsk, "allowed")
  } else if (choice === "always" && groupAnswers && groupAsk) {
    await writeGroupAsk(ctx, row.tokenId, groupAsk, "allowed")
  } else if (choice === "always" && row.serverId) {
    await writeToolAccess(
      ctx,
      row.tokenId,
      row.serverId,
      row.toolName,
      "allowed",
    )
  } else if (allowFor && host) {
    await allowSiteFor(ctx, row.tokenId, host, allowFor)
  } else if (allowFor && row.serverId) {
    await allowToolFor(ctx, row.tokenId, row.serverId, row.toolName, allowFor)
  } else if (session && row.serverId) {
    await allowToolForSession(
      ctx,
      row.tokenId,
      session,
      row.serverId,
      row.toolName,
    )
  }

  // One winner, however many answers race for it.
  const claimed = await claim(row, { knockedBy })

  if (claimed.count !== 1) {
    return missedAnswer(ctx, row, publicUrl)
  }

  onClaimed?.()

  let result: CallToolResult
  // What the yes made, for the "Also allow" it keeps (secret-scope-asks.ts).
  const made: { ids: string[] } = { ids: [] }
  // A call's own answer, for an identical call to be handed (programAnswer),
  // and the handles its shaping made, for the token to be told.
  const answered: {
    answer?: CallToolResult
    handles: Array<{ path: string; id: string }>
    tracked?: PassOnlyTracker
  } = { handles: [] }

  try {
    result =
      kind === "run"
        ? // Nothing runs here: the run that sends the same program again
          // takes this yes, once (claimApprovedRun).
          text(approvedRunText(readArgs(ctx, row) as RunAsk))
        : kind === "call"
          ? await executeCall(ctx, row, publicUrl, executor, answered)
          : kind === "endpoint_change"
            ? text(
                await applyEndpointChange(
                  ctx,
                  readArgs(ctx, row) as EndpointChangeAsk,
                ),
              )
            : kind === "skill_change"
              ? text(
                  await applySkillChange(
                    ctx,
                    row.tokenId,
                    readArgs(ctx, row) as SkillChangeAsk,
                  ),
                )
              : kind === "wrapper_change"
                ? text(
                    await applyWrapperChange(
                      ctx,
                      readArgs(ctx, row) as WrapperChangeAsk,
                      {
                        tokenId: row.tokenId,
                        ...(typedValue ? { secretValue: typedValue } : {}),
                        access: chosenAccess,
                        made,
                      },
                    ),
                  )
                : kind === "repo_change" || kind === "repo_link"
                  ? text(
                      kind === "repo_link"
                        ? await applyRepoLink(
                            ctx,
                            readArgs(ctx, row) as RepoLinkAsk,
                            { publicUrl },
                          )
                        : await applyRepoChange(
                            ctx,
                            row.tokenId,
                            readArgs(ctx, row) as RepoChangeAsk,
                            alsoAllow,
                            { publicUrl },
                          ),
                    )
                  : kind === "note_change"
                    ? text(
                        await applyNoteChange(
                          ctx,
                          readArgs(ctx, row) as NoteChangeAsk,
                        ),
                      )
                    : kind === "service_change" &&
                        changesService(readArgs(ctx, row))
                      ? text(
                          await applyToService(
                            ctx,
                            readArgs(ctx, row) as
                              | ServiceUpdateAsk
                              | ServiceSettingsAsk
                              | ServiceAccessAsk
                              | ServicePublicAsk
                              | ServiceAutoAsk,
                            executor,
                            publicUrl,
                            chosenPcpAccess,
                          ),
                        )
                      : kind === "service_change"
                        ? text(
                            await applyServiceChange(
                              ctx,
                              readArgs(ctx, row) as ServiceChangeAsk,
                              {
                                tokenId: row.tokenId,
                                ...(typedValue
                                  ? { secretValue: typedValue }
                                  : {}),
                                access: chosenAccess,
                                ...(chosenPcpAccess
                                  ? { pcpAccess: chosenPcpAccess }
                                  : {}),
                                made,
                                launch: (launchCtx, input) =>
                                  (executor.launchService ?? launchService)(
                                    launchCtx,
                                    input,
                                    { publicUrl },
                                  ),
                              },
                            ),
                          )
                        : kind === "fetch"
                          ? await executeFetch(ctx, row, publicUrl, executor)
                          : kind === "browse"
                            ? await executeBrowse(ctx, row, publicUrl, executor)
                            : kind === "browser_handover"
                              ? await executeHandover(ctx, row)
                              : kind === "tab_pace"
                                ? executeTabPace(ctx, row)
                                : kind === "limits_change"
                                  ? text(
                                      await saveProposedLimits(
                                        ctx,
                                        readArgs(ctx, row) as LimitsChangeAsk,
                                        chosenLimits,
                                      ),
                                    )
                                  : kind === "settings_change"
                                    ? text(
                                        await saveSettingsChange(
                                          ctx,
                                          readArgs(
                                            ctx,
                                            row,
                                          ) as SettingsChangeAsk,
                                          chosenSettings,
                                          row.tokenId,
                                        ),
                                      )
                                    : kind === "server_change"
                                      ? text(
                                          await applyServerChange(
                                            ctx,
                                            readArgs(
                                              ctx,
                                              row,
                                            ) as ServerChangeAsk,
                                            {
                                              disconnect: (serverId) =>
                                                disconnectOAuth(ctx, serverId),
                                              syncTools: (server) =>
                                                rereadOnceOn(
                                                  ctx,
                                                  server,
                                                  publicUrl,
                                                  executor,
                                                ),
                                            },
                                          ),
                                        )
                                      : kind === "token_change"
                                        ? text(
                                            await applyTokenChange(
                                              ctx,
                                              readArgs(
                                                ctx,
                                                row,
                                              ) as TokenChangeAsk,
                                            ),
                                          )
                                        : kind === "sign_in_change"
                                          ? text(
                                              await applySignInChange(
                                                ctx,
                                                readArgs(
                                                  ctx,
                                                  row,
                                                ) as SignInChangeAsk,
                                                {
                                                  ...(typedValue
                                                    ? {
                                                        secretValue: typedValue,
                                                      }
                                                    : {}),
                                                  syncTools: (server) =>
                                                    executor.syncTools(
                                                      ctx,
                                                      server,
                                                      {
                                                        publicUrl,
                                                      },
                                                    ),
                                                },
                                              ),
                                            )
                                          : kind === "tool_groups_change"
                                            ? text(
                                                await applyToolGroupsChange(
                                                  ctx,
                                                  readArgs(
                                                    ctx,
                                                    row,
                                                  ) as ToolGroupsChangeAsk,
                                                  {
                                                    ctx,
                                                    publicUrl,
                                                    executor,
                                                  },
                                                ),
                                              )
                                            : kind === "secret_use"
                                              ? await executeSecretUse(
                                                  ctx,
                                                  row,
                                                  secretLevel(choice),
                                                  publicUrl,
                                                  executor,
                                                )
                                              : kind === "script_use"
                                                ? await executeScriptUse(
                                                    ctx,
                                                    row,
                                                    choice,
                                                    publicUrl,
                                                    executor,
                                                    sites?.keep,
                                                  )
                                                : kind === "exit_use"
                                                  ? await executeExitUse(
                                                      ctx,
                                                      row,
                                                      publicUrl,
                                                      executor,
                                                    )
                                                  : kind === "secret_request"
                                                    ? text(
                                                        await applySecretRequest(
                                                          ctx,
                                                          row.tokenId,
                                                          readArgs(
                                                            ctx,
                                                            row,
                                                          ) as SecretRequestAsk,
                                                          {
                                                            value: typedValue,
                                                            origins,
                                                            level:
                                                              secretLevel(
                                                                choice,
                                                              ),
                                                            loginName,
                                                            generated:
                                                              typedValue !==
                                                                secretValue &&
                                                              !fromResult,
                                                            fromResult,
                                                          },
                                                        ),
                                                      )
                                                    : kind ===
                                                        "secret_sites_change"
                                                      ? text(
                                                          await applySecretSitesChange(
                                                            ctx,
                                                            readArgs(
                                                              ctx,
                                                              row,
                                                            ) as SecretSitesChangeAsk,
                                                            sites ?? {},
                                                          ),
                                                        )
                                                      : kind === "secret_change"
                                                        ? text(
                                                            await applySecretChange(
                                                              ctx,
                                                              readArgs(
                                                                ctx,
                                                                row,
                                                              ) as SecretChangeAsk,
                                                              {
                                                                keep: sites?.keep,
                                                                value:
                                                                  typedValue,
                                                                generate,
                                                                fromResult,
                                                              },
                                                              {
                                                                remakeServices:
                                                                  executor.remakeServices ??
                                                                  ((
                                                                    remakeCtx,
                                                                    secretId,
                                                                  ) =>
                                                                    restartServicesUsingSecret(
                                                                      remakeCtx,
                                                                      secretId,
                                                                      {
                                                                        publicUrl,
                                                                      },
                                                                    )),
                                                              },
                                                            ),
                                                          )
                                                        : kind ===
                                                            "token_group_change"
                                                          ? text(
                                                              await applyTokenGroupChange(
                                                                ctx,
                                                                readArgs(
                                                                  ctx,
                                                                  row,
                                                                ) as TokenGroupChangeAsk,
                                                              ),
                                                            )
                                                          : kind ===
                                                              "pcp_update"
                                                            ? text(
                                                                await applyPcpUpdate(
                                                                  readArgs(
                                                                    ctx,
                                                                    row,
                                                                  ) as PcpUpdateAsk,
                                                                ),
                                                              )
                                                            : kind ===
                                                                "met_sites_clear"
                                                              ? text(
                                                                  await applyMetSitesClear(
                                                                    ctx,
                                                                    readArgs(
                                                                      ctx,
                                                                      row,
                                                                    ) as MetSitesAsk,
                                                                    row,
                                                                  ),
                                                                )
                                                              : kind ===
                                                                  "knock_trust"
                                                                ? text(
                                                                    await trustKnocks(
                                                                      ctx,
                                                                      row.tokenId,
                                                                      readArgs(
                                                                        ctx,
                                                                        row,
                                                                      ) as KnockTrustAsk,
                                                                    ),
                                                                  )
                                                                : await executeRegister(
                                                                    ctx,
                                                                    row,
                                                                    publicUrl,
                                                                    executor,
                                                                    typedValue,
                                                                    allowPrivate ===
                                                                      true,
                                                                    chosenAccess,
                                                                    chosenLimits,
                                                                  )
  } catch (error) {
    result = text(
      failureText("running an allowed request failed", row.id, error),
      true,
    )
  }

  // What the owner's yes also allowed, and nothing more, stays in each
  // secret's scope (secret-scope-asks.ts).
  if (result.isError !== true && allowing) {
    try {
      // A new server's id is the request's own once it is added.
      const added =
        kind === "register"
          ? (
              await db().permissionRequest.findUnique({
                where: { id: row.id },
                select: { serverId: true },
              })
            )?.serverId
          : null

      await keepAllowed(ctx, allowing, alsoAllow, [
        ...made.ids,
        ...(added ? [added] : []),
      ])
    } catch (error) {
      console.error("[permissions] keeping a secret's scope failed", {
        id: row.id,
        error,
      })
    }
  }

  // A value PCP made for a new secret (not request_secret's, whose answer
  // says so itself): the assistant learns that it exists, never what it is.
  if (
    newSecret &&
    kind !== "secret_request" &&
    typedValue !== secretValue &&
    result.isError !== true
  ) {
    // In front: an answer that ends with a link (a server to connect, its
    // private addresses to allow) keeps it last.
    result = withLeadNote(
      result,
      `PCP made the value of the new secret "${newSecret.name}" itself (${describeRecipe(checkPasswordRecipe(generate))}); the owner can see it under Secrets. You never get it.`,
    )
  }

  await recordRun(ctx, row, kind, choice, result, answered)

  // An answer that leaves a standing rule settles the token's other waiting
  // requests it covers, as if each had been allowed once (#211).
  if (
    settles &&
    (choice === "always" ||
      choice === "allow_for" ||
      choice === "allow_session" ||
      choice === "always_value")
  ) {
    const also = await settleCovered(ctx, row, publicUrl, executor)

    if (settled) {
      settled.requests.push(...also.requests)
      settled.left += also.left
    }
  }

  return result
}

/** Another waiting request an owner's answer settled, as their page names it. */
export type SettledRequest = {
  id: string
  /** The tool ("server/tool"), or the site, exit, script or secret it is about. */
  what: string
  tokenName: string
}

export type SettledWith = {
  requests: SettledRequest[]
  /** Covered too, past MAX_SETTLED_WITH: still waiting for the owner. */
  left: number
}

/** What a settled request is about, for the owner's page. */
function settledWhat(ctx: VaultContext, row: Row): string {
  const args = readArgs(ctx, row)

  try {
    switch (row.kind) {
      case "fetch":
        return fetchHostOf(args as FetchArgs)
      case "browse":
        return fetchHostOf(args as BrowseAsk)
      case "exit_use": {
        const ask = args as ExitUseAsk
        const url = ask.fetch?.url ?? ask.browse?.url
        return `${url ? fetchHostOf({ url }) : "a request"} through the exit ${ask.exitName}`
      }
      case "script_use":
        return `a script at ${(args as ScriptUseAsk).site}`
      case "secret_use": {
        const ask = args as SecretUseAsk
        return `the secret "${ask.secretName}" at ${ask.origin}`
      }
    }
  } catch {
    // An address that does not read as one: named by the tool instead.
  }

  return toolLabel(row)
}

/**
 * The token's other waiting requests that the levels, as they stand after
 * the owner's answer to `by`, would no longer ask about (#211), each
 * claimed as allow-once claims it (one winner, however many answers race),
 * then run as allow-once runs it, after the answer has gone when the
 * request that answered can hand it on (after-answer.ts), else here.
 *
 * Only the kinds a level settles (permission-cover.ts), never one put back
 * from kept values (#208), and only this token's: an answer writes the
 * token's own level, so it covers no other token. At most
 * MAX_SETTLED_WITH; the rest it covers stay waiting, counted.
 */
async function settleCovered(
  ctx: VaultContext,
  by: Row,
  publicUrl: string,
  executor: PermissionExecutor,
): Promise<SettledWith> {
  const now = new Date()
  const waiting = await db().permissionRequest.findMany({
    where: {
      vaultId: ctx.vaultId,
      tokenId: by.tokenId,
      id: { not: by.id },
      kind: { in: [...COVERABLE_KINDS] },
      restoreKept: false,
      status: "pending",
      expiresAt: { gt: now },
    },
    include: ROW_INCLUDE,
    orderBy: { createdAt: "asc" },
    take: MAX_SETTLE_CANDIDATES,
  })
  const covers = coverage(ctx, { publicUrl })
  const claimed: Row[] = []
  let left = 0

  for (const loaded of waiting) {
    // One that cannot be checked waits on for the owner, and never keeps
    // those claimed before it from running.
    try {
      const row = named(ctx, loaded)

      if (
        !tokenIsLive(row.token, now) ||
        !(await covers({
          ...row,
          args: readArgs(ctx, row),
          canonical: readGroupAsk(ctx, row)?.canonical || null,
        }))
      ) {
        continue
      }

      if (claimed.length >= MAX_SETTLED_WITH) {
        left += 1
        continue
      }

      if ((await claim(row)).count === 1) {
        claimed.push(row)
      }
    } catch (error) {
      console.error("[permissions] checking a waiting request failed", {
        id: loaded.id,
        error,
      })
    }
  }

  const run = async () => {
    for (const row of claimed) {
      await runSettled(ctx, row, by.id, publicUrl, executor)
    }
  }

  if (claimed.length > 0 && !afterAnswer(run)) {
    await run()
  }

  return {
    requests: claimed.map((row) => ({
      id: row.id,
      what: settledWhat(ctx, row),
      tokenName: row.token.name,
    })),
    left,
  }
}

/** The lead of a settled request's outcome: which answer let it run. */
export function settledNote(by: string): string {
  return `The owner allowed this with their answer to request ${by}, which covers it too, so PCP ran it.`
}

/**
 * One request settled by the owner's answer to another, claimed already:
 * run as allow-once runs its kind, its outcome led by which answer allowed
 * it and stored as allow-once stores it. Never throws: a failure is the
 * request's outcome.
 */
async function runSettled(
  ctx: VaultContext,
  row: Row,
  by: string,
  publicUrl: string,
  executor: PermissionExecutor,
): Promise<void> {
  const kind = row.kind as PermissionKind
  const answered: {
    answer?: CallToolResult
    handles: Array<{ path: string; id: string }>
    tracked?: PassOnlyTracker
  } = { handles: [] }
  let result: CallToolResult

  try {
    result =
      kind === "call"
        ? // The levels cover it, but the owner did not read this call: a site
          // the browser would open still asks, and a wrapper's run is not
          // one they approved.
          await executeCall(ctx, row, publicUrl, executor, answered, {
            settled: true,
            ownerAllowed: false,
          })
        : kind === "fetch"
          ? await executeFetch(ctx, row, publicUrl, executor)
          : kind === "browse"
            ? await executeBrowse(ctx, row, publicUrl, executor)
            : kind === "exit_use"
              ? await executeExitUse(ctx, row, publicUrl, executor)
              : kind === "script_use"
                ? await executeScriptUse(
                    ctx,
                    row,
                    "allow_once",
                    publicUrl,
                    executor,
                    // The hosts it named are allowed now: covered, it reaches them.
                    (readArgs(ctx, row) as ScriptUseAsk).reach,
                  )
                : kind === "secret_use"
                  ? await executeSecretUse(ctx, row, null, publicUrl, executor)
                  : text("This request cannot be run.", true)
  } catch (error) {
    result = text(
      failureText("running a covered request failed", row.id, error),
      true,
    )
  }

  await recordRun(
    ctx,
    row,
    kind,
    "allow_once",
    withLeadNote(result, settledNote(by)),
    answered,
  )
}

/** How an outcome the owner's AI agent allowed starts (#237). */
export const AGENT_ALLOWED_LEAD =
  "The owner's AI agent reviewed this call and allowed it, at the Agent approves level the owner set for the tool."

/**
 * The owner's AI agent answers a call it recommended approving (#237): only
 * a call still waiting, at the version it reviewed (`revision`), of a live
 * token, at Agent approves as the levels stand now and asking for that
 * alone (permission-cover.ts agentCovers), within the token's approvals
 * this hour. Claimed as the owner's answer claims it (one winner, however
 * they race), then run as Allow once runs it; a site the browser has not
 * opened for the token is still asked of the owner. It writes no level and
 * settles no other request. False when it did not answer, and the request
 * waits for the owner as with Ask.
 */
export async function approveByAgent(
  ctx: VaultContext,
  id: string,
  revision: string,
  {
    publicUrl,
    executor = defaultExecutor,
  }: { publicUrl: string; executor?: PermissionExecutor },
): Promise<boolean> {
  const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })

  if (
    !row ||
    row.kind !== "call" ||
    !isOpen(row) ||
    row.argsHash !== revision ||
    !tokenIsLive(row.token) ||
    !(await agentCovers(ctx, {
      kind: row.kind,
      tokenId: row.tokenId,
      serverId: row.serverId,
      toolName: row.toolName,
      restoreKept: row.restoreKept,
      args: readArgs(ctx, row),
      grouped: row.groupCiphertext !== null,
      folder: row.folderCiphertext !== null,
    }))
  ) {
    return false
  }

  // The agent still set up and reviewing, as the owner left it now: one
  // they switched off or removed during the review allows nothing.
  const agent = await import("./agent/config")

  if (!agent.reviewsOn(await agent.readAgentConfig(ctx))) {
    return false
  }

  if ((await claim(row, { via: "agent" })).count !== 1) {
    return false
  }

  // The token's approvals this hour, this one included, counted from the
  // requests themselves; over the cap the claim is given back, so two
  // racing for the last one both give it back rather than both run.
  // One that cannot be counted is given back too.
  const approvedThisHour = await db()
    .permissionRequest.count({
      where: {
        tokenId: row.tokenId,
        via: "agent",
        decidedAt: { gt: new Date(Date.now() - AGENT_APPROVALS_WINDOW_MS) },
      },
    })
    .catch((error) => {
      console.error("[permissions] counting the AI agent's approvals failed", {
        id: row.id,
        error,
      })
      return Infinity
    })

  if (approvedThisHour > AGENT_APPROVALS_PER_TOKEN) {
    await db().permissionRequest.updateMany({
      where: { id: row.id, status: "running", via: "agent" },
      data: { status: "pending", via: null, decidedAt: null },
    })
    return false
  }

  noteRequestEnded(row.id, "allowed")

  const answered: {
    answer?: CallToolResult
    handles: Array<{ path: string; id: string }>
    tracked?: PassOnlyTracker
  } = { handles: [] }
  let result: CallToolResult

  try {
    // Not the owner's reading of the call: a wrapper's inner call that a
    // group asks about still asks (`settled`), and so does a site.
    result = await executeCall(ctx, row, publicUrl, executor, answered, {
      settled: true,
      ownerAllowed: false,
    })
  } catch (error) {
    result = text(
      failureText("a call the AI agent allowed failed", row.id, error),
      true,
    )
  }

  await recordRun(ctx, row, "call", "allow_once", result, answered)
  return true
}

/**
 * Why an answered request failed, as its outcome says it: a PcpError's own
 * words, or a fault of PCP's by its kind and reference (internal-fault.ts),
 * which the server log has beside the error. The outcome is kept on the
 * request, so check_permission and the owner's page say the same.
 */
function failureText(what: string, id: string, error: unknown): string {
  if (isPcpError(error)) {
    return error.message
  }

  const { reference, reason, message } = internalFault(error)
  console.error(`[permissions] ${what}`, { id, reference, reason, error })
  return message
}

/**
 * Stores how a claimed request ended. The run is over by now, so a failure
 * here is not its failure: it is logged, and the request reads as
 * interrupted rather than running for good. Never throws.
 */
async function storeOutcome(
  id: string,
  store: () => Promise<unknown>,
): Promise<void> {
  try {
    await store()
  } catch (error) {
    console.error("[permissions] storing a request's outcome failed", {
      id,
      error,
    })
    await endInterruptedRuns({ id }).catch((error) =>
      console.error("[permissions] ending a request failed", { id, error }),
    )
  }
}

/**
 * What a request the owner allowed came to, stored on it: executed or
 * failed, its outcome sealed (with the handles a call made), and a call
 * allowed once that went through kept a while for the same call made again
 * (reuseExecuted). The request was claimed first (claim), so one run writes
 * this, however many answers raced for it. Never throws (storeOutcome).
 */
async function recordRun(
  ctx: VaultContext,
  row: Row,
  kind: PermissionKind,
  choice: PermissionDecision,
  result: CallToolResult,
  answered: {
    answer?: CallToolResult
    handles: Array<{ path: string; id: string }>
    tracked?: PassOnlyTracker
  },
): Promise<void> {
  await storeOutcome(row.id, async () => {
    // A call that reached an unconnected server did not run; a new server that
    // now needs connecting was added, which is what the owner agreed to.
    const failed =
      result.isError === true || (kind === "call" && isConnectResult(result))
    const texts = result.content.flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    )
    // A call that ran says how: failed (isError), or an answer that reports a
    // failure itself (#160). Not one that never reached the tool.
    const lead =
      kind === "call" && answered.answer && !isConnectResult(result)
        ? ranOutcomeLead(result)
        : null
    const stored = storedResultText(
      lead ? [lead, ...texts] : texts,
      undefined,
      resultNotices(texts),
    )
    // Allowed once and through: the same token's identical call is answered
    // with this run for a while (reuseExecuted), a program's with its value.
    const reusable = kind === "call" && choice === "allow_once" && !failed
    // A run's yes waits for the run it is for, which takes it once.
    const approvedRun = kind === "run" && choice === "allow_once" && !failed
    const json = reusable
      ? await programAnswer(ctx, row, answered.answer, answered.tracked)
      : null

    await db().permissionRequest.update({
      where: { id: row.id },
      data: {
        status: failed ? "failed" : "executed",
        resultIsError: failed,
        // With the handles the call made, the outcome is sealed as one with
        // them, under a label of its own: what names them is PCP's, never
        // the answer's text (#149).
        resultCiphertext: asBytes(
          kind === "call" && !failed && answered.handles.length > 0
            ? encryptString(
                ctx.dek,
                JSON.stringify({ text: stored, handles: answered.handles }),
                `${aad(row.id)}:result_handles`,
              )
            : encryptString(ctx.dek, stored, `${aad(row.id)}:result`),
        ),
        ...(approvedRun
          ? { reuseUntil: new Date(Date.now() + RUN_APPROVAL_MS) }
          : {}),
        ...(reusable
          ? {
              reuseUntil: new Date(Date.now() + REUSE_EXECUTED_MS),
              resultJsonCiphertext: json
                ? asBytes(
                    encryptString(ctx.dek, json, `${aad(row.id)}:result_json`),
                  )
                : null,
            }
          : {}),
      },
    })
  })
}

async function executeCall(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
  executor: PermissionExecutor,
  answered: {
    answer?: CallToolResult
    handles: Array<{ path: string; id: string }>
    tracked?: PassOnlyTracker
  } = { handles: [] },
  {
    settled = false,
    ownerAllowed = true,
  }: {
    /** Run because another answer covered it (#211). */
    settled?: boolean
    /**
     * The owner read this call and allowed it; false for one another answer
     * covered (#211) and for the AI agent's answer (#237), so a site the
     * browser would open is still theirs.
     */
    ownerAllowed?: boolean
  } = {},
): Promise<CallToolResult> {
  if (!row.server) {
    return text(
      "The server this was for no longer exists, so nothing ran.",
      true,
    )
  }

  if (!row.server.enabled) {
    return text(
      `${row.server.name} is switched off in PCP, so nothing ran.`,
      true,
    )
  }

  // The store folders and kept files the owner was shown and allowed once
  // (#238): only their own answer, never one that settled it or the agent's.
  const folderAsk = readFolderAsk(ctx, row)
  const folderPass =
    folderAsk && ownerAllowed && !settled ? passOf(folderAsk) : undefined

  // A wrapper's tool runs its program for the token, the calls it would
  // ask about included: the owner allowed this call with its arguments.
  // Imported here: the runner calls back into this file.
  const wrappers =
    row.server.kind === "wrapper" ? await import("./wrappers/run") : null
  const wrapped = wrappers
    ? wrappers.withWrappers(executor, {
        ctx,
        tokenId: row.tokenId,
        publicUrl,
        serverIds: await wrappers.tokenServerIds(ctx, row.tokenId),
        // Only the owner's own answer to this call is an approved run: under
        // another answer that covers it (#211) or the AI agent's (#237) an
        // inner call that asks stops the run, and the duplicate guard
        // watches its Write and Destructive calls.
        approved: ownerAllowed,
        ...(settled ? { settled: true } : {}),
        ...(folderPass ? { folderPass } : {}),
      })
    : executor

  const asked = readArgs(ctx, row)
  // An email goes from the address the owner was shown, or not at all.
  const [sender] = readSenders(ctx, row)
  const args = sender
    ? holdToSender(row.server, row.toolName, asked, sender)
    : asked

  if (!args) {
    return text(
      `${row.server.name} no longer sends from the address this was asked with (${sender ? senderText(sender) : ""}), so nothing ran. Make the call again: the owner is then asked with the address it has now.`,
      true,
    )
  }

  // Kept values the owner allowed back in (#208): each still kept for the
  // token, or nothing runs.
  const restore = row.restoreKept ? placeholdersIn(args).kept : []

  if (restore.length > 0) {
    const live = new Set(
      (await describeResults(ctx, row.tokenId, restore)).flatMap((info) =>
        info.found ? [info.id] : [],
      ),
    )
    const gone = restore.filter((id) => !live.has(id))

    if (gone.length > 0) {
      return text(
        `${gone.map(keptText).join(", ")} ${gone.length === 1 ? "is" : "are"} no longer kept for the token (kept results last a day), so there was nothing to put back and the call did not run. Make the call again from the start, with the tool that produced the value.`,
        true,
      )
    }
  }

  const opener = resultOpener(
    ctx,
    row.tokenId,
    folderPass ? { pass: folderPass } : {},
  )

  return runCall(ctx, row.server, row.toolName, args, {
    publicUrl,
    tokenId: row.tokenId,
    fields: readStoredFields(row.fields),
    decode: readStoredFields(row.decode),
    keep: readStoredFields(row.keep),
    ownerAllowed,
    executor: noting(wrapped, answered),
    handles: answered.handles,
    ...(folderPass ? { folderPass, opener } : { opener }),
    // Shared with programAnswer, which shapes the same answer again.
    tracked: (answered.tracked = passOnlyTracker(opener)),
    restore,
  })
}

/**
 * A site the owner let the browser open: opened in the tab the assistant
 * asked for (or a new one), which may then open that site's pages while
 * it is open, if the browser is still there for the token.
 */
async function executeBrowse(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
  executor: PermissionExecutor,
): Promise<CallToolResult> {
  if (!row.server || row.server.kind !== "browser") {
    return text("The browser was removed from PCP, so nothing ran.", true)
  }

  if (!row.server.enabled) {
    return text("The browser is switched off in PCP, so nothing ran.", true)
  }

  const asked = readArgs(ctx, row) as BrowseAsk

  return (executor.browse ?? performNavigate)(
    {
      ctx,
      tokenId: row.tokenId,
      publicUrl,
      serverId: row.server.id,
      exits: browserExitsFor(ctx, row.tokenId, publicUrl),
    },
    {
      tabId: asked.tabId,
      url: asked.url,
      ...(asked.exit ? { exit: asked.exit } : {}),
    },
    { allowedByOwner: true },
  )
}

/** How the owner let a secret be typed: the next use, an hour, or always. */
function secretLevel(choice: PermissionDecision): SecretUseLevel {
  return choice === "always"
    ? "always"
    : choice === "allow_for"
      ? "hour"
      : "once"
}

/**
 * A secret the owner let the browser type: their answer kept for the token
 * (browser-secrets.ts grantSecretUse; Always allow adds the site to the
 * secret's), then the type call made again through upstream.ts, where the
 * same gate lets it through. A once answer that the call did not use (the
 * tab moved elsewhere) goes with it.
 */
async function executeSecretUse(
  ctx: VaultContext,
  row: Row,
  /**
   * The owner's answer to this request; null when it is settled by their
   * answer to another (#211): the standing allowance that answer left lets
   * the type through, and nothing is granted or dropped here.
   */
  level: SecretUseLevel | null,
  publicUrl: string,
  executor: PermissionExecutor,
): Promise<CallToolResult> {
  if (!row.server || row.server.kind !== "browser") {
    return text("The browser was removed from PCP, so nothing was typed.", true)
  }

  if (!row.server.enabled) {
    return text(
      "The browser is switched off in PCP, so nothing was typed.",
      true,
    )
  }

  // An answer about a secret never lifts a block: a type tool blocked for
  // the token since it asked stays so.
  if (
    effectiveAccess(
      await loadToolAccess(ctx, row.tokenId),
      row.server.id,
      "type",
    ) === "blocked"
  ) {
    return text(
      `${row.server.slug}/type is blocked for this token, so nothing was typed.`,
      true,
    )
  }

  const asked = readArgs(ctx, row) as SecretUseAsk
  const secret = await resolveSecretRef(ctx, asked.secretName, BROWSER_TYPE)

  if (!secret) {
    return text(
      `The secret "${asked.secretName}" is no longer in PCP, so nothing was typed.`,
      true,
    )
  }

  const use = {
    tokenId: row.tokenId,
    secretId: secret.id,
    origin: asked.origin,
  }

  if (level) {
    await grantSecretUse(ctx, { ...use, level })
  }

  try {
    return await runCall(
      ctx,
      row.server,
      "type",
      {
        ...asked.call,
        text: {
          $secret: secret.name,
          ...(asked.part === "username" ? { part: "username" } : {}),
        },
      },
      { publicUrl, tokenId: row.tokenId, ownerAllowed: true, executor },
    )
  } finally {
    if (level === "once") {
      await dropOnceAllowance(ctx, use)
    }
  }
}

/**
 * A script the owner let run: Allow scripts at this site is the token's
 * level for the site (browser-scripts.ts); Run it once lets this very
 * script run in this tab. Then the evaluate call is made again through
 * upstream.ts, where the browser finds the answer. A once allowance the
 * call did not take (the tab moved to another site) goes with it.
 */
async function executeScriptUse(
  ctx: VaultContext,
  row: Row,
  choice: PermissionDecision,
  publicUrl: string,
  executor: PermissionExecutor,
  ticked: readonly string[] | undefined,
): Promise<CallToolResult> {
  if (!row.server || row.server.kind !== "browser") {
    return text("The browser was removed from PCP, so nothing ran.", true)
  }

  if (!row.server.enabled) {
    return text("The browser is switched off in PCP, so nothing ran.", true)
  }

  // An answer about a site's scripts never lifts a block on the tool.
  if (
    effectiveAccess(
      await loadToolAccess(ctx, row.tokenId),
      row.server.id,
      "evaluate",
    ) === "blocked"
  ) {
    return text(
      `${row.server.slug}/evaluate is blocked for this token, so nothing ran.`,
      true,
    )
  }

  const asked = readArgs(ctx, row) as ScriptUseAsk
  // The hosts the owner ticked, of the ones the request showed and no
  // others: nothing the answer carries adds a host.
  const reach = (asked.reach ?? []).filter((host) =>
    (ticked ?? []).includes(host),
  )
  const once = {
    tokenId: row.tokenId,
    tabId: asked.tabId,
    site: asked.site,
    script: asked.script,
    reach,
  }

  if (choice === "always") {
    await writeScriptAccess(ctx, row.tokenId, asked.site, "allowed")
    await writeScriptReach(ctx, row.tokenId, asked.site, reach)
  } else {
    allowScriptOnce(once)
  }

  try {
    return await runCall(
      ctx,
      row.server,
      "evaluate",
      {
        tab: asked.tabId,
        script: asked.script,
        ...(reach.length > 0 ? { reach } : {}),
      },
      { publicUrl, tokenId: row.tokenId, ownerAllowed: true, executor },
    )
  } finally {
    dropScriptOnce(once)
  }
}

/**
 * A tab's pace the owner allowed: set on that tab, as asked, while it is
 * open (browser/tab-pace.ts); the vault's pacing settings stay as they are.
 */
function executeTabPace(ctx: VaultContext, row: Row): CallToolResult {
  const asked = readArgs(ctx, row) as TabPaceAsk

  return applyTabPace(ctx, row.tokenId, asked.tabId, asked.pace)
    ? text(
        `The owner allowed it: tab ${asked.tabId} follows that pace now, while it is open.`,
      )
    : text(
        `Tab ${asked.tabId} is gone (it was closed, or the browser has closed since), so its pace was not set. Open the page again, then set its pace.`,
        true,
      )
}

/** The owner is done in a tab an assistant handed them. */
async function executeHandover(
  ctx: VaultContext,
  row: Row,
): Promise<CallToolResult> {
  const { tabId } = readArgs(ctx, row) as HandoverAsk

  return (await finishHandover(ctx, tabId))
    ? text(
        `The owner is done in tab ${tabId}, and it is back with the browser tools. Take a snapshot to see where it is now.`,
      )
    : text(
        `Tab ${tabId} is gone (it was closed, or the browser has closed since), so there is nothing to go on from. Open the page again.`,
        true,
      )
}

/** A web request the owner allowed, if the token may still make one. */
async function executeFetch(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
  executor: PermissionExecutor,
): Promise<CallToolResult> {
  const token = await db().apiToken.findUnique({
    where: { id: row.tokenId },
    select: { webFetch: true },
  })

  if (!token?.webFetch) {
    return text(
      "This token can no longer fetch web pages (the owner turned it off), so nothing ran.",
      true,
    )
  }

  const args = readArgs(ctx, row) as FetchArgs
  let exit: Awaited<ReturnType<typeof openExitForCall>> | null = null

  // The owner allowed the site; the exit must still be one the token may
  // use without asking (its level is read now, not when it asked).
  if (args.exit) {
    const found = await findExitForRun(ctx, row.tokenId, args.exit)

    if (typeof found === "string") {
      return text(found, true)
    }

    exit = await openExitForCall(ctx, row.tokenId, found, {
      publicUrl,
      tool: "web_fetch",
    })
  }

  return runFetch(ctx, row.tokenId, args, {
    publicUrl,
    fetcher: executor.fetchWeb ?? fetchWeb,
    solver: executor.solveWeb,
    ...(exit ? { exit: exit.dialer } : {}),
  })
}

/** An exit's label for the owner's page, or undefined when it has none or is gone. */
async function findExitLabel(
  ctx: VaultContext,
  name: string,
): Promise<string | undefined> {
  const exit = await db().exit.findFirst({
    where: exitNameWhere(ctx, name),
    select: EXIT_ABOUT_SELECT,
  })

  return (exit ? openExit(ctx, exit).label : "") || undefined
}

/**
 * The exit a request the owner allowed goes out through, if the token may
 * use it without asking; otherwise why nothing ran.
 */
async function findExitForRun(
  ctx: VaultContext,
  tokenId: string,
  name: string,
): Promise<Awaited<ReturnType<typeof getExit>> | string> {
  const row = await db().exit.findFirst({
    where: exitNameWhere(ctx, name),
    select: { id: true },
  })

  if (!row) {
    return `The exit ${name} is no longer in PCP, so nothing was sent.`
  }

  const decided = await decideExit(ctx.vaultId, tokenId, row.id)

  if (decided.access !== "allowed") {
    return `The exit ${name} is not allowed for this token (${decided.access === "ask" ? "it asks the owner first" : "blocked"}), so nothing was sent.`
  }

  return getExit(ctx, row.id)
}

/** What the owner is shown before a request goes out through an exit. */
function describeExitUseAsk(
  ask: ExitUseAsk,
  { privateAllowed }: { privateAllowed: boolean },
): {
  title: string
  lines: string[]
  warning: string | null
  full: ShownText[] | null
} {
  const where = exitTitle({ name: ask.exitName, label: ask.exitLabel })

  if (ask.fetch) {
    const asked = describeFetchAsk(ask.fetch, {
      privateAllowed,
      ...(ask.exitLabel ? { exitLabel: ask.exitLabel } : {}),
    })

    return {
      ...asked,
      title: `Send this request through the exit ${where}?`,
      lines: [
        `Exit: ${where}. The site sees the request come from there, not from PCP.`,
        ...asked.lines,
      ],
    }
  }

  const url = ask.browse?.url ?? ""
  let site = url

  try {
    site = new URL(url).host
  } catch {
    // Shown as it is.
  }

  return {
    title: `Open ${site} in a new tab through the exit ${where}?`,
    lines: [
      `Exit: ${where}. Every page of the tab comes from there, not from PCP.`,
      `Address: ${url}`,
      "A tab of its own, signed in to nothing, and nothing it does is saved",
      privateAllowed
        ? "Public addresses, and the exit's own network, since you allowed private addresses for this token"
        : "Public addresses only",
    ],
    warning: null,
    full: null,
  }
}

/**
 * A request the owner let go out through an exit, once (Always allow wrote
 * the token's level for the exit before this). The site's own level is
 * read again: a site blocked since is not reached; one that asks counts as
 * answered, since the owner saw it in this request.
 */
async function executeExitUse(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
  executor: PermissionExecutor,
): Promise<CallToolResult> {
  const ask = readArgs(ctx, row) as ExitUseAsk
  const exit = await db().exit.findFirst({
    where: { id: ask.exitId, vaultId: ctx.vaultId },
    select: { id: true },
  })

  if (!exit) {
    return text(
      `The exit ${ask.exitName} is no longer in PCP, so nothing was sent.`,
      true,
    )
  }

  if (
    (await decideExit(ctx.vaultId, row.tokenId, exit.id)).access === "blocked"
  ) {
    return text(
      `The exit ${ask.exitName} is blocked for this token now, so nothing was sent.`,
      true,
    )
  }

  const found = await getExit(ctx, exit.id)

  if (ask.via === "web_fetch" && ask.fetch) {
    const token = await db().apiToken.findUnique({
      where: { id: row.tokenId },
      select: { webFetch: true },
    })

    if (!token?.webFetch) {
      return text(
        "This token can no longer fetch web pages (the owner turned it off), so nothing ran.",
        true,
      )
    }

    const site = await decideFetch({ ctx, tokenId: row.tokenId }, ask.fetch)

    if (site.access === "blocked") {
      return text(
        `The owner has blocked ${site.host} for this token, so nothing was sent.`,
        true,
      )
    }

    const opened = await openExitForCall(ctx, row.tokenId, found, {
      publicUrl,
      tool: "web_fetch",
    })

    return runFetch(
      ctx,
      row.tokenId,
      { ...ask.fetch, exit: found.name },
      {
        publicUrl,
        fetcher: executor.fetchWeb ?? fetchWeb,
        exit: opened.dialer,
      },
    )
  }

  if (ask.via === "browser" && ask.browse) {
    if (!row.server || row.server.kind !== "browser") {
      return text("The browser was removed from PCP, so nothing ran.", true)
    }

    if (!row.server.enabled) {
      return text("The browser is switched off in PCP, so nothing ran.", true)
    }

    return (executor.browse ?? performNavigate)(
      {
        ctx,
        tokenId: row.tokenId,
        publicUrl,
        serverId: row.server.id,
        exits: browserExitsFor(ctx, row.tokenId, publicUrl, {
          ownerAllowed: found.id,
        }),
      },
      { tabId: null, url: ask.browse.url, exit: found.name },
      { allowedByOwner: true },
    )
  }

  return text("This request cannot be run.", true)
}

/**
 * The fields (or decode paths) a waiting call asked for, as stored; none
 * when unreadable.
 */
function readStoredFields(stored: string | null): string[] | undefined {
  if (!stored) {
    return undefined
  }

  try {
    return readFields(JSON.parse(stored))
  } catch {
    return undefined
  }
}

/**
 * The secret a new server sends: the one the request named, or for a new
 * one, the value the owner typed in, saved under the name the assistant
 * proposed (with a number added when that is taken by now). Without a value,
 * a secret of that name the owner has added since is used.
 */
async function secretForRegister(
  ctx: VaultContext,
  asked: RegisterArgs,
  secretValue: string | undefined,
): Promise<{ id: string | null; saved: { id: string; name: string } | null }> {
  if (!asked.newSecretName) {
    return {
      id:
        (asked.authType === "oauth"
          ? asked.oauthClientSecretId
          : asked.authSecretId) ?? null,
      saved: null,
    }
  }

  if (!secretValue) {
    const existing = await resolveSecretRef(
      ctx,
      asked.newSecretName,
      registerSecretUse(asked),
    )

    if (!existing && !asked.newSecretOptional) {
      throw invalid(`Enter the value of the secret "${asked.newSecretName}".`)
    }

    return { id: existing?.id ?? null, saved: null }
  }

  const saved = await createSecretNamedAfter(ctx, {
    base: asked.newSecretName,
    value: secretValue,
    description:
      asked.authType === "oauth"
        ? `Client secret for the OAuth client ${asked.oauthClientId ?? "?"}.`
        : asked.authType === "signed"
          ? `What ${asked.name}'s requests are signed with.`
          : asked.authType === "basic"
            ? `The password for ${asked.authUsername ?? "?"} at ${asked.name}.`
            : asked.mail || asked.calendar
              ? `Sent to ${asked.name} as a bearer token.`
              : `Sent to ${asked.name} in the ${asked.authHeaderName || "Authorization"} header.`,
  })

  return { id: saved.id, saved }
}

/** The approved server's credential: a header's secret, or an OAuth client. */
function secretFields(asked: RegisterArgs, secretId: string | null) {
  return asked.authType === "oauth"
    ? {
        authSecretId: null,
        oauthClientId: asked.oauthClientId ?? null,
        oauthClientSecretId: asked.oauthClientId ? secretId : null,
        oauthScope: asked.oauthScope ?? null,
      }
    : { authSecretId: secretId }
}

async function executeRegister(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
  executor: PermissionExecutor,
  secretValue?: string,
  allowPrivate = false,
  /** The levels and tiers the owner left on the page (proposed-access.ts). */
  access: AccessRule[] = [],
  /** The limits the owner left on the page (lib/core/gate/proposals.ts). */
  limits: ServerLimits | null = null,
): Promise<CallToolResult> {
  const asked = readArgs(ctx, row) as RegisterArgs
  // Public addresses only, unless the owner ticked "Allow private addresses"
  // on a request flagged as private; whatever the stored arguments say.
  const flagged = registersPrivateAddress(asked)
  const publicOnly = !(allowPrivate && flagged && featureOn("privateAddresses"))

  // Another server of a definition shares what the owner was shown of it,
  // or nothing is made.
  if (
    asked.definition &&
    (await definitionBasis(ctx, asked.definition.id)) !== asked.definition.basis
  ) {
    throw new PcpError(
      "state",
      `${asked.definition.name} has changed since this was asked (or is gone), so nothing was added. The assistant can ask again.`,
    )
  }

  const secret = await secretForRegister(ctx, asked, secretValue)
  let created: { id: string; sync?: SyncResult }

  try {
    created = asked.endpoint
      ? await createApprovedEndpoint(ctx, {
          name: asked.name,
          description: asked.description,
          url: asked.url,
          authType: asked.authType,
          authUsername: asked.authUsername,
          authHeaderName: asked.authHeaderName,
          authValueTemplate: asked.authValueTemplate,
          authExtraHeaders: asked.authExtraHeaders,
          ...secretFields(asked, secret.id),
          ...(asked.signing ? { signing: asked.signing } : {}),
          endpoint: asked.endpoint,
          definitionId: asked.definition?.id ?? null,
          publicOnly,
        })
      : asked.mail
        ? await createMailAccount(ctx, {
            protocol: asked.mail.protocol,
            name: asked.name,
            description: asked.description,
            url: asked.url,
            smtpUrl: asked.mail.smtpUrl,
            readOnly: asked.mail.readOnly,
            mailFrom: asked.mail.mailFrom,
            authType: asked.authType as "basic" | "header" | "oauth",
            authUsername: asked.authUsername ?? null,
            ...secretFields(asked, secret.id),
          })
        : asked.calendar
          ? await createCalendarAccount(ctx, {
              name: asked.name,
              description: asked.description,
              url: asked.url,
              readOnly: asked.calendar.readOnly,
              authType: asked.authType as "basic" | "header" | "oauth",
              authUsername: asked.authUsername ?? null,
              ...secretFields(asked, secret.id),
            })
          : await createServer(ctx, {
              name: asked.name,
              url: asked.url,
              description: asked.description,
              // Signed requests are an API endpoint's alone (register-rules.ts).
              authType: asked.authType === "signed" ? "none" : asked.authType,
              authHeaderName: asked.authHeaderName,
              authValueTemplate: asked.authValueTemplate,
              authExtraHeaders: asked.authExtraHeaders,
              ...secretFields(asked, secret.id),
              // The address is the assistant's: public ones only, unless the
              // owner allowed private addresses as they agreed, or does so
              // on the server's page.
              publicOnly,
              definitionId: asked.definition?.id ?? null,
            })
  } catch (error) {
    // The secret was typed in for this server alone.
    if (secret.saved) {
      await deleteSecret(ctx, secret.saved.id).catch(() => {})
    }

    throw error
  }

  const { id } = created

  // The note the owner read, as their own.
  if (asked.note) {
    await setPersonalNote(ctx, "server", id, asked.note)
  }

  // The limits as the owner left them beside the approval.
  if (limits) {
    await writeServerLimits(ctx, id, limits)
  }

  // A token scoped to chosen servers reaches the one it just added.
  await addToReach(ctx, row.tokenId, { serverId: id })

  await db().permissionRequest.update({
    where: { id: row.id },
    data: { serverId: id },
  })

  const server = await getServer(ctx, id)
  const added = `Added ${server.name} as "${server.slug}"`
  // Its name, which the owner chose to keep; never its value.
  const saved = secret.saved
    ? ` The new secret is saved in PCP as "${secret.saved.name}".`
    : ""

  if (server.authType === "oauth") {
    // Its tools are read once the owner connects it: what they saved
    // applies to those, unless it has them already.
    const levels = await settleChosenAccess(ctx, {
      serverId: id,
      tokenId: row.tokenId,
      rules: access,
    })

    return connectResult(server, publicUrl, {
      lead: levels
        ? `${added}, with the levels and tiers the owner saved for its tools`
        : added,
    })
  }

  // An endpoint's tools were read from the text the owner just approved.
  const sync =
    created.sync ?? (await executor.syncTools(ctx, server, { publicUrl }))
  // Left public-only at a private address: the link to its switch, last.
  const leftPublic = flagged && server.publicOnly
  const linked = (message: string) =>
    leftPublic ? withPublicOnlyLink(message, server, publicUrl) : message
  // What the owner saved beside the approval: on the tools read now, or
  // once, on the first ones read later.
  const levels = await settleChosenAccess(ctx, {
    serverId: id,
    tokenId: row.tokenId,
    rules: access,
  })

  if (sync.status !== "ok") {
    return text(
      linked(
        `${added}, but its tools could not be read yet: ${sync.message}${levels ? ` ${levels}` : ""}${saved}`,
      ),
    )
  }

  const done = `${added} with ${sync.toolCount} tool${sync.toolCount === 1 ? "" : "s"}.${created.sync && sync.message ? ` ${sync.message}` : ""} ${levels ? `${levels.replace(/\.$/, "")}; search finds them.` : "They ask the owner the first time they are used; search finds them."}${saved}`

  // An endpoint's tools come from its schema, so they are there; its calls
  // are refused until the owner allows private addresses (never, hosted).
  const refused = featureOn("privateAddresses")
    ? "its calls are refused until the owner allows private addresses on its page."
    : `its calls are refused. ${notInEditionMessage("privateAddresses")}`

  return text(
    leftPublic && asked.endpoint
      ? linked(
          `${done} Its address is private and it reaches public addresses only, so ${refused}`,
        )
      : done,
  )
}

/**
 * A memory request: every answer does something (shares it, keeps it for
 * the assistant, discards it), so each one claims the row and records what
 * happened, as a call that ran does.
 */
async function decideMemory(
  ctx: VaultContext,
  row: Row,
  decision: MemoryDecision,
  publicUrl: string,
  { knockedBy, ...choice }: MemoryChoice & { knockedBy?: string },
): Promise<CallToolResult> {
  const claimed = await claim(row, {
    outcome: decision === "allow_once" ? "allowed" : "declined",
    knockedBy,
  })

  if (claimed.count !== 1) {
    return missedAnswer(ctx, row, publicUrl)
  }

  let outcome: { status: "executed" | "declined" | "failed"; text: string }

  try {
    outcome = await decideMemoryAsk(
      ctx,
      row.tokenId,
      { kind: row.kind, input: readArgs(ctx, row) } as MemoryAsk,
      decision,
      choice,
    )
  } catch (error) {
    outcome = {
      status: "failed",
      text: failureText("a memory request failed", row.id, error),
    }
  }

  const failed = outcome.status === "failed"

  await storeOutcome(row.id, () =>
    db().permissionRequest.update({
      where: { id: row.id },
      data: {
        status: outcome.status,
        resultIsError: failed,
        resultCiphertext: asBytes(
          encryptString(ctx.dek, outcome.text, `${aad(row.id)}:result`),
        ),
      },
    }),
  )

  return text(outcome.text, failed)
}

/**
 * Takes a waiting request for one answer: pending to running, once, however
 * many answers race for it (the owner's, a settled one's, the AI agent's),
 * and only as `row` was loaded: what runs is the row's own arguments, so a
 * change folded in since leaves it waiting. The answer that gets it stops
 * the AI agent's review of it. `outcome` is what the owner's phone is told;
 * the agent's claim can be given back, so approveByAgent says it once it
 * stands.
 */
async function claim(
  { id, argsHash }: Pick<Row, "id" | "argsHash">,
  {
    via = "web",
    outcome = "allowed",
    knockedBy,
  }: {
    via?: "web" | "agent"
    outcome?: "allowed" | "declined"
    /** The phone they knocked on, for an answer that came so. */
    knockedBy?: string
  } = {},
) {
  const claimed = await db().permissionRequest.updateMany({
    where: { id, argsHash, status: "pending", expiresAt: { gt: new Date() } },
    data: {
      status: "running",
      via: knockedBy ? "knock" : via,
      knockedBy: knockedBy ?? null,
      decidedAt: new Date(),
    },
  })

  if (claimed.count === 1) {
    stopReview(id)
    if (via === "web") noteRequestEnded(id, outcome)
  }

  return claimed
}

/** The owner's answer to a request an assistant changed since they read it. */
function changedSinceRead(): CallToolResult {
  return text(
    "The assistant added to this request while you had it open, so nothing was done. Read it again, then answer.",
    true,
  )
}

/**
 * What an answer that did not get its request comes to: the request was
 * changed under it and still waits, or it was answered or ended first.
 */
async function missedAnswer(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
): Promise<CallToolResult> {
  const now = await loadRow(ctx, { id: row.id, vaultId: ctx.vaultId })

  return now && isOpen(now) && now.argsHash !== row.argsHash
    ? changedSinceRead()
    : outcomeFromRow(ctx, row.id, publicUrl)
}

/** Closes a request without running it, as `row` was loaded (`claim`). */
async function finishUnrun(
  ctx: VaultContext,
  row: Row,
  publicUrl: string,
  message: string,
): Promise<CallToolResult> {
  const updated = await db().permissionRequest.updateMany({
    where: { id: row.id, argsHash: row.argsHash, status: "pending" },
    data: {
      status: "declined",
      via: "web",
      decidedAt: new Date(),
      resultCiphertext: asBytes(
        encryptString(ctx.dek, message, `${aad(row.id)}:result`),
      ),
    },
  })

  if (updated.count !== 1) {
    return missedAnswer(ctx, row, publicUrl)
  }

  stopReview(row.id)
  noteRequestEnded(row.id, "declined")
  return text(message)
}

export async function getPermissionView(
  ctx: VaultContext,
  id: string,
  { publicUrl, tokenId }: { publicUrl: string; tokenId?: string },
): Promise<PermissionView | null> {
  const row = await loadRow(ctx, {
    id,
    vaultId: ctx.vaultId,
    ...(tokenId ? { tokenId } : {}),
  })

  return row ? toView(ctx, row, publicUrl) : null
}

/**
 * A kept result a waiting call's arguments name, opened for the owner's
 * page (app/api/permissions/[id]/files/[result]/route.ts): only while the
 * request waits, only a result its arguments name, and only one of the
 * request's own token, still kept. Null for anything else, which the page
 * reads as gone.
 */
export async function openRequestFile(
  ctx: VaultContext,
  input: { permissionId: string; resultId: string },
  now = new Date(),
): Promise<OpenedResult | null> {
  const row = await db().permissionRequest.findFirst({
    where: { id: input.permissionId, vaultId: ctx.vaultId },
  })

  if (!row || !requestServes(row, readArgs(ctx, row), input.resultId, now)) {
    return null
  }

  // The owner's own page: no folder's level stands between them and it.
  return openResult(ctx, { tokenId: row.tokenId, id: input.resultId }, now, {
    as: "owner",
  })
}

/** A hand-over waiting for the owner, as its tab shows it in the tabs view. */
export type WaitingHandover = {
  id: string
  tabId: string
  /** The assistant's words: what it asks the owner to do in the tab. */
  message: string
  tokenName: string
  createdAt: string
  decisions: Array<{ value: PermissionDecision; label: string }>
}

/**
 * The hand-overs among `ids` (the requests asked about the open tabs) that
 * still wait for the owner, oldest first, with what each asks: the tabs
 * view shows them on their tabs and answers them through decidePermission,
 * as the request's own page would.
 */
export async function waitingHandovers(
  ctx: VaultContext,
  ids: string[],
): Promise<WaitingHandover[]> {
  if (ids.length === 0) {
    return []
  }

  const rows = await db()
    .permissionRequest.findMany({
      where: {
        ...waitingRequestsWhere(ctx),
        kind: "browser_handover",
        id: { in: ids },
      },
      include: ROW_INCLUDE,
      orderBy: WAITING_ORDER,
    })
    .then((rows) => rows.map((row) => named(ctx, row)))

  return rows.map((row) => {
    const ask = readArgs(ctx, row) as HandoverAsk

    return {
      id: row.id,
      tabId: ask.tabId,
      message: visible(ask.message),
      tokenName: row.token.name,
      createdAt: row.createdAt.toISOString(),
      decisions: decisionsFor("browser_handover"),
    }
  })
}

/**
 * A token's requests still waiting for an answer, oldest first, as the
 * bell and Home list them (owner-queue.ts).
 */
export async function listOpenPermissions(
  ctx: VaultContext,
  tokenId: string,
  publicUrl: string,
): Promise<PermissionView[]> {
  const rows = await db()
    .permissionRequest.findMany({
      where: waitingRequestsWhere(ctx, { tokenId }),
      include: ROW_INCLUDE,
      orderBy: WAITING_ORDER,
    })
    .then((rows) => rows.map((row) => named(ctx, row)))

  return Promise.all(rows.map((row) => toView(ctx, row, publicUrl)))
}

/** A request waiting for the owner, as the header's list shows it. */
export type PendingRequest = {
  id: string
  title: string
  tokenName: string
  createdAt: Date
  /** Where the owner answers it (owner-queue.ts `queueHref`). */
  href: string
}

/**
 * Every request in the vault still waiting for the owner, oldest first (the
 * order the owner is walked through them in, owner-queue.ts): how many
 * there are, and the first `limit` of them with their titles.
 */
export async function listPendingRequests(
  ctx: VaultContext,
  publicUrl: string,
  { limit = 10 }: { limit?: number } = {},
): Promise<{ total: number; requests: PendingRequest[] }> {
  // A revoked or expired token's requests can no longer be answered.
  const where = waitingRequestsWhere(ctx)
  const [total, rows] = await Promise.all([
    db().permissionRequest.count({ where }),
    db()
      .permissionRequest.findMany({
        where,
        include: ROW_INCLUDE,
        orderBy: WAITING_ORDER,
        take: limit,
      })
      .then((rows) => rows.map((row) => named(ctx, row))),
  ])
  const requests = await Promise.all(
    rows.map(async (row) => {
      const { title } = await summarizeRow(ctx, row, publicUrl)

      return {
        id: row.id,
        title: visible(title),
        tokenName: row.token.name,
        createdAt: row.createdAt,
        href: queueHref({
          source: "request",
          id: row.id,
          kind: row.kind as PermissionKind,
          tabId: handoverTab(ctx, row),
        }),
      }
    }),
  )

  return { total, requests }
}

/**
 * What an answer about one request says first when another session of the
 * token asked it: its outcome is then nothing for this one to go on with.
 * Null for its own, and where PCP cannot tell: the id came from somewhere,
 * most often the answer that asked.
 */
export function anotherSessionNote(
  scope: PermissionScope,
  request: Pick<PermissionView, "askedBy" | "asker">,
): string | null {
  switch (whoseRequest(scope, request)) {
    case "other":
      return "Another conversation using this access asked this, not yours: leave it to that one."
    case "apart":
      return "This was asked over another connection with this access: another session's, unless you asked it yourself before reconnecting or losing your session handle. If you did not, leave it to that one."
    default:
      return null
  }
}

/**
 * check_permission: where a request stands. While it is still waiting for
 * the owner, the call is held until they answer or `waitMs` pass.
 */
export async function checkPermission(
  scope: PermissionScope,
  id: string,
  { signal, waitMs }: { signal?: AbortSignal; waitMs?: number } = {},
): Promise<CallToolResult> {
  const look = () =>
    getPermissionView(scope.ctx, id, {
      publicUrl: scope.publicUrl,
      tokenId: scope.tokenId,
    })
  const first = await look()

  if (!first) {
    return text("There is no permission request with that id.", true)
  }

  // A request that is running finishes in a moment: wait for that too.
  const settled = (view: PermissionView | null) =>
    view && view.status !== "pending" && view.status !== "running" ? view : null
  const view =
    settled(first) ??
    (await waitForOwner(async () => settled(await look()), {
      signal,
      ms: waitMs,
    })) ??
    (await look()) ??
    first

  if (view.status === "pending") {
    return text(
      `Still waiting for the owner:\n\n${assistantSummary(view)}\n\nThey can answer until ${view.expiresAt.toISOString()}. Stop here, unless you are keeping this check waiting. ${nextMessageCheck(`check_permission with id "${view.id}" again`)} ${backgroundCheck("that check")}\n\n${linkLastText(view.url, view.title)}`,
    )
  }

  const outcome = outcomeOf(view)
  const said =
    outcome.content[0]?.type === "text" ? outcome.content[0].text : ""

  // Allowed, but the server it added still needs signing in to.
  if (view.connect) {
    const server = await getServer(scope.ctx, view.connect.serverId)
    const connect = connectResult(server, scope.publicUrl, {
      lead: "Not connected yet",
    })
    const next =
      connect.content[0]?.type === "text" ? connect.content[0].text : ""

    return { ...connect, content: [{ type: "text", text: `${said}\n${next}` }] }
  }

  // An OAuth server it added has been signed in to since: the outcome still
  // says it needs connecting, so say where it is now.
  const added =
    view.kind === "register" && view.serverId
      ? await db()
          .mcpServer.findFirst({
            where: { id: view.serverId, vaultId: scope.ctx.vaultId },
            include: { _count: { select: { tools: true } } },
          })
          .then((found) => found && openServer(scope.ctx, found))
      : null

  if (added?.authType === "oauth") {
    const server: ServerState = {
      id: added.id,
      name: added.name,
      slug: added.slug,
      connected: !needsConnecting(added),
      status: added.status,
      toolCount: added._count.tools,
    }

    return {
      content: [
        {
          type: "text",
          text: `${said}\nIt is connected now, with ${server.toolCount} tool${server.toolCount === 1 ? "" : "s"}.`,
        },
      ],
      structuredContent: { kind: "done", server },
    }
  }

  return outcome
}

/** One request in check_permission's answer to several. */
export type PermissionStatusEntry = {
  id: string
  /** "unknown" for an id that is not one of this token's requests. */
  status: string
  /** What it came to, as check_permission says it; only once answered. */
  outcome?: string
}

/**
 * check_permission with several ids: `any` returns as soon as one of them
 * is answered, `all` once none is waiting, either at `waitMs` (the owner
 * wait's cap) with every request's status as it stands. Each answered
 * request carries its outcome in full (`told` names those, for the
 * session's note); an id that is not this token's is listed as unknown.
 */
export async function checkPermissions(
  scope: PermissionScope,
  ids: string[],
  {
    mode = "any",
    signal,
    waitMs,
  }: { mode?: "any" | "all"; signal?: AbortSignal; waitMs?: number } = {},
): Promise<{
  entries: PermissionStatusEntry[]
  text: string
  told: string[]
}> {
  const unique = [...new Set(ids)]
  const looks = async () =>
    Promise.all(
      unique.map(
        async (id) =>
          [
            id,
            await getPermissionView(scope.ctx, id, {
              publicUrl: scope.publicUrl,
              tokenId: scope.tokenId,
            }),
          ] as const,
      ),
    )
  const open = (view: PermissionView | null) =>
    view !== null && (view.status === "pending" || view.status === "running")
  const ready = (views: Awaited<ReturnType<typeof looks>>) => {
    const known = views.filter(([, view]) => view !== null)
    const waiting = known.filter(([, view]) => open(view))

    if (known.length === 0) return views
    if (mode === "all") return waiting.length === 0 ? views : null
    return waiting.length < known.length ? views : null
  }
  const views =
    (await waitForOwner(async () => ready(await looks()), {
      signal,
      ms: waitMs,
    })) ?? (await looks())

  const entries: PermissionStatusEntry[] = []
  const told: string[] = []
  const lines: string[] = []
  const links: string[] = []
  const checks: string[] = []

  for (const [id, view] of views) {
    if (!view) {
      entries.push({ id, status: "unknown" })
      lines.push(`Request ${id}: there is no permission request with that id.`)
      continue
    }

    const note = anotherSessionNote(scope, view)
    if (note) lines.push(`Request ${id}: ${note}`)

    if (open(view)) {
      entries.push({ id, status: view.status })
      lines.push(
        `Request ${id}: ${
          view.status === "pending"
            ? `still waiting for the owner. ${assistantSummary(view)}`
            : stillRunningText(view)
        }`,
      )
      if (view.status === "pending") {
        links.push(markdownLink(view.title, view.url))
      }
    } else {
      const answer = await checkPermission(scope, id, { waitMs: 0 })
      const full = answer.content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim()
      const structured = answer.structuredContent as
        { kind?: unknown; url?: string; label?: string } | undefined

      // Allowed, but the server it added needs connecting: that is a link for
      // the owner, which goes last with the others, not in the middle.
      if (structured?.kind === "needs_owner" && structured.url) {
        // What came before the connect text, which carries its own link and
        // check: those go with the others below.
        const kept: string[] = []

        for (const line of full.split("\n")) {
          if (
            /needs (connecting|an OAuth client)|Not connected yet/.test(line)
          ) {
            const lead = line.match(/^(.*?): /)?.[1]
            if (lead && !/needs /.test(lead)) kept.push(lead)
            break
          }

          kept.push(line)
        }

        const said = kept.join("\n").trim()
        const server = view.connect
          ? await getServer(scope.ctx, view.connect.serverId)
          : null

        entries.push({
          id,
          status: view.status,
          outcome:
            `${said}${said ? "\n" : ""}The server it added needs connecting first (link below).`.trim(),
        })
        lines.push(
          `Request ${id} (${view.status}):\n${said}\nThe server it added needs connecting first (link below).`,
        )
        links.push(markdownLink(structured.label ?? view.title, structured.url))
        checks.push(
          nextMessageCheck(
            server
              ? `check_server with server "${server.slug}"`
              : "check_server",
            "it is still not connected",
          ),
        )
        continue
      }

      entries.push({ id, status: view.status, outcome: full })
      told.push(id)
      lines.push(`Request ${id} (${view.status}):\n${full}`)
    }
  }

  const waiting = entries.filter(
    (entry) => entry.status === "pending" || entry.status === "running",
  )

  if (links.length > 0 && waiting.length > 0) {
    checks.unshift(
      nextMessageCheck(
        `check_permission with ids ${JSON.stringify(waiting.map((entry) => entry.id))} again`,
      ),
      backgroundCheck("that check"),
    )
  }

  const tail =
    links.length > 0
      ? `\n\n${checks.join(" ")} ${OWNER_LINK_RULE} Hand these over as they are below.\n${links.join("\n")}`
      : ""

  return { entries, text: `${lines.join("\n\n")}${tail}`, told }
}

/** A request the owner answered, as the token that asked is told of it. */
export type AnsweredRequest = {
  id: string
  kind: PermissionKind
  title: string
  status: string
  decidedAt: Date
  /** What it came to, in a line: the first of check_permission's answer. */
  outcome: string
  /** This session asked it; false when another one may have. */
  own: boolean
  /** The helper of this session that asked it, by its name. */
  helper?: string
}

/** The most characters of an answered request's outcome line. */
const ANSWERED_OUTCOME_CHARS = 200

/**
 * The token's own requests the owner answered since `since` (allowed,
 * running or done, or declined; never one it withdrew or that closed),
 * newest first: `seen` names every one by id and time (up to
 * MAX_ANSWERED_SEEN, in one query on the token's rows), `answered` reads
 * the first `limit` of those not in `skip` in full, and `more` counts the
 * rest left out. Only reads.
 */
export async function listAnsweredRequests(
  scope: PermissionScope,
  {
    since,
    limit = MAX_ANSWERED_LISTED,
    skip,
    stillRunning,
  }: {
    since: Date
    limit?: number
    skip?: ReadonlySet<string>
    /** Told while running: skipped only while the request still runs. */
    stillRunning?: ReadonlySet<string>
  },
): Promise<{
  seen: { id: string; decidedAt: Date; status: string }[]
  answered: AnsweredRequest[]
  more: number
}> {
  const found = await db().permissionRequest.findMany({
    where: {
      vaultId: scope.ctx.vaultId,
      tokenId: scope.tokenId,
      status: { in: [...ANSWERED_STATUSES] },
      decidedAt: { gte: since },
      // Another conversation's answers are told to that one.
      ...maybeAskedBy(askerOfClient(scope.client)),
    },
    select: { id: true, decidedAt: true, status: true },
    orderBy: { decidedAt: "desc" },
    take: MAX_ANSWERED_SEEN,
  })
  const seen = found.map((row) => ({
    id: row.id,
    decidedAt: row.decidedAt ?? since,
    status: row.status,
  }))
  const fresh = seen.filter(
    (row) =>
      !skip?.has(row.id) &&
      !(row.status === "running" && stillRunning?.has(row.id)),
  )
  const picked = fresh.slice(0, Math.max(0, limit))

  if (picked.length === 0) {
    return { seen, answered: [], more: fresh.length }
  }

  const rows = await db()
    .permissionRequest.findMany({
      where: {
        id: { in: picked.map((row) => row.id) },
        vaultId: scope.ctx.vaultId,
        tokenId: scope.tokenId,
      },
      include: ROW_INCLUDE,
    })
    .then((rows) => rows.map((row) => named(scope.ctx, row)))
  const byId = new Map(rows.map((row) => [row.id, row]))
  const answered: AnsweredRequest[] = []

  for (const { id, decidedAt } of picked) {
    const row = byId.get(id)

    if (!row) {
      continue
    }

    const view = await toView(scope.ctx, row, scope.publicUrl)
    const said = outcomeOf(view).content.find((part) => part.type === "text")
    const line =
      said?.type === "text"
        ? (said.text
            .split("\n")
            .find((part) => part.trim())
            ?.trim() ?? "")
        : ""

    const clipped =
      line.length > ANSWERED_OUTCOME_CHARS
        ? `${line.slice(0, ANSWERED_OUTCOME_CHARS - 1).trimEnd()}…`
        : line
    // A call that ran names what it kept for the token, so the handles reach
    // it with the line (#149); the values stay in the results.
    const made =
      view.kind === "call" ? (readOutcome(scope.ctx, row)?.handles ?? []) : []
    const kept = made.length > 0 ? keptLine(made) : null

    answered.push({
      id,
      kind: view.kind,
      title: view.title,
      status: view.status,
      decidedAt,
      outcome: kept ? `${clipped} ${kept}` : clipped,
      own: whoseRequest(scope, view) === "own",
      ...helperNamed(scope, view),
    })
  }

  return { seen, answered, more: fresh.length - picked.length }
}

/** The helper of this session that asked, for an answer to name it by. */
function helperNamed(
  scope: PermissionScope,
  view: Pick<PermissionView, "askedBy" | "asker">,
): { helper?: string } {
  const name = view.asker?.helper?.name

  return name && !helperOf(scope.client) && whoseRequest(scope, view) === "own"
    ? { helper: name }
    : {}
}

/** Said of a request one of the session's helpers asked. */
const byHelper = (helper: string | undefined) =>
  helper ? `, asked by your helper "${helper}"` : ""

/** The handles a call made, as a short sentence for its answered line. */
function keptLine(handles: Array<{ path: string; id: string }>): string {
  const shown = handles.slice(0, MAX_KEPT_NAMED)
  const more =
    handles.length > shown.length
      ? `; and ${handles.length - shown.length} more`
      : ""

  return `Kept as results, each passed on as {"$result": "<id>"}: ${shown.map(({ path, id }) => `${path} → ${id}`).join("; ")}${more}.`
}

/** Handles an answered line names before "and N more". */
const MAX_KEPT_NAMED = 10

/** One answered request's line, as check_permission and the note say it. */
export function answeredLine(
  request: AnsweredRequest,
  now = new Date(),
): string {
  return `- ${request.id} (${request.kind}, answered ${ageText(now.getTime() - request.decidedAt.getTime())}${byHelper(request.helper)}): ${request.title} ${request.outcome}`
}

/**
 * How the note below starts: e2e/lib/mcp.ts reads past a text that starts
 * so, to the answer it is in front of.
 */
export const ANSWERED_NOTE_LEAD =
  "Answered by the owner since PCP last told you"

/** Before requests PCP cannot tell to be this session's. */
const PERHAPS_ANOTHERS =
  "Another session using this access may have asked these, PCP cannot tell. Act only on one whose id an answer to you gave when you asked; leave the others alone:"

/**
 * What a session's next answer says of requests the owner answered since
 * it last heard (clients/sessions.ts), once each; null for none.
 */
export function answeredNote(
  answered: AnsweredRequest[],
  more: number,
  now = new Date(),
): string | null {
  if (answered.length === 0 && more <= 0) {
    return null
  }

  const mine = answered.filter((request) => request.own)
  const perhaps = answered.filter((request) => !request.own)
  const lines = [
    ...mine.map((request) => answeredLine(request, now)),
    ...(perhaps.length > 0 ? [PERHAPS_ANOTHERS] : []),
    ...perhaps.map((request) => answeredLine(request, now)),
  ]
  const rest =
    more > 0
      ? [`- and ${more} more: check_permission with no id lists them.`]
      : []

  return `${ANSWERED_NOTE_LEAD} (check_permission with an id gives the whole outcome; none of them needs its link sent again):\n${[...lines, ...rest].join("\n")}`
}

/**
 * check_permission with no id: the token's own requests still waiting for
 * the owner, oldest first, each with its id, kind, title, age and link;
 * then those the owner answered in the last ANSWERED_WINDOW_MS, newest
 * first, each with its id, kind, title and outcome. Another conversation's
 * are left out; those that may be another session's are said apart. Only reads.
 */
export async function ownRequests(
  scope: PermissionScope,
  now = new Date(),
): Promise<{
  /** `own`: this session asked it; false when another one may have. */
  open: Array<PermissionView & { own: boolean; helper?: string }>
  answered: AnsweredRequest[]
  text: string
}> {
  const [all, { answered, more }] = await Promise.all([
    listOpenPermissions(scope.ctx, scope.tokenId, scope.publicUrl),
    listAnsweredRequests(scope, {
      since: new Date(now.getTime() - ANSWERED_WINDOW_MS),
    }),
  ])

  const open = all
    .map((view) => ({ ...view, whose: whoseRequest(scope, view) }))
    .filter((view) => view.whose !== "other")
    .map((view) => ({
      ...view,
      own: view.whose === "own",
      ...helperNamed(scope, view),
    }))
  const mine = open.filter((view) => view.own)
  const perhaps = open.filter((view) => !view.own)
  const openLine = (view: PermissionView & { helper?: string }) =>
    `- ${view.id} (${view.kind}, asked ${ageText(now.getTime() - view.createdAt.getTime())}${byHelper(view.helper)}): ${view.title}\n  ${markdownLink(view.title, view.url)}`
  const counted =
    mine.length === 0
      ? perhaps.length === 0
        ? "You have no requests waiting for the owner."
        : "PCP knows of no request waiting for the owner that is certainly yours."
      : `${
          mine.length === 1
            ? "1 request of yours is"
            : `${mine.length} requests of yours are`
        } waiting for the owner.`
  const waiting =
    open.length === 0
      ? counted
      : [
          `${counted} check_permission with an id says where one stands; withdraw_request with an id takes back one you no longer need. Hand a link to the owner as a markdown link with its label, never the bare address.`,
          ...(mine.length > 0 ? [mine.map(openLine).join("\n")] : []),
          ...(perhaps.length > 0
            ? [`${PERHAPS_ANOTHERS}\n${perhaps.map(openLine).join("\n")}`]
            : []),
        ].join("\n\n")

  if (answered.length === 0) {
    return { open, answered, text: waiting }
  }

  const listed = [
    ...answered.filter((request) => request.own),
    ...answered.filter((request) => !request.own),
  ].map((request) => answeredLine(request, now))
  const firstPerhaps = answered.filter((request) => request.own).length

  if (firstPerhaps < answered.length) {
    listed.splice(firstPerhaps, 0, PERHAPS_ANOTHERS)
  }

  const rest = more > 0 ? [`- and ${more} more, not listed.`] : []

  return {
    open,
    answered,
    text: `${waiting}\n\nAnswered by the owner in the last hour, newest first (check_permission with an id gives the whole outcome):\n${[...listed, ...rest].join("\n")}`,
  }
}

/** ownRequests' text, as check_permission with no id answers. */
export async function listOwnOpenRequests(
  scope: PermissionScope,
  now = new Date(),
): Promise<CallToolResult> {
  return text((await ownRequests(scope, now)).text)
}

/**
 * withdraw_request: the token takes back one of its own requests while it
 * still waits for the owner, in one update that an answer racing it either
 * wins first or finds closed. Nothing runs and nothing is written for it (a
 * memory to share stays unwritten, not kept for the assistant as the
 * owner's Not now does); a hand-over gives the tab back to the browser
 * tools. Another token's request reads as no request at all.
 */
export async function withdrawPermission(
  scope: PermissionScope,
  id: string,
): Promise<CallToolResult> {
  const where = { id, vaultId: scope.ctx.vaultId, tokenId: scope.tokenId }
  const row = await loadRow(scope.ctx, where)

  if (!row) {
    return text("There is no permission request with that id.", true)
  }

  if (isOpen(row) && (await closePendingRequests(where, "withdrawn")) === 1) {
    if (row.kind === "browser_handover") {
      await finishHandover(
        scope.ctx,
        (readArgs(scope.ctx, row) as HandoverAsk).tabId,
      ).catch((error) =>
        console.error("[permissions] giving a tab back failed", error),
      )
    }

    const { title } = await summarizeRow(scope.ctx, row, scope.publicUrl)

    return text(
      `Withdrawn: the owner no longer sees request ${row.id} (${visible(title)}), and nothing ran for it.`,
    )
  }

  // Not open, or answered while this looked: say how it stands.
  const status = ((await loadRow(scope.ctx, where)) ?? row).status
  const reason =
    status === "withdrawn"
      ? "You already withdrew this request."
      : status === "pending"
        ? "This request expired without an answer, so there is nothing to withdraw; nothing ran."
        : status === "closed"
          ? "This request was closed already (its tab was closed), so there is nothing to withdraw."
          : status === "running"
            ? "The owner allowed this request and it is running now, so it can no longer be withdrawn. Call check_permission with its id for the result."
            : "The owner already answered this request, so it can no longer be withdrawn. Call check_permission with its id for how it went."

  return text(reason, true)
}

/** How long ago, in the largest whole unit: "just now", "5 minutes ago". */
function ageText(ms: number): string {
  const minutes = Math.floor(ms / 60_000)

  if (minutes < 1) {
    return "just now"
  }

  const [amount, unit] =
    minutes < 60 ? [minutes, "minute"] : [Math.floor(minutes / 60), "hour"]

  return `${amount} ${unit}${amount === 1 ? "" : "s"} ago`
}

/**
 * A pending proposal of tool levels, with what its page shows: the tools
 * the token reaches and the proposed levels still about them. Null when
 * there is no such request or it is no longer open.
 */
export async function getAccessProposal(
  ctx: VaultContext,
  id: string,
  /** PCP's own tools, for tiers proposed for them (own-tool-tiers.ts). */
  ownTools: Parameters<typeof accessReview>[4] = [],
): Promise<
  (Awaited<ReturnType<typeof accessReview>> & { tokenId: string }) | null
> {
  const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })

  if (!row || row.kind !== "access" || !isOpen(row)) {
    return null
  }

  const input = readArgs(ctx, row) as AccessAsk["input"]
  const { levels, tiers = [], rules = [] } = input

  // Its page then says that the phone is gone, with "Not now" alone.
  if (input.phone && !(await phoneIsLive(ctx, input.phone))) {
    return null
  }

  const tokenId = accessTokenOf(input, row.tokenId)

  return {
    tokenId,
    ...(await accessReview(ctx, tokenId, levels, tiers, ownTools, rules)),
  }
}

/** A proposed push still waiting for the owner, for its review's page. */
export type OpenShareRequest = {
  id: string
  tokenName: string
  message: string
  repoId: string
  item: { kind: ItemKind; id: string }
}

/** The open repo_share request by its id, or null when there is none. */
export async function openShareRequest(
  ctx: VaultContext,
  id: string,
): Promise<OpenShareRequest | null> {
  const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })

  if (!row || row.kind !== "repo_share" || !isOpen(row)) {
    return null
  }

  const ask = readArgs(ctx, row) as RepoShareAsk

  return {
    id: row.id,
    tokenName: row.token.name,
    message: ask.message,
    repoId: ask.repoId,
    item: ask.item,
  }
}

/**
 * The owner's Confirm on the push's review of an assistant's proposal
 * (repo_share): pushes what the review shows, as every push does
 * (share-review.ts confirmShare: exactly what was shown, the personal-data
 * check for a public repository), naming the token in the commit; then the
 * request is done and the assistant hears what was pushed. A refusal (the
 * review changed since it opened, a hit not fixed or ticked) leaves the
 * request open. Only the signed-in owner's page calls this.
 */
export async function confirmProposedShare(
  ctx: VaultContext,
  id: string,
  {
    repoId,
    item,
    basis,
    acknowledged,
    publicUrl,
  }: {
    repoId: string
    item: { kind: ItemKind; id: string }
    basis: string
    acknowledged: string[]
    publicUrl: string
  },
): Promise<ShareResult> {
  const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })

  if (!row || row.kind !== "repo_share") {
    throw notFound("That request")
  }

  if (!isOpen(row)) {
    throw new PcpError(
      "state",
      "This request is no longer open, so nothing was pushed.",
    )
  }

  const ask = readArgs(ctx, row) as RepoShareAsk

  if (
    ask.repoId !== repoId ||
    ask.item.kind !== item.kind ||
    ask.item.id !== item.id
  ) {
    throw invalid("That is not the item this request is about.")
  }

  if (!tokenIsLive(row.token) || !row.token.manageEndpoints) {
    const message =
      "The token that asked is no longer valid, or may no longer manage endpoints, so nothing was pushed."
    await finishUnrun(ctx, row, publicUrl, message)
    throw new PcpError("state", message)
  }

  const result = await confirmShare(ctx, repoId, item, {
    basis,
    acknowledged,
    publicUrl,
    proposer: { by: "assistant", tokenName: row.token.name },
  })
  const claimed = await claim(row)

  if (claimed.count === 1) {
    const told = result.commit
      ? `The owner reviewed it and pushed ${ask.root} to ${ask.repo}, as commit ${result.commit.slice(0, 12)}.`
      : `The owner reviewed it; ${ask.root} in ${ask.repo} was the same already, so nothing new was pushed.`

    await storeOutcome(row.id, () =>
      db().permissionRequest.update({
        where: { id: row.id },
        data: {
          status: "executed",
          resultIsError: false,
          resultCiphertext: asBytes(
            encryptString(ctx.dek, told, `${aad(row.id)}:result`),
          ),
        },
      }),
    )
  }

  return result
}

/**
 * The owner saved a proposal of tool levels on its page: writes the levels
 * they chose there (the proposal, or what they made of it), once. Only the
 * signed-in owner's page calls this; nothing an assistant sends reaches it.
 * Throws when nothing was saved.
 */
export async function applyAccessRequest(
  ctx: VaultContext,
  id: string,
  levels: unknown,
  {
    publicUrl,
    tiers,
    rules,
    ownNames,
  }: {
    publicUrl: string
    /** The tiers the owner left on the page (only what changes). */
    tiers?: unknown
    /**
     * The rules for their AI agent the owner left on the page, one per
     * tool the proposal named (#254).
     */
    rules?: unknown
    /** PCP's own tools' names, for a tier chosen for one of them. */
    ownNames?: OwnToolNames
  },
): Promise<CallToolResult> {
  const row = await loadRow(ctx, { id, vaultId: ctx.vaultId })

  if (!row || row.kind !== "access") {
    throw notFound("That proposal")
  }

  if (!isOpen(row)) {
    throw new PcpError(
      "state",
      "This proposal was already answered or has expired. Nothing was saved.",
    )
  }

  if (!tokenIsLive(row.token)) {
    const message =
      "The token that asked is no longer valid, so no tool's level changed."
    await finishUnrun(ctx, row, publicUrl, message)
    throw new PcpError("state", message)
  }

  const asked = readArgs(ctx, row) as AccessAsk["input"]

  if (asked.phone && !(await phoneIsLive(ctx, asked.phone))) {
    const message =
      "The owner's phone this was for is no longer signed in, so no tool's level changed."
    await finishUnrun(ctx, row, publicUrl, message)
    throw new PcpError("state", message)
  }

  const tokenId = accessTokenOf(asked, row.tokenId)
  // Refused before the row is claimed, so the owner can fix it and save.
  const chosen = await checkAccessLevels(ctx, tokenId, levels)
  const chosenTiers = await checkAccessTiers(ctx, tokenId, tiers, ownNames)
  const chosenRules = await checkAccessRules(
    ctx,
    tokenId,
    rules,
    asked.rules ?? [],
  )
  const claimed = await claim(row)

  if (claimed.count !== 1) {
    throw new PcpError(
      "state",
      "This proposal was answered meanwhile. Nothing was saved.",
    )
  }

  let outcome: { failed: boolean; text: string }

  try {
    await writeSavedAccess(ctx, tokenId, {
      levels: chosen,
      tiers: chosenTiers,
      rules: chosenRules,
    })
    outcome = {
      failed: false,
      text: `${asked.phone ? `For the owner's phone "${asked.phone.name}": ` : ""}${describeSavedAccess(
        asked.levels,
        chosen,
        asked.tiers ?? [],
        chosenTiers,
        asked.rules ?? [],
        chosenRules,
      )}`,
    }
  } catch (error) {
    outcome = {
      failed: true,
      text: `${failureText("saving tool levels failed", row.id, error)} Nothing of this proposal was saved.`,
    }
  }

  await storeOutcome(row.id, () =>
    db().permissionRequest.update({
      where: { id: row.id },
      data: {
        status: outcome.failed ? "failed" : "executed",
        resultIsError: outcome.failed,
        resultCiphertext: asBytes(
          encryptString(ctx.dek, outcome.text, `${aad(row.id)}:result`),
        ),
      },
    }),
  )

  return text(outcome.text, outcome.failed)
}

/** Deletes requests a week past their expiry, answered or not. */
export async function prunePermissionRequests(
  now = new Date(),
): Promise<number> {
  const { count } = await db().permissionRequest.deleteMany({
    where: { expiresAt: { lt: new Date(now.getTime() - PERMISSION_KEEP_MS) } },
  })

  return count
}

/**
 * The answers kept for an identical call (reuseExecuted) once their while
 * is over, cleared from rows that stay for their outcome. Reads nothing.
 */
export async function pruneReusableAnswers(now = new Date()): Promise<number> {
  const { count } = await db().permissionRequest.updateMany({
    where: { reuseUntil: { lte: now } },
    data: { reuseUntil: null, resultJsonCiphertext: null },
  })

  return count
}
