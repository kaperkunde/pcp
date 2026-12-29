import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  createApiToken,
  getApiToken,
  renameApiToken,
  resolveApiToken,
  revokeApiToken,
} from "./api-tokens"
import type { VaultContext } from "./context"
import { db } from "./db"
import { buildGatewayServer } from "./gateway"
import { decidePermission, getPermissionView } from "./permissions"
import { scratchDatabase } from "./test-db"
import { entryCall } from "./test-handles"
import { setupVault } from "./vault"

// rename_token and revoke_token: each asks the owner and makes only what
// they were shown, while the token is still so.

const PUBLIC_URL = "http://localhost:3000"

let cleanup: () => Promise<void>
let ctx: VaultContext
let client: Client
let asker: { id: string; token: string }
let other: { id: string; token: string }

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  asker = await createApiToken(ctx, { name: "Claude", allowAllServers: true })
  other = await createApiToken(ctx, { name: "Laptop", allowAllServers: true })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await buildGatewayServer(
    { ...(await resolveApiToken(asker.token))!, publicUrl: PUBLIC_URL },
    [],
  ).connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
})

afterEach(async () => {
  await client.close()
  await cleanup()
})

async function call(tool: string, args: Record<string, unknown>) {
  const result = await client.callTool(
    entryCall(tool, { reason: "Tidying up.", ...args }),
  )
  return { isError: result.isError === true, text: JSON.stringify(result) }
}

async function newest() {
  const { id } = await db().permissionRequest.findFirstOrThrow({
    orderBy: { createdAt: "desc" },
  })
  return (await getPermissionView(ctx, id, { publicUrl: PUBLIC_URL }))!
}

const allow = (id: string) =>
  decidePermission(ctx, id, "allow_once", { publicUrl: PUBLIC_URL })
const nameOf = async (id: string) => (await getApiToken(ctx, id))!.name

describe("rename_token", () => {
  it("asks, and changes the name alone", async () => {
    const asked = await call("rename_token", {
      token: "Laptop",
      name: "Work laptop",
    })
    expect(asked.text).toContain("Not done yet")
    expect(await nameOf(other.id)).toBe("Laptop")

    const view = await newest()
    expect(view).toMatchObject({
      kind: "token_change",
      title: 'Rename the token "Laptop"?',
    })
    expect(view.lines.join("\n")).toContain("Name: Laptop → Work laptop")
    expect(view.lines.join("\n")).toContain("Tidying up.")
    expect(view.decisions.map((each) => each.label)).toEqual([
      "Rename it",
      "Not now",
    ])

    expect((await allow(view.id)).isError).not.toBe(true)
    expect(await nameOf(other.id)).toBe("Work laptop")
    expect(await resolveApiToken(other.token)).not.toBeNull()
  })

  it("refuses before asking what cannot be", async () => {
    for (const [args, says] of [
      [{ token: "Nobody", name: "X" }, "list_token_groups"],
      [{ token: "Laptop", name: "Claude" }, "already"],
      [{ token: "Laptop", name: " " }, "1 to 80"],
      [{ token: "Laptop", name: "a\u200bb" }, "does not show"],
      [{ token: "Laptop", name: "x".repeat(81) }, "80"],
    ] as const) {
      const refused = await call("rename_token", args)
      expect(refused.isError, says).toBe(true)
      expect(refused.text).toContain(says)
    }

    expect(
      (await call("rename_token", { token: "Laptop", name: "Laptop" })).text,
    ).toContain("Nothing to propose")
    expect(await db().permissionRequest.count()).toBe(0)
  })

  it("changes nothing once the token has another name", async () => {
    await call("rename_token", { token: "Laptop", name: "Work" })
    await renameApiToken(ctx, other.id, "Home")

    const view = await newest()
    expect(view.warning).toContain("would change nothing")
    expect((await allow(view.id)).isError).toBe(true)
    expect(await nameOf(other.id)).toBe("Home")
  })
})

describe("revoke_token", () => {
  it("asks, and ends the token on the yes", async () => {
    await call("revoke_token", { token: "Laptop" })
    expect(await resolveApiToken(other.token)).not.toBeNull()

    const view = await newest()
    expect(view.title).toBe('Revoke the token "Laptop"?')
    expect(view.warning).toContain("cannot be undone")
    expect(view.decisions[0]!.label).toBe("Revoke it")

    expect((await allow(view.id)).isError).not.toBe(true)
    expect(await resolveApiToken(other.token)).toBeNull()
    expect(await resolveApiToken(asker.token)).not.toBeNull()
  })

  it("says so when it is the asking token, and can end that too", async () => {
    await call("revoke_token", { token: "Claude" })
    const view = await newest()
    expect(view.lines.join("\n")).toContain("the assistant that asks this")
    expect((await allow(view.id)).isError).not.toBe(true)
    expect(await resolveApiToken(asker.token)).toBeNull()
  })

  it("leaves the phone out, and one revoked meanwhile as it is", async () => {
    await call("revoke_token", { token: "Laptop" })
    const { id } = await newest()
    await revokeApiToken(ctx, other.id)
    expect((await allow(id)).isError).toBe(true)

    await db().apiToken.update({
      where: { id: asker.id },
      data: { voiceDevice: true },
    })
    expect((await call("revoke_token", { token: "Claude" })).text).toContain(
      "No token is called",
    )
  })
})
