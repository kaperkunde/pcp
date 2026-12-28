import type { CallToolResult } from "@modelcontextprotocol/server"
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { openServer } from "../server-meta"

import { createApiToken, resolveApiToken } from "../api-tokens"
import { bindOrigin, grantSecretUse } from "../browser-secrets"
import { writeScriptAccess } from "../browser-scripts"
import type { VaultContext } from "../context"
import { db } from "../db"
import { startTestApi, type TestApi } from "../openapi/test-api"
import { logDays, readRequestLog, withLogNote } from "../request-log"
import { createSecret, updateSecret } from "../secrets"
import { scratchDatabase } from "../test-db"
import { callServerTool } from "../upstream"
import { setupVault } from "../vault"
import { setFetchPrivate, setFetchSite } from "../web-fetch"
import { chromiumExecutable } from "./executable"
import { MAX_MASKED_FRAMES } from "./limits"
import { closeAllBrowsers, runningBrowser } from "./runtime"
import { createBrowserServer } from "./server"
import { isOwnerNeeded, type BrowserAsk } from "./types"
import { secretNameWhere } from "../secret-meta"
import type { OpenServer } from "../server-meta"
import { resolveSecretRef } from "../secret-refs"

// Every secret named by name goes through the one resolver (#162): watched
// here, as it is.
vi.mock("../secret-refs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../secret-refs")>()
  return { ...real, resolveSecretRef: vi.fn(real.resolveSecretRef) }
})

// Typing the owner's secrets into pages, against a real headless Chromium
// and pages served on this machine, through upstream.ts as every call comes
// (call_tool, run_code, a wrapper, the owner's answer): the gate per secret,
// site and token, the field and its frame checked at the moment of typing,
// and the value kept out of every answer, the snapshot, read_page and
// screenshots. Skipped where no Chromium is installed.

const executable = await chromiumExecutable()
const PUBLIC_URL = "http://pcp.test"
const VALUE = "hunter2-very-secret"
// "12345678901234567890" in base32: RFC 6238's seed.
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"

const LOGIN = `<!doctype html><title>Sign in</title>
<label>Email <input id="email"></label>
<label>Password <input type="password" id="pw"></label>
<label>Code <input id="code" inputmode="numeric"></label>
<button onclick="document.title = 'Sent'">Sign in</button>`

/** A field whose value the page repeats where everybody sees it, and in its title. */
/**
 * A controlled field as React keeps one: its state follows the input events
 * alone, and Save sends the state, never the field's value.
 */
const CONTROLLED = `<!doctype html><title>Controlled</title>
<label>Password <input type="password" id="pw"></label>
<button onclick="document.title = 'Sent ' + state">Save</button>
<script>
let state = ""
document.getElementById("pw").addEventListener("input", (event) => {
  state = event.target.value
})
</script>`

const MIRROR = `<!doctype html><title>Mirror</title>
<label>Token <input id="token" oninput="document.getElementById('said').textContent = 'You typed ' + this.value; document.title = 'Got ' + this.value"></label>
<p id="said">Nothing yet</p>`

/** A sign-in built as a web component: its field inside an open shadow root. */
const SHADOW = `<!doctype html><title>Shadow</title>
<script>
customElements.define("x-login", class extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: "open" }).innerHTML =
      '<label>Shadow password <input type="password" id="inner"></label>'
  }
})
</script>
<x-login></x-login>`

/** The IBAN as the secret holds it, and as the bank's pages write it. */
const IBAN = "nl91abna0417164300"
const IBAN_SPACED = "NL91 ABNA 0417 1643 00"

/** A field the page reformats once it loses the focus, and repeats. */
const TRANSFER = `<!doctype html><title>Transfer</title>
<label>IBAN <input id="iban" placeholder="NL00 BANK 0123 4567 89" onchange="this.value = this.value.replace(/\\s+/g, '').toUpperCase().replace(/(.{4})/g, '$1 ').trim(); document.getElementById('said').textContent = 'To account ' + this.value"></label>
<p id="said">No account yet</p>
<button>Next</button>`

/** The next page, a new document, which repeats the IBAN its own way. */
const SUMMARY = `<!doctype html><title>Summary</title>
<h1>Check your transfer</h1>
<p>From ${IBAN_SPACED}, account ending ${IBAN_SPACED.slice(-7)}</p>`

/** A password field with a placeholder: Playwright writes its value as a child. */
const PLACEHOLDER = `<!doctype html><title>Placeholder</title>
<label>Password <input type="password" id="pw" placeholder="Your password"></label>`

let cleanup: () => Promise<void>
let site: TestApi
/** Another site, whose page the login page frames. */
let framed: TestApi
let ctx: VaultContext
let tokenId: string
let server: OpenServer
let secretId: string

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  const { token } = await createApiToken(ctx, {
    name: "Claude",
    allowAllServers: true,
  })
  tokenId = (await resolveApiToken(token))!.tokenId
  server = openServer(
    ctx,
    await db().mcpServer.findUniqueOrThrow({
      where: { id: (await createBrowserServer(ctx)).id },
    }),
  )
  ;({ id: secretId } = await createSecret(ctx, {
    // As one the owner adds with no site (#162).
    anywhere: true,
    name: "Shop password",
    value: VALUE,
  }))
  framed = await startTestApi((_, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8")
    res.end(
      `<!doctype html><title>Inner</title><label>Inner password <input type="password"></label>`,
    )
  })
  site = await startTestApi((request, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8")

    if (request.url.startsWith("/login")) {
      return res.end(LOGIN)
    }

    if (request.url.startsWith("/framed")) {
      return res.end(
        `<!doctype html><title>Framed</title><h1>Framed</h1><iframe src="${framed.origin}/inner"></iframe>`,
      )
    }

    if (request.url.startsWith("/many")) {
      return res.end(
        `<!doctype html><title>Many</title>${"<iframe srcdoc=''></iframe>".repeat(MAX_MASKED_FRAMES)}<iframe src="/mirror"></iframe>`,
      )
    }

    if (request.url.startsWith("/filled")) {
      return res.end(
        `<!doctype html><title>Filled</title><label>First <input type="password" value="two  gaps "></label>${"<iframe srcdoc=''></iframe>".repeat(MAX_MASKED_FRAMES)}<iframe srcdoc="<label>City <input value=Utrecht></label><label>Last <input type=password value=filled-in></label>"></iframe>`,
      )
    }

    if (request.url.startsWith("/opener")) {
      return res.end(
        `<!doctype html><title>Opener</title><button onclick="window.open('/login')">Open</button>`,
      )
    }

    if (request.url.startsWith("/controlled")) {
      return res.end(CONTROLLED)
    }

    if (request.url.startsWith("/mirror")) {
      return res.end(MIRROR)
    }

    for (const [path, page] of [
      ["/shadow", SHADOW],
      ["/transfer", TRANSFER],
      ["/summary", SUMMARY],
      ["/placeholder", PLACEHOLDER],
    ] as const) {
      if (request.url.startsWith(path)) {
        return res.end(page)
      }
    }

    res.end("<title>Elsewhere</title><h1>Another page</h1>")
  })
  await setFetchSite(ctx, tokenId, new URL(site.origin).host, "allowed")
  await setFetchPrivate(ctx, tokenId, "allowed")
})

afterEach(async () => {
  await closeAllBrowsers()
  await site.close()
  await framed.close()
  await cleanup()
})

afterAll(async () => {
  await closeAllBrowsers()
})

function call(name: string, args: Record<string, unknown>) {
  return callServerTool(ctx, server, name, args, {
    publicUrl: PUBLIC_URL,
    tokenId,
  })
}

function textOf(result: CallToolResult): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
}

function refOf(result: CallToolResult, pattern: RegExp): string {
  const line = textOf(result)
    .split("\n")
    .find((candidate) => pattern.test(candidate))
  const ref = line?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1]

  if (!ref) {
    throw new Error(`no ref for ${pattern} in:\n${textOf(result)}`)
  }

  return ref
}

async function owner(promise: Promise<unknown>): Promise<BrowserAsk> {
  try {
    await promise
  } catch (error) {
    if (isOwnerNeeded(error)) return error.ask as BrowserAsk
    throw error
  }
  throw new Error("expected the owner to be asked")
}

/** Opens a page of the site in a new tab: its id and its answer. */
async function open(path: string) {
  const opened = await call("tabs", {
    action: "open",
    url: `${site.origin}${path}`,
  })
  const tab = textOf(opened).match(/^Tab (\S+):/m)?.[1]

  if (!tab) {
    throw new Error(`no tab in:\n${textOf(opened)}`)
  }

  return { tab, opened }
}

/** What a field of the tab holds, as the page has it (the test's own look). */
function fieldValue(tab: string, selector: string): Promise<string> {
  return runningBrowser(ctx.vaultId)!
    .tabs.get(tab)!
    .page.locator(selector)
    .inputValue()
}

async function always(name = "Shop password") {
  const secret = await db().secret.findFirstOrThrow({
    where: secretNameWhere(ctx, name),
  })
  await grantSecretUse(ctx, {
    tokenId,
    secretId: secret.id,
    origin: site.origin,
    level: "always",
  })
}

describe.skipIf(!executable)("typing a secret", { timeout: 90_000 }, () => {
  it("fires the input events a controlled field follows, as typing a plain value does", async () => {
    const { tab, opened } = await open("/controlled")
    const password = refOf(opened, /textbox "Password"/)
    const save = refOf(opened, /button "Save"/)
    await always()

    const typed = await call("type", {
      tab,
      ref: password,
      text: { $secret: "Shop password" },
    })
    expect(typed.isError, textOf(typed)).toBeUndefined()
    await call("click", { tab, ref: save })

    const page = runningBrowser(ctx.vaultId)!.tabs.get(tab)!.page
    expect(await page.title()).toBe(`Sent ${VALUE}`)
  })

  it("asks the owner first, types it once allowed, and never shows it", async () => {
    const { tab, opened } = await open("/login")
    const password = refOf(opened, /textbox "Password"/)
    const args = { tab, ref: password, text: { $secret: "Shop password" } }

    const ask = await owner(call("type", args))
    expect(ask).toMatchObject({
      kind: "secret_use",
      input: {
        secretName: "Shop password",
        origin: site.origin,
        tabId: tab,
        field: password,
        call: { tab, ref: password },
      },
    })
    expect(await fieldValue(tab, "#pw")).toBe("")

    await grantSecretUse(ctx, {
      tokenId,
      secretId,
      origin: site.origin,
      level: "once",
    })
    // The call's line in the request log gets the secret's name and site.
    const { typed, note } = await withLogNote(async (note) => ({
      typed: await call("type", args),
      note,
    }))
    expect(note).toEqual({ secret: "Shop password", origin: site.origin })

    expect(typed.isError, textOf(typed)).toBeUndefined()
    expect(textOf(typed)).toContain('Typed the secret "Shop password"')
    expect(textOf(typed)).toMatch(
      /textbox "Password" .*\[ref=\w+\]: \[secret: Shop password\]/,
    )
    expect(textOf(typed)).not.toContain(VALUE)
    expect(await fieldValue(tab, "#pw")).toBe(VALUE)

    for (const read of [
      await call("snapshot", { tab }),
      await call("read_page", { tab }),
      await call("find", { tab, text: "Password" }),
    ]) {
      expect(textOf(read)).not.toContain(VALUE)
    }

    const picture = await call("screenshot", { tab })
    expect(picture.isError).toBe(true)
    expect(textOf(picture)).toContain('holds the secret "Shop password"')
    expect(picture.content.some((part) => part.type === "image")).toBe(false)

    // The once answer was used.
    expect(await owner(call("type", args))).toMatchObject({
      kind: "secret_use",
    })
  })

  it("finds the field again by what it was when the page was drawn anew while the owner decided", async () => {
    const { tab, opened } = await open("/login")
    const password = refOf(opened, /textbox "Password"/)
    const args = { tab, ref: password, text: { $secret: "Shop password" } }

    await owner(call("type", args))
    // A new document while the request waits: the old ref names nothing.
    await call("navigate", { tab, url: `${site.origin}/login?again=1` })
    await grantSecretUse(ctx, {
      tokenId,
      secretId,
      origin: site.origin,
      level: "once",
    })

    const typed = await call("type", args)

    expect(typed.isError, textOf(typed)).toBeUndefined()
    expect(textOf(typed)).not.toContain(VALUE)
    expect(await fieldValue(tab, "#pw")).toBe(VALUE)
  })

  it("does not find a remembered field again for any other tool", async () => {
    const { tab, opened } = await open("/login")
    const password = refOf(opened, /textbox "Password"/)

    await owner(
      call("type", { tab, ref: password, text: { $secret: "Shop password" } }),
    )
    await call("navigate", { tab, url: `${site.origin}/login?again=1` })

    const clicked = await call("click", { tab, ref: password })

    expect(clicked.isError).toBe(true)
    expect(textOf(clicked)).toContain(`${password} is no longer on the page`)
  })

  it("says what the tab did lately when the field is not there any more", async () => {
    const { tab, opened } = await open("/login")
    const password = refOf(opened, /textbox "Password"/)
    const args = { tab, ref: password, text: { $secret: "Shop password" } }

    await owner(call("type", args))
    await call("navigate", { tab, url: `${site.origin}/other` })
    await grantSecretUse(ctx, {
      tokenId,
      secretId,
      origin: site.origin,
      level: "once",
    })

    const refused = await call("type", args)

    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain("when the owner was asked")
    expect(textOf(refused)).toMatch(/navigated 127\.0\.0\.1:\d+/)
    expect(textOf(refused)).not.toContain("/other")
    expect(textOf(refused)).not.toContain(VALUE)
  })

  it("logs a use the owner's answer made with the secret's name and site, never its value", async () => {
    const { tab, opened } = await open("/login")
    await always()

    // Outside a gateway call (as when the owner allowed it on PCP's page),
    // the use gets a line of its own.
    await call("type", {
      tab,
      ref: refOf(opened, /textbox "Password"/),
      text: { $secret: "Shop password" },
    })

    await expect.poll(async () => (await logDays()).length).toBe(1)
    const { entries } = await readRequestLog(ctx)
    expect(entries).toMatchObject([
      {
        tokenId,
        tool: "type",
        secret: "Shop password",
        origin: site.origin,
        ok: true,
      },
    ])
    expect(JSON.stringify(entries)).not.toContain(VALUE)
  })

  it("never shows a password field's value, typed by anyone", async () => {
    const { tab, opened } = await open("/login")

    const typed = await call("type", {
      tab,
      ref: refOf(opened, /textbox "Password"/),
      text: "plain-typed-password",
    })

    expect(textOf(typed)).toMatch(
      /textbox "Password" .*\[ref=\w+\]: \[password\]/,
    )
    expect(textOf(await call("snapshot", { tab }))).not.toContain(
      "plain-typed-password",
    )
  })

  it("refuses a field in a frame from another site", async () => {
    await grantSecretUse(ctx, {
      tokenId,
      secretId,
      origin: framed.origin,
      level: "always",
    })
    await always()
    const { tab } = await open("/framed")
    // The frame's elements come with the snapshot once it has loaded.
    let snapshot = await call("snapshot", { tab })
    for (
      let tries = 0;
      !/Inner password/.test(textOf(snapshot)) && tries < 20;
      tries++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      snapshot = await call("snapshot", { tab })
    }

    const refused = await call("type", {
      tab,
      ref: refOf(snapshot, /textbox "Inner password"/),
      text: { $secret: "Shop password" },
    })

    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain(`in a frame from ${framed.origin}`)
    const frame = runningBrowser(ctx.vaultId)!
      .tabs.get(tab)!
      .page.frames()
      .find((candidate) => candidate.url().startsWith(framed.origin))!
    expect(await frame.locator("input").inputValue()).toBe("")
  })

  it("lets screenshots be taken again once the field changes or the page moves on", async () => {
    await always()
    const { tab, opened } = await open("/login")
    const password = refOf(opened, /textbox "Password"/)
    const secret = { tab, ref: password, text: { $secret: "Shop password" } }

    await call("type", secret)
    expect((await call("screenshot", { tab })).isError).toBe(true)

    await call("type", { tab, ref: password, text: "something else" })
    const after = await call("screenshot", { tab })
    expect(after.isError, textOf(after)).toBeUndefined()
    expect(after.content.some((part) => part.type === "image")).toBe(true)

    await call("type", secret)
    expect((await call("screenshot", { tab })).isError).toBe(true)
    await call("navigate", { tab, url: `${site.origin}/elsewhere` })
    expect((await call("screenshot", { tab })).isError).toBeUndefined()
  })

  it("shows a password field the page filled in as [password], in any frame and however it is spaced", async () => {
    const { tab } = await open("/filled")
    let text = ""
    for (let tries = 0; !/textbox "Last"/.test(text) && tries < 20; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      text = textOf(await call("snapshot", { tab }))
    }

    expect(text).toMatch(/textbox "First" .*: \[password\]/)
    expect(text).toMatch(/textbox "Last" .*: \[password\]/)
    expect(text).toMatch(/textbox "City" .*: Utrecht/)
  })

  it("takes no screenshot with the secret in a frame past those it reads, until the page moves on", async () => {
    await always()
    const { tab } = await open("/many")
    let snapshot = await call("snapshot", { tab })
    for (
      let tries = 0;
      !/textbox "Token"/.test(textOf(snapshot)) && tries < 20;
      tries++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      snapshot = await call("snapshot", { tab })
    }

    const typed = await call("type", {
      tab,
      ref: refOf(snapshot, /textbox "Token"/),
      text: { $secret: "Shop password" },
    })
    expect(typed.isError, textOf(typed)).toBeUndefined()
    expect(textOf(typed)).not.toContain(VALUE)
    expect((await call("screenshot", { tab })).isError).toBe(true)
    expect((await call("screenshot", { tab })).isError).toBe(true)

    await call("navigate", { tab, url: `${site.origin}/elsewhere` })
    expect((await call("screenshot", { tab })).isError).toBeUndefined()
  })

  describe("and an assistant's script in the same page", () => {
    const type = (tab: string, part?: "username") =>
      call("type", {
        tab,
        target: { role: "textbox", name: "Password" },
        text: { $secret: "Shop password", ...(part ? { part } : {}) },
      })
    const script = (tab: string, source = "document.title") =>
      call("evaluate", { tab, script: source })
    const allowed = async () => {
      await always()
      await writeScriptAccess(
        ctx,
        tokenId,
        new URL(site.origin).host,
        "allowed",
      )
    }

    it("types no secret once a script ran, until the page is loaded anew", async () => {
      await writeScriptAccess(
        ctx,
        tokenId,
        new URL(site.origin).host,
        "allowed",
      )
      const { tab } = await open("/login")
      expect((await script(tab)).isError).toBeUndefined()

      // Refused before the owner is asked for the secret.
      const refused = await type(tab)
      expect(refused.isError).toBe(true)
      expect(textOf(refused)).toContain("was not typed")
      await always()

      // The same document at another address is the same document.
      await script(tab, "history.pushState({}, '', '/login?2'); 1")
      expect((await type(tab)).isError).toBe(true)
      expect(await fieldValue(tab, "#pw")).toBe("")

      await call("navigate", { tab, url: `${site.origin}/login` })
      const typed = await type(tab)
      expect(typed.isError, textOf(typed)).toBeUndefined()
      expect(await fieldValue(tab, "#pw")).toBe(VALUE)
    })

    it("still types the login name after a script", async () => {
      await updateSecret(ctx, secretId, { loginName: "ada" })
      await allowed()
      const { tab } = await open("/login")
      await script(tab)
      const typed = await type(tab, "username")
      expect(typed.isError, textOf(typed)).toBeUndefined()
    })

    it("runs no script once a secret was typed, also when the field is empty", async () => {
      await allowed()
      const { tab } = await open("/login")
      const typed = await type(tab)
      expect(typed.isError, textOf(typed)).toBeUndefined()
      await runningBrowser(ctx.vaultId)!
        .tabs.get(tab)!
        .page.locator("#pw")
        .fill("")

      const refused = await script(tab)
      expect(refused.isError).toBe(true)
      expect(textOf(refused)).toContain('typed the secret "Shop password"')

      await call("tabs", { action: "reset", tab })
      const ran = await script(tab)
      expect(ran.isError, textOf(ran)).toBeUndefined()
    })

    it("counts a window and the page that opened it as one", async () => {
      await allowed()
      const { tab } = await open("/opener")
      await call("click", { tab, target: { role: "button", name: "Open" } })
      const tabs = runningBrowser(ctx.vaultId)!.tabs
      await vi.waitFor(() => expect(tabs.size).toBe(2), { timeout: 5_000 })
      const popup = [...tabs.keys()].find((id) => id !== tab)!
      await tabs.get(popup)!.page.locator("#pw").waitFor()

      // A secret in the window: no script in the page that opened it.
      const typed = await type(popup)
      expect(typed.isError, textOf(typed)).toBeUndefined()
      expect((await script(tab)).isError).toBe(true)

      // A script in the page: no secret in the window, whatever either loads.
      await call("navigate", { tab: popup, url: `${site.origin}/login` })
      const ran = await script(tab)
      expect(ran.isError, textOf(ran)).toBeUndefined()
      await call("navigate", { tab, url: `${site.origin}/other` })
      await call("navigate", { tab: popup, url: `${site.origin}/login` })
      expect((await type(popup)).isError).toBe(true)

      await call("tabs", { action: "reset", tab: popup })
      const anew = await type(popup)
      expect(anew.isError, textOf(anew)).toBeUndefined()
    })
  })

  it("shows a value the page repeats as the secret's name too", async () => {
    await always()
    const { tab, opened } = await open("/mirror")

    const typed = await call("type", {
      tab,
      ref: refOf(opened, /textbox "Token"/),
      text: { $secret: "Shop password" },
    })

    expect(textOf(typed)).toContain("You typed [secret: Shop password]")
    expect(textOf(typed)).not.toContain(VALUE)
    for (const read of [
      await call("read_page", { tab }),
      await call("tabs", { action: "list" }),
      await call("back", { tab }),
    ]) {
      expect(textOf(read)).not.toContain(VALUE)
    }
  })

  it("types into a field inside a web component's shadow root", async () => {
    await always()
    const { tab, opened } = await open("/shadow")

    const typed = await call("type", {
      tab,
      ref: refOf(opened, /textbox "Shadow password"/),
      text: { $secret: "Shop password" },
    })

    expect(typed.isError, textOf(typed)).toBeUndefined()
    expect(textOf(typed)).toContain('Typed the secret "Shop password"')
    expect(await fieldValue(tab, "#inner")).toBe(VALUE)
    expect(textOf(typed)).not.toContain(VALUE)
  })

  it("never shows a password field's value the snapshot writes under it", async () => {
    const { tab, opened } = await open("/placeholder")

    const typed = await call("type", {
      tab,
      ref: refOf(opened, /textbox "Password"/),
      text: "plain-typed-password",
    })

    expect(textOf(typed)).not.toContain("plain-typed-password")
    expect(textOf(await call("snapshot", { tab }))).not.toContain(
      "plain-typed-password",
    )
  })

  it("masks a value the page reformats, and repeats on a later page", async () => {
    const { id: bankId } = await createSecret(ctx, {
      // As one the owner adds with no site (#162).
      anywhere: true,
      name: "Bank",
      value: IBAN,
    })
    await grantSecretUse(ctx, {
      tokenId,
      secretId: bankId,
      origin: site.origin,
      level: "always",
    })
    const { tab, opened } = await open("/transfer")

    const typed = await call("type", {
      tab,
      ref: refOf(opened, /textbox "IBAN"/),
      text: { $secret: "Bank" },
    })
    expect(typed.isError, textOf(typed)).toBeUndefined()

    // Typed as it is; the page writes it its own way once the field lets go.
    await call("press_key", { tab, key: "Tab" })
    expect(await fieldValue(tab, "#iban")).toBe(IBAN_SPACED)

    const pieces = [IBAN, IBAN_SPACED, IBAN.toUpperCase(), "ABNA 0417"]
    const shown = (result: CallToolResult) => {
      for (const piece of pieces) {
        expect(textOf(result), textOf(result)).not.toContain(piece)
      }
    }

    const snapshot = await call("snapshot", { tab })
    shown(snapshot)
    expect(textOf(snapshot)).toContain("To account [secret: Bank]")
    shown(await call("read_page", { tab }))
    shown(await call("find", { tab, text: "IBAN" }))
    // The field still holds it, reformatted.
    expect((await call("screenshot", { tab })).isError).toBe(true)

    // A new document, which holds nothing, repeats it.
    const summary = await call("navigate", {
      tab,
      url: `${site.origin}/summary`,
    })
    shown(summary)
    expect(textOf(summary)).toContain("From [secret: Bank]")
    shown(await call("read_page", { tab }))
    shown(await call("snapshot", { tab }))
  })

  it("keeps masking a typed secret after the tab's page is replaced", async () => {
    const { id: bankId } = await createSecret(ctx, {
      anywhere: true,
      name: "Bank",
      value: IBAN,
    })
    await grantSecretUse(ctx, {
      tokenId,
      secretId: bankId,
      origin: site.origin,
      level: "always",
    })
    const { tab, opened } = await open("/transfer")
    const typed = await call("type", {
      tab,
      ref: refOf(opened, /textbox "IBAN"/),
      text: { $secret: "Bank" },
    })
    expect(typed.isError, textOf(typed)).toBeUndefined()

    const reset = await call("tabs", { action: "reset", tab })
    expect(reset.isError, textOf(reset)).toBeUndefined()

    // The new page does not have it: pictures are taken again.
    const picture = await call("screenshot", { tab })
    expect(picture.isError, textOf(picture)).toBeUndefined()

    // A page that repeats it is masked, and gives no picture.
    const summary = await call("navigate", {
      tab,
      url: `${site.origin}/summary`,
    })
    expect(textOf(summary)).toContain("From [secret: Bank]")
    expect(textOf(summary)).not.toContain(IBAN_SPACED)

    const refused = await call("screenshot", { tab })
    expect(refused.isError, textOf(refused)).toBe(true)
    expect(textOf(refused)).toContain('shows the secret "Bank"')
  })

  it("types a one-time code secret's code of the moment, never its seed", async () => {
    await createSecret(ctx, {
      // As one the owner adds with no site (#162).
      anywhere: true,
      name: "Shop codes",
      value: SEED,
      kind: "totp",
    })
    await always("Shop codes")
    const { tab, opened } = await open("/login")

    const typed = await call("type", {
      tab,
      ref: refOf(opened, /textbox "Code"/),
      text: { $secret: "Shop codes" },
    })

    const code = await fieldValue(tab, "#code")
    expect(code).toMatch(/^\d{6}$/)
    expect(textOf(typed)).not.toContain(code)
    expect(textOf(typed)).toContain("[secret: Shop codes]")
    expect(textOf(typed)).not.toContain(SEED)
  })

  it("types the login name kept with a secret through the same gate, and leaves it readable", async () => {
    await updateSecret(ctx, secretId, { loginName: "ada@example.com" })
    const { tab, opened } = await open("/login")
    const email = refOf(opened, /textbox "Email"/)
    const args = {
      tab,
      ref: email,
      text: { $secret: "Shop password", part: "username" },
    }

    // No allowance at the site yet: the owner is asked, told it is the login name.
    const ask = await owner(call("type", args))
    expect(ask).toMatchObject({
      kind: "secret_use",
      input: { secretName: "Shop password", part: "username" },
    })
    expect(await fieldValue(tab, "#email")).toBe("")

    await always()
    const typed = await call("type", args)

    expect(typed.isError, textOf(typed)).toBeUndefined()
    expect(textOf(typed)).toContain('Typed the login name of "Shop password"')
    expect(await fieldValue(tab, "#email")).toBe("ada@example.com")
    expect(textOf(typed)).not.toContain(VALUE)
    // Not a secret from the assistant: no mask, and screenshots go on.
    expect(textOf(typed)).not.toContain("[secret: Shop password]")
    expect((await call("screenshot", { tab })).isError).toBeUndefined()
  })

  it("refuses the login name of a secret that keeps none, before the owner is asked", async () => {
    const { tab, opened } = await open("/login")
    const typed = call("type", {
      tab,
      ref: refOf(opened, /textbox "Email"/),
      text: { $secret: "Shop password", part: "username" },
    })

    await expect(typed).rejects.toThrow(/keeps no login name/)
    expect(await db().permissionRequest.count()).toBe(0)
    // Found as a secret the browser types, before anything else.
    expect(vi.mocked(resolveSecretRef)).toHaveBeenCalledWith(
      expect.anything(),
      "Shop password",
      { kind: "browser_type" },
    )
  })

  it("takes a secret only as type's text, and from a wrapper only where it is bound", async () => {
    await always()
    const { tab, opened } = await open("/login")
    const ref = refOf(opened, /textbox "Password"/)

    await expect(
      call("press_key", { tab, key: { $secret: "Shop password" } }),
    ).rejects.toThrow(/only as type's text/)
    await expect(
      call("navigate", { tab, url: { $secret: "Shop password" } }),
    ).rejects.toThrow(/only as type's text/)
    await expect(
      call("type", {
        tab,
        ref,
        text: "x",
        submit: { $secret: "Shop password" },
      }),
    ).rejects.toThrow(/only as type's text/)

    // A wrapper's call with no binding for it.
    await expect(
      callServerTool(
        ctx,
        server,
        "type",
        { tab, ref, text: { $secret: "Shop password" } },
        { publicUrl: PUBLIC_URL, tokenId, secrets: [] },
      ),
    ).rejects.toThrow(/has not allowed the secret "Shop password"/)
    expect(await fieldValue(tab, "#pw")).toBe("")

    // With one, as the owner approved it.
    const typed = await callServerTool(
      ctx,
      server,
      "type",
      { tab, ref, text: { $secret: "Shop password" } },
      {
        publicUrl: PUBLIC_URL,
        tokenId,
        secrets: [
          {
            pointer: "/text",
            name: "Shop password",
            secretId,
            template: "{{secret}}",
            url: server.url,
          },
        ],
      },
    )
    expect(typed.isError, textOf(typed)).toBeUndefined()
    expect(await fieldValue(tab, "#pw")).toBe(VALUE)

    await expect(
      call("type", { tab, ref, text: { $secret: "No such secret" } }),
    ).rejects.toThrow(/no secret called "No such secret"/)
  })

  it("passes a wrapper's place only for the secret it was approved for, never one that took its name since (#162)", async () => {
    const { tab, opened } = await open("/login")
    const ref = refOf(opened, /textbox "Password"/)
    // No site and not anywhere: in scope only through the wrapper's place.
    const bound = await createSecret(ctx, { name: "Flow key", value: "f1" })
    const place = [
      {
        pointer: "/text",
        name: "Flow key",
        secretId: bound.id,
        template: "{{secret}}",
        url: server.url,
      },
    ]
    const typeThrough = () =>
      callServerTool(
        ctx,
        server,
        "type",
        { tab, ref, text: { $secret: "Flow key" } },
        { publicUrl: PUBLIC_URL, tokenId, secrets: place },
      )

    // The place's own secret: asked about the site as before.
    const first = await owner(typeThrough())
    expect(first).toMatchObject({ kind: "secret_use" })
    expect((first.input as { outOfScope?: true }).outOfScope).toBeUndefined()

    // Renamed, and a new secret takes the old name: the same place no
    // longer stands for it, so it meets the scope's gate.
    await updateSecret(ctx, bound.id, { name: "Flow key old" })
    await createSecret(ctx, { name: "Flow key", value: "f2" })
    const second = await owner(typeThrough())
    expect(second).toMatchObject({
      kind: "secret_use",
      input: { secretName: "Flow key", outOfScope: true },
    })
    expect(await fieldValue(tab, "#pw")).toBe("")
  })
})

describe.skipIf(!executable)(
  "the sign-ins at a page's site",
  { timeout: 90_000 },
  () => {
    it("are named on navigate, snapshot and tabs open there, louder at a password field, never elsewhere", async () => {
      const { id: codes } = await createSecret(ctx, {
        // As one the owner adds with no site (#162).
        anywhere: true,
        name: "Shop code",
        value: SEED,
        kind: "totp",
      })
      await updateSecret(ctx, secretId, {
        loginName: "ada@example.com",
        totpCompanionId: codes,
      })

      // Not bound to the site yet: nothing named.
      const before = await open("/login")
      expect(textOf(before.opened)).not.toContain("Shop password")

      await bindOrigin(ctx, secretId, site.origin)

      const { tab, opened } = await open("/login")
      const lines = textOf(opened).split("\n")
      const loud = lines.findIndex((line) =>
        line.startsWith("This page has a password field"),
      )
      expect(loud, textOf(opened)).toBeGreaterThanOrEqual(0)
      // Ahead of the tab's own lines.
      expect(loud).toBeLessThan(
        lines.findIndex((line) => line.startsWith(`Tab ${tab}:`)),
      )
      expect(lines[loud]).toContain(
        '"Shop password" (login: ada@example.com, one-time codes: "Shop code")',
      )
      expect(textOf(opened)).not.toContain(VALUE)

      // A page of the site with no password field: named, quietly.
      const elsewhere = await call("navigate", {
        tab,
        url: `${site.origin}/elsewhere`,
      })
      expect(textOf(elsewhere)).toContain(
        `Sign-ins the owner keeps for ${site.origin}: "Shop password"`,
      )
      expect(textOf(elsewhere)).not.toContain("password field")

      const snapshot = await call("snapshot", { tab })
      expect(textOf(snapshot)).toContain("Sign-ins the owner keeps for")

      // Not on every action: a read of the page leaves it out.
      expect(textOf(await call("read_page", { tab }))).not.toContain(
        "Sign-ins the owner keeps",
      )

      // Another site's page: nothing.
      await setFetchSite(ctx, tokenId, new URL(framed.origin).host, "allowed")
      const other = await call("navigate", {
        tab,
        url: `${framed.origin}/inner`,
      })
      expect(textOf(other), textOf(other)).not.toContain("Shop password")
    })
  },
)
