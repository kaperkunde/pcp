import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createApiToken } from "./api-tokens"
import type { VaultContext } from "./context"
import { ownToolReach } from "./own-tool-reach"
import { PROGRAM_TOOL_NAMES } from "./program-tools"
import { ensureOwnStore } from "./storage/roots"
import { scratchDatabase } from "./test-db"
import { writeVisionConfig } from "./capabilities/vision"
import { setupVault } from "./vault"

// The token page's list of PCP's own tools: whether the token can call
// each, by the gateway's rules (program-tools.ts tokenHasOwnTool, a store
// among its servers, a provider among their tools).

let cleanup: () => Promise<void>
let ctx: VaultContext

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({
    name: "Ada",
    password: "correct horse battery staple",
  })
})

afterEach(async () => {
  await cleanup()
})

const byName = (list: Awaited<ReturnType<typeof ownToolReach>>) =>
  Object.fromEntries(list.map((tool) => [tool.name, tool]))

describe("PCP's own tools on a token's page", () => {
  it("lists every one, and says which switch the web ones wait for", async () => {
    const { id } = await createApiToken(ctx, {
      name: "Plain",
      allowAllServers: true,
    })
    const tools = byName(await ownToolReach(ctx, id))

    expect(Object.keys(tools)).toEqual([...PROGRAM_TOOL_NAMES])
    expect(tools.web_search).toMatchObject({
      canCall: false,
      note: "Turn on Search the web",
    })
    expect(tools.web_fetch).toMatchObject({
      canCall: false,
      note: "Turn on Read web pages",
    })
    // No reader, converter, PDF editor or image provider among its servers.
    for (const name of [
      "read_image",
      "convert_document",
      "describe_image",
      "edit_pdf",
      "generate_image",
    ]) {
      expect(tools[name]!.canCall, name).toBe(false)
      expect(tools[name]!.note, name).toMatch(/among its servers$/)
    }
  })

  it("can call the store tools where it reaches a store, and the web ones once switched on", async () => {
    await ensureOwnStore(ctx)
    const all = await createApiToken(ctx, {
      name: "All",
      allowAllServers: true,
      webFetch: true,
      builtinTools: ["web_search"],
    })
    const tools = byName(await ownToolReach(ctx, all.id))

    expect(tools.web_search!.canCall).toBe(true)
    expect(tools.web_fetch!.canCall).toBe(true)
    for (const name of ["list_folder", "get_file", "save_file", "move"]) {
      expect(tools[name]).toMatchObject({
        canCall: true,
        note: "In PCP files",
      })
    }

    // A token that reaches no server: it searches, and reaches no store.
    const searcher = await createApiToken(ctx, {
      name: "Searcher",
      allowAllServers: false,
      serverIds: [],
      builtinTools: ["web_search"],
    })
    const its = byName(await ownToolReach(ctx, searcher.id))

    expect(its.web_search!.canCall).toBe(true)
    expect(its.list_folder).toMatchObject({
      canCall: false,
      note: "No store among its servers",
    })
  })

  it("can call describe_image through the image model the owner chose, with no tool of its own", async () => {
    const { id } = await createApiToken(ctx, {
      name: "Plain",
      allowAllServers: true,
    })

    expect(byName(await ownToolReach(ctx, id)).describe_image).toMatchObject({
      canCall: false,
    })

    await writeVisionConfig(ctx, {
      provider: "custom",
      url: "https://llm.example.com/v1",
      model: "vision-test",
      secretId: null,
    })

    expect(byName(await ownToolReach(ctx, id)).describe_image).toMatchObject({
      canCall: true,
      note: "With the model on Settings → Image understanding",
    })
  })
})
