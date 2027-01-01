import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { rmSync } from "node:fs"
import path from "node:path"

import { expect, test } from "@playwright/test"

import { OWNER_NAME, OWNER_PASSWORD } from "../lib/auth"
import { allToolText, callTool } from "../lib/mcp"
import { E2E_HOSTED_PORT } from "../lib/network"
import { createToken } from "../lib/ui"

// A hosted PCP (lib/core/edition.ts), served by this spec on a port and a
// database of its own: what it does not have is neither offered on the
// owner's pages nor to an assistant. The refusals themselves are
// lib/core/edition-gates.test.ts's.

const ROOT = path.join(__dirname, "..", "..")
const DATA_DIR = path.join(ROOT, "e2e", ".state", "hosted")
const URL = `http://localhost:${E2E_HOSTED_PORT}`
// What pcp.gg puts on the setup link it shows the buyer.
const CLAIM = "e2e-setup-claim"

test.describe.configure({ mode: "serial" })
test.use({ baseURL: URL })

let server: ChildProcess

test.beforeAll(async () => {
  test.setTimeout(150_000)
  rmSync(DATA_DIR, { recursive: true, force: true })
  server = spawn("node", [path.join(ROOT, "e2e", "scripts", "serve.mjs")], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(E2E_HOSTED_PORT),
      PCP_DATA_DIR: DATA_DIR,
      PCP_EDITION: "hosted",
      PCP_SETUP_CLAIM_SHA256: createHash("sha256").update(CLAIM).digest("hex"),
      PCP_PACING: "off",
    },
    stdio: "inherit",
  })
  await expect
    .poll(
      () =>
        fetch(`${URL}/api/health`).then(
          (answer) => answer.ok,
          () => false,
        ),
      { timeout: 120_000 },
    )
    .toBe(true)
})

test.afterAll(() => {
  server?.kill()
})

test("offers none of what hosted PCP does not have", async ({ page }) => {
  await page.goto(`/setup?claim=${CLAIM}`)
  await page.getByRole("button", { name: "Continue" }).click()
  await page.getByLabel("Your name").fill(OWNER_NAME)
  await page.getByLabel("Password", { exact: true }).fill(OWNER_PASSWORD)
  await page.getByLabel("Repeat password").fill(OWNER_PASSWORD)
  await page.getByLabel("Email address (optional)").fill("ada@example.org")
  await page.getByRole("button", { name: "Create my PCP" }).click()
  await page.getByRole("link", { name: "I have saved it — continue" }).click()

  const nav = page.getByRole("navigation", { name: "Main" })
  await expect(nav.getByRole("link", { name: "Servers" })).toBeVisible()
  await expect(nav.getByRole("link", { name: "Browser" })).toHaveCount(0)

  expect((await page.goto("/browser"))!.status()).toBe(404)

  await page.goto("/servers")
  await page.getByRole("button", { name: "Add" }).click()
  await expect(page.getByRole("menuitem").first()).toBeVisible()
  await expect(
    page.getByRole("menuitem").filter({ hasText: "Browser" }),
  ).toHaveCount(0)

  await page.goto("/settings")
  await expect(
    page.getByText("pcp.gg hosts this PCP and updates it for you."),
  ).toBeVisible()
  await expect(page.getByRole("button", { name: /check now/i })).toHaveCount(0)

  // The address from setup is shown with a report before it is sent.
  await page.goto("/support")
  await page.getByLabel("What went wrong").fill("The log stays empty.")
  await page.getByRole("button", { name: "Read it first" }).click()
  await expect(page.getByLabel(/^Your email address/)).toHaveValue(
    "ada@example.org",
  )

  const token = await createToken(page, "Hosted assistant")
  const found = allToolText(
    await callTool(URL, token, "search", { query: "update pcp browser" }),
  )
  expect(found).not.toContain("pcp/update_pcp")
  expect(found).not.toContain("browser/")

  const version = allToolText(
    await callTool(URL, token, "execute_read", { tool: "get_version" }),
  )
  expect(version).toContain("hosted by pcp.gg")
})
