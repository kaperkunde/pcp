import type { AuthorizationRequest } from "../oauth-server/authorize"

/**
 * How PCP tells the voice app's sign-in from an assistant's. A client can
 * claim any name, so the name counts for nothing. Two things count:
 *
 * - it asks for the `voice` scope, which makes it a voice sign-in: the
 *   consent page offers to share the voice keys, and the token it makes is a
 *   phone's (api_token.voice_device), refused at /mcp;
 * - its return address is exactly the app's own, which is what the box
 *   starts ticked for. PCP sends the code nowhere else, so another client
 *   that copies the app's registration gets nothing.
 *
 * Neither writes anything: the owner's confirmed approval does.
 */

export const VOICE_SCOPE = "voice"

/** Where the app gets its code, and the one address PCP knows it by. */
export const VOICE_APP_REDIRECT_URI = "gg.pcp.voice:/oauth/callback"

/** The sign-in asks for the voice scope: the token it makes is a phone's. */
export function isVoiceSignIn(
  request: Pick<AuthorizationRequest, "scope">,
): boolean {
  return (request.scope ?? "").split(/\s+/).includes(VOICE_SCOPE)
}

/**
 * Whether "Share voice keys" starts ticked: for PCP's own app only, by its
 * return address, and as the owner left it for a phone that signs in again.
 * A token that has it on ticks nothing for a sign-in that goes elsewhere.
 */
export function voiceKeysStartTicked(
  request: Pick<AuthorizationRequest, "redirectUri">,
  token?: { voiceKeys: boolean },
): boolean {
  return isKnownVoiceApp(request) && (token?.voiceKeys ?? true)
}

/** The sign-in goes back to PCP's own voice app. */
export function isKnownVoiceApp(
  request: Pick<AuthorizationRequest, "redirectUri">,
): boolean {
  return request.redirectUri === VOICE_APP_REDIRECT_URI
}
