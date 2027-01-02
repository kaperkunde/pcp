import { createServer, type Server } from "node:http"

import { expect, test } from "@playwright/test"

import { E2E_ORQ_PORT } from "../lib/network"
import {
  addSecret,
  chooseSegment,
  clickHydrated,
  openMoreOptions,
} from "../lib/ui"

// Settings → Voice: the owner adds what the voice app speaks with, by
// picking the secret its key is in. The secret then shows that use and
// stays until the provider is gone.
test.describe.configure({ mode: "serial" })

const RUN = Date.now().toString(36)
const SECRET = `Voice key ${RUN}`
const VALUE = `sk_voice_${RUN}_abcdefghij`
const PROVIDER = `Speaker ${RUN}`

test("the owner adds a provider with one of their secrets", async ({
  page,
}) => {
  await addSecret(page, { name: SECRET, value: VALUE })

  await page.goto("/settings")
  await page.getByRole("link", { name: /^Voice/ }).click()
  await expect(
    page.getByRole("heading", { name: "Voice", level: 1 }),
  ).toBeVisible()

  const form = page.getByRole("form", { name: "Add a voice provider" })
  await clickHydrated(form.getByRole("radio", { name: "Another" }))
  await form.getByLabel("Name", { exact: true }).fill(PROVIDER)
  await form.getByLabel("Address").fill("http://192.168.1.4/v1")
  await form.getByLabel("Model").fill("speaker-1")
  await form.getByLabel("API key", { exact: true }).selectOption({
    label: SECRET,
  })
  await form.getByRole("button", { name: "Add", exact: true }).click()
  await expect(form.getByText(/must start with https/)).toBeVisible()

  // A refusal keeps the rest as it was typed, the provider's kind too.
  await expect(form.getByRole("radio", { name: "Another" })).toBeChecked()
  await expect(form.getByLabel("Model")).toHaveValue("speaker-1")
  await form.getByLabel("Address").fill(`https://${RUN}.example.com/v1`)
  await form.getByRole("button", { name: "Add", exact: true }).click()

  const card = page.getByTestId("voice-provider").filter({ hasText: PROVIDER })
  await expect(card).toBeVisible()
  await expect(form.getByRole("radio", { name: "ElevenLabs" })).toBeChecked()
  await expect(card.getByText(`https://${RUN}.example.com/v1`)).toBeVisible()
  await expect(card.getByRole("link", { name: SECRET })).toBeVisible()
  expect(await page.content()).not.toContain(VALUE)
})

test("its name, voice and voices are the owner's to change", async ({
  page,
}) => {
  await page.goto("/settings/voice")
  const card = page.getByTestId("voice-provider").filter({ hasText: PROVIDER })
  await clickHydrated(card.getByLabel("Voice (optional)"))
  await card.getByLabel("Voice (optional)").fill("nova")
  await card.getByLabel("Voices to choose from").fill("nova | Nova\nalloy")
  await card.getByRole("button", { name: "Save" }).click()
  await expect(card.getByText("Saved.")).toBeVisible()

  await page.reload()
  await expect(card.getByLabel("Voice (optional)")).toHaveValue("nova")
  await expect(card.getByLabel("Voices to choose from")).toHaveValue(
    "nova | Nova\nalloy",
  )
})

test("the skills of voice calls are ticked among the owner's own", async ({
  page,
}) => {
  const SKILL = `voice-manners-${RUN}`
  await page.goto("/skills")
  await clickHydrated(page.getByRole("button", { name: "Add a skill" }))
  const dialog = page.getByRole("dialog", { name: "Add a skill" })
  await dialog.getByLabel("Name").fill(SKILL)
  await dialog.getByLabel("When to use it").fill("How to talk on a call.")
  await dialog.getByLabel("Steps").fill("1. Be brief.")
  await dialog.getByRole("button", { name: "Save skill" }).click()
  await expect(page.getByRole("heading", { name: SKILL })).toBeVisible()

  await page.goto("/settings/voice")
  const form = page.getByRole("form", { name: "Skills for voice calls" })
  const box = form.getByRole("checkbox", { name: SKILL })
  await expect(box).not.toBeChecked()
  await clickHydrated(box)
  await form.getByRole("button", { name: "Save" }).click()
  await expect(form.getByText("Saved.")).toBeVisible()

  await page.reload()
  await expect(box).toBeChecked()
})

test("an assistant's tools for the model and voice are a server, which stays", async ({
  page,
}) => {
  await page.goto("/settings/voice")
  await page.getByRole("link", { name: "its tools" }).click()
  await expect(
    page.getByRole("heading", { name: "PCP Voice", level: 1 }),
  ).toBeVisible()
  await expect(page.getByText("change_voice").first()).toBeVisible()
  await expect(page.getByText("list_voices").first()).toBeVisible()
})

test("the secret shows its use, until the provider is removed", async ({
  page,
}) => {
  await page.goto("/secrets")
  const secret = page.getByRole("listitem").filter({ hasText: SECRET }).first()
  await expect(secret.getByText("Voice", { exact: true })).toBeVisible()

  await page.goto("/settings/voice")
  const card = page.getByTestId("voice-provider").filter({ hasText: PROVIDER })
  page.once("dialog", (dialog) => dialog.accept())
  await clickHydrated(card.getByRole("button", { name: "Remove" }))
  await expect(card).toHaveCount(0)

  await page.goto("/secrets")
  await expect(secret).toBeVisible()
  await expect(secret.getByText("Voice", { exact: true })).toHaveCount(0)
})

/** Orq's two lists, as api.orq.ai answers them. */
function startOrq(): Promise<Server> {
  const model = (id: string, name: string, cost: number) => ({
    id,
    name,
    provider: { id: id.split("/")[0] },
    endpoints: ["audio"],
    modalities: { input: ["text"], output: ["audio"] },
    pricing: {
      input: { cost, currency: "USD", per: 1_000_000, unit: "characters" },
    },
  })
  const server = createServer((request, response) => {
    const workspace = request.url === "/v2/models"
    if (workspace && request.headers.authorization !== `Bearer ${VALUE}`) {
      response.writeHead(401).end()
      return
    }
    response.setHeader("content-type", "application/json")
    response.end(
      JSON.stringify(
        workspace
          ? [{ refId: "elevenlabs/eleven_v4_turbo", enabled: true }]
          : {
              data: [
                model("elevenlabs/eleven_v4_turbo", "Eleven v4 Turbo", 40),
                model("mistral/voxtral-mini-tts-3", "Voxtral TTS 3", 13),
              ],
            },
      ),
    )
  })
  return new Promise((resolve) =>
    server.listen(E2E_ORQ_PORT, "127.0.0.1", () => resolve(server)),
  )
}

test("Orq's model and voice are chosen from its list, or typed", async ({
  page,
}) => {
  const orq = await startOrq()
  const form = page.getByRole("form", { name: "Add a voice provider" })
  const card = page.getByTestId("voice-provider").filter({
    has: page.getByRole("heading", { name: "Orq", exact: true }),
  })
  const model = card.getByLabel("Model", { exact: true })
  const voice = card.getByLabel("Voice (optional)")
  const save = async () => {
    await card.getByRole("button", { name: "Save" }).click()
    await expect(card.getByText("Saved.")).toBeVisible()
    await page.reload()
  }
  const add = async () => {
    await clickHydrated(form.getByRole("radio", { name: "Orq" }))
    await expect(form.getByLabel("Model")).toHaveValue(
      "elevenlabs/eleven_flash_v2_5",
    )
    await form
      .getByLabel("API key", { exact: true })
      .selectOption({ label: SECRET })
    await form.getByRole("button", { name: "Add", exact: true }).click()
    await expect(card).toBeVisible()
  }

  page.on("dialog", (dialog) => dialog.accept())

  try {
    await page.goto("/settings/voice")
    // One a run that failed left behind: PCP keeps one Orq.
    if ((await card.count()) > 0) {
      await clickHydrated(card.getByRole("button", { name: "Remove" }))
      await expect(card).toHaveCount(0)
    }
    await add()

    // The saved model stays, though Orq's list has no such model.
    await expect(model).toHaveValue("elevenlabs/eleven_flash_v2_5")
    await expect(model.locator("option:checked")).toContainText(
      "not in Orq's list",
    )
    await model.selectOption({
      label:
        "Eleven v4 Turbo · ElevenLabs · $40 per million characters · acts out tone tags",
    })
    await expect(card.getByText(/does not list this model/)).toHaveCount(0)
    await voice.selectOption({ label: "George" })
    await save()
    await expect(model).toHaveValue("elevenlabs/eleven_v4_turbo")
    await expect(voice).toHaveValue("george")

    // Another provider's model, not turned on: George does not stay.
    await model.selectOption("mistral/voxtral-mini-tts-3")
    await expect(card.getByText(/does not list this model/)).toBeVisible()
    await expect(
      card.getByText(/"george" is a voice for another/),
    ).toBeVisible()
    await expect(voice).toHaveValue("")
    await save()
    await expect(model).toHaveValue("mistral/voxtral-mini-tts-3")
    await expect(voice).toHaveValue("")

    await model.selectOption({ label: "Other…" })
    await card.getByLabel(/^Name of the model/).fill("elevenlabs/eleven_v3")
    await voice.selectOption({ label: "Other…" })
    await card.getByLabel("The voice's id").fill("my-own-voice")
    await save()
    await expect(model).toHaveValue("elevenlabs/eleven_v3")
    await expect(voice).toHaveValue("my-own-voice")
    expect(await page.content()).not.toContain(VALUE)
  } finally {
    orq.closeAllConnections()
    await new Promise((resolve) => orq.close(resolve))
  }

  // Added anew, so PCP asks anew, and Orq does not answer.
  await clickHydrated(card.getByRole("button", { name: "Remove" }))
  await expect(card).toHaveCount(0)
  await add()
  await expect(card.getByText(/could not be loaded/)).toBeVisible()
  await model.selectOption({ label: "ElevenLabs Multilingual v2" })
  await save()
  await expect(model).toHaveValue("elevenlabs/eleven_multilingual_v2")
  await clickHydrated(card.getByRole("button", { name: "Remove" }))
  await expect(card).toHaveCount(0)
})

test("an API endpoint at Orq's address has the same lists", async ({
  page,
}) => {
  const NAME = `Orq router ${RUN}`
  const orq = await startOrq()

  try {
    await page.goto("/servers/endpoints/new")
    await clickHydrated(
      page.getByRole("button", { name: "Upload a file instead" }),
    )
    await page.getByLabel("Schema file").setInputFiles({
      name: "orq.json",
      mimeType: "application/json",
      buffer: Buffer.from(
        JSON.stringify({
          openapi: "3.0.3",
          info: { title: "Orq", version: "1" },
          servers: [{ url: "https://my.orq.ai/v3/router" }],
          paths: {
            "/audio/speech": {
              post: { operationId: "speak", responses: { 200: {} } },
            },
          },
        }),
      ),
    })
    await page.getByLabel("Name", { exact: true }).fill(NAME)
    await chooseSegment(page, "Secret in a header")
    await page
      .getByLabel("Secret", { exact: true })
      .selectOption({ label: SECRET })
    await openMoreOptions(page)
    await page
      .getByLabel("Base URL (optional)")
      .fill("https://my.orq.ai/v3/router")
    await page.getByLabel("Read-only").uncheck()
    await page.getByRole("button", { name: "Add endpoint" }).click()
    await expect(page.getByRole("heading", { name: NAME })).toBeVisible()

    await page.goto("/settings/voice")
    const row = page.getByTestId("voice-candidate").filter({ hasText: NAME })
    const offered = row.getByLabel("Model", { exact: true })
    // The one that is turned on, to start with.
    await expect(offered).toHaveValue("elevenlabs/eleven_v4_turbo")
    await offered.selectOption("mistral/voxtral-mini-tts-3")
    await expect(row.getByText(/does not list this model/)).toBeVisible()
    await row.getByRole("button", { name: "Use for voice" }).click()

    const card = page.getByTestId("voice-provider").filter({ hasText: NAME })
    const model = card.getByLabel("Model", { exact: true })
    await expect(model).toHaveValue("mistral/voxtral-mini-tts-3")
    await model.selectOption("elevenlabs/eleven_v4_turbo")
    await card.getByLabel("Voice (optional)").selectOption({ label: "George" })
    await card.getByRole("button", { name: "Save" }).click()
    await expect(card.getByText("Saved.")).toBeVisible()
    await page.reload()
    await expect(model).toHaveValue("elevenlabs/eleven_v4_turbo")
    await expect(card.getByLabel("Voice (optional)")).toHaveValue("george")

    page.once("dialog", (dialog) => dialog.accept())
    await clickHydrated(card.getByRole("button", { name: "Remove" }))
    await expect(card).toHaveCount(0)
  } finally {
    orq.closeAllConnections()
    await new Promise((resolve) => orq.close(resolve))
  }
})

test("a gateway for plain chats is added, changed and removed", async ({
  page,
}) => {
  const NAME = `Chats ${RUN}`
  const ADDRESS = `https://chat-${RUN}.example.com/v1`
  await page.goto("/settings/voice")
  const form = page.getByRole("form", { name: "Add a chat gateway" })
  await clickHydrated(form.getByRole("radio", { name: "Another" }))
  await form.getByLabel("Name", { exact: true }).fill(NAME)
  await form.getByLabel("Address").fill("http://192.168.1.4/v1")
  await form.getByLabel("API key", { exact: true }).selectOption({
    label: SECRET,
  })
  await form.getByRole("button", { name: "Add", exact: true }).click()
  await expect(form.getByText(/must start with https/)).toBeVisible()
  await expect(form.getByRole("radio", { name: "Another" })).toBeChecked()
  await form.getByLabel("Address").fill(`${ADDRESS}/chat/completions`)
  await form.getByRole("button", { name: "Add", exact: true }).click()

  const card = page.getByTestId("chat-gateway").filter({ hasText: NAME })
  await expect(card.getByText(ADDRESS)).toBeVisible()
  await expect(card.getByRole("link", { name: SECRET })).toBeVisible()
  await expect(page.getByText("PCP keeps no plain chats.")).toBeVisible()
  expect(await page.content()).not.toContain(VALUE)

  await clickHydrated(card.getByLabel("Model (optional)"))
  await card.getByLabel("Model (optional)").fill("small-1")
  await card.getByRole("button", { name: "Save" }).click()
  await expect(card.getByText("Saved.")).toBeVisible()
  await page.reload()
  await expect(card.getByLabel("Model (optional)")).toHaveValue("small-1")

  // Its model may also decide about a line that waits in a call.
  const lines = page.getByRole("form", {
    name: "When you add something in a call",
  })
  await lines.getByLabel("Ask a model at").selectOption({ label: NAME })
  await lines.getByLabel("Fast model").fill("fast-1")
  await lines.getByLabel("The model decides from (%)").fill("85")
  await lines.getByRole("button", { name: "Save" }).click()
  await expect(lines.getByText("Saved.")).toBeVisible()
  await page.reload()
  await expect(lines.getByLabel("Fast model")).toHaveValue("fast-1")
  await expect(lines.getByLabel("The model decides from (%)")).toHaveValue("85")
  await expect(lines.getByText("Nothing was checked yet.")).toBeVisible()

  page.once("dialog", (dialog) => dialog.accept())
  await clickHydrated(card.getByRole("button", { name: "Remove" }))
  await expect(card).toHaveCount(0)
})

test("tunes what a call goes by, and measures calls only once turned on", async ({
  page,
}) => {
  await page.goto("/settings/voice")
  await page.getByRole("link", { name: /^Tuning/ }).click()
  await expect(page).toHaveURL(/\/settings\/voice\/tuning$/)

  const measure = page.getByRole("switch", { name: "Measure my calls" })
  await expect(measure).not.toBeChecked()
  await clickHydrated(measure)
  await expect(measure).toBeChecked()
  await expect(page.getByText(/Nothing was measured yet/)).toBeVisible()

  const values = page.getByRole("form", { name: "PCP", exact: true })
  const silence = values.getByLabel("Your phone fills a silence (s)")
  await expect(silence).toHaveValue("2")
  await silence.fill("2.5")
  await values.getByRole("button", { name: "Save" }).click()
  await expect(values.getByText("Saved.")).toBeVisible()
  await page.reload()
  await expect(silence).toHaveValue("2.5")
  await clickHydrated(page.getByText("What was changed"))
  await expect(
    page.getByText(/from the default to 2.5 s, by you/),
  ).toBeVisible()

  await silence.fill("")
  await values.getByRole("button", { name: "Save" }).click()
  await expect(silence).toHaveValue("2")
  await clickHydrated(measure)
  await expect(measure).not.toBeChecked()
})

test("the plugins page offers a voice to run, and the way to choose one", async ({
  page,
}) => {
  await page.goto("/plugins/voice")
  await expect(
    page.getByRole("heading", { name: "Kokoro", exact: true }),
  ).toBeVisible()
  await page.getByRole("link", { name: "Open Settings → Voice" }).click()
  await expect(page).toHaveURL(/\/settings\/voice$/)
})
