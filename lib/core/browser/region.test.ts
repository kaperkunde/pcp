import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { VaultContext } from "../context"
import { scratchDatabase } from "../test-db"
import { setupVault } from "../vault"
import {
  checkBrowserRegion,
  posixLang,
  readBrowserRegion,
  resolveRegion,
  saveBrowserRegion,
} from "./region"

// The browser's time zone and language (#205): the owner's on the Browser
// page, else the host's, which in a container is often UTC and en-US
// whatever the owner's home is.

describe("resolveRegion", () => {
  it("is the host's where the owner set nothing", () => {
    const resolved = resolveRegion(
      { timeZone: null, locale: null },
      { timeZone: "Europe/Amsterdam", locale: "nl-NL" },
    )

    expect(resolved).toEqual({
      timeZone: "Europe/Amsterdam",
      languages: ["nl-NL", "nl"],
      lang: null,
    })
  })

  it("is the owner's where they set it, with LANG for Chromium on Linux", () => {
    const resolved = resolveRegion(
      { timeZone: "America/New_York", locale: "de-DE" },
      { timeZone: "UTC", locale: "en-US" },
    )

    expect(resolved).toEqual({
      timeZone: "America/New_York",
      languages: ["de-DE", "de"],
      lang: "de_DE.UTF-8",
    })
  })
})

describe("posixLang", () => {
  it("writes a language tag as Linux's locale", () => {
    expect(posixLang("nl-NL")).toBe("nl_NL.UTF-8")
    expect(posixLang("fr")).toBe("fr.UTF-8")
  })
})

describe("checkBrowserRegion", () => {
  it("takes a time zone and a language tag, or nothing", () => {
    expect(
      checkBrowserRegion({ timeZone: " Europe/Amsterdam ", locale: "nl-nl" }),
    ).toEqual({ timeZone: "Europe/Amsterdam", locale: "nl-NL" })
    expect(checkBrowserRegion({ timeZone: "", locale: "" })).toEqual({
      timeZone: null,
      locale: null,
    })
  })

  it("refuses a zone or a language Chromium would not know", () => {
    expect(() =>
      checkBrowserRegion({ timeZone: "Mars/Olympus", locale: "" }),
    ).toThrow(/time zone/)
    expect(() =>
      checkBrowserRegion({ timeZone: "", locale: "not a language" }),
    ).toThrow(/language/)
    expect(() =>
      checkBrowserRegion({ timeZone: "", locale: "en-US-u-ca-buddhist" }),
    ).toThrow(/language/)
  })
})

describe("the setting", () => {
  let cleanup: () => Promise<void>
  let ctx: VaultContext

  beforeEach(async () => {
    ;({ cleanup } = await scratchDatabase())
    ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  })

  afterEach(async () => {
    await cleanup()
  })

  it("is kept for the vault, and cleared back to the host's", async () => {
    expect(await readBrowserRegion(ctx)).toEqual({
      timeZone: null,
      locale: null,
    })

    await saveBrowserRegion(ctx, { timeZone: "Asia/Tokyo", locale: "ja-JP" })
    expect(await readBrowserRegion(ctx)).toEqual({
      timeZone: "Asia/Tokyo",
      locale: "ja-JP",
    })

    await saveBrowserRegion(ctx, { timeZone: "", locale: "" })
    expect(await readBrowserRegion(ctx)).toEqual({
      timeZone: null,
      locale: null,
    })
  })
})
