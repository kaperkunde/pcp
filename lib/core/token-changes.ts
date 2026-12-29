import { renameApiToken, requireLiveToken, revokeApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { invalid, isPcpError, PcpError } from "./errors"
import { hiddenCharacter } from "./memories"
import { visible } from "./permission-rules"
import { checkReason } from "./sign-in-changes"
import { groupableTokens, tokenByName } from "./token-group-changes"

/**
 * An assistant's proposal to rename one of the owner's tokens (rename_token)
 * or to revoke one (revoke_token), its own included, as a `token_change`
 * request. It always asks, whatever the token's levels, and is no tool call,
 * so the owner's AI agent never answers it. Tokens go by the names
 * list_token_groups answers; the owner's phone is not among them.
 *
 * Nothing else of a token is proposed here: what it may do and which servers
 * it reaches, a new one or a new expiry stay the owner's alone.
 */

/** As a token's name is refused past (api-tokens.ts). */
const MAX_TOKEN_NAME = 80

export type TokenChangeAsk = {
  action: "rename" | "revoke"
  tokenId: string
  /** Its name when the owner was asked: another one by then refuses. */
  tokenName: string
  /** The new name; rename only. */
  name: string | null
  /** Whether it is the asking token itself. */
  own: boolean
  reason: string
}

function newName(input: string): string {
  const name = input.trim()

  if (!name || [...name].length > MAX_TOKEN_NAME) {
    throw invalid(`Give a name of 1 to ${MAX_TOKEN_NAME} characters.`)
  }

  if (hiddenCharacter(name) || /[\r\n\u2028\u2029]/u.test(name)) {
    throw invalid("The name holds a character that does not show on screen.")
  }

  return name
}

/** The request for rename_token; null when the token has that name. */
export async function prepareTokenRename(
  ctx: VaultContext,
  askingId: string,
  args: { token: string; name: string; reason: string },
): Promise<TokenChangeAsk | null> {
  const reason = checkReason(args.reason)
  const name = newName(args.name)
  const tokens = await groupableTokens(ctx)
  const token = tokenByName(tokens, args.token)

  if (token.name === name) {
    return null
  }

  // Requests, the log and these tools tell tokens apart by name alone.
  if (tokens.some((each) => each.name === name)) {
    throw invalid(`Another token is called "${name}" already.`)
  }

  return {
    action: "rename",
    tokenId: token.id,
    tokenName: token.name,
    name,
    own: token.id === askingId,
    reason,
  }
}

/** The request for revoke_token. */
export async function prepareTokenRevoke(
  ctx: VaultContext,
  askingId: string,
  args: { token: string; reason: string },
): Promise<TokenChangeAsk> {
  const reason = checkReason(args.reason)
  const token = tokenByName(await groupableTokens(ctx), args.token)

  return {
    action: "revoke",
    tokenId: token.id,
    tokenName: token.name,
    name: null,
    own: token.id === askingId,
    reason,
  }
}

/** Why it can no longer be made as it was shown, or null. */
async function moved(
  ctx: VaultContext,
  ask: TokenChangeAsk,
): Promise<string | null> {
  try {
    await requireLiveToken(ctx, ask.tokenId)
  } catch (error) {
    if (isPcpError(error)) {
      return `The token "${ask.tokenName}" is gone or revoked`
    }

    throw error
  }

  const tokens = await groupableTokens(ctx)
  const token = tokens.find((each) => each.id === ask.tokenId)

  if (!token) {
    return `The token "${ask.tokenName}" expired`
  }

  if (token.name !== ask.tokenName) {
    return `The token "${ask.tokenName}" has another name now`
  }

  return ask.name !== null && tokens.some((each) => each.name === ask.name)
    ? `Another token is called "${ask.name}" now`
    : null
}

/** What the owner reads on the request's page. */
export async function describeTokenChangeAsk(
  ctx: VaultContext,
  ask: TokenChangeAsk,
  pending: boolean,
): Promise<{ title: string; lines: string[]; warning: string | null }> {
  const name = visible(ask.tokenName, { oneLine: true })
  const why = `Why, in the assistant's words: ${ask.reason}`
  const problem = pending ? await moved(ctx, ask) : null
  const stale =
    problem &&
    `${problem}, so this would change nothing: answer Not now, and the assistant can ask again.`

  if (ask.action === "rename") {
    return {
      title: `Rename the token "${name}"?`,
      lines: [
        `Name: ${name} → ${visible(ask.name ?? "", { oneLine: true })}`,
        why,
        "Nothing else changes: the assistant stays signed in, with what it may do now",
      ],
      warning: stale,
    }
  }

  const row = await db().apiToken.findFirst({
    where: { id: ask.tokenId, vaultId: ctx.vaultId },
    select: { lastUsedAt: true },
  })

  return {
    title: `Revoke the token "${name}"?`,
    lines: [
      `The assistant that uses "${name}" can no longer reach PCP, at once`,
      ...(ask.own ? ["It is the token of the assistant that asks this"] : []),
      `Last used: ${row?.lastUsedAt ? `${row.lastUsedAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : "never"}`,
      why,
      "Stays: its calls in the log, and its own memories and skills, which you can still read",
    ],
    warning:
      stale ||
      "This cannot be undone: to connect that assistant again you make it a new token.",
  }
}

/** The owner's yes: the change as shown, while the token is as it was. */
export async function applyTokenChange(
  ctx: VaultContext,
  ask: TokenChangeAsk,
): Promise<string> {
  const problem = await moved(ctx, ask)

  if (problem) {
    throw new PcpError(
      "state",
      `${problem}, so nothing changed. Read list_token_groups again and ask anew if it is still wanted.`,
    )
  }

  if (ask.action === "rename") {
    await renameApiToken(ctx, ask.tokenId, ask.name!)
    return `The token "${ask.tokenName}" is called "${ask.name}" now.`
  }

  await revokeApiToken(ctx, ask.tokenId)
  return `The token "${ask.tokenName}" is revoked: the assistant that used it no longer reaches PCP.`
}
