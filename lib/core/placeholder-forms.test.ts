import { holdsPcpPlaceholder } from "@kaperkunde/mcp"
import type { Page } from "patchright-core"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { shapeAnswerKeeping } from "./answers"
import { createApiToken } from "./api-tokens"
import { holdSecret, maskTyped } from "./browser/held"
import type { VaultContext } from "./context"
import { forgetKeptMasks, keptMasker, passOnlyTracker } from "./kept-masks"
import { placeholderIn } from "./masked-placeholders"
import { scratchDatabase } from "./test-db"
import {
  handleOf,
  keepBytes,
  keepResult,
  resultKeepers,
  resultOpener,
} from "./tool-results"
import { setupVault } from "./vault"

// Other apps look for PCP's placeholders with @kaperkunde/mcp's
// holdsPcpPlaceholder before they write what an assistant sent them. So
// whatever PCP writes in place of a value has to be one it finds, and a text
// one that PCP's own check finds too.

const VALUE = "tok_8f3KdPq2ZxW91mLr"

let cleanup: () => Promise<void>
let ctx: VaultContext
let tokenId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  forgetKeptMasks()
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  ;({ id: tokenId } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
  }))
})

afterEach(() => cleanup())

function keepValue() {
  return keepResult(ctx, {
    tokenId,
    serverId: null,
    toolName: "make_token",
    text: VALUE,
    mediaType: "text/plain",
    passOnly: true,
  })
}

function expectFound(text: string) {
  expect(text).not.toContain(VALUE)
  expect(holdsPcpPlaceholder({ body: [text] })).toBe(true)
  expect(holdsPcpPlaceholder({ [text]: 1 })).toBe(true)
  expect(placeholderIn({ body: [text] })).not.toBeNull()
}

describe("what PCP writes in place of a value", () => {
  it("is found for a kept result, in its call and in later answers", async () => {
    const { id } = await keepValue()
    const tracked = passOnlyTracker(resultOpener(ctx, tokenId))
    await tracked.open!(id)
    const masker = await keptMasker(ctx, tokenId)

    for (const text of [
      tracked.scrubText(`You said ${VALUE}.`),
      masker!(`You said ${VALUE}.`),
    ]) {
      expect(text).toBe(`You said [kept: ${id}].`)
      expectFound(text)
    }
  })

  it("is found for a part keep named, as a handle and in the text beside", async () => {
    const keepers = resultKeepers(ctx, tokenId)
    const from = { serverId: null, toolName: "make_token" }
    const shaped = await shapeAnswerKeeping(
      {
        content: [
          { type: "text", text: `Created ${VALUE} for you.` },
          { type: "text", text: JSON.stringify({ data: { token: VALUE } }) },
        ],
      },
      { keep: ["data.token"] },
      {
        text: (input) => keepers.text({ ...input, ...from }),
        bytes: (input) => keepers.bytes({ ...input, ...from }),
      },
      { wholeMax: 4_000_000 },
    )
    const texts = JSON.stringify(shaped)

    expect(texts).toContain("Created [kept: data.token] for you.")
    expect(texts).not.toContain(VALUE)
    expectFound("Created [kept: data.token] for you.")

    const handle = /\{[^{}]*"\$result": ?"[^{}]*\}/.exec(
      texts.replaceAll("\\n", "").replaceAll('\\"', '"'),
    )
    expect(holdsPcpPlaceholder(JSON.parse(handle![0]))).toBe(true)
  })

  it("is found for a handle with all PCP says about it", async () => {
    const text = await keepValue()
    const file = await keepBytes(ctx, {
      tokenId,
      serverId: null,
      toolName: "get_file",
      bytes: Buffer.from("%PDF-1.7"),
      mediaType: "application/pdf",
      name: "a.pdf",
    })

    for (const handle of [handleOf(text, "tok_"), handleOf(file)]) {
      expect(holdsPcpPlaceholder({ file: handle })).toBe(true)
    }
  })

  it("is found for a secret the browser typed, its longest name too", () => {
    for (const name of ["Bank password", "é".repeat(100)]) {
      const page = {} as Page
      holdSecret(page, name, VALUE)
      const text = maskTyped(page, `Signed in with ${VALUE}.`)

      expect(text).toBe(`Signed in with [secret: ${name}].`)
      expectFound(text)
    }
  })
})
