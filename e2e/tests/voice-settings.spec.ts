import { expect, test } from "@playwright/test"

import { addSecret, clickHydrated } from "../lib/ui"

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
