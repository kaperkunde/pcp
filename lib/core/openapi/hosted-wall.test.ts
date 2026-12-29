import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { googleFetch, setGoogleEndpointsForTest } from "../google/endpoints"
import { serverFetch, unredirectedServerFetch } from "../upstream"
import { AddressBlockedError } from "./address"
import { json, startTestApi, type TestApi } from "./test-api"
import { checkedFetch, send } from "./transport"

/**
 * The hosted wall on every HTTP request PCP sends from its own machine
 * (openapi/transport.ts send, upstream.ts serverFetch): a hosted PCP
 * (PCP_EDITION=hosted, no private addresses) reaches public addresses only,
 * whatever a caller's options or a server's switch say.
 *
 * A test server can only listen on loopback, so to watch a request that
 * passes the wall and a redirect that does not, 127.0.0.1 stands in for a
 * public address while `standIn.on` is set; every other loopback spelling
 * (127.0.0.2, ::1, localhost's) stays private.
 */

const standIn = vi.hoisted(() => ({ on: false }))

vi.mock("@kaperkunde/security/net", async (importOriginal) => {
  const real = await importOriginal<typeof import("@kaperkunde/security/net")>()

  return {
    ...real,
    isPublicAddress: (address: string) =>
      (standIn.on && address === "127.0.0.1") || real.isPublicAddress(address),
  }
})

/** Private, local and wrapped addresses, as URL hosts. */
const SSRF_HOSTS = [
  "127.0.0.2", // loopback
  "0.0.0.0", // unspecified: reaches the host
  "10.0.0.1", // RFC 1918
  "172.16.0.1",
  "192.168.1.1",
  "100.64.0.1", // carrier-grade NAT
  "169.254.169.254", // cloud metadata
  "169.254.1.1", // link-local
  "[::1]",
  "[::]",
  "[fd00::1]", // unique local
  "[fd00:ec2::254]", // AWS metadata over IPv6
  "[fe80::1]", // link-local
  "[::ffff:127.0.0.2]", // IPv4-mapped
  "[::ffff:a00:1]", // IPv4-mapped 10.0.0.1, in hex
  "[64:ff9b::a9fe:a9fe]", // NAT64 of 169.254.169.254
  "[2002:a00:1::]", // 6to4 of 10.0.0.1
]

let api: TestApi | null = null

beforeEach(() => {
  vi.stubEnv("PCP_EDITION", "hosted")
})

afterEach(async () => {
  vi.unstubAllEnvs()
  standIn.on = false
  setGoogleEndpointsForTest()
  await api?.close()
  api = null
})

describe("send on a hosted PCP", () => {
  it("refuses every private, local or wrapped address, whatever the options", async () => {
    for (const host of SSRF_HOSTS) {
      for (const options of [
        {},
        { publicOnly: false },
        { publicOnly: true, addressCheck: () => true },
      ]) {
        await expect(
          send(`http://${host}:8080/x`, {}, options),
          `${host} ${JSON.stringify(options)}`,
        ).rejects.toBeInstanceOf(AddressBlockedError)
      }
    }
  })

  it("refuses a name that resolves to a loopback address before sending", async () => {
    api = await startTestApi((_, res) => json(res, 200, { ok: true }))
    const port = new URL(api.origin).port

    await expect(
      send(`http://localhost:${port}/x`, {}, { addressCheck: () => true }),
    ).rejects.toBeInstanceOf(AddressBlockedError)
    expect(api.requests).toHaveLength(0)
  })

  it("says the private address cannot be allowed here", async () => {
    await expect(send("http://10.0.0.1/x", {})).rejects.toThrow(
      "This PCP is hosted by pcp.gg, which does not offer private addresses yet.",
    )
  })

  it("lets a caller's check narrow the wall, never widen it", async () => {
    standIn.on = true
    api = await startTestApi((_, res) => json(res, 200, { ok: true }))

    const passed = await send(`${api.origin}/x`, {})
    expect(passed.status).toBe(200)

    await expect(
      send(`${api.origin}/x`, {}, { addressCheck: () => false }),
    ).rejects.toBeInstanceOf(AddressBlockedError)
    expect(api.requests).toHaveLength(1)
  })

  it("checks every redirect hop again", async () => {
    standIn.on = true
    let next = ""
    api = await startTestApi((_, res) => {
      res.writeHead(302, { location: next }).end()
    })

    for (const target of [
      "http://10.0.0.1/inside",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::ffff:127.0.0.2]/x",
      "http://[fd00::1]/x",
    ]) {
      next = target

      await expect(
        checkedFetch({}, { followRedirects: true })(`${api.origin}/start`),
        next,
      ).rejects.toBeInstanceOf(AddressBlockedError)
    }
  })

  it("leaves a dial alone: it connects from the exit's or the SSH server's side", async () => {
    api = await startTestApi((_, res) => json(res, 200, { ok: true }))
    const { createConnection } = await import("node:net")
    const target = new URL(api.origin)

    const response = await send(
      `http://exit.example:${target.port}/x`,
      {},
      {
        dial: async () =>
          createConnection({ host: "127.0.0.1", port: Number(target.port) }),
      },
    )

    expect(response.status).toBe(200)
  })
})

describe("a server's requests on a hosted PCP", () => {
  it("are public-only even with the switch off (owner-added or restored)", async () => {
    for (const kind of ["mcp", "openapi", "jmap", "caldav"]) {
      const reach = serverFetch({ kind, publicOnly: false })

      expect(reach, kind).toBeDefined()

      for (const host of ["10.0.0.1", "169.254.169.254", "[fd00::1]"]) {
        await expect(
          reach!(`http://${host}/mcp`),
          `${kind} ${host}`,
        ).rejects.toBeInstanceOf(AddressBlockedError)
      }
    }

    await expect(
      unredirectedServerFetch({ publicOnly: false })(
        "http://192.168.0.10/.well-known/oauth-protected-resource",
      ),
    ).rejects.toBeInstanceOf(AddressBlockedError)
  })

  it("follow an MCP server's redirect only to a public address", async () => {
    standIn.on = true
    api = await startTestApi((request, res) => {
      if (request.url === "/start") {
        res.writeHead(307, { location: "http://10.1.2.3/mcp" }).end()
      } else {
        json(res, 200, { ok: true })
      }
    })
    const reach = serverFetch({ kind: "mcp", publicOnly: false })!

    expect((await reach(`${api.origin}/fine`)).status).toBe(200)
    await expect(reach(`${api.origin}/start`)).rejects.toBeInstanceOf(
      AddressBlockedError,
    )
  })

  it("to Google stay checked even where a test allowed private addresses", async () => {
    setGoogleEndpointsForTest({ privateAddresses: true })

    await expect(
      googleFetch()("http://127.0.0.2/token", { method: "POST" }),
    ).rejects.toBeInstanceOf(AddressBlockedError)
  })
})

describe("a self-hosted PCP", () => {
  it("still reaches its own network where nothing asks for public addresses", async () => {
    vi.stubEnv("PCP_EDITION", "self")
    api = await startTestApi((_, res) => json(res, 200, { ok: true }))
    const port = new URL(api.origin).port

    expect((await send(`http://localhost:${port}/x`, {})).status).toBe(200)
    expect(serverFetch({ kind: "mcp", publicOnly: false })).toBeUndefined()

    const fetched = await unredirectedServerFetch({ publicOnly: false })(
      `${api.origin}/x`,
    )
    expect(fetched.status).toBe(200)

    // A public-only request is refused as before, with the owner's way out.
    await expect(
      send("http://10.0.0.1/x", {}, { publicOnly: true }),
    ).rejects.toThrow("The owner can allow private addresses on its page")
  })
})
