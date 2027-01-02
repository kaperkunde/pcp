import { describe, expect, it } from "vitest"

import {
  isProgramTool,
  ownToolMissing,
  parseBuiltinTools,
  PROGRAM_TOOL_NAMES,
  PROGRAM_TOOLS,
  storeBuiltinTools,
  tokenHasOwnTool,
} from "./program-tools"

describe("PCP's own tools a program may call", () => {
  it("is exactly this list, the data tools: no admin or owner tool among them", () => {
    expect([...PROGRAM_TOOL_NAMES]).toEqual([
      "web_search",
      "web_fetch",
      "read_image",
      "convert_document",
      "describe_image",
      "edit_pdf",
      "generate_image",
      "list_folder",
      "find_files",
      "get_file",
      "save_file",
      "make_folder",
      "move",
    ])

    for (const admin of [
      "register_server",
      "propose_tool_access",
      "list_token_groups",
      "propose_token_group",
      "rename_token",
      "revoke_token",
      "propose_server_limits",
      "change_sign_in",
      "get_service",
      "change_service",
      "list_repositories",
      "link_repository",
      "unlink_repository",
      "sync_repository",
      "change_server",
      "remove_server",
      "clear_sites",
      "get_settings",
      "propose_settings_change",
      "update_endpoint",
      "get_endpoint",
      "list_wrappers",
      "create_wrapper",
      "update_wrapper",
      "delete_wrapper",
      "request_secret",
      "edit_secret",
      "rotate_secret",
      "change_secret_scope",
      "delete_secret",
      "list_secrets",
      "memory",
      "read_memory",
      "update_pcp",
      "check_permission",
      "withdraw_request",
      "share_file",
      "publish_page",
      "list_pages",
      "share_result",
      "receive_file",
      "create_upload_link",
      "read_result",
      "delete",
    ]) {
      expect(isProgramTool(admin), admin).toBe(false)
    }
  })

  it("has words for each, and no tool twice", () => {
    expect(new Set(PROGRAM_TOOL_NAMES).size).toBe(PROGRAM_TOOLS.length)

    for (const tool of PROGRAM_TOOLS) {
      expect(tool.label, tool.name).not.toBe("")
    }
  })

  it("is a token's exactly when it can call the tool itself: web_search with Search the web, web_fetch with Read web pages, the rest always", () => {
    const off = { webFetch: false, builtinTools: [] }
    const on = { webFetch: true, builtinTools: ["web_search"] }

    expect(tokenHasOwnTool(off, "web_search")).toBe(false)
    expect(tokenHasOwnTool(off, "web_fetch")).toBe(false)
    expect(tokenHasOwnTool(on, "web_search")).toBe(true)
    expect(tokenHasOwnTool(on, "web_fetch")).toBe(true)

    for (const name of PROGRAM_TOOL_NAMES.filter(
      (each) => each !== "web_search" && each !== "web_fetch",
    )) {
      expect(tokenHasOwnTool(off, name), name).toBe(true)
    }

    expect(tokenHasOwnTool(on, "register_server")).toBe(false)
    expect(ownToolMissing("web_search")).toMatch(
      /"Search the web" under Can also/,
    )
    expect(ownToolMissing("web_fetch")).toMatch(
      /"Read web pages" under Can also/,
    )
  })

  it("reads a stored choice as Search the web only: the boxes it once held are ignored", () => {
    expect(parseBuiltinTools("[]")).toEqual([])
    expect(parseBuiltinTools("not json")).toEqual([])
    expect(parseBuiltinTools({})).toEqual([])
    expect(
      parseBuiltinTools(
        JSON.stringify(["move", "register_server", "web_search", "move", 4]),
      ),
    ).toEqual(["web_search"])
    expect(parseBuiltinTools('["web_fetch","get_file"]')).toEqual([])
    expect(storeBuiltinTools(["web_fetch", "memory"])).toBe("[]")
    expect(storeBuiltinTools(["web_search", "web_search", "move"])).toBe(
      '["web_search"]',
    )
  })
})
