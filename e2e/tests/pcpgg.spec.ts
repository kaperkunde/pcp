import { expect, test } from "@playwright/test"

import { clickHydrated } from "../lib/ui"

// The pcp.gg panel in Settings through a failed connection: nothing answers
// where PCP looks for pcp.gg during the suite (E2E_PCPGG_RELAY_URL), so the
// connection fails. The panel then shows one state, Failed, with the reason
// and Try again; the key the owner typed and the tick stay through every
// attempt and a page refresh, and Disconnect goes back to the start.
test.describe.configure({ mode: "serial" })

const KEY = "pcpgg_e2e_0123456789abcdefghijklmnop"

test("a failed connection keeps the key and the tick across retries", async ({
  page,
}) => {
  await page.goto("/settings#pcpgg")
  const panel = page.locator("#pcpgg")
  // The row, with its grey line (the summary is beside the panel, not in it).
  const row = page.getByRole("group").filter({ has: panel }).last()
  const form = panel.getByRole("form", { name: "pcp.gg" })

  // Not connected: the form, and nothing to disconnect.
  await expect(row.getByText("Not connected", { exact: true })).toBeVisible()
  await expect(
    panel.getByRole("button", { name: "Disconnect from pcp.gg" }),
  ).toBeHidden()

  await form.getByLabel("Connection key").fill(KEY)
  await form.getByLabel(/I accept the/).check()
  await clickHydrated(form.getByRole("button", { name: "Connect to pcp.gg" }))

  // Failed, with the reason and one way on.
  await expect(row.getByText(/^Failed/).first()).toBeVisible()
  await expect(panel.getByRole("alert")).toBeVisible()
  await expect(form.getByLabel("Connection key")).toHaveValue(KEY)
  await expect(form.getByLabel(/I accept the/)).toBeChecked()
  await expect(
    panel.getByRole("button", { name: "Try again", exact: true }),
  ).toBeVisible()
  await expect(
    panel.getByRole("button", { name: "Save and connect" }),
  ).toBeHidden()
  await expect(
    panel.getByRole("button", { name: "Try again now" }),
  ).toBeHidden()

  // Trying again fails again, and still nothing is typed again.
  await clickHydrated(panel.getByRole("button", { name: "Try again" }))
  await expect(row.getByText(/^Failed/).first()).toBeVisible()
  await expect(form.getByLabel("Connection key")).toHaveValue(KEY)
  await expect(form.getByLabel(/I accept the/)).toBeChecked()

  // After a refresh the saved key is kept (by its start), and so is the tick.
  await page.reload()
  await expect(panel.getByText(/Saved: pcpgg_e2e/)).toBeVisible()
  await expect(panel.getByLabel(/I accept the/)).toBeChecked()

  // Disconnecting is the way back to the start.
  page.once("dialog", (dialog) => dialog.accept())
  await clickHydrated(
    panel.getByRole("button", { name: "Disconnect from pcp.gg" }),
  )
  await expect(row.getByText("Not connected", { exact: true })).toBeVisible()
  await expect(panel.getByLabel("Connection key")).toHaveValue("")
  await expect(panel.getByLabel(/I accept the/)).not.toBeChecked()
})
