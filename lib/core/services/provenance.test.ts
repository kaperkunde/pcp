import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { addedNeeds } from "./auto-updates"
import { fakeStatement } from "./fake-docker"
import {
  COSIGN_IMAGE,
  cosignWords,
  ImageTrustSchema,
  readProvenance,
  type ImageTrust,
} from "./provenance"

const IMAGE = `ghcr.io/example/docs@sha256:${"b".repeat(64)}`
const TRUST: ImageTrust = {
  image: "ghcr.io/example/docs:latest",
  repository: "example/docs",
  workflow: ".github/workflows/release.yml",
  ref: "refs/heads/main",
}

const option = (words: string[], name: string) =>
  words.includes(name) ? words[words.indexOf(name) + 1] : undefined

describe("what must have built an image", () => {
  it("is taken only as what cosign can hold it to", () => {
    const takes = (change: Partial<ImageTrust>) =>
      ImageTrustSchema.safeParse({ ...TRUST, ...change }).success

    expect(takes({})).toBe(true)
    expect(takes({ ref: "refs/tags/v*" })).toBe(true)
    expect(
      takes({ workflow: "example/ci/.github/workflows/b.yml@refs/tags/v1" }),
    ).toBe(true)

    for (const refused of [
      { image: "ghcr.io/example/docs" },
      { image: IMAGE },
      { repository: "https://github.com/example/docs" },
      { workflow: "release.yml" },
      { workflow: ".github/workflows/../../x.yml" },
      { workflow: "example/ci/.github/workflows/b.yml" },
      { workflow: ".github/workflows/b.yml@refs/heads/main" },
      { ref: "main" },
      { ref: "refs/heads/*" },
      { ref: "refs/pull/1/merge" },
      { ref: "--key=x" },
    ]) {
      expect(takes(refused), JSON.stringify(refused)).toBe(false)
    }
  })

  it("is the certificate's identity, repository and ref", () => {
    const exact = cosignWords(IMAGE, TRUST)
    expect(option(exact, "--certificate-identity")).toBe(
      "https://github.com/example/docs/.github/workflows/release.yml@refs/heads/main",
    )
    expect(option(exact, "--certificate-github-workflow-repository")).toBe(
      "example/docs",
    )
    expect(option(exact, "--certificate-github-workflow-ref")).toBe(
      "refs/heads/main",
    )
    expect(exact.at(-1)).toBe(IMAGE)

    const pattern = new RegExp(
      option(
        cosignWords(IMAGE, { ...TRUST, ref: "refs/tags/v*" }),
        "--certificate-identity-regexp",
      )!,
    )
    const at = "https://github.com/example/docs/.github/workflows/release.yml@"
    expect(pattern.test(`${at}refs/tags/v1.2.3`)).toBe(true)
    expect(pattern.test(`${at}refs/heads/v1`)).toBe(false)
    expect(pattern.test(`${at}refs/tags/x1`)).toBe(false)
    expect(
      pattern.test(`${at.replace("release.yml", "releasexyml")}refs/tags/v1`),
    ).toBe(false)

    // A builder of another repository signs; the source is still this one.
    const builder = "example/ci/.github/workflows/b.yml@refs/tags/v1"
    const elsewhere = cosignWords(IMAGE, { ...TRUST, workflow: builder })
    expect(option(elsewhere, "--certificate-identity")).toBe(
      `https://github.com/${builder}`,
    )
    expect(option(elsewhere, "--certificate-github-workflow-repository")).toBe(
      "example/docs",
    )
  })

  it("is checked with the same cosign the installer runs", () => {
    expect(readFileSync("install.sh", "utf8")).toContain(
      `COSIGN_IMAGE="${COSIGN_IMAGE}"`,
    )
  })
})

describe("a verified provenance", () => {
  const signed = {
    identity: "https://github.com/x",
    repository: "example/docs",
    ref: "refs/tags/v2",
    run: 41,
  }
  const line = (statement: unknown) =>
    JSON.stringify({
      payload: Buffer.from(JSON.stringify(statement)).toString("base64"),
    })
  const tags = { ...TRUST, ref: "refs/tags/v*" }

  it("counts for its own digest, repository and ref, the newest run first", () => {
    expect(
      readProvenance(
        [
          line(fakeStatement(IMAGE, signed)),
          line(fakeStatement(IMAGE, { ...signed, run: 42 })),
          "",
        ].join("\n"),
        IMAGE,
        tags,
      ),
    ).toEqual({ run: 42, commit: "c".repeat(40) })

    const other = `ghcr.io/example/docs@sha256:${"d".repeat(64)}`
    for (const output of [
      "",
      "not json",
      line(fakeStatement(other, signed)),
      line(fakeStatement(IMAGE, { ...signed, repository: "mallory/docs" })),
      line(fakeStatement(IMAGE, { ...signed, ref: "refs/heads/v2" })),
      line({
        ...fakeStatement(IMAGE, signed),
        predicateType: "https://cyclonedx.org/bom",
      }),
    ]) {
      expect(() => readProvenance(output, IMAGE, tags)).toThrow(/no provenance/)
    }
  })
})

describe("what a new image asks for", () => {
  it("is only what the one before and the service do not have", () => {
    const definition = {
      ports: [{ container: 5001 }],
      volumes: [{ name: "data", path: "/data" }],
    }
    const none = { ports: [], volumes: [], user: "" }

    expect(addedNeeds(none, none, definition)).toEqual([])
    expect(
      addedNeeds(
        { ...none, user: "1000" },
        {
          ports: ["5001/tcp", "53/udp"],
          volumes: ["/data", "/database"],
          user: "0:0",
        },
        definition,
      ),
    ).toEqual(["port 53/udp", "a volume at /database", "to run as root"])
    expect(
      addedNeeds(
        { ...none, user: "app" },
        { ...none, user: "1000" },
        definition,
      ),
    ).toEqual([])
  })
})
