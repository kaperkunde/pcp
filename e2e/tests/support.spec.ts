import { createHash } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { expect, test } from "@playwright/test"

import { callTool, toolText } from "../lib/mcp"
import { addSecret, chooseSegment, connectAssistant } from "../lib/ui"

// Reports about PCP: the owner reads all that is sent before it leaves, and
// takes it to the support page (a stand-in here, never the real one) or has
// PCP send it with a key of theirs; an assistant's waits for them; and all
// of it can be switched off.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const SECRET = `Support key ${RUN}`

let support: Server
let address: string
const got: Array<{ auth?: string; text: string }> = []
const withoutKey: unknown[] = []
let confirmed = false

test.beforeAll(async () => {
  support = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => {
      if (req.method !== "POST") {
        res.writeHead(200, { "Content-Type": "text/html" })
        res.end("<h1>The support page</h1>")
        return
      }

      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))

      if (req.url === "/api/v1/apps/team/pcp/reports") {
        withoutKey.push(body)
        const [code, answer] = !body.email
          ? [400, { field: "email" }]
          : confirmed
            ? [201, { outcome: "received", issue: 9 }]
            : [201, { outcome: "confirm_email", issue: null, mailed: true }]
        res.writeHead(code, { "Content-Type": "application/json" })
        res.end(JSON.stringify(answer))
        return
      }

      got.push({ auth: req.headers.authorization, text: body.text })
      res.writeHead(201, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ id: "r", issue: 7, outcome: "new" }))
    })
  })
  await new Promise<void>((done) => support.listen(0, "127.0.0.1", done))
  address = `http://127.0.0.1:${(support.address() as AddressInfo).port}`
})

test.afterAll(async () => {
  support.closeAllConnections()
  await new Promise((done) => support.close(done))
})

test("the owner reads a report, then takes it to the support page, also on a phone", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/home")
  await page.getByRole("link", { name: "Support", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Support" })).toBeVisible()

  await page.getByText("Where reports go").click()
  await page.getByLabel("Support page").fill(`${address}/page`)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText("Saved.")).toBeVisible()

  await page
    .getByLabel("What went wrong")
    .fill(`The log stays empty ${RUN}, see https://nas.example.net/log`)
  await page.getByRole("button", { name: "Read it first" }).click()

  const sent = page.getByRole("region", { name: "What is sent" })
  await expect(sent).toContainText(`The log stays empty ${RUN}, see [address]`)
  await expect(sent).toContainText("PCP took out 1 thing")
  await expect(page.getByRole("button", { name: "Send" })).toHaveCount(0)
  // Their own words over it: said to be saved, and shown as it goes now.
  await page.getByText("Change the text").click()
  await page
    .getByLabel("The report")
    .fill(`The log stays empty ${RUN}, see https://nas.example.net/log again`)
  await page.getByRole("button", { name: "Save the text" }).click()
  await expect(page.getByText("Saved. Read it once more above.")).toBeVisible()
  await expect(sent).toContainText("see [address] again")

  // Nothing on the page is wider than the phone.
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)

  const opened = page.waitForEvent("popup")
  await page.getByRole("link", { name: /Copy and open/ }).click()
  await expect((await opened).getByText("The support page")).toBeVisible()
  await expect(
    page.getByText("You took this to the support page"),
  ).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
    `The log stays empty ${RUN}, see [address]`,
  )
  expect(got).toEqual([])
})

test("the owner has PCP send a report to the page's app without a key", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/support")
  await page.getByText("Where reports go").click()
  await page.getByLabel("Support page").fill(`${address}/team/pcp`)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText("Saved.")).toBeVisible()

  await page.getByLabel("What went wrong").fill(`Search is slow ${RUN}`)
  await page.getByRole("button", { name: "Read it first" }).click()
  // One press sends it: taking it there by hand is offered once that failed.
  const carry = page.getByRole("link", { name: /Copy and open/ })
  await expect(
    page.getByRole("button", { name: "Send", exact: true }),
  ).toBeVisible()
  await expect(carry).toHaveCount(0)
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page.getByText(/needs an email address/)).toBeVisible()
  await expect(carry).toBeVisible()

  await page.getByLabel(/Your email address/).fill("ada@example.org")
  await expect(page.getByLabel(/Remember it/)).toBeChecked()
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(
    page.getByText(/link that was mailed to ada@example.org/),
  ).toBeVisible()

  // The link was opened since: sent once more, it says so.
  confirmed = true
  await page.getByRole("button", { name: "Send again" }).click()
  await expect(page.getByText(/It arrived at .* as number 9\./)).toBeVisible()
  await expect(page.getByRole("button", { name: /^Send/ })).toHaveCount(0)

  const text = expect.stringContaining(`Problem: Search is slow ${RUN}`)
  expect(withoutKey).toEqual([
    { text },
    { text, email: "ada@example.org" },
    { text, email: "ada@example.org" },
  ])
  expect(got).toEqual([])

  // The address is there for the next one.
  await page.goto("/support")
  await page.getByLabel("What went wrong").fill(`Search is slower ${RUN}`)
  await page.getByRole("button", { name: "Read it first" }).click()
  await expect(page.getByLabel(/Your email address/)).toHaveValue(
    "ada@example.org",
  )
  await expect(page.getByLabel(/Remember it/)).toHaveCount(0)
})

test("an assistant's report waits for the owner, who has PCP send it with their key", async ({
  page,
  baseURL,
}) => {
  await addSecret(page, { name: SECRET, value: "support-key-0123456789" })
  await page.goto("/support")
  await page.getByText("Where reports go").click()
  await page.getByLabel("Send from PCP: address (optional)").fill(address)
  await page
    .getByLabel("Send from PCP: key (optional)")
    .selectOption({ label: SECRET })
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText("Saved.")).toBeVisible()
  // The key stays chosen, so saving once more does not drop it.
  await expect(
    page.getByLabel("Send from PCP: key (optional)").locator("option:checked"),
  ).toHaveText(SECRET)

  const { token } = await connectAssistant(page, `Reporter ${RUN}`)
  const report = () =>
    callTool(baseURL!, token, "report_problem", {
      kind: "idea",
      text: `Let search sort by name ${RUN}.`,
    })
  const asked = toolText(await report())
  const path = /\/support\/[\w-]+/.exec(asked)?.[0]
  expect(path).toBeTruthy()

  await page.goto(path!)
  await expect(page.getByText("Nothing has been sent yet.")).toBeVisible()
  await expect(
    page.getByRole("region", { name: "What is sent" }),
  ).toContainText(`Idea: Let search sort by name ${RUN}.`)
  expect(got).toEqual([])
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(page.getByText(/It arrived at .* as number 7\./)).toBeVisible()

  expect(got).toHaveLength(1)
  expect(got[0]!.auth).toBe("Bearer support-key-0123456789")
  expect(got[0]!.text).toContain(`Let search sort by name ${RUN}.`)
  expect(toolText(await report())).toContain("This report was sent")
  expect(got).toHaveLength(1)
})

test("an assistant sends its own report once the owner allowed that call", async ({
  page,
  baseURL,
}) => {
  const { token } = await connectAssistant(page, `Sender ${RUN}`)
  const before = got.length
  await callTool(baseURL!, token, "report_problem", {
    kind: "problem",
    text: `The bell counts twice ${RUN}.`,
  })
  await page.goto("/support")
  await page.getByText("Where reports go").click()
  await expect(
    page.getByRole("link", { name: /What assistants may do/ }),
  ).toBeVisible()
  await page
    .getByRole("link", { name: new RegExp(`The bell counts twice ${RUN}`) })
    .click()
  const text = await page
    .getByRole("region", { name: "What is sent" })
    .locator("pre")
    .innerText()
  const report = new URL(page.url()).pathname.split("/").pop()!
  const asked = toolText(
    await callTool(baseURL!, token, "execute_write", {
      server: "pcp-support",
      tool: "send_report",
      arguments: {
        report,
        version: createHash("sha256").update(text).digest("hex"),
      },
    }),
  )
  const request = /\/permissions\/[\w-]+/.exec(asked)![0]
  await page.goto(request)
  await expect(page.getByText(`The bell counts twice ${RUN}.`)).toBeVisible()
  await expect(page.getByText(/Goes to: 127\.0\.0\.1/)).toBeVisible()
  expect(got).toHaveLength(before)
  await page.getByRole("button", { name: "Allow once" }).click()
  // Shown on the next request when another spec left one waiting, else here.
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "PCP's support has it as number 7",
  )
  await page.goto(request)
  await expect(page.getByText("You allowed this and it ran.")).toBeVisible()
  expect(got.slice(before).map((one) => one.text)).toEqual([text])
})

test("switched off, nobody reports anything", async ({ page, baseURL }) => {
  await page.goto("/support")
  await page.getByText("Where reports go").click()
  await chooseSegment(page, "Off")
  await page
    .getByRole("switch", { name: "Reporting problems and ideas" })
    .uncheck()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText("Reporting is off. Turn it on")).toBeVisible()
  await expect(page.getByLabel("What went wrong")).toHaveCount(0)

  const { token } = await connectAssistant(page, `Quiet ${RUN}`)
  expect(
    toolText(
      await callTool(baseURL!, token, "report_problem", {
        kind: "problem",
        text: "Anything.",
      }),
    ),
  ).toContain("switched off")
})
