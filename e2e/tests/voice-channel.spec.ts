import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"

import { expect, test, type BrowserContext } from "@playwright/test"

import { OWNER_PASSWORD } from "../lib/auth"
import { callTool, type McpResponse } from "../lib/mcp"
import {
  answerAndAdvance,
  clickHydrated,
  confirmWithPassword,
  createToken,
} from "../lib/ui"

// A voice call: the phone's live stream, a session (another token) that
// speaks and listens through /mcp, the phone's turn that releases the
// listen, and a tool of the phone's that runs on it once the owner allows.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const PHONE_NAME = `Call phone ${RUN}`
// The phone's own server, by the slug of its name.
const SERVER = `call-phone-${RUN}`
const APP_REDIRECT = "gg.pcp.voice:/oauth/callback"
const VOICE_ID = `vc_${randomBytes(20).toString("hex").slice(0, 26)}`

let phoneToken: string
let sessionToken: string
let stream: Stream

type Event = { event: string; data: Record<string, unknown> }
type Stream = {
  events: Event[]
  next(name: string): Promise<Record<string, unknown>>
  close(): void
}

async function voice(
  baseURL: string,
  path: string,
  method: string,
  body?: unknown,
) {
  return fetch(`${baseURL}/api/voice/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${phoneToken}`,
      "PCP-Voice-Protocol": "1",
      "content-type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** The phone's stream, read as it comes; `next` takes each event once. */
async function openStream(baseURL: string): Promise<Stream> {
  const abort = new AbortController()
  const response = await fetch(
    `${baseURL}/api/voice/v1/stream?voice_id=${VOICE_ID}&show=1`,
    {
      headers: {
        authorization: `Bearer ${phoneToken}`,
        "PCP-Voice-Protocol": "1",
      },
      signal: abort.signal,
    },
  )
  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toContain("text/event-stream")

  const events: Event[] = []
  const taken = new Set<Event>()
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()

  void (async () => {
    let buffer = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split("\n\n")
      buffer = frames.pop()!

      for (const frame of frames) {
        const name = frame.match(/^event: (.*)$/m)?.[1]
        const data = frame.match(/^data: (.*)$/m)?.[1]
        if (name && data) {
          events.push({ event: name, data: JSON.parse(data) })
        }
      }
    }
  })().catch(() => {})

  return {
    events,
    close: () => abort.abort(),
    async next(name) {
      let found: Event | undefined
      await expect
        .poll(
          () => {
            found = events.find((e) => e.event === name && !taken.has(e))
            return found !== undefined
          },
          { message: `the stream's ${name} event`, timeout: 30_000 },
        )
        .toBe(true)
      taken.add(found!)
      return found!.data
    },
  }
}

/**
 * Signs the phone in, in a tab of its own that is closed after. The sign-in
 * ends at the app's scheme, where a full Chromium (not the headless shell)
 * asks whether to open the app: its own dialog, which no locator sees, which
 * stays over the tab on PCP's next pages and takes every click meant for them.
 */
async function signInPhone(
  context: BrowserContext,
  baseURL: string,
): Promise<string> {
  const page = await context.newPage()
  const registered = await fetch(`${baseURL}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "PCP Voice",
      redirect_uris: [APP_REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    }),
  })
  const clientId = (await registered.json()).client_id as string
  const verifier = randomBytes(32).toString("base64url")
  const devtools = await context.newCDPSession(page)
  await devtools.send("Page.enable")
  const answer = new Promise<URLSearchParams>((resolve) => {
    devtools.on("Page.frameRequestedNavigation", ({ url }) => {
      if (url.startsWith("gg.pcp.voice:")) resolve(new URL(url).searchParams)
    })
  })

  await page.goto(
    `/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: APP_REDIRECT,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: RUN,
      scope: "voice offline_access",
    })}`,
  )
  await page.getByLabel("Token name").fill(`Call ${RUN}`)
  await clickHydrated(page.getByRole("button", { name: "Allow" }))
  await confirmWithPassword(page, OWNER_PASSWORD)

  const code = (await answer).get("code")!
  await page.close()

  const exchanged = await fetch(`${baseURL}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: APP_REDIRECT,
    }),
  })

  return (await exchanged.json()).access_token as string
}

const text = (response: McpResponse) =>
  response.body.result?.content?.[0]?.text ?? ""

const session = (baseURL: string, entry: string, args: object) =>
  callTool(baseURL, sessionToken, entry, args as Record<string, unknown>)

const turn = (over: Record<string, unknown>) => ({
  turn_id: `t_${randomBytes(8).toString("hex")}`,
  n: 1,
  at: new Date().toISOString(),
  lang: "en",
  heard: "What time is it?",
  typed: false,
  go_ahead: false,
  local: [],
  handled_locally: false,
  interrupted: null,
  answer_to: null,
  option_id: null,
  session_id: null,
  session_attached: false,
  ...over,
})

test.afterAll(() => stream?.close())

test("the phone signs in, announces itself and opens its stream", async ({
  page,
  baseURL,
}) => {
  phoneToken = await signInPhone(page.context(), baseURL!)
  sessionToken = await createToken(page, `Session ${RUN}`)

  const announced = await voice(baseURL!, "/device", "PUT", {
    name: PHONE_NAME,
    model: "iPhone 17 Pro",
    os: "iOS 26.4",
    app_version: "1.0 (1)",
    locale: "en-GB",
    time_zone: "Europe/Amsterdam",
    catalogue: 1,
    capabilities: {
      time: "granted",
      location: "off",
      calendar: "off",
      reminders: "off",
    },
  })
  expect(announced.status).toBe(200)

  stream = await openStream(baseURL!)
  expect(await stream.next("hello")).toMatchObject({
    voice_id: VOICE_ID,
    replayed: false,
  })
})

test("what the session says reaches the phone, and its turn releases listen", async ({
  baseURL,
}) => {
  const spoke = await session(baseURL!, "execute_write", {
    tool: "speak",
    arguments: { voice_id: VOICE_ID, text: "Hello there." },
  })
  expect(spoke.body.result?.isError).toBeFalsy()
  const say = await stream.next("say")
  expect(say).toMatchObject({ kind: "speak", text: "Hello there." })
  const played = await voice(
    baseURL!,
    `/conversations/${VOICE_ID}/says/${say.say_id as string}`,
    "POST",
    { state: "finished", spoken_chars: 12, at: new Date().toISOString() },
  )
  expect(played.status).toBe(204)

  const listening = session(baseURL!, "execute_read", {
    tool: "listen",
    arguments: { voice_id: VOICE_ID },
  })
  await stream.next("listen_state")
  const posted = await voice(
    baseURL!,
    `/conversations/${VOICE_ID}/turns`,
    "POST",
    turn({ session_attached: true }),
  )
  expect(await posted.json()).toMatchObject({ route: "listen" })
  expect(text(await listening)).toContain("What time is it?")
})

test("a line that knows nothing of their newest words is not said", async ({
  baseURL,
}) => {
  await voice(
    baseURL!,
    `/conversations/${VOICE_ID}/turns`,
    "POST",
    turn({ n: 2, heard: "And in New York?", session_attached: true }),
  )
  const back = await session(baseURL!, "execute_write", {
    tool: "speak",
    arguments: { voice_id: VOICE_ID, text: "It is noon.", turn: 1 },
  })
  expect(text(back)).toContain("Not said")
  expect(text(back)).toContain("And in New York?")

  await session(baseURL!, "execute_write", {
    tool: "speak",
    arguments: {
      voice_id: VOICE_ID,
      text: "Noon here, six in the morning there.",
      turn: 2,
    },
  })
  expect(await stream.next("say")).toMatchObject({
    text: "Noon here, six in the morning there.",
  })
})

test("a line the phone said itself is told with the session's next answer", async ({
  baseURL,
}) => {
  const said = await voice(
    baseURL!,
    `/conversations/${VOICE_ID}/fallbacks`,
    "POST",
    {
      text: "I'm looking at the clock",
      at: new Date().toISOString(),
      turn: 1,
      waited_ms: 2_000,
    },
  )
  expect(said.status).toBe(204)

  const spoke = await session(baseURL!, "execute_write", {
    tool: "speak",
    arguments: {
      voice_id: VOICE_ID,
      text: "I'll compare it with your calendar.",
      working: true,
    },
  })
  expect(text(spoke)).toContain("I'm looking at the clock")
  expect(text(spoke)).toContain("within 2 seconds")
  expect(await stream.next("say")).toMatchObject({ working: true })
})

test("a link in a spoken line is shown on the phone, its label alone said", async ({
  baseURL,
}) => {
  const spoke = await session(baseURL!, "execute_write", {
    tool: "speak",
    arguments: {
      voice_id: VOICE_ID,
      text: "Approve it at [npm](https://www.npmjs.com/login).",
    },
  })
  expect(text(spoke)).toContain("on the phone's screen")
  expect(await stream.next("say")).toMatchObject({ text: "Approve it at npm." })
  expect(await stream.next("show")).toMatchObject({
    text: null,
    links: [{ label: "npm", site: "www.npmjs.com" }],
  })
})

test("a tool of the phone's runs on it once the owner allows the call", async ({
  page,
  baseURL,
}) => {
  const asked = await session(baseURL!, "execute_read", {
    server: SERVER,
    tool: "get_time",
    arguments: {},
  })
  const url = text(asked).match(/\/permissions\/[\w-]+/)?.[0]
  expect(url, text(asked)).toBeTruthy()
  const card = await stream.next("approval")
  expect(card.url).toContain(url)
  expect(card.details).toMatchObject({
    kind: "call",
    action: "use",
    server_kind: "device",
    tool: "get_time",
    access: "read",
    calls: 1,
  })

  await page.goto(url!)
  const allowed = answerAndAdvance(
    page,
    page.getByRole("button", { name: "Allow once" }),
  )
  const call = await stream.next("tool_call")
  expect(call.tool).toBe("get_time")
  const answered = await voice(
    baseURL!,
    `/device/results/${call.call_id}`,
    "POST",
    {
      ok: true,
      result: {
        now: "2026-12-27T12:00:00+01:00",
        time_zone: "Europe/Amsterdam",
        utc_offset_minutes: 60,
        locale: "en-GB",
        uses_24_hour: true,
      },
    },
  )
  expect(answered.status).toBe(204)
  await allowed
  expect(await stream.next("approval_done")).toMatchObject({
    outcome: "allowed",
  })

  const checked = await session(baseURL!, "execute_read", {
    tool: "check_permission",
    arguments: { id: url!.split("/").pop() },
  })
  expect(text(checked)).toContain("2026-12-27T12:00:00")
})

test("the phone declines a request itself, and the session hears of it", async ({
  baseURL,
}) => {
  await session(baseURL!, "execute_read", {
    server: SERVER,
    tool: "get_time",
    arguments: {},
    // Other parts of the answer: another request than the one allowed above.
    fields: ["now"],
  })
  const { request_id: id } = await stream.next("approval")
  const declined = await voice(baseURL!, `/permissions/${id}/decline`, "POST")
  expect(declined.status).toBe(204)
  expect(await stream.next("approval_done")).toMatchObject({
    request_id: id,
    outcome: "declined",
  })

  const checked = await session(baseURL!, "execute_read", {
    tool: "check_permission",
    arguments: { id },
  })
  expect(text(checked)).toContain("The owner said no")
})

test("ending the call releases a held listen", async ({ baseURL }) => {
  const listening = session(baseURL!, "execute_read", {
    tool: "listen",
    arguments: { voice_id: VOICE_ID },
  })
  await stream.next("listen_state")
  const ended = await voice(
    baseURL!,
    `/conversations/${VOICE_ID}/state`,
    "POST",
    { state: "ended", at: new Date().toISOString() },
  )
  expect(ended.status).toBe(204)
  expect(text(await listening)).toContain("ended the call")
})

test("two knocks approve what the phone read out, once the owner trusts them", async ({
  page,
  baseURL,
}) => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  })
  const { x, y } = publicKey.export({ format: "jwk" })
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x!, "base64url"),
    Buffer.from(y!, "base64url"),
  ])
  // Its sessions may change meanwhile, which it is told of the same way.
  const tokenChanged = (times: number) =>
    expect
      .poll(
        () =>
          stream.events.filter(
            ({ event, data }) =>
              event === "config_changed" && data.what === "token",
          ).length,
      )
      .toBe(times)
  const trust = await voice(baseURL!, "/device/knock", "PUT", {
    public_key: point.toString("base64"),
  })
  const { knock: state, url } = await trust.json()
  expect(state).toBe("ask")

  await page.goto(new URL(url).pathname)
  await expect(page.getByRole("heading", { level: 1 })).toContainText(
    "approve requests?",
  )
  await answerAndAdvance(
    page,
    page.getByRole("button", { name: "Trust this phone" }),
  )
  await tokenChanged(1)
  const hello = await (await voice(baseURL!, "/hello", "GET")).json()
  expect(hello.device.knock).toBe("on")
  // The trust's own request ended too, as one of the phone's own.
  await stream.next("approval_done")

  await session(baseURL!, "execute_read", {
    server: SERVER,
    tool: "get_time",
    arguments: {},
    fields: ["time_zone"],
  })
  const { request_id: id, revision, knock } = await stream.next("approval")
  expect(knock).toBe(true)
  const knocked = () =>
    voice(baseURL!, `/permissions/${id}/knock`, "POST", {
      revision,
      signature: sign(
        "sha256",
        Buffer.from(`pcp-knock-1\n${id}\n${revision}`),
        privateKey,
      ).toString("base64"),
    })
  // At once, it cannot have been read out yet.
  expect((await knocked()).status).toBe(403)
  await expect
    .poll(async () => (await knocked()).status, { timeout: 20_000 })
    .toBe(204)
  expect(await stream.next("approval_done")).toMatchObject({
    request_id: id,
    outcome: "allowed",
  })
  const call = await stream.next("tool_call")
  await voice(baseURL!, `/device/results/${call.call_id}`, "POST", {
    ok: true,
    result: {
      now: "2026-12-27T12:00:00+01:00",
      time_zone: "Europe/Amsterdam",
      utc_offset_minutes: 60,
      locale: "en-GB",
      uses_24_hour: true,
    },
  })
  await expect(async () => {
    await page.goto(`/permissions/${id}`)
    await expect(page.getByTestId("permission-outcome")).toContainText(
      `You allowed this and it ran. You approved it with a knock on Call ${RUN}.`,
    )
  }).toPass()

  await page.getByRole("link", { name: `Session ${RUN}` }).waitFor()
  await page.goto("/log")
  await expect(
    page.getByText("with a knock on this phone").first(),
  ).toBeVisible()
  await page
    .getByTestId("log-line")
    .filter({ hasText: "with a knock on this phone" })
    .first()
    .getByRole("link", { name: `Call ${RUN}` })
    .click()
  await clickHydrated(page.getByRole("button", { name: "Turn off" }))
  await expect(
    page.getByText("Knocks on this phone approve nothing any more."),
  ).toBeVisible()
  await tokenChanged(2)
  expect((await knocked()).status).toBe(403)
})
