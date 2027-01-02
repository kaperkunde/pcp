import { createHash } from "node:crypto"

import type { VaultContext } from "../context"
import { randomSecret } from "../crypto"
import {
  approveAuthorization,
  checkAuthorizationRequest,
} from "../oauth-server/authorize"
import { registerClient } from "../oauth-server/clients"
import { resolveAccessToken, tokenRequest } from "../oauth-server/tokens"
import { VOICE_APP_REDIRECT_URI } from "./app-identity"
import { voiceScope, type VoiceScope } from "./device-token"
import { DEVICE_CATALOGUE } from "./device/catalogue"
import { type Announcement, announceDevice } from "./device/server"
import {
  attachDevice,
  type DeviceAnswer,
  type DeviceToolCall,
  settleDeviceCall,
} from "./link"
import { VOICE_PROTOCOL, VOICE_PROTOCOL_HEADER } from "./limits"

/**
 * The voice app, for the tests: signs in as the real one does (registers,
 * the owner approves, the code becomes tokens), announces itself, holds a
 * stream open and answers its tools with what the test says.
 */

export const FAKE_PUBLIC_URL = "https://alice.pcp.gg"

export type FakePhone = {
  tokenId: string
  clientId: string
  accessToken: string
  scope: VoiceScope
  /** The headers of its requests. */
  headers: Record<string, string>
}

export async function signInPhone(
  ctx: VaultContext,
  {
    keys = false,
    name = "Phone",
    redirectUri = VOICE_APP_REDIRECT_URI,
    publicUrl = FAKE_PUBLIC_URL,
  }: {
    keys?: boolean
    name?: string
    redirectUri?: string
    publicUrl?: string
  } = {},
): Promise<FakePhone> {
  const verifier = randomSecret(32)
  const { client_id: clientId } = await registerClient({
    client_name: "PCP Voice",
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
  })
  const check = await checkAuthorizationRequest(
    {
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      scope: "voice offline_access",
    },
    publicUrl,
  )

  if (check.kind !== "ok") {
    throw new Error(`The phone's sign-in was refused: ${JSON.stringify(check)}`)
  }

  const { tokenId, redirect } = await approveAuthorization(
    ctx,
    check.request,
    { token: { name, allowAllServers: true } },
    publicUrl,
    { keys },
  )
  const tokens = await tokenRequest(
    {
      grant_type: "authorization_code",
      client_id: clientId,
      code: new URL(redirect).searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    },
    null,
    publicUrl,
  )
  const accessToken = tokens.access_token

  return {
    tokenId,
    clientId,
    accessToken,
    scope: voiceScope((await resolveAccessToken(accessToken))!, publicUrl)!,
    headers: {
      authorization: `Bearer ${accessToken}`,
      [VOICE_PROTOCOL_HEADER]: String(VOICE_PROTOCOL),
    },
  }
}

/** What an iPhone says of itself, every group granted unless said. */
export function announcement(
  over: Partial<Omit<Announcement, "capabilities">> & {
    capabilities?: Partial<Announcement["capabilities"]>
  } = {},
): Announcement {
  return {
    name: "iPhone",
    model: "iPhone 17 Pro",
    os: "iOS 26.4",
    app_version: "1.0 (1)",
    locale: "en-GB",
    time_zone: "Europe/Amsterdam",
    catalogue: DEVICE_CATALOGUE,
    session_log: true,
    ...over,
    capabilities: {
      time: "granted",
      location: "granted",
      calendar: "granted",
      reminders: "granted",
      photos: "granted",
      logs: "granted",
      ...over.capabilities,
    },
  }
}

export function announce(
  phone: Pick<FakePhone, "scope">,
  over?: Parameters<typeof announcement>[0],
) {
  return announceDevice(phone.scope, announcement(over))
}

/**
 * Opens the phone's stream: `answers` says what each tool answers (a value,
 * or a function of the call; a tool it leaves out never answers).
 */
export function openPhone(
  { scope }: Pick<FakePhone, "scope">,
  answers: Record<
    string,
    DeviceAnswer | ((call: DeviceToolCall) => DeviceAnswer)
  > = {},
) {
  const calls: DeviceToolCall[] = []
  const cancelled: string[] = []
  const close = attachDevice(scope.vaultId, scope.tokenId, {
    toolCall(call) {
      calls.push(call)
      const answer = answers[call.tool]

      if (answer) {
        queueMicrotask(() =>
          settleDeviceCall(
            scope.vaultId,
            scope.tokenId,
            call.call_id,
            typeof answer === "function" ? answer(call) : answer,
          ),
        )
      }
    },
    toolCancel: (callId) => cancelled.push(callId),
  })

  return { calls, cancelled, close }
}
