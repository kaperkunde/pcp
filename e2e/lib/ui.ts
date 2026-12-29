import { expect, type Locator, type Page } from "@playwright/test"

import { OWNER_PASSWORD } from "./auth"

/**
 * Types a new secret into a secret picker (#250): the button beside the
 * choice, a name suggested from the form (checked when `suggested` is
 * given, then changed to `name`), and the value. The secret is saved and
 * selected when this returns. `picker` is the choice's own label.
 */
export async function typeNewSecret(
  page: Page,
  picker: string,
  {
    name,
    value,
    suggested,
  }: { name: string; value: string; suggested?: string | RegExp },
) {
  const choice = page.getByLabel(picker, { exact: true })
  const row = choice.locator("xpath=ancestor::div[1]")
  await clickHydrated(row.getByRole("button", { name: "Type a new secret" }))
  const nameField = page.getByLabel("New secret's name")
  if (suggested !== undefined) {
    await expect(nameField).toHaveValue(suggested)
  }
  await nameField.fill(name)
  await page.getByLabel("New secret's value").fill(value)
  await page.getByRole("button", { name: "Save and use it" }).click()
  await expect(page.getByLabel("New secret's name")).toBeHidden()
  await expect(choice.locator("option:checked")).toHaveText(name)
}

/**
 * Adds a text secret through the Secrets page: "Add a secret" opens a sheet
 * with the form, which closes once the secret is saved.
 */
export async function addSecret(
  page: Page,
  {
    name,
    value,
    description = "",
  }: { name: string; value: string; description?: string },
) {
  await page.goto("/secrets")
  await clickHydrated(page.getByRole("button", { name: "Add a secret" }))
  const dialog = page.getByRole("dialog", { name: "Add a secret" })
  await dialog.getByLabel("Name", { exact: true }).fill(name)
  if (description) {
    await dialog.getByLabel("Description (optional)").fill(description)
  }
  await dialog.getByLabel("Value").fill(value)
  await dialog.getByRole("button", { name: "Save secret" }).click()
  await expect(dialog).toBeHidden()
  // A value that reads like a setting (a common word, a short number, and
  // some random-looking ones) is saved and the sheet stays, retitled "Secret
  // saved", to say so (#206): its Done closes it, and behind it the page is
  // inert, so the list cannot be read before.
  const saved = page.getByRole("dialog", { name: "Secret saved" })
  if (await saved.isVisible()) {
    await saved.getByRole("button", { name: "Done" }).click()
    await expect(saved).toBeHidden()
  }
  await expect(
    page.getByRole("listitem").filter({ hasText: name }).first(),
  ).toBeVisible()
}

/**
 * Creates an API token for every server and returns it, through the
 * "Connect an assistant" sheet on Assistants. It ends on the token's own
 * page. connectAssistant (below) takes the options.
 */
export async function createToken(
  page: Page,
  name: string,
  password = OWNER_PASSWORD,
): Promise<string> {
  return (await connectAssistant(page, name, {}, password)).token
}

/**
 * Creates an API token for every server that may also fetch web pages, and
 * returns it with its id. It ends on the token's own page.
 */
export async function createFetchingToken(
  page: Page,
  name: string,
  password = OWNER_PASSWORD,
): Promise<{ token: string; id: string }> {
  return connectAssistant(page, name, { webFetch: true }, password)
}

/**
 * Answers a password step (a new API token, an export, an app signing in).
 * The form that asks holds the account and the password and nothing else a
 * password manager would fill: anything more and Safari takes it for a
 * sign-up and offers to generate a new password instead of filling the
 * saved one. A button that says create or new does the same, so neither word
 * is on the one that sends it.
 */
export async function confirmWithPassword(page: Page, password: string) {
  const field = page.getByLabel("Your password")
  await expect(field).toHaveAttribute("autocomplete", "current-password")

  const fillable = await field.evaluate((input) =>
    [...(input as HTMLInputElement).form!.elements]
      .filter(
        (element): element is HTMLInputElement =>
          element instanceof HTMLInputElement && element.type !== "hidden",
      )
      .map((element) => element.autocomplete),
  )
  expect(fillable).toEqual(["username", "current-password"])
  await expect(page.getByLabel("Account")).not.toHaveValue("")

  const submit = page
    .locator("form")
    .filter({ has: field })
    .locator('button[type="submit"]')
  await expect(submit).not.toHaveText(/\b(create|new|sign up)\b/i)

  await field.fill(password)
  await submit.click()
}

/** Opens a token's page from Assistants; returns the token's id. */
export async function openToken(page: Page, name: string): Promise<string> {
  await page.goto("/tokens")
  await page
    .getByRole("link")
    .filter({ has: page.getByText(name, { exact: true }) })
    .click()
  await expect(page).toHaveURL(/\/tokens\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible()
  return page.url().split("/").pop()!
}

/**
 * Unfolds the tool list on a server's own page, which starts folded.
 */
export async function showServerTools(page: Page) {
  const toggle = page.getByRole("button", { name: /^Tools \(\d+\)$/ })
  if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click()
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
}

/**
 * Unfolds a server's tools on a token's page (or its Advanced page): each
 * server shows only how many it may run until it is opened.
 */
export async function showTools(page: Page, slug: string) {
  const toggle = page
    .locator("button[aria-expanded]")
    .filter({ has: page.getByText(slug, { exact: true }) })
  if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click()
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
}

/**
 * Lets a token run every tool on one server without asking the owner
 * first (tools ask by default). Ends on the token's page with the server's
 * tools unfolded.
 */
export async function allowAllTools(
  page: Page,
  tokenName: string,
  slug: string,
) {
  await openToken(page, tokenName)
  page.once("dialog", (dialog) => dialog.accept())
  await page
    .getByLabel(`All tools on ${slug}`, { exact: true })
    .selectOption("allowed")
  await showTools(page, slug)

  // Slugs are lower-case letters, digits and dashes: safe in a pattern.
  const levels = page.getByRole("group", {
    name: new RegExp(`^Access to ${slug}/`),
  })
  await expect(async () => {
    const allowed = await levels.evaluateAll((groups) =>
      groups.map(
        (group) =>
          group.querySelector<HTMLInputElement>('input[value="allowed"]')
            ?.checked === true,
      ),
    )
    expect(allowed.length).toBeGreaterThan(0)
    expect(allowed.every(Boolean)).toBe(true)
  }).toPass()
}

// ---- The owner's answers to requests (permissions, memories) ----------------

/** The permission link in an assistant's result text, and the request's id. */
export function permissionFrom(text: string): { path: string; id: string } {
  const id = text.match(/\/permissions\/([\w-]+)/)?.[1]
  expect(id, text).toBeTruthy()
  return { path: `/permissions/${id}`, id: id! }
}

/** Accepts the next confirm() the page shows (Delete, Copy access…). */
export function acceptNextDialog(page: Page) {
  page.once("dialog", (dialog) => void dialog.accept())
}

/**
 * Clicks a button once React has hydrated it. A button whose only handler
 * is React's (onClick, no form) does nothing when clicked on a page that has
 * loaded but not hydrated yet, which a full load in the dev server can take
 * a while to do.
 */
export async function clickHydrated(button: Locator) {
  await expect
    .poll(() =>
      button.evaluate((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps$")),
      ),
    )
    .toBe(true)
  await button.click()
}

/** The bell in the sidebar that lists what waits for the owner. */
export function bell(page: Page) {
  return page.getByRole("button", { name: /waiting for you/ })
}

/** Opens the bell and follows the request whose title matches. */
export async function openRequestFromBell(page: Page, title: RegExp | string) {
  await expect(bell(page)).toBeVisible()
  await clickHydrated(bell(page))
  await page.getByRole("menuitem", { name: title }).click()
}

/** What a request's page says once the owner answered the last one waiting. */
export function allClear(page: Page) {
  return page.getByText("Nothing else is waiting for you.").first()
}

/**
 * Answers the request on the page and waits for PCP to take the owner on:
 * to the next one waiting (a new address), or to "Nothing else is waiting
 * for you." on this one.
 */
export async function answerAndAdvance(page: Page, button: Locator) {
  const before = page.url()
  await clickHydrated(button)
  await expect
    .poll(
      async () => page.url() !== before || (await allClear(page).isVisible()),
    )
    .toBe(true)
}

/**
 * Says no to everything waiting for the owner, walking the queue from the
 * oldest: what earlier projects left waiting (they share the database) is
 * out of the way of a test that needs its own requests to be the oldest.
 */
export async function answerEverythingWaiting(page: Page) {
  await page.goto("/home")
  const review = page.getByRole("link", { name: "Review", exact: true })

  if ((await review.count()) > 0) {
    await review.first().click()
  } else if (await bell(page).isVisible()) {
    // Only a linked repository's change, if anything.
    await clickHydrated(bell(page))
    const change = page.getByRole("menuitem", {
      name: /^(Change to review|Conflict) in /,
    })

    if ((await change.count()) === 0) {
      await page.keyboard.press("Escape")
      return
    }

    await change.first().click()
  } else {
    return
  }

  const no = page.getByRole("button", {
    name: /^(Not now|Keep it for this assistant only|Keep mine)$/,
  })

  for (let step = 0; step < 100; step++) {
    // Wait for the page to settle on the next request or on the all-clear,
    // and decide on what it showed: the all-clear can go for a moment while
    // the queue is read again, so its absence alone says nothing.
    let next: "clear" | "answer" | null = null
    await expect
      .poll(async () => {
        next = (await allClear(page).isVisible())
          ? "clear"
          : (await no.first().isVisible())
            ? "answer"
            : null
        return next
      })
      .not.toBeNull()

    if (next === "clear") {
      return
    }

    await answerAndAdvance(page, no.first())
  }

  throw new Error("More than 100 requests were waiting.")
}

/** The group of levels for one tool on an assistant's proposal. */
export function proposedLevel(page: Page, slug: string, tool: string) {
  return page.getByRole("group", { name: `Access to ${slug}/${tool}` })
}

/**
 * Picks a level on an assistant's proposal for its token's tools: each
 * tool's choice is a group named "Access to <slug>/<tool>" of radio buttons.
 */
export async function chooseProposedLevel(
  page: Page,
  slug: string,
  tool: string,
  level: "Allowed" | "Ask you first" | "Blocked",
) {
  await proposedLevel(page, slug, tool)
    .getByRole("radio", { name: level, exact: true })
    .check()
}

/** What a new token may do besides running tools, and what it reaches. */
export type TokenOptions = {
  /** Server names it reaches; every server when left out. */
  servers?: string[]
  keepMemories?: boolean
  webFetch?: boolean
  webSearch?: boolean
  runCode?: boolean
  shareFiles?: boolean
  manageEndpoints?: boolean
  manageWrappers?: boolean
}

/** The switches under More options in the connect sheet. */
const OPTION_LABELS = {
  keepMemories: "Keep memories",
  webFetch: "Read web pages",
  webSearch: "Search the web",
  runCode: "Run code",
  shareFiles: "Move files by link",
  manageEndpoints: "Manage API endpoints",
  manageWrappers: "Propose wrappers",
} as const

/**
 * Fills the connect sheet's first step (name, servers, options) and goes on
 * to the password step, which is left to the caller.
 */
export async function startConnecting(
  page: Page,
  name: string,
  options: TokenOptions = {},
) {
  await page.goto("/tokens")
  await clickHydrated(
    page.getByRole("button", { name: "Connect an assistant" }),
  )
  const sheet = page.getByRole("dialog")
  // A token to paste, as Claude Code takes it (a Claude app signs in at PCP
  // instead: oauth-server.spec.ts).
  await sheet.getByText("Claude Code", { exact: true }).click()
  await sheet.getByLabel("Name", { exact: true }).fill(name)

  if (options.servers) {
    await sheet.getByText("Only some", { exact: true }).click()
    for (const server of options.servers) {
      await sheet.getByLabel(server).check()
    }
  }

  const switches = (
    Object.keys(OPTION_LABELS) as Array<keyof typeof OPTION_LABELS>
  ).filter((option) => options[option])
  if (switches.length > 0) {
    await sheet.getByText("More options", { exact: true }).click()
    for (const option of switches) {
      // Anchored: a row's name runs on into its caption.
      await sheet
        .getByRole("switch", { name: new RegExp(`^${OPTION_LABELS[option]}`) })
        .check()
    }
  }

  // The password step is a form of its own in the page too, not this one with
  // other fields in it: a password manager remembers what it took a form for.
  const settings = await sheet.locator("form").elementHandle()
  await sheet.getByRole("button", { name: "Continue" }).click()
  await expect(sheet.getByLabel("Your password")).toBeVisible()
  expect(await settings!.evaluate((form) => form.isConnected)).toBe(false)
}

/**
 * Connects an assistant through the sheet: the first step, the password,
 * the token shown once (returned with its id), then Done, which opens the
 * token's page.
 */
export async function connectAssistant(
  page: Page,
  name: string,
  options: TokenOptions = {},
  password = OWNER_PASSWORD,
): Promise<{ token: string; id: string }> {
  await startConnecting(page, name, options)
  await confirmWithPassword(page, password)
  const shown = page.getByTestId("new-token")
  await expect(shown).toHaveText(/^pcp_/)
  const token = (await shown.textContent())!
  await page.getByRole("button", { name: "Done" }).click()
  await expect(page).toHaveURL(/\/tokens\/[0-9a-f-]+$/)
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible()
  return { token, id: page.url().split("/").pop()! }
}

/** Opens a token's Advanced page (expiry, All tokens, web fetch, proposing). */
export async function openTokenAdvanced(page: Page, tokenId: string) {
  await page.goto(`/tokens/${tokenId}/advanced`)
  await expect(
    page.getByRole("heading", { name: "Advanced", level: 1 }),
  ).toBeVisible()
}

/** The words on each level's segment. */
const LEVEL_WORDS = {
  default: "By method",
  allowed: "Allow",
  ask: "Ask",
  blocked: "Block",
} as const

type Level = keyof typeof LEVEL_WORDS

/**
 * Picks a level in one of the token pages' segmented controls, named by its
 * legend ("Access to <slug>/<tool>", "Web fetch <site or method>"), and
 * waits for it to be saved.
 */
export async function chooseLevel(page: Page, legend: string, level: Level) {
  const group = page.getByRole("group", { name: legend, exact: true })
  const radio = group.getByRole("radio", {
    name: LEVEL_WORDS[level],
    exact: true,
  })
  await radio.check()
  await expect(radio).toBeEnabled()
  await expect(radio).toBeChecked()
}

/** Checks the level a segmented control shows. */
export async function expectLevel(page: Page, legend: string, level: Level) {
  await expect(
    page
      .getByRole("group", { name: legend, exact: true })
      .getByRole("radio", { name: LEVEL_WORDS[level], exact: true }),
  ).toBeChecked()
}

/** A tool's level on the token's page, for one token. */
export async function setToolLevel(
  page: Page,
  slug: string,
  tool: string,
  level: Exclude<Level, "default">,
) {
  await showTools(page, slug)
  await chooseLevel(page, `Access to ${slug}/${tool}`, level)
}

/**
 * Turns private addresses (web fetch and the browser) on or off for a
 * token, on its Advanced page, and waits for it to be saved.
 */
export async function setPrivateAddresses(page: Page, allowed: boolean) {
  const toggle = page.getByRole("switch", { name: /^Private addresses/ })
  await toggle.setChecked(allowed)
  await expect(toggle).toBeEnabled()
  await expect(toggle).toBeChecked({ checked: allowed })
}

/**
 * A folded row of the Settings page ("Password", "Touch ID", "Export"),
 * opened: the row is a disclosure, and its form is not on screen until it
 * is. Returns the row to look for the form's fields and buttons in.
 */
export async function openSettingsRow(page: Page, title: string) {
  const row = page.locator("details[data-slot=disclosure]").filter({
    has: page.locator("summary").getByText(title, { exact: true }),
  })

  if ((await row.getAttribute("open")) === null) {
    await row.locator("summary").first().click()
  }

  await expect(row).toHaveAttribute("open", "")
  return row
}

/**
 * Unfolds Advanced on a server's page: its settings form (name, short name,
 * address, sign-in) lives there, folded until asked for.
 */
export async function showServerSettings(page: Page) {
  const advanced = page
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: /^Advanced/ }) })
    .first()
  if (!(await advanced.evaluate((element) => element.hasAttribute("open")))) {
    await advanced.locator("summary").first().click()
  }
  await expect(advanced).toHaveAttribute("open", "")
}

/**
 * Goes to a kind's add page through the Servers page's Add menu: "MCP
 * server", "API endpoint", "Mail account", "SSH server", "Wrapper".
 */
export async function addServerFromMenu(page: Page, kind: string) {
  await page.goto("/servers")
  await clickHydrated(page.getByRole("button", { name: "Add", exact: true }))
  await page.getByRole("menuitem", { name: new RegExp(`^${kind}`) }).click()
}

/** Chooses one option of a SegmentedControl by its label. */
export async function chooseSegment(page: Page, label: string) {
  const radio = page.getByRole("radio", { name: label, exact: true })
  await radio.check()
  await expect(radio).toBeChecked()
}

/** Opens "More options" on an add form. */
export async function openMoreOptions(page: Page) {
  const more = page.locator("details", {
    has: page.locator("summary", { hasText: /^More options/ }),
  })
  if ((await more.getAttribute("open")) === null) {
    await more.locator("summary").click()
  }
}
