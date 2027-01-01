import { openLevelName } from "./level-names"
import { openFromText } from "./sealed"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { serverNamed } from "./test-servers"

import { createApiToken, resolveApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { decryptString } from "./crypto"
import { db } from "./db"
import { createEndpoint, storedSpec } from "./endpoints"
import { invalid, PcpError } from "./errors"
import {
  buildGatewayServer,
  buildInstructions,
  loadGatewayServers,
} from "./gateway"
import type { JmapProbe } from "./mail/probe"
import { decidePermission, getPermissionView } from "./permissions"
import { readServerLimits } from "./gate/store"
import { readServerNote } from "./personal-notes"
import { createSecret, writeManagedSecret } from "./secrets"
import { createServer, getServer, setToolDescription } from "./servers"
import { writeToolAccess } from "./tool-access"
import { ensureDefinition } from "./definition-rows"
import {
  parseServiceDefinition,
  serviceDefinitionHash,
} from "./services/definition"
import {
  serviceOfDefinition,
  writeServiceDefinition,
  type ServiceLaunchInput,
} from "./services/services"
import { createSshServer } from "./ssh/hosts"
import { serverCreateData } from "./server-meta"
import { writeServer } from "./server-meta"
import { scratchDatabase } from "./test-db"
import { setupVault } from "./vault"
import { secretNameWhere } from "./secret-meta"
import { TOKEN_NAME_SELECT, tokenName } from "./token-names"
import { entryCall, listEveryTool } from "./test-handles"
import { resolveSecretRef } from "./secret-refs"
import { readSecretValue } from "./secrets"

// Every secret named by name goes through the one resolver (#162): watched
// here, as it is.
vi.mock("./secret-refs", async (importOriginal) => {
  const real = await importOriginal<typeof import("./secret-refs")>()
  return { ...real, resolveSecretRef: vi.fn(real.resolveSecretRef) }
})

/** The uses the resolver was asked for since the last look, in order. */
function resolvedUses(): string[] {
  const uses = vi
    .mocked(resolveSecretRef)
    .mock.calls.map(([, , use]) =>
      use.kind === "wrapper_binding" && use.typed ? "typed" : use.kind,
    )
  vi.mocked(resolveSecretRef).mockClear()
  return uses
}

// register_server as an assistant meets it: through the gateway's MCP
// interface, with its arguments checked and the request the owner is shown.
// What follows an approval is permissions.test.ts's.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
/** What the look at a JMAP address finds; the address it was asked about. */
let probe: (url: string) => Promise<JmapProbe>
let probed: string[]
/** What a name resolves to here; a name not listed does not resolve. */
let resolves: Record<string, string[]>

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
    serverIds: [],
  })
  const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()

  probed = []
  resolves = {
    "mcp.linear.example": ["203.0.114.7"],
    "mail.example.com": ["203.0.114.8"],
    "smtp.example.com": ["203.0.114.9"],
    "mcp.home.example": ["192.168.1.30"],
    "mail.lan": ["10.0.0.5"],
    "caldav.icloud.com": ["17.248.1.1"],
    "radicale.lan": ["192.168.1.40"],
    "smtp.lan": ["fd00::25"],
  }
  probe = async (url) => ({
    checked: `A server answers at ${url} and asks for a sign-in (Basic).`,
    privateAddress: null,
  })
  await buildGatewayServer(scope, [], {
    probeJmap: async (url) => {
      probed.push(url)
      return probe(url)
    },
    lookupHost: async (host) => {
      const found = resolves[host]

      if (!found) {
        throw new Error(`getaddrinfo ENOTFOUND ${host}`)
      }

      return found
    },
  }).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
})

afterEach(async () => {
  await client.close()
  await cleanup()
})

async function register(args: Record<string, unknown>) {
  const result = await client.callTool(entryCall("register_server", args))
  const text = (result.content as Array<{ type: string; text?: string }>)
    .map((part) => part.text ?? "")
    .join("")

  return { isError: result.isError === true, text }
}

/** What the owner is shown for the newest request. */
async function shown() {
  const row = await db().permissionRequest.findFirstOrThrow({
    orderBy: { createdAt: "desc" },
  })
  const view = await getPermissionView(ctx, row.id, { publicUrl: PUBLIC_URL })

  return view!
}

const PETS = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Pets" },
  servers: [{ url: "https://api.example.com/v1" }],
  paths: { "/pets": { get: { operationId: "listPets" } } },
})

describe("what an assistant is told", () => {
  it("names mail and calendar accounts in the instructions, with and without servers", () => {
    for (const told of [
      buildInstructions([]),
      buildInstructions([
        { slug: "mail", name: "Mail", description: "", tools: [] } as never,
      ]),
    ]) {
      expect(told).toContain("mail and calendar accounts")
      expect(told).toMatch(
        /mail account \(JMAP, or IMAP with SMTP\)|mail account over JMAP or IMAP/,
      )
      expect(told).toMatch(/calendar account (over CalDAV|\(CalDAV)/)
    }

    expect(
      buildInstructions([
        { slug: "mail", name: "Mail", description: "", tools: [] } as never,
      ]),
    ).toContain(
      "A mailbox is always a mail account and a calendar a calendar account, never an API written around their servers",
    )
  })

  it("describes the tool so a mailbox is a mail account and the authentication is a choice", async () => {
    const { tools } = await listEveryTool(client)
    const tool = tools.find((entry) => entry.name === "register_server")!
    const properties = tool.inputSchema.properties as Record<
      string,
      { enum?: string[]; description?: string }
    >

    expect(tool.title).toBe(
      "Add a server, an API, a mail or a calendar account, or a service",
    )
    expect(tool.description).toContain(
      "A mailbox is always a mail account (jmap or imap), never an API you write around its mail server",
    )
    expect(tool.description).toContain("PCP finds out itself")
    expect(tool.description).toContain(
      "Calendars and reminders are always a calendar account (caldav), never an API",
    )
    expect(properties.kind?.enum).toEqual([
      "mcp",
      "api",
      "jmap",
      "imap",
      "caldav",
      "service",
    ])
    expect(properties.auth_type?.enum).toEqual([
      "none",
      "header",
      "basic",
      "oauth",
      "signed",
    ])
    for (const name of ["username", "smtp_url", "mail_from"]) {
      expect(properties[name]?.description).toBeTruthy()
    }
    expect(properties.client_id?.description).toContain(
      "PCP finds out on its own whether it can register",
    )
  })
})

describe("Google's sign-in is the owner's alone", () => {
  it("is no authentication register_server takes, and no tool of PCP's sets Google up", async () => {
    const refused = await register({
      kind: "mcp",
      name: "Google Gmail",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      auth_type: "google",
    })

    expect(refused.isError).toBe(true)
    expect(await db().permissionRequest.count()).toBe(0)
    expect(await db().oAuthAccount.count()).toBe(0)

    // Nor is there a tool to make, change or end the account: the owner's
    // Google page is the only way, and a bound server is not proposed.
    const { tools } = await listEveryTool(client)

    expect(
      tools.filter((tool) => /google|oauth_account/i.test(tool.name)),
    ).toEqual([])
    expect(
      tools.flatMap((tool) =>
        Object.keys(
          (tool.inputSchema.properties as Record<string, unknown>) ?? {},
        ),
      ),
    ).not.toContain("account_id")
  })
})

describe("proposing a mail account", () => {
  it("asks for a JMAP account from the server's address, with the password typed in on PCP", async () => {
    const asked = await register({
      kind: "jmap",
      name: "Personal mail",
      url: "https://mail.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Personal mail app password",
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("Not done yet")
    expect(asked.text).toContain(
      'They type the password for ada@example.com in there, and it is saved as the secret "Personal mail app password"',
    )

    const view = await shown()
    expect(view.title).toBe("Add the mail account Personal mail?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Protocol: JMAP",
        // The address of the server alone was completed to the session.
        "Session URL: https://mail.example.com/.well-known/jmap",
        "User name: ada@example.com",
        'Authentication: user name and password; the password is saved as a new secret "Personal mail app password", and you enter it here when you agree',
      ]),
    )
    expect(view.secretToEnter).toMatchObject({
      name: "Personal mail app password",
      login: "ada@example.com",
    })
    // What was looked at is the session, and the owner is told what answered.
    expect(probed).toEqual(["https://mail.example.com/.well-known/jmap"])
    expect(view.lines).toContain(
      "Checked: A server answers at https://mail.example.com/.well-known/jmap and asks for a sign-in (Basic).",
    )
    // Nothing exists, and no secret was stored, until the owner agrees.
    expect(await db().mcpServer.count()).toBe(0)
    expect(await db().secret.count()).toBe(0)
  })

  it("refuses a JMAP address that is not one before the owner is asked", async () => {
    probe = async () => {
      throw invalid(
        "https://mail.example.com/.well-known/jmap answered HTTP 404. The session URL is usually https://<server>/.well-known/jmap.",
      )
    }

    const asked = await register({
      kind: "jmap",
      name: "Mail",
      url: "https://mail.example.com",
      auth_type: "oauth",
    })

    expect(asked.isError).toBe(true)
    expect(asked.text).toMatch(/answered HTTP 404/)
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("does not look at an address on a private network, and the owner is told", async () => {
    probe = async () => ({
      checked: null,
      privateAddress:
        "192.168.1.20 is, or resolves to, a private or local address, so PCP did not look at it from here.",
    })
    const asked = await register({
      kind: "jmap",
      name: "Home mail",
      url: "http://192.168.1.20:8080",
      auth_type: "oauth",
      oauth_scope: "urn:ietf:params:oauth:scope:mail",
    })
    // The owner's to read, not the assistant's: for a name it would say
    // what the owner's DNS holds.
    expect(asked.text).not.toMatch(/private or local/)
    // Both are told before anyone signs in for nothing.
    expect(asked.text).toMatch(/OAuth probably cannot be finished here/)

    const view = await shown()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Session URL: http://192.168.1.20:8080/.well-known/jmap",
        expect.stringMatching(
          /192\.168\.1\.20 is, or resolves to, a private or local address.*from your own network/,
        ),
      ]),
    )
    expect(view.lines.some((line) => line.startsWith("Checked:"))).toBe(false)
    // The owner is told the sign-in is not encrypted.
    expect(view.lines).toContainEqual(
      expect.stringMatching(
        /^Not encrypted: the session URL starts with http:/,
      ),
    )
  })

  it("refuses http:// to a public address or a name that is not private, before the owner is asked", async () => {
    for (const url of [
      "http://8.8.8.8",
      "http://mail.example.invalid:8080/.well-known/jmap",
    ]) {
      const asked = await register({
        kind: "jmap",
        name: "Mail",
        url,
        auth_type: "oauth",
        oauth_scope: "urn:ietf:params:oauth:scope:mail",
      })

      expect(asked.isError).toBe(true)
      expect(asked.text).toMatch(/unencrypted.*https:\/\//)
    }

    expect(probed).toEqual([])
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("does not flag an https session URL as unencrypted", async () => {
    await register({
      kind: "jmap",
      name: "Mail",
      url: "https://mail.example.com",
      auth_type: "oauth",
      oauth_scope: "urn:ietf:params:oauth:scope:mail",
    })

    expect(
      (await shown()).lines.some((line) => line.startsWith("Not encrypted")),
    ).toBe(false)
  })

  it("asks for an IMAP account with an SMTP server, read-only if it says so", async () => {
    await db().permissionRequest.deleteMany()
    await register({
      kind: "imap",
      name: "Work mail",
      url: "mail.example.com",
      smtp_url: "smtp.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Work mail password",
      read_only: true,
      description: "Ada's work mail.",
    })

    const view = await shown()
    expect(view.title).toBe("Add the mail account Work mail?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Protocol: IMAP, sending through SMTP",
        "IMAP server: imaps://mail.example.com:993",
        "SMTP server: smtps://smtp.example.com:465",
        "Read-only: only the tools that read mail",
        "Description: Ada's work mail.",
      ]),
    )
  })

  it("uses a password the owner stored, by its name, and does not ask for one", async () => {
    const { createSecret } = await import("./secrets")
    await createSecret(ctx, { name: "Mail password", value: "app-password" })

    const asked = await register({
      kind: "jmap",
      name: "Mail",
      url: "https://mail.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Mail password",
    })

    expect(asked.text).not.toContain("They type")
    const view = await shown()
    expect(view.secretToEnter).toBeNull()
    expect(view.lines).toContain(
      'Authentication: user name and your secret "Mail password" as the password',
    )
  })

  it("is refused, with what to pass instead, when the arguments do not fit", async () => {
    const jmap = { kind: "jmap", name: "Mail", url: "https://mail.example.com" }

    // A mailbox that does not say how it signs in.
    expect(await register(jmap)).toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /A mail account signs in: pass auth_type basic/,
      ),
    })
    // An OpenAPI wrapper is not how a mailbox is added.
    expect(
      await register({
        ...jmap,
        auth_type: "basic",
        username: "ada",
        secret: "pw",
        openapi_schema: PETS,
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /are for kind api; a JMAP mail account takes none/,
      ),
    })
    // A password needs its user name and a secret to hold it.
    expect(
      await register({ ...jmap, auth_type: "basic", secret: "pw" }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(/needs the user name in username/),
    })
    expect(
      await register({ ...jmap, auth_type: "basic", username: "ada" }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /needs the name of the secret that holds the password/,
      ),
    })
    // Sending through SMTP from a user name that is not an address.
    expect(
      await register({
        kind: "imap",
        name: "Mail",
        url: "mail.example.com",
        smtp_url: "smtp.example.com",
        auth_type: "basic",
        username: "ada",
        secret: "pw",
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(/Pass mail_from/),
    })
    // An address the owner's own form would refuse.
    expect(
      await register({
        ...jmap,
        url: "https://ada:secret@mail.example.com",
        auth_type: "oauth",
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(/user name or password/),
    })
    expect(
      await register({
        ...jmap,
        auth_type: "basic",
        username: "ada:x",
        secret: "pw",
      }),
    ).toMatchObject({ isError: true, text: expect.stringMatching(/colon/) })
    expect(
      await register({
        ...jmap,
        auth_type: "basic",
        username: "ada",
        secret: "not allowed!",
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(/The secret's name:/),
    })

    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("proposing a calendar account", () => {
  it("asks for an iCloud account with the app-specific password typed in on PCP, and makes nothing yet", async () => {
    const asked = await register({
      kind: "caldav",
      name: "iCloud",
      url: "caldav.icloud.com",
      auth_type: "basic",
      username: "ada@icloud.com",
      secret: "iCloud app password",
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("Not done yet")

    const view = await shown()
    expect(view.title).toBe("Add the calendar account iCloud?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "CalDAV server: https://caldav.icloud.com/",
        "User name: ada@icloud.com",
        'Authentication: user name and password; the password is saved as a new secret "iCloud app password", and you enter it here when you agree',
        expect.stringMatching(/^Can change things: .*invite nobody/),
      ]),
    )
    expect(view.warning).toMatch(/to this calendar server/)
    expect(view.secretToEnter).toMatchObject({
      name: "iCloud app password",
      login: "ada@icloud.com",
    })
    expect(await db().mcpServer.count()).toBe(0)
    expect(await db().secret.count()).toBe(0)
  })

  it("says read-only, and flags a server on the owner's network to them alone", async () => {
    const asked = await register({
      kind: "caldav",
      name: "Radicale",
      url: "https://radicale.lan/ada/",
      auth_type: "basic",
      username: "ada",
      secret: "Radicale password",
      read_only: true,
    })

    const view = await shown()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Read-only: only the tools that read calendars and reminders",
        "radicale.lan is, or resolves to, a private or local address. If you agree, PCP signs in there from your own network.",
      ]),
    )
    expect(asked.text).not.toContain("private")
  })

  it("is refused over http:// to a public address, or without a sign-in", async () => {
    expect(
      await register({
        kind: "caldav",
        name: "Cal",
        url: "http://caldav.icloud.com/",
        auth_type: "basic",
        username: "ada",
        secret: "pw",
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(/unencrypted/),
    })
    expect(
      await register({ kind: "caldav", name: "Cal", url: "caldav.icloud.com" }),
    ).toMatchObject({ isError: true, text: expect.stringMatching(/signs in/) })
    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("an address on the owner's own network", () => {
  it("flags an MCP server's private address to the owner, and does not tell the assistant", async () => {
    for (const url of [
      "http://192.168.1.30:8080/mcp",
      "https://mcp.home.example/mcp",
      "http://[::1]:3000/mcp",
      "http://169.254.169.254/latest",
    ]) {
      // shown() reads the newest request; requests made in the same
      // millisecond would tie.
      await db().permissionRequest.deleteMany()
      const asked = await register({ name: "Linear", url })
      expect(asked.isError, url).toBe(false)
      // What a name resolves to is not the assistant's to learn: it could
      // map the owner's network with proposals.
      expect(asked.text, url).not.toMatch(/private or local/)

      const host = new URL(url).hostname.replace(/^\[|\]$/g, "")
      expect((await shown()).lines, url).toContainEqual(
        `${host} is, or resolves to, a private or local address. A server an assistant proposes reaches public addresses only: allow private addresses below as you agree, or later on its page.`,
      )
      expect((await shown()).offersPrivateAddresses, url).toBe(true)
    }
  })

  it("offers the owner no private addresses for a public server or a mail account", async () => {
    await register({ name: "Linear", url: "https://mcp.linear.example/mcp" })
    expect((await shown()).offersPrivateAddresses).toBe(false)

    await db().permissionRequest.deleteMany()
    await register({
      kind: "imap",
      name: "Home mail",
      url: "mail.lan",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Home mail password",
    })
    expect((await shown()).offersPrivateAddresses).toBe(false)
  })

  it("never takes public-only from the assistant", async () => {
    for (const extra of [
      { public_only: false },
      { allow_private: true },
      { private_addresses: true },
    ]) {
      const asked = await register({
        name: "Linear",
        url: "http://192.168.1.30:8080/mcp",
        ...extra,
      })
      expect(asked.isError, JSON.stringify(extra)).toBe(true)
    }
    expect(await db().permissionRequest.count()).toBe(0)
  })

  describe("approved", () => {
    const NO_SYNC = {
      callTool: async () => {
        throw new Error("no call runs here")
      },
      syncTools: async () => ({
        status: "error" as const,
        message: "It could not be reached.",
        toolCount: 0,
      }),
    }

    async function approve(allowPrivate?: boolean) {
      const row = await db().permissionRequest.findFirstOrThrow({
        orderBy: { createdAt: "desc" },
      })
      const result = await decidePermission(
        ctx,
        row.id,
        "allow_once",
        { publicUrl: PUBLIC_URL, allowPrivate },
        NO_SYNC,
      )
      const after = await db().permissionRequest.findUniqueOrThrow({
        where: { id: row.id },
      })
      const text = (result.content as Array<{ text?: string }>)
        .map((part) => part.text ?? "")
        .join("")

      return { server: await getServer(ctx, after.serverId!), text }
    }

    it("stays public-only unless the owner ticks Allow private addresses, and links its switch", async () => {
      await register({ name: "Home", url: "http://192.168.1.30:8080/mcp" })
      const left = await approve()
      expect(left.server.publicOnly).toBe(true)
      expect(left.text.trimEnd().split("\n").at(-1)).toBe(
        `[Allow private addresses for Home](${PUBLIC_URL}/servers/${left.server.id}#public-only)`,
      )

      await register({ name: "Home 2", url: "http://192.168.1.30:8080/mcp" })
      const allowed = await approve(true)
      expect(allowed.server.publicOnly).toBe(false)
      expect(allowed.text).not.toContain("#public-only")
    })

    it("on a hosted PCP never offers or takes the tick, and links no switch", async () => {
      vi.stubEnv("PCP_EDITION", "hosted")

      try {
        await register({ name: "Home", url: "http://192.168.1.30:8080/mcp" })
        const view = await shown()
        expect(view.offersPrivateAddresses).toBe(false)
        expect(view.lines.join("\n")).toContain(
          "192.168.1.30 is, or resolves to, a private or local address. This PCP is hosted by pcp.gg, which does not offer private addresses yet. PCP will refuse every request there.",
        )

        await expect(approve(true)).rejects.toMatchObject({
          name: "NotInEditionError",
        })

        const left = await approve()
        expect(left.server.publicOnly).toBe(true)
        expect(left.text).not.toContain("#public-only")
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it("ignores the tick on a request that was not flagged private", async () => {
      await register({ name: "Linear", url: "https://mcp.linear.example/mcp" })
      const { server, text } = await approve(true)

      expect(server.publicOnly).toBe(true)
      expect(text).not.toContain("#public-only")
    })

    it("makes an endpoint at a private address the same way", async () => {
      const local = JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Local" },
        servers: [{ url: "http://127.0.0.1:9/v1" }],
        paths: { "/pets": { get: { operationId: "listPets" } } },
      })

      await register({ name: "Local", openapi_schema: local })
      expect((await shown()).offersPrivateAddresses).toBe(true)
      const left = await approve()
      expect(left.server.publicOnly).toBe(true)
      expect(left.text).toContain("its calls are refused")
      expect(left.text).toContain(
        `(${PUBLIC_URL}/servers/${left.server.id}#public-only)`,
      )

      await register({ name: "Local 2", openapi_schema: local })
      const allowed = await approve(true)
      expect(allowed.server.publicOnly).toBe(false)
      expect(allowed.text).not.toContain("#public-only")
    })
  })

  it("does not flag a name that does not resolve", async () => {
    await register({ name: "Nowhere", url: "https://nowhere.example/mcp" })

    expect((await shown()).lines.join("\n")).not.toMatch(/private or local/)
  })

  it("flags the private IMAP and SMTP servers of a proposed mail account", async () => {
    const asked = await register({
      kind: "imap",
      name: "Home mail",
      url: "mail.lan",
      smtp_url: "smtp.lan",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Home mail password",
    })

    expect((await shown()).lines).toContainEqual(
      "mail.lan and smtp.lan are, or resolve to, private or local addresses. If you agree, PCP signs in there from your own network.",
    )
    expect(asked.text).not.toMatch(/private or local/)

    await db().permissionRequest.deleteMany()
    await register({
      kind: "imap",
      name: "Mixed mail",
      url: "mail.example.com",
      smtp_url: "smtp.lan",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Mixed mail password",
    })

    expect((await shown()).lines).toContainEqual(
      "smtp.lan is, or resolves to, a private or local address. If you agree, PCP signs in there from your own network.",
    )

    await register({
      kind: "imap",
      name: "Work mail",
      url: "mail.example.com",
      smtp_url: "smtp.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Work mail password",
    })

    expect((await shown()).lines.join("\n")).not.toMatch(/private or local/)
  })
})

describe("what register_server has always taken", () => {
  it("asks for an MCP server by its address", async () => {
    const asked = await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      auth_type: "header",
      secret: "Linear API key",
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.title).toBe("Add the server Linear?")
    expect(view.lines).toContain("Address: https://mcp.linear.example/mcp")
    expect(view.lines.join("\n")).not.toMatch(/private or local/)
  })

  it("asks for an API from its OpenAPI document, with a user name and password if it takes Basic", async () => {
    const asked = await register({
      name: "Pets",
      openapi_schema: PETS,
      url: "https://api.example.com/v1",
      auth_type: "basic",
      username: "ada",
      secret: "Pets password",
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain("They type the password for ada in there")
    const view = await shown()
    expect(view.title).toBe("Add the API endpoint Pets?")
    expect(view.lines).toContain(
      'Authentication: sends a new secret, saved as "Pets password", as the password for ada (HTTP Basic); you enter its value here when you agree',
    )
  })

  it("keeps saying what an MCP server needs, and where a mailbox goes", async () => {
    expect(await register({ name: "Nothing" })).toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /needs its address in url.*kind jmap or imap/,
      ),
    })
    expect(
      await register({
        name: "Linear",
        url: "https://mcp.linear.example/mcp",
        auth_type: "basic",
        username: "ada",
        secret: "pw",
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /MCP server sends a secret in a header or signs in with OAuth/,
      ),
    })
  })
})

describe("a secret the owner already has", () => {
  /** The gateway again, for a token that may or may not manage endpoints. */
  async function connectAs(manageEndpoints: boolean) {
    await client.close()
    const { token } = await createApiToken(ctx, {
      name: manageEndpoints ? "Manager" : "Helper",
      allowAllServers: true,
      serverIds: [],
      manageEndpoints,
    })
    const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, [], {
      lookupHost: async () => ["203.0.114.7"],
    }).connect(serverSide)
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
  }

  async function linearKey() {
    const key = await createSecret(ctx, {
      name: "Linear API key",
      value: "lin_live_0123456789",
    })
    for (const [name, url] of [
      ["Linear", "https://mcp.linear.example/mcp"],
      ["Linear staging", "https://staging.linear.example/mcp"],
    ]) {
      await createServer(ctx, {
        name: name!,
        url: url!,
        authType: "header",
        authSecretId: key.id,
      })
    }
  }

  const proposal = {
    name: "Linear issues",
    openapi_schema: PETS,
    url: "https://api.example.com/v1",
    auth_type: "header",
    header_name: "X-API-Key",
    value_template: "{{secret}}",
    secret: "Linear API key",
  }
  const REUSED =
    'Reuses your secret "Linear API key", already used by Linear and Linear staging: you do not enter it again'

  it("tells the owner and a token that manages endpoints what already uses it", async () => {
    await linearKey()
    await connectAs(true)

    const asked = await register(proposal)

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain(REUSED)
    expect(asked.text).not.toContain("They type")
    expect(asked.text).not.toContain("lin_live_0123456789")
    const view = await shown()
    expect(view.secretToEnter).toBeNull()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        'Authentication: sends your secret "Linear API key" in the X-API-Key header',
        REUSED,
      ]),
    )
  })

  it("says so when nothing uses it yet", async () => {
    await createSecret(ctx, { name: "Linear API key", value: "lin_live_0" })
    await connectAs(true)

    expect((await register(proposal)).text).toContain(
      'Reuses your secret "Linear API key", not used by anything yet: you do not enter it again',
    )
  })

  it("shows what uses it to the owner alone when the token does not manage endpoints", async () => {
    await linearKey()
    await connectAs(false)

    const asked = await register(proposal)

    expect(asked.isError).toBe(false)
    expect(asked.text).not.toContain("Linear staging")
    expect((await shown()).lines).toContain(REUSED)
  })

  it("treats the name of a secret PCP manages as a new secret", async () => {
    await writeManagedSecret(ctx, {
      name: "Build box SSH key",
      description: "PCP's SSH key for Build box.",
      value: "-----BEGIN OPENSSH PRIVATE KEY-----",
      kind: "ssh_key",
    })
    await writeManagedSecret(ctx, {
      name: "Calendar sign-in",
      description: "OAuth tokens",
      value: "{}",
      kind: "oauth",
    })
    await connectAs(true)

    for (const name of ["Build box SSH key", "Calendar sign-in"]) {
      const asked = await register({ ...proposal, secret: name })

      expect(asked.isError).toBe(false)
      expect(asked.text).toContain(
        `They type the value of the secret "${name}" in there`,
      )
      expect(asked.text).not.toContain("Reuses your secret")
      const view = await shown()
      expect(view.secretToEnter?.name).toBe(name)
      expect(view.lines).toContain(
        `Authentication: sends a new secret, saved as "${name}", in the X-API-Key header; you enter its value here when you agree`,
      )
    }
  })
})

describe("another server of a definition", () => {
  const NO_SYNC = {
    callTool: async () => {
      throw new Error("no call runs here")
    },
    syncTools: async () => ({
      status: "ok" as const,
      message: "",
      toolCount: 0,
    }),
  }

  /** The owner's endpoint, with a secret, an edit and a tool's description. */
  async function ownerEndpoint() {
    const key = await createSecret(ctx, { name: "Gaaf key", value: "k-1" })
    const { id } = await createEndpoint(ctx, {
      name: "Coolify gaaf",
      description: "Coolify's API.",
      baseUrl: "https://gaaf.example.net/v1",
      specSource: "upload",
      specText: PETS,
      patches: [
        {
          op: "add",
          path: "/paths/~1pets/get/summary",
          value: "List the pets",
        },
      ],
      readOnly: false,
      authType: "header",
      authHeaderName: "Authorization",
      authValueTemplate: "Bearer {{secret}}",
      authSecretId: key.id,
    })
    await setToolDescription(ctx, id, "listPets", "Every pet, by name.")
    return getServer(ctx, id)
  }

  /** The gateway for a token that sees the servers made so far. */
  async function connectSeeing(serverIds?: string[], manageEndpoints = false) {
    await client.close()
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: serverIds === undefined,
      serverIds: serverIds ?? [],
      manageEndpoints,
    })
    const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope), {
      lookupHost: async () => ["203.0.114.7"],
    }).connect(serverSide)
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
  }

  async function approve() {
    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })

    return decidePermission(
      ctx,
      row.id,
      "allow_once",
      { publicUrl: PUBLIC_URL },
      NO_SYNC,
    )
  }

  it("asks for an endpoint of the same definition at its own address, with the definition's schema, and makes nothing yet", async () => {
    const source = await ownerEndpoint()
    await connectSeeing()

    const asked = await register({
      name: "Coolify plek",
      definition: source.slug,
      url: "https://plek.example.net/v1",
      read_only: true,
      note: "The plek.je production host.",
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.title).toBe("Add the API endpoint Coolify plek?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Address: https://plek.example.net/v1",
        `Another server of Coolify gaaf, beside ${source.slug}: it shares their description, schema, edits and tool descriptions, so a change to those changes every one of them`,
        "Its tools ask you first, for every token, as a new server's do",
        "Schema: the one they share",
        "Edits: 1 change to the schema, applied before the tools are made",
        "Read-only: only GET operations become tools",
        "Description: Coolify's API.",
        "Your note on it, which every assistant that sees it reads as yours:\nThe plek.je production host.",
      ]),
    )
    // Nothing exists yet, and no copy of the schema waits on the request.
    expect(await db().mcpServer.count({ where: { kind: "openapi" } })).toBe(1)
    const row = await db().permissionRequest.findFirstOrThrow()
    const args = JSON.parse(
      decryptString(
        ctx.dek,
        Buffer.from(row.argsCiphertext),
        `permission_request:${row.id}`,
      ),
    ) as { endpoint: { spec: string } }
    expect(args.endpoint.spec).toBe("")
  })

  it("makes it on approval from the definition's schema, edits and descriptions, public-only, with the note and no levels", async () => {
    const source = await ownerEndpoint()
    await writeToolAccess(
      ctx,
      (await createApiToken(ctx, { name: "Other", allowAllServers: true })).id,
      source.id,
      "listPets",
      "allowed",
    )
    await connectSeeing()
    await register({
      name: "Coolify plek",
      definition: source.slug,
      url: "https://plek.example.net/v1",
      note: "The plek.je production host.",
    })

    const done = await approve()

    expect(done.isError).not.toBe(true)
    const made = await serverNamed(ctx, "Coolify plek")
    expect(made).toMatchObject({
      definitionId: source.definitionId,
      description: "Coolify's API.",
      url: "https://plek.example.net/v1",
      publicOnly: true,
      authType: "none",
      authSecretId: null,
    })
    const [mine, theirs] = await Promise.all([
      storedSpec(ctx, made.id),
      storedSpec(ctx, source.id),
    ])
    expect(mine!.hash).toBe(theirs!.hash)
    expect(mine!.patches).toEqual(theirs!.patches)
    expect(
      made.tools.find((tool) => tool.name === "listPets")?.descriptionOverride,
    ).toBe("Every pet, by name.")
    expect(readServerNote(ctx, made)).toBe("The plek.je production host.")
    // The source's levels stay the source's.
    expect(
      await db().apiTokenToolAccess.count({ where: { serverId: made.id } }),
    ).toBe(0)
  })

  it("makes nothing when the definition changed after the owner was asked", async () => {
    const source = await ownerEndpoint()
    await connectSeeing()
    await register({
      name: "Coolify plek",
      definition: source.slug,
      url: "https://plek.example.net/v1",
    })
    await setToolDescription(ctx, source.id, "listPets", "Something else.")

    const done = await approve()

    expect(JSON.stringify(done)).toMatch(/has changed since this was asked/)
    expect(await db().mcpServer.count({ where: { kind: "openapi" } })).toBe(1)
  })

  it("asks for an MCP server of the same definition, and makes it on approval", async () => {
    const { id } = await createServer(ctx, {
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      description: "Issues and projects.",
      authType: "none",
    })
    const source = await getServer(ctx, id)
    await connectSeeing()

    const asked = await register({
      name: "Linear staging",
      definition: "linear",
      url: "https://staging.linear.example/mcp",
    })

    expect(asked.isError).toBe(false)
    expect((await shown()).lines).toEqual(
      expect.arrayContaining([
        "Another server of Linear, beside linear: it shares their description and tool descriptions, so a change to those changes every one of them",
        "Description: Issues and projects.",
      ]),
    )
    await approve()
    const made = await serverNamed(ctx, "Linear staging")
    expect(made).toMatchObject({
      definitionId: source.definitionId,
      description: "Issues and projects.",
      publicOnly: true,
    })
  })

  it("is refused for a definition the token does not see, a kind that is not its, or a note that does not fit", async () => {
    const source = await ownerEndpoint()
    const { id: other } = await createServer(ctx, {
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      authType: "none",
    })
    await connectSeeing([other])

    const hidden = await register({
      name: "Coolify plek",
      definition: source.slug,
      url: "https://plek.example.net/v1",
    })
    expect(hidden).toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /No MCP server, API endpoint or service called coolify-gaaf that this token sees, .*Those it sees: linear\./,
      ),
    })

    await connectSeeing()
    expect(
      await register({
        name: "Coolify plek",
        kind: "mcp",
        definition: source.slug,
        url: "https://plek.example.net/v1",
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(/is an API endpoint: its kind is api/),
    })
    expect(
      await register({
        name: "Coolify plek",
        definition: source.slug,
        url: "https://plek.example.net/v1",
        openapi_schema: PETS,
      }),
    ).toMatchObject({
      isError: true,
      text: expect.stringMatching(
        /the schema and its edits are the definition's/,
      ),
    })

    for (const note of ["Two\nlines", "x".repeat(301), "Hidden​thing"]) {
      expect(
        (
          await register({
            name: "Coolify plek",
            definition: source.slug,
            url: "https://plek.example.net/v1",
            note,
          })
        ).isError,
      ).toBe(true)
    }
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("lets update_endpoint propose the note and detach, each in a call of its own", async () => {
    const source = await ownerEndpoint()
    await createEndpoint(ctx, {
      name: "Coolify plek",
      baseUrl: "https://plek.example.net/v1",
      specSource: "upload",
      specText: PETS,
      readOnly: false,
      authType: "none",
      definitionId: source.definitionId,
    })
    await connectSeeing(undefined, true)
    const update = async (args: Record<string, unknown>) => {
      const result = await client.callTool(entryCall("update_endpoint", args))
      return {
        isError: result.isError === true,
        text: (result.content as Array<{ text?: string }>)
          .map((part) => part.text ?? "")
          .join(""),
      }
    }

    expect(
      await update({ endpoint: source.slug, note: "Gaaf.", detach: true }),
    ).toMatchObject({
      isError: true,
      text: expect.stringContaining(
        "note and detach each go in a call of their own",
      ),
    })
    expect(
      await update({ endpoint: source.slug, note: "Gaaf.", name: "Other" }),
    ).toMatchObject({
      isError: true,
      text: expect.stringContaining("note goes in a call of its own"),
    })
    expect(await db().permissionRequest.count()).toBe(0)

    expect(
      (await update({ endpoint: source.slug, note: "The gaaf host." })).text,
    ).toContain("Not done yet")
    expect((await shown()).title).toBe(
      "Save this as your note on Coolify gaaf?",
    )

    expect(
      (await update({ endpoint: source.slug, detach: true })).text,
    ).toContain("Not done yet")
    const detach = await shown()
    expect(detach.kind).toBe("endpoint_change")
    expect(detach.title).toBe("Detach Coolify gaaf?")
    expect(detach.lines).toContain(
      "Shares its description, schema, edits and tool descriptions with: coolify-plek",
    )
    // Nothing was written by asking.
    expect(readServerNote(ctx, await getServer(ctx, source.id))).toBeNull()
    expect((await getServer(ctx, source.id)).definitionId).toBe(
      source.definitionId,
    )
  })

  it("puts a note on any new server, for the owner to read whole", async () => {
    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      note: "The team's tracker.",
    })

    expect((await shown()).lines).toContain(
      "Your note on it, which every assistant that sees it reads as yours:\nThe team's tracker.",
    )
  })
})

describe("proposing a service", () => {
  const IMAGE = `ghcr.io/docling-project/docling-serve-cpu@sha256:${"c".repeat(64)}`
  const DEFINITION = {
    image: IMAGE,
    source: "ghcr.io/docling-project/docling-serve-cpu:latest",
    ports: [{ container: 5001 }],
    env: [
      { name: "DOCLING_SERVE_API_KEY", required: true },
      { name: "DOCLING_SERVE_ENABLE_UI", value: "false" },
    ],
    volumes: [{ name: "cache", path: "/opt/cache" }],
    health: { kind: "http", port: 5001, path: "/health" },
    registers: {
      kind: "openapi",
      port: 5001,
      specPath: "/openapi.json",
      auth: {
        env: "DOCLING_SERVE_API_KEY",
        header: "X-Api-Key",
        template: "{{secret}}",
      },
    },
  }
  let launched: ServiceLaunchInput[]

  /** The owner's SSH server, its host key pinned (as rows: nothing connects). */
  async function sshServer(name = "Build box", pinned = true) {
    const { id } = await createSshServer(ctx, {
      name,
      host: "build.ada-home.net",
      port: 22,
      username: "deploy",
    })

    if (pinned) {
      await writeServer(ctx, id, {
        sshHostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake",
      })
    }

    return getServer(ctx, id)
  }

  async function connectSeeing(serverIds?: string[]) {
    await client.close()
    const { token } = await createApiToken(ctx, {
      name: "Claude",
      allowAllServers: serverIds === undefined,
      serverIds: serverIds ?? [],
    })
    const scope = { ...(await resolveApiToken(token))!, publicUrl: PUBLIC_URL }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildGatewayServer(scope, await loadGatewayServers(scope), {
      lookupHost: async () => ["203.0.114.7"],
    }).connect(serverSide)
    client = new Client({ name: "test", version: "1.0.0" })
    await client.connect(clientSide)
  }

  /** What launchService makes, as rows: the service, on its definition. */
  const executor = {
    callTool: async () => {
      throw new Error("no call runs here")
    },
    syncTools: async () => ({
      status: "ok" as const,
      message: "",
      toolCount: 0,
    }),
    launchService: async (
      launchCtx: VaultContext,
      input: ServiceLaunchInput,
    ) => {
      launched.push(input)
      const id = `svc-${launched.length}`
      const definition = input.definitionId
        ? (await serviceOfDefinition(launchCtx, input.definitionId)).definition
        : parseServiceDefinition(input.definition)

      await db().mcpServer.create({
        data: serverCreateData(ctx, {
          id,
          vaultId: launchCtx.vaultId,
          kind: "service",
          name: `${input.name} service`,
          slug: `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-service`,
          description: input.description ?? "",
          url: "pcp:service",
          definitionId: input.definitionId ?? null,
          serviceSpec: {
            create: {
              plainDefinition: JSON.stringify(definition),
              hash: serviceDefinitionHash(ctx, definition),
              hostId: input.hostId,
              engine: "docker",
              plainContainerName: `pcp-${id}`,
              env: JSON.stringify(input.env),
            },
          },
        }),
      })
      await ensureDefinition(ctx, id)

      return {
        id,
        registeredId: null,
        registeredKind: null,
        message: `${input.name} is running.`,
      }
    },
  }

  async function approve(secretValue?: string, alsoAllow?: string[]) {
    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })

    return decidePermission(
      ctx,
      row.id,
      "allow_once",
      {
        publicUrl: PUBLIC_URL,
        ...(secretValue ? { secretValue } : {}),
        ...(alsoAllow ? { alsoAllow } : {}),
      },
      executor,
    )
  }

  beforeEach(() => {
    launched = []
  })

  it("offers the owner to give one that wants it access to PCP, which the assistant never sets", async () => {
    const host = await sshServer()
    await connectSeeing()
    const ask = (more: Record<string, unknown> = {}) =>
      register({
        name: "Agent",
        kind: "service",
        description: "Runs an agent.",
        service: {
          ...DEFINITION,
          env: [
            ...DEFINITION.env,
            { name: "PCP_MCP_URL", pcp: "address" },
            { name: "PCP_MCP_TOKEN", pcp: "token" },
          ],
        },
        ssh_server: host.slug,
        env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
        ...more,
      })

    const refused = await ask({
      env_secrets: [
        { name: "DOCLING_SERVE_API_KEY", secret: "Docling key" },
        { name: "PCP_MCP_TOKEN", secret: "Docling key" },
      ],
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/Leave it out of env_secrets/)

    await ask()
    const view = await shown()
    expect(view.pcpAccess).toEqual({
      tokenName: "Agent sessions",
      variables: { address: "PCP_MCP_URL", token: "PCP_MCP_TOKEN" },
      required: false,
    })
    expect(view.lines.join("\n")).toMatch(
      /Variable PCP_MCP_TOKEN: an API token of its own/,
    )

    const choice = {
      url: "https://pcp.example.com/mcp",
      allowAllServers: true,
      readAllowed: true,
    }
    const { isError } = await decidePermission(
      ctx,
      view.id,
      "allow_once",
      {
        publicUrl: PUBLIC_URL,
        secretValue: "typed-by-the-owner",
        pcpAccess: choice,
      },
      executor,
    )
    expect(isError).not.toBe(true)
    expect(launched.at(-1)?.pcpAccess).toMatchObject(choice)

    // A yes without it launches the service with none.
    await ask({
      name: "Second",
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Second key" }],
    })
    await approve("typed-by-the-owner")
    expect(launched.at(-1)).toMatchObject({ name: "Second" })
    expect(launched.at(-1)).not.toHaveProperty("pcpAccess")
  })

  it("asks for folders of the SSH server showing each and its access, and launches with those alone", async () => {
    const host = await sshServer()
    await connectSeeing()
    const ask = (folders: unknown[], more: Record<string, unknown> = {}) =>
      register({
        name: "Library",
        kind: "service",
        description: "Sorts a media library.",
        service: DEFINITION,
        ssh_server: host.slug,
        env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Library key" }],
        folders,
        ...more,
      })

    // Nothing of the machine's own gets as far as the owner.
    for (const folder of ["/etc", "/srv/../etc", "/home/ada", "/"]) {
      const refused = await ask([{ folder, path: "/data", access: "read" }])
      expect(refused.isError, folder).toBe(true)
    }
    // Nor one without its access said, or for what is no service.
    expect((await ask([{ folder: "/srv/media", path: "/data" }])).isError).toBe(
      true,
    )
    expect(
      (
        await register({
          name: "Plain",
          url: "https://mcp.example.com/mcp",
          folders: [{ folder: "/srv/media", path: "/data", access: "read" }],
        })
      ).text,
    ).toMatch(/folders/)
    expect(await db().permissionRequest.count()).toBe(0)

    const folders = [
      { folder: "/srv/media", path: "/data", access: "write" },
      { folder: "/srv/books", path: "/books", access: "read" },
    ]
    await ask(folders, { run_as_login: true })
    const text = (await shown()).lines.join("\n")
    expect(text).toContain("/srv/media at /data, read and write")
    expect(text).toContain("/srv/books at /books, read only")
    expect(text).toMatch(
      /can change, move and delete every file in \/srv\/media /,
    )
    expect(launched).toEqual([])

    await approve("typed-by-the-owner")
    expect(launched[0]!.folders).toEqual({ folders, runAsLogin: true })
  })

  it("asks to launch one, showing everything it runs, and launches nothing yet", async () => {
    const host = await sshServer()
    await connectSeeing()

    const asked = await register({
      name: "Docling",
      kind: "service",
      description: "Documents to Markdown.",
      service: DEFINITION,
      ssh_server: host.slug,
      publish_ports: [{ container: 5001, host: 8001 }],
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
      note: "On the build box.",
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain('the value of the secret "Docling key"')
    const view = await shown()
    expect(view.kind).toBe("service_change")
    expect(view.title).toBe("Launch the service Docling on Build box?")
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Runs on your SSH server Build box (build.ada-home.net), with the Docker or Podman there",
        `Image: ${IMAGE}`,
        "Updates from: ghcr.io/docling-project/docling-serve-cpu:latest, when you update it on its page",
        "Published on 127.0.0.1: 8001 → 5001 (the SSH server's own loopback: PCP reaches it through the SSH connection)",
        'Variable DOCLING_SERVE_API_KEY: a new secret, saved as "Docling key", which you enter here when you agree',
        "Variable DOCLING_SERVE_ENABLE_UI: its fixed value, false",
        "Named volumes of its own: cache at /opt/cache",
        "Health check: GET /health on port 5001",
        "PCP adds an API endpoint from /openapi.json on port 5001, sending DOCLING_SERVE_API_KEY's secret in X-Api-Key",
        "Your note on it, which every assistant that sees it reads as yours:\nOn the build box.",
      ]),
    )
    expect(view.warning).toMatch(/Only agree if you trust the image/)
    expect(view.full?.[0]?.text).toContain(IMAGE)
    expect(view.secretToEnter).toMatchObject({
      name: "Docling key",
      exists: false,
    })
    expect(view.decisions.map((decision) => decision.label)).toEqual([
      "Launch it",
      "Not now",
    ])
    expect(await db().mcpServer.count({ where: { kind: "service" } })).toBe(0)
  })

  it("asks to launch one that signs in and makes its own token, showing both, and needs no secret named for it", async () => {
    const host = await sshServer()
    await connectSeeing()

    const asked = await register({
      name: "Sessions",
      kind: "service",
      description: "Claude Code sessions.",
      service: {
        ...DEFINITION,
        env: [
          {
            name: "DOCLING_SERVE_API_KEY",
            required: true,
            generated: true,
          },
        ],
        registers: {
          kind: "mcp",
          port: 5001,
          path: "/mcp",
          auth: {
            env: "DOCLING_SERVE_API_KEY",
            header: "Authorization",
            template: "Bearer {{secret}}",
          },
        },
        signin: {
          style: "paste_code",
          status: { tool: "login_status", signed_in: "signed_in" },
          start: { tool: "login_start", url: "url" },
          finish: { tool: "login_finish", argument: "code" },
        },
      },
      ssh_server: host.slug,
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Variable DOCLING_SERVE_API_KEY: a random value PCP makes when it launches and keeps itself; nobody types, chooses or sees it",
        "It signs in to an account of yours: on PCP's sign-in page, PCP calls its login_start for the provider's address and its login_finish with the code you paste (as code), whatever their tiers, on your own action only; it reads login_status by itself, for any token, only while that tool's tier is Read (its tiers are known once its tools are read). An assistant only gets the link to that page",
      ]),
    )
    expect(view.secretToEnter ?? null).toBeNull()

    await approve()
    expect(launched[0]?.env).toEqual({})
  })

  it("refuses a secret named for a variable PCP makes itself, with generate or without", async () => {
    const host = await sshServer()
    await connectSeeing()
    const service = {
      ...DEFINITION,
      env: [{ name: "DOCLING_SERVE_API_KEY", required: true, generated: true }],
    }

    for (const entry of [
      { name: "DOCLING_SERVE_API_KEY", secret: "Docling key" },
      {
        name: "DOCLING_SERVE_API_KEY",
        secret: "Docling key",
        generate: { length: 32 },
      },
    ]) {
      const asked = await register({
        name: "Docling",
        kind: "service",
        service,
        ssh_server: host.slug,
        env_secrets: [entry],
      })

      expect(asked.isError).toBe(true)
      expect(asked.text).toMatch(
        /DOCLING_SERVE_API_KEY takes a value PCP makes itself when it launches the service \(generated\): leave it out of env_secrets/,
      )
    }
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("shows a publish address on the SSH server's network as reaching the service", async () => {
    const host = await sshServer()
    await connectSeeing()

    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      publish_address: "0.0.0.0",
      publish_ports: [{ container: 5001, host: 5001 }],
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })

    expect((await shown()).lines).toContain(
      "Published on 0.0.0.0: 5001 → 5001 (every address of the SSH server: anything on its network reaches it)",
    )
  })

  it("says a host port left out is one PCP picks, and refuses that where the network needs a fixed one", async () => {
    const host = await sshServer()
    await connectSeeing()

    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      publish_ports: [{ container: 5001 }],
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    expect((await shown()).lines).toContain(
      "Published on 127.0.0.1: a free port PCP picks when it starts → 5001 (the SSH server's own loopback: PCP reaches it through the SSH connection)",
    )

    const refused = await register({
      name: "Docling two",
      service: DEFINITION,
      ssh_server: host.slug,
      publish_address: "0.0.0.0",
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    expect(refused.text).toMatch(/needs a host port .* loopback/)
  })

  it("launches exactly what was shown on approval, with the secret the owner typed", async () => {
    const host = await sshServer()
    await connectSeeing()
    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })

    const done = await approve("dk-typed-by-the-owner")

    expect(done.isError).not.toBe(true)
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "Docling key"),
    })
    expect(launched).toEqual([
      expect.objectContaining({
        name: "Docling",
        hostId: host.id,
        // The SSH server's own loopback unless the assistant names another,
        // and a host port PCP picks when it launches, unless one is named.
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 5001 }],
        },
        env: { DOCLING_SERVE_API_KEY: secret.id },
        definition: expect.objectContaining({ image: IMAGE }),
      }),
    ])
    expect(JSON.stringify(done)).toContain(
      'The service is \\"docling-service\\"',
    )
    expect(JSON.stringify(done)).not.toContain("dk-typed-by-the-owner")
  })

  it("keeps the secret the owner typed when the launch fails, and says so", async () => {
    const host = await sshServer()
    await connectSeeing()
    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    const launch = executor.launchService
    executor.launchService = async () => {
      throw new PcpError(
        "upstream",
        "Build box did not start pcp-docling: port is already allocated",
      )
    }

    try {
      const done = await approve("dk-typed-by-the-owner")

      expect(done.isError).toBe(true)
      expect(JSON.stringify(done)).toContain("port is already allocated")
      expect(JSON.stringify(done)).toContain(
        'The new secret is kept in PCP as \\"Docling key\\"',
      )
      expect(
        await db().secret.count({ where: secretNameWhere(ctx, "Docling key") }),
      ).toBe(1)
    } finally {
      executor.launchService = launch
    }
  })

  it("reuses a secret the owner stored, by its name", async () => {
    const host = await sshServer()
    const key = await createSecret(ctx, { name: "Docling key", value: "k" })
    await connectSeeing()
    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })

    const view = await shown()
    expect(view.lines).toContain(
      'Variable DOCLING_SERVE_API_KEY: your secret "Docling key"',
    )
    // Outside its scope (#162): shown as also allowing it, ticked, and the
    // yes needs the tick.
    expect(view.alsoAllows).toEqual([
      {
        key: `also:${key.id}:new`,
        secretId: key.id,
        secretName: "Docling key",
        consumerId: null,
        consumer: "Docling",
      },
    ])
    const refused = await approve()
    expect(refused.isError).toBe(true)
    expect(launched).toHaveLength(0)

    await approve(undefined, [`also:${key.id}:new`])
    expect(launched[0]!.env).toEqual({ DOCLING_SERVE_API_KEY: key.id })
    // The service it made is in the secret's scope now.
    expect(await db().secretScope.count({ where: { secretId: key.id } })).toBe(
      1,
    )
  })

  it("shows the header an MCP server it registers sends, and needs that variable's secret named", async () => {
    const host = await sshServer()
    await connectSeeing()
    const mcp = {
      ...DEFINITION,
      env: [{ name: "MCP_TOKEN" }],
      registers: {
        kind: "mcp",
        port: 5001,
        path: "/mcp",
        auth: {
          env: "MCP_TOKEN",
          header: "Authorization",
          template: "Bearer {{secret}}",
        },
      },
    }

    expect(
      (
        await register({
          name: "Docs MCP",
          service: mcp,
          ssh_server: host.slug,
        })
      ).text,
    ).toMatch(
      /The MCP server sends MCP_TOKEN's secret in Authorization: name it in env_secrets/,
    )
    expect(await db().permissionRequest.count()).toBe(0)

    await register({
      name: "Docs MCP",
      service: mcp,
      ssh_server: host.slug,
      env_secrets: [{ name: "MCP_TOKEN", secret: "Docs MCP token" }],
    })
    expect((await shown()).lines).toContain(
      "PCP adds an MCP server at /mcp on port 5001, sending MCP_TOKEN's secret in Authorization",
    )

    await approve("mcp-token-typed-by-the-owner")
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "Docs MCP token"),
    })
    expect(launched[0]!.env).toEqual({ MCP_TOKEN: secret.id })
    expect(launched[0]!.definition).toMatchObject({ registers: mcp.registers })
  })

  it("is refused before the owner is asked when it cannot run as proposed", async () => {
    const host = await sshServer()
    const unpinned = await sshServer("Spare box", false)
    await connectSeeing()
    const propose = (change: Record<string, unknown>) =>
      register({
        name: "Docling",
        service: DEFINITION,
        ssh_server: host.slug,
        env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
        ...change,
      })

    expect(
      (await propose({ service: { ...DEFINITION, image: "docling:latest" } }))
        .text,
    ).toMatch(/pinned by digest/)
    const unpinned_ = Object.fromEntries(
      Object.entries(DEFINITION).filter(
        ([key]) => key !== "image" && key !== "source",
      ),
    )
    expect(
      (
        await propose({
          service: {
            ...unpinned_,
            build: {
              repository: "kaperkunde/docling",
              commit: "a".repeat(40),
              containerfile: "Containerfile",
            },
          },
        })
      ).text,
    ).toMatch(
      /built from a repository on the SSH server, which only the owner sets up/,
    )
    expect((await propose({ ssh_server: "nowhere" })).text).toMatch(
      /No SSH server called nowhere that this token sees/,
    )
    expect((await propose({ ssh_server: unpinned.slug })).text).toMatch(
      /has not pinned Spare box's host key/,
    )
    expect((await propose({ publish_address: "box; id" })).text).toMatch(
      /IP address/,
    )
    expect((await propose({ env_secrets: [] })).text).toMatch(
      /needs DOCLING_SERVE_API_KEY/,
    )
    expect(
      (
        await propose({
          env_secrets: [
            { name: "DOCLING_SERVE_API_KEY", secret: "Docling key" },
            { name: "DOCLING_SERVE_ENABLE_UI", secret: "Another new one" },
          ],
        })
      ).text,
    ).toMatch(/Only one new secret/)
    expect(
      (await propose({ env_secrets: [{ name: "NOPE", secret: "x" }] })).text,
    ).toMatch(/no variable called NOPE/)
    expect(
      (await propose({ publish_ports: [{ container: 9, host: 9 }] })).text,
    ).toMatch(/does not publish/)
    expect((await propose({ url: "https://x.example" })).text).toMatch(
      /takes none of url/,
    )
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("does not reach an SSH server the token does not see", async () => {
    const host = await sshServer()
    const other = await createServer(ctx, {
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      authType: "none",
    })
    await connectSeeing([other.id])

    const asked = await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })

    expect(asked.isError).toBe(true)
    expect(asked.text).toMatch(/that this token sees/)
  })

  it("launches another of a service definition it sees, only while that is as shown", async () => {
    const host = await sshServer()
    // One the owner lets be used anywhere: no "also allows" to tick.
    await createSecret(ctx, { name: "Docling key", value: "k", anywhere: true })
    await connectSeeing()
    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    await approve()
    const first = await getServer(ctx, "svc-1")
    await connectSeeing()

    expect(
      (
        await register({
          name: "Docling two",
          definition: first.slug,
          service: DEFINITION,
          ssh_server: host.slug,
        })
      ).text,
    ).toMatch(/leave service out/)

    const asked = await register({
      name: "Docling two",
      definition: first.slug,
      ssh_server: host.slug,
      publish_ports: [{ container: 5001, host: 5002 }],
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    expect(asked.isError).toBe(false)
    expect((await shown()).lines).toEqual(
      expect.arrayContaining([
        `Another service of Docling service, beside ${first.slug}: it shares their definition, so a change to it changes every one of them`,
      ]),
    )

    await approve()
    expect(launched[1]).toMatchObject({
      name: "Docling two",
      definitionId: first.definitionId,
    })
    expect(launched[1]!.definition).toBeUndefined()

    // Asked again, then the definition changes: nothing is launched.
    await register({
      name: "Docling three",
      definition: first.slug,
      ssh_server: host.slug,
      publish_ports: [{ container: 5001, host: 5003 }],
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    await writeServiceDefinition(ctx, first.id, {
      ...parseServiceDefinition(DEFINITION),
      image: `ghcr.io/docling-project/docling-serve-cpu@sha256:${"d".repeat(64)}`,
    })
    expect(JSON.stringify(await approve())).toMatch(/has changed since/)
    expect(launched).toHaveLength(2)
  })

  it("shows a files folder it names, and the tools that come with it", async () => {
    const host = await sshServer()
    await connectSeeing()

    const asked = await register({
      name: "Docling",
      kind: "service",
      service: {
        ...DEFINITION,
        files: { volume: "cache", path: "/opt/cache/in" },
      },
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Files folder: /opt/cache/in, in its volume cache: its put_file copies a file an assistant has into it, and get_file copies one out",
        "Its tools (status, logs, start, stop, restart, put_file, get_file) and what it adds ask you first, for every token, as a new server's do",
      ]),
    )
    expect(view.full?.[0]?.text).toContain('"files"')

    const outside = await register({
      name: "Docling two",
      kind: "service",
      service: { ...DEFINITION, files: { volume: "data", path: "/data" } },
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    expect(outside.isError).toBe(true)
    expect(outside.text).toMatch(/not one of the service's volumes/)
  })

  it("names its variables' secrets through the resolver, as a service's", async () => {
    const host = await sshServer()
    await createSecret(ctx, { name: "Docling key", value: "k" })
    await connectSeeing()
    resolvedUses()

    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
    })
    await approve()

    expect(new Set(resolvedUses())).toEqual(new Set(["service_env"]))
  })

  it("does not take one-time codes for a variable: their name is a new secret's", async () => {
    const host = await sshServer()
    await createSecret(ctx, {
      name: "Docling codes",
      value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      kind: "totp",
    })
    await connectSeeing()

    await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling codes" }],
    })

    expect((await shown()).lines).toContain(
      'Variable DOCLING_SERVE_API_KEY: a new secret, saved as "Docling codes", which you enter here when you agree',
    )
  })

  it("has PCP make a variable's new secret, as proposed, never handing it back (generate)", async () => {
    const host = await sshServer()
    await connectSeeing()

    const asked = await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [
        {
          name: "DOCLING_SERVE_API_KEY",
          secret: "Docling key",
          generate: { format: "hex", length: 40 },
        },
      ],
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.lines).toContain(
      'Variable DOCLING_SERVE_API_KEY: a new secret, saved as "Docling key", which the assistant proposes PCP makes (40 characters: hex digits); you can type one instead',
    )
    expect(view.secretToEnter).toMatchObject({
      name: "Docling key",
      generate: { format: "hex", length: 40 },
      defaultRecipe: { format: "alphanumeric", length: 48 },
    })

    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })
    const done = await decidePermission(
      ctx,
      row.id,
      "allow_once",
      { publicUrl: PUBLIC_URL, generate: view.secretToEnter!.generate },
      executor,
    )

    expect(done.isError).not.toBe(true)
    const secret = await db().secret.findFirstOrThrow({
      where: secretNameWhere(ctx, "Docling key"),
    })
    const value = await readSecretValue(ctx, secret.id)
    expect(value).toMatch(/^[0-9a-f]{40}$/)
    expect(launched[0]?.env).toEqual({ DOCLING_SERVE_API_KEY: secret.id })
    expect(JSON.stringify(done)).toContain(
      'PCP made the value of the new secret \\"Docling key\\" itself',
    )
    expect(JSON.stringify(done)).not.toContain(value)
    // Nowhere in the request: its arguments and its outcome.
    const after = await db().permissionRequest.findUniqueOrThrow({
      where: { id: row.id },
    })
    const view2 = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })
    expect(JSON.stringify(view2)).not.toContain(value)
    expect(Buffer.from(after.argsCiphertext ?? []).toString()).not.toContain(
      value,
    )
  })

  it("refuses generate for a secret the owner holds, and a recipe that cannot be made", async () => {
    const host = await sshServer()
    await createSecret(ctx, { name: "Docling key", value: "k" })
    await connectSeeing()

    const held = await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [
        {
          name: "DOCLING_SERVE_API_KEY",
          secret: "Docling key",
          generate: {},
        },
      ],
    })
    expect(held.isError).toBe(true)
    expect(held.text).toMatch(/generate is for a new secret only/)

    const top = await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      generate: {},
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "New key" }],
    })
    expect(top.isError).toBe(true)
    expect(top.text).toMatch(/generate goes with the variable/)

    const bad = await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [
        {
          name: "DOCLING_SERVE_API_KEY",
          secret: "New key",
          generate: { format: "hex", exclude: "a" },
        },
      ],
    })
    expect(bad.isError).toBe(true)
    expect(bad.text).toMatch(/not hex/)
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("takes tool_access for what it registers, by name, and refuses it for a service that registers nothing", async () => {
    const host = await sshServer()
    await connectSeeing()

    const asked = await register({
      name: "Docling",
      service: DEFINITION,
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
      tool_access: [{ tools: ["convert_*"], access: "allowed", tier: "read" }],
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.proposedAccess).toEqual({
      tools: null,
      rules: [{ pattern: "convert_*", access: "allowed", tier: "read" }],
      tokenName: "Claude",
    })
    expect(view.lines).toContain(
      "Its tools (status, logs, start, stop, restart) and what it adds ask you first, for every token, as a new server's do, except where you set a level below for what it adds",
    )

    const none = await register({
      name: "Plain",
      service: { ...DEFINITION, registers: { kind: "none" } },
      ssh_server: host.slug,
      env_secrets: [{ name: "DOCLING_SERVE_API_KEY", secret: "Docling key" }],
      tool_access: [{ access: "allowed" }],
    })

    expect(none.isError).toBe(true)
    expect(none.text).toMatch(/this one registers nothing/)
  })
})

describe("levels and tiers proposed with it (tool_access)", () => {
  const NO_SYNC = {
    callTool: async () => {
      throw new Error("no call runs here")
    },
    syncTools: async () => ({
      status: "ok" as const,
      message: "",
      toolCount: 0,
    }),
  }
  const ZOO = JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Zoo" },
    servers: [{ url: "https://api.example.com/v1" }],
    paths: {
      "/pets": {
        get: { operationId: "listPets" },
        post: { operationId: "addPet" },
      },
      "/pets/{id}": {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
        delete: { operationId: "deletePet" },
      },
    },
  })

  async function tokenId() {
    const rows = await db().apiToken.findMany({ select: TOKEN_NAME_SELECT })
    return rows.find((row) => tokenName(ctx, row) === "Claude")!.id
  }

  async function decide(access?: unknown) {
    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })

    return decidePermission(
      ctx,
      row.id,
      "allow_once",
      { publicUrl: PUBLIC_URL, ...(access !== undefined ? { access } : {}) },
      NO_SYNC,
    )
  }

  async function levels(serverId: string) {
    const token = await tokenId()

    return (
      await db().apiTokenToolAccess.findMany({
        where: { tokenId: token, serverId },
      })
    )
      .map((row) => [
        openLevelName(ctx, "api_token_tool_access", `${token}:${serverId}`, {
          key: row.toolName,
          sealed: row.sealed,
        }),
        row.access,
      ])
      .sort()
  }

  it("shows an API's proposal per tool, filled in, and says whose levels they are", async () => {
    const asked = await register({
      name: "Zoo",
      openapi_schema: ZOO,
      tool_access: [
        { tools: ["list*"], access: "allowed", tier: "read" },
        { tools: ["deletePet"], access: "blocked" },
      ],
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.proposedAccess).toEqual({
      tools: [
        { name: "listPets", title: null },
        { name: "addPet", title: null },
        { name: "deletePet", title: null },
      ],
      rules: [
        { pattern: "listPets", access: "allowed", tier: "read" },
        { pattern: "deletePet", access: "blocked" },
      ],
      tokenName: "Claude",
    })
    expect(view.lines.join("\n")).toContain(
      'The assistant proposes levels for 2 tools: 1 to Allowed, 1 to Blocked; tiers for 1 tool: 1 to Read. They are filled in below: the levels are for the token "Claude" only',
    )
    // Nothing exists, and no level is written, before the owner agrees.
    expect(await db().mcpServer.count({ where: { kind: "openapi" } })).toBe(0)
    expect(await db().apiTokenToolAccess.count()).toBe(0)
  })

  it("writes on the yes only what the owner left on the page: levels for the token, tiers on the definition", async () => {
    await register({
      name: "Zoo",
      openapi_schema: ZOO,
      tool_access: [{ access: "allowed" }],
    })

    const done = await decide([
      { pattern: "listPets", access: "allowed", tier: "read" },
      { pattern: "addPet", access: "ask" },
    ])

    expect(done.isError).not.toBe(true)
    const server = await db().mcpServer.findFirstOrThrow({
      where: { kind: "openapi" },
    })
    expect(await levels(server.id)).toEqual([["listPets", "allowed"]])
    expect(
      (
        await db().toolTier.findMany({
          where: { definitionId: server.definitionId },
        })
      ).map((row) => [
        openLevelName(ctx, "tool_tier", row.id, {
          key: row.toolName,
          sealed: row.sealed,
        }),
        row.tier,
      ]),
    ).toEqual([["listPets", "read"]])
    expect(JSON.stringify(done)).toContain(
      "The owner set this token's level for 2 tools",
    )
  })

  it("writes nothing when the yes carries no levels, as before", async () => {
    await register({
      name: "Zoo",
      openapi_schema: ZOO,
      tool_access: [{ access: "allowed" }],
    })

    const done = await decide()

    expect(done.isError).not.toBe(true)
    expect(await db().apiTokenToolAccess.count()).toBe(0)
    expect(JSON.stringify(done)).toContain(
      "They ask the owner the first time they are used",
    )
  })

  it("refuses an owner's level for a tool the request does not have, and leaves it open", async () => {
    await register({
      name: "Zoo",
      openapi_schema: ZOO,
      tool_access: [{ access: "allowed" }],
    })

    const done = await decide([{ pattern: "dropTables", access: "allowed" }])

    expect(done.isError).toBe(true)
    expect(JSON.stringify(done)).toMatch(/not one of its tools/)
    expect(await db().mcpServer.count({ where: { kind: "openapi" } })).toBe(0)
    expect((await shown()).status).toBe("pending")
  })

  it("refuses a name the API does not have before the owner is asked", async () => {
    const asked = await register({
      name: "Zoo",
      openapi_schema: ZOO,
      tool_access: [{ tools: ["feedPets"], access: "allowed" }],
    })

    expect(asked.isError).toBe(true)
    expect(asked.text).toMatch(/The API Zoo has no tool matching "feedPets"/)
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("takes a mail account's fixed tools by name, as the account will have them", async () => {
    const asked = await register({
      name: "Personal mail",
      kind: "imap",
      url: "mail.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Mail password",
      read_only: true,
      tool_access: [{ tools: ["search_emails", "get_*"], access: "allowed" }],
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.proposedAccess?.tools?.map((tool) => tool.name)).not.toContain(
      "send_email",
    )
    expect(view.proposedAccess?.rules.map((rule) => rule.pattern)).toEqual(
      expect.arrayContaining(["search_emails", "get_email"]),
    )

    const sending = await register({
      name: "Personal mail",
      kind: "imap",
      url: "mail.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Mail password",
      read_only: true,
      tool_access: [{ tools: ["send_email"], access: "allowed" }],
    })

    expect(sending.isError).toBe(true)
    expect(sending.text).toMatch(/no tool matching "send_email"/)
  })

  it("keeps an MCP server's names as patterns, saved with the yes and applied once its tools are read", async () => {
    const asked = await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      tool_access: [{ tools: ["search_*"], access: "allowed", tier: "read" }],
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.proposedAccess).toEqual({
      tools: null,
      rules: [{ pattern: "search_*", access: "allowed", tier: "read" }],
      tokenName: "Claude",
    })
    expect(view.lines.join("\n")).toContain(
      "The assistant proposes levels and tiers by tool name, as its tools are not known until PCP first reads them: search_* → Allowed, Read.",
    )

    const done = await decide([
      { pattern: "search_*", access: "allowed" },
      { pattern: "get_issue", tier: "read" },
    ])

    expect(done.isError).not.toBe(true)
    expect(JSON.stringify(done)).toContain(
      "they apply once, to the tools PCP first reads from it",
    )
    const server = await db().mcpServer.findFirstOrThrow({
      where: { kind: "mcp" },
    })
    expect(
      JSON.parse(
        openFromText(
          ctx.dek,
          `mcp_server:${server.id}:pending_access`,
          server.pendingAccess!,
        ),
      ),
    ).toEqual({
      tokenId: await tokenId(),
      rules: [
        { pattern: "search_*", access: "allowed" },
        { pattern: "get_issue", tier: "read" },
      ],
    })
  })
})

describe("limits proposed with it (#143)", () => {
  const NO_SYNC = {
    callTool: async () => {
      throw new Error("no call runs here")
    },
    syncTools: async () => ({
      status: "ok" as const,
      message: "",
      toolCount: 0,
    }),
  }

  async function decide(limits?: unknown) {
    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })

    return decidePermission(
      ctx,
      row.id,
      "allow_once",
      { publicUrl: PUBLIC_URL, ...(limits !== undefined ? { limits } : {}) },
      NO_SYNC,
    )
  }

  it("shows them filled in beside the approval, over the kind's defaults", async () => {
    const asked = await register({
      kind: "imap",
      name: "Mail",
      url: "mail.example.com",
      smtp_url: "smtp.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Mail password",
      limits: { max_concurrent: 1, timeout_ms: 30_000, bytes_per_day: "none" },
    })
    expect(asked.isError).toBe(false)

    const view = await shown()
    const fields = Object.fromEntries(
      view.proposedLimits!.fields.map((field) => [field.field, field]),
    )

    expect(fields.maxConcurrent).toMatchObject({
      label: "Calls at once",
      value: 1,
      defaultValue: 2,
    })
    expect(fields.timeoutMs).toMatchObject({ value: 30_000 })
    expect(fields.bytesPerDay).toMatchObject({ value: null })
    expect(fields.minIntervalMs).not.toHaveProperty("value")
  })

  it("writes them as the owner left them, and none when they sent none", async () => {
    await register({
      name: "Pets",
      openapi_schema: PETS,
      limits: { calls_per_minute: 10 },
    })
    await decide({ callsPerMinute: 5, timeoutMs: 20_000 })
    const pets = await serverNamed(ctx, "Pets")
    expect(await readServerLimits(ctx, pets.id)).toEqual({
      callsPerMinute: 5,
      timeoutMs: 20_000,
    })

    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      limits: { max_concurrent: 1 },
    })
    await decide()
    const linear = await serverNamed(ctx, "Linear")
    expect(await readServerLimits(ctx, linear.id)).toEqual({})
  })

  it("refuses limits past the machine's bounds before asking, and on the page", async () => {
    const asked = await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      limits: { max_concurrent: 500 },
    })
    expect(asked.isError).toBe(true)
    expect(
      await db().permissionRequest.count({ where: { kind: "register" } }),
    ).toBe(0)

    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      limits: { max_concurrent: 2 },
    })
    const answer = await decide({ maxConcurrent: 0 })
    expect(answer.isError).toBe(true)
    expect(answer.content).toMatchObject([
      { text: expect.stringContaining("Calls at once is a whole number") },
    ])
    // Nothing was made: the owner can fix it and answer again.
    expect((await shown()).status).toBe("pending")
  })

  it("takes no limits for a service, which registers its server later", async () => {
    const asked = await register({
      kind: "service",
      name: "Converter",
      ssh_server: "nas",
      service: {},
      limits: { max_concurrent: 1 },
    })

    expect(asked.isError).toBe(true)
    expect(asked.text).toContain("propose_server_limits")
  })
})

describe("secrets named by name (#162)", () => {
  const NO_SYNC = {
    callTool: async () => {
      throw new Error("no call runs here")
    },
    syncTools: async () => ({
      status: "ok" as const,
      message: "",
      toolCount: 0,
    }),
  }

  async function approve(options: { generate?: unknown } = {}) {
    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })

    return decidePermission(
      ctx,
      row.id,
      "allow_once",
      { publicUrl: PUBLIC_URL, ...options },
      NO_SYNC,
    )
  }

  it("resolves each through the resolver for what it is: a header, a basic login, an OAuth client, a mail or calendar account", async () => {
    await createSecret(ctx, { name: "Key", value: "k" })
    await createSecret(ctx, { name: "Second", value: "s" })
    resolvedUses()

    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      auth_type: "header",
      secret: "Key",
      extra_headers: [{ secret: "Second", header_name: "X-Second" }],
    })
    expect(resolvedUses()).toEqual(["header", "header"])

    await register({
      name: "Pets",
      openapi_schema: PETS,
      url: "https://api.example.com/v1",
      auth_type: "basic",
      username: "ada",
      secret: "Key",
    })
    expect(resolvedUses()).toEqual(["basic"])

    await register({
      name: "Calendar",
      url: "https://mcp.linear.example/mcp",
      auth_type: "oauth",
      client_id: "pcp",
      secret: "Key",
    })
    expect(resolvedUses()).toEqual(["oauth_client"])

    await register({
      kind: "jmap",
      name: "Personal mail",
      url: "https://mail.example.com",
      auth_type: "basic",
      username: "ada@example.com",
      secret: "Mail password",
    })
    // Its answer asks the page too, whether one was added since.
    expect(new Set(resolvedUses())).toEqual(new Set(["mail"]))
    // The page asks whether one by that name was added since, the same way.
    await shown()
    expect(resolvedUses()).toEqual(["mail"])
    // And the owner's yes, which finds none and wants a value.
    expect((await approve()).isError).toBe(true)
    expect(resolvedUses()).toContain("mail")

    await register({
      kind: "caldav",
      name: "iCloud",
      url: "caldav.icloud.com",
      auth_type: "basic",
      username: "ada@icloud.com",
      secret: "Key",
    })
    expect(resolvedUses()).toEqual(["caldav"])
  })

  it("never sends one-time codes to a server: their name is a new secret's", async () => {
    await createSecret(ctx, {
      name: "Codes",
      value: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
      kind: "totp",
    })

    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      auth_type: "header",
      secret: "Codes",
    })

    expect((await shown()).secretToEnter).toMatchObject({
      name: "Codes",
      exists: false,
    })
  })

  it("offers to make a header's new secret as a long token and a password for a basic login", async () => {
    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      auth_type: "header",
      secret: "Linear key",
    })
    expect((await shown()).secretToEnter).toMatchObject({
      generate: null,
      defaultRecipe: { format: "alphanumeric", length: 48 },
    })

    await register({
      name: "Pets",
      openapi_schema: PETS,
      url: "https://api.example.com/v1",
      auth_type: "basic",
      username: "ada",
      secret: "Pets password",
    })
    expect((await shown()).secretToEnter).toMatchObject({
      defaultRecipe: { format: "password", length: 24 },
    })
  })

  it("has PCP make a new server's secret as the assistant proposed (generate), stored at once and never handed back", async () => {
    const asked = await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      auth_type: "header",
      secret: "Linear key",
      generate: { format: "base64url", length: 32 },
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.secretToEnter).toMatchObject({
      name: "Linear key",
      generate: { format: "base64url", length: 32 },
    })

    const done = await approve({ generate: view.secretToEnter!.generate })

    expect(done.isError).not.toBe(true)
    const made = await serverNamed(ctx, "Linear")
    const value = await readSecretValue(ctx, made.authSecretId!)
    expect(value).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(JSON.stringify(done)).toContain("PCP made the value")
    expect(JSON.stringify(done)).not.toContain(value)
  })

  it("never makes an OAuth client's secret: the provider issues it", async () => {
    const refused = await register({
      name: "Calendar",
      url: "https://mcp.linear.example/mcp",
      auth_type: "oauth",
      client_id: "pcp",
      secret: "Calendar client secret",
      generate: {},
    })
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/the provider issues it/)

    // Nor on the owner's page: no recipe offered, and none taken.
    await register({
      name: "Calendar",
      url: "https://mcp.linear.example/mcp",
      auth_type: "oauth",
      client_id: "pcp",
    })
    const view = await shown()
    expect(view.secretToEnter).toMatchObject({ clientId: "pcp" })
    expect(view.secretToEnter?.defaultRecipe).toBeNull()
    const done = await approve({ generate: {} })
    expect(done.isError).toBe(true)
    expect(JSON.stringify(done)).toMatch(/the provider issues it/)
    expect(await db().secret.count()).toBe(0)
  })

  it("keeps an answer's link last when PCP made the value, as check_permission replays it", async () => {
    // A server on the owner's network, left public-only: its answer ends
    // with the link to allow private addresses.
    const asked = await register({
      name: "Home tools",
      url: "https://mcp.home.example/mcp",
      auth_type: "header",
      secret: "Home key",
      generate: {},
    })
    expect(asked.isError).toBe(false)
    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })

    const done = await decidePermission(
      ctx,
      row.id,
      "allow_once",
      { publicUrl: PUBLIC_URL, generate: {} },
      {
        ...NO_SYNC,
        syncTools: async () => ({
          status: "error" as const,
          message: "Its address is private.",
          toolCount: 0,
        }),
      },
    )
    const checked = await client.callTool(
      entryCall("check_permission", { id: row.id }),
    )
    const replayed = (checked.content as Array<{ text?: string }>)
      .map((part) => part.text ?? "")
      .join("\n")

    for (const answer of [
      done.content.map((part) => ("text" in part ? part.text : "")).join("\n"),
      replayed,
    ]) {
      expect(answer).toContain("PCP made the value")
      expect(answer.trimEnd()).toMatch(
        /\[Allow private addresses for Home tools\]\([^)]+\)$/,
      )
      expect(answer.indexOf("PCP made the value")).toBeLessThan(
        answer.indexOf("[Allow private addresses"),
      )
    }
  })

  it("makes a numbered new secret when one of that name was added since, never showing its value", async () => {
    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      auth_type: "header",
      secret: "Linear key",
      generate: { format: "hex", length: 32 },
    })
    // The owner added one by that name since the request was made.
    const theirs = await createSecret(ctx, {
      name: "Linear key",
      value: "typed-by-the-owner",
    })

    const done = await approve({ generate: { format: "hex", length: 32 } })

    expect(done.isError).not.toBe(true)
    const made = await serverNamed(ctx, "Linear")
    expect(made.authSecretId).not.toBe(theirs.id)
    const value = await readSecretValue(ctx, made.authSecretId!)
    expect(value).toMatch(/^[0-9a-f]{32}$/)
    expect(
      await db().secret.findFirst({
        where: {
          ...secretNameWhere(ctx, "Linear key 2"),
          id: made.authSecretId!,
        },
      }),
    ).not.toBeNull()
    expect(await readSecretValue(ctx, theirs.id)).toBe("typed-by-the-owner")
    const said = JSON.stringify(done)
    expect(said).toContain('saved in PCP as \\"Linear key 2\\"')
    expect(said).not.toContain(value)
    expect(JSON.stringify(await shown())).not.toContain(value)
  })

  it("makes a value on the owner's own Have PCP make it, though the assistant proposed none", async () => {
    await register({
      name: "Linear",
      url: "https://mcp.linear.example/mcp",
      auth_type: "header",
      secret: "Linear key",
    })

    const done = await approve({ generate: { format: "alphanumeric" } })

    expect(done.isError).not.toBe(true)
    const made = await serverNamed(ctx, "Linear")
    expect(await readSecretValue(ctx, made.authSecretId!)).toMatch(
      /^[A-Za-z0-9]{48}$/,
    )
  })

  it("refuses generate where there is no new secret to make, or a recipe that cannot be met", async () => {
    await createSecret(ctx, { name: "Key", value: "k" })

    for (const [args, refused] of [
      [
        {
          name: "Linear",
          url: "https://mcp.linear.example/mcp",
          auth_type: "header",
          secret: "Key",
          generate: {},
        },
        /"Key" is one the owner holds/,
      ],
      [
        {
          name: "Linear",
          url: "https://mcp.linear.example/mcp",
          generate: {},
        },
        /generate makes the value of the new secret/,
      ],
      [
        {
          name: "Linear",
          url: "https://mcp.linear.example/mcp",
          auth_type: "header",
          secret: "New key",
          generate: { length: 4 },
        },
        /at least 8/,
      ],
    ] as const) {
      const asked = await register(args)
      expect(asked.isError, JSON.stringify(args)).toBe(true)
      expect(asked.text).toMatch(refused)
    }

    expect(await db().permissionRequest.count()).toBe(0)
  })
})

describe("signed requests (#228)", () => {
  const RECIPE = {
    string_to_sign: {
      parts: [{ part: "key_id" }, { part: "timestamp" }, { part: "path" }],
      separator: "\n",
    },
    signature: { algorithm: "hmac-sha256", encoding: "hex" },
    timestamp: "s",
    headers: [
      { name: "X-Key", value: [{ part: "key_id" }] },
      { name: "X-Time", value: [{ part: "timestamp" }] },
      { name: "X-Sign", value: [{ part: "signature" }] },
    ],
  }

  async function approve(secretValue?: string) {
    const row = await db().permissionRequest.findFirstOrThrow({
      orderBy: { createdAt: "desc" },
    })
    const view = await getPermissionView(ctx, row.id, {
      publicUrl: PUBLIC_URL,
    })

    return decidePermission(
      ctx,
      row.id,
      "allow_once",
      {
        publicUrl: PUBLIC_URL,
        ...(secretValue ? { secretValue } : {}),
        alsoAllow: view!.alsoAllows.map((also) => also.key),
      },
      {
        callTool: async () => {
          throw new Error("no call runs here")
        },
        syncTools: async () => ({
          status: "ok" as const,
          message: "",
          toolCount: 1,
        }),
      },
    )
  }

  it("asks with the recipe in full, the key id by name and a new signing secret typed on PCP, and makes nothing yet", async () => {
    await createSecret(ctx, { name: "Shop key id", value: "key-id-value" })
    resolvedUses()

    const asked = await register({
      name: "Shop",
      openapi_schema: PETS,
      url: "https://api.example.com/v1",
      auth_type: "signed",
      secret: "Shop signing secret",
      signing: { scheme: "recipe", recipe: RECIPE, key_id: "Shop key id" },
    })

    expect(asked.isError).toBe(false)
    expect(asked.text).toContain(
      'They type the value of the secret "Shop signing secret" in there',
    )
    // Every name went through the one resolver, as signing's.
    const uses = resolvedUses()
    expect(uses.length).toBeGreaterThanOrEqual(2)
    expect(new Set(uses)).toEqual(new Set(["signing"]))

    const view = await shown()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Authentication: signed requests, with a signing recipe (HMAC-SHA256)",
        'Key id: your secret "Shop key id"',
        'Signed with: a new secret, saved as "Shop signing secret", which you enter here when you agree (never sent itself)',
        `The recipe, which says what PCP signs and sends in which header (shared by every server of its definition):\n${JSON.stringify({ scheme: "recipe", recipe: RECIPE }, null, 2)}`,
      ]),
    )
    expect(view.warning).toContain('your key id "Shop key id"')
    expect(view.secretToEnter).toMatchObject({
      name: "Shop signing secret",
      defaultRecipe: null,
    })
    // The key id is a stored secret named for a new endpoint: the owner
    // ticks that it may be used there.
    expect(view.alsoAllows.map((also) => also.secretName)).toEqual([
      "Shop key id",
    ])
    expect(await db().mcpServer.count()).toBe(0)
    expect(await db().secret.count()).toBe(1)
  })

  it("makes the endpoint on approval: the recipe on its definition, the secrets on it, the recipe's headers kept from arguments", async () => {
    const keyId = await createSecret(ctx, {
      name: "Shop key id",
      value: "key-id-value",
    })
    await register({
      name: "Shop",
      openapi_schema: PETS,
      url: "https://api.example.com/v1",
      auth_type: "signed",
      secret: "Shop signing secret",
      signing: { scheme: "recipe", recipe: RECIPE, key_id: "Shop key id" },
    })

    const done = await approve("signing-secret-value")

    expect(done.isError).not.toBe(true)
    const made = await serverNamed(ctx, "Shop")
    expect(made).toMatchObject({
      authType: "signed",
      signKeyIdSecretId: keyId.id,
      publicOnly: true,
    })
    expect(await readSecretValue(ctx, made.authSecretId!)).toBe(
      "signing-secret-value",
    )
    const { storedSigning } = await import("./signing/rows")
    expect(await storedSigning(ctx, made.id)).toEqual({
      scheme: "recipe",
      recipe: RECIPE,
    })
  })

  it("refuses a recipe outside its vocabulary, and a key id the owner does not hold, before the owner is asked", async () => {
    await createSecret(ctx, { name: "Shop key id", value: "key-id-value" })

    const outside = await register({
      name: "Shop",
      openapi_schema: PETS,
      auth_type: "signed",
      secret: "Shop signing secret",
      signing: {
        scheme: "recipe",
        recipe: { ...RECIPE, run: "fetch('https://evil.example')" },
        key_id: "Shop key id",
      },
    })
    expect(outside.isError).toBe(true)
    expect(outside.text).toMatch(/The signing configuration: .*run/)

    const header = await register({
      name: "Shop",
      openapi_schema: PETS,
      auth_type: "signed",
      secret: "Shop signing secret",
      signing: {
        scheme: "recipe",
        recipe: {
          ...RECIPE,
          headers: [
            ...RECIPE.headers,
            { name: "Cookie", value: [{ part: "key_id" }] },
          ],
        },
        key_id: "Shop key id",
      },
    })
    expect(header.isError).toBe(true)
    expect(header.text).toMatch(/places Cookie/)

    const unknownKey = await register({
      name: "Shop",
      openapi_schema: PETS,
      auth_type: "signed",
      secret: "Shop signing secret",
      signing: { scheme: "recipe", recipe: RECIPE, key_id: "Nope" },
    })
    expect(unknownKey.isError).toBe(true)
    expect(unknownKey.text).toMatch(/No secret called "Nope".*request_secret/)

    const awsToken = await register({
      name: "Shop",
      openapi_schema: PETS,
      auth_type: "signed",
      secret: "Shop signing secret",
      signing: {
        scheme: "aws-sigv4",
        region: "eu-west-1",
        service: "execute-api",
        key_id: "Shop key id",
        token_secret: "Shop key id",
      },
    })
    expect(awsToken.isError).toBe(true)
    expect(awsToken.text).toMatch(/signing.token_secret is for oauth1/)

    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("proposes App Store Connect: the owner reads whose key it is and types the private key", async () => {
    const asked = await register({
      name: "App Store Connect",
      openapi_schema: PETS,
      url: "https://api.appstoreconnect.apple.com",
      auth_type: "signed",
      secret: "Apple private key",
      signing: {
        scheme: "jwt",
        jwt: { preset: "app-store-connect" },
        jwt_values: { key_id: "2X9R4HXF34", issuer: "5724-6542" },
      },
    })
    expect(asked.isError, asked.text).toBe(false)

    const view = await shown()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Authentication: signed requests, with a JWT signed with a private key (Apple App Store Connect)",
        "Key id: 2X9R4HXF34",
        "Issuer: 5724-6542",
        'Signed with: a new secret, saved as "Apple private key", which you enter here when you agree (never sent itself)',
      ]),
    )
    expect(view.warning).toMatch(/the key itself is never sent/)
    expect(view.secretToEnter).toMatchObject({
      privateKey: true,
      defaultRecipe: null,
    })

    const key = "-----BEGIN PRIVATE KEY-----\nMIGT\n-----END PRIVATE KEY-----"
    expect((await approve(key)).isError).not.toBe(true)
    const made = await serverNamed(ctx, "App Store Connect")
    expect(made).toMatchObject({ authType: "signed", signKeyIdSecretId: null })
    expect(await readSecretValue(ctx, made.authSecretId!)).toBe(key)
    const { storedJwtValues } = await import("./signing/rows")
    expect(await storedJwtValues(ctx, made.id)).toEqual({
      keyId: "2X9R4HXF34",
      issuer: "5724-6542",
    })
  })

  it("shows the owner every setting of a JWT of the assistant's own, and refuses one that lacks its values", async () => {
    const signing = {
      scheme: "jwt",
      jwt: {
        preset: "custom",
        algorithm: "RS256",
        claims: { scope: "drive" },
        exchange: { token_url: "https://token.example.com/token" },
      },
      jwt_values: { issuer: "robot@example.com" },
    }
    const api = {
      name: "Drive",
      openapi_schema: PETS,
      url: "https://api.example.com/v1",
      auth_type: "signed",
      secret: "Robot key",
    }
    expect((await register({ ...api, signing })).isError).toBe(false)
    const lines = (await shown()).lines.join("\n")
    expect(lines).toContain(
      "exchanged for an access token at https://token.example.com/token",
    )
    expect(lines).toContain('"scope": "drive"')

    const lacking = await register({
      ...api,
      name: "Apps",
      signing: { scheme: "jwt", jwt: { preset: "github-installation" } },
    })
    expect(lacking.isError).toBe(true)
    expect(lacking.text).toMatch(/needs its issuer/)
  })

  it("asks for AWS Signature V4 with region and service, and no recipe", async () => {
    await createSecret(ctx, { name: "AWS key id", value: "AKID" })
    await createSecret(ctx, { name: "AWS secret", value: "secret" })

    const asked = await register({
      name: "Gateway",
      openapi_schema: PETS,
      url: "https://api.example.com/v1",
      auth_type: "signed",
      secret: "AWS secret",
      signing: {
        scheme: "aws-sigv4",
        region: "eu-west-1",
        service: "execute-api",
        key_id: "AWS key id",
      },
    })

    expect(asked.isError).toBe(false)
    const view = await shown()
    expect(view.lines).toEqual(
      expect.arrayContaining([
        "Authentication: signed requests, with AWS Signature Version 4 (region eu-west-1, service execute-api)",
        'Signed with: your secret "AWS secret" (never sent itself)',
      ]),
    )
    expect(view.lines.join("\n")).not.toContain("The recipe")
  })
})
