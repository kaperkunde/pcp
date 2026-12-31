import { expect, test, type Page } from "@playwright/test"

import { startUpstream, type Upstream } from "../fixtures/upstream"
import { callTool, toolText } from "../lib/mcp"
import {
  acceptNextDialog,
  chooseLevel,
  connectAssistant,
  expectLevel,
  permissionFrom,
  showServerSettings,
  showTools,
  typeNewSecret,
} from "../lib/ui"

// Assistants kept in step: a group shares one set of permissions, a change
// to it reaches every assistant in it, except where one has its own.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const SLUG = `grp-${RUN}`
const FIRST = `Group Claude ${RUN}`
const SECOND = `Group ChatGPT ${RUN}`
const GROUP = `Chats ${RUN}`
const ADD = `Access to ${SLUG}/add_numbers`

let upstream: Upstream
let first: { token: string; id: string }
let second: { token: string; id: string }
let groupPath: string

test.beforeAll(async () => {
  upstream = await startUpstream()
})

test.afterAll(async () => {
  await upstream?.close()
})

/** What a token's call of add_numbers comes to: run, asked or blocked. */
async function outcome(baseURL: string, token: string) {
  const text = toolText(
    await callTool(baseURL, token, "execute_destructive", {
      server: SLUG,
      tool: "add_numbers",
      arguments: { a: 19, b: 23 },
      rerun: true,
      reason: "The test asks each assistant again.",
    }),
  )

  // A request's link can hold any digits, so that is looked for first. A
  // blocked tool is hidden: the lookup before the call finds none.
  return text.includes("Not done yet")
    ? "asked"
    : text.includes("has no tool called")
      ? "blocked"
      : text.includes("42")
        ? "run"
        : text
}

async function openLevels(page: Page, path: string) {
  await page.goto(path)
  await showTools(page, SLUG)
}

test("a group starts from one assistant, and another joins it", async ({
  page,
  baseURL,
}) => {
  await page.goto("/servers/new")
  await page.getByLabel("Name").fill(`Group postcards ${RUN}`)
  await page.getByLabel("Server URL").fill(upstream.mcpUrl)
  await page.getByLabel("Description").fill("Postcards for group tests.")
  await page.getByLabel("Authentication").selectOption("header")
  await typeNewSecret(page, "Secret", {
    suggested: `Group postcards ${RUN} API key`,
    name: `Group key ${RUN}`,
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

  first = await connectAssistant(page, FIRST)
  await showTools(page, SLUG)
  await chooseLevel(page, ADD, "allowed")
  second = await connectAssistant(page, SECOND)

  await page.goto("/tokens")
  await page.getByRole("button", { name: "New group" }).click()
  await page.getByLabel("Name").fill(GROUP)
  await page.getByLabel("Start from").selectOption({ label: FIRST })
  await page.getByRole("button", { name: "Create group" }).click()
  await expect(
    page.getByRole("heading", { name: GROUP, level: 1 }),
  ).toBeVisible()
  groupPath = new URL(page.url()).pathname
  await showTools(page, SLUG)
  await expectLevel(page, ADD, "allowed")

  expect(await outcome(baseURL!, second.token)).toBe("asked")
  await page.getByLabel("Assistant to add").selectOption({ label: SECOND })
  acceptNextDialog(page)
  await page.getByRole("button", { name: "Add to the group" }).click()
  await expect(
    page.getByRole("button", { name: `Take ${SECOND} out` }),
  ).toBeVisible()
  expect(await outcome(baseURL!, second.token)).toBe("run")
})

test("a change to the group reaches both, except where one has its own", async ({
  page,
  baseURL,
}) => {
  await openLevels(page, groupPath)
  await chooseLevel(page, ADD, "blocked")
  expect(await outcome(baseURL!, first.token)).toBe("blocked")
  expect(await outcome(baseURL!, second.token)).toBe("blocked")

  // The second keeps an ask and an option of its own.
  await openLevels(page, `/tokens/${second.id}`)
  await expect(page.getByText("from its group").first()).toBeVisible()
  await chooseLevel(page, ADD, "ask")
  await expect(page.getByText("Its own (its group: Blocked)")).toBeVisible()
  await page.getByRole("switch", { name: /^Run code/ }).check()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText("Its own: On")).toBeVisible()

  await openLevels(page, groupPath)
  await chooseLevel(page, ADD, "allowed")
  expect(await outcome(baseURL!, first.token)).toBe("run")
  expect(await outcome(baseURL!, second.token)).toBe("asked")

  // Back to the group's, the option too.
  await openLevels(page, `/tokens/${second.id}`)
  await page
    .getByRole("button", { name: `Use the group's level for ${SLUG}/add` })
    .click()
  await expectLevel(page, ADD, "allowed")
  await page
    .getByRole("button", { name: "Use the group's for Run code" })
    .click()
  await expect(page.getByText("Its own: On")).toBeHidden()
  await expect(
    page.getByRole("switch", { name: /^Run code/ }),
  ).not.toBeChecked()
  expect(await outcome(baseURL!, second.token)).toBe("run")

  // Its own level, shared with the group, is every assistant's in it.
  await chooseLevel(page, ADD, "blocked")
  await page
    .getByRole("button", { name: `Share the level for ${SLUG}/add_numbers` })
    .click()
  await expect(page.getByText("from its group").first()).toBeVisible()
  await expectLevel(page, ADD, "blocked")
  expect(await outcome(baseURL!, first.token)).toBe("blocked")
})

test("a site is shared with the group only with a level of its own", async ({
  page,
}) => {
  await page.goto(groupPath)
  await page.getByRole("switch", { name: /^Read web pages/ }).check()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Saved." }),
  ).toBeVisible()

  await page.goto(`/tokens/${second.id}/advanced`)
  await page.getByLabel("Add a site").fill("met.example.com")
  await page.getByLabel("Level", { exact: true }).selectOption("default")
  await page.getByRole("button", { name: "Add site" }).click()
  const row = page.getByRole("listitem", { name: "met.example.com" })
  const share = row.getByRole("button", { name: /^Share the level/ })
  await expect(row.getByText("Its own")).toBeVisible()
  await expect(share).toHaveCount(0)

  await chooseLevel(page, "Web fetch met.example.com", "allowed")
  await share.click()
  await expect(row.getByText("from its group")).toBeVisible()
})

test("the group keeps memories and skills its assistants write, which the owner gives away", async ({
  page,
  baseURL,
}) => {
  const memory = `/memories/@group/plan-${RUN}.md`
  const skill = `plan-${RUN}`
  const run = async (token: string, args: Record<string, unknown>) =>
    toolText(await callTool(baseURL!, token, "memory", args))

  await page.goto(groupPath)
  await page.getByRole("switch", { name: /^Keep memories/ }).check()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Saved." }),
  ).toBeVisible()

  // One writes, the other changes it: nobody is asked.
  expect(
    await run(first.token, {
      command: "create",
      path: memory,
      file_text: "Post the cards on Monday.",
    }),
  ).toContain(`Saved ${memory}`)
  expect(
    await run(second.token, {
      command: "str_replace",
      path: memory,
      old_str: "Monday",
      new_str: "Tuesday",
    }),
  ).toContain(`Saved ${memory}`)
  expect(
    await run(first.token, {
      command: "create",
      path: `/skills/@group/${skill}/SKILL.md`,
      file_text: `---\nname: ${skill}\ndescription: Plan the cards.\n---\n\n1. Count them.\n`,
    }),
  ).toContain("your group's skill")

  await page.goto("/memories")
  const row = page.getByTestId("memory").filter({ hasText: memory })
  await expect(row).toContainText(`Group ${GROUP}`)
  await expect(row).toContainText("Post the cards on Tuesday.")

  await page.goto("/skills")
  await page.getByRole("link", { name: new RegExp(skill) }).click()
  await expect(page.getByText(`kept by the group ${GROUP}`)).toBeVisible()
  await page.getByLabel("Who the skill is for").selectOption({
    label: `Only ${SECOND}`,
  })
  acceptNextDialog(page)
  await page.getByRole("button", { name: "Give access" }).click()
  await expect(page.getByText(`${SECOND}'s own`)).toBeVisible()
  expect(
    await run(first.token, { command: "view", path: "/skills" }),
  ).not.toContain(skill)
  expect(
    await run(second.token, { command: "view", path: "/skills/mine" }),
  ).toContain(skill)
})

test("deleting the group changes nothing for its assistants", async ({
  page,
  baseURL,
}) => {
  await page.goto(groupPath)
  acceptNextDialog(page)
  await page.getByRole("button", { name: "Delete group" }).click()
  await expect(page).toHaveURL(/\/tokens$/)
  await expect(page.getByText(GROUP)).toHaveCount(0)
  expect(await outcome(baseURL!, first.token)).toBe("blocked")

  await openLevels(page, `/tokens/${second.id}`)
  await expectLevel(page, ADD, "blocked")
  await expect(page.getByText("from its group")).toHaveCount(0)
})

test("an assistant proposes a group; the owner sees what each gains and loses, and applies it", async ({
  page,
  baseURL,
}) => {
  const group = `Proposed ${RUN}`
  await openLevels(page, `/tokens/${first.id}`)
  await chooseLevel(page, ADD, "allowed")

  const proposed = toolText(
    await callTool(baseURL!, second.token, "propose_token_group", {
      group,
      create_from: FIRST,
      add: [SECOND],
      note: "Both answer the same mail.",
    }),
  )
  expect(proposed).toContain("Not done yet")
  expect(proposed).not.toContain("add_numbers")
  expect(await outcome(baseURL!, second.token)).toBe("blocked")

  await page.goto(permissionFrom(proposed).path)
  await expect(
    page.getByRole("heading", { name: `Make the group "${group}"?` }),
  ).toBeVisible()
  const joins = page.getByRole("region", { name: SECOND })
  await expect(joins.getByRole("list", { name: "Gains" })).toContainText(
    "Blocked → Allowed: add_numbers",
  )
  await page.getByRole("button", { name: "Apply to the group" }).click()
  await expect(page.getByTestId("permission-outcome")).toContainText(
    `the group "${group}" is made`,
  )
  expect(await outcome(baseURL!, second.token)).toBe("run")
  expect(
    toolText(await callTool(baseURL!, second.token, "list_token_groups", {})),
  ).toContain(group)
})
