import { readdirSync } from "node:fs"
import path from "node:path"

import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"
import { NextRequest } from "next/server"
import { describe, expect, it } from "vitest"

import {
  DASHBOARD_SECTIONS,
  REQUESTED_PATH_HEADER,
} from "@/lib/server/return-path"
import { config, proxy } from "@/proxy"

const matches = (url: string, headers: Record<string, string> = {}) =>
  unstable_doesMiddlewareMatch({ config, nextConfig: {}, url, headers })

describe("proxy", () => {
  it("covers every section of the dashboard, as the return path does", () => {
    const folders = readdirSync(path.join(__dirname, "app/(dashboard)"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)

    expect([...DASHBOARD_SECTIONS].sort()).toEqual(folders.sort())
    for (const section of folders) {
      expect(matches(`/${section}`)).toBe(true)
      expect(matches(`/${section}/a/b?c=d`)).toBe(true)
    }
  })

  it("stays out of posts, whose body it would cut short, and other routes", () => {
    expect(matches("/settings", { "next-action": "abc" })).toBe(false)
    expect(
      matches("/settings", { "content-type": "multipart/form-data" }),
    ).toBe(false)
    for (const url of ["/", "/login", "/mcp", "/api/export", "/services/a"]) {
      expect(matches(url)).toBe(false)
    }
  })

  it("hands the page its address, whatever the browser claimed", () => {
    const response = proxy(
      new NextRequest("http://pcp.test/permissions/abc?x=1", {
        headers: { [REQUESTED_PATH_HEADER]: "/tokens" },
      }),
    )
    expect(
      response.headers.get(`x-middleware-request-${REQUESTED_PATH_HEADER}`),
    ).toBe("/permissions/abc?x=1")
  })
})
