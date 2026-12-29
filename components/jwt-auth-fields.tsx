"use client"

import { useState } from "react"

import { Input, Select, Textarea } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"
import {
  EMPTY_JWT,
  type JwtFieldValues,
  type JwtPreset,
} from "@/lib/jwt-fields"

export { EMPTY_JWT, type JwtFieldValues }

const PRESETS: ReadonlyArray<{
  value: JwtPreset
  label: string
  hint: string
}> = [
  {
    value: "app-store-connect",
    label: "Apple App Store Connect",
    hint: "Make the key in App Store Connect under Users and Access, Integrations.",
  },
  {
    value: "github-installation",
    label: "GitHub App, in one installation",
    hint: "For everything the App may do in the account or organization it is installed in.",
  },
  {
    value: "github-app",
    label: "GitHub App, as the App itself",
    hint: "For GitHub's calls under /app only.",
  },
  {
    value: "custom",
    label: "Another API",
    hint: "Fill in what the API's documentation says about its JWT.",
  },
]

type TextField = Exclude<keyof JwtFieldValues, "jwtPreset">

/**
 * How PCP makes the token of an API that wants a JWT, and whose key it is.
 * The first part is the endpoint's definition, shared with every endpoint of
 * it; the key id, issuer, subject and installation are this one's. None is a
 * secret. Held in state, as SignedAuthFields holds its own.
 */
export function JwtAuthFields({
  prefix,
  initial,
}: {
  prefix: string
  initial: JwtFieldValues
}) {
  const [values, setValues] = useState(initial)
  const preset = values.jwtPreset
  const set = (name: keyof JwtFieldValues, value: string) =>
    setValues((previous) => ({ ...previous, [name]: value }))

  const input = (
    name: TextField,
    label: string,
    hint?: string,
    props: { required?: boolean; inputMode?: "numeric" | "url" } = {},
  ) => (
    <Field label={label} htmlFor={`${prefix}-${name}`} hint={hint}>
      <Input
        id={`${prefix}-${name}`}
        name={name}
        value={values[name]}
        onChange={(event) => set(name, event.target.value)}
        autoComplete="off"
        spellCheck={false}
        {...props}
      />
    </Field>
  )

  return (
    <>
      <Field
        label="Made for"
        htmlFor={`${prefix}-jwtPreset`}
        hint={PRESETS.find((option) => option.value === preset)!.hint}
      >
        <Select
          id={`${prefix}-jwtPreset`}
          name="jwtPreset"
          value={preset}
          onChange={(event) => set("jwtPreset", event.target.value)}
        >
          {PRESETS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      </Field>

      {preset === "app-store-connect" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {input("jwtKeyId", "Key ID", "Shown beside the key.", {
            required: true,
          })}
          {input(
            "jwtIssuer",
            "Issuer ID",
            "Shown above the team's keys. Leave it empty for an individual key.",
          )}
        </div>
      ) : null}

      {preset === "github-app" || preset === "github-installation" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {input("jwtIssuer", "Client ID", "On the App's settings page.", {
            required: true,
          })}
          {preset === "github-installation"
            ? input(
                "jwtInstallationId",
                "Installation ID",
                "The number at the end of the installation's address.",
                { required: true, inputMode: "numeric" },
              )
            : null}
        </div>
      ) : null}

      {preset === "custom" ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Algorithm" htmlFor={`${prefix}-jwtAlgorithm`}>
              <Select
                id={`${prefix}-jwtAlgorithm`}
                name="jwtAlgorithm"
                value={values.jwtAlgorithm}
                onChange={(event) => set("jwtAlgorithm", event.target.value)}
              >
                <option value="RS256">RS256 (an RSA key)</option>
                <option value="ES256">ES256 (a P-256 key)</option>
              </Select>
            </Field>
            {input("jwtKeyId", "Key ID (optional)", "Sent as kid.")}
            {input("jwtIssuer", "Issuer (optional)", "Sent as iss.")}
            {input("jwtSubject", "Subject (optional)", "Sent as sub.")}
            {input("jwtAudience", "Audience (optional)", "Sent as aud.")}
            {input(
              "jwtLifetime",
              "Lifetime (optional)",
              "Seconds; 600 if empty.",
              {
                inputMode: "numeric",
              },
            )}
            {input(
              "jwtBackdate",
              "Dated back (optional)",
              "Seconds, for an API whose clock is behind.",
              { inputMode: "numeric" },
            )}
            <Field label="Used as" htmlFor={`${prefix}-jwtUse`}>
              <Select
                id={`${prefix}-jwtUse`}
                name="jwtUse"
                value={values.jwtUse}
                onChange={(event) => set("jwtUse", event.target.value)}
              >
                <option value="bearer">The bearer token itself</option>
                <option value="exchange">
                  Exchanged for an access token first
                </option>
              </Select>
            </Field>
          </div>
          {values.jwtUse === "exchange" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              {input(
                "jwtTokenUrl",
                "Token address",
                "Where the JWT is exchanged (RFC 7523). It is the audience too, unless you enter one.",
                { required: true, inputMode: "url" },
              )}
              {input(
                "jwtScope",
                "Scope (optional)",
                "Sent beside the JWT. Google wants it as a claim instead.",
              )}
            </div>
          ) : null}
          <Field
            label="Further claims (optional)"
            htmlFor={`${prefix}-jwtClaims`}
            hint="JSON, sent in every JWT. Shared with every endpoint of this definition: never put a secret here."
          >
            <Textarea
              id={`${prefix}-jwtClaims`}
              name="jwtClaims"
              value={values.jwtClaims}
              onChange={(event) => set("jwtClaims", event.target.value)}
              rows={3}
              spellCheck={false}
              className="font-mono text-xs md:text-xs"
              placeholder='{"scope": "https://www.googleapis.com/auth/drive.readonly"}'
            />
          </Field>
        </>
      ) : null}
    </>
  )
}
