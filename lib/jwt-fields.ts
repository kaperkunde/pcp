import type { JwtConfig, JwtValues } from "@/lib/core/signing/config"

export type JwtPreset = JwtConfig["preset"]

/** The JWT fields of the endpoint form (components/jwt-auth-fields.tsx). */
export type JwtFieldValues = {
  jwtPreset: JwtPreset
  jwtAlgorithm: string
  jwtAudience: string
  jwtLifetime: string
  jwtBackdate: string
  /** Indented JSON; empty for none. */
  jwtClaims: string
  jwtUse: string
  jwtTokenUrl: string
  jwtScope: string
  jwtKeyId: string
  jwtIssuer: string
  jwtSubject: string
  jwtInstallationId: string
}

export const EMPTY_JWT: JwtFieldValues = {
  jwtPreset: "app-store-connect",
  jwtAlgorithm: "RS256",
  jwtAudience: "",
  jwtLifetime: "",
  jwtBackdate: "",
  jwtClaims: "",
  jwtUse: "bearer",
  jwtTokenUrl: "",
  jwtScope: "",
  jwtKeyId: "",
  jwtIssuer: "",
  jwtSubject: "",
  jwtInstallationId: "",
}

/** An endpoint's stored settings as the form shows them. */
export function jwtFieldValues(
  config: JwtConfig | null,
  values: JwtValues,
): JwtFieldValues {
  const custom = config?.preset === "custom" ? config : null

  return {
    ...EMPTY_JWT,
    ...(config ? { jwtPreset: config.preset } : {}),
    ...(custom
      ? {
          jwtAlgorithm: custom.algorithm,
          jwtAudience: custom.audience ?? "",
          jwtLifetime: String(custom.lifetime_s ?? ""),
          jwtBackdate: String(custom.backdate_s ?? ""),
          jwtClaims: custom.claims
            ? JSON.stringify(custom.claims, null, 2)
            : "",
          jwtUse: custom.exchange ? "exchange" : "bearer",
          jwtTokenUrl: custom.exchange?.token_url ?? "",
          jwtScope: custom.exchange?.scope ?? "",
        }
      : {}),
    jwtKeyId: values.keyId ?? "",
    jwtIssuer: values.issuer ?? "",
    jwtSubject: values.subject ?? "",
    jwtInstallationId: values.installationId ?? "",
  }
}
