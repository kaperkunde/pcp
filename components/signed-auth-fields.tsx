"use client"

import { useState } from "react"

import {
  SecretChoice,
  type SecretOption,
} from "@/components/auth-fields-secret"
import { Input, Select, Textarea } from "@kaperkunde/ui/input"
import { Field } from "@kaperkunde/ui/label"

export type SigningSchemeChoice = "recipe" | "aws-sigv4" | "oauth1-hmac-sha1"

export type SignedAuthValues = {
  signingScheme: SigningSchemeChoice
  signingRegion: string
  signingService: string
  signingRealm: string
  /** The recipe as indented JSON; empty for none yet. */
  signingRecipe: string
  signKeyIdSecretId: string
  authSecretId: string
  signTokenSecretId: string
  signTokenSecretSecretId: string
}

export const EMPTY_SIGNED: SignedAuthValues = {
  signingScheme: "recipe",
  signingRegion: "",
  signingService: "",
  signingRealm: "",
  signingRecipe: "",
  signKeyIdSecretId: "",
  authSecretId: "",
  signTokenSecretId: "",
  signTokenSecretSecretId: "",
}

const SCHEMES: ReadonlyArray<{
  value: SigningSchemeChoice
  label: string
  hint: string
}> = [
  {
    value: "recipe",
    label: "A signing recipe (HMAC)",
    hint: "For the APIs that sign a few parts of each request with an HMAC and send it in headers, often with a token PCP gets first (Tuya, HYXi and others like them). The recipe says which parts, in which order, and where each goes.",
  },
  {
    value: "aws-sigv4",
    label: "AWS Signature Version 4",
    hint: "Amazon Web Services and the services that sign as it does (S3-compatible storage among them).",
  },
  {
    value: "oauth1-hmac-sha1",
    label: "OAuth 1.0a, HMAC-SHA1",
    hint: "The consumer key and secret, with an access token and its secret when the API gave you one. PCP does not run OAuth 1.0a's sign-in: the token is one you already have.",
  },
]

/** The key id in the scheme's words. */
const KEY_ID_LABEL: Record<SigningSchemeChoice, string> = {
  recipe: "Key id",
  "aws-sigv4": "Access key id",
  "oauth1-hmac-sha1": "Consumer key",
}

const SECRET_LABEL: Record<SigningSchemeChoice, string> = {
  recipe: "Signing secret",
  "aws-sigv4": "Secret access key",
  "oauth1-hmac-sha1": "Consumer secret",
}

/**
 * "Signed requests" (#228), for an API endpoint: how PCP signs each call
 * (a recipe, AWS Signature V4 or OAuth 1.0a) and which of the owner's
 * secrets it signs with. The scheme and the recipe are the endpoint's
 * definition, shared with every endpoint of it; the secrets are this one's.
 * PCP checks the recipe when the form is saved. Held in state: React resets
 * an uncontrolled form after every action, a refused one included.
 */
export function SignedAuthFields({
  prefix,
  secrets,
  initial,
}: {
  prefix: string
  secrets: SecretOption[]
  initial: SignedAuthValues
}) {
  const [scheme, setScheme] = useState(initial.signingScheme)
  const [region, setRegion] = useState(initial.signingRegion)
  const [service, setService] = useState(initial.signingService)
  const [realm, setRealm] = useState(initial.signingRealm)
  const [recipe, setRecipe] = useState(initial.signingRecipe)
  const [tokenId, setTokenId] = useState(initial.signTokenSecretId)
  const [tokenSecretId, setTokenSecretId] = useState(
    initial.signTokenSecretSecretId,
  )
  const chosen = SCHEMES.find((option) => option.value === scheme)!

  return (
    <div className="flex flex-col gap-4">
      <Field
        label="Signed with"
        htmlFor={`${prefix}-signing-scheme`}
        hint={chosen.hint}
      >
        <Select
          id={`${prefix}-signing-scheme`}
          name="signingScheme"
          value={scheme}
          onChange={(event) =>
            setScheme(event.target.value as SigningSchemeChoice)
          }
        >
          {SCHEMES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      </Field>

      {scheme === "aws-sigv4" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Region"
            htmlFor={`${prefix}-signing-region`}
            hint="Such as eu-west-1."
          >
            <Input
              id={`${prefix}-signing-region`}
              name="signingRegion"
              value={region}
              onChange={(event) => setRegion(event.target.value)}
              required
              spellCheck={false}
              className="font-mono"
            />
          </Field>
          <Field
            label="Service"
            htmlFor={`${prefix}-signing-service`}
            hint="Such as s3 or execute-api."
          >
            <Input
              id={`${prefix}-signing-service`}
              name="signingService"
              value={service}
              onChange={(event) => setService(event.target.value)}
              required
              spellCheck={false}
              className="font-mono"
            />
          </Field>
        </div>
      ) : null}

      {scheme === "oauth1-hmac-sha1" ? (
        <Field
          label="Realm (optional)"
          htmlFor={`${prefix}-signing-realm`}
          hint="Sent in the Authorization header when the API asks for one."
        >
          <Input
            id={`${prefix}-signing-realm`}
            name="signingRealm"
            value={realm}
            onChange={(event) => setRealm(event.target.value)}
            spellCheck={false}
          />
        </Field>
      ) : null}

      {scheme === "recipe" ? (
        <Field
          label="Recipe"
          htmlFor={`${prefix}-signing-recipe`}
          hint={
            <>
              JSON: <code>string_to_sign</code> (its parts in order),{" "}
              <code>signature</code> (the HMAC and its encoding),{" "}
              <code>headers</code> (what goes where), and optionally{" "}
              <code>timestamp</code>, <code>nonce</code>, <code>token</code>{" "}
              (the call PCP makes for a token, kept in memory) and{" "}
              <code>answers</code> (the codes that mean a new token is needed).
              Nothing in it runs, and it never holds a secret. Shared with every
              endpoint of this definition.
            </>
          }
        >
          <Textarea
            id={`${prefix}-signing-recipe`}
            name="signingRecipe"
            value={recipe}
            onChange={(event) => setRecipe(event.target.value)}
            rows={recipe ? Math.min(24, recipe.split("\n").length) : 6}
            required
            spellCheck={false}
            className="font-mono text-xs md:text-xs"
            placeholder='{"string_to_sign": {"parts": [...]}, "signature": {...}, "headers": [...]}'
          />
        </Field>
      ) : null}

      <SecretChoice
        prefix={`${prefix}-key-id`}
        label={KEY_ID_LABEL[scheme]}
        secrets={secrets}
        initialId={initial.signKeyIdSecretId}
        hint="Sent with each call, as the scheme says."
        names={{
          id: "signKeyIdSecretId",
          value: "signKeyIdSecretValue",
          name: "signKeyIdSecretName",
        }}
        typeNew={{
          option: "A new key id, entered here",
          valueLabel: `New ${KEY_ID_LABEL[scheme].toLowerCase()}`,
          valueHint: "PCP sends it with each call; an assistant never sees it.",
          nameHint: "Left empty, it is named after this endpoint.",
        }}
      />
      <SecretChoice
        prefix={prefix}
        label={SECRET_LABEL[scheme]}
        secrets={secrets}
        initialId={initial.authSecretId}
        hint="PCP signs with it and never sends it."
        typeNew={{
          option: "A new secret, entered here",
          valueLabel: `New ${SECRET_LABEL[scheme].toLowerCase()}`,
          valueHint: "PCP signs with it and never sends it.",
          nameHint: "Left empty, it is named after this endpoint.",
        }}
      />

      {scheme === "aws-sigv4" ? (
        <Field
          label="Session token (optional)"
          htmlFor={`${prefix}-signing-token`}
          hint="For temporary credentials: sent as X-Amz-Security-Token."
        >
          <Select
            id={`${prefix}-signing-token`}
            name="signTokenSecretId"
            value={tokenId}
            onChange={(event) => setTokenId(event.target.value)}
          >
            <option value="">None</option>
            {secrets.map((secret) => (
              <option key={secret.id} value={secret.id}>
                {secret.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}

      {scheme === "oauth1-hmac-sha1" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Access token (optional)"
            htmlFor={`${prefix}-signing-token`}
            hint="One of your secrets."
          >
            <Select
              id={`${prefix}-signing-token`}
              name="signTokenSecretId"
              value={tokenId}
              onChange={(event) => setTokenId(event.target.value)}
            >
              <option value="">None</option>
              {secrets.map((secret) => (
                <option key={secret.id} value={secret.id}>
                  {secret.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Token secret (optional)"
            htmlFor={`${prefix}-signing-token-secret`}
            hint="Signed with, never sent."
          >
            <Select
              id={`${prefix}-signing-token-secret`}
              name="signTokenSecretSecretId"
              value={tokenSecretId}
              onChange={(event) => setTokenSecretId(event.target.value)}
            >
              <option value="">None</option>
              {secrets.map((secret) => (
                <option key={secret.id} value={secret.id}>
                  {secret.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      ) : null}
    </div>
  )
}
