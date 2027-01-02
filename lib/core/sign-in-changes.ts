import { createHash } from "node:crypto"

import {
  DEFAULT_HEADER_NAME,
  DEFAULT_PASSWORD_RECIPE,
  DEFAULT_TOKEN_RECIPE,
  DEFAULT_VALUE_TEMPLATE,
  MAX_AUTH_HEADERS,
  SECRET_PLACEHOLDER,
  type PasswordRecipe,
} from "./constants"
import type { VaultContext } from "./context"
import { db } from "./db"
import {
  generateEndpointTools,
  storedSpec,
  updateEndpoint,
  type EndpointInput,
} from "./endpoints"
import { invalid, isPcpError, PcpError } from "./errors"
import { hiddenCharacter, withoutPresentation } from "./memories"
import type { OpenServer } from "./server-meta"
import { SECRET_META_SELECT, secretName } from "./secret-meta"
import {
  credentialUse,
  resolveSecretRef,
  type SecretRefUse,
} from "./secret-refs"
import {
  createSecret,
  deleteSecret,
  secretNameTaken,
  validateSecretName,
} from "./secrets"
import {
  extraAuthHeaders,
  getServer,
  kindNoun,
  updateServer,
  validateHeaderName,
  validateUsername,
  validateValueTemplate,
  type ServerInput,
} from "./servers"

/**
 * An assistant's proposal of a server's sign-in (#249): which secret an MCP
 * server or an API endpoint sends, in which header and form, a basic login's
 * user name, or an OAuth client, as a `sign_in_change` request
 * (change_sign_in). It always asks, whatever the token's levels. The page
 * shows the sign-in now and after in full, every secret by name, a new one
 * to be typed in there by the owner (the assistant never sees a value), and
 * the "also allows" of a stored secret outside its scope (secret-scope-
 * asks.ts). The owner's yes makes it through the owner's own update
 * (updateEndpoint, updateServer), which writes the credential columns and
 * leaves the server's tools, their levels and tiers, its groups and its note
 * as they are, and only while the sign-in is still as it was when asked
 * (`basis`). The address and public-only stay as they are.
 *
 * Not for a mail or calendar account (only the owner changes one), signed
 * requests (which secrets sign, and how, are the owner's), the Google
 * sign-in, or a server a service registered (its sign-in is the service's
 * variable): each refused before the owner is asked, saying where it is
 * changed.
 */

/** How long the reason may be: one line the owner reads whole. */
export const MAX_SIGN_IN_REASON = 300

export type SignInAuthType = "none" | "header" | "basic" | "oauth"

/** change_sign_in's arguments. */
export type SignInChangeArgs = {
  server: string
  auth_type: SignInAuthType
  secret?: string
  header_name?: string
  value_template?: string
  extra_headers?: Array<{
    secret: string
    header_name: string
    value_template?: string
  }>
  username?: string
  client_id?: string
  oauth_scope?: string
  reason: string
}

/** A secret a sign-in sends, by id and by its name when asked. */
type NamedSecretRef = { id: string; name: string }

/** A sign-in as a change makes it: ids for writing, names for showing. */
export type SignIn = {
  authType: SignInAuthType
  /**
   * header and basic: the secret sent; oauth: the client's secret. Null
   * for none, OAuth without a client secret, or the new one below.
   */
  secret: NamedSecretRef | null
  /** A secret PCP does not hold yet, typed in by the owner on the page. */
  newSecret: string | null
  headerName: string | null
  valueTemplate: string | null
  extraHeaders: Array<{
    secret: NamedSecretRef
    headerName: string
    valueTemplate: string
  }>
  username: string | null
  clientId: string | null
  scope: string | null
}

export type SignInChangeAsk = {
  serverId: string
  serverName: string
  serverSlug: string
  serverKind: "mcp" | "openapi"
  /** Where it sends the credential: shown, never changed. */
  url: string
  reason: string
  /** The sign-in now, in words, as the owner is shown it. */
  before: string
  after: SignIn
  /** The sign-in as it was when asked (signInBasis). */
  basis: string
}

/** The kinds whose sign-in an assistant may propose. */
const CHANGEABLE = new Set(["mcp", "openapi"])

/**
 * A key for the server's sign-in as it is now: its kind of sign-in, every
 * secret it sends and where, a login, an OAuth client and scope, and its
 * address. Any change to any of them (by the owner or another request)
 * changes it.
 */
export async function signInBasis(
  ctx: VaultContext,
  server: OpenServer,
): Promise<string> {
  const extras = await extraAuthHeaders(ctx, server.id)

  return createHash("sha256")
    .update(
      JSON.stringify([
        server.kind,
        server.url,
        server.authType,
        server.authSecretId,
        server.authHeaderName,
        server.authValueTemplate,
        server.authUsername,
        extras.map((extra) => [
          extra.secretId,
          extra.headerName,
          extra.valueTemplate,
        ]),
        server.oauthClientId,
        server.oauthClientSecretId,
        server.oauthScope,
        server.signKeyIdSecretId,
        server.signTokenSecretId,
        server.signTokenSecretSecretId,
      ]),
    )
    .digest("base64url")
    .slice(0, 22)
}

/** Why an assistant may not propose this server's sign-in, or null. */
async function notChangeable(server: OpenServer): Promise<string | null> {
  if (server.kind === "jmap" || server.kind === "imap") {
    return `${server.name} is a mail account: only the owner changes its sign-in, on its page in PCP.`
  }

  if (server.kind === "caldav") {
    return `${server.name} is a calendar account: only the owner changes its sign-in, on its page in PCP.`
  }

  if (!CHANGEABLE.has(server.kind)) {
    return `${server.name} is ${kindNoun(server.kind)}, which has no sign-in to change.`
  }

  if (server.authType === "google") {
    return `${server.name} signs in through the owner's Google account, which they manage on PCP's Google page.`
  }

  if (server.authType === "signed") {
    return `${server.name} signs its requests: which secrets sign them, and how, only the owner changes, on its page in PCP.`
  }

  const service = await db().serviceSpec.findFirst({
    where: { registeredId: server.id },
    select: { serverId: true },
  })

  if (service) {
    return `${server.name} was registered by a service, whose variable holds its secret: the owner changes it on the service's page. For an MCP server, change_service proposes another header or secret (mcp_auth, env_secrets).`
  }

  return null
}

/** A proposal's reason: one line the owner reads whole. */
export function checkReason(input: string): string {
  const reason = withoutPresentation(input).trim()
  const hidden = hiddenCharacter(reason)

  if (!reason) {
    throw invalid("Say why, in reason, in a line the owner reads.")
  }

  if (/[\r\n\u2028\u2029]/u.test(reason)) {
    throw invalid("Keep the reason on one line.")
  }

  if (hidden) {
    throw invalid(
      `The reason has a character that does not show on screen (${hidden}); write it in plain text.`,
    )
  }

  if ([...reason].length > MAX_SIGN_IN_REASON) {
    throw invalid(`Keep the reason to ${MAX_SIGN_IN_REASON} characters.`)
  }

  return reason
}

/** Names of the vault's secrets by id, as the vault spells them now. */
async function secretNames(
  ctx: VaultContext,
  ids: ReadonlyArray<string | null>,
): Promise<Map<string, string>> {
  const wanted = ids.filter((id): id is string => typeof id === "string")

  if (wanted.length === 0) {
    return new Map()
  }

  const rows = await db().secret.findMany({
    where: { vaultId: ctx.vaultId, id: { in: wanted } },
    select: SECRET_META_SELECT,
  })

  return new Map(rows.map((row) => [row.id, secretName(ctx, row)]))
}

/** The server's sign-in now, in the words the page shows. */
export async function signInNowWords(
  ctx: VaultContext,
  server: OpenServer,
): Promise<string> {
  const extras = await extraAuthHeaders(ctx, server.id)
  const names = await secretNames(ctx, [
    server.authSecretId,
    server.oauthClientSecretId,
    ...extras.map((extra) => extra.secretId),
  ])
  const named = (id: string | null) =>
    id ? (names.get(id) ?? "a secret that is gone") : null

  switch (server.authType) {
    case "header":
      return signInWords({
        authType: "header",
        secret: server.authSecretId
          ? { id: server.authSecretId, name: named(server.authSecretId)! }
          : null,
        newSecret: null,
        headerName: server.authHeaderName,
        valueTemplate: server.authValueTemplate,
        extraHeaders: extras.map((extra) => ({
          secret: { id: extra.secretId, name: named(extra.secretId)! },
          headerName: extra.headerName,
          valueTemplate: extra.valueTemplate,
        })),
        username: null,
        clientId: null,
        scope: null,
      })
    case "basic":
      return signInWords({
        authType: "basic",
        secret: server.authSecretId
          ? { id: server.authSecretId, name: named(server.authSecretId)! }
          : null,
        newSecret: null,
        headerName: null,
        valueTemplate: null,
        extraHeaders: [],
        username: server.authUsername,
        clientId: null,
        scope: null,
      })
    case "oauth":
      return signInWords({
        authType: "oauth",
        secret: server.oauthClientSecretId
          ? {
              id: server.oauthClientSecretId,
              name: named(server.oauthClientSecretId)!,
            }
          : null,
        newSecret: null,
        headerName: null,
        valueTemplate: null,
        extraHeaders: [],
        username: null,
        clientId: server.oauthClientId,
        scope: server.oauthScope,
      })
    case "signed":
      return "Signed requests"
    case "google":
      return "Your Google account"
    default:
      return "No credential: PCP sends nothing to sign in"
  }
}

/** A sign-in in words, every secret by name. */
export function signInWords(signIn: SignIn): string {
  const secret = signIn.newSecret
    ? `a new secret "${signIn.newSecret}", which you type in here`
    : signIn.secret
      ? `your secret "${signIn.secret.name}"`
      : null

  switch (signIn.authType) {
    case "none":
      return "No credential: PCP sends nothing to sign in"
    case "header": {
      const extras = signIn.extraHeaders.map(
        (extra) =>
          `, and your secret "${extra.secret.name}" in the ${extra.headerName} header as ${extra.valueTemplate}`,
      )

      return `${secret ?? "a secret"} in the ${signIn.headerName} header as ${signIn.valueTemplate}${extras.join("")}`
    }
    case "basic":
      return `The user name "${signIn.username}" with ${secret ?? "a secret"} as its password (HTTP Basic)`
    case "oauth":
      return `OAuth, ${
        signIn.clientId
          ? `with the client ${signIn.clientId}${secret ? ` and ${secret} as its client secret` : ", without a client secret"}`
          : "with PCP registering itself where the provider lets it"
      }${signIn.scope ? `, asking for the scope "${signIn.scope}"` : ""}; you connect it on its page once you agree`
  }
}

/** A secret named for the sign-in: one the owner holds, or a new one. */
async function namedSecret(
  ctx: VaultContext,
  server: OpenServer,
  name: string,
  use: SecretRefUse,
): Promise<{ secret: NamedSecretRef | null; newSecret: string | null }> {
  const named = name.trim()
  const found = await resolveSecretRef(ctx, named, {
    ...use,
    consumer: { id: server.id, name: server.name },
    scope: "ask",
  })

  if (found) {
    return { secret: { id: found.id, name: found.name }, newSecret: null }
  }

  // A name PCP holds for something of its own (an OAuth sign-in, an SSH
  // key) is neither reused nor written over.
  if (await secretNameTaken(ctx, named)) {
    throw invalid(
      `"${named}" is a secret PCP keeps for something else, which a sign-in cannot send. Name one of the owner's text secrets (list_secrets), or a new name for the owner to type in.`,
    )
  }

  const problem = validateSecretName(named)

  if (problem) {
    throw invalid(`The secret's name: ${problem}`)
  }

  return { secret: null, newSecret: named }
}

/**
 * The secret a sign-in sends, from the arguments: the one named, or left
 * out, the one it sends now where it sends one of that use.
 */
async function sentSecret(
  ctx: VaultContext,
  server: OpenServer,
  given: string | undefined,
  use: SecretRefUse,
  keep: string | null,
): Promise<{ secret: NamedSecretRef | null; newSecret: string | null }> {
  if (given !== undefined && given.trim()) {
    return namedSecret(ctx, server, given, use)
  }

  if (keep) {
    const names = await secretNames(ctx, [keep])
    const name = names.get(keep)

    if (name) {
      return { secret: { id: keep, name }, newSecret: null }
    }
  }

  return { secret: null, newSecret: null }
}

/** One line of the owner's choosing: a header value, a scope. */
function oneLine(value: string, what: string, max: number): string {
  const trimmed = value.trim()

  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw invalid(`The ${what} cannot have line breaks or control characters.`)
  }

  if (trimmed.length > max) {
    throw invalid(`The ${what} is too long.`)
  }

  return trimmed
}

/** The sign-in the arguments ask for, checked, over the one it has now. */
async function proposedSignIn(
  ctx: VaultContext,
  server: OpenServer,
  args: SignInChangeArgs,
): Promise<SignIn> {
  const authType = args.auth_type
  const now = server.authType
  const headerArgs =
    args.header_name !== undefined ||
    args.value_template !== undefined ||
    args.extra_headers !== undefined

  if (!["none", "header", "basic", "oauth"].includes(authType)) {
    throw invalid(
      "auth_type is none, header, basic or oauth. Signed requests are changed by the owner, on the endpoint's page.",
    )
  }

  if (authType !== "header" && headerArgs) {
    throw invalid(
      "header_name, value_template and extra_headers are for auth_type header.",
    )
  }

  if (authType !== "basic" && args.username !== undefined) {
    throw invalid("username is for auth_type basic.")
  }

  if (
    authType !== "oauth" &&
    (args.client_id !== undefined || args.oauth_scope !== undefined)
  ) {
    throw invalid("client_id and oauth_scope are for auth_type oauth.")
  }

  const empty: SignIn = {
    authType,
    secret: null,
    newSecret: null,
    headerName: null,
    valueTemplate: null,
    extraHeaders: [],
    username: null,
    clientId: null,
    scope: null,
  }

  if (authType === "none") {
    if (args.secret !== undefined) {
      throw invalid("With auth_type none nothing is sent: leave secret out.")
    }

    return empty
  }

  if (authType === "basic") {
    if (server.kind === "mcp") {
      throw invalid(
        "An MCP server sends a secret in a header or signs in with OAuth. Basic authentication, a user name and a password, is for an API.",
      )
    }

    const username =
      args.username !== undefined
        ? validateUsername(args.username)
        : now === "basic" && server.authUsername
          ? server.authUsername
          : null

    if (!username) {
      throw invalid("Pass the user name the password goes with in username.")
    }

    const sent = await sentSecret(
      ctx,
      server,
      args.secret,
      { kind: "basic" },
      now === "basic" ? server.authSecretId : null,
    )

    if (!sent.secret && !sent.newSecret) {
      throw invalid("Name the secret that holds the password in secret.")
    }

    return { ...empty, ...sent, username }
  }

  if (authType === "header") {
    const headerName = validateHeaderName(
      args.header_name ??
        (now === "header" && server.authHeaderName
          ? server.authHeaderName
          : DEFAULT_HEADER_NAME),
    )
    const valueTemplate = validateValueTemplate(
      args.value_template?.trim() ||
        (now === "header" && server.authValueTemplate
          ? server.authValueTemplate
          : DEFAULT_VALUE_TEMPLATE),
    )
    const sent = await sentSecret(
      ctx,
      server,
      args.secret,
      { kind: "header" },
      now === "header" ? server.authSecretId : null,
    )

    if (!sent.secret && !sent.newSecret) {
      throw invalid("Name the secret to send in secret.")
    }

    const extraHeaders: SignIn["extraHeaders"] = []
    const names = new Set([headerName.toLowerCase()])

    if (args.extra_headers !== undefined) {
      if (args.extra_headers.length + 1 > MAX_AUTH_HEADERS) {
        throw invalid(
          `A server can be sent at most ${MAX_AUTH_HEADERS} headers with secrets.`,
        )
      }

      for (const extra of args.extra_headers) {
        const extraName = validateHeaderName(extra.header_name)

        if (names.has(extraName.toLowerCase())) {
          throw invalid(`The ${extraName} header is named twice.`)
        }

        names.add(extraName.toLowerCase())
        const found = await namedSecret(ctx, server, extra.secret, {
          kind: "header",
        })

        // Only the first header's secret can be typed in on PCP's page.
        if (!found.secret) {
          throw invalid(
            `No secret called "${extra.secret.trim()}". A further header sends a secret the owner already stored: ask for it with request_secret, then propose again with its name.`,
          )
        }

        extraHeaders.push({
          secret: found.secret,
          headerName: extraName,
          valueTemplate: validateValueTemplate(
            extra.value_template?.trim() || SECRET_PLACEHOLDER,
          ),
        })
      }
    } else if (now === "header") {
      // Left out, the further headers it sends now stay.
      const kept = await extraAuthHeaders(ctx, server.id)
      const keptNames = await secretNames(
        ctx,
        kept.map((extra) => extra.secretId),
      )

      for (const extra of kept) {
        const name = keptNames.get(extra.secretId)

        if (!name || names.has(extra.headerName.toLowerCase())) {
          continue
        }

        names.add(extra.headerName.toLowerCase())
        extraHeaders.push({
          secret: { id: extra.secretId, name },
          headerName: extra.headerName,
          valueTemplate: extra.valueTemplate,
        })
      }
    }

    return { ...empty, ...sent, headerName, valueTemplate, extraHeaders }
  }

  // OAuth: the client the owner made with the provider, or none (PCP
  // registers itself where it may); its secret, stored or typed in.
  const clientId =
    args.client_id !== undefined
      ? oneLine(args.client_id, "client ID", 500) || null
      : now === "oauth"
        ? server.oauthClientId
        : null
  const scope =
    args.oauth_scope !== undefined
      ? oneLine(args.oauth_scope, "scope", 4000) || null
      : now === "oauth"
        ? server.oauthScope
        : null

  if (args.secret !== undefined && !clientId) {
    throw invalid(
      "A client secret goes with a client ID: pass client_id, or leave secret out for PCP to register itself.",
    )
  }

  const sent = clientId
    ? await sentSecret(
        ctx,
        server,
        args.secret,
        { kind: "oauth_client" },
        now === "oauth" && clientId === server.oauthClientId
          ? server.oauthClientSecretId
          : null,
      )
    : { secret: null, newSecret: null }

  if (server.kind === "openapi") {
    // The sign-in and token addresses are the schema's oauth2 flow: one
    // the schema lacks is refused now, not after the owner agreed.
    const stored = await storedSpec(ctx, server.id)

    if (!stored) {
      throw invalid("PCP has no copy of this endpoint's schema to sign in by.")
    }

    const generated = generateEndpointTools(stored.text, {
      readOnly: server.readOnly,
      authHeaderNames: [],
      patches: stored.patches,
    })

    if (!generated.oauth.flow) {
      throw invalid(
        generated.oauth.problem ??
          "The schema declares no OAuth sign-in (an oauth2 security scheme with an authorizationCode flow). Add one with update_endpoint's add_patches first, or send a secret in a header.",
      )
    }
  }

  return { ...empty, ...sent, clientId, scope }
}

/** Whether a proposed sign-in is the one the server has now. */
function sameAsNow(
  server: OpenServer,
  extras: Awaited<ReturnType<typeof extraAuthHeaders>>,
  after: SignIn,
): boolean {
  if (after.newSecret || after.authType !== server.authType) {
    return false
  }

  switch (after.authType) {
    case "none":
      return true
    case "header":
      return (
        after.secret?.id === server.authSecretId &&
        after.headerName === server.authHeaderName &&
        after.valueTemplate === server.authValueTemplate &&
        JSON.stringify(
          after.extraHeaders.map((extra) => [
            extra.secret.id,
            extra.headerName,
            extra.valueTemplate,
          ]),
        ) ===
          JSON.stringify(
            extras.map((extra) => [
              extra.secretId,
              extra.headerName,
              extra.valueTemplate,
            ]),
          )
      )
    case "basic":
      return (
        after.secret?.id === server.authSecretId &&
        after.username === server.authUsername
      )
    case "oauth":
      return (
        after.clientId === server.oauthClientId &&
        (after.secret?.id ?? null) === server.oauthClientSecretId &&
        after.scope === server.oauthScope
      )
  }
}

/**
 * The request for change_sign_in, or why not in words: refused before the
 * owner is asked, nothing written. Null when it would change nothing.
 */
export async function prepareSignInChange(
  ctx: VaultContext,
  serverId: string,
  args: SignInChangeArgs,
): Promise<{ ask: SignInChangeAsk } | { refused: string } | null> {
  try {
    const server = await getServer(ctx, serverId)
    const refusal = await notChangeable(server)

    if (refusal) {
      return { refused: `${refusal} Nothing was asked.` }
    }

    const reason = checkReason(args.reason)
    const after = await proposedSignIn(ctx, server, args)

    if (sameAsNow(server, await extraAuthHeaders(ctx, server.id), after)) {
      return null
    }

    return {
      ask: {
        serverId: server.id,
        serverName: server.name,
        serverSlug: server.slug,
        serverKind: server.kind as "mcp" | "openapi",
        url: server.url,
        reason,
        before: await signInNowWords(ctx, server),
        after,
        basis: await signInBasis(ctx, server),
      },
    }
  } catch (error) {
    if (isPcpError(error)) {
      return { refused: error.message }
    }

    throw error
  }
}

/** The use of the secret a sign-in names, for its new secret's field. */
export function signInSecretUse(after: SignIn): SecretRefUse {
  return credentialUse({ authType: after.authType })
}

/** The new secret a pending change asks the owner to type in, or null. */
export function signInNewSecret(ask: SignInChangeAsk): {
  name: string
  clientId: string | null
  login: string | null
  use: SecretRefUse
  defaultRecipe: PasswordRecipe | null
} | null {
  if (!ask.after.newSecret) {
    return null
  }

  return {
    name: ask.after.newSecret,
    clientId: ask.after.authType === "oauth" ? ask.after.clientId : null,
    login: ask.after.authType === "basic" ? ask.after.username : null,
    use: signInSecretUse(ask.after),
    // An OAuth client's secret is the provider's to issue.
    defaultRecipe:
      ask.after.authType === "oauth"
        ? null
        : ask.after.authType === "basic"
          ? DEFAULT_PASSWORD_RECIPE
          : DEFAULT_TOKEN_RECIPE,
  }
}

/** The stored secrets a change would have the server send. */
export function signInNamedSecretIds(ask: SignInChangeAsk): string[] {
  return [
    ...(ask.after.secret ? [ask.after.secret.id] : []),
    ...ask.after.extraHeaders.map((extra) => extra.secret.id),
  ]
}

/** What the owner reads on the request's page. */
export async function describeSignInChangeAsk(
  ctx: VaultContext,
  ask: SignInChangeAsk,
  pending: boolean,
): Promise<{ title: string; lines: string[]; warning: string | null }> {
  let stale = false

  if (pending) {
    const server = await getServer(ctx, ask.serverId).catch(() => null)
    stale = !server || (await signInBasis(ctx, server)) !== ask.basis
  }

  const noun = ask.serverKind === "openapi" ? "API endpoint" : "MCP server"

  return {
    title: `Change how PCP signs in to ${ask.serverName}`,
    lines: [
      `${ask.serverName} (${ask.serverSlug}), an ${noun} at ${ask.url}: the address stays as it is`,
      `Now: ${ask.before}`,
      `After: ${signInWords(ask.after)}`,
      ...(ask.after.secret || ask.after.extraHeaders.length > 0
        ? [
            "PCP sends your secrets only to that address; the assistant never sees a value",
          ]
        : []),
      `Why, in the assistant's words: ${ask.reason}`,
      "Its tools, their levels and tiers, its groups and its note stay as they are",
    ],
    warning: stale
      ? `${ask.serverName}'s sign-in changed since the assistant asked, so this would change nothing: answer Not now, and the assistant can ask again.`
      : null,
  }
}

/**
 * The owner's yes: the sign-in as they were shown it, made through the
 * owner's own update of the server, over the sign-in as it was when asked.
 * `secretValue` is the new secret's value, typed in on the page or made
 * there; `made` gets the server's id, for the "also allows" it keeps.
 */
export async function applySignInChange(
  ctx: VaultContext,
  ask: SignInChangeAsk,
  {
    secretValue,
    syncTools,
  }: {
    secretValue?: string
    /** Reads an MCP server's tools again once its sign-in changed. */
    syncTools: (
      server: OpenServer,
    ) => Promise<{ status: string; message: string }>
  },
): Promise<string> {
  const server = await getServer(ctx, ask.serverId).catch(() => null)

  if (!server) {
    throw new PcpError(
      "state",
      `${ask.serverName} is gone, so nothing changed.`,
    )
  }

  if ((await signInBasis(ctx, server)) !== ask.basis) {
    throw new PcpError(
      "state",
      `${server.name}'s sign-in changed since this was asked, so nothing changed. Ask again with change_sign_in if it is still wanted.`,
    )
  }

  const after = ask.after
  let secretId = after.secret?.id ?? null
  let made: string | null = null

  if (after.newSecret) {
    // The owner may have added it by that name since; else it is the value
    // they typed in or had made on the page.
    const found = await resolveSecretRef(ctx, after.newSecret, {
      ...signInSecretUse(after),
      consumer: { id: server.id, name: server.name },
      scope: "granted",
    })

    if (found) {
      secretId = found.id
    } else {
      if (!secretValue) {
        throw invalid(`Enter the value of "${after.newSecret}".`)
      }

      ;({ id: secretId } = await createSecret(ctx, {
        name: after.newSecret,
        value: secretValue,
        description:
          after.authType === "oauth"
            ? `Client secret for the OAuth client ${after.clientId} of ${server.name}.`
            : after.authType === "basic"
              ? `The password for ${after.username} at ${server.name}.`
              : `Sent to ${server.name} in the ${after.headerName} header.`,
      }))
      made = secretId
    }
  }

  const auth = {
    authType: after.authType,
    authHeaderName: after.authType === "header" ? after.headerName : null,
    authValueTemplate: after.authType === "header" ? after.valueTemplate : null,
    authSecretId:
      after.authType === "header" || after.authType === "basic"
        ? secretId
        : null,
    authUsername: after.authType === "basic" ? after.username : null,
    authExtraHeaders: after.extraHeaders.map((extra) => ({
      secretId: extra.secret.id,
      headerName: extra.headerName,
      valueTemplate: extra.valueTemplate,
    })),
    oauthClientId: after.authType === "oauth" ? after.clientId : null,
    oauthClientSecretId: after.authType === "oauth" ? secretId : null,
    oauthScope: after.authType === "oauth" ? after.scope : null,
    // Kept as the owner set them: an assistant does not propose them.
    oauthAuthorizeParams:
      after.authType === "oauth" && server.authType === "oauth"
        ? server.oauthAuthorizeParams
        : null,
  }
  let tools = ""

  try {
    if (server.kind === "openapi") {
      const input: EndpointInput = {
        name: server.name,
        description: server.description,
        // The address the owner was shown, so the credential goes there
        // and nowhere the schema says.
        baseUrl: server.url,
        specSource: server.specSource === "upload" ? "upload" : "url",
        specUrl: server.specUrl,
        readOnly: server.readOnly,
        ...auth,
      }
      const { sync } = await updateEndpoint(ctx, server.id, input)

      tools = ` ${sync.toolCount} tool${sync.toolCount === 1 ? "" : "s"}, as before.`
    } else {
      const input: ServerInput = {
        name: server.name,
        url: server.url,
        description: server.description,
        ...auth,
        authType: after.authType as ServerInput["authType"],
      }
      const { reconnect } = await updateServer(ctx, server.id, input)

      if (reconnect && after.authType !== "oauth") {
        const sync = await syncTools(await getServer(ctx, server.id))

        tools =
          sync.status === "ok"
            ? " Its tools were read again."
            : ` ${sync.message}`
      }
    }
  } catch (error) {
    if (made) {
      await deleteSecret(ctx, made).catch(() => {})
    }

    throw error
  }

  return `Changed how PCP signs in to ${server.name}: ${signInWords({
    ...after,
    newSecret: null,
    secret: after.newSecret
      ? { id: secretId!, name: after.newSecret }
      : after.secret,
  }).replace(/; you connect it on its page once you agree$/, "")}.${tools}${
    after.authType === "oauth"
      ? " It signs in with OAuth once the owner connects it on its page."
      : ""
  } Its tools' levels and tiers, its groups and its note stay as they were.`
}
