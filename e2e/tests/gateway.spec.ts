import { expect, test } from "@playwright/test"

import { PICTURE_PNG, startUpstream, type Upstream } from "../fixtures/upstream"
import {
  allToolText,
  callTool,
  lastToolText,
  initialize,
  mcpRequest,
  toolText,
} from "../lib/mcp"
import {
  addSecret,
  allowAllTools,
  confirmWithPassword,
  connectAssistant,
  createToken,
  chooseLevel,
  openToken,
  setToolLevel,
  showServerSettings,
  showServerTools,
  showTools,
  startConnecting,
} from "../lib/ui"

// The whole point of PCP in one flow: a secret goes in, a server is added
// that needs it, an assistant with an API token finds and calls the
// server's tools through /mcp, and the secret reaches the upstream — and
// only the upstream.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const SECRET_NAME = `Upstream key ${RUN}`
const SERVER_NAME = `Postcards ${RUN}`
const SLUG = `postcards-${RUN}`
const TOKEN_NAME = `Assistant ${RUN}`

let upstream: Upstream
let token: string
/** The server's page, once it is added. */
let serverPath = ""

test.beforeAll(async () => {
  upstream = await startUpstream()
})

test.afterAll(async () => {
  await upstream?.close()
})

test("refuses the gateway without a token", async ({ baseURL }) => {
  const response = await mcpRequest(baseURL!, null, "tools/list")
  expect(response.status).toBe(401)
  expect(response.wwwAuthenticate).toContain("Bearer")

  const wrong = await mcpRequest(baseURL!, "pcp_not-a-token", "tools/list")
  expect(wrong.status).toBe(401)
})

test("adds a server that authenticates with a stored secret", async ({
  page,
}) => {
  await addSecret(page, { name: SECRET_NAME, value: upstream.expectedToken })

  await page.goto("/servers/new")
  await page.getByLabel("Name").fill(SERVER_NAME)
  await page.getByLabel("Server URL").fill(upstream.mcpUrl)
  await page.getByLabel("Description").fill("Sends postcards and adds numbers.")
  await page.getByLabel("Authentication").selectOption("header")
  await page.getByLabel("Secret").selectOption({ label: SECRET_NAME })
  await page.getByRole("button", { name: "Add server" }).click()

  // PCP read the tool list on the way in.
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+$/)
  serverPath = new URL(page.url()).pathname
  await expect(page.getByText("Connected")).toBeVisible()
  await expect(page.getByText("Tools (3)")).toBeVisible()

  // The short name defaults to the slugified name; set the one the tests use.
  await showServerSettings(page)
  await page.getByLabel("Short name").fill(SLUG)
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(
    page.getByRole("status").filter({ hasText: "Saved." }),
  ).toBeVisible()
})

test("a token is only made with the password", async ({ page }) => {
  // The session alone must not be enough to mint a lasting way in.
  await startConnecting(page, `Unconfirmed ${RUN}`)
  await confirmWithPassword(page, "not the password")
  await expect(page.locator("p[role=alert]")).toHaveText(/not right/)
  await expect(page.getByTestId("new-token")).toHaveCount(0)

  await page.goto("/tokens")
  await expect(
    page.getByRole("listitem").filter({ hasText: `Unconfirmed ${RUN}` }),
  ).toHaveCount(0)
})

test("issues an API token and describes the servers behind it", async ({
  page,
  baseURL,
}) => {
  token = await createToken(page, TOKEN_NAME)

  const { instructions, listed, tools } = await initialize(baseURL!, token)
  // A client lists the entries alone (#113); PCP's own tools are behind them.
  expect(listed).toEqual([
    "search",
    "execute_read",
    "execute_write",
    "execute_destructive",
  ])
  expect([...tools].sort()).toEqual(
    [
      "search",
      "list_tools",
      "execute_read",
      "execute_write",
      "execute_destructive",
      "read_image",
      "view_image",
      "convert_document",
      "edit_pdf",
      "generate_image",
      "describe_image",
      // PCP's own store, and the others by store (#90).
      "list_folder",
      "find_files",
      "get_file",
      "save_file",
      "make_folder",
      "move",
      "delete",
      "check_call",
      "make_helper_handle",
      "check_permission",
      "withdraw_request",
      "check_server",
      "read_result",
      "register_server",
      "propose_tool_access",
      "propose_tool_groups",
      // Groups of tokens, by name, and proposed.
      "list_token_groups",
      "propose_token_group",
      // A token's name, and ending it, proposed.
      "rename_token",
      "revoke_token",
      // A server's limits, read and proposed (#143).
      "get_server_limits",
      "propose_server_limits",
      // A server's sign-in, proposed (#249).
      "change_sign_in",
      // A service that runs, read and proposed.
      "get_service",
      "change_service",
      // A server's name, words and On switch, and taking it out, proposed.
      "change_server",
      "remove_server",
      "clear_sites",
      // The owner's settings, read and proposed (#264).
      "get_settings",
      "propose_settings_change",
      // PCP's version and update, the owner's secrets, a service's sign-in.
      "change_secret_scope",
      "connect_account",
      "delete_secret",
      "edit_secret",
      "get_version",
      // A push from one assistant to another.
      "create_notification",
      "notify",
      "wait_for_notification",
      // Talking with the owner on a voice call.
      "ask",
      "listen",
      "speak",
      "report_problem",
      "request_secret",
      "rotate_secret",
      "update_pcp",
    ].sort(),
  )
  expect(instructions).toContain(
    `${SLUG}: Sends postcards and adds numbers. (3 tools)`,
  )

  // Tools ask the owner first by default (permissions.spec.ts covers that);
  // this spec is about the gateway, so let the token run them.
  await allowAllTools(page, TOKEN_NAME, SLUG)
})

test("holds a wait for a notification open until another call sends it", async ({
  baseURL,
}) => {
  const made = await callTool(baseURL!, token, "create_notification", {})
  const id = toolText(made).match(/notify_[0-9a-f]{12}/)![0]

  let answered = false
  const waiting = callTool(baseURL!, token, "wait_for_notification", {
    id,
    timeout_seconds: 60,
  }).finally(() => (answered = true))

  // Sent once the wait is on its way, long before it would give up.
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  expect(answered).toBe(false)
  const sent = await callTool(baseURL!, token, "notify", {
    id,
    message: "The build is done.",
  })
  expect(toolText(sent)).toContain("the call waiting on it has the message")
  expect(toolText(await waiting)).toContain("The build is done.")
})

test("finds, describes and calls an upstream tool with the secret added by PCP", async ({
  baseURL,
}) => {
  const search = await callTool(baseURL!, token, "search", {
    query: "post a greeting card",
  })
  expect(search.body.result?.isError ?? false, toolText(search)).toBe(false)
  // Earlier runs against the same database leave identical servers behind,
  // which tie with this one; the line for this run's server is what counts.
  const line = toolText(search)
    .split("\n")
    .find((entry) => entry.startsWith(`tool ${SLUG}/send_postcard`))
  expect(line, toolText(search)).toBeTruthy()

  const scoped = await callTool(baseURL!, token, "search", {
    query: "numbers",
    server: SLUG,
  })
  expect(toolText(scoped)).toContain(`${SLUG}/add_numbers`)

  // Every tool on the server, with its level, without searching for each.
  const listed = await callTool(baseURL!, token, "list_tools", {
    server: SLUG,
  })
  expect(listed.body.result?.isError ?? false, toolText(listed)).toBe(false)
  expect(toolText(listed).split("\n")).toEqual([
    // What the server is, as its first page says.
    `${SLUG} (${SERVER_NAME}): Sends postcards and adds numbers.`,
    `${SLUG}: 3 tools, 3 allowed and 0 ask the owner first.`,
    // Each with its tier and the entry that runs it.
    expect.stringMatching(
      new RegExp(`^${SLUG}/add_numbers \\[allowed, read: execute_read\\]`),
    ),
    expect.stringMatching(new RegExp(`^${SLUG}/echo_auth \\[allowed, `)),
    expect.stringMatching(new RegExp(`^${SLUG}/send_postcard \\[allowed, `)),
  ])

  const described = await callTool(baseURL!, token, "describe", {
    server: SLUG,
    tool: "add_numbers",
  })
  const description = JSON.parse(toolText(described)) as {
    inputSchema: { properties: Record<string, unknown> }
    annotations?: { readOnlyHint?: boolean }
    tier: string
    run_with: string
  }
  expect(Object.keys(description.inputSchema.properties)).toEqual(["a", "b"])
  expect(description.annotations?.readOnlyHint).toBe(true)
  // A Read tool: execute_read runs it.
  expect(description.tier).toBe("read")
  expect(description.run_with).toBe("execute_read")

  const sum = await callTool(baseURL!, token, "execute_read", {
    server: SLUG,
    tool: "add_numbers",
    arguments: { a: 19, b: 23 },
  })
  expect(sum.body.result?.isError ?? false, toolText(sum)).toBe(false)
  expect(toolText(sum)).toBe("42")

  // The upstream saw the stored secret; a server that repeats it back hands
  // the assistant "[redacted]" in its place.
  const echoed = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "echo_auth",
    arguments: {},
  })
  expect(toolText(echoed)).not.toContain(upstream.expectedToken)
  expect(toolText(echoed)).toContain("[redacted]")
  expect(upstream.calls.at(-1)?.authorization).toBe(
    `Bearer ${upstream.expectedToken}`,
  )

  const unknown = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "no_such_tool",
    arguments: {},
  })
  expect(unknown.body.result?.isError).toBe(true)
  expect(toolText(unknown)).toContain("no tool called no_such_tool")

  // execute takes only search's call_handle. A name in its place
  // answers with the tool described, so the next call can be the right one.
  const named = await callTool(baseURL!, token, "execute_destructive", {
    call_handle: `${SLUG}/add_numbers`,
    arguments: { a: 1, b: 2 },
  })
  expect(named.body.result?.isError).toBe(true)
  expect(toolText(named)).toContain("not its name")
  const handle = /"call_handle": "(ch_[a-z0-9_]+)"/.exec(toolText(named))?.[1]
  expect(handle, toolText(named)).toBeTruthy()
  const retried = await callTool(baseURL!, token, "execute_destructive", {
    call_handle: handle,
    arguments: { a: 1, b: 2 },
  })
  expect(toolText(retried)).toBe("3")

  // Arguments that do not fit the schema never reach the server.
  const calls = upstream.calls.length
  const wrong = await callTool(baseURL!, token, "execute_destructive", {
    call_handle: handle,
    arguments: { a: "one" },
  })
  expect(wrong.body.result?.isError).toBe(true)
  expect(toolText(wrong)).toContain("nothing was run or asked")
  expect(upstream.calls.length).toBe(calls)
})

test("your tier for a tool decides which execute entry runs it", async ({
  page,
  baseURL,
}) => {
  const add = { server: SLUG, tool: "add_numbers", arguments: { a: 1, b: 2 } }
  await page.goto(serverPath)
  const tier = page.getByLabel("Tier of add_numbers")
  await expect(tier).toHaveValue("default")
  await expect(tier.locator("option:checked")).toHaveText("Default (Read)")

  await tier.selectOption("destructive")
  await expect(page.getByText("set by you")).toBeVisible()
  const refused = await callTool(baseURL!, token, "execute_read", add)
  expect(refused.body.result?.isError).toBe(true)
  expect(toolText(refused)).toContain("run it with execute_destructive")

  await page.getByLabel("Tier of add_numbers").selectOption("default")
  await expect(page.getByText("set by you")).toHaveCount(0)
  expect(toolText(await callTool(baseURL!, token, "execute_read", add))).toBe(
    "3",
  )
})

test("picks up tools the server adds later", async ({ baseURL }) => {
  // An assistant asking for a tool PCP has not seen yet makes it read the
  // server's list again, and finds it.
  upstream.lateTools.add("water_plants")
  const described = await callTool(baseURL!, token, "describe", {
    server: SLUG,
    tool: "water_plants",
  })
  expect(described.body.result?.isError ?? false, toolText(described)).toBe(
    false,
  )
  // New tools ask the owner first, whatever the token's other tools do.
  expect(JSON.parse(toolText(described))).toMatchObject({
    tool: "water_plants",
    access: "ask",
  })
})

test("keeps long answers and files for this token only", async ({
  page,
  baseURL,
}) => {
  for (const tool of ["long_text", "picture", "measure"]) {
    upstream.lateTools.add(tool)
    const described = await callTool(baseURL!, token, "describe", {
      server: SLUG,
      tool,
    })
    expect(described.body.result?.isError ?? false, toolText(described)).toBe(
      false,
    )
  }
  await allowAllTools(page, TOKEN_NAME, SLUG)

  // A long answer is kept whole and read in pieces with read_result.
  const long = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "long_text",
    arguments: { length: 150_000 },
  })
  const first = allToolText(long)
  expect(first).not.toContain("THE END")
  expect(first).toContain("PCP kept the whole answer: 150,000 characters")
  const id = /as result ([0-9a-f-]+),/.exec(first)![1]!

  const found = await callTool(baseURL!, token, "read_result", {
    id,
    find: "THE END",
  })
  expect(toolText(found)).toMatch(/\nTHE END$/)

  // A file comes back as a handle, never as its bytes, and a later call
  // that names the handle gets the file in its place.
  const picture = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "picture",
  })
  const base64 = PICTURE_PNG.toString("base64")
  expect(allToolText(picture)).not.toContain(base64.slice(0, 40))
  const answer = JSON.parse(lastToolText(picture)) as {
    data: { $result: string; type: string }
  }
  expect(answer.data.type).toBe("image/png")
  const handle = answer.data.$result
  const link = `pcp://results/${handle}`

  const measured = await callTool(baseURL!, token, "execute_destructive", {
    server: SLUG,
    tool: "measure",
    arguments: { text: { $result: handle } },
  })
  expect(JSON.parse(toolText(measured))).toEqual({
    length: base64.length,
    startsWith: base64.slice(0, 12),
  })
  expect(upstream.calls.at(-1)).toMatchObject({
    tool: "measure",
    args: { text: base64 },
  })

  // Another token can neither read the answer nor use or read the file, and
  // nothing reaches the upstream on its behalf.
  const other = await createToken(page, `Reader ${RUN}`)
  const refused = await callTool(baseURL!, other, "read_result", { id })
  expect(refused.body.result?.isError).toBe(true)
  expect(toolText(refused)).toContain("No result with that id for this token")

  const before = upstream.calls.length
  const borrowed = await callTool(baseURL!, other, "execute_destructive", {
    server: SLUG,
    tool: "measure",
    arguments: { text: { $result: handle } },
  })
  expect(borrowed.body.result?.isError).toBe(true)
  expect(toolText(borrowed)).toContain(
    "A kept result named in the arguments is not there for this token",
  )
  expect(upstream.calls.length).toBe(before)
  const notTheirs = await mcpRequest(baseURL!, other, "resources/read", {
    uri: link,
  })
  expect(notTheirs.body.result?.contents).toBeUndefined()
  expect(notTheirs.body.error?.message).toBeTruthy()
})

test("a token scoped to other servers cannot see this one", async ({
  page,
  baseURL,
}) => {
  // Another server, only so the scoped token has something to be scoped to.
  await page.goto("/servers/new")
  await page.getByLabel("Name").fill(`Other ${RUN}`)
  await page.getByLabel("Server URL").fill(`${upstream.origin}/nowhere`)
  await page.getByRole("button", { name: "Add server" }).click()
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]+$/)

  const scoped = await connectAssistant(page, `Scoped ${RUN}`, {
    servers: [`Other ${RUN}`],
  })

  const { instructions } = await initialize(baseURL!, scoped.token)
  expect(instructions).not.toContain(SLUG)

  const call = await callTool(baseURL!, scoped.token, "execute_destructive", {
    server: SLUG,
    tool: "add_numbers",
    arguments: { a: 1, b: 1 },
  })
  expect(call.body.result?.isError).toBe(true)
  expect(toolText(call)).toContain(`No server called ${SLUG}`)
})

test("a group of values decides the level of a call for a token", async ({
  page,
  baseURL,
}) => {
  // The tool asks first; the owner groups its recipients.
  await openToken(page, TOKEN_NAME)
  await setToolLevel(page, SLUG, "send_postcard", "ask")

  await page.goto(serverPath)
  await showServerTools(page)
  const row = page.locator("#tool-send_postcard")
  await row.getByRole("button", { name: "Groups by argument" }).click()
  // Every recipient counts: the one it goes to and each it is copied to.
  await row
    .getByLabel("Arguments of send_postcard to group by")
    .fill("/to\n/cc")
  await row.getByRole("button", { name: "Add a group" }).click()
  await row.getByLabel("Name of group 1").fill("Family")
  await row.getByLabel("Values to add to group 1").fill("  MOM ")
  await row.getByRole("button", { name: "Save groups" }).click()
  await expect(row.getByText("Groups saved.")).toBeVisible()
  await expect(row.getByTestId("grouping-arguments")).toHaveText(
    "by /to and /cc",
  )

  await openToken(page, TOKEN_NAME)
  await showTools(page, SLUG)
  await chooseLevel(
    page,
    `Level of ${SLUG}/send_postcard for the group Family`,
    "allowed",
  )

  const postcard = (to: string, cc?: string[]) =>
    callTool(baseURL!, token, "execute_destructive", {
      server: SLUG,
      tool: "send_postcard",
      arguments: { to, message: "Hi", ...(cc ? { cc } : {}) },
    })
  const before = upstream.calls.length

  // A member of the allowed group goes through unasked, as it was typed,
  // also with copies only to members.
  const sent = await postcard("mom")
  expect(sent.body.result?.isError ?? false, toolText(sent)).toBe(false)
  expect(upstream.calls.length).toBe(before + 1)
  const copied = await postcard("mom", ["MOM "])
  expect(copied.body.result?.isError ?? false, toolText(copied)).toBe(false)
  expect(upstream.calls.length).toBe(before + 2)

  // A copy to anyone else follows the tool's own level.
  const stranger = await postcard("mom", ["mom", "a stranger"])
  expect(toolText(stranger)).toContain("Not done yet")
  expect(upstream.calls.length).toBe(before + 2)

  // Anyone else follows the tool's own level.
  const other = await postcard("a stranger")
  expect(toolText(other)).toContain("Not done yet")
  expect(upstream.calls.length).toBe(before + 2)

  // Assistants are told only that the level depends on the arguments.
  const described = await callTool(baseURL!, token, "describe", {
    server: SLUG,
    tool: "send_postcard",
  })
  expect(toolText(described)).toContain("access_depends_on_arguments")
  expect(toolText(described)).not.toContain("Family")
})

test("one group per value lets the owner answer for each recipient", async ({
  page,
  baseURL,
}) => {
  // The groups from the test before, now asking about each value.
  await page.goto(serverPath)
  await showServerTools(page)
  const row = page.locator("#tool-send_postcard")
  await row.getByRole("button", { name: /^Groups/ }).click()
  await row
    .getByLabel(
      "Ask about each value separately (for example, each person a message goes to)",
    )
    .check()
  await row.getByRole("button", { name: "Save groups" }).click()
  await expect(row.getByText("Groups saved.")).toBeVisible()

  const postcard = (to: string, cc?: string[]) =>
    callTool(baseURL!, token, "execute_destructive", {
      server: SLUG,
      tool: "send_postcard",
      arguments: { to, message: "Hi", ...(cc ? { cc } : {}) },
    })
  const before = upstream.calls.length

  // Someone in no group asks, and the owner answers for that person alone.
  const asked = await postcard("Bob")
  expect(toolText(asked)).toContain("Not done yet")
  expect(toolText(asked)).not.toMatch(/\bbob\b/)
  const id = toolText(asked).match(/\/permissions\/([\w-]+)/)?.[1]
  expect(id).toBeTruthy()
  await page.goto(`/permissions/${id}`)
  await expect(page.getByTestId("value-decisions")).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Always allow", exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "Always allow for bob" }).click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()
  expect(upstream.calls.length).toBe(before + 1)

  // From now on that person goes through unasked; anyone else still asks.
  const again = await postcard("BOB")
  expect(again.body.result?.isError ?? false, toolText(again)).toBe(false)
  expect(upstream.calls.length).toBe(before + 2)
  expect(toolText(await postcard("carol"))).toContain("Not done yet")
  expect(upstream.calls.length).toBe(before + 2)

  // Two people no group decides are asked about together, and one answer
  // makes a group for each.
  const pair = await postcard("Dan", ["bob", "Erin"])
  expect(toolText(pair)).toContain("Not done yet")
  const pairId = toolText(pair).match(/\/permissions\/([\w-]+)/)?.[1]
  await page.goto(`/permissions/${pairId}`)
  await page
    .getByRole("button", { name: "Always allow for dan and erin" })
    .click()
  await expect(page.getByTestId("permission-outcome")).toBeVisible()
  expect(upstream.calls.length).toBe(before + 3)
  const both = await postcard("erin", ["DAN", "bob"])
  expect(both.body.result?.isError ?? false, toolText(both)).toBe(false)
  expect(upstream.calls.length).toBe(before + 4)

  // The answer made a group of its own on the server's page.
  await page.goto(serverPath)
  await showServerTools(page)
  await row.getByRole("button", { name: /^Groups/ }).click()
  await expect(row.getByTestId("per-value-mode")).toBeVisible()
  await expect(row.getByLabel("Name of group 2")).toHaveValue("bob")
})

test("revoking the token locks the gateway", async ({ page, baseURL }) => {
  await openToken(page, TOKEN_NAME)
  page.once("dialog", (dialog) => dialog.accept())
  await page.getByRole("button", { name: "Revoke access" }).click()
  await expect(page.getByText("Revoked", { exact: true })).toBeVisible()

  const response = await mcpRequest(baseURL!, token, "tools/list")
  expect(response.status).toBe(401)
})
