import { describe, expect, it } from "vitest"

import { isAssistantSignIn, loginPath, returnPath } from "./return-path"

describe("returnPath", () => {
  it("goes on to the sign-in page for assistants, with its query", () => {
    expect(returnPath("/oauth/authorize?client_id=a&state=b")).toBe(
      "/oauth/authorize?client_id=a&state=b",
    )
  })

  it("goes on to a page of the dashboard, with its query", () => {
    for (const value of [
      "/permissions/abc",
      "/servers",
      "/log?token=a&page=2",
      "/servers/../permissions/abc",
    ]) {
      expect(returnPath(value)).toBe(value.replace("/servers/..", ""))
    }
  })

  it("goes nowhere else", () => {
    for (const value of [
      undefined,
      "",
      "servers",
      "/",
      "/login",
      "/serversx",
      "/api/servers/a/oauth/start",
      "/servers/../api/export",
      "/servers/%2e%2e/api/export",
      "/servers\\..\\..\\api/export",
      "//evil.example/servers",
      "/\\evil.example/servers",
      "/\t/evil.example/servers",
      "https://evil.example/servers",
      "/oauth/authorize",
      "https://evil.example/oauth/authorize?x=1",
      "//evil.example/oauth/authorize?x=1",
      "/oauth/authorize/../../api/export?x=1",
      "/oauth/authorizex?x=1",
      "/\\evil.example/oauth/authorize?x=1",
    ]) {
      expect(returnPath(value)).toBeNull()
    }
  })
})

describe("loginPath", () => {
  it("carries the page asked for, but for home and what is not allowed", () => {
    expect(loginPath("/permissions/abc?x=1")).toBe(
      "/login?next=%2Fpermissions%2Fabc%3Fx%3D1",
    )
    for (const value of [null, "/home", "//evil.example/servers"]) {
      expect(loginPath(value)).toBe("/login")
    }
  })
})

describe("isAssistantSignIn", () => {
  it("is true only for the sign-in page for assistants", () => {
    expect(isAssistantSignIn("/oauth/authorize?client_id=a")).toBe(true)
    expect(isAssistantSignIn("/permissions/abc")).toBe(false)
    expect(isAssistantSignIn(null)).toBe(false)
  })
})
