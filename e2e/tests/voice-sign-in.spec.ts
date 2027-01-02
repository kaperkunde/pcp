import { createHash, randomBytes } from "node:crypto"

import { expect, test, type Page } from "@playwright/test"

import { OWNER_PASSWORD } from "../lib/auth"
import { mcpRequest } from "../lib/mcp"
import { clickHydrated, confirmWithPassword } from "../lib/ui"

// The voice app signs in as the owner's phone: PCP's page says what a phone
// is and offers to share the voice keys, ticked only for PCP's own app; the
// token works on the voice API and nowhere else; its page has the switch,
// and the phone's own tools are a server.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const TOKEN_NAME = `Phone ${RUN}`
const PHONE_NAME = `iPhone ${RUN}`
const APP_REDIRECT = "gg.pcp.voice:/oauth/callback"
const SHARE = "Share voice keys with this phone"

let accessToken: string

function pkce() {
  const verifier = randomBytes(32).toString("base64url")
  const challenge = createHash("sha256").update(verifier).digest("base64url")
  return { verifier, challenge }
}

async function register(baseURL: string, redirect: string): Promise<string> {
  const response = await fetch(`${baseURL}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "PCP Voice",
      redirect_uris: [redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    }),
  })
  expect(response.status).toBe(201)
  return (await response.json()).client_id
}

function authorizePath(
  clientId: string,
  redirect: string,
  challenge: string,
  scope = "voice offline_access",
) {
  return `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: RUN,
    scope,
  })}`
}

/**
 * The browser's way back into the app: nothing on this machine opens its
 * scheme, so the navigation is read from DevTools as it is asked for.
 */
async function catchApp(
  page: Page,
): Promise<{ answer: Promise<URLSearchParams> }> {
  const devtools = await page.context().newCDPSession(page)
  await devtools.send("Page.enable")
  const answer = new Promise<URLSearchParams>((resolve) => {
    devtools.on("Page.frameRequestedNavigation", ({ url }) => {
      if (url.startsWith("gg.pcp.voice:")) {
        resolve(new URL(url).searchParams)
      }
    })
  })
  // Inside an object: awaiting this must not wait for the answer.
  return { answer }
}

function voice(baseURL: string, path: string, init: RequestInit = {}) {
  return fetch(`${baseURL}/api/voice/v1${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${accessToken}`,
      "PCP-Voice-Protocol": "1",
      "content-type": "application/json",
    },
  })
}

test("an app PCP does not know gets the box unticked, an assistant none at all", async ({
  page,
  baseURL,
}) => {
  const redirect = "http://127.0.0.1:9/callback"
  const clientId = await register(baseURL!, redirect)

  await page.goto(authorizePath(clientId, redirect, pkce().challenge))
  await expect(page.getByText("This is your phone")).toBeVisible()
  await expect(page.getByLabel(SHARE)).not.toBeChecked()
  await expect(page.getByText("PCP does not know this app")).toBeVisible()

  await page.goto(
    authorizePath(clientId, redirect, pkce().challenge, "offline_access"),
  )
  await expect(page.getByText("More options")).toBeVisible()
  await expect(page.getByText("This is your phone")).toBeHidden()
  await expect(page.getByLabel(SHARE)).toHaveCount(0)
})

test("the owner lets their phone in, with the voice keys", async ({
  page,
  baseURL,
}) => {
  const clientId = await register(baseURL!, APP_REDIRECT)
  const { verifier, challenge } = pkce()
  const app = await catchApp(page)
  await page.goto(authorizePath(clientId, APP_REDIRECT, challenge))

  await expect(page.getByText("This is your phone")).toBeVisible()
  await expect(page.getByLabel(SHARE)).toBeChecked()
  await expect(page.getByText("PCP does not know this app")).toBeHidden()
  await expect(page.getByText("More options")).toBeHidden()
  await page.getByLabel("Token name").fill(TOKEN_NAME)
  await clickHydrated(page.getByRole("button", { name: "Allow" }))
  await confirmWithPassword(page, OWNER_PASSWORD)

  const answer = await app.answer
  expect(answer.get("state")).toBe(RUN)
  const exchanged = await fetch(`${baseURL}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: answer.get("code")!,
      code_verifier: verifier,
      redirect_uri: APP_REDIRECT,
    }),
  })
  expect(exchanged.status).toBe(200)
  accessToken = (await exchanged.json()).access_token
})

test("its token works on the voice API, never at /mcp", async ({ baseURL }) => {
  const hello = await voice(baseURL!, "/hello")
  expect(hello.status).toBe(200)
  expect((await hello.json()).device).toMatchObject({
    token_name: TOKEN_NAME,
    share_keys: true,
    server: null,
  })

  const refused = await mcpRequest(baseURL!, accessToken, "tools/list")
  expect(refused.status).toBe(403)

  const announced = await voice(baseURL!, "/device", {
    method: "PUT",
    body: JSON.stringify({
      name: PHONE_NAME,
      model: "iPhone 17 Pro",
      os: "iOS 26.4",
      app_version: "1.0 (1)",
      locale: "en-GB",
      time_zone: "Europe/Amsterdam",
      catalogue: 4,
      capabilities: {
        time: "granted",
        location: "denied",
        calendar: "off",
        reminders: "granted",
        photos: "granted",
        logs: "granted",
      },
    }),
  })
  expect(announced.status).toBe(200)
  expect((await announced.json()).server.name).toBe(PHONE_NAME)
})

test("the token's page shows the phone, and its switch asks for the password to turn on", async ({
  page,
}) => {
  await page.goto("/tokens")
  const row = page.getByRole("listitem").filter({ hasText: TOKEN_NAME })
  await expect(row.getByText("Your phone", { exact: true })).toBeVisible()
  await row.getByRole("link").first().click()
  await expect(
    page.getByRole("heading", { name: TOKEN_NAME, level: 1 }),
  ).toBeVisible()
  await expect(page.getByText("Can also")).toBeHidden()

  const share = page.getByLabel(SHARE)
  await expect(share).toBeChecked()
  await clickHydrated(share)
  await expect(
    page.getByText("This phone may still hold a copy."),
  ).toBeVisible()
  await expect(share).not.toBeChecked()

  await share.click()
  await confirmWithPassword(page, OWNER_PASSWORD)
  await expect(page.getByText("This phone gets your voice keys.")).toBeVisible()
  await page.reload()
  await expect(page.getByLabel(SHARE)).toBeChecked()

  // Its own tools are a server, for the parts it was granted.
  await page.getByRole("link", { name: PHONE_NAME }).first().click()
  const card = page.getByTestId("device-card")
  await expect(card.getByText("iPhone 17 Pro")).toBeVisible()
  await expect(card.getByText("Not in a call")).toBeVisible()
  await expect(card.getByText("Not allowed on the phone")).toBeVisible()
  await clickHydrated(page.getByRole("button", { name: /^Show all/ }))
  await expect(page.getByText("get_time")).toBeVisible()
  await expect(card.getByText("Session log", { exact: true })).toBeVisible()
  await expect(card.getByText("Photos", { exact: true })).toBeVisible()
  await expect(page.getByText("search_photos", { exact: true })).toBeVisible()
  await expect(page.getByText("get_location")).toBeHidden()
})

test("revoking it signs the phone out and takes its tools away", async ({
  page,
  baseURL,
}) => {
  await page.goto("/tokens")
  const row = page.getByRole("listitem").filter({ hasText: TOKEN_NAME })
  await row.getByRole("link").first().click()
  page.once("dialog", (dialog) => dialog.accept())
  await clickHydrated(page.getByRole("button", { name: "Revoke access" }))
  await expect(page.getByText("Revoked", { exact: true })).toBeVisible()

  expect((await voice(baseURL!, "/hello")).status).toBe(401)
  await page.goto("/servers")
  await expect(page.getByText(PHONE_NAME)).toBeHidden()
})
