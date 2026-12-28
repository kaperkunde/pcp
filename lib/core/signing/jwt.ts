import {
  appStoreConnectAuth,
  createJwtAuth,
  createJwtBearerGrant,
  githubAppAuth,
  githubInstallationAuth,
  type HttpOptions,
  type TokenSource,
} from "@kaperkunde/jwt-auth"

import { readCapped } from "../openapi/http"
import { send, type SendOptions } from "../openapi/transport"
import { httpThrottle, type PcpThrottle } from "../throttle-signal"
import type { JwtConfig, JwtValues } from "./config"
import { MAX_JWT_ANSWER_BYTES } from "./limits"

/**
 * The bearer token of an API that wants a short-lived JWT signed with the
 * owner's private key. Making, signing and exchanging it is
 * @kaperkunde/jwt-auth's; this file only says which of its settings an
 * endpoint uses. The source it gives holds the private key, so it is made
 * for one call and let go: signer.ts keeps the token (token.ts), never the
 * source.
 */
export function jwtSource(
  config: JwtConfig,
  values: JwtValues,
  privateKey: string,
  /** The API's address: GitHub hands out installation tokens there. */
  apiUrl: string,
  fetch: NonNullable<HttpOptions["fetch"]>,
): TokenSource {
  const { keyId, issuer = "", subject, installationId = "" } = values

  switch (config.preset) {
    case "app-store-connect":
      return appStoreConnectAuth({
        keyId: keyId ?? "",
        privateKey,
        ...(issuer ? { issuerId: issuer } : { individual: true as const }),
      })
    case "github-app":
      return githubAppAuth({ appId: issuer, privateKey })
    case "github-installation":
      return githubInstallationAuth({
        appId: issuer,
        privateKey,
        installationId,
        apiUrl,
        fetch,
      })
    case "custom": {
      const jwt = {
        algorithm: config.algorithm,
        privateKey,
        keyId,
        issuer: issuer || undefined,
        subject,
        audience: config.audience,
        lifetimeSeconds: config.lifetime_s,
        backdateSeconds: config.backdate_s,
        claims: config.claims,
      }

      return config.exchange
        ? createJwtBearerGrant({
            ...jwt,
            tokenUrl: config.exchange.token_url,
            scope: config.exchange.scope,
            fetch,
          })
        : createJwtAuth(jwt)
    }
  }
}

/** What stopped a token request, or the API's "too many", from its answer. */
export type TokenRequestHeard = {
  error?: unknown
  throttle?: PcpThrottle | null
}

/**
 * How a JWT gets to the address that exchanges it: under the endpoint's own
 * address rule, without redirects, the answer read up to a bound. `reach`
 * (a service's way in, through its SSH server) is for the API's own origin
 * alone. `heard` gets what the package leaves out of its failures: why a
 * request did not go, and how long the API asked PCP to wait.
 */
export function tokenFetch(
  endpoint: { url: string; publicOnly: boolean },
  reach: Pick<SendOptions, "dial"> | undefined,
  heard: TokenRequestHeard,
): NonNullable<HttpOptions["fetch"]> {
  return async (url, init) => {
    try {
      const response = await send(
        url,
        {
          method: init.method,
          headers: Object.fromEntries(new Headers(init.headers)),
          body: init.body as string,
          signal: init.signal ?? undefined,
        },
        {
          publicOnly: endpoint.publicOnly,
          ...(new URL(url).origin === new URL(endpoint.url).origin
            ? reach
            : {}),
        },
      )
      const { status, headers } = response
      heard.throttle = httpThrottle(status, headers, "The token address")
      const { bytes } = await readCapped(response, MAX_JWT_ANSWER_BYTES)

      return new Response(bytes.length > 0 ? new Uint8Array(bytes) : null, {
        status,
        headers,
      })
    } catch (error) {
      heard.error = error
      throw error
    }
  }
}
