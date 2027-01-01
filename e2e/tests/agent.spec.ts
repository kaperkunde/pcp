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
  // check_permission holds a pending request for OWNER_WAIT_MS (45 s).
  test.setTimeout(120_000)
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

test("the agent may leave a request to the owner at once, recommending nothing, with its reason and what it spent", async ({
  page,
  baseURL,
}) => {
  // check_permission holds a pending request for OWNER_WAIT_MS (45 s).
  test.setTimeout(120_000)
  const before = upstream.llmRequests.length
  const sent = callsOf("send_postcard")
  const asked = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Frank", message: "Hello" },
  })
  const { path, id } = permissionFrom(toolText(asked))

  await page.goto(path)
  const review = page.getByRole("region", { name: "Your AI agent's review" })
  await expect(review).toContainText("Hands it to you", { timeout: 30_000 })
  await expect(review.getByTestId("agent-deferral-reason")).toHaveText(
    "Only you know whether Frank should get a postcard.",
  )
  await expect(review).toContainText("It recommends nothing")
  await expect(review).toContainText("1 turn · 0 tool calls")
  // One turn, and it was offered the way out from the start.
  const reviewed = upstream.llmRequests
    .slice(before)
    .filter((request) =>
      JSON.stringify(request.body.messages).includes("Frank"),
    )
  expect(reviewed).toHaveLength(1)
  expect(reviewed[0]!.body.tools?.map((tool) => tool.function.name)).toContain(
    "defer_to_owner",
  )

  // The assistant never hears it, and the request waits for you.
  const checked = toolText(
    await callTool(baseURL!, token, "check_permission", { id }),
  )
  expect(checked).not.toContain("Frank should get")
  await page.getByRole("button", { name: "Not now" }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()
  expect(callsOf("send_postcard")).toBe(sent)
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

test("letting it approve from now on takes the decision it already made, with no second review", async ({
  page,
  baseURL,
}) => {
  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  const ask = page
    .getByRole("group", {
      name: `Access to ${SLUG}/send_postcard`,
      exact: true,
    })
    .getByRole("radio", { name: "Ask", exact: true })
  await ask.check()
  await expect(ask).toBeChecked()

  const asked = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Dave", message: "Hello again" },
  })
  const { path } = permissionFrom(toolText(asked))
  const before = callsOf("send_postcard")

  await page.goto(path)
  const review = page.getByRole("region", { name: "Your AI agent's review" })
  await expect(review).toContainText("Recommends approving", {
    timeout: 30_000,
  })
  const turns = upstream.llmRequests.length
  await review
    .getByRole("button", { name: "Let your agent approve it from now on" })
    .click()

  await expect(page.getByTestId("permission-outcome")).toBeVisible({
    timeout: 30_000,
  })
  await expect(review).toContainText("Approved and ran it")
  expect(callsOf("send_postcard")).toBe(before + 1)
  expect(upstream.llmRequests).toHaveLength(turns)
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

test("auto-review per tool: off at one press while it runs, as it may suggest; on again from the token's page; and in a proposal you save", async ({
  page,
  baseURL,
}) => {
  const tool = `${SLUG}/send_postcard`
  // At Ask, so the call does not wait for the review and the page sees it
  // run; back at Agent at the end.
  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  const levelOf = (label: string) =>
    page
      .getByRole("group", { name: `Access to ${tool}`, exact: true })
      .getByRole("radio", { name: label, exact: true })
  await levelOf("Ask").check()
  await expect(levelOf("Ask")).toBeChecked()

  const asked = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Erin", message: "Hello" },
  })
  const first = permissionFrom(toolText(asked))

  await page.goto(first.path)
  const review = page.getByRole("region", { name: "Your AI agent's review" })
  const disable = review.getByRole("button", {
    name: "Disable auto-review for this tool",
  })
  // There while the review runs (the fake model takes its time for Erin).
  await expect(review.getByText("Reviewing this request")).toBeVisible()
  await expect(disable).toBeVisible()

  // It suggests turning itself off; the same button does it.
  await expect(review).toContainText("Leaves it to you", { timeout: 30_000 })
  await expect(review).toContainText(
    `Your agent suggests it need not review calls of ${tool}`,
  )
  await disable.click()
  await expect(review).toContainText(`Auto-review is off for ${tool}`)
  await expect(
    review.getByRole("button", { name: "Turn auto-review back on" }),
  ).toBeVisible()
  await page.getByRole("button", { name: "Not now" }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()

  // The next call of it is left to you, with no review.
  const seen = upstream.llmRequests.length
  const again = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "send_postcard",
    arguments: { to: "Erin", message: "Again" },
  })
  const second = permissionFrom(toolText(again))
  await page.goto(second.path)
  await expect(
    page.getByRole("region", { name: "Your AI agent's review" }),
  ).toContainText(`Auto-review is off for ${tool}`)
  await expect(page.getByText("Reviewing this request")).toHaveCount(0)
  expect(upstream.llmRequests.length).toBe(seen)
  await page.getByRole("button", { name: "Not now" }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()

  // Beside the levels on the token's page, and back on from there.
  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  const box = page.getByRole("checkbox", { name: `Auto-review for ${tool}` })
  await expect(box).not.toBeChecked()
  await box.check()
  await expect(box).toBeChecked()
  await page.reload()
  await showTools(page, SLUG)
  await expect(box).toBeChecked()

  // An assistant proposes reviews in bulk: nothing changes until you save
  // them, as you left them.
  const proposed = await callTool(baseURL!, token, "propose_tool_access", {
    changes: [
      {
        server: SLUG,
        tools: ["send_postcard"],
        auto_review: false,
        instructions: "Flag postcards abroad.",
      },
    ],
  })
  expect(proposed.body.result?.isError ?? false, toolText(proposed)).toBe(false)
  expect(toolText(proposed)).toContain(`- ${tool}: auto-review off`)
  const proposal = permissionFrom(toolText(proposed))
  await page.goto(proposal.path)
  await expect(
    page.getByText("Change how your AI agent reviews tools?"),
  ).toBeVisible()
  const rules = page.getByRole("region", { name: "Your AI agent's reviews" })
  await expect(
    rules.getByRole("checkbox", { name: `Auto-review for ${tool}` }),
  ).not.toBeChecked()
  const text = rules.getByRole("textbox", { name: `Instructions for ${tool}` })
  await expect(text).toHaveValue("Flag postcards abroad.")
  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  await expect(box).toBeChecked()

  await page.goto(proposal.path)
  await text.fill("Flag postcards abroad, always.")
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "You saved these changes.",
  )

  await page.goto("/settings/agent")
  await expect(page.getByText("(auto-review off)").first()).toBeVisible()
  await expect(
    page.getByText("Flag postcards abroad, always.").first(),
  ).toBeVisible()

  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  await levelOf("Agent").check()
  await expect(levelOf("Agent")).toBeChecked()
})

test("the agent suggests always allowing a harmless tool; only your Always allow does it", async ({
  page,
  baseURL,
}) => {
  const add = (a: number) =>
    callTool(baseURL!, token, "execute_read", {
      server: SLUG,
      tool: "add_numbers",
      arguments: { a, b: 1 },
    })
  const { path } = permissionFrom(toolText(await add(77001)))

  await page.goto(path)
  const review = page.getByRole("region", { name: "Your AI agent's review" })
  await expect(review.getByTestId("agent-suggests-always")).toContainText(
    `Your agent suggests always allowing ${SLUG}/add_numbers`,
    { timeout: 30_000 },
  )
  // It changed nothing: another call still asks.
  permissionFrom(toolText(await add(77_001)))

  await page.getByRole("button", { name: "Always allow", exact: true }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()
  expect(toolText(await add(5))).not.toContain("/permissions/")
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

test("the owner chooses the model behind describe_image, which is tried with a picture", async ({
  page,
}) => {
  await page.goto("/settings#image-understanding")
  const form = page.getByRole("form", { name: "Image understanding model" })

  await form.getByRole("radio", { name: "Custom" }).check()
  await form.getByLabel("Address").fill(upstream.llmUrl)
  await form.getByLabel("Model").fill("fake-vision")
  await form
    .getByLabel("API key (optional)")
    .selectOption({ label: AGENT_SECRET })
  await form.getByRole("button", { name: "Set up" }).click()
  await expect(form).toContainText("describe_image now asks it")

  // The test sends a picture and the key, to the address typed and no other.
  const sent = upstream.llmRequests.at(-1)!
  expect(sent.authorization).toBe(`Bearer ${AGENT_KEY}`)
  expect(JSON.stringify(sent.body)).toContain('"image_url"')
  expect(JSON.stringify(sent.body)).toContain("data:image/png;base64,")

  page.once("dialog", (dialog) => void dialog.accept())
  await form.getByRole("button", { name: "Remove" }).click()
  await expect(form.getByRole("button", { name: "Set up" })).toBeVisible()
})
