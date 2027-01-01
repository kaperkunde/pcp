import { z } from "zod"

import { GITHUB_REPOSITORY, IMAGE_BY_TAG, REPOSITORY_PATH } from "./definition"
import { MAX_IMAGE_CHARS } from "./limits"

/**
 * Where an image must have been built for PCP to deploy it by itself
 * (auto-updates.ts), and how that is checked: GitHub Actions' signed build
 * provenance (SLSA v1, `actions/attest-build-provenance` pushed beside the
 * image), verified with cosign against Sigstore's public roots.
 *
 * What is trusted is the certificate the provenance is signed with, which
 * Sigstore issues to one workflow at one ref for one run: never the tag, a
 * label, or what the image says of itself. cosign checks that certificate,
 * the transparency log and that the provenance is this digest's; what it
 * verified is read once more here, for the ref of a tag pattern (cosign
 * matches an exact one only) and for which run built it.
 */

/** cosign's own image, by digest: the one install.sh checks PCP's with. */
export const COSIGN_IMAGE =
  "ghcr.io/sigstore/cosign/cosign:v3.1.4@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d"

const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"
const PREDICATE = "https://slsa.dev/provenance/v1"

const WORKFLOW_PATH =
  /^\.github\/workflows\/[A-Za-z0-9_][A-Za-z0-9._-]*\.ya?ml$/
const REF_NAME = "[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}"
const REF = new RegExp(`^refs/(?:heads|tags)/${REF_NAME}$`)
const TAG_PATTERN = /^refs\/tags\/(?:[A-Za-z0-9_][A-Za-z0-9._/-]{0,199})?\*$/
const COMMIT_REF = /^[a-f0-9]{40}$/

/** `owner/name/.github/workflows/build.yml@<ref>`: a builder elsewhere. */
function isBuilder(workflow: string): boolean {
  const [where, ref, ...more] = workflow.split("@")
  const parts = where!.split("/")

  return (
    more.length === 0 &&
    ref !== undefined &&
    (REF.test(ref) || COMMIT_REF.test(ref)) &&
    GITHUB_REPOSITORY.test(parts.slice(0, 2).join("/")) &&
    WORKFLOW_PATH.test(parts.slice(2).join("/"))
  )
}

export const ImageTrustSchema = z.object({
  /** The image and the tag its releases move: the channel. */
  image: z
    .string()
    .trim()
    .max(MAX_IMAGE_CHARS)
    .regex(IMAGE_BY_TAG, "Name the image as repository:tag.")
    .refine((image) => /:[^/]+$/.test(image), "Name the image's tag too."),
  /** The GitHub repository whose run built it. */
  repository: z
    .string()
    .trim()
    .regex(GITHUB_REPOSITORY, "Name the GitHub repository as owner/name."),
  /** The workflow that signed it, in that repository or another's. */
  workflow: z
    .string()
    .trim()
    .max(400)
    .refine(
      (workflow) =>
        isBuilder(workflow) ||
        (WORKFLOW_PATH.test(workflow) && REPOSITORY_PATH.test(workflow)),
      "Name the workflow as .github/workflows/<file>.yml, or one of another repository as owner/name/.github/workflows/<file>.yml@refs/tags/<tag>.",
    ),
  /** The branch or tag the run was for; refs/tags/<start>* for any such tag. */
  ref: z
    .string()
    .trim()
    .refine(
      (ref) => (REF.test(ref) || TAG_PATTERN.test(ref)) && !ref.includes(".."),
      "Name the branch as refs/heads/<branch>, or tags as refs/tags/<tag> or refs/tags/v*.",
    ),
})

export type ImageTrust = z.output<typeof ImageTrustSchema>

/** What a verified provenance says of the build. */
export type Provenance = {
  /** The run's number, which only grows in a repository; null: not said. */
  run: number | null
  /** The commit it was built from, where it says. */
  commit: string | null
}

/** The image has no provenance that passes: it is not deployed. */
export class ProvenanceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProvenanceError"
  }
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** cosign's words for the check of one image, by digest. */
export function cosignWords(image: string, trust: ImageTrust): string[] {
  const elsewhere = trust.workflow.includes("@")
  const pattern = trust.ref.endsWith("*")
  const signer = `https://github.com/${elsewhere ? trust.workflow : `${trust.repository}/${trust.workflow}@`}`

  return [
    "verify-attestation",
    "--type",
    "slsaprovenance1",
    "--certificate-oidc-issuer",
    GITHUB_ISSUER,
    ...(elsewhere
      ? ["--certificate-identity", signer]
      : pattern
        ? [
            "--certificate-identity-regexp",
            `^${escaped(signer + trust.ref.slice(0, -1))}[A-Za-z0-9._/-]*$`,
          ]
        : ["--certificate-identity", signer + trust.ref]),
    "--certificate-github-workflow-repository",
    trust.repository,
    ...(pattern ? [] : ["--certificate-github-workflow-ref", trust.ref]),
    image,
  ]
}

function at(value: unknown, ...keys: string[]): unknown {
  return keys.reduce<unknown>(
    (found, key) =>
      typeof found === "object" && found !== null
        ? (found as Record<string, unknown>)[key]
        : undefined,
    value,
  )
}

/**
 * Reads what cosign verified: one signed envelope a line. Counts one only
 * when its subject is this digest and its run was this repository's, for
 * this ref. The newest build of those, or ProvenanceError.
 */
export function readProvenance(
  output: string,
  image: string,
  trust: ImageTrust,
): Provenance {
  const digest = image.slice(image.indexOf("@sha256:") + "@sha256:".length)
  const repository = `https://github.com/${trust.repository}`
  const found: Provenance[] = []

  for (const line of output.split(/\r?\n/)) {
    let statement: unknown

    try {
      statement = JSON.parse(
        Buffer.from(String(at(JSON.parse(line), "payload")), "base64").toString(
          "utf8",
        ),
      )
    } catch {
      continue
    }

    const subjects = at(statement, "subject")
    const build = at(statement, "predicate", "buildDefinition")
    const workflow = at(build, "externalParameters", "workflow")
    const ref = at(workflow, "ref")

    if (
      at(statement, "predicateType") !== PREDICATE ||
      !Array.isArray(subjects) ||
      !subjects.some((each) => at(each, "digest", "sha256") === digest) ||
      at(workflow, "repository") !== repository ||
      typeof ref !== "string" ||
      !(trust.ref.endsWith("*")
        ? ref.startsWith(trust.ref.slice(0, -1))
        : ref === trust.ref)
    ) {
      continue
    }

    const id = at(
      statement,
      "predicate",
      "runDetails",
      "metadata",
      "invocationId",
    )
    const start = `${repository}/actions/runs/`
    const run =
      typeof id === "string" && id.startsWith(start)
        ? /^\d{1,15}/.exec(id.slice(start.length))?.[0]
        : undefined
    const sources = at(build, "resolvedDependencies")
    const commit = at(
      Array.isArray(sources) ? sources[0] : null,
      "digest",
      "gitCommit",
    )

    found.push({
      run: run ? Number(run) : null,
      commit:
        typeof commit === "string" && COMMIT_REF.test(commit) ? commit : null,
    })
  }

  if (found.length === 0) {
    throw new ProvenanceError(
      `no provenance of ${image} names a run of ${trust.repository} for ${trust.ref}`,
    )
  }

  return found.sort((a, b) => (b.run ?? -1) - (a.run ?? -1))[0]!
}
