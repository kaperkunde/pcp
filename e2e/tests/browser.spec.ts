import { expect, test } from "@playwright/test"

import { startUpstream, type Upstream } from "../fixtures/upstream"
import { callTool, initialize, toolText, type McpResponse } from "../lib/mcp"
import {
  allClear,
  allowAllTools,
  answerEverythingWaiting,
  clickHydrated,
  createToken,
  openTokenAdvanced,
  setPrivateAddresses,
} from "../lib/ui"

// The browser: the owner adds it, a token that reaches every server gets
// its tools and is told how it works; the first page at a site asks the
// owner; the assistant reads and acts on the page by refs; a link to
// another site stops; the sign-ins outlast the browser and are forgotten
// on request; the owner's sites for the persistent profile open in it, and
// it is kept and forgotten, and the time zone and language set; the tabs view settles a hand-over on its tab, takes the old
// links there and closes a tab nobody needs; a secret for the browser is
// asked for with its login name and a password PCP makes, and its sites
// changed on request. The fake upstream is on
// 127.0.0.1, so the token is allowed private addresses first. The owner's
// input in the live view and Cloudflare checks are covered by
// lib/core/browser's unit tests.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const TOKEN_NAME = `Browser user ${RUN}`

let upstream: Upstream
let token: string
let tokenId: string

test.beforeAll(async () => {
  upstream = await startUpstream()
})

test.afterAll(async () => {
  await upstream?.close()
})

function browse(
  baseURL: string,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<McpResponse> {
  return callTool(baseURL, token, "execute_destructive", {
    server: "browser",
    tool,
    arguments: args,
  })
}

/** The tab an answer is about ("Tab abc: title"). */
function tabOf(text: string): string {
  const id = text.match(/^Tab (\S+):/m)?.[1]
  expect(id, text).toBeTruthy()
  return id!
}

function refOf(text: string, pattern: RegExp): string {
  const line = text.split("\n").find((candidate) => pattern.test(candidate))
  const ref = line?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1]
  expect(ref, text).toBeTruthy()
  return ref!
}

test("the owner adds the browser, and a token that reaches it gets its tools and is told how", async ({
  page,
  baseURL,
}) => {
  const nav = page.getByRole("navigation", { name: "Main" })
  const browserItem = nav.getByRole("link", { name: "Browser" })

  await page.goto("/browser")
  // Not added yet: no item of its own, and the page sits under Servers.
  await expect(browserItem).toHaveCount(0)
  await expect(nav.getByRole("link", { name: "Servers" })).toHaveAttribute(
    "aria-current",
    "page",
  )
  await page.getByRole("button", { name: "Add the browser" }).click()
  await expect(
    page.getByRole("heading", { name: "For assistants" }),
  ).toBeVisible()
  await expect(page.getByText(/Found at/)).toBeVisible()

  // Added: the sidebar lists it right below Files, and its page is it.
  await expect(browserItem).toHaveAttribute("aria-current", "page")
  await expect(
    nav
      .getByRole("link", { name: "Files" })
      .locator("xpath=following-sibling::a[1]"),
  ).toHaveText("Browser")

  await page.goto("/servers")
  await expect(browserItem).not.toHaveAttribute("aria-current", "page")
  await expect(
    page
      .getByRole("main")
      .getByRole("link", { name: /Browser/ })
      .first(),
  ).toBeVisible()

  token = await createToken(page, TOKEN_NAME)
  tokenId = page.url().split("/").pop()!

  const { instructions } = await initialize(baseURL!, token)
  expect(instructions).toContain("browser/hand_over")
  expect(instructions).toContain("browser/upload_file")

  await allowAllTools(page, TOKEN_NAME, "browser")
  // The browser follows the token's web fetch sites, on its Advanced page;
  // the fake site is on loopback.
  await openTokenAdvanced(page, tokenId)
  await expect(
    page.getByRole("heading", { name: "Browser sites" }),
  ).toBeVisible()
  await setPrivateAddresses(page, true)
})

test("the first page at a site asks the owner, and the assistant then reads and acts on it", async ({
  page,
  baseURL,
}) => {
  const host = new URL(upstream.browserUrl).host
  // Every tool but tabs' open and list names its tab, and is refused
  // without one: its schema requires it, so nothing runs.
  const unnamed = await browse(baseURL!, "snapshot")
  expect(toolText(unnamed)).toContain(
    '"tab" is missing; the inputSchema requires it',
  )

  const asked = await browse(baseURL!, "tabs", {
    action: "open",
    url: `${upstream.browserUrl}/form`,
  })
  expect(toolText(asked)).toContain("Not done yet")
  const id = toolText(asked).match(/\/permissions\/([\w-]+)/)?.[1]
  expect(id).toBeTruthy()

  await page.goto(`/permissions/${id}`)
  await expect(page.getByText(`Open ${host} in the browser?`)).toBeVisible()
  await expect(page.getByText(/keeps your sign-ins/)).toBeVisible()
  await page.getByRole("button", { name: "Always allow this site" }).click()
  // The answer starts Chromium for the first time in the run: a few seconds
  // when its files are cached, more than ten on a machine that just started.
  await expect(page.getByTestId("permission-outcome")).toContainText(
    'textbox "Name"',
    { timeout: 30_000 },
  )

  // The answer the owner allowed names the new tab first.
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "Opened a new tab:",
  )
  const tab = (await page
    .getByTestId("permission-outcome")
    .textContent())!.match(/Opened a new tab: ([^\s.]+)[ .]/)![1]!

  const opened = await browse(baseURL!, "snapshot", { tab })
  const text = toolText(opened)
  expect(tabOf(text)).toBe(tab)
  await browse(baseURL!, "type", {
    tab,
    ref: refOf(text, /textbox "Name"/),
    text: "Ada",
  })
  // By role and name, as a program without refs would.
  const clicked = await browse(baseURL!, "click", {
    tab,
    target: { role: "button", name: "Say hello" },
  })
  expect(toolText(clicked)).toContain("Hello, Ada")

  // find answers elements as JSON.
  const found = JSON.parse(
    toolText(await browse(baseURL!, "find", { tab, text: "Hello" })),
  ) as { matches: Array<{ role: string; name?: string }> }
  expect(found.matches).toContainEqual(
    expect.objectContaining({ role: "heading", name: "Hello, Ada" }),
  )

  // A link to another site stops there, and the site is the token's to decide.
  const followed = await browse(baseURL!, "click", {
    tab,
    ref: refOf(toolText(clicked), /link "Elsewhere"/),
  })
  const other = `localhost:${new URL(upstream.browserUrl).port}`
  expect(toolText(followed)).toContain(`The page tried to open ${other}`)
  expect(upstream.pageHits).toEqual([])

  await openTokenAdvanced(page, tokenId)
  await expect(
    page.getByRole("listitem", { name: other, exact: true }),
  ).toBeVisible()
})

test("the sign-ins outlast the browser, and are gone once forgotten", async ({
  page,
  baseURL,
}) => {
  await page.goto("/browser")
  await expect(page.getByTestId("browser-profile")).toContainText("Kept for")
  await page.getByRole("button", { name: "Close the browser" }).click()
  await expect(page.getByText(/Not running/)).toBeVisible()

  const again = await browse(baseURL!, "tabs", {
    action: "open",
    url: `${upstream.browserUrl}/cookie`,
  })
  // The cookie the form set before the browser closed.
  expect(toolText(again)).toMatch(/Cookie: .*seen=yes/)

  page.once("dialog", (dialog) => void dialog.accept())
  await page.reload()
  await page.getByRole("button", { name: "Forget all sites" }).click()
  await expect(page.getByTestId("browser-profile")).toContainText(
    "Nothing kept yet.",
  )

  const forgotten = await browse(baseURL!, "tabs", {
    action: "open",
    url: `${upstream.browserUrl}/cookie`,
  })
  expect(toolText(forgotten)).toContain("Cookie: none")

  // A sign-in made elsewhere, imported by the owner: previewed, then kept.
  await page.reload()
  await page.getByText("Import a sign-in").click()
  await page
    .getByLabel("Cookie export", { exact: true })
    .fill(
      `.example.com\tTRUE\t/\tTRUE\t${Math.floor(Date.now() / 1000) + 86_400}\tsid\tabc\n127.0.0.1\tFALSE\t/\tFALSE\t0\tlocal\t1`,
    )
  await page.getByRole("button", { name: "Preview" }).click()
  const preview = page.getByTestId("browser-import-preview")
  await expect(preview).toContainText("a cookies.txt file: 1 cookie")
  await expect(preview).toContainText("example.com")
  await expect(preview).toContainText(
    "Left out: 1 for an IP address rather than a site's name.",
  )
  await page.getByRole("button", { name: "Import", exact: true }).click()
  await expect(page.getByText("Imported 1 cookie for 1 site.")).toBeVisible()
  await expect(page.getByTestId("browser-profile")).toContainText(
    "Kept for 1 site (1 cookie)",
  )
})

test("the persistent profile: the owner's sites open in it, kept when the browser closes and forgotten on request; the time zone and language set", async ({
  page,
  baseURL,
}) => {
  await page.goto("/browser")
  test.skip(
    await page.getByText("This machine has no folder in memory").isVisible(),
    "no folder in memory on this machine",
  )
  const sites = page.getByRole("list", { name: "Persistent profile sites" })

  await page.getByRole("button", { name: "Add Google sign-in" }).click()
  await expect(sites).toContainText("google.com and its subdomains")
  await expect(sites).toContainText("youtube.com and its subdomains")

  await page.getByLabel("Add a site").fill("127.0.0.1")
  await page.getByRole("button", { name: "Add", exact: true }).click()
  await expect(sites).toContainText("127.0.0.1")

  // An assistant's page at one of them opens in the persistent profile.
  const opened = await browse(baseURL!, "tabs", {
    action: "open",
    url: `${upstream.browserUrl}/cookie`,
  })
  expect(toolText(opened)).toContain(
    "Opened a new tab in the browser's persistent profile",
  )

  // Closed from here, with your key: it is kept.
  await page.reload()
  await page.getByRole("button", { name: "Close the browser" }).click()
  await expect(page.getByText(/Not running/)).toBeVisible()
  await expect(page.getByTestId("browser-persistent-saved")).toContainText(
    "Kept:",
  )

  page.once("dialog", (dialog) => void dialog.accept())
  await page.getByRole("button", { name: "Forget it" }).click()
  await expect(page.getByTestId("browser-persistent-saved")).toContainText(
    "Nothing kept yet.",
  )

  await page.getByRole("button", { name: "Remove 127.0.0.1" }).click()
  await expect(sites).not.toContainText("127.0.0.1")
  await expect(sites).toContainText("google.com and its subdomains")

  // The browser's time zone and language, then back to the machine's.
  const region = page.getByRole("region", { name: "Time zone and language" })
  await region.getByRole("textbox", { name: "Time zone" }).fill("Mars/Olympus")
  await region.getByRole("button", { name: "Save", exact: true }).click()
  await expect(page.getByText(/not a time zone PCP knows/)).toBeVisible()
  await page
    .getByRole("textbox", { name: "Time zone" })
    .fill("Europe/Amsterdam")
  await region.getByRole("textbox", { name: "Language" }).fill("nl-NL")
  await region.getByRole("button", { name: "Save", exact: true }).click()
  await expect(
    page.getByText(/Saved\. The browser starts with it/),
  ).toBeVisible()
  await page.reload()
  await expect(region.getByRole("textbox", { name: "Time zone" })).toHaveValue(
    "Europe/Amsterdam",
  )
  await region.getByRole("textbox", { name: "Time zone" }).fill("")
  await region.getByRole("textbox", { name: "Language" }).fill("")
  await region.getByRole("button", { name: "Save", exact: true }).click()
  await expect(
    page.getByText(/Saved\. The browser starts with it/),
  ).toBeVisible()
})

test("the tabs view: a hand-over answered on its tab, old links led there, a stale tab closed", async ({
  page,
  baseURL,
}) => {
  // What earlier projects left waiting, out of the way: this hand-over is
  // then the last thing waiting.
  await answerEverythingWaiting(page)
  const opened = toolText(
    await browse(baseURL!, "tabs", {
      action: "open",
      url: `${upstream.browserUrl}/form`,
    }),
  )
  const tab =
    opened.match(/Opened a new tab: ([^\s.]+)[ .]/)?.[1] ?? tabOf(opened)
  const row = page.locator(`[data-tab-id="${tab}"]`)
  const inView = new RegExp(`/browser\\?tab=${tab}$`)

  // The assistant hands the tab over; its link leads to the tab itself.
  const asked = toolText(
    await browse(baseURL!, "hand_over", {
      tab,
      message: "Please sign in for me.",
    }),
  )
  expect(asked).toContain("Not done yet")
  const id = asked.match(/\/permissions\/([\w-]+)/)?.[1]
  expect(id, asked).toBeTruthy()

  await page.goto(`/permissions/${id}`)
  await expect(page).toHaveURL(inView)
  const waiting = row.getByRole("group", { name: "Waiting for you" })
  await expect(waiting).toContainText("Waiting for you: Please sign in for me.")
  await expect(row.getByTestId("tab-state")).toHaveText("With you")
  await expect(row).toHaveAttribute("aria-current", "true")
  await expect(page.getByTestId("browser-frame")).toBeVisible()

  // Done, on the tab: it goes back to the assistant, and nothing waits on it.
  await clickHydrated(waiting.getByRole("button", { name: "Done" }))
  await expect(
    page.getByRole("region", { name: "Your last answer" }),
  ).toContainText("An assistant needs you in the browser")
  await expect(allClear(page)).toBeVisible()
  await expect(page).toHaveURL(inView)
  await expect(waiting).toHaveCount(0)
  await expect(row.getByTestId("tab-state")).toHaveText("Idle")
  expect(
    toolText(await callTool(baseURL!, token, "check_permission", { id })),
  ).toContain(`The owner is done in tab ${tab}`)

  // The old links: a tab's own page leads into the view; an answered
  // hand-over's page says how it ended.
  await page.goto(`/browser/tabs/${tab}`)
  await expect(page).toHaveURL(inView)
  await page.goto(`/permissions/${id}`)
  await expect(page).toHaveURL(new RegExp(`/permissions/${id}$`))
  await expect(page.getByText("You allowed this and it ran.")).toBeVisible()

  // A tab nobody needs any more is closed from the list.
  await page.goto("/browser")
  await row.getByRole("button", { name: /^Close / }).click()
  await expect(row).toHaveCount(0)
  expect(toolText(await browse(baseURL!, "snapshot", { tab }))).toContain(
    `There is no tab ${tab}`,
  )

  // A tab that is gone says so where its link leads.
  await page.goto(`/browser?tab=${tab}`)
  await expect(
    page.getByRole("region", { name: "Live tab" }).getByRole("alert"),
  ).toContainText("This tab is closed")
})

test("a hand-over's Review opens at once while the sign-ins are slow to save", async ({
  page,
  baseURL,
}) => {
  await answerEverythingWaiting(page)
  const opened = toolText(
    await browse(baseURL!, "tabs", {
      action: "open",
      url: `${upstream.browserUrl}/busy`,
    }),
  )
  const tab =
    opened.match(/Opened a new tab: ([^\s.]+)[ .]/)?.[1] ?? tabOf(opened)
  await page.goto("/home")

  // Reading the sign-ins out of Chromium waits for this page's database, for
  // twenty seconds.
  await browse(baseURL!, "click", {
    tab,
    target: { role: "button", name: "Upgrade the database" },
  })
  await browse(baseURL!, "hand_over", { tab, message: "Please look at this." })
  await page.reload()

  await page.getByRole("link", { name: "Review", exact: true }).click()
  // The request with its answers, long before the save is done.
  const waiting = page
    .locator(`[data-tab-id="${tab}"]`)
    .getByRole("group", { name: "Waiting for you" })
  await expect(waiting).toContainText("Please look at this.", {
    timeout: 6_000,
  })
  await expect(waiting.getByRole("button", { name: "Done" })).toBeEnabled()
  await expect(page.getByText("Saving the newest sign-ins…")).toBeVisible()

  // Once it is, the sign-ins are saved and the page says so by itself.
  await expect(page.getByText("Saving the newest sign-ins…")).toHaveCount(0, {
    timeout: 40_000,
  })
  await expect(page.getByTestId("browser-profile")).toContainText("Kept for")
  await clickHydrated(waiting.getByRole("button", { name: "Done" }))
  await expect(waiting).toHaveCount(0)
})

test("the live view: Done on a hand-over's tab answers its request", async ({
  page,
  baseURL,
}) => {
  await answerEverythingWaiting(page)
  const opened = toolText(
    await browse(baseURL!, "tabs", {
      action: "open",
      url: `${upstream.browserUrl}/form`,
    }),
  )
  const tab =
    opened.match(/Opened a new tab: ([^\s.]+)[ .]/)?.[1] ?? tabOf(opened)
  const asked = toolText(
    await browse(baseURL!, "hand_over", { tab, message: "Add the photos." }),
  )
  const id = asked.match(/\/permissions\/([\w-]+)/)?.[1]
  expect(id, asked).toBeTruthy()

  await page.goto(`/browser?tab=${tab}`)
  const live = page.getByRole("region", { name: "Live tab" })
  const done = live.getByTestId("browser-handover-done")
  await expect(done).toBeVisible({ timeout: 20_000 })
  await expect(live.getByRole("button", { name: "Take over" })).toHaveCount(0)
  await clickHydrated(done)
  await expect(page.locator(`[data-tab-id="${tab}"]`)).toBeVisible()
  await expect
    .poll(async () =>
      toolText(await callTool(baseURL!, token, "check_permission", { id })),
    )
    .toContain(`The owner is done in tab ${tab}`)
})

test("the live view: Take over and Hand back switch back and forth without a reload", async ({
  page,
  baseURL,
}) => {
  const opened = toolText(
    await browse(baseURL!, "tabs", {
      action: "open",
      url: `${upstream.browserUrl}/form`,
    }),
  )
  const tab =
    opened.match(/Opened a new tab: ([^\s.]+)[ .]/)?.[1] ?? tabOf(opened)

  // The page's own refresh is slow (a busy page makes the tab list slow to
  // draw): the buttons must not wait for it.
  await page.route(/\/browser\?.*_rsc=/, async (route) => {
    if (route.request().method() !== "GET") return route.continue()
    await new Promise((resolve) => setTimeout(resolve, 15_000))
    await route.continue().catch(() => {})
  })
  await page.goto(`/browser?tab=${tab}`)
  const live = page.getByRole("region", { name: "Live tab" })
  await expect(page.getByTestId("browser-frame")).toBeVisible()

  // Each switch leaves the button enabled and offering the opposite action.
  for (let round = 0; round < 2; round += 1) {
    const takeOver = live.getByRole("button", { name: "Take over" })
    await expect(takeOver).toBeEnabled()
    await clickHydrated(takeOver)

    const handBack = live.getByRole("button", { name: "Hand back" })
    await expect(handBack).toBeVisible()
    await expect(handBack).toBeEnabled({ timeout: 4_000 })
    await clickHydrated(handBack)
  }

  await expect(live.getByRole("button", { name: "Take over" })).toBeEnabled({
    timeout: 4_000,
  })
  await expect(live.getByRole("button", { name: /^Close/ })).toBeEnabled()
})

test("the live view: a finger on the picture scrolls the site, not PCP's page; a tap clicks and a held finger drags", async ({
  page,
  baseURL,
  browser,
}) => {
  const opened = toolText(
    await browse(baseURL!, "tabs", {
      action: "open",
      url: `${upstream.browserUrl}/form`,
    }),
  )
  const tab =
    opened.match(/Opened a new tab: ([^\s.]+)[ .]/)?.[1] ?? tabOf(opened)
  const context = await browser.newContext({
    baseURL,
    storageState: await page.context().storageState(),
    viewport: { width: 390, height: 664 },
    hasTouch: true,
    isMobile: true,
  })

  try {
    const phone = await context.newPage()
    const sent: Array<{ type: string; dy?: number; buttons?: number }> = []
    phone.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/input")) {
        sent.push(...request.postDataJSON().events)
      }
    })
    await phone.goto(`/browser?tab=${tab}`)
    const live = phone.getByRole("region", { name: "Live tab" })
    const frame = phone.getByTestId("browser-frame")
    await expect(frame).not.toHaveAttribute("data-frames", "0")
    await clickHydrated(live.getByRole("button", { name: "Take over" }))
    await expect(live.getByRole("button", { name: "Hand back" })).toBeVisible()

    // Room for PCP's page to scroll both ways, the picture in its middle.
    await phone.evaluate(() => {
      document.body.style.paddingBottom = "1500px"
    })
    await frame.evaluate((element) =>
      element.scrollIntoView({ block: "center" }),
    )
    const scrolled = () => phone.evaluate(() => window.scrollY)
    const before = await scrolled()
    const box = (await frame.boundingBox())!
    const x = box.x + box.width / 2
    const top = box.y + box.height / 2
    const cdp = await context.newCDPSession(phone)
    const finger = (
      type: "touchStart" | "touchMove" | "touchEnd",
      y?: number,
    ) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: y === undefined ? [] : [{ x, y }],
      })
    const swipe = async () => {
      for (let step = 1; step <= 8; step += 1) {
        await finger("touchMove", top - step * 10)
      }
      await finger("touchEnd")
    }

    // All of the swipe arrives: 80 px on the phone, at the picture's scale.
    await finger("touchStart", top)
    await swipe()
    await expect
      .poll(() =>
        sent.reduce(
          (sum, event) => sum + (event.type === "wheel" ? event.dy! : 0),
          0,
        ),
      )
      .toBeCloseTo((80 * 1280) / box.width, 0)
    expect(sent.filter((event) => event.type !== "wheel")).toEqual([])
    expect(await scrolled()).toBe(before)

    sent.length = 0
    await finger("touchStart", top)
    await finger("touchEnd")
    await expect
      .poll(() => sent.map((event) => event.type))
      .toEqual(["move", "down", "up"])

    // Held still first, the finger is a mouse with its button down.
    sent.length = 0
    await finger("touchStart", top)
    await expect
      .poll(() => sent.map((event) => event.type))
      .toEqual(["move", "down"])
    await swipe()
    await expect.poll(() => sent.at(-1)?.type).toBe("up")
    const moves = sent.slice(2, -1)
    expect(moves.length).toBeGreaterThan(0)
    expect(
      moves.every((event) => event.type === "move" && event.buttons === 1),
    ).toBe(true)
    expect(await scrolled()).toBe(before)
  } finally {
    await context.close()
  }
})

test("the live view: full screen fits the picture to the screen, keeps overlay buttons, and Escape leaves", async ({
  page,
  baseURL,
}) => {
  const opened = toolText(
    await browse(baseURL!, "tabs", {
      action: "open",
      url: `${upstream.browserUrl}/form`,
    }),
  )
  const tab =
    opened.match(/Opened a new tab: ([^\s.]+)[ .]/)?.[1] ?? tabOf(opened)

  await page.goto(`/browser?tab=${tab}`)
  const live = page.getByRole("region", { name: "Live tab" })
  const stage = page.getByTestId("browser-stage")
  const frame = page.getByTestId("browser-frame")
  await expect(frame).toBeVisible()
  await clickHydrated(live.getByRole("button", { name: "Take over" }))
  await expect(live.getByRole("button", { name: "Hand back" })).toBeVisible()

  await page.setViewportSize({ width: 700, height: 600 })
  await clickHydrated(page.getByTestId("browser-fullscreen-button"))
  await expect(stage).toHaveAttribute("data-full", "true")

  // The picture is as large as the screen allows, with its proportions. The
  // screen is measured just after data-full turns true, and again as the
  // browser goes full screen, so the size settles a moment later.
  await expect(async () => {
    const box = (await frame.boundingBox())!
    expect(box.width).toBeLessThanOrEqual(700)
    expect(box.height).toBeLessThanOrEqual(600)
    expect(Math.abs(box.width / box.height - 1.6)).toBeLessThan(0.02)
    expect(box.width).toBeGreaterThan(650)
  }).toPass({ timeout: 5_000 })

  for (const id of ["keyboard", "paste", "leave"]) {
    await expect(page.getByTestId(`browser-fullscreen-${id}`)).toBeVisible()
  }

  // Escape always gets out.
  await frame.focus()
  await page.keyboard.press("Escape")
  await expect(stage).toHaveAttribute("data-full", "false")

  // And so does the button.
  await clickHydrated(page.getByTestId("browser-fullscreen-button"))
  await expect(stage).toHaveAttribute("data-full", "true")
  await page.getByTestId("browser-fullscreen-leave").click()
  await expect(stage).toHaveAttribute("data-full", "false")
})

test("the live view: a stream that dropped for a while comes back, and the buttons with it", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120_000)
  const opened = toolText(
    await browse(baseURL!, "tabs", {
      action: "open",
      url: `${upstream.browserUrl}/form`,
    }),
  )
  const tab =
    opened.match(/Opened a new tab: ([^\s.]+)[ .]/)?.[1] ?? tabOf(opened)

  // The first connections fail (an address that answers 404), enough to
  // use up the quick retries.
  await page.addInitScript(() => {
    const Real = window.EventSource
    let refused = 0
    const w = window as unknown as { __refused: () => number }
    w.__refused = () => refused
    window.EventSource = class extends Real {
      constructor(url: string | URL, init?: EventSourceInit) {
        if (refused < 7) {
          refused += 1
          super("/api/browser/tabs/none/stream", init)
        } else {
          super(url, init)
        }
      }
    } as typeof EventSource
  })
  await page.goto(`/browser?tab=${tab}`)
  const live = page.getByRole("region", { name: "Live tab" })

  // It is not shown as closed for good: once the stream is back, so are
  // the buttons.
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (window as unknown as { __refused: () => number }).__refused(),
        ),
      { timeout: 90_000 },
    )
    .toBe(7)
  await expect(live.getByText("Connection lost")).toHaveCount(0, {
    timeout: 60_000,
  })
  await expect(live.getByText("This tab is closed")).toHaveCount(0)
  const takeOver = live.getByRole("button", { name: "Take over" })
  await expect(takeOver).toBeEnabled()
  await clickHydrated(takeOver)
  await expect(live.getByRole("button", { name: "Hand back" })).toBeEnabled({
    timeout: 4_000,
  })
})

test("a secret for the browser: its login name, a password PCP makes, and its sites changed on request", async ({
  page,
  baseURL,
}) => {
  await answerEverythingWaiting(page)
  const name = `Energy ${RUN}`
  const asked = toolText(
    await browse(baseURL!, "request_secret", {
      name,
      purpose: "To sign up at the energy company.",
      origins: ["https://www.frankenergie.nl"],
      username: "ada@example.com",
      generate: { length: 20, symbols: false },
    }),
  )
  expect(asked).toContain("Not done yet")
  const id = asked.match(/\/permissions\/([\w-]+)/)?.[1]
  expect(id, asked).toBeTruthy()

  // Marked up for password managers: the login name and a new password
  // together, the sites as boxes out of their reach.
  await page.goto(`/permissions/${id}`)
  const login = page.getByLabel("Login name")
  await expect(login).toHaveValue("ada@example.com")
  await expect(login).toHaveAttribute("autocomplete", "off")
  await expect(login).toHaveAttribute("data-1p-ignore", "true")
  await expect(login).toHaveAttribute("autocapitalize", "off")
  const generate = page.getByRole("switch", {
    name: /Have PCP make a new password/,
  })
  await expect(generate).toBeChecked()
  await expect(page.getByLabel("Length")).toHaveValue("20")
  // Enter in a field of the form is not Allow: the sites are still unseen.
  await page.getByLabel("Length").press("Enter")
  await login.press("Enter")
  await expect(page.getByTestId("permission-outcome")).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Save, allow one use" }),
  ).toBeEnabled()
  await expect(
    page.getByRole("checkbox", { name: "https://www.frankenergie.nl" }),
  ).toBeChecked()
  await expect(page.getByLabel("More sites (optional)")).toHaveAttribute(
    "data-lpignore",
    "true",
  )
  await clickHydrated(generate)
  // Not generating: the value follows the login name in one form that
  // Allow submits, with no hint a browser or password manager would fill
  // PCP's own login password into it (#222).
  const password = page.getByLabel(`Value of the secret "${name}"`)
  // Safari acts on any password field, so it is a text field drawn as dots.
  await expect(password).toHaveAttribute("type", "text")
  await expect(password).toHaveCSS("-webkit-text-security", "disc")
  await expect(password).toHaveAttribute("autocomplete", "off")
  await expect(password).toHaveAttribute("data-1p-ignore", "true")
  await expect(password).toHaveAttribute("data-lpignore", "true")
  await expect(password).toHaveAttribute("data-bwignore", "true")
  await expect(password).toHaveAttribute("data-form-type", "other")
  const form = page.locator("form", { has: login })
  await expect(form).toHaveAttribute("autocomplete", "off")
  await expect(form.locator("input:not([type=checkbox])")).toHaveCount(2)
  await expect(
    page.getByRole("button", { name: "Save, allow one use" }),
  ).toHaveAttribute("type", "submit")
  await expect(
    page.getByRole("button", { name: "Save, allow one use" }),
  ).toHaveAttribute("form", (await form.getAttribute("id")) ?? "")
  await clickHydrated(generate)

  await clickHydrated(page.getByRole("button", { name: "Save, allow one use" }))
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "PCP made its value itself",
  )
  expect(
    toolText(await callTool(baseURL!, token, "check_permission", { id })),
  ).toContain('"part": "username"')

  // Its sites, on the assistant's proposal (the browser's alias of
  // change_secret_scope, #162): a lookalike is flagged and left unticked,
  // the rest made as ticked.
  const proposed = toolText(
    await browse(baseURL!, "update_secret_sites", {
      name,
      reason: "The site signs in at mijn.frankenergie.nl too.",
      add: [
        { origin: "https://frankenergie.nl", subdomains: true },
        { origin: "https://www.frankenergy.nl" },
      ],
    }),
  )
  expect(proposed).toContain("Not done yet")
  expect(proposed).toContain("now PCP's own change_secret_scope")
  const sitesId = proposed.match(/\/permissions\/([\w-]+)/)?.[1]
  expect(sitesId, proposed).toBeTruthy()

  await page.goto(`/permissions/${sitesId}`)
  await expect(page.getByText(/letter or two away/).first()).toBeVisible()
  await expect(
    page.getByRole("checkbox", { name: /www\.frankenergy\.nl/ }),
  ).not.toBeChecked()
  await expect(
    page.getByRole("checkbox", {
      name: /frankenergie\.nl and its subdomains/,
    }),
  ).toBeChecked()
  await clickHydrated(
    page.getByRole("button", { name: "Apply ticked changes" }),
  )
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "added the site https://frankenergie.nl and its subdomains.",
  )
  await expect(page.getByTestId("permission-outcome")).toContainText(
    "Not done: adding https://www.frankenergy.nl.",
  )
})
