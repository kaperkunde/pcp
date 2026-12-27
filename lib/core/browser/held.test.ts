import type { CallToolResult } from "@modelcontextprotocol/server"
import type { Page } from "patchright-core"
import { describe, expect, it, vi } from "vitest"

import {
  carrySecrets,
  heldValues,
  holdSecret,
  maskTyped,
  maskTypedIn,
  maskTypedResult,
  normalised,
  typedShown,
  UNREAD,
} from "./held"
import { MAX_MASKED_FRAMES } from "./limits"

// A secret PCP typed, found again in what a page writes back: as it is, or
// as the page wrote it its own way (spaced, dashed, upper case), within a
// word or across several, on any of the token's tabs. Only keyed hashes are
// kept, and a long answer costs arithmetic per character, not a hash.

const IBAN = "NL91ABNA0417164300"

function page(): Page {
  return {} as Page
}

/** A page whose frames hold these texts, each as a field's value. */
function framedPage(texts: string[]): Page {
  const frames = texts.map((text) => ({
    isDetached: () => false,
    locator: () => ({ evaluateAll: async () => [text] }),
  }))
  return { frames: () => frames } as unknown as Page
}

describe("a typed secret written back reformatted", () => {
  it("reads text without white space and separators, upper case, and knows where each character came from", () => {
    const { chars, start, end } = normalised("nl91 abna-0417.16/43\u00a000")
    expect(chars).toBe(IBAN)
    expect(start[0]).toBe(0)
    expect(start[4]).toBe(5)
    expect(end[chars.length - 1]).toBe(23)
  })

  it("is masked spaced, dashed, in lower case and within a longer text", () => {
    const tab = page()
    holdSecret(tab, "Bank", IBAN)

    expect(maskTyped(tab, "To NL91 ABNA 0417 1643 00, thanks")).toBe(
      "To [secret: Bank], thanks",
    )
    expect(maskTyped(tab, "iban: nl91-abna-0417-1643-00.")).toBe(
      "iban: [secret: Bank].",
    )
    expect(maskTyped(tab, `ref${IBAN}x`)).toBe("ref[secret: Bank]x")
    expect(maskTyped(tab, `${IBAN} and NL91 ABNA 0417 1643 00`)).toBe(
      "[secret: Bank] and [secret: Bank]",
    )
    // Another account at the same bank stays.
    expect(maskTyped(tab, "NL20 ABNA 0417 1643 99")).toBe(
      "NL20 ABNA 0417 1643 99",
    )
  })

  it("is found from the value as the field had it reformatted too", () => {
    const tab = page()
    holdSecret(tab, "Bank", "NL91 ABNA 0417 1643 00")

    expect(maskTyped(tab, `Paid from ${IBAN.toLowerCase()}`)).toBe(
      "Paid from [secret: Bank]",
    )
  })

  it("leaves a short value to whole words, so ordinary text stays", () => {
    const tab = page()
    holdSecret(tab, "Pin", "4321")

    expect(maskTyped(tab, "pin 4321 ok")).toBe("pin [secret: Pin] ok")
    expect(maskTyped(tab, "call 0043 21 or 1432100")).toBe(
      "call 0043 21 or 1432100",
    )
  })

  it("masks every string of an answer with what any of the tabs had typed, and leaves images", () => {
    const login = page()
    const other = page()
    holdSecret(login, "Bank", IBAN)

    const result: CallToolResult = {
      content: [
        { type: "text", text: "Summary: NL91 ABNA 0417 1643 00" },
        { type: "image", data: IBAN, mimeType: "image/png" },
      ],
      structuredContent: { from: "nl91abna0417164300", list: ["x"] },
    }

    expect(maskTypedResult([other], result)).toBe(result)
    const masked = maskTypedResult([other, login], result)
    expect(masked.content[0]).toEqual({
      type: "text",
      text: "Summary: [secret: Bank]",
    })
    expect(masked.content[1]).toEqual(result.content[1])
    expect(masked.structuredContent).toEqual({
      from: "[secret: Bank]",
      list: ["x"],
    })
  })

  it("keeps up on a large page", () => {
    const tab = page()
    holdSecret(tab, "Bank", IBAN)
    holdSecret(tab, "Shop", "hunter2-very-secret")
    const filler = "lorem ipsum dolor sit amet 0123 4567 ".repeat(25_000)
    const text = `${filler}NL91 ABNA 0417 1643 00${filler}hunter2 very secret`

    const started = performance.now()
    const masked = maskTypedIn([tab], text)
    const took = performance.now() - started

    expect(masked.endsWith("[secret: Bank]" + filler + "[secret: Shop]")).toBe(
      true,
    )
    expect(masked.length).toBe(
      2 * filler.length + "[secret: Bank][secret: Shop]".length,
    )
    // About a million and a half characters, two lengths: arithmetic, with
    // a hash only where a fingerprint matched.
    expect(took).toBeLessThan(5_000)
  })
})

describe("a tab's page replaced by another", () => {
  it("takes along what was typed, also what the old page notes afterwards", () => {
    const old = page()
    const next = page()
    holdSecret(old, "Bank", IBAN)
    carrySecrets(old, next)
    holdSecret(old, "Pin", "4321")
    holdSecret(next, "Shop", "hunter2-very-secret")

    expect(maskTyped(next, `${IBAN}, 4321, hunter2-very-secret`)).toBe(
      "[secret: Bank], [secret: Pin], [secret: Shop]",
    )
  })
})

describe("a page with more frames than are read", () => {
  const full = Array.from({ length: MAX_MASKED_FRAMES }, () => "")

  it("still holds a secret none of the frames read has", async () => {
    const tab = framedPage([...full, IBAN])
    holdSecret(tab, "Bank", IBAN)

    expect(await heldValues(tab)).toEqual({ names: ["Bank"], values: [] })
    // Also the next time: it was not let go.
    expect((await heldValues(tab)).names).toEqual(["Bank"])
    expect(await typedShown(tab, [tab])).toBe(UNREAD)
  })

  it("still gives the values and names the frames read have", async () => {
    const tab = framedPage(["4321", ...full])
    holdSecret(tab, "Bank", IBAN)
    holdSecret(tab, "Pin", "4321")

    expect(await heldValues(tab)).toEqual({
      names: ["Bank", "Pin"],
      values: [{ name: "Pin", value: "4321" }],
    })
    expect(await typedShown(tab, [tab])).toBe("Pin")
  })

  it("lets go of one no field has when every frame was read", async () => {
    const tab = framedPage(full)
    holdSecret(tab, "Bank", IBAN)

    expect(await typedShown(tab, [tab])).toBeNull()
    expect(await heldValues(tab)).toEqual({ names: [], values: [] })
  })
})

describe("a secret typed by another bundle's copy of the module", () => {
  it("is masked and held here too, also on the page that takes its place", async () => {
    // The owner's page types it (a call they allowed); the gateway answers.
    const tab = framedPage([IBAN])
    vi.resetModules()
    const approvals = await import("./held")
    approvals.holdSecret(tab, "Bank", IBAN)
    vi.resetModules()
    const gateway = await import("./held")

    expect(gateway.holdSecret).not.toBe(approvals.holdSecret)
    expect(gateway.typedInto(tab)).toBe(true)
    expect(gateway.maskTyped(tab, "To NL91 ABNA 0417 1643 00")).toBe(
      "To [secret: Bank]",
    )
    expect(await gateway.heldSecret(tab)).toBe("Bank")

    const next = page()
    gateway.carrySecrets(tab, next)
    expect(approvals.maskTyped(next, `Paid from ${IBAN}`)).toBe(
      "Paid from [secret: Bank]",
    )
  })
})
