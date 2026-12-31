import { expect, test } from "@playwright/test"

import { OWNER_NAME, OWNER_PASSWORD, unlock } from "../lib/auth"
import { saveState, type SetupState } from "../lib/state"

// The first visit to a fresh PCP: setup, the recovery key shown once, then
// locking and unlocking. Idempotent against a database that already has an
// owner: it signs in instead and keeps the recovery key it saved before.
test.describe.configure({ mode: "serial" })

test("sets up the owner on first visit, or signs in", async ({ page }) => {
  await page.goto("/")

  if (page.url().endsWith("/login")) {
    await unlock(page)
    return
  }

  await expect(page).toHaveURL(/\/setup$/)
  await expect(
    page.getByRole("heading", { name: "Welcome to PCP" }),
  ).toBeVisible()

  await page.getByLabel("Your name").fill(OWNER_NAME)
  await page.getByLabel("Password", { exact: true }).fill(OWNER_PASSWORD)
  await page.getByLabel("Repeat password").fill(OWNER_PASSWORD)
  await page.getByRole("button", { name: "Create my PCP" }).click()

  await expect(
    page.getByRole("heading", { name: "Save your recovery key" }),
  ).toBeVisible()
  const recoveryKey = await page.getByTestId("recovery-key").textContent()
  expect(recoveryKey).toMatch(/^pcp_recovery_/)
  saveState("setup", {
    name: OWNER_NAME,
    recoveryKey: recoveryKey!,
  } satisfies SetupState)

  // Then the optional step for reaching PCP from outside, skipped here
  // (the network project walks it).
  await page.getByRole("link", { name: "I have saved it — continue" }).click()
  await page.getByRole("link", { name: "Skip for now — open PCP" }).click()
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Servers" }),
  ).toBeVisible()

  // Home then says what to ask an assistant once PCP is added to it (#163).
  const start = page.getByTestId("servers-start")
  await expect(start.getByText("Talk to your assistant")).toBeVisible()
  await expect(start.getByTestId("things-to-say").locator("li")).toHaveText([
    "I'd like to add my Gmail",
    "Can you connect to my printer?",
    "I'd like to set up an SSH connection to my server so I can host things",
  ])
})

test("locks, refuses a wrong password and unlocks", async ({ page }) => {
  await unlock(page)
  await page.getByRole("button", { name: "Lock" }).click()
  await expect(page).toHaveURL(/\/login$/)

  await page.goto("/setup")
  await expect(page).toHaveURL(/\/login$/)

  // Locked out: the dashboard sends the browser back to sign in.
  await page.goto("/servers")
  await expect(page).toHaveURL(/\/login\?next=%2Fservers$/)

  await page.getByLabel("Password").fill("not the password")
  await page.getByRole("button", { name: "Unlock" }).click()
  await expect(page.locator("p[role=alert]")).toHaveText(/not right/)

  await unlock(page)
})

test("goes on to the page asked for after signing in", async ({ page }) => {
  // As a permission link opened where nobody is signed in.
  await page.goto("/permissions/none?from=link")
  await expect(page).toHaveURL(/\/login\?next=/)
  await expect(
    page.getByText("Enter your password to unlock the vault."),
  ).toBeVisible()

  await page.getByLabel("Password").fill(OWNER_PASSWORD)
  await page.getByRole("button", { name: "Unlock" }).click()

  await expect(page).toHaveURL(/\/permissions\/none\?from=link$/)
  await expect(
    page.getByText("There is no request waiting for you at this link."),
  ).toBeVisible()
})

// Each project that starts signed in gets a session of its own, as if it
// were another browser: typing the password again (to make a token) is
// limited per session, and the suite in one session runs out. Signing in is
// limited per address, so each signs in from an address of its own.
test("signs each project in with a session of its own", async ({
  browser,
  baseURL,
}) => {
  const projects = test
    .info()
    .config.projects.filter(
      (project) => typeof project.use.storageState === "string",
    )
  expect(projects.length).toBeGreaterThan(0)
  // An unlock runs the password's key derivation: a few seconds each, on a
  // dev server that may still be compiling the page.
  test.setTimeout(60_000 + projects.length * 5_000)

  for (const [index, project] of projects.entries()) {
    const context = await browser.newContext({
      baseURL,
      extraHTTPHeaders: { "x-forwarded-for": `198.51.100.${index + 1}` },
    })
    await unlock(await context.newPage())
    await context.storageState({ path: project.use.storageState as string })
    await context.close()
  }
})
