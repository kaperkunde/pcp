import { describe, expect, it } from "vitest"

import { suggestSecretName } from "./secret-suggestion"

describe("suggestSecretName", () => {
  it("names the secret after its context and what it is", () => {
    expect(suggestSecretName("Orq.ai", "API key", [])).toBe("Orq.ai API key")
  })

  it("falls back to what it is when the form has no name yet", () => {
    expect(suggestSecretName("", "API key", [])).toBe("API key")
    expect(suggestSecretName("   ", "Token", [])).toBe("Token")
  })

  it("adds a number when the name is taken, ignoring case", () => {
    expect(
      suggestSecretName("Orq.ai", "API key", [
        "orq.ai api key",
        "Orq.ai API key 2",
      ]),
    ).toBe("Orq.ai API key 3")
  })

  it("drops characters a secret's name cannot hold", () => {
    expect(suggestSecretName("Ada's <mail>!", "password", [])).toBe(
      "Ada s mail password",
    )
  })

  it("stays within the name limit", () => {
    expect(
      suggestSecretName("x".repeat(300), "API key", []).length,
    ).toBeLessThanOrEqual(100)
  })
})
