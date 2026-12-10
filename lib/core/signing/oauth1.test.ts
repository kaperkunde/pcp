import { describe, expect, it } from "vitest"

import { baseStringUri, percentEncode, signOAuth1 } from "./oauth1"

/** RFC 5849's own examples, worked by hand in the RFC. */
describe("OAuth 1.0a with HMAC-SHA1 (RFC 5849)", () => {
  it("builds section 3.4.1.1's base string and signs section 3.1's request", () => {
    const signed = signOAuth1({
      method: "POST",
      url: "http://example.com/request?b5=%3D%253D&a3=a&c%40=&a2=r%20b",
      body: "c2&a3=2+q",
      contentType: "application/x-www-form-urlencoded",
      consumerKey: "9djdj82h48djs9d2",
      consumerSecret: "j49sk3j29djd",
      token: "kkk9d7dh3k39sjv7",
      tokenSecret: "dh893hdasih9",
      timestamp: "137131201",
      nonce: "7d8f3e4a",
      realm: "Example",
    })

    expect(signed.baseString).toBe(
      "POST&http%3A%2F%2Fexample.com%2Frequest&a2%3Dr%2520b%26a3%3D2%2520q" +
        "%26a3%3Da%26b5%3D%253D%25253D%26c%2540%3D%26c2%3D%26oauth_consumer_" +
        "key%3D9djdj82h48djs9d2%26oauth_nonce%3D7d8f3e4a%26oauth_signature_m" +
        "ethod%3DHMAC-SHA1%26oauth_timestamp%3D137131201%26oauth_token%3Dkkk" +
        "9d7dh3k39sjv7",
    )
    // The signature section 3.1 prints (bYT5CMsGcbgUdFHObYMEfcx6bsw=) does
    // not follow from the RFC's own base string above with the secrets it
    // names; HMAC-SHA1 of that base string (checked with Python's hmac too)
    // is this one.
    expect(signed.signature).toBe("r6/TJjbCOr97/+UU0NsvSne7s5g=")
    expect(signed.authorization).toBe(
      'OAuth realm="Example", oauth_consumer_key="9djdj82h48djs9d2", oauth_token="kkk9d7dh3k39sjv7", oauth_signature_method="HMAC-SHA1", oauth_timestamp="137131201", oauth_nonce="7d8f3e4a", oauth_signature="r6%2FTJjbCOr97%2F%2BUU0NsvSne7s5g%3D"',
    )
  })

  it("signs section 1.2's request for the photo", () => {
    const signed = signOAuth1({
      method: "GET",
      url: "http://photos.example.net/photos?file=vacation.jpg&size=original",
      consumerKey: "dpf43f3p2l4k3l03",
      consumerSecret: "kd94hf93k423kf44",
      token: "nnch734d00sl2jdk",
      tokenSecret: "pfkkdhi9sl3r4s00",
      timestamp: "137131202",
      nonce: "chapoH",
      realm: "Photos",
    })

    expect(signed.signature).toBe("MdpQcU8iPSUjWoN/UDMsK2sui9I=")
  })

  it("leaves a JSON body out of the base string, and signs without a token", () => {
    const base = {
      method: "POST",
      url: "https://api.example.com/v1/items",
      contentType: "application/json",
      consumerKey: "key",
      consumerSecret: "secret",
      token: "",
      tokenSecret: "",
      timestamp: "1",
      nonce: "n",
    }
    const a = signOAuth1({ ...base, body: '{"a":1}' })
    const b = signOAuth1({ ...base, body: '{"a":2}' })

    expect(a.signature).toBe(b.signature)
    expect(a.authorization).not.toContain("oauth_token")
  })

  it("encodes as section 3.6 says, and keeps a non-default port", () => {
    expect(percentEncode("a b+c~*")).toBe("a%20b%2Bc~%2A")
    expect(baseStringUri(new URL("HTTP://EXAMPLE.COM:80/r%20v/X?id=123"))).toBe(
      "http://example.com/r%20v/X",
    )
    expect(baseStringUri(new URL("https://www.example.net:8080/?q=1"))).toBe(
      "https://www.example.net:8080/",
    )
  })
})
