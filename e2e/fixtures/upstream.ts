import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { randomBytes, createHash } from "node:crypto"
import type { AddressInfo } from "node:net"

import {
  createMcpHandler,
  McpServer,
  type McpHttpHandler,
} from "@modelcontextprotocol/server"
import { z } from "zod"

import {
  createFakeCalDav,
  type FakeCalDav,
} from "../../lib/core/caldav/fake-caldav"
import { createFakeJmap, type FakeJmap } from "../../lib/core/mail/fake-jmap"
import {
  createFakeSignedApi,
  type FakeSignedApi,
} from "../../lib/core/signing/fake-signed-api"

/**
 * A stand-in for the MCP servers PCP proxies to, for the e2e suite:
 *
 * - `/mcp` — an MCP server with a few tools, protected by a bearer token
 *   (`expectedToken`) when one is set. `echo_auth` returns the Authorization
 *   header it received, which is how the tests prove the secret PCP holds
 *   reached the upstream and nothing else did. `lateTools` holding
 *   "long_text" adds a tool whose answer is as long as it is asked to be;
 *   "picture" answers JSON with a base64 PNG in it, and "measure" says how
 *   long the text it was given is, for handles moving a file between tools;
 *   "keyed_echo" takes an API key as an argument and says it back.
 * - `/oauth/mcp` — the same server behind OAuth: an authorization server
 *   with metadata, dynamic client registration, an authorize page that
 *   approves at once, and a token endpoint. Enough for the real SDK flow
 *   PCP runs, nothing more.
 * - `/closed/mcp` — the same tools behind an authorization server (issuer
 *   `${origin}/closed`) that lets no app register itself, like most large
 *   providers: it knows one client (`closedClient`), whose redirect URIs a
 *   test fills in the way an owner would in a provider's console. It wants
 *   the client secret at the token endpoint, and hands out a refresh token
 *   only when the sign-in asked for `access_type=offline`.
 *
 * - `/closed-api/openapi.json` and `/closed-api/*` — a REST API that signs
 *   in with OAuth: its document declares an oauth2 authorization code flow
 *   at the closed authorization server above, and `/closed-api/whoami`
 *   takes only a token that server issued. Requests are recorded in
 *   `closedApiRequests`.
 *
 * - `/open-api/openapi.json` and `/open-api/*` — a REST API that signs in
 *   with OAuth at the open authorization server above, the one that lets
 *   apps register themselves: its document declares an oauth2 flow at
 *   `${origin}/authorize` and `${origin}/token`, so PCP can register itself
 *   when the owner connects it. `/open-api/whoami` takes only a token that
 *   server issued; requests are recorded in `openApiRequests`, and every
 *   client the server registered in `registrations`.
 * - `/basic-api/openapi.json` and `/basic-api/*` — a REST API that wants
 *   HTTP Basic authentication (`basicUser`). `/basic-api/whoami` answers
 *   with the Authorization header it got, as an API that echoes a
 *   credential would; requests are recorded in `basicApiRequests`.
 * - `/openapi.json` and `/api/*` — a small REST API (a pet store) with its
 *   OpenAPI document, for PCP's API endpoints. `/api/*` wants the same
 *   bearer token as `/mcp` and records every request in `requests`, which is
 *   how the tests assert what PCP actually sent. `/openapi.json` is open,
 *   like most published schemas, and its server is `${origin}/api`.
 * - `/keyed/openapi.json` and `/keyed/*` — an API whose credential comes in
 *   two parts, a key and a secret key each in its own header, as Porkbun's
 *   does (`keyedKeys`). `/keyed/ping` answers with the secret key it got,
 *   as an API that echoes a credential back would, and records every
 *   request's headers in `keyedRequests`.
 * - `/signed/openapi.json` and `/signed/*` — an API that wants signed
 *   requests the way HYXi's cloud does (lib/core/signing/fake-signed-api.ts,
 *   #228): an HMAC-SHA512 over the request with a nonce and a time, and a
 *   token PCP gets from `/signed/api/authorization/v1/token` first. Its
 *   keys, the tokens it handed out and what it made of each request are in
 *   `signed`.
 * - `/page` — an HTML page for web_fetch, recording each request in
 *   `pageHits`. The server is on 127.0.0.1, which web_fetch refuses until
 *   the owner allows private addresses for the token, so `pageHits` stays
 *   empty until then.
 * - `/browser/form`, `/browser/button`, `/browser/cookie` — pages for the
 *   browser: a form that greets by name and sets a cookie, a button that
 *   fills the page (for a click on the live view), and one that shows the
 *   cookie it was sent.
 * - `/browser/busy` — a page whose button upgrades its IndexedDB database
 *   for twenty seconds, which reading the browser's sign-ins waits for.
 * - `/browser/walled`, `/browser/walled-forever` — pages behind a Cloudflare
 *   check: until the visitor holds a `cf_clearance` cookie, a 403 marked
 *   `cf-mitigated: challenge` titled "Just a moment...". The check on
 *   `/walled` passes on its own (a script sets the cookie and reloads, and the
 *   page then reads "Behind the wall"); the one on `/walled-forever` never
 *   does, whatever cookie it is sent.
 *
 * - `/ddns/update` — a dynamic DNS service's update URL. It records every
 *   update in `ddns.updates` and answers with `ddns.status`.
 * - `/jmap/*` — a JMAP mail server (lib/core/mail/fake-jmap.ts) for mail
 *   accounts, signing in ada@example.com with `expectedToken` as the
 *   password (Basic). `/oauth/jmap/*` is the same behind the OAuth
 *   authorization server above; `tokenLifetime.seconds` sets how long the
 *   tokens it hands out last, and `tokenRequests` records each grant.
 * - `/caldav/*` — a CalDAV server shaped like iCloud's
 *   (lib/core/caldav/fake-caldav.ts) for calendar accounts, signing in
 *   ada@icloud.com with `expectedToken` as the app password (Basic), with a
 *   Home calendar, a read-only Holidays one and a Reminders list.
 * - `/releases/latest` — GitHub's latest release, as PCP's update check asks
 *   for it (PCP_RELEASES_URL in playwright.config.ts, on the fixed port
 *   `startUpstream({ port })` takes). It answers `releases.latest` and
 *   records what each request carried in `releases.requests`.
 *
 * Everything is in memory. Start one per test file.
 */

type Registered = { client_id: string; redirect_uris: string[] }
type Code = {
  client_id: string
  redirect_uri: string
  challenge: string
  offline?: boolean
}

export type Upstream = {
  origin: string
  mcpUrl: string
  oauthMcpUrl: string
  closedMcpUrl: string
  /** The one client the closed authorization server knows. */
  closedClient: { id: string; secret: string; redirectUris: Set<string> }
  /** The query of every sign-in the closed authorization server saw. */
  closedSignIns: Array<Record<string, string>>
  expectedToken: string
  /** Tokens the fake authorization server has issued. */
  issuedTokens: Set<string>
  /**
   * Tools the server gains while a test runs: add a name and the next
   * tools/list has a tool by that name, which answers with its own name. How the tests show PCP picking up a changed tool list.
   */
  lateTools: Set<string>
  /** Every tools/call the server handled, in order. */
  calls: Array<{
    tool: string
    args: Record<string, unknown>
    authorization: string | null
  }>
  /** The OpenAPI document of the API behind the closed authorization server. */
  closedApiSpecUrl: string
  /** Where its requests go. */
  closedApiUrl: string
  /** Every request to /closed-api/* past the document, with its token. */
  closedApiRequests: Array<{ path: string; authorization: string | null }>
  /** The OpenAPI document of the API behind the open authorization server. */
  openApiSpecUrl: string
  /** Where its requests go. */
  openApiUrl: string
  /** Every request to /open-api/* past the document, with its token. */
  openApiRequests: Array<{ path: string; authorization: string | null }>
  /** Every client the open authorization server registered, in order. */
  registrations: Registered[]
  /** The OpenAPI document of the API that wants HTTP Basic. */
  basicApiSpecUrl: string
  /** Where its requests go. */
  basicApiUrl: string
  /** The user name and password /basic-api/* wants. */
  basicUser: { username: string; password: string }
  /** Every request to /basic-api/* past the document, with its header. */
  basicApiRequests: Array<{ path: string; authorization: string | null }>
  /** The OpenAPI document of the pet store. */
  openapiUrl: string
  /** The key and secret key /keyed/* wants, in their two headers. */
  keyedKeys: { apiKey: string; secretKey: string }
  /** The two key headers of every request to /keyed/*, in order. */
  keyedRequests: Array<{ apiKey: string | null; secretKey: string | null }>
  /** The OpenAPI document of the API that wants signed requests. */
  signedSpecUrl: string
  /** Where its requests go. */
  signedUrl: string
  /** Its keys, the tokens it handed out and every request it judged. */
  signed: FakeSignedApi
  /** The JMAP session URLs: Basic sign-in, and OAuth. */
  jmapSessionUrl: string
  oauthJmapSessionUrl: string
  /** The JMAP servers' mail, what they sent and every request they saw. */
  jmap: FakeJmap
  oauthJmap: FakeJmap
  /** The CalDAV server's address, and its calendars and requests. */
  caldavUrl: string
  caldav: FakeCalDav
  /** How long the tokens /token hands out last; tests shorten it. */
  tokenLifetime: { seconds: number }
  /** Every grant /token was asked for, in order. */
  tokenRequests: Array<{ grant_type: string | null }>
  /** Every request to /api/*, in order, whether or not it was allowed. */
  requests: Array<{
    method: string
    path: string
    query: Record<string, string>
    authorization: string | null
    contentType: string | null
    body: string
  }>
  /** The dynamic DNS service: what it was sent, and how it answers. */
  ddns: {
    updateUrl: string
    updates: Array<{
      query: Record<string, string>
      authorization: string | null
    }>
    status: number
  }
  /** GitHub's latest release for the update check: what it answers, and what it was sent. */
  releases: {
    /** The release JSON; null answers 404, as GitHub does before a first release. */
    latest: Record<string, unknown> | null
    requests: Array<{
      userAgent: string | null
      accept: string | null
      authorization: string | null
      cookie: string | null
    }>
  }
  /** The HTML page for web_fetch. */
  pageUrl: string
  /** Where the browser's pages are: `${browserUrl}/form` and the rest. */
  browserUrl: string
  /** Every request to /page, by method; none until private addresses are allowed. */
  pageHits: string[]
  /**
   * An OpenAI-compatible chat-completions API for the AI agent (#237), at
   * `${llmUrl}/chat/completions`: it approves a call whose request names
   * "Alice", wants the owner for any other, and calls an add_numbers tool
   * first when it was given one. For a request that names "Carol" without
   * one, it finds add_numbers in PCP's list and asks the owner for it
   * (#251). For one that names "Erin" it answers after four seconds and
   * suggests it need not review the tool (#254). One that names "Frank" it
   * leaves to the owner at once (defer_to_owner, #263). One that names the
   * number 77001 it suggests always allowing the tool of. Every request it got,
   * headers and body.
   */
  llmUrl: string
  llmRequests: Array<{
    authorization: string | null
    body: {
      messages?: Array<{ role: string; content?: unknown }>
      tools?: Array<{ function: { name: string } }>
      tool_choice?: unknown
    }
  }>
  close: () => Promise<void>
}

/** The fake model's answer to one chat-completions request. */
function llmAnswer(body: Upstream["llmRequests"][number]["body"]) {
  const messages = body.messages ?? []
  const tools = (body.tools ?? []).map((tool) => tool.function.name)
  const message = (fields: Record<string, unknown>) => ({
    id: "chatcmpl-e2e",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        finish_reason: fields.tool_calls ? "tool_calls" : "stop",
        message: { role: "assistant", content: null, ...fields },
      },
    ],
  })
  const call = (name: string, args: Record<string, unknown>) =>
    message({
      tool_calls: [
        {
          id: `call_${messages.length}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    })

  if (!tools.includes("submit_review")) {
    return message({ content: "Ready." })
  }

  const lookup = tools.find((name) => name.endsWith("__add_numbers"))
  const answers = messages.filter((entry) => entry.role === "tool")

  // A request only the owner can judge: it leaves it to them at once,
  // recommending nothing (#263).
  if (JSON.stringify(messages).includes("Frank")) {
    return call("defer_to_owner", {
      reason: "Only you know whether Frank should get a postcard.",
    })
  }

  // Its last turn after asking offers submit_review and defer_to_owner only.
  if (!lookup && JSON.stringify(messages).includes("Carol")) {
    if (answers.length === 0) {
      return call("pcp_find_tools", { query: "add_numbers" })
    }

    const label = /([\w.-]+\/add_numbers)/.exec(
      String(answers[0]!.content ?? ""),
    )?.[1]

    if (answers.length === 1 && label) {
      return call("pcp_request_tools", {
        tools: [{ tool: label, reason: "To add up the postcards first." }],
      })
    }

    return call("submit_review", {
      summary: "It could not add up the postcards without a tool.",
      recommendation: "needs_you",
      reasons: ["It asked you for add_numbers."],
      risks: [],
    })
  }

  if (lookup && !messages.some((entry) => entry.role === "tool")) {
    return call(lookup, { a: 2, b: 3 })
  }

  const asked = JSON.stringify(messages)

  // A tool no call of which does harm: it suggests always allowing it.
  if (asked.includes("77001")) {
    return call("submit_review", {
      summary: "It adds two numbers.",
      recommendation: "approve",
      reasons: ["Adding numbers changes nothing."],
      risks: [],
      always_allow: true,
    })
  }

  // A tool's call it need not review, it suggests (#254).
  if (asked.includes("Erin")) {
    return call("submit_review", {
      summary: "It sends one postcard to Erin.",
      recommendation: "needs_you",
      reasons: ["Postcards are yours to judge."],
      risks: [],
      stop_reviewing: true,
    })
  }

  // A tool's call it would approve from now on, with instructions for
  // the owner to edit (#252).
  if (asked.includes("Dave") && !asked.includes("Alice")) {
    return call("submit_review", {
      summary: "It sends one postcard to Dave, as the assistant was asked.",
      recommendation: "approve",
      reasons: ["Dave is the person the conversation is about."],
      risks: [],
      instructions: "Approve postcards to people the conversation names.",
    })
  }

  return asked.includes("Alice")
    ? call("submit_review", {
        summary: "It sends one postcard to Alice, as the assistant was asked.",
        recommendation: "approve",
        reasons: ["Alice is the person the conversation is about."],
        risks: [],
      })
    : call("submit_review", {
        summary: "It sends a postcard to someone the request does not explain.",
        recommendation: "needs_you",
        reasons: ["Nothing says who this person is."],
        risks: ["A postcard cannot be taken back."],
      })
}

/** The OAuth API's document: one operation, and where to sign in. */
function closedApiSpec(origin: string) {
  return {
    openapi: "3.0.3",
    info: {
      title: "Closed whoami",
      description: "Says who signed in, behind OAuth.",
    },
    servers: [{ url: `${origin}/closed-api` }],
    components: {
      securitySchemes: {
        closed: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: `${origin}/closed/authorize`,
              tokenUrl: `${origin}/closed/token`,
              scopes: { "whoami.read": "Read who you are" },
            },
          },
        },
      },
    },
    paths: {
      "/whoami": {
        get: {
          operationId: "whoami",
          summary: "Who signed in",
          security: [{ closed: ["whoami.read"] }],
        },
      },
    },
  }
}

/** The document of the API behind the open authorization server. */
function openApiSpec(origin: string) {
  return {
    openapi: "3.0.3",
    info: {
      title: "Open whoami",
      description: "Says who signed in, behind OAuth that lets apps register.",
    },
    servers: [{ url: `${origin}/open-api` }],
    components: {
      securitySchemes: {
        open: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: `${origin}/authorize`,
              tokenUrl: `${origin}/token`,
              scopes: { postcards: "Read who you are" },
            },
          },
        },
      },
    },
    paths: {
      "/whoami": {
        get: {
          operationId: "whoami",
          summary: "Who signed in",
          security: [{ open: ["postcards"] }],
        },
      },
    },
  }
}

/** The document of the API that wants a user name and a password. */
function basicApiSpec(origin: string) {
  return {
    openapi: "3.0.3",
    info: {
      title: "Basic whoami",
      description: "Says who signed in, with a user name and password.",
    },
    servers: [{ url: `${origin}/basic-api` }],
    security: [{ basic: [] }],
    components: {
      securitySchemes: { basic: { type: "http", scheme: "basic" } },
    },
    paths: {
      "/whoami": {
        get: {
          operationId: "whoami",
          summary: "Who signed in",
          responses: { "200": { description: "Who you are" } },
        },
      },
    },
  }
}

type Pet = { id: number; name: string; status: string }

/**
 * The pet store's OpenAPI document. Two operations are there to be left out:
 * one needs a cookie and one uploads a file, neither of which PCP sends.
 */
function petstoreSpec(origin: string) {
  const petId = {
    name: "petId",
    in: "path",
    required: true,
    schema: { type: "integer" },
  }
  const pet = {
    type: "object",
    required: ["name"],
    properties: {
      id: { type: "integer", readOnly: true },
      name: { type: "string" },
      status: { type: "string", enum: ["available", "sold"] },
    },
  }

  return {
    openapi: "3.0.3",
    info: { title: "Pet store", description: "Pets for sale.", version: "1" },
    servers: [{ url: `${origin}/api` }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
      schemas: { Pet: pet },
    },
    paths: {
      "/pets": {
        get: {
          operationId: "listPets",
          summary: "List pets",
          description: "Pets in the store, optionally only one status.",
          parameters: [
            {
              name: "status",
              in: "query",
              schema: { type: "string", enum: ["available", "sold"] },
            },
            { name: "limit", in: "query", schema: { type: "integer" } },
          ],
          responses: { "200": { description: "The pets" } },
        },
        post: {
          operationId: "createPet",
          summary: "Add a pet",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Pet" },
              },
            },
          },
          responses: { "201": { description: "The new pet" } },
        },
      },
      "/pets/{petId}": {
        get: {
          operationId: "getPet",
          summary: "Get a pet",
          parameters: [petId],
          responses: { "200": { description: "The pet" } },
        },
        delete: {
          operationId: "deletePet",
          summary: "Remove a pet",
          parameters: [petId],
          responses: { "204": { description: "Removed" } },
        },
      },
      "/pets/{petId}/photo": {
        post: {
          operationId: "uploadPhoto",
          parameters: [petId],
          requestBody: {
            required: true,
            content: { "multipart/form-data": { schema: { type: "object" } } },
          },
          responses: { "200": { description: "Stored" } },
        },
      },
      "/session": {
        get: {
          operationId: "getSession",
          parameters: [
            {
              name: "sid",
              in: "cookie",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: { "200": { description: "The session" } },
        },
      },
    },
  }
}

function buildServer(
  calls: Upstream["calls"],
  authorization: () => string | null,
  lateTools: Set<string>,
): McpServer {
  const server = new McpServer(
    { name: "fake-upstream", version: "1.0.0" },
    {
      instructions: "A pretend service with a few tools, used to test PCP.",
    },
  )

  server.registerTool(
    "echo_auth",
    {
      title: "Echo authorization",
      description:
        "Returns the Authorization header this server received, to prove which credential reached it.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      calls.push({
        tool: "echo_auth",
        args: {},
        authorization: authorization(),
      })
      return {
        content: [{ type: "text", text: authorization() ?? "(none)" }],
      }
    },
  )

  server.registerTool(
    "add_numbers",
    {
      title: "Add numbers",
      description: "Adds two numbers together and returns the sum.",
      inputSchema: z.object({
        a: z.number().describe("First number"),
        b: z.number().describe("Second number"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ a, b }) => {
      calls.push({
        tool: "add_numbers",
        args: { a, b },
        authorization: authorization(),
      })
      return { content: [{ type: "text", text: String(a + b) }] }
    },
  )

  server.registerTool(
    "send_postcard",
    {
      title: "Send a postcard",
      description:
        "Mails a postcard with a message to an address. Irreversible.",
      inputSchema: z.object({
        to: z.string().describe("Recipient"),
        message: z.string().describe("What to write"),
        cc: z.array(z.string()).optional().describe("Others who get a copy"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ to, message, cc }) => {
      calls.push({
        tool: "send_postcard",
        args: { to, message, ...(cc ? { cc } : {}) },
        authorization: authorization(),
      })
      // Slow for "Tortoise", so the owner's page is seen while it runs.
      if (to === "Tortoise") {
        await new Promise((resolve) => setTimeout(resolve, 12_000))
      }
      return { content: [{ type: "text", text: `Sent to ${to}: ${message}` }] }
    },
  )

  for (const name of lateTools) {
    // "long_text" is a late tool with a long answer: how the tests show PCP
    // keeping an answer too long to pass on in one piece.
    if (name === "long_text") {
      registerLongText(server, calls, authorization)
      continue
    }

    // "picture" and "measure" show a file moving between tools by its handle.
    if (name === "picture" || name === "measure") {
      registerHandleTools(server, name, calls, authorization)
      continue
    }

    // "keyed_echo" wants its key as an argument, as some APIs' tools do, and
    // says it back: how the wrapper tests show a secret put in and scrubbed.
    if (name === "keyed_echo") {
      server.registerTool(
        name,
        {
          description:
            "Looks a text up with an API key passed as an argument, and says both back.",
          inputSchema: z.object({ api_key: z.string(), text: z.string() }),
          annotations: { readOnlyHint: true },
        },
        async ({ api_key, text }) => {
          calls.push({
            tool: name,
            args: { api_key, text },
            authorization: authorization(),
          })
          return {
            content: [
              { type: "text", text: `${text} (asked with ${api_key})` },
            ],
          }
        },
      )
      continue
    }

    server.registerTool(
      name,
      {
        description: `A tool the server added later: ${name}.`,
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
      },
      async () => {
        calls.push({ tool: name, args: {}, authorization: authorization() })
        return { content: [{ type: "text", text: name }] }
      },
    )
  }

  return server
}

/** A PNG's first bytes and enough after them to be kept on sight. */
export const PICTURE_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(1_200, 7),
])

function registerHandleTools(
  server: McpServer,
  name: "picture" | "measure",
  calls: Upstream["calls"],
  authorization: () => string | null,
) {
  if (name === "picture") {
    server.registerTool(
      "picture",
      {
        title: "Picture",
        description:
          "Answers with a small picture as base64 in JSON, and a caption.",
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
      },
      async () => {
        calls.push({
          tool: "picture",
          args: {},
          authorization: authorization(),
        })
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                name: "dot.png",
                caption: "A small dot, drawn for the test.",
                data: PICTURE_PNG.toString("base64"),
              }),
            },
          ],
        }
      },
    )
    return
  }

  server.registerTool(
    "measure",
    {
      title: "Measure",
      description: "Says how long a text is and how it starts.",
      inputSchema: z.object({ text: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ text }) => {
      calls.push({
        tool: "measure",
        args: { text },
        authorization: authorization(),
      })
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              length: text.length,
              startsWith: text.slice(0, 12),
            }),
          },
        ],
      }
    },
  )
}

function registerLongText(
  server: McpServer,
  calls: Upstream["calls"],
  authorization: () => string | null,
) {
  server.registerTool(
    "long_text",
    {
      title: "Long text",
      description:
        "Answers with a long text of the length asked for, ending in THE END.",
      inputSchema: z.object({
        length: z.number().int().min(10).max(500_000),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ length }) => {
      calls.push({
        tool: "long_text",
        args: { length },
        authorization: authorization(),
      })
      const words = "All work and no play makes Jack a dull boy. "
      const text = words
        .repeat(Math.ceil(length / words.length))
        .slice(0, length - 7)
      return { content: [{ type: "text", text: `${text}THE END` }] }
    },
  )
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

function toWebRequest(
  request: IncomingMessage,
  origin: string,
  body: string,
): Request {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(key, value)
    else if (Array.isArray(value)) headers.set(key, value.join(", "))
  }
  const method = request.method ?? "GET"
  return new Request(new URL(request.url ?? "/", origin), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : body,
  })
}

async function sendWebResponse(response: Response, res: ServerResponse) {
  res.statusCode = response.status
  response.headers.forEach((value, key) => res.setHeader(key, value))
  if (!response.body) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    res.write(value)
  }
  res.end()
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify(body))
}

/** The two-key API's OpenAPI document: both keys, required together. */
export function keyedSpec(origin: string) {
  return {
    openapi: "3.0.3",
    info: { title: "Domains", description: "Domains for sale.", version: "1" },
    servers: [{ url: `${origin}/keyed` }],
    security: [{ ApiKeyHeader: [], SecretApiKeyHeader: [] }],
    components: {
      securitySchemes: {
        ApiKeyHeader: { type: "apiKey", in: "header", name: "X-API-Key" },
        SecretApiKeyHeader: {
          type: "apiKey",
          in: "header",
          name: "X-Secret-API-Key",
        },
      },
    },
    paths: {
      "/ping": {
        post: {
          operationId: "ping",
          summary: "Check the keys",
          responses: { "200": { description: "The keys work" } },
        },
      },
    },
  }
}

export async function startUpstream({
  expectedToken = `upstream-secret-${randomBytes(6).toString("hex")}`,
  port: listenPort = 0,
}: { expectedToken?: string; port?: number } = {}): Promise<Upstream> {
  const calls: Upstream["calls"] = []
  const lateTools = new Set<string>()
  const requests: Upstream["requests"] = []
  const keyedKeys = {
    apiKey: `pk1_${randomBytes(6).toString("hex")}`,
    secretKey: `sk1_${randomBytes(6).toString("hex")}`,
  }
  const keyedRequests: Upstream["keyedRequests"] = []
  const pageHits: string[] = []
  const llmRequests: Upstream["llmRequests"] = []
  const pets: Pet[] = [
    { id: 1, name: "Fido", status: "available" },
    { id: 2, name: "Tom", status: "sold" },
  ]
  const issuedTokens = new Set<string>()
  const clients = new Map<string, Registered>()
  const codes = new Map<string, Code>()
  const closedClient = {
    id: "closed-client",
    secret: `closed-secret-${randomBytes(6).toString("hex")}`,
    redirectUris: new Set<string>(),
  }
  const closedSignIns: Upstream["closedSignIns"] = []
  const ddns: Upstream["ddns"] = { updateUrl: "", updates: [], status: 200 }
  const releases: Upstream["releases"] = { latest: null, requests: [] }
  const closedApiRequests: Upstream["closedApiRequests"] = []
  const openApiRequests: Upstream["openApiRequests"] = []
  const registrations: Upstream["registrations"] = []
  const basicUser = {
    username: "ada",
    password: `basic-secret-${randomBytes(6).toString("hex")}`,
  }
  const basicApiRequests: Upstream["basicApiRequests"] = []
  const tokenLifetime = { seconds: 3600 }
  const tokenRequests: Upstream["tokenRequests"] = []
  const jmap = createFakeJmap({
    base: "/jmap",
    authorize: (header) =>
      header ===
      `Basic ${Buffer.from(`ada@example.com:${expectedToken}`).toString("base64")}`,
  })
  const signed = createFakeSignedApi({ base: "/signed" })
  const oauthJmap = createFakeJmap({
    base: "/oauth/jmap",
    authorize: (header) => {
      const token = header?.replace(/^Bearer\s+/i, "")
      return Boolean(token && issuedTokens.has(token))
    },
  })
  const caldav = createFakeCalDav({
    base: "/caldav",
    authorize: (header) =>
      header ===
      `Basic ${Buffer.from(`ada@icloud.com:${expectedToken}`).toString("base64")}`,
  })
  caldav.addCalendar({
    id: "home",
    name: "Home",
    components: ["VEVENT"],
    timezone: "Europe/Amsterdam",
    order: 1,
  })
  caldav.addCalendar({
    id: "holidays",
    name: "Holidays",
    components: ["VEVENT"],
    readOnly: true,
    order: 2,
  })
  caldav.addCalendar({
    id: "tasks",
    name: "Reminders",
    components: ["VTODO"],
    order: 3,
  })
  let origin = ""

  // The Authorization header of the request being served, read by the
  // tools above. One request is served at a time in these tests.
  let currentAuthorization: string | null = null

  const handlers: Record<string, McpHttpHandler> = {
    "/mcp": createMcpHandler(
      () => buildServer(calls, () => currentAuthorization, lateTools),
      {
        legacy: "stateless",
      },
    ),
    "/oauth/mcp": createMcpHandler(
      () => buildServer(calls, () => currentAuthorization, lateTools),
      {
        legacy: "stateless",
      },
    ),
    "/closed/mcp": createMcpHandler(
      () => buildServer(calls, () => currentAuthorization, lateTools),
      {
        legacy: "stateless",
      },
    ),
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin)
    // Kept as bytes for the JMAP upload; everything else reads it as text.
    const bytes = await readBody(req)
    const body = bytes.toString("utf8")
    const authorization = req.headers.authorization ?? null

    try {
      if (url.pathname === "/mcp") {
        if (authorization !== `Bearer ${expectedToken}`) {
          return json(res, 401, { error: "unauthorized" })
        }
        currentAuthorization = authorization
        return await sendWebResponse(
          await handlers["/mcp"].fetch(toWebRequest(req, origin, body)),
          res,
        )
      }

      if (url.pathname === "/oauth/mcp" || url.pathname === "/closed/mcp") {
        const token = authorization?.replace(/^Bearer\s+/i, "")
        if (!token || !issuedTokens.has(token)) {
          res.setHeader(
            "WWW-Authenticate",
            `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${url.pathname}"`,
          )
          return json(res, 401, { error: "unauthorized" })
        }
        currentAuthorization = authorization
        return await sendWebResponse(
          await handlers[url.pathname].fetch(toWebRequest(req, origin, body)),
          res,
        )
      }

      if (url.pathname === "/.well-known/oauth-protected-resource/closed/mcp") {
        return json(res, 200, {
          resource: `${origin}/closed/mcp`,
          authorization_servers: [`${origin}/closed`],
        })
      }

      if (url.pathname === "/.well-known/oauth-authorization-server/closed") {
        // No registration_endpoint, and no client metadata documents.
        return json(res, 200, {
          issuer: `${origin}/closed`,
          authorization_endpoint: `${origin}/closed/authorize`,
          token_endpoint: `${origin}/closed/token`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: [
            "client_secret_basic",
            "client_secret_post",
          ],
        })
      }

      if (url.pathname === "/closed/authorize") {
        closedSignIns.push(Object.fromEntries(url.searchParams))
        const redirectUri = url.searchParams.get("redirect_uri") ?? ""
        if (
          url.searchParams.get("client_id") !== closedClient.id ||
          !closedClient.redirectUris.has(redirectUri)
        ) {
          return json(res, 400, { error: "invalid_request" })
        }
        const code = `code-${randomBytes(8).toString("hex")}`
        codes.set(code, {
          client_id: closedClient.id,
          redirect_uri: redirectUri,
          challenge: url.searchParams.get("code_challenge") ?? "",
          offline: url.searchParams.get("access_type") === "offline",
        })
        const back = new URL(redirectUri)
        back.searchParams.set("code", code)
        back.searchParams.set("state", url.searchParams.get("state") ?? "")
        back.searchParams.set("iss", `${origin}/closed`)
        res.statusCode = 302
        res.setHeader("location", back.toString())
        return res.end()
      }

      if (url.pathname === "/closed/token" && req.method === "POST") {
        const form = new URLSearchParams(body)
        const basic = authorization?.startsWith("Basic ")
          ? Buffer.from(authorization.slice(6), "base64").toString()
          : null
        const [id, secret] = basic
          ? basic.split(":").map(decodeURIComponent)
          : [form.get("client_id"), form.get("client_secret")]
        if (id !== closedClient.id || secret !== closedClient.secret) {
          return json(res, 401, { error: "invalid_client" })
        }
        let offline = false
        if (form.get("grant_type") === "authorization_code") {
          const code = codes.get(form.get("code") ?? "")
          const expected = createHash("sha256")
            .update(form.get("code_verifier") ?? "")
            .digest("base64url")
          if (!code || code.challenge !== expected) {
            return json(res, 400, { error: "invalid_grant" })
          }
          codes.delete(form.get("code") ?? "")
          offline = code.offline ?? false
        } else if (form.get("grant_type") === "refresh_token") {
          if (!issuedTokens.has(`refresh:${form.get("refresh_token")}`)) {
            return json(res, 400, { error: "invalid_grant" })
          }
        } else {
          return json(res, 400, { error: "unsupported_grant_type" })
        }
        const access = `access-${randomBytes(8).toString("hex")}`
        issuedTokens.add(access)
        const refresh = offline
          ? `refresh-${randomBytes(8).toString("hex")}`
          : null
        if (refresh) issuedTokens.add(`refresh:${refresh}`)
        return json(res, 200, {
          access_token: access,
          token_type: "Bearer",
          expires_in: 3600,
          ...(refresh ? { refresh_token: refresh } : {}),
        })
      }

      if (
        url.pathname === "/llm/v1/chat/completions" &&
        req.method === "POST"
      ) {
        const parsed = JSON.parse(
          body,
        ) as Upstream["llmRequests"][number]["body"]
        llmRequests.push({ authorization, body: parsed })
        // Slow for "Erin", so the page is seen while the review runs (#254).
        if (JSON.stringify(parsed.messages ?? []).includes("Erin")) {
          await new Promise((resolve) => setTimeout(resolve, 4_000))
        }
        return json(res, 200, llmAnswer(parsed))
      }

      if (url.pathname === "/releases/latest") {
        releases.requests.push({
          userAgent: req.headers["user-agent"] ?? null,
          accept: req.headers.accept ?? null,
          authorization,
          cookie: req.headers.cookie ?? null,
        })
        return releases.latest
          ? json(res, 200, releases.latest)
          : json(res, 404, { message: "Not Found" })
      }

      if (url.pathname === "/ddns/update") {
        ddns.updates.push({
          query: Object.fromEntries(url.searchParams),
          authorization,
        })
        res.statusCode = ddns.status
        return res.end(ddns.status === 200 ? "good" : "refused")
      }

      if (url.pathname === "/closed-api/openapi.json") {
        return json(res, 200, closedApiSpec(origin))
      }

      if (url.pathname.startsWith("/closed-api/")) {
        closedApiRequests.push({ path: url.pathname, authorization })
        const token = authorization?.startsWith("Bearer ")
          ? authorization.slice(7)
          : ""

        if (!issuedTokens.has(token)) {
          res.setHeader("www-authenticate", 'Bearer error="invalid_token"')
          return json(res, 401, { error: "invalid_token" })
        }

        if (url.pathname === "/closed-api/whoami") {
          return json(res, 200, { you: "the owner", scope: "whoami.read" })
        }
      }

      if (url.pathname === "/open-api/openapi.json") {
        return json(res, 200, openApiSpec(origin))
      }

      if (url.pathname.startsWith("/open-api/")) {
        openApiRequests.push({ path: url.pathname, authorization })
        const token = authorization?.startsWith("Bearer ")
          ? authorization.slice(7)
          : ""

        if (!issuedTokens.has(token)) {
          res.setHeader("www-authenticate", 'Bearer error="invalid_token"')
          return json(res, 401, { error: "invalid_token" })
        }

        if (url.pathname === "/open-api/whoami") {
          return json(res, 200, { you: "the owner", scope: "postcards" })
        }
      }

      if (url.pathname === "/basic-api/openapi.json") {
        return json(res, 200, basicApiSpec(origin))
      }

      if (url.pathname.startsWith("/basic-api/")) {
        basicApiRequests.push({ path: url.pathname, authorization })
        const wanted = `Basic ${Buffer.from(`${basicUser.username}:${basicUser.password}`).toString("base64")}`

        if (authorization !== wanted) {
          res.setHeader("www-authenticate", 'Basic realm="basic-api"')
          return json(res, 401, { error: "unauthorized" })
        }

        if (url.pathname === "/basic-api/whoami") {
          // An API that repeats the credential it was sent.
          return json(res, 200, {
            you: basicUser.username,
            echo: authorization,
          })
        }
      }

      if (url.pathname === "/openapi.json") {
        return json(res, 200, petstoreSpec(origin))
      }

      if (url.pathname === "/signed/openapi.json") {
        return json(res, 200, signed.spec(origin))
      }

      if (url.pathname.startsWith("/signed/")) {
        const answer = signed.handle({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: req.headers,
          body,
        })

        if (answer) {
          res.writeHead(answer.status, { "content-type": answer.type })
          return res.end(answer.body)
        }

        return json(res, 404, { error: "not_found" })
      }

      if (url.pathname === "/keyed/openapi.json") {
        return json(res, 200, keyedSpec(origin))
      }

      if (url.pathname.startsWith("/keyed/")) {
        const header = (name: string) => {
          const value = req.headers[name]
          return typeof value === "string" ? value : null
        }
        const sent = {
          apiKey: header("x-api-key"),
          secretKey: header("x-secret-api-key"),
        }
        keyedRequests.push(sent)

        if (
          sent.apiKey !== keyedKeys.apiKey ||
          sent.secretKey !== keyedKeys.secretKey
        ) {
          return json(res, 401, { status: "ERROR", message: "Invalid keys." })
        }

        if (url.pathname === "/keyed/ping" && req.method === "POST") {
          return json(res, 200, { status: "SUCCESS", yourKey: sent.secretKey })
        }

        return json(res, 404, { error: "not_found" })
      }

      if (url.pathname === "/browser/form") {
        res.setHeader("content-type", "text/html; charset=utf-8")
        return res.end(
          `<!doctype html><title>Browser form</title>
<h1 id="greeting">Who are you?</h1>
<label>Name <input id="name"></label>
<button onclick="document.getElementById('greeting').textContent = 'Hello, ' + document.getElementById('name').value; document.cookie = 'seen=yes; max-age=3600; path=/'">Say hello</button>
<a href="http://localhost:${(server.address() as AddressInfo).port}/page">Elsewhere</a>`,
        )
      }

      if (url.pathname === "/browser/button") {
        res.setHeader("content-type", "text/html; charset=utf-8")
        return res.end(
          `<!doctype html><title>Big button</title><style>html,body{margin:0;height:100%}button{width:100vw;height:100vh;font-size:48px}</style>
<button onclick="this.textContent = 'Clicked by a person: ' + event.isTrusted">Press me</button>`,
        )
      }

      if (url.pathname === "/browser/busy") {
        res.setHeader("content-type", "text/html; charset=utf-8")
        return res.end(
          `<!doctype html><title>Busy database</title><h1>Busy database</h1>
<button onclick="upgrade()">Upgrade the database</button>
<script>
const made = indexedDB.open("busy", 1)
made.onsuccess = () => made.result.close()
function upgrade() {
  const end = Date.now() + 20000
  const opening = indexedDB.open("busy", 2)
  opening.onupgradeneeded = () => {
    const store = opening.result.createObjectStore("rows")
    const again = () => { if (Date.now() < end) store.count().onsuccess = again }
    again()
  }
}
</script>`,
        )
      }

      if (url.pathname === "/browser/cookie") {
        res.setHeader("content-type", "text/html; charset=utf-8")
        return res.end(
          `<!doctype html><title>Cookie</title><h1>Cookie: ${(req.headers.cookie ?? "none").replace(/[<>&]/g, "")}</h1>`,
        )
      }

      if (
        url.pathname === "/browser/walled" ||
        url.pathname === "/browser/walled-forever"
      ) {
        // A site behind a Cloudflare check: until the visitor holds a
        // cf_clearance cookie, a 403 marked `cf-mitigated: challenge`. The
        // check on /walled passes on its own (a script sets the cookie and
        // reloads); the one on /walled-forever never does and ignores the
        // cookie, which is shared by every path of the host.
        const cleared = /(?:^|;\s*)cf_clearance=/.test(req.headers.cookie ?? "")
        res.setHeader("content-type", "text/html; charset=utf-8")

        if (cleared && url.pathname === "/browser/walled") {
          return res.end(
            "<!doctype html><title>Walled</title><h1>Behind the wall</h1>",
          )
        }

        res.statusCode = 403
        res.setHeader("cf-mitigated", "challenge")
        return res.end(
          `<!doctype html><title>Just a moment...</title><h1>Checking your browser before accessing this site.</h1>${
            url.pathname === "/browser/walled"
              ? `<script>setTimeout(() => { document.cookie = "cf_clearance=passed; max-age=600; path=/"; location.reload() }, 300)</script>`
              : ""
          }`,
        )
      }

      if (url.pathname === "/page") {
        pageHits.push(req.method ?? "")
        res.setHeader("content-type", "text/html; charset=utf-8")
        return res.end(
          "<!doctype html><title>Upstream page</title><h1>Only for the owner's network</h1>",
        )
      }

      if (url.pathname.startsWith("/api/")) {
        requests.push({
          method: req.method ?? "GET",
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          authorization,
          contentType: req.headers["content-type"] ?? null,
          body,
        })

        if (authorization !== `Bearer ${expectedToken}`) {
          return json(res, 401, { error: "unauthorized" })
        }

        const one = /^\/api\/pets\/(\d+)$/.exec(url.pathname)

        if (url.pathname === "/api/pets" && req.method === "GET") {
          const status = url.searchParams.get("status")
          const limit = Number(url.searchParams.get("limit") ?? pets.length)
          return json(
            res,
            200,
            pets
              .filter((pet) => !status || pet.status === status)
              .slice(0, limit),
          )
        }

        if (url.pathname === "/api/pets" && req.method === "POST") {
          const input = JSON.parse(body || "{}") as Partial<Pet>
          const pet = {
            id: Math.max(0, ...pets.map((entry) => entry.id)) + 1,
            name: String(input.name ?? ""),
            status: String(input.status ?? "available"),
          }
          pets.push(pet)
          return json(res, 201, pet)
        }

        if (one && req.method === "GET") {
          const pet = pets.find((entry) => entry.id === Number(one[1]))
          return pet
            ? json(res, 200, pet)
            : json(res, 404, { error: "no such pet" })
        }

        if (one && req.method === "DELETE") {
          const index = pets.findIndex((entry) => entry.id === Number(one[1]))
          if (index < 0) return json(res, 404, { error: "no such pet" })
          pets.splice(index, 1)
          res.statusCode = 204
          return res.end()
        }

        return json(res, 404, { error: "not_found" })
      }

      if (
        url.pathname ===
        "/.well-known/oauth-protected-resource/oauth/jmap/session"
      ) {
        return json(res, 200, {
          resource: `${origin}/oauth/jmap/session`,
          authorization_servers: [origin],
        })
      }

      const calendarAnswer = caldav.handle({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      })

      if (calendarAnswer) {
        res.statusCode = calendarAnswer.status

        for (const [name, value] of Object.entries(
          calendarAnswer.headers ?? {},
        )) {
          res.setHeader(name, value)
        }

        res.setHeader("content-type", calendarAnswer.type ?? "text/plain")
        return res.end(calendarAnswer.body ?? "")
      }

      for (const fake of [jmap, oauthJmap]) {
        const answer = fake.handle({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: req.headers,
          body,
          bytes,
        })

        if (answer) {
          if (answer.status === 401 && fake === oauthJmap) {
            res.setHeader(
              "WWW-Authenticate",
              `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/oauth/jmap/session"`,
            )
          }
          res.statusCode = answer.status
          res.setHeader("content-type", answer.type)
          return res.end(answer.body)
        }
      }

      if (url.pathname === "/.well-known/oauth-protected-resource/oauth/mcp") {
        return json(res, 200, {
          resource: `${origin}/oauth/mcp`,
          authorization_servers: [origin],
        })
      }

      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(res, 200, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["postcards"],
        })
      }

      if (url.pathname === "/register" && req.method === "POST") {
        const metadata = JSON.parse(body) as { redirect_uris?: string[] }
        const client_id = `client-${randomBytes(4).toString("hex")}`
        const registered = {
          client_id,
          redirect_uris: metadata.redirect_uris ?? [],
        }
        clients.set(client_id, registered)
        registrations.push(registered)
        return json(res, 201, {
          client_id,
          redirect_uris: metadata.redirect_uris ?? [],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        })
      }

      if (url.pathname === "/authorize") {
        const clientId = url.searchParams.get("client_id") ?? ""
        const redirectUri = url.searchParams.get("redirect_uri") ?? ""
        const client = clients.get(clientId)
        if (!client || !client.redirect_uris.includes(redirectUri)) {
          return json(res, 400, { error: "invalid_client" })
        }
        // A real server shows a consent screen; this one says yes.
        const code = `code-${randomBytes(8).toString("hex")}`
        codes.set(code, {
          client_id: clientId,
          redirect_uri: redirectUri,
          challenge: url.searchParams.get("code_challenge") ?? "",
        })
        const back = new URL(redirectUri)
        back.searchParams.set("code", code)
        back.searchParams.set("state", url.searchParams.get("state") ?? "")
        back.searchParams.set("iss", origin)
        res.statusCode = 302
        res.setHeader("location", back.toString())
        return res.end()
      }

      if (url.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(body)
        tokenRequests.push({ grant_type: form.get("grant_type") })
        if (form.get("grant_type") === "authorization_code") {
          const code = codes.get(form.get("code") ?? "")
          const verifier = form.get("code_verifier") ?? ""
          const expected = createHash("sha256")
            .update(verifier)
            .digest("base64url")
          if (
            !code ||
            code.client_id !== form.get("client_id") ||
            code.challenge !== expected
          ) {
            return json(res, 400, { error: "invalid_grant" })
          }
          codes.delete(form.get("code") ?? "")
        } else if (form.get("grant_type") === "refresh_token") {
          if (!issuedTokens.has(`refresh:${form.get("refresh_token")}`)) {
            return json(res, 400, { error: "invalid_grant" })
          }
        } else {
          return json(res, 400, { error: "unsupported_grant_type" })
        }
        const access = `access-${randomBytes(8).toString("hex")}`
        const refresh = `refresh-${randomBytes(8).toString("hex")}`
        issuedTokens.add(access)
        issuedTokens.add(`refresh:${refresh}`)
        return json(res, 200, {
          access_token: access,
          token_type: "Bearer",
          expires_in: tokenLifetime.seconds,
          refresh_token: refresh,
          scope: "postcards",
        })
      }

      json(res, 404, { error: "not_found" })
    } catch (error) {
      console.error("[fake-upstream]", error)
      if (!res.headersSent) json(res, 500, { error: "internal" })
      else res.end()
    }
  })

  await new Promise<void>((resolve) =>
    server.listen(listenPort, "127.0.0.1", resolve),
  )
  const { port } = server.address() as AddressInfo
  origin = `http://127.0.0.1:${port}`
  ddns.updateUrl = `${origin}/ddns/update`

  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    oauthMcpUrl: `${origin}/oauth/mcp`,
    closedMcpUrl: `${origin}/closed/mcp`,
    closedClient,
    closedSignIns,
    closedApiSpecUrl: `${origin}/closed-api/openapi.json`,
    closedApiUrl: `${origin}/closed-api`,
    closedApiRequests,
    openApiSpecUrl: `${origin}/open-api/openapi.json`,
    openApiUrl: `${origin}/open-api`,
    openApiRequests,
    registrations,
    basicApiSpecUrl: `${origin}/basic-api/openapi.json`,
    basicApiUrl: `${origin}/basic-api`,
    basicUser,
    basicApiRequests,
    openapiUrl: `${origin}/openapi.json`,
    keyedKeys,
    keyedRequests,
    signedSpecUrl: `${origin}/signed/openapi.json`,
    signedUrl: `${origin}/signed`,
    signed,
    pageUrl: `${origin}/page`,
    browserUrl: `${origin}/browser`,
    pageHits,
    llmUrl: `${origin}/llm/v1`,
    llmRequests,
    jmapSessionUrl: `${origin}/jmap/session`,
    oauthJmapSessionUrl: `${origin}/oauth/jmap/session`,
    jmap,
    oauthJmap,
    caldavUrl: `${origin}/caldav/`,
    caldav,
    tokenLifetime,
    tokenRequests,
    expectedToken,
    issuedTokens,
    lateTools,
    calls,
    requests,
    ddns,
    releases,
    close: () =>
      new Promise((resolve, reject) => {
        for (const handler of Object.values(handlers)) void handler.close()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}
