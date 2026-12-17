import { randomBytes } from "node:crypto"

import { expect, test } from "@playwright/test"

import { startUpstream, type Upstream } from "../fixtures/upstream"
import { callTool, toolText } from "../lib/mcp"
import {
  clickHydrated,
  createToken,
  openToken,
  permissionFrom,
  showServerSettings,
  showTools,
  typeNewSecret,
} from "../lib/ui"

// The owner's AI agent (#237): connected on Settings → AI agent to an
// OpenAI-compatible API (the fake upstream's), it reviews a waiting
// request with a Read tool the owner picked and shows its review on the
// request's page; a tool at Agent approves runs when it recommends
// approving, and waits for the owner as Ask does when it does not.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const SERVER_SECRET = `Agent server key ${RUN}`
const AGENT_SECRET = `Agent key ${RUN}`
// Random enough to read as a credential, as a real key does (#206).
const AGENT_KEY = `sk-agent-${randomBytes(12).toString("hex")}`
const SERVER_NAME = `Agent postcards ${RUN}`
const SLUG = `agent-${RUN}`
const TOKEN_NAME = `Reviewed assistant ${RUN}`

let upstream: Upstream
let token: string

test.beforeAll(async () => {
  upstream = await startUpstream()
})

test.afterAll(async () => {
  // Leave no agent behind for the specs after this one.
  await upstream?.close()
})

function callsOf(tool: string): number {
  return upstream.calls.filter((call) => call.tool === tool).length
}

test("sets up a server, a token and the agent with a Read tool to look things up", async ({
  page,
}) => {
  await page.goto("/servers/new")
  await page.getByLabel("Name").fill(SERVER_NAME)
  await page.getByLabel("Server URL").fill(upstream.mcpUrl)
  await page.getByLabel("Description").fill("Postcards for agent tests.")
  await page.getByLabel("Authentication").selectOption("header")
  await typeNewSecret(page, "Secret", {
    name: SERVER_SECRET,
    value: upstream.expectedToken,
  })
  await page.getByRole("button", { name: "Add server" }).click()
  await expect(page.getByText("Tools (3)")).toBeVisible()
  await showServerSettings(page)
  await page.getByLabel("Short name").fill(SLUG)
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Saved." }),
  ).toBeVisible()

  token = await createToken(page, TOKEN_NAME)

  // Settings lists the agent; its page connects it, trying one request.
  await page.goto("/settings")
  await page.getByRole("link", { name: /AI agent/ }).click()
  await expect(
    page.getByRole("heading", { name: "AI agent", level: 1 }),
  ).toBeVisible()
  // A run before may have left its agent: start from none.
  const remove = page.getByRole("button", { name: "Remove" })
  if (await remove.isVisible()) {
    page.once("dialog", (dialog) => void dialog.accept())
    await clickHydrated(remove)
    await expect(page.getByRole("button", { name: "Set up" })).toBeVisible()
  }
  const connection = page.getByRole("form", { name: "AI agent connection" })

  // The Anthropic preset asks for a Console API key, never a sign-in.
  await connection.getByRole("radio", { name: "Anthropic" }).check()
  await expect(connection).toContainText("Claude Console")
  await expect(connection).toContainText("claude setup-token")

  await connection.getByRole("radio", { name: "Custom" }).check()
  await connection.getByLabel("Address").fill(upstream.llmUrl)
  await connection.getByLabel("Model").fill("fake-reviewer")
  // The key is typed in beside the choice (#250), not added under Secrets.
  await typeNewSecret(page, "API key (optional)", {
    suggested: "AI agent API key",
    name: AGENT_SECRET,
    value: AGENT_KEY,
  })
  await connection.getByRole("button", { name: "Set up" }).click()
  await expect(connection).toContainText(
    "it now reviews every permission request",
  )
  expect(upstream.llmRequests.at(-1)?.authorization).toBe(`Bearer ${AGENT_KEY}`)

  // It may look things up with one Read tool; Write tools are not offered.
  const feature = page.getByRole("form", {
    name: "Review permission requests",
  })
  await feature.getByText(SLUG, { exact: true }).click()
  await expect(feature.getByLabel(`${SLUG}/send_postcard`)).toHaveCount(0)
  await feature.getByLabel(`${SLUG}/add_numbers`).check()
  await feature.getByRole("button", { name: "Save" }).click()
  await expect(feature.getByText("Saved.")).toBeVisible()
})

test("a request at Ask is reviewed for the owner, and still waits for them", async ({
  page,
  baseURL,
}) => {
  const asked = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Bob", message: "Hello" },
  })
  const { path, id } = permissionFrom(toolText(asked))
  expect(callsOf("send_postcard")).toBe(0)

  await page.goto(path)
  const review = page.getByRole("region", { name: "Your AI agent's review" })
  await expect(review).toContainText("Leaves it to you", { timeout: 30_000 })
  await expect(review).toContainText(
    "It sends a postcard to someone the request does not explain.",
  )
  await expect(review).toContainText(`Looked at: ${SLUG}/add_numbers`)
  expect(callsOf("add_numbers")).toBeGreaterThan(0)

  // The model saw the request as untrusted text, and nothing forced a tool.
  const reviewed = upstream.llmRequests.filter((request) =>
    JSON.stringify(request.body.messages).includes("Bob"),
  )
  expect(reviewed.length).toBeGreaterThan(0)
  for (const request of reviewed) {
    expect(request.body.tool_choice).toBe("auto")
  }

  // The assistant never hears the review.
  const checked = toolText(
    await callTool(baseURL!, token, "check_permission", { id }),
  )
  expect(checked).not.toContain("does not explain")

  await page.getByRole("button", { name: "Allow once" }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()
  expect(callsOf("send_postcard")).toBe(1)
})

test("the agent asks for a tool it lacks; the owner gives it on the request's page and it reviews again", async ({
  page,
  baseURL,
}) => {
  // Settings' list of tools has a search box; take add_numbers away.
  await page.goto("/settings/agent")
  const feature = page.getByRole("form", {
    name: "Review permission requests",
  })
  const search = feature.getByRole("searchbox", { name: "Search tools" })
  await search.fill("no such words here")
  await expect(feature.getByText("No tool matches")).toBeVisible()
  await expect(feature.getByLabel(`${SLUG}/add_numbers`)).toBeHidden()
  await search.fill("add_num")
  await feature.getByLabel(`${SLUG}/add_numbers`).uncheck()
  await feature.getByRole("button", { name: "Save" }).click()
  await expect(feature.getByText("Saved.")).toBeVisible()

  const asked = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Carol", message: "Hello" },
  })
  const { path } = permissionFrom(toolText(asked))
  const lookedBefore = callsOf("add_numbers")

  await page.goto(path)
  const review = page.getByRole("region", { name: "Your AI agent's review" })
  await expect(review).toContainText("It asks to use a tool", {
    timeout: 30_000,
  })
  await expect(review).toContainText("To add up the postcards first.")
  // Asking gave it nothing.
  expect(callsOf("add_numbers")).toBe(lookedBefore)

  const tools = review.getByRole("form", { name: "Your agent's tools" })
  await tools.getByLabel(`${SLUG}/add_numbers`).check()
  await tools
    .getByRole("button", { name: "Give it the ticked tools and review again" })
    .click()
  await expect(review).toContainText(`Looked at: ${SLUG}/add_numbers`, {
    timeout: 30_000,
  })
  expect(callsOf("add_numbers")).toBeGreaterThan(lookedBefore)

  await page.getByRole("button", { name: "Not now" }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()
})

test("the review comes first; its suggested instructions, edited, and Agent approves from now on are the owner's save", async ({
  page,
  baseURL,
}) => {
  const asked = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Dave", message: "Hello" },
  })
  const { path } = permissionFrom(toolText(asked))
  const before = callsOf("send_postcard")

  await page.goto(path)
  const review = page.getByRole("region", { name: "Your AI agent's review" })
  await expect(review).toContainText("Recommends approving", {
    timeout: 30_000,
  })
  // Above the request's details and the answers.
  const reviewTop = (await review.boundingBox())!.y
  const allowTop = (await page
    .getByRole("button", { name: "Allow once" })
    .boundingBox())!.y
  expect(reviewTop).toBeLessThan(allowTop)

  // What it suggests is filled in, and nothing is saved by it.
  const box = review.getByRole("textbox", {
    name: `Instructions for ${SLUG}/send_postcard`,
  })
  await expect(box).toHaveValue(
    "Approve postcards to people the conversation names.",
  )
  expect(callsOf("send_postcard")).toBe(before)
  await box.fill("Approve postcards to people the owner named.")
  await review
    .getByRole("button", { name: "Let your agent approve it from now on" })
    .click()

  // Reviewed again at Agent approves, this call is approved and runs.
  await expect(page.getByTestId("permission-outcome")).toBeVisible({
    timeout: 30_000,
  })
  expect(callsOf("send_postcard")).toBe(before + 1)
  const reviewed = upstream.llmRequests.at(-1)!
  expect(JSON.stringify(reviewed.body.messages)).toContain(
    "Approve postcards to people the owner named.",
  )

  // The token's page shows the level and the instructions as saved.
  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  await expect(
    page
      .getByRole("group", {
        name: `Access to ${SLUG}/send_postcard`,
        exact: true,
      })
      .getByRole("radio", { name: "Agent", exact: true }),
  ).toBeChecked()
  await page.getByText("Your agent's instructions").first().click()
  await expect(
    page.getByRole("textbox", {
      name: `Instructions for ${SLUG}/send_postcard`,
    }),
  ).toHaveValue("Approve postcards to people the owner named.")

  // Settings → AI agent lists them.
  await page.goto("/settings/agent")
  await expect(page.getByText(`${SLUG}/send_postcard`).first()).toBeVisible()
  await expect(
    page.getByText("Approve postcards to people the owner named.").first(),
  ).toBeVisible()
})

test("a tool at Agent approves runs when the agent recommends it, and asks the owner when not", async ({
  page,
  baseURL,
}) => {
  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  const level = page
    .getByRole("group", {
      name: `Access to ${SLUG}/send_postcard`,
      exact: true,
    })
    .getByRole("radio", { name: "Agent", exact: true })
  await level.check()
  await expect(level).toBeChecked()

  const before = callsOf("send_postcard")
  const approved = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Alice", message: "Hello" },
  })
  expect(toolText(approved)).toContain(
    "The owner's AI agent reviewed this call and allowed it",
  )
  expect(toolText(approved)).toContain("Sent to Alice")
  expect(callsOf("send_postcard")).toBe(before + 1)

  const waiting = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Mallory", message: "Hello" },
  })
  const { path } = permissionFrom(toolText(waiting))
  expect(callsOf("send_postcard")).toBe(before + 1)

  await page.goto(path)
  await expect(
    page.getByRole("region", { name: "Your AI agent's review" }),
  ).toContainText("Leaves it to you")
  await page.getByRole("button", { name: "Not now" }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()
  expect(callsOf("send_postcard")).toBe(before + 1)
})

test("removing the agent stops the reviews; Agent approves then asks", async ({
  page,
  baseURL,
}) => {
  await page.goto("/settings/agent")
  page.once("dialog", (dialog) => void dialog.accept())
  await page.getByRole("button", { name: "Remove" }).click()
  await expect(page.getByRole("button", { name: "Set up" })).toBeVisible()

  const seen = upstream.llmRequests.length
  const asked = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Alice", message: "Again" },
  })
  const { path } = permissionFrom(toolText(asked))
  await page.goto(path)
  await expect(
    page.getByRole("region", { name: "Your AI agent's review" }),
  ).toHaveCount(0)
  expect(upstream.llmRequests.length).toBe(seen)
  await page.getByRole("button", { name: "Not now" }).click()
})
