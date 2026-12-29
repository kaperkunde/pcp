import { createServer, type Server } from "node:net"
import type { AddressInfo } from "node:net"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  requireEncryptedOrPrivate as requireDavEncrypted,
  validateCalDavUrl,
} from "./caldav/addresses"
import { PRIVATE_ADDRESSES_NOT_IN_EDITION } from "./constants"
import { notInEditionMessage } from "./edition"
import { exitVerdict } from "./exits/check"
import { resolvePrivateAccess, emptyRules } from "./fetch/rules"
import {
  requireEncryptedOrPrivate as requireMailEncrypted,
  validateSessionUrl,
} from "./mail/addresses"
import { defaultImapDeps } from "./mail/imap"
import { AddressBlockedError, connectTarget } from "./openapi/address"
import { sshCheck } from "./ssh/client"
import { generateOwnKey } from "./ssh/keys"

/**
 * The hosted wall on what does not go through openapi/transport.ts (its HTTP
 * side is openapi/hosted-wall.test.ts): raw sockets (IMAP, SMTP, SSH)
 * connect only to an address checked public, http:// mail and calendars are
 * refused, and a token's private line has no effect, on an exit too. A
 * self-hosted PCP is unchanged.
 */

/** Private, local and wrapped addresses, as a host is typed. */
const SSRF_HOSTS = [
  "127.0.0.1",
  "0.0.0.0",
  "10.0.0.1",
  "172.16.0.1",
  "192.168.1.1",
  "100.64.0.1",
  "169.254.169.254",
  "::1",
  "[::1]",
  "fd00::1",
  "fe80::1",
  "fe80::1%eth0",
  "::ffff:127.0.0.1",
  "::ffff:a00:1",
  "64:ff9b::a9fe:a9fe",
]

beforeEach(() => {
  vi.stubEnv("PCP_EDITION", "hosted")
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("connectTarget", () => {
  it("refuses every private, local or wrapped address literal", async () => {
    for (const host of SSRF_HOSTS) {
      await expect(connectTarget(host), host).rejects.toBeInstanceOf(
        AddressBlockedError,
      )
    }
  })

  it("refuses a name with any private address, and says it cannot be allowed", async () => {
    const lookup = async () => ["93.184.216.34", "10.0.0.5"]

    await expect(connectTarget("mail.example", { lookup })).rejects.toThrow(
      `mail.example is, or resolves to, a private or local address, and this server only reaches public ones. ${notInEditionMessage("privateAddresses")}`,
    )
  })

  it("refuses a name that resolves to loopback", async () => {
    await expect(connectTarget("localhost")).rejects.toBeInstanceOf(
      AddressBlockedError,
    )
  })

  it("connects to the address it checked, once, and keeps the name for TLS", async () => {
    // A name that answers publicly to the check and privately after it
    // (DNS rebinding) is looked up only once: the connection goes to the
    // address that was checked.
    const answers = [["93.184.216.34"], ["127.0.0.1"]]
    const lookup = vi.fn(async () => answers.shift()!)

    expect(await connectTarget("imap.example", { lookup })).toEqual({
      host: "93.184.216.34",
      servername: "imap.example",
    })
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it("takes a public literal as it is, and refuses a name with no address", async () => {
    expect(await connectTarget("[2606:2800:220:1::1]")).toEqual({
      host: "2606:2800:220:1::1",
    })
    await expect(
      connectTarget("nowhere.example", { lookup: async () => [] }),
    ).rejects.toThrow("did not resolve")
  })

  it("leaves the host to the library on a self-hosted PCP", async () => {
    vi.stubEnv("PCP_EDITION", "self")
    const lookup = vi.fn(async () => ["10.0.0.1"])

    expect(await connectTarget("mail.lan", { lookup })).toEqual({
      host: "mail.lan",
    })
    expect(await connectTarget("10.0.0.1")).toEqual({ host: "10.0.0.1" })
    expect(lookup).not.toHaveBeenCalled()
  })
})

describe("raw connections on a hosted PCP", () => {
  let listener: Server | null = null
  let accepted = 0

  afterEach(async () => {
    await new Promise<void>((resolve) =>
      listener ? listener.close(() => resolve()) : resolve(),
    )
    listener = null
    accepted = 0
  })

  /** A port on loopback that counts the connections it gets. */
  async function counted(): Promise<number> {
    listener = createServer((socket) => {
      accepted++
      socket.destroy()
    })
    await new Promise<void>((resolve) =>
      listener!.listen(0, "127.0.0.1", resolve),
    )
    return (listener.address() as AddressInfo).port
  }

  const login = { username: "ada@example.com", password: "not a secret" }

  it("never opens an IMAP or SMTP connection to a private address or name", async () => {
    const port = await counted()

    for (const host of ["127.0.0.1", "localhost", "::ffff:127.0.0.1"]) {
      await expect(
        defaultImapDeps.connect({ host, port, secure: true }, login),
        host,
      ).rejects.toBeInstanceOf(AddressBlockedError)
      await expect(
        defaultImapDeps.smtp({ host, port, secure: false }, login),
        host,
      ).rejects.toBeInstanceOf(AddressBlockedError)
    }

    expect(accepted).toBe(0)
  })

  it("never opens an SSH connection to a private address or name", async () => {
    const port = await counted()
    const { privateKey } = generateOwnKey("pcp test")
    const onSeen = vi.fn(async () => {})

    for (const host of ["127.0.0.1", "localhost", "169.254.169.254"]) {
      await expect(
        sshCheck(
          { host, port, username: "ada", hostKey: null },
          { privateKey },
          onSeen,
        ),
        host,
      ).rejects.toBeInstanceOf(AddressBlockedError)
    }

    expect(accepted).toBe(0)
  })

  it("still connects to the owner's own network on a self-hosted PCP", async () => {
    vi.stubEnv("PCP_EDITION", "self")
    const port = await counted()
    const { privateKey } = generateOwnKey("pcp test")

    // The listener hangs up at once: what matters is that PCP connected.
    await expect(
      sshCheck(
        { host: "127.0.0.1", port, username: "ada", hostKey: null },
        { privateKey },
        async () => {},
      ),
    ).rejects.not.toBeInstanceOf(AddressBlockedError)
    expect(accepted).toBe(1)
  })
})

describe("http:// mail and calendars on a hosted PCP", () => {
  it("are refused, also on the owner's own network", async () => {
    for (const url of [
      "http://192.168.1.2/.well-known/jmap",
      "http://10.0.0.1:8080/jmap",
    ]) {
      expect(() => validateSessionUrl(url), url).toThrow(
        expect.objectContaining({ name: "NotInEditionError" }),
      )
      expect(() => validateCalDavUrl(url), url).toThrow(
        expect.objectContaining({ name: "NotInEditionError" }),
      )
    }

    const lookup = async () => ["192.168.1.2"]
    await expect(
      requireMailEncrypted("http://mail.lan/.well-known/jmap", lookup),
    ).rejects.toThrow(/uses http:\/\/.*does not offer private addresses yet/)
    await expect(
      requireDavEncrypted("http://cal.lan/", lookup),
    ).rejects.toMatchObject({ name: "NotInEditionError" })

    // https:// is as before.
    expect(validateSessionUrl("https://mail.example/.well-known/jmap")).toBe(
      "https://mail.example/.well-known/jmap",
    )
  })

  it("are allowed on the owner's own network when self-hosted", async () => {
    vi.stubEnv("PCP_EDITION", "self")

    expect(validateSessionUrl("http://192.168.1.2/.well-known/jmap")).toBe(
      "http://192.168.1.2/.well-known/jmap",
    )
    await expect(
      requireDavEncrypted("http://cal.lan/", async () => ["192.168.1.2"]),
    ).resolves.toBeUndefined()
  })
})

describe("a token's private line on a hosted PCP", () => {
  it("allows nothing, from PCP's side or an exit's", () => {
    const rules = { ...emptyRules(), ownPrivate: "allowed" as const }
    const side = { own: ["203.0.113.7"], allowPrivate: true }

    expect(resolvePrivateAccess(rules)).toBe(false)

    for (const address of [
      "10.0.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "fd00::1",
    ]) {
      expect(exitVerdict(address, 443, side), address).toBe("private")
    }

    // Public addresses through an exit still pass.
    expect(exitVerdict("93.184.216.34", 443, side)).toBe("ok")

    vi.stubEnv("PCP_EDITION", "self")
    expect(resolvePrivateAccess(rules)).toBe(true)
    expect(exitVerdict("10.0.0.1", 443, side)).toBe("ok")
  })
})

describe("the page's words", () => {
  it("are the edition's own", () => {
    expect(PRIVATE_ADDRESSES_NOT_IN_EDITION).toBe(
      notInEditionMessage("privateAddresses"),
    )
  })
})
