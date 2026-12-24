import { expect, test } from "@playwright/test"

import { PICTURE_PNG, startUpstream, type Upstream } from "../fixtures/upstream"
import { callTool, initialize, toolText } from "../lib/mcp"
import {
  allowAllTools,
  connectAssistant,
  expectLevel,
  openToken,
  setToolLevel,
  showServerSettings,
  showTools,
  typeNewSecret,
} from "../lib/ui"

// run_code through the gateway: a token the owner lets run code gets the
// tool and is told how; a program calls
// the token's tools with the server's secret added by PCP, filters what they
// answer and moves a picture from one tool to another by its handle, so the
// answer holds neither; a blocked tool is an error the program catches; a
// tool that asks the owner stops the program at that call with the usual
// link, and once the owner chooses Always allow the program runs through.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const SERVER_NAME = `Code postcards ${RUN}`
const SLUG = `code-${RUN}`
const TOKEN_NAME = `Programmer ${RUN}`

let upstream: Upstream
let token: string

test.beforeAll(async () => {
  upstream = await startUpstream()
  upstream.lateTools.add("picture")
  upstream.lateTools.add("measure")
})

test.afterAll(async () => {
  await upstream?.close()
})

function callsOf(tool: string) {
  return upstream.calls.filter((call) => call.tool === tool)
}

async function run(baseURL: string, code: string) {
  return toolText(await callTool(baseURL, token, "run_destructive", { code }))
}

function returned(text: string): unknown {
  return JSON.parse(text.split("It returned:\n")[1]!)
}

test("a token made to run code gets run_code and is told how", async ({
  page,
  baseURL,
}) => {
  await page.goto("/servers/new")
  await page.getByLabel("Name").fill(SERVER_NAME)
  await page.getByLabel("Server URL").fill(upstream.mcpUrl)
  await page.getByLabel("Authentication").selectOption("header")
  await typeNewSecret(page, "Secret", {
    name: `Code key ${RUN}`,
    value: upstream.expectedToken,
  })
  await page.getByRole("button", { name: "Add server" }).click()
  await expect(page.getByText("Tools (5)")).toBeVisible()
  await showServerSettings(page)
  await page.getByLabel("Short name").fill(SLUG)
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Saved." }),
  ).toBeVisible()

  ;({ token } = await connectAssistant(page, TOKEN_NAME, { runCode: true }))
  await expect(page.getByRole("switch", { name: /^Run code/ })).toBeChecked()

  // Search the web is a switch of its own under Can also, and PCP's own
  // tools say what the token, and so its programs, can call.
  const search = page
    .getByRole("region", { name: "Can also" })
    .getByRole("switch", { name: /^Search the web/ })
  await expect(search).not.toBeChecked()
  const ownTools = page.getByRole("region", { name: "PCP's own tools" })
  await ownTools.getByText(/^Can call \d+ of 13$/).click()
  const searchRow = ownTools.getByRole("listitem", { name: "Search the web" })
  await expect(searchRow).toContainText("Can't call")
  await expect(searchRow).toContainText("Turn on Search the web")

  await search.check()
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Saved." }),
  ).toBeVisible()
  await page.reload()
  await expect(search).toBeChecked()
  await ownTools.getByText(/^Can call \d+ of 13$/).click()
  await expect(searchRow).toContainText("Can call")
  await expect(searchRow).not.toContainText("Can't call")

  // The gateway's own part about run_code, not the owner's instructions
  // for the token, whose suggested text names run_code for every token.
  const runCodePart = "This token can also run code with run_read"
  const told = await initialize(baseURL!, token)
  expect(told.tools).toContain("run_destructive")
  expect(told.instructions).toContain(runCodePart)
  // A token without the switch gets neither: lib/core/code/run.test.ts.
})

test("a program calls the token's tools and hands back only what it kept", async ({
  page,
  baseURL,
}) => {
  await allowAllTools(page, TOKEN_NAME, SLUG)
  for (const [tool, level] of [
    ["send_postcard", "ask"],
    ["echo_auth", "blocked"],
  ] as const) {
    await setToolLevel(page, SLUG, tool, level)
  }
  await page.reload()
  await showTools(page, SLUG)
  await expectLevel(page, `Access to ${SLUG}/echo_auth`, "blocked")

  const text = await run(
    baseURL!,
    `
    let sum = 0
    for (let i = 1; i <= 5; i++) {
      sum = Number(await pcp.call("${SLUG}", "add_numbers", { a: sum, b: i }))
    }
    const picture = await pcp.call("${SLUG}", "picture")
    const measured = await pcp.call("${SLUG}", "measure", { text: picture.data })
    let blocked
    try { await pcp.call("${SLUG}", "echo_auth") } catch (error) { blocked = error.message }
    console.log(picture.caption)
    return { sum, measured, type: picture.data.type, blocked }
  `,
  )

  expect(text).toContain("The program finished in")
  expect(text).toContain("8 calls")
  expect(text).toContain("It printed:\nA small dot, drawn for the test.")
  expect(returned(text)).toEqual({
    sum: 15,
    // The handle stood for the picture, as base64, in measure's arguments.
    measured: {
      length: PICTURE_PNG.toString("base64").length,
      startsWith: PICTURE_PNG.toString("base64").slice(0, 12),
    },
    type: "image/png",
    blocked: `The owner has blocked ${SLUG}/echo_auth for this token.`,
  })
  expect(text).not.toContain(PICTURE_PNG.toString("base64").slice(0, 40))

  expect(callsOf("add_numbers")).toHaveLength(5)
  expect(callsOf("echo_auth")).toHaveLength(0)
  for (const call of upstream.calls) {
    expect(call.authorization).toBe(`Bearer ${upstream.expectedToken}`)
  }
})

test("a tool that asks the owner stops the program until they allow it", async ({
  page,
  baseURL,
}) => {
  const program = `
    const sum = await pcp.call("${SLUG}", "add_numbers", { a: 2, b: 3 })
    const sent = await pcp.call("${SLUG}", "send_postcard", { to: "Grace", message: "Sum: " + sum })
    return sent
  `
  const before = callsOf("add_numbers").length

  const stopped = await run(baseURL!, program)
  expect(stopped).toContain(`stopped at ${SLUG}/send_postcard`)
  expect(stopped).toContain("Not done yet")
  const path = stopped.match(/\/permissions\/[\w-]+/)?.[0]
  expect(path, stopped).toBeTruthy()
  // The link to the owner's page is the last line, as a markdown link.
  expect(stopped.trimEnd()).toMatch(new RegExp(`\\]\\([^)]*${path!}\\)$`))
  expect(callsOf("add_numbers")).toHaveLength(before + 1)
  expect(callsOf("send_postcard")).toHaveLength(0)

  await page.goto(path!)
  await expect(page.getByText("send_postcard").first()).toBeVisible()
  await page.getByRole("button", { name: "Always allow" }).click()
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "Sent to Grace: Sum: 5",
  )
  expect(callsOf("send_postcard")).toHaveLength(1)

  // The program again: the postcard the owner's answer sent is not sent a
  // second time (the duplicate guard), and the program hears how it went.
  const again = await run(baseURL!, program)
  expect(again).toContain(`Not run again: ${SLUG}/send_postcard`)
  expect(again).toContain("The owner allowed it and it ran")
  expect(callsOf("send_postcard")).toHaveLength(1)

  // Sent again on purpose, it goes.
  const ran = await run(
    baseURL!,
    program.replace(
      'message: "Sum: " + sum })',
      'message: "Sum: " + sum }, { rerun: true, reason: "A second card." })',
    ),
  )
  expect(returned(ran)).toBe("Sent to Grace: Sum: 5")
  expect(callsOf("send_postcard")).toHaveLength(2)
})

test("a program that declares its calls asks the owner once for the run (#226)", async ({
  page,
  baseURL,
}) => {
  await openToken(page, TOKEN_NAME)
  for (const tool of ["add_numbers", "send_postcard"]) {
    await setToolLevel(page, SLUG, tool, "ask")
  }
  await page.reload()
  await showTools(page, SLUG)
  await expectLevel(page, `Access to ${SLUG}/send_postcard`, "ask")

  const code = `
    const a = Number(await pcp.call("${SLUG}", "add_numbers", { a: 1, b: 2 }))
    const b = Number(await pcp.call("${SLUG}", "add_numbers", { a, b: 3 }))
    return await pcp.call("${SLUG}", "send_postcard", { to: "Ada", message: "Sum: " + b })
  `
  const requires = [
    { server: SLUG, tool: "add_numbers", times: 2 },
    { server: SLUG, tool: "send_postcard", args: { to: "Ada" } },
  ]
  const send = async () =>
    toolText(
      await callTool(baseURL!, token, "run_destructive", { code, requires }),
    )
  const adds = callsOf("add_numbers").length
  const cards = callsOf("send_postcard").length

  // Nothing runs before the owner answers, and they answer once.
  const asked = await send()
  expect(asked).toContain("Nothing of the program ran")
  const path = asked.match(/\/permissions\/[\w-]+/)?.[0]
  expect(path, asked).toBeTruthy()
  expect(asked.trimEnd()).toMatch(new RegExp(`\\]\\([^)]*${path!}\\)$`))
  expect(callsOf("add_numbers")).toHaveLength(adds)

  await page.goto(path!)
  await expect(
    page.getByText("Allow these calls for one run of a program?"),
  ).toBeVisible()
  const entries = page.getByTestId("run-entry")
  await expect(entries).toHaveCount(2)
  await expect(
    entries.filter({ hasText: `${SLUG}/add_numbers` }),
  ).toContainText("up to 2 calls")
  const card = entries.filter({ hasText: `${SLUG}/send_postcard` })
  await expect(card).toContainText("Destructive")
  await expect(card).toContainText('"Ada"')
  await expect(
    page.getByText("pcp.call", { exact: false }).first(),
  ).toBeVisible()
  await expect(page.getByRole("button", { name: "Always allow" })).toHaveCount(
    0,
  )
  await page.getByRole("button", { name: "Allow this run" }).click()
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "The owner allowed this run",
  )
  expect(callsOf("send_postcard")).toHaveLength(cards)

  // The same program and declaration runs through on that yes, once.
  const ran = await send()
  expect(ran, ran).toContain("It returned:")
  expect(returned(ran)).toBe("Sent to Ada: Sum: 6")
  expect(callsOf("add_numbers")).toHaveLength(adds + 2)
  expect(callsOf("send_postcard")).toHaveLength(cards + 1)

  // No level was written: the tools still ask.
  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  await expectLevel(page, `Access to ${SLUG}/send_postcard`, "ask")
  await expectLevel(page, `Access to ${SLUG}/add_numbers`, "ask")
})
