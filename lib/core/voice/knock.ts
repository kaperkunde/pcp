import { afterAnswer } from "../after-answer"
import { db } from "../db"
import { PcpError } from "../errors"
import {
  decidePermission,
  permissionUrl,
  readSpokenRequest,
  withPermission,
} from "../permissions"
import { appendRequestLog, KNOCK_LOG_TOOL } from "../request-log"
import { approvalOnPhone } from "./channel"
import type { VoiceScope } from "./device-token"
import { VoiceError } from "./errors"
import {
  knockKey,
  knockSigned,
  type KnockState,
  readKnock,
} from "./knock-trust"
import { MAX_SPOKEN_CHARS_PER_SECOND } from "./limits"

/**
 * The phone asks the owner to trust its knocks: a request of its own, which
 * only PCP's page answers. Asked again while it waits it is the same request,
 * for the newest key; nothing is asked for a key that is trusted already.
 */
export async function askForKnocks(
  scope: VoiceScope,
  publicKey: string,
): Promise<{ knock: KnockState; url: string | null }> {
  if (!knockKey(publicKey)) {
    throw new VoiceError(
      "validation",
      "public_key: not a P-256 public key (X9.63, 65 bytes, base64).",
      { field: "public_key" },
    )
  }

  if ((await readKnock(scope.ctx, scope.tokenId))?.publicKey === publicKey) {
    return { knock: "on", url: null }
  }

  await withPermission(
    {
      ctx: scope.ctx,
      tokenId: scope.tokenId,
      publicUrl: scope.publicUrl,
    },
    { kind: "knock_trust", input: { publicKey } },
  )
  const asked = await db().permissionRequest.findFirst({
    where: {
      vaultId: scope.vaultId,
      tokenId: scope.tokenId,
      kind: "knock_trust",
      status: "pending",
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  })

  if (!asked) {
    throw new PcpError("state", "The request was answered just now; ask again.")
  }

  return { knock: "ask", url: permissionUrl(scope.publicUrl, asked.id) }
}

/**
 * The owner approves the request their phone just read out, with two knocks:
 * once, as Allow once on PCP's page, and never with a standing rule.
 *
 * The phone signs a knock only when it read the request's facts out to the
 * end before it: that is what the signature says, and the one thing PCP takes
 * its word for. What PCP can tell, it checks: the key is the one the owner
 * trusts for this phone; this phone was sent the request, with the revision
 * it signs; that is still what the request asks, and comes to; all of it
 * could be read out, and there was time to. Anything else needs the page.
 */
export async function approveWithKnock(
  scope: VoiceScope,
  requestId: string,
  { revision, signature }: { revision: string; signature: string },
): Promise<void> {
  const started = Date.now()
  const { ctx, tokenId, vaultId, publicUrl } = scope
  const publicKey = (await readKnock(ctx, tokenId))?.publicKey

  if (!publicKey) {
    throw new VoiceError("forbidden", "The owner does not trust its knocks.")
  }

  if (!knockSigned(publicKey, requestId, revision, signature)) {
    throw new VoiceError("forbidden", "The knock's signature is wrong.")
  }

  const sent = approvalOnPhone(vaultId, tokenId, requestId)
  const now = sent && (await readSpokenRequest(ctx, requestId, publicUrl))

  if (!sent || !now) {
    throw new VoiceError("not_found", "This phone was sent no such request.")
  }

  if (revision !== sent.approval.revision || revision !== now.revision) {
    throw changed()
  }

  const onPage = (why: string) =>
    new VoiceError("forbidden", `${why} Answer it on PCP's page.`, {
      url: now.view.url,
    })

  if (!now.knock || !now.facts) {
    throw onPage("This request cannot be approved with a knock.")
  }

  const spoken = (now.facts.text.length / MAX_SPOKEN_CHARS_PER_SECOND) * 1_000

  if (started - sent.revisedAt < spoken) {
    throw onPage("This request cannot have been read out yet.")
  }

  const claimed = Promise.withResolvers<"claimed">()
  const deciding = decidePermission(ctx, requestId, "allow_once", {
    publicUrl,
    revision: now.view.revision,
    // As it was asked, which the facts say.
    always: now.view.memory?.always === true,
    knockedBy: tokenId,
    onClaimed: () => claimed.resolve("claimed"),
  })
  // What it allows may run for long: the phone hears that it was allowed, and
  // how it ends is on the request.
  const first = await Promise.race([deciding, claimed.promise])

  if (first === "claimed") {
    const ended = deciding.then(
      () => {},
      (error: unknown) =>
        console.error("[voice] a request approved with a knock failed", {
          id: requestId,
          error: error instanceof Error ? error.name : "unknown",
        }),
    )
    afterAnswer(() => ended)
  } else {
    // A memory's answer holds its request without saying so; else nothing did.
    const row = await db().permissionRequest.findFirst({
      where: { id: requestId, vaultId },
      select: { status: true, argsHash: true, knockedBy: true },
    })

    if (row?.knockedBy !== tokenId) {
      if (row?.status !== "pending") {
        throw new VoiceError("not_found", "This request is over.")
      }

      throw row.argsHash === now.view.revision
        ? onPage("This request cannot be approved with a knock.")
        : changed()
    }
  }

  await appendRequestLog({
    vaultId,
    dek: ctx.dek,
    tokenId,
    tool: KNOCK_LOG_TOOL,
    request: requestId,
    ok: true,
    ms: Date.now() - started,
  })
}

const changed = () =>
  new VoiceError("conflict", "The request changed since this was read out.")
