import { describe, expect, it } from "vitest"

import { LOG_NAME_CHARS } from "./log-limits"
import {
  clientPrefixed,
  descriptionLead,
  describeOwnTool,
  leftOutNote,
  listTools,
  normalName,
  pcpToolNote,
  rankEverything,
  searchEverything,
  searchTools,
  SEARCH_CUTOFF,
  SEARCH_LIMIT,
  semanticKey,
  stem,
  summarize,
  synonymsOf,
  tokenize,
  type ListedTool,
  type PcpToolCandidate,
  type ToolCandidate,
} from "./search"

const tools: ToolCandidate[] = [
  {
    server: "github",
    serverName: "GitHub",
    serverDescription: "Code hosting: repositories, issues and pull requests.",
    name: "create_issue",
    title: "Create an issue",
    description: "Open a new issue in a repository.",
  },
  {
    server: "github",
    serverName: "GitHub",
    serverDescription: "Code hosting: repositories, issues and pull requests.",
    name: "list_pull_requests",
    title: null,
    description: "List pull requests in a repository, newest first.",
  },
  {
    server: "notion",
    serverName: "Notion",
    serverDescription: "Notes and databases.",
    name: "searchPages",
    title: "Search pages",
    description: "Full-text search over the workspace's pages.",
  },
  {
    server: "mail",
    serverName: "Mail",
    serverDescription: "The owner's mailbox.",
    name: "send",
    title: "Send an email",
    description:
      "Sends an email. Asks for confirmation on large recipient lists.",
  },
]

describe("searchTools", () => {
  it("finds a tool by what it does, not only by its name", () => {
    expect(searchTools(tools, "open a github issue")[0]?.name).toBe(
      "create_issue",
    )
    expect(searchTools(tools, "send email")[0]?.name).toBe("send")
    expect(searchTools(tools, "pull requests")[0]?.name).toBe(
      "list_pull_requests",
    )
  })

  it("splits camelCase names and stems plurals", () => {
    expect(searchTools(tools, "page search")[0]?.name).toBe("searchPages")
    expect(searchTools(tools, "issues")[0]?.name).toBe("create_issue")
  })

  it("ranks an exact name first and scopes to a server", () => {
    expect(searchTools(tools, "github/create_issue")[0]?.name).toBe(
      "create_issue",
    )
    const scoped = searchTools(tools, "list", { server: "notion" })
    expect(scoped.every((match) => match.server === "notion")).toBe(true)
  })

  it("ranks a tool whose title the query gives exactly first, among many alike", () => {
    // GitHub's REST API (#141): "Update a repository" is repos_update, with
    // dozens of "Update … repository …" operations beside it.
    const api = (name: string, title: string): ToolCandidate => ({
      server: "github-rest",
      serverName: "GitHub REST",
      serverDescription: "GitHub's whole REST API.",
      name,
      title,
      description: title,
    })
    const many = [
      api(
        "copilot_update-repository-code-review-settings",
        "Update Copilot code review settings for a repository",
      ),
      api(
        "dependabot_update-repository-access-for-org",
        "Updates Dependabot's repository access list for an organization",
      ),
      api(
        "security-advisories_update-repository-advisory",
        "Update a repository security advisory",
      ),
      api("repos_update", "Update a repository"),
      api("repos_update-invitation", "Update a repository invitation"),
    ]

    expect(searchTools(many, "Update a repository")[0]?.name).toBe(
      "repos_update",
    )
  })

  it("lists everything, in order, for an empty query", () => {
    const all = searchTools(tools, "  ", { limit: 10 })
    expect(all.map((match) => `${match.server}/${match.name}`)).toEqual([
      "github/create_issue",
      "github/list_pull_requests",
      "mail/send",
      "notion/searchPages",
    ])
    expect(searchTools(tools, "", { limit: 2 })).toHaveLength(2)
  })

  it("finds a tool by a synonym, below one that says the word", () => {
    const docs: ToolCandidate[] = [
      {
        server: "drive",
        serverName: "Drive",
        serverDescription: "",
        name: "upload_document",
        title: null,
        description: "Upload a document.",
      },
      {
        server: "drive",
        serverName: "Drive",
        serverDescription: "",
        name: "upload_file",
        title: null,
        description: "Upload a file.",
      },
    ]

    expect(searchTools(docs, "upload a file").map((m) => m.name)).toEqual([
      "upload_file",
      "upload_document",
    ])
    expect(searchTools(docs, "documents")[0]?.name).toBe("upload_document")
    expect(searchTools(docs, "documents")).toHaveLength(2)
  })

  it("drops tools that match nothing", () => {
    expect(searchTools(tools, "kubernetes")).toEqual([])
  })
})

describe("helpers", () => {
  it("tokenizes names the way people type them", () => {
    expect(tokenize("listPullRequests")).toEqual(["list", "pull", "requests"])
    expect(tokenize("create_issue v2")).toEqual(["create", "issue", "v2"])
  })

  it("stems a word's forms to one (#61)", () => {
    const same = (...words: string[]) =>
      expect(new Set(words.map(stem)).size, words.join(" ")).toBe(1)

    same("store", "stores", "stored", "storing", "storage")
    same("launch", "launches", "launched", "launching")
    same("run", "runs", "running", "ran")
    same("create", "creates", "created", "creating")
    same("issue", "issues")
    same("file", "files")
    same("deploy", "deployed", "deployment", "deployments")
    same("keep", "keeps", "kept")
    same("embed", "embedded", "embedding", "embeddings")
    // Words that only look like a form keep their meaning.
    expect(stem("string")).toBe("string")
    expect(stem("status")).toBe("status")
    expect(stem("access")).toBe("access")
    expect(stem("file")).not.toBe(stem("filter"))
  })

  it("knows a few words people use for the same task", () => {
    expect(synonymsOf(stem("container"))).toContain(stem("docker"))
    expect(synonymsOf(stem("launch"))).toEqual(
      expect.arrayContaining([stem("start"), stem("run"), stem("deploy")]),
    )
    expect(synonymsOf(stem("document"))).toContain(stem("file"))
    expect(synonymsOf(stem("kubernetes"))).toEqual([])
  })

  it("reads a description's lead up to its first clause", () => {
    expect(
      descriptionLead("Share a kept file, to store it: a link. More."),
    ).toBe("Share a kept file, to store it")
    expect(descriptionLead("Fetch https://x.example; then more")).toBe(
      "Fetch https://x.example",
    )
    expect(descriptionLead("One line\nanother")).toBe("One line")
  })

  it("summarizes to one sentence within the limit", () => {
    expect(summarize("Sends an email. Asks for confirmation.")).toBe(
      "Sends an email.",
    )
    expect(summarize("x".repeat(200), 50)).toHaveLength(50)
    expect(summarize("First line\nSecond line")).toBe("First line")
  })
})

describe("listTools", () => {
  const many: ListedTool[] = Array.from({ length: 5 }, (_, index) => ({
    name: `tool_${5 - index}`,
    title: null,
    description: `Does thing ${5 - index}.`,
    access: index === 0 ? "allowed" : "ask",
  }))

  it("names every tool by name order, with its level", () => {
    expect(listTools("porkbun", many).split("\n")).toEqual([
      "porkbun: 5 tools, 1 allowed and 4 ask the owner first.",
      "porkbun/tool_1 [ask] — Does thing 1.",
      "porkbun/tool_2 [ask] — Does thing 2.",
      "porkbun/tool_3 [ask] — Does thing 3.",
      "porkbun/tool_4 [ask] — Does thing 4.",
      "porkbun/tool_5 [allowed] — Does thing 5.",
    ])
  })

  it("names each tool's tier and the entry that runs it, when it has one", () => {
    expect(
      listTools("porkbun", [
        {
          name: "delete_domain",
          title: null,
          description: "Deletes a domain.",
          access: "ask",
          tier: "destructive",
        },
        {
          name: "list_domains",
          title: null,
          description: "Lists domains.",
          access: "allowed",
          tier: "read",
        },
      ]).split("\n"),
    ).toEqual([
      "porkbun: 2 tools, 1 allowed and 1 ask the owner first.",
      "porkbun/delete_domain [ask, destructive: execute_destructive] — Deletes a domain.",
      "porkbun/list_domains [allowed, read: execute_read] — Lists domains.",
    ])
  })

  it("pages through a long list without losing a tool", () => {
    const first = listTools("porkbun", many, { size: 2 }).split("\n")
    expect(first[0]).toContain("These are 1–2.")
    expect(first.at(-1)).toBe("More: call list_tools again with offset 2.")

    const seen = [0, 2, 4].flatMap((offset) =>
      listTools("porkbun", many, { offset, size: 2 })
        .split("\n")
        .filter((line) => line.startsWith("porkbun/")),
    )
    expect(seen).toHaveLength(5)
    expect(listTools("porkbun", many, { offset: 4, size: 2 })).not.toContain(
      "More:",
    )
  })

  it("says so for an empty server or an offset past the end", () => {
    expect(listTools("porkbun", [])).toBe("porkbun has no tools you can see.")
    expect(listTools("porkbun", many, { offset: 5 })).toContain(
      "nothing from offset 5",
    )
  })
})

describe("searchEverything", () => {
  const skills = [
    {
      name: "release-notes",
      description: "Write release notes from the merged pull requests.",
    },
    {
      name: "weekly-review",
      description: "Go through the week with the owner.",
    },
  ]
  const memories = [
    {
      path: "/memories/shared/releases.md",
      text: "# Releases\nWe release on Tuesdays.\nRelease notes go in CHANGELOG.md.",
    },
    { path: "/memories/units.md", text: "Metric units." },
  ]

  it("ranks tools, skills and memories by one score, each with its ref", () => {
    const results = searchEverything(
      { tools, skills, memories },
      "release notes",
    )

    expect(results.map((result) => result.ref).slice(0, 2)).toEqual([
      "skill:release-notes",
      "/memories/shared/releases.md",
    ])
    expect(results[0]).toMatchObject({
      kind: "skill",
      description: "Write release notes from the merged pull requests.",
    })
    // A memory's line is the one that says most of what was asked about.
    expect(results[1]).toMatchObject({
      kind: "memory",
      description: "Release notes go in CHANGELOG.md.",
    })

    const pulls = searchEverything(
      { tools, skills, memories },
      "pull requests",
    ).map((result) => `${result.kind} ${result.ref}`)
    // The skill only mentions them in passing: well under the best match.
    expect(pulls).toEqual(["tool github/list_pull_requests"])
  })

  it("keeps to one kind, or to one server's tools", () => {
    const query = "release notes pull requests"

    expect(
      searchEverything({ tools, skills, memories }, query, {
        kind: "skill",
      }).map((result) => result.kind),
    ).toEqual(["skill"])
    expect(
      searchEverything({ tools, skills, memories }, query, {
        server: "github",
      }).every((result) => result.ref.startsWith("github/")),
    ).toBe(true)
  })

  it("lists the skills, then the tools, for a query with nothing to rank by", () => {
    const results = searchEverything({ tools, skills, memories }, "the", {
      limit: 3,
    })

    expect(results.map((result) => result.ref)).toEqual([
      "skill:release-notes",
      "skill:weekly-review",
      "github/create_issue",
    ])
  })
})

describe("PCP's own tools in search (#41)", () => {
  // As the field report had them: a server whose description says it hosts
  // PCP, tools named like PCP's on other servers, and PCP's own.
  const upstream: ToolCandidate[] = [
    {
      server: "bazzite",
      serverName: "Bazzite",
      serverDescription:
        "My local gaming machine runs my arr stack, as well as hosts this PCP server",
      name: "run_command",
      title: "Run a command",
      description: "Run one command on the machine and answer its output.",
    },
    {
      server: "coolify",
      serverName: "Coolify",
      serverDescription: "Deployments.",
      name: "check-server-registry-login",
      title: null,
      description: "Check whether a server is logged in to a registry.",
    },
    {
      server: "porkbun",
      serverName: "Porkbun",
      serverDescription: "Domains.",
      name: "check_domain",
      title: "Check a domain",
      description: "Check whether a domain is free, and its price.",
    },
  ]
  const pcp: PcpToolCandidate[] = [
    {
      name: "check_permission",
      title: "Check a permission request",
      description:
        "Whether the owner has answered a request, and its answer once they have.",
    },
    {
      name: "withdraw_request",
      title: "Withdraw a request",
      description: "Take back a request you no longer need.",
    },
    {
      name: "run_code",
      title: "Run code",
      description: "Run a program that calls the owner's tools.",
    },
    {
      name: "delete_wrapper",
      title: "Delete a wrapper",
      description:
        "Propose deleting a wrapper on PCP's page; call check_permission once the owner says they answered.",
    },
  ]
  const refs = (query: string, options = {}) =>
    searchEverything({ tools: upstream, pcp }, query, options).map(
      (result) => `${result.kind} ${result.ref}`,
    )

  it("ranks an exact name first, PCP's own tools included", () => {
    expect(refs("check_permission PCP")[0]).toBe("pcp check_permission")
    expect(refs("run_code")[0]).toBe("pcp run_code")
    expect(refs("withdraw")[0]).toBe("pcp withdraw_request")
    expect(refs("porkbun/check_domain")[0]).toBe("tool porkbun/check_domain")
  })

  it("matches a name whatever its case and separators", () => {
    expect(normalName("Check-Permission")).toBe("check_permission")
    expect(normalName("checkPermission")).toBe("check_permission")
    expect(refs("Check permission")[0]).toBe("pcp check_permission")
    expect(refs("check server registry login")[0]).toBe(
      "tool coolify/check-server-registry-login",
    )
    expect(refs("coolify/check_server_registry_login")[0]).toBe(
      "tool coolify/check-server-registry-login",
    )
  })

  it("takes an app's prefix off a name", () => {
    expect(refs("mcp__PCP_Bazzite__run_code")[0]).toBe("pcp run_code")
    expect(refs("mcp__claude_ai_PCP__withdraw_request")[0]).toBe(
      "pcp withdraw_request",
    )
    expect(
      clientPrefixed("mcp__PCP_Bazzite__run_code", ["run_code", "search"]),
    ).toEqual({ prefix: "mcp__PCP_Bazzite__", name: "run_code" })
    expect(clientPrefixed("run_code", ["run_code"])).toBeNull()
    expect(clientPrefixed("mcp__PCP__nothing", ["run_code"])).toBeNull()
  })

  it("does not let a server described as PCP outrank the tools a word names", () => {
    const pcpRun = refs("PCP run")
    expect(pcpRun[0]).toBe("pcp run_code")
    expect(pcpRun.indexOf("tool bazzite/run_command")).toBeGreaterThan(0)

    // Words only a server's description has still find its tools.
    expect(refs("arr stack")).toEqual(["tool bazzite/run_command"])
    expect(searchTools(upstream, "PCP")[0]?.name).toBe("run_command")
  })

  it("says how to call one of PCP's own tools, and finds it by name, not its description", () => {
    const [first] = searchEverything(
      { tools: upstream, pcp },
      "check_permission",
    )
    expect(first).toMatchObject({
      kind: "pcp",
      ref: "check_permission",
      title: "Check a permission request",
    })
    expect(
      first!.description.endsWith(pcpToolNote("check_permission", first!.tier)),
    ).toBe(true)

    // delete_wrapper's description names check_permission; its name does not.
    expect(refs("owner answered")).not.toContain("pcp delete_wrapper")
    expect(refs("check_permission PCP")).not.toContain("pcp delete_wrapper")
  })

  it("finds one of PCP's tools by what its description's lead says it is for (#61)", () => {
    const own: PcpToolCandidate[] = [
      ...pcp,
      {
        name: "share_result",
        title: "Download a kept file by link",
        description:
          "Share a kept file to your computer, to store, move or download a file there: a download link. Anyone holding it can use it; the owner sees it.",
      },
    ]
    const found = (query: string) =>
      searchEverything({ tools: upstream, pcp: own }, query).map(
        (result) => result.ref,
      )

    expect(found("store a file")[0]).toBe("share_result")
    expect(found("move documents")).toContain("share_result")
    // Not by a word further on, which says how it works.
    expect(found("anyone holding")).not.toContain("share_result")
  })

  it("finds the secret tools by the task their leads say", () => {
    const own: PcpToolCandidate[] = [
      ...pcp,
      {
        name: "request_secret",
        title: "Ask the owner for a secret",
        description:
          "Request a new secret or password from the owner: a password, an API key or token, stored on PCP's page.",
      },
      {
        name: "edit_secret",
        title: "Propose changing a secret's details",
        description:
          "Edit a secret's details or rename it: its name, description, login name or note, never its value.",
      },
      {
        name: "rotate_secret",
        title: "Propose a new value for a secret",
        description:
          "Rotate a secret's value: the owner types a new one, or has PCP make it (a password, or a token).",
      },
      {
        name: "change_secret_scope",
        title: "Propose where a secret may be used",
        description:
          "Change a secret's scope: where it may be used, sites and servers by name.",
      },
    ]
    const found = (query: string) =>
      searchEverything({ tools: upstream, pcp: own }, query).map(
        (result) => result.ref,
      )

    expect(found("rename secret")[0]).toBe("edit_secret")
    expect(found("new password")[0]).toBe("request_secret")
    expect(found("new password")).toContain("rotate_secret")
  })

  it("does not find PCP's tools by the words most of them share", () => {
    const own: PcpToolCandidate[] = Array.from({ length: 6 }, (_, index) => ({
      name: `tool_${index}`,
      title: `Tool ${index}`,
      description: `Gather thing ${index} for the owner: more.`,
    }))

    expect(
      searchEverything({ tools: [], pcp: own }, "owner").map((r) => r.ref),
    ).toEqual([])
    expect(
      searchEverything({ tools: [], pcp: own }, "gather")
        .map((r) => r.ref)
        .includes("tool_1"),
    ).toBe(false)
  })

  it("keeps to kind pcp, and leaves PCP's tools out of kind tool and of a server", () => {
    expect(refs("check", { kind: "pcp" })).toEqual(["pcp check_permission"])
    expect(
      refs("check", { kind: "tool" }).every((ref) => ref.startsWith("tool ")),
    ).toBe(true)
    expect(refs("run_code", { server: "bazzite" })).toEqual([
      "tool bazzite/run_command",
    ])
    // With nothing to rank by, PCP's tools are listed only when asked for.
    expect(refs("")).not.toContain("pcp run_code")
    expect(refs("", { kind: "pcp" })).toHaveLength(4)
  })

  it("describes one of PCP's tools with its schemas and no call_handle", () => {
    const said = JSON.parse(
      describeOwnTool(
        {
          ...pcp[0]!,
          inputSchema: { type: "object", additionalProperties: false },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        "a note",
      ),
    )

    expect(Object.keys(said)[0]).toBe("note")
    expect(said).toMatchObject({
      tool: "check_permission",
      kind: "pcp",
      inputSchema: { type: "object" },
    })
    expect(said.call).toContain(
      'run it with execute_destructive as {"tool": "check_permission"',
    )
    expect(said.call_handle).toBeUndefined()
    expect(said.outputSchema).toBeUndefined()
  })
})

describe("how much a search answers with", () => {
  const server = (
    slug: string,
    description: string,
    names: Array<[string, string]>,
  ): ToolCandidate[] =>
    names.map(([name, text]) => ({
      server: slug,
      serverName: slug,
      serverDescription: description,
      name,
      title: null,
      description: text,
    }))
  // One server whose every tool shares the query's word, and a second one
  // whose single tool is named by it.
  const notes = server(
    "notes",
    "Notes: write, list and read notes.",
    Array.from({ length: 12 }, (_, at) => [
      `note_${at}`,
      `Reads note ${at} from the notebook.`,
    ]),
  )
  const mail = server("mail", "Mail.", [
    ["send_note", "Send a short message to someone by email."],
  ])

  it("gives SEARCH_LIMIT results by default and more only when asked", () => {
    const refs = (limit?: number) =>
      searchEverything({ tools: notes }, "read note", { limit }).map(
        (result) => result.ref,
      )

    expect(SEARCH_LIMIT).toBe(5)
    expect(refs()).toHaveLength(SEARCH_LIMIT)
    expect(refs(8)).toHaveLength(8)
    expect(refs(1)).toHaveLength(1)
  })

  it("lists up to ten when there is nothing to rank by", () => {
    expect(searchEverything({ tools: notes }, "", {})).toHaveLength(10)
    expect(searchEverything({ tools: notes }, "", { limit: 3 })).toHaveLength(3)
  })

  it("leaves out matches well below the best one", () => {
    const all = searchEverything({ tools: [...notes, ...mail] }, "send email", {
      limit: 50,
    })
    const best = Math.max(...all.map((result) => result.score))

    // Every one that is left is within the cutoff of the best...
    expect(all.length).toBeGreaterThan(0)
    expect(all.every((result) => result.score >= best * SEARCH_CUTOFF)).toBe(
      true,
    )
    // ...and the note tools that only share a word with a send_note name
    // by their server's words are not among them.
    expect(all.map((result) => result.ref)).toEqual(["mail/send_note"])
  })

  it("keeps a name the query gives first, and never counts it against the rest", () => {
    const tools = [...notes, ...mail]
    const given = searchEverything({ tools }, "send_note", { limit: 50 })

    expect(given[0]!.ref).toBe("mail/send_note")
    // The name's score (1000) is not the line the others are held to.
    const related = searchEverything({ tools }, "note_3 notebook", {
      limit: 50,
    })

    expect(related[0]!.ref).toBe("notes/note_3")
    expect(related.length).toBeGreaterThan(1)
  })

  it("drops a meaning far from the nearest, and keeps a name given exactly", () => {
    const tools = [...notes, ...mail]
    const near = new Map<string, number>([
      [semanticKey("tool", "mail/send_note"), 0.9],
      // Close to the nearest, and just inside the band: a sliver of a boost.
      [semanticKey("tool", "notes/note_1"), 0.88],
      [semanticKey("tool", "notes/note_2"), 0.75],
      // Most of the catalogue is far off, which is what the band is set from.
      ...Array.from({ length: 6 }, (_, at): [string, number] => [
        semanticKey("tool", `notes/note_${at + 3}`),
        0.01,
      ]),
    ])
    const found = searchEverything({ tools }, "message someone", {
      similarities: near,
      limit: 50,
    }).map((result) => result.ref)

    expect(found[0]).toBe("mail/send_note")
    expect(found).toContain("notes/note_1")
    expect(found).not.toContain("notes/note_2")

    const exact = searchEverything({ tools }, "notes/note_2", {
      similarities: near,
      limit: 50,
    }).map((result) => result.ref)

    expect(exact[0]).toBe("notes/note_2")
  })
})

describe("a query whose telling word nothing has", () => {
  const tool = (
    server: string,
    name: string,
    description: string,
  ): ToolCandidate => ({
    server,
    serverName: server,
    serverDescription: "",
    name,
    title: null,
    description,
  })
  const tools = [
    tool("cloud", "create_server", "Creates a new server."),
    tool("cloud", "delete_server", "Deletes a server."),
    tool("panel", "get_servers", "Every server there is."),
    tool("panel", "validate_server", "Checks a server."),
    tool("chat", "mute_server", "Mutes a server."),
    tool("chat", "send_message", "Sends a message."),
    ...Array.from({ length: 8 }, (_, at) =>
      tool("books", `invoice_${at}`, "Handles an invoice."),
    ),
    tool("metrics", "server_load", "The load of a server."),
  ]
  const rank = (
    query: string,
    options: Parameters<typeof rankEverything>[2] = {},
  ) => {
    const { results, leftOut } = rankEverything({ tools }, query, options)

    return { refs: results.map((result) => result.ref), leftOut }
  }

  it("leaves out what shares only a common word, and says so", () => {
    const { refs, leftOut } = rank("plausible server")

    expect(refs).toEqual([])
    expect(leftOut).toEqual({ missing: ["plausible"], common: ["server"] })
    expect(leftOutNote(leftOut!)).toContain('Nothing has "plausible".')
  })

  it("keeps what has more of the query than the common word", () => {
    const { refs, leftOut } = rank("create a plausible server")

    expect(refs).toEqual(["cloud/create_server"])
    expect(leftOut).toEqual({ missing: ["plausible"], common: ["server"] })
  })

  it("keeps a word many tools of one server have", () => {
    expect(rank("plausible invoices").refs).toHaveLength(SEARCH_LIMIT)
  })

  it("leaves nothing out for the common word alone, an asking word or one server", () => {
    for (const query of ["servers", "show my servers"]) {
      expect(rank(query).refs, query).toHaveLength(SEARCH_LIMIT)
      expect(rank(query).leftOut, query).toBeNull()
    }

    expect(rank("plausible server", { server: "cloud" }).refs).toHaveLength(2)
  })

  it("keeps what the embeddings provider finds near", () => {
    const similarities = new Map(
      tools.map((one, at): [string, number] => [
        semanticKey("tool", `${one.server}/${one.name}`),
        at === 0 ? 0.9 : 0.1,
      ]),
    )

    expect(rank("plausible server", { similarities }).refs).toEqual([
      "cloud/create_server",
    ])
  })
})

describe("a tool the token uses", () => {
  const desk = (name: string, description: string): ToolCandidate => ({
    server: "desk",
    serverName: "Desk",
    serverDescription: "",
    name,
    title: null,
    description,
  })
  // Six tools named by the word, and the one that files it, which only its
  // description says.
  const named = ["close", "copy", "label", "list", "read", "split"].map(
    (verb) => desk(`${verb}_ticket`, `The ${verb} action on a ticket.`),
  )
  const filing = desk("add_entry", "Create a ticket or an idea.")
  const catalogue = [...named, filing, desk("run_job", "Run a job.")]
  const refs = (query: string, use?: Record<string, number>, limit?: number) =>
    searchEverything({ tools: catalogue }, query, {
      ...(limit ? { limit } : {}),
      use: use ? new Map(Object.entries(use)) : null,
    }).map((result) => result.ref)

  it("comes up where its name alone would leave it out", () => {
    expect(refs("ticket", undefined, 50)).not.toContain("desk/add_entry")
    expect(refs("ticket", { "desk/add_entry": 5 })[0]).toBe("desk/add_entry")
    // Seen once, it is over the line, behind those named by the word.
    expect(refs("ticket", { "desk/add_entry": 1 }, 50).at(-1)).toBe(
      "desk/add_entry",
    )
  })

  it("pushes no other result under the cutoff", () => {
    const before = refs("create ticket", undefined, 50)
    const after = refs("create ticket", { "desk/copy_ticket": 30 }, 50)

    expect(after[0]).toBe("desk/copy_ticket")
    expect(after.toSorted()).toEqual(before.toSorted())
  })

  it("does not come up for what it is not found by", () => {
    expect(refs("ticket", { "desk/run_job": 30 }, 50)).not.toContain(
      "desk/run_job",
    )
  })

  it("gains little from one word of several, and never passes a name given", () => {
    expect(refs("list ticket", { "desk/add_entry": 30 })[0]).toBe(
      "desk/list_ticket",
    )
    expect(refs("read_ticket", { "desk/copy_ticket": 30 })[0]).toBe(
      "desk/read_ticket",
    )
  })

  it("counts for PCP's own tools, and for a name the log cut", () => {
    const own = (name: string) => ({
      name,
      title: name.replace("_", " "),
      description: "Something of PCP's.",
    })
    const long = `ticket_${"x".repeat(LOG_NAME_CHARS)}`

    expect(
      searchEverything(
        { tools: [], pcp: [own("read_paper"), own("send_paper")] },
        "paper",
        { use: new Map([["send_paper", 3]]) },
      )[0]?.ref,
    ).toBe("send_paper")
    expect(
      searchEverything(
        { tools: [desk("a_ticket", "x"), desk(`z_${long}`, "x")] },
        "ticket",
        { use: new Map([[`desk/${`z_${long}`.slice(0, LOG_NAME_CHARS)}`, 5]]) },
      )[0]?.ref,
    ).toBe(`desk/z_${long}`)
  })
})
