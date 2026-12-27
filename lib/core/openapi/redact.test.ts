import { randomBytes } from "node:crypto"

import { describe, expect, it } from "vitest"

import { bytesHoldValue, makeRedactor, redactSecrets } from "./redact"

const SECRET = "sk-live-0123456789"

describe("redactSecrets", () => {
  it("removes the value wherever it appears", () => {
    expect(redactSecrets(`a ${SECRET} b ${SECRET}`, [SECRET])).toBe(
      "a [redacted] b [redacted]",
    )
  })

  it("removes the longer value first, so a header is not left around the key", () => {
    expect(
      redactSecrets(`auth: Bearer ${SECRET}`, [SECRET, `Bearer ${SECRET}`]),
    ).toBe("auth: [redacted]")
  })

  it("removes the forms a JSON encoder writes", () => {
    const slashes = "sk/live/ABCDEF"
    const html = "k&v<x>y-secret"
    const accents = "clé-secret-1"
    const quoted = 'pa"ss\\word-1'

    // PHP escapes "/".
    expect(redactSecrets(`{"h":"sk\\/live\\/ABCDEF"}`, [slashes])).toBe(
      '{"h":"[redacted]"}',
    )
    // Go escapes < > &.
    expect(
      redactSecrets(`{"h":"k\\u0026v\\u003cx\\u003ey-secret"}`, [html]),
    ).toBe('{"h":"[redacted]"}')
    // Python and PHP escape non-ASCII.
    expect(redactSecrets(`{"h":"cl\\u00e9-secret-1"}`, [accents])).toBe(
      '{"h":"[redacted]"}',
    )
    // Everyone escapes quotes and backslashes.
    expect(redactSecrets(JSON.stringify({ h: quoted }), [quoted])).toBe(
      '{"h":"[redacted]"}',
    )
  })

  // Made here, with every character an encoder may rewrite.
  const reserved = `${randomBytes(6).toString("hex")}+/= &<>"'(~)é${randomBytes(6).toString("hex")}`
  const lowerHex = (text: string) =>
    text.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())

  it("removes the forms a URL and a form body carry", () => {
    const component = encodeURIComponent(reserved)
    const form = new URLSearchParams({ key: reserved }).toString().slice(4)
    const json = encodeURIComponent(JSON.stringify([reserved])).slice(6, -6)
    const forms = [
      component,
      form,
      json,
      encodeURI(reserved),
      new URL(`https://api.example/${reserved}`).pathname.slice(1),
      // PHP's rawurlencode, and Python's quote, which keeps "/".
      component.replace(
        /[()']/g,
        (char) => `%${Buffer.from(char).toString("hex")}`,
      ),
      component
        .replace(/[()']/g, (char) => `%${Buffer.from(char).toString("hex")}`)
        .replace(/%2F/g, "/"),
    ]

    for (const encoded of forms) {
      for (const text of [encoded, lowerHex(encoded)]) {
        expect(redactSecrets(`GET /x?key=${text}&n=1`, [reserved])).toBe(
          "GET /x?key=[redacted]&n=1",
        )
      }
    }
  })

  it("removes the forms an HTML or XML page writes", () => {
    const markup = reserved
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
    const quoted = markup.replace(/"/g, "&quot;")

    for (const text of [
      markup,
      quoted,
      ...["&#39;", "&#039;", "&#x27;", "&apos;"].map((quote) =>
        quoted.replace(/'/g, quote),
      ),
      markup.replace(/"/g, "&#34;").replace(/'/g, "&#39;"),
      markup
        .replace(/"/g, "&#34;")
        .replace(/'/g, "&#39;")
        .replace(/\+/g, "&#43;"),
    ]) {
      expect(redactSecrets(`<p>${text}</p>`, [reserved])).toBe(
        "<p>[redacted]</p>",
      )
    }
  })

  it("drops the start of an encoded value a cut ended in the middle of", () => {
    const cut = encodeURIComponent(reserved).slice(0, 19)

    expect(redactSecrets(`q=${cut}`, [reserved], { truncated: true })).toBe(
      "q=[redacted]",
    )
  })

  it("takes a value with half a surrogate pair", () => {
    expect(redactSecrets("x key\ud800+1", ["key\ud800+1"])).toBe("x [redacted]")
  })

  it("finds a value in bytes in the same forms", () => {
    for (const text of [reserved, encodeURIComponent(reserved)]) {
      expect(
        bytesHoldValue(Buffer.from(`\0${text}\0`, "utf8"), [reserved]),
      ).toBe(true)
    }

    expect(bytesHoldValue(Buffer.from("a cat"), ["cat", reserved])).toBe(false)
  })

  it("leaves text without the value alone, and ignores very short values", () => {
    expect(redactSecrets("nothing here", [SECRET])).toBe("nothing here")
    expect(redactSecrets("a cat sat", ["a", "", "cat"])).toBe("a cat sat")
  })

  it("drops the start of a key a cut ended in the middle of", () => {
    expect(
      redactSecrets(`token: ${SECRET.slice(0, 10)}`, [SECRET], {
        truncated: true,
      }),
    ).toBe("token: [redacted]")
    // Also for a header value that wraps the key.
    expect(
      redactSecrets("auth: Bearer sk-live-01", [SECRET, `Bearer ${SECRET}`], {
        truncated: true,
      }),
    ).toBe("auth: [redacted]")
    // A complete answer that merely ends like the start of the key is left.
    expect(redactSecrets(`ends: ${SECRET.slice(0, 10)}`, [SECRET])).toBe(
      `ends: ${SECRET.slice(0, 10)}`,
    )
    // A cut that did not reach the key changes nothing.
    expect(redactSecrets("plain text", [SECRET], { truncated: true })).toBe(
      "plain text",
    )
  })
})

describe("the walker over a parsed value", () => {
  const redactor = makeRedactor([SECRET])

  it("cleans strings and keys at every depth", () => {
    expect(
      redactor.value({
        [SECRET]: 1,
        a: [`x ${SECRET}`, { b: SECRET, n: 2, ok: true, nothing: null }],
      }),
    ).toEqual({
      "[redacted]": 1,
      a: ["x [redacted]", { b: "[redacted]", n: 2, ok: true, nothing: null }],
    })
  })

  it("catches what the JSON parser decoded from an escape", () => {
    const parsed = JSON.parse('{"h":"sk\\u002dlive\\u002d0123456789"}')
    expect(redactor.value(parsed)).toEqual({ h: "[redacted]" })
  })

  it("does not let a __proto__ key replace the prototype", () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}')
    const clean = redactor.value(parsed) as Record<string, unknown>

    expect(Object.getPrototypeOf(clean)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(clean).toEqual({ a: 1 })
  })

  it("stops at a depth it will not walk", () => {
    let nested: unknown = SECRET
    for (let i = 0; i < 600; i++) nested = [nested]
    expect(() => redactor.value(nested)).not.toThrow()
  })
})
