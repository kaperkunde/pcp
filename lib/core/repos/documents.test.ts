import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createBrowserServer } from "../browser/server"
import { getWrapper, saveWrapperByOwner } from "../wrappers/admin"
import type { VaultContext } from "../context"
import { scratchDatabase } from "../test-db"
import { parseServiceDefinition } from "../services/definition"
import { setupVault } from "../vault"

import { applyItem, type InstanceInput } from "./apply"
import {
  FORMAT_OF_KIND,
  PCP_FORMAT,
  readRepo,
  serializeItem,
  programHeader,
  type EndpointDocument,
  type ItemDocument,
  type ServiceDocument,
  type SkillDocument,
  type WrapperDocument,
} from "./documents"
import { localHash } from "./hash"
import {
  checkDistinct,
  groupRepoFiles,
  itemOfPath,
  type RepoFiles,
} from "./layout"
import { MAX_FILE_BYTES, MAX_ITEM_FILES } from "./limits"
import { localItem, localItems } from "./local"
import {
  addSecrets,
  addService,
  ANTHROPIC_SKILL,
  DOCLING,
  CLIENT_SECRET,
  OAUTH_TOKEN,
  PETS_KEY,
  PETS_SPEC,
  populate,
  REFRESH_TOKEN,
  yamlText,
} from "./test-vault"

// Shared items as a repository's files: written from one vault, read back,
// applied into another and written again, unchanged; never a secret's value;
// and what a hostile repository holds, refused.

const PASSWORD = "correct horse battery staple"

let cleanup: (() => Promise<void>) | null = null

async function freshVault(): Promise<VaultContext> {
  await cleanup?.()
  ;({ cleanup } = await scratchDatabase())
  return setupVault({ name: "Ada", password: PASSWORD })
}

beforeEach(() => {
  cleanup = null
})

afterEach(async () => {
  await cleanup?.()
  cleanup = null
})

async function vaultFiles(ctx: VaultContext): Promise<RepoFiles> {
  const files: RepoFiles = {}

  for (const item of await localItems(ctx)) {
    Object.assign(files, serializeItem(item.document))
  }

  return files
}

/**
 * The first instance of a server item in another vault, signing in the way
 * the item says with that vault's own secrets: what the owner gives on the
 * page that adds it.
 */
function instanceFor(
  document: ItemDocument,
  secrets: { pets: string; client: string },
): InstanceInput | undefined {
  if (document.kind !== "endpoint" && document.kind !== "server") {
    return undefined
  }

  const common = {
    name: document.displayName,
    url: `https://${document.name}.example.org/`,
    readOnly: false,
  }
  const auth = document.auth

  switch (auth.kind) {
    case "header":
      return {
        ...common,
        authType: "header",
        authHeaderName: auth.header,
        authValueTemplate: auth.template,
        authSecretId: secrets.pets,
        authExtraHeaders: auth.headers.map((header) => ({
          secretId: secrets.client,
          headerName: header.header,
          valueTemplate: header.template,
        })),
      }
    case "oauth":
      return {
        ...common,
        authType: "oauth",
        oauthScope: auth.scope,
        oauthAuthorizeParams: auth.authorizeParams,
      }
    default:
      return { ...common, authType: "none" }
  }
}

/** Applied in the order things depend on each other. */
const ORDER = ["skill", "server", "endpoint", "wrapper", "flow"]

function inOrder(items: ItemDocument[]): ItemDocument[] {
  return [...items].sort(
    (a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind),
  )
}

describe("a round trip", () => {
  it("writes every kind, reads it back, applies it into another vault, and writes the same files", async () => {
    const first = await freshVault()
    await populate(first)
    const files = await vaultFiles(first)

    expect(Object.keys(files).sort()).toEqual([
      "endpoints/notes/openapi.yaml",
      "endpoints/notes/pcp.yaml",
      "endpoints/pets/openapi.json",
      "endpoints/pets/pcp.yaml",
      "flows/open-the-shop/open.js",
      "flows/open-the-shop/wrapper.yaml",
      "servers/calendar-hub.yaml",
      "servers/docs.yaml",
      "skills/release-notes/SKILL.md",
      "skills/release-notes/reference/style.md",
      "wrappers/pet-tools/add.js",
      "wrappers/pet-tools/dogs.js",
      "wrappers/pet-tools/wrapper.yaml",
    ])
    expect(files["skills/release-notes/SKILL.md"]).toContain("version: 2\n")
    expect(files["skills/release-notes/SKILL.md"]).toContain("pcp_format: 2\n")
    expect(files["wrappers/pet-tools/dogs.js"]).toMatch(
      /^\/\/ dogs: a tool of the PCP wrapper pet-tools\./,
    )

    const { items, problems } = await readRepo(files)
    expect(problems).toEqual([])
    expect(items.map((item) => `${item.kind}:${item.name}`).sort()).toEqual([
      "endpoint:notes",
      "endpoint:pets",
      "flow:open-the-shop",
      "server:calendar-hub",
      "server:docs",
      "skill:release-notes",
      "wrapper:pet-tools",
    ])

    // Another vault, with secrets of the same names (and other values) and
    // a browser of its own.
    const second = await freshVault()
    const secrets = await addSecrets(second, {
      pets: "another-key",
      client: "another",
    })
    await createBrowserServer(second)

    for (const item of inOrder(items)) {
      const { notes } = await applyItem(second, item, {
        id: null,
        instance: instanceFor(item, secrets),
      })
      expect(notes).toEqual([])
    }

    const again = await vaultFiles(second)
    expect(again).toEqual(files)

    // And per kind, the hash of what was read is the hash of what was made.
    for (const item of await localItems(second)) {
      const read = items.find(
        (entry) =>
          entry.kind === item.document.kind &&
          entry.name === item.document.name,
      )!
      expect(localHash(item.document)).toBe(localHash(read))
    }
  })

  it("applies each item onto itself unchanged, and hashes text however it is formatted", async () => {
    const ctx = await freshVault()
    const { ids } = await populate(ctx)

    for (const item of await localItems(ctx)) {
      const before = serializeItem(item.document)
      await applyItem(ctx, item.document, { id: item.id })
      const after = await localItem(ctx, item.document.kind, item.id)

      expect(serializeItem(after.document)).toEqual(before)
    }

    // A skill that changes gets a version past its own, whatever the
    // document says; one that does not keeps its own.
    const skill = (await localItem(ctx, "skill", ids.skill))
      .document as SkillDocument
    await applyItem(
      ctx,
      { ...skill, version: 1, body: "Other steps." },
      { id: ids.skill },
    )
    expect((await localItem(ctx, "skill", ids.skill)).document).toMatchObject({
      version: skill.version + 1,
      body: "Other steps.",
    })
    await applyItem(
      ctx,
      { ...skill, version: 9, body: "Other steps." },
      { id: ids.skill },
    )
    expect((await localItem(ctx, "skill", ids.skill)).document).toMatchObject({
      version: 9,
    })

    // The same text, formatted otherwise, hashes the same.
    const pets = await localItem(ctx, "endpoint", ids.pets)
    const files = serializeItem(pets.document)
    const reformatted = {
      ...files,
      "endpoints/pets/pcp.yaml": `# A comment\n${files["endpoints/pets/pcp.yaml"]!.replace("pcp_format: 2\n", "")}pcp_format: 2\n\n`,
    }
    const { items } = await readRepo(reformatted)
    expect(localHash(items[0]!)).toBe(localHash(pets.document))
  })
})

describe("a skill written elsewhere", () => {
  it("imports an Agent Skill with other tools' frontmatter, and keeps it through a round trip", async () => {
    const ctx = await freshVault()
    const files = {
      "README.md": "# Some skills",
      "skills/pdf-tools/SKILL.md": ANTHROPIC_SKILL,
      "skills/pdf-tools/reference.md": "# Reference\n\nPages start at 1.\n",
      "skills/pdf-tools/LICENSE.txt": "All rights reserved.\n",
      "skills/pdf-tools/.DS_Store": "\u0000junk",
    }
    const { items, problems } = await readRepo(files)

    expect(problems).toEqual([])
    expect(items).toHaveLength(1)
    const skill = items[0]!
    expect(skill).toMatchObject({
      kind: "skill",
      name: "pdf-tools",
      // No version in the frontmatter reads as 1.
      version: 1,
      extra: {
        license: "Proprietary. LICENSE.txt has complete terms",
        "allowed-tools": "Bash, Read",
        compatibility: "claude-code",
        metadata: { author: "someone", tags: ["pdf", "documents"] },
      },
      files: [
        { path: "LICENSE.txt", text: "All rights reserved." },
        { path: "reference.md", text: "# Reference\n\nPages start at 1." },
      ],
    })

    const { id } = await applyItem(ctx, skill, { id: null })
    const local = await localItem(ctx, "skill", id)
    expect(local.document).toEqual(skill)

    const written = serializeItem(local.document)["skills/pdf-tools/SKILL.md"]!
    expect(written).toContain(
      "license: Proprietary. LICENSE.txt has complete terms\n",
    )
    expect(written).toContain("allowed-tools: Bash, Read\n")
    expect(written).toContain("metadata:\n  author: someone\n")
    expect((await readRepo(serializeItem(local.document))).items[0]).toEqual(
      skill,
    )
  })
})

describe("secrets", () => {
  it("never puts a secret's value or an OAuth token in a file", async () => {
    const ctx = await freshVault()
    await populate(ctx)
    const items = await localItems(ctx)
    const everything = [
      ...Object.values(await vaultFiles(ctx)),
      JSON.stringify(items),
    ].join("\n")

    for (const value of [PETS_KEY, CLIENT_SECRET, OAUTH_TOKEN, REFRESH_TOKEN]) {
      expect(everything).not.toContain(value)
    }

    // A wrapper's secret places name their secret, which its program
    // needs. Which secret a server signs in with, and its OAuth client, are
    // the instance's own and stay in the vault.
    expect(everything).toContain("Pets key")
    expect(everything).not.toContain("Notes client secret")
    expect(everything).not.toContain("notes-client")
    expect(everything).not.toContain("Calendar Hub OAuth")
  })
})

describe("format 2: the definition only", () => {
  it("writes no address, switch, secret name, login or OAuth client of an instance", async () => {
    const ctx = await freshVault()
    await populate(ctx)
    const files = await vaultFiles(ctx)

    for (const path of [
      "endpoints/pets/pcp.yaml",
      "endpoints/notes/pcp.yaml",
      "servers/docs.yaml",
      "servers/calendar-hub.yaml",
    ]) {
      const text = files[path]!
      expect(text).toContain("pcp_format: 2\n")

      for (const key of [
        "baseUrl",
        "url:",
        "readOnly",
        "publicOnly",
        "secret:",
        "username",
        "clientId",
        "clientSecret",
      ]) {
        expect(text, `${path} has ${key}`).not.toContain(key)
      }
    }

    expect(files["servers/docs.yaml"]).toBe(
      yamlText({
        pcp_format: 2,
        version: 1,
        name: "Docs",
        description: "The team's documents.",
        auth: {
          kind: "header",
          header: "Authorization",
          template: "Bearer {{secret}}",
          headers: [{ header: "X-Client", template: "{{secret}}" }],
        },
      }),
    )
    const everything = Object.values(files).join("\n")
    expect(everything).not.toContain("pets.example.com/v1\n")
    expect(everything).not.toContain("docs.example.com")
  })

  it("reads a format-1 document, keeping what it says of its instance apart", async () => {
    const { items, problems } = await readRepo({
      "servers/docs.yaml": yamlText({
        pcp_format: 1,
        version: 2,
        name: "Docs",
        description: "Documents.",
        url: "https://docs.example.com/mcp",
        publicOnly: true,
        auth: {
          kind: "header",
          header: "Authorization",
          template: "Bearer {{secret}}",
          secret: "Docs token",
        },
      }),
    })

    expect(problems).toEqual([])
    expect(items[0]).toMatchObject({
      kind: "server",
      instance: { url: "https://docs.example.com/mcp", publicOnly: true },
      auth: { kind: "header", secret: "Docs token" },
    })
    // Written again, it is format 2: the instance's part is not in it.
    const again = serializeItem(items[0]!)["servers/docs.yaml"]!
    expect(again).toContain("pcp_format: 2\n")
    expect(again).not.toContain("docs.example.com")
    expect(again).not.toContain("Docs token")
  })

  it("refuses an instance's address, switches or secrets in a format-2 document, and a format-1 one without its address", async () => {
    const pcpYaml = (fields: Record<string, unknown>) => ({
      "endpoints/api/openapi.json": PETS_SPEC,
      "endpoints/api/pcp.yaml": yamlText({
        name: "API",
        auth: { kind: "none" },
        ...fields,
      }),
    })

    expect(
      await problemOf(
        pcpYaml({ pcp_format: 2, baseUrl: "https://api.example.com" }),
      ),
    ).toMatch(/format 2, which leaves out .*baseUrl/)
    expect(await problemOf(pcpYaml({ pcp_format: 2, readOnly: true }))).toMatch(
      /readOnly/,
    )
    expect(
      await problemOf(
        pcpYaml({
          pcp_format: 2,
          auth: { kind: "header", header: "X-Key", secret: "Mine" },
        }),
      ),
    ).toMatch(/the secret of X-Key/)
    expect(
      await problemOf({
        "servers/docs.yaml": yamlText({
          pcp_format: 2,
          name: "Docs",
          url: "https://docs.example.com/mcp",
          auth: { kind: "none" },
        }),
      }),
    ).toMatch(/url/)
    expect(await problemOf(pcpYaml({ pcp_format: 1 }))).toMatch(
      /format-1 document says its baseUrl/,
    )
    expect((await readRepo(pcpYaml({ pcp_format: 2 }))).items[0]).toMatchObject(
      { kind: "endpoint", instance: null },
    )
  })
})

function wrapperFiles(
  yaml: Record<string, unknown> | string,
  program = "return 1",
) {
  return {
    "wrappers/simple/wrapper.yaml":
      typeof yaml === "string" ? yaml : yamlText(yaml),
    "wrappers/simple/one.js": program,
  }
}

const WRAPPER = {
  pcp_format: 1,
  version: 1,
  name: "Simple",
  description: "A wrapper.",
  callLevels: "token",
  tools: [
    {
      name: "one",
      description: "The one tool.",
      inputSchema: { type: "object" },
      calls: ["pets/list_pets"],
    },
  ],
}

async function problemOf(files: RepoFiles): Promise<string> {
  const { items, problems } = await readRepo(files)
  expect(items).toEqual([])
  expect(problems).toHaveLength(1)
  return problems[0]!.message
}

describe("a hostile repository", () => {
  it("parses a plain wrapper, as the cases below start from", async () => {
    const { items, problems } = await readRepo(wrapperFiles(WRAPPER))
    expect(problems).toEqual([])
    expect(items[0]).toMatchObject({ kind: "wrapper", name: "simple" })

    // The header PCP writes above a program is not the program, whatever
    // the folder was called when it was written.
    const { items: renamed } = await readRepo(
      wrapperFiles(
        WRAPPER,
        `${programHeader("old-name", "one")}\r\nreturn 1\r\n`,
      ),
    )
    expect((renamed[0] as WrapperDocument).tools[0]!.program).toBe("return 1")
  })

  it("is refused whole for a path that leaves its folder", async () => {
    for (const path of [
      "../outside.md",
      "skills/../../etc/passwd",
      "/skills/a/SKILL.md",
      "skills//a/SKILL.md",
      "skills/a/./SKILL.md",
      "skills\\a\\SKILL.md",
      "skills/a​/SKILL.md",
    ]) {
      await expect(readRepo({ [path]: "x" })).rejects.toThrow(
        /leaves its folder|plain path|does not show/,
      )
    }

    await expect(
      readRepo({ "skills/a/SKILL.md": "x", "skills/a/skill.md": "y" }),
    ).rejects.toThrow(/only in case/)
  })

  it("is refused whole for a file too large, or too many of them", async () => {
    await expect(
      readRepo({ "skills/big/SKILL.md": "x".repeat(MAX_FILE_BYTES + 1) }),
    ).rejects.toThrow(/bytes/)

    const many: RepoFiles = { "skills/many/SKILL.md": ANTHROPIC_SKILL }
    for (let index = 0; index < MAX_ITEM_FILES; index++) {
      many[`skills/many/file-${index}.md`] = "text"
    }
    await expect(readRepo(many)).rejects.toThrow(/at most 40/)
  })

  it("is refused whole for two items with one name", async () => {
    await expect(
      readRepo({
        ...wrapperFiles(WRAPPER),
        "endpoints/simple/pcp.yaml": "pcp_format: 1",
        "endpoints/simple/openapi.json": "{}",
      }),
    ).rejects.toThrow(/one name, simple/)
    await expect(
      readRepo({
        ...wrapperFiles(WRAPPER),
        "flows/simple/wrapper.yaml": "pcp_format: 1",
      }),
    ).rejects.toThrow(/one name, simple/)
    expect(() =>
      checkDistinct([
        { kind: "skill", name: "a" },
        { kind: "skill", name: "a" },
      ]),
    ).toThrow(/Two items go at skills\/a/)
  })

  it("leaves out an item whose folder is not a name, saying why", async () => {
    const { items, problems } = await readRepo({
      "skills/Not A Slug/SKILL.md": ANTHROPIC_SKILL,
      "servers/docs.json": "{}",
    })

    expect(items).toEqual([])
    expect(problems.map((problem) => problem.path)).toEqual([
      "skills/Not A Slug/SKILL.md",
      "servers/docs.json",
    ])
  })

  it("refuses characters that do not show on screen", async () => {
    expect(
      await problemOf(
        wrapperFiles({ ...WRAPPER, description: "Looks​ plain." }),
      ),
    ).toMatch(/does not show on screen at description \(U\+200B\)/)
    expect(await problemOf(wrapperFiles(WRAPPER, 'return "‮evil"'))).toMatch(
      /does not show on screen \(U\+202E\)/,
    )
    expect(
      await problemOf({
        "skills/pdf-tools/SKILL.md": ANTHROPIC_SKILL.replace(
          "Read reference.md",
          "Read⁠ reference.md",
        ),
      }),
    ).toMatch(/does not show on screen/)
    // An emoji's presentation selector is dropped from prose, as PCP does
    // with text that arrives.
    const { items } = await readRepo(
      wrapperFiles({ ...WRAPPER, description: "Pets ❤️" }),
    )
    expect(items[0]).toMatchObject({ description: "Pets ❤" })
  })

  it("refuses YAML anchors, aliases and tags, custom or not", async () => {
    expect(
      await problemOf(
        wrapperFiles(
          `pcp_format: 1\nname: &n Simple\ndescription: A wrapper.\ntools:\n  - name: one\n    description: One.\n    inputSchema: {type: object}\n    calls: [pets/list_pets]\n`,
        ),
      ),
    ).toMatch(/anchor/)
    expect(
      await problemOf(
        wrapperFiles(
          `pcp_format: 1\nname: &n Simple\ndescription: *n\ntools: []\n`,
        ),
      ),
    ).toMatch(/YAML/)
    expect(
      await problemOf(
        wrapperFiles(
          `pcp_format: 1\nname: !!js/function "function () {}"\ntools: []\n`,
        ),
      ),
    ).toMatch(/tag/)
    expect(
      await problemOf(
        wrapperFiles(`pcp_format: 1\nname: !custom Simple\ntools: []\n`),
      ),
    ).toMatch(/tag/)
    expect(
      await problemOf({
        "skills/pdf-tools/SKILL.md": ANTHROPIC_SKILL.replace(
          "compatibility: claude-code",
          "compatibility: !!binary aGk=",
        ),
      }),
    ).toMatch(/tag/)
  })

  it("refuses a newer pcp_format in so many words, and takes every one up to its own", async () => {
    expect(
      await problemOf(
        wrapperFiles({ ...WRAPPER, pcp_format: PCP_FORMAT + 1, more: "new" }),
      ),
    ).toMatch(
      new RegExp(
        `format ${PCP_FORMAT + 1}, written by a newer PCP; this one reads format ${PCP_FORMAT}`,
      ),
    )
    expect(
      await problemOf({
        "skills/pdf-tools/SKILL.md": ANTHROPIC_SKILL.replace(
          "license:",
          `pcp_format: ${PCP_FORMAT + 1}\nlicense:`,
        ),
      }),
    ).toMatch(/newer PCP/)
    expect(
      await problemOf(wrapperFiles({ ...WRAPPER, pcp_format: undefined })),
    ).toMatch(/no pcp_format/)
    expect(
      (await readRepo(wrapperFiles({ ...WRAPPER, pcp_format: 1 }))).items,
    ).toHaveLength(1)
  })

  it("refuses what a document does not take, and what does not check out", async () => {
    expect(
      await problemOf(wrapperFiles({ ...WRAPPER, secretValue: "x" })),
    ).toMatch(/secretValue/)
    expect(await problemOf(wrapperFiles(WRAPPER, "return ("))).toMatch(
      /does not compile/,
    )
    expect(
      await problemOf({
        ...wrapperFiles(WRAPPER),
        "wrappers/simple/other.js": "return 2",
      }),
    ).toMatch(/none of its files/)
    expect(
      await problemOf({
        "wrappers/simple/wrapper.yaml": yamlText(WRAPPER),
      }),
    ).toMatch(/one\.js/)
    expect(
      await problemOf({
        "endpoints/api/pcp.yaml": yamlText({
          pcp_format: 1,
          name: "API",
          baseUrl: "https://api.example.com",
          auth: { kind: "none" },
        }),
        "endpoints/api/openapi.json": "{ not json",
      }),
    ).toMatch(/openapi\.json/)
    expect(
      await problemOf({
        "endpoints/api/pcp.yaml": yamlText({
          pcp_format: 1,
          name: "API",
          baseUrl: "https://api.example.com",
          auth: { kind: "none" },
        }),
        "endpoints/api/openapi.yaml": '{"openapi": "3.0.3"}',
      }),
    ).toMatch(/name it openapi\.json/)
  })

  it("sorts a repository into items before reading any", () => {
    expect(
      groupRepoFiles({
        "servers/docs.yaml": "x",
        "skills/a/SKILL.md": "x",
        "skills/a/ref/b.md": "x",
        ".github/workflows/ci.yml": "x",
      }).items,
    ).toEqual([
      { ref: { kind: "server", name: "docs" }, files: { "docs.yaml": "x" } },
      {
        ref: { kind: "skill", name: "a" },
        files: { "SKILL.md": "x", "ref/b.md": "x" },
      },
    ])
  })
})

describe("format 5: a wrapper's pace", () => {
  const PACE = {
    actions: { min_ms: 100, max_ms: 300 },
    tools: [{ tool: "navigate", min_ms: 500, max_ms: 900 }],
  }

  it("writes a flow with a pace of its own in format 5, and only that one, and reads it back the same", async () => {
    const ctx = await freshVault()
    const { ids } = await populate(ctx)
    const flow = await getWrapper(ctx, { id: ids.flow })
    await saveWrapperByOwner(ctx, ids.flow, {
      name: flow.name,
      description: flow.description,
      callLevels: flow.callLevels,
      tools: flow.tools,
      secrets: flow.secrets,
      pace: PACE,
    })

    const { document } = await localItem(ctx, "flow", ids.flow)
    const files = serializeItem(document)
    const text = files["flows/open-the-shop/wrapper.yaml"]!
    expect(text).toContain("pcp_format: 5\n")
    expect(text).toMatch(
      /pace:\n {2}actions:\n {4}min_ms: 100\n {4}max_ms: 300\n/,
    )
    expect((document as { pace?: unknown }).pace).toEqual(PACE)

    const read = await readRepo(files)
    expect(read.problems).toEqual([])
    expect(read.items).toEqual([document])
    expect(serializeItem(read.items[0]!)).toEqual(files)

    // A wrapper without one stays in the format that first held it.
    const { document: plain } = await localItem(ctx, "wrapper", ids.wrapper)
    expect(
      Object.values(serializeItem(plain)).find((file) =>
        file.startsWith("pcp_format"),
      ),
    ).toMatch(/^pcp_format: 2\n/)
  })

  it("refuses a pace in an older format's document, and one that does not check out", async () => {
    expect(
      await problemOf(wrapperFiles({ ...WRAPPER, pcp_format: 2, pace: PACE })),
    ).toMatch(/format 2, which has no pace: write it as format 5/)
    expect(
      await problemOf(
        wrapperFiles({
          ...WRAPPER,
          pcp_format: 5,
          pace: { actions: { min_ms: 900, max_ms: 100 } },
        }),
      ),
    ).toMatch(/the shortest wait comes first/)
    expect(
      await problemOf(
        wrapperFiles({
          ...WRAPPER,
          pcp_format: 5,
          pace: { tools: [{ tool: "zoom", min_ms: 1, max_ms: 2 }] },
        }),
      ),
    ).toMatch(/zoom is not a browser tool/)
    const fine = await readRepo(
      wrapperFiles({ ...WRAPPER, pcp_format: 5, pace: PACE }),
    )
    expect(fine.problems).toEqual([])
    expect((fine.items[0] as { pace?: unknown }).pace).toEqual(PACE)
  })

  it("applies a document's pace onto the wrapper, and takes it away when the document has none", async () => {
    const ctx = await freshVault()
    const { ids } = await populate(ctx)
    const { document } = await localItem(ctx, "flow", ids.flow)

    await applyItem(
      ctx,
      { ...document, pace: PACE } as unknown as ItemDocument,
      {
        id: ids.flow,
      },
    )
    expect((await getWrapper(ctx, { id: ids.flow })).pace).toEqual(PACE)

    await applyItem(ctx, document, { id: ids.flow })
    expect((await getWrapper(ctx, { id: ids.flow })).pace).toBeUndefined()
  })
})

describe("format 4: a service's files folder", () => {
  const WITH_FILES = {
    ...DOCLING,
    volumes: [{ name: "data", path: "/data" }],
    files: { volume: "data", path: "/data" },
  }

  it("writes a service with a files folder in format 4, and only that one", async () => {
    const ctx = await freshVault()
    const { id } = await addService(ctx, WITH_FILES)
    const { document } = await localItem(ctx, "service", id)
    const files = serializeItem(document)
    const text = files["services/docling-service.yaml"]!

    expect(text).toContain("pcp_format: 4\n")
    expect(text).toMatch(/files:\n {2}volume: data\n {2}path: \/data\n/)
    const read = await readRepo(files)
    expect(read.problems).toEqual([])
    expect(read.items).toEqual([document])
    expect(serializeItem(read.items[0]!)).toEqual(files)
  })

  it("refuses a files folder in a format-3 document, as an older PCP would", async () => {
    const read = await readRepo({
      "services/docling.yaml": yamlText({
        pcp_format: 3,
        version: 1,
        name: "Docling",
        ...WITH_FILES,
      }),
    })
    expect(read.problems[0]?.message).toMatch(/format 3, which has no files/)
    const fine = await readRepo({
      "services/docling.yaml": yamlText({
        pcp_format: 4,
        version: 1,
        name: "Docling",
        ...WITH_FILES,
      }),
    })
    expect(fine.problems).toEqual([])
    expect((fine.items[0] as ServiceDocument).definition.files).toEqual({
      volume: "data",
      path: "/data",
    })
  })
})

describe("format 3: services", () => {
  it("writes a service's definition as services/<name>.yaml in format 3, and reads it back the same", async () => {
    const ctx = await freshVault()
    const { id } = await addService(ctx)
    const { document } = await localItem(ctx, "service", id)

    expect(document).toMatchObject({
      kind: "service",
      name: "docling-service",
      displayName: "Docling service",
      description: "Turns PDFs and images into Markdown.",
    })

    const files = serializeItem(document)
    expect(Object.keys(files)).toEqual(["services/docling-service.yaml"])
    const text = files["services/docling-service.yaml"]!
    expect(text).toContain(`pcp_format: ${FORMAT_OF_KIND.service}\n`)
    expect(FORMAT_OF_KIND.service).toBe(3)
    expect(PCP_FORMAT).toBe(9)
    expect(text).toContain(`image: ${DOCLING.image}`)
    // Nothing of the instance: not its SSH server, address, container,
    // secrets or what it registered.
    for (const own of [
      "build.ada-home.net",
      "192.168.7.20",
      "pcp-docling",
      "Docling key",
      "dk-SERVICE-KEY",
      "deploy",
    ]) {
      expect(text).not.toContain(own)
    }

    const read = await readRepo(files)
    expect(read.problems).toEqual([])
    expect(read.items).toEqual([document])
    expect(serializeItem(read.items[0]!)).toEqual(files)
  })

  it("writes a service whose MCP server sends a secret header in format 4, and only that one", async () => {
    const ctx = await freshVault()
    const registers = {
      kind: "mcp" as const,
      port: 5001,
      path: "/mcp",
      auth: {
        env: "DOCLING_SERVE_API_KEY",
        header: "Authorization",
        template: "Bearer {{secret}}",
      },
    }
    const { id } = await addService(ctx, { ...DOCLING, registers })
    const document = (await localItem(ctx, "service", id))
      .document as ServiceDocument
    const files = serializeItem(document)
    const text = files["services/docling-service.yaml"]!

    expect(text).toContain("pcp_format: 4\n")
    expect(text).toContain("template: Bearer {{secret}}")
    expect(text).not.toContain("dk-SERVICE-KEY")
    const read = await readRepo(files)
    expect(read.problems).toEqual([])
    expect((read.items[0] as ServiceDocument).definition.registers).toEqual(
      registers,
    )
    expect(serializeItem(read.items[0]!)).toEqual(files)

    // Without a header it is format 3 still, as it always was.
    const plain = serializeItem({
      ...document,
      definition: {
        ...document.definition,
        registers: { kind: "mcp", port: 5001, path: "/mcp" },
      },
    })
    expect(plain["services/docling-service.yaml"]).toContain("pcp_format: 3\n")

    // A format-3 document has no header on an MCP server, as a PCP that
    // reads format 3 says.
    const older = await readRepo({
      "services/docling.yaml": yamlText({
        pcp_format: 3,
        version: 1,
        name: "Docling",
        ...DOCLING,
        registers,
      }),
    })
    expect(older.items).toEqual([])
    expect(older.problems[0]?.message).toMatch(
      /format 3, whose MCP server sends no secret header: write it as format 4/,
    )
  })

  it("writes a service whose variables take PCP's address and token in format 9, never its token, and refuses it in an older one", async () => {
    const ctx = await freshVault()
    const env = [
      { name: "DOCLING_SERVE_API_KEY", required: true },
      { name: "PCP_URL", pcp: "address" as const },
      { name: "PCP_TOKEN", pcp: "token" as const },
    ]
    const { id } = await addService(ctx, { ...DOCLING, env })
    const document = (await localItem(ctx, "service", id))
      .document as ServiceDocument
    const files = serializeItem(document)
    const text = files["services/docling-service.yaml"]!

    expect(text).toContain("pcp_format: 9\n")
    expect(text).toContain("pcp: token")
    const read = await readRepo(files)
    expect(read.problems).toEqual([])
    expect(serializeItem(read.items[0]!)).toEqual(files)

    const older = await readRepo({
      "services/docling.yaml": yamlText({
        pcp_format: 8,
        version: 1,
        name: "Docling",
        ...DOCLING,
        env,
      }),
    })
    expect(older.items).toEqual([])
    expect(older.problems[0]?.message).toMatch(/write it as format 9/)
  })

  it("writes a service with a sign-in or a variable PCP makes in format 6, and only that one", async () => {
    const ctx = await freshVault()
    const signin = {
      style: "paste_code" as const,
      status: { tool: "login_status", signed_in: "signed_in", who: "email" },
      start: { tool: "login_start", url: "url", expires: "expires_at" },
      finish: { tool: "login_finish", argument: "code" },
    }
    const definition = {
      ...DOCLING,
      env: [
        {
          name: "DOCLING_SERVE_API_KEY",
          required: true,
          generated: true as const,
        },
      ],
      signin,
    }
    const { id } = await addService(ctx, definition)
    const document = (await localItem(ctx, "service", id))
      .document as ServiceDocument
    const files = serializeItem(document)
    const text = files["services/docling-service.yaml"]!

    expect(text).toContain("pcp_format: 6\n")
    expect(text).toContain("generated: true")
    expect(text).toContain("tool: login_finish")
    const read = await readRepo(files)
    expect(read.problems).toEqual([])
    expect((read.items[0] as ServiceDocument).definition.signin).toEqual(signin)
    expect((read.items[0] as ServiceDocument).definition.env[0]).toMatchObject({
      name: "DOCLING_SERVE_API_KEY",
      generated: true,
    })
    expect(serializeItem(read.items[0]!)).toEqual(files)

    // Each alone is format 6 too; a recipe is kept as written.
    const onlyGenerated = serializeItem({
      ...document,
      definition: { ...document.definition, signin: undefined },
    })
    expect(onlyGenerated["services/docling-service.yaml"]).toContain(
      "pcp_format: 6\n",
    )
    const recipe = parseServiceDefinition({
      ...DOCLING,
      env: [
        {
          name: "DOCLING_SERVE_API_KEY",
          generated: { length: 64, symbols: false },
        },
      ],
    })
    expect(
      serializeItem({ ...document, definition: recipe })[
        "services/docling-service.yaml"
      ],
    ).toContain("length: 64")

    // Without either it is the format it was (4: the endpoint's header is
    // format 3's, so 3).
    const plain = serializeItem({
      ...document,
      definition: parseServiceDefinition(DOCLING),
    })
    expect(plain["services/docling-service.yaml"]).toContain("pcp_format: 3\n")

    // A document of an older format that names either is refused, as a PCP
    // that reads that format would.
    for (const [extra, said] of [
      [{ signin }, /format 5, which has no sign-in: write it as format 6/],
      [
        {
          env: [{ name: "DOCLING_SERVE_API_KEY", generated: true }],
        },
        /format 5, whose variables PCP makes no value for: write it as format 6/,
      ],
    ] as const) {
      const older = await readRepo({
        "services/docling.yaml": yamlText({
          pcp_format: 5,
          version: 1,
          name: "Docling",
          ...DOCLING,
          ...extra,
        }),
      })
      expect(older.items).toEqual([])
      expect(older.problems[0]?.message).toMatch(said)
    }
  })

  it("never shares a service built from a repository, and reads no build from a document", async () => {
    const ctx = await freshVault()
    const rest = Object.fromEntries(
      Object.entries(DOCLING).filter(
        ([key]) => key !== "image" && key !== "source",
      ),
    )
    const { id } = await addService(ctx, {
      ...rest,
      build: {
        repository: "kaperkunde/docling",
        commit: "a".repeat(40),
        containerfile: "Containerfile",
      },
      image: `localhost/pcp-docling@sha256:${"d".repeat(64)}`,
    })
    const skipped: Array<{ id: string; name: string; message: string }> = []

    expect(
      (await localItems(ctx, skipped)).map((item) => item.id),
    ).not.toContain(id)
    expect(skipped).toEqual([
      expect.objectContaining({
        id,
        message: expect.stringMatching(/not shared through a repository/),
      }),
    ])

    const read = await readRepo({
      "services/docling.yaml": yamlText({
        pcp_format: 3,
        version: 1,
        name: "Docling",
        ...rest,
        build: {
          repository: "kaperkunde/docling",
          commit: "a".repeat(40),
          containerfile: "Containerfile",
        },
      }),
    })
    expect(read.items).toEqual([])
    expect(read.problems.map((problem) => problem.message).join(" ")).toMatch(
      /only the owner sets up on PCP's launch page/,
    )
  })

  it("shares a service as the service: what it registered is not an item of its own", async () => {
    const ctx = await freshVault()
    const { id, registeredId } = await addService(ctx)
    const items = await localItems(ctx)

    expect(items.map((item) => item.id)).toContain(id)
    expect(items.map((item) => item.id)).not.toContain(registeredId)
  })

  it("keeps the other kinds in format 2, so a PCP that reads format 2 reads them", async () => {
    const ctx = await freshVault()
    await populate(ctx)
    await addService(ctx)
    const files = await vaultFiles(ctx)

    for (const [path, text] of Object.entries(files)) {
      if (
        !/openapi\.(yaml|json)$|\.js$|\.md$/.test(path) ||
        path.endsWith("SKILL.md")
      ) {
        expect(text).toContain(
          path.startsWith("services/") ? "pcp_format: 3\n" : "pcp_format: 2\n",
        )
      }
    }
  })

  it("leaves a folder it does not know alone, as a PCP before format 3 does services/", async () => {
    // An older PCP's layout has no services/: its files are no item's, as
    // a folder this one does not know is.
    expect(itemOfPath("exits/wireproxy.yaml")).toBeNull()
    const read = await readRepo({
      "exits/wireproxy.yaml": "pcp_format: 9\nanything: at all\n",
      "README.md": "# Shared",
    })
    expect(read).toEqual({ items: [], problems: [] })
  })

  it("refuses an instance's own part, a definition that does not check out, and a newer format", async () => {
    const service = (value: Record<string, unknown>) =>
      readRepo({
        "services/docling.yaml": yamlText({
          pcp_format: 3,
          version: 1,
          name: "Docling",
          ...DOCLING,
          ...value,
        }),
      })
    const problem = async (value: Record<string, unknown>) =>
      (await service(value)).problems[0]?.message ?? ""

    const fine = await service({})
    expect(fine.problems).toEqual([])
    expect(
      (fine.items[0] as ServiceDocument).definition.registers,
    ).toMatchObject({ kind: "openapi", basePath: "/" })

    expect(await problem({ host: "build.ada-home.net" })).toMatch(
      /the SSH server it runs on.*definition only/,
    )
    expect(
      await problem({ publish: { address: "0.0.0.0", ports: [] } }),
    ).toMatch(/where its ports are published/)
    expect(await problem({ secrets: { DOCLING_SERVE_API_KEY: "x" } })).toMatch(
      /which secret each variable takes/,
    )
    expect(
      await problem({ image: "ghcr.io/docling-project/docling-serve:latest" }),
    ).toMatch(/pinned by digest/)
    expect(
      await problem({ volumes: [{ name: "data", path: "/var/../etc" }] }),
    ).toMatch(/cannot go up/)
    expect(await problem({ privileged: true })).toMatch(/privileged/)
    expect(await problem({ pcp_format: PCP_FORMAT + 1 })).toMatch(/newer PCP/)
    expect(
      (
        await readRepo({
          "services/docling/service.yaml": yamlText({ pcp_format: 3 }),
        })
      ).problems[0]?.message,
    ).toMatch(/one file, services\/<name>\.yaml/)
  })
})

describe("an endpoint that signs its requests (format 7, #228)", () => {
  it("writes how it signs in format 7, never with what, reads it back and applies it to a new and an existing endpoint", async () => {
    const ctx = await freshVault()
    const { createEndpoint } = await import("../endpoints")
    const { createSecret } = await import("../secrets")
    const { HYXI_SIGNING } = await import("../signing/examples")
    const { storedSigning } = await import("../signing/rows")
    const keyId = await createSecret(ctx, {
      name: "HYXi access key",
      value: "AK-VALUE-0123",
    })
    const secret = await createSecret(ctx, {
      name: "HYXi secret key",
      value: "SK-VALUE-0123",
    })
    const { id } = await createEndpoint(ctx, {
      name: "HYXi",
      specSource: "upload",
      specText: PETS_SPEC,
      baseUrl: "https://open.hyxicloud.com",
      readOnly: true,
      authType: "signed",
      signing: HYXI_SIGNING,
      signKeyIdSecretId: keyId.id,
      authSecretId: secret.id,
    })

    const item = await localItem(ctx, "endpoint", id)
    const files = serializeItem(item.document)
    const text = files["endpoints/hyxi/pcp.yaml"]!

    expect(text).toContain("pcp_format: 7\n")
    expect(text).toContain("kind: signed")
    expect(text).toContain("hmac-sha512")
    for (const own of [
      "HYXi access key",
      "HYXi secret key",
      "AK-VALUE-0123",
      "SK-VALUE-0123",
      "open.hyxicloud.com",
    ]) {
      expect(text).not.toContain(own)
    }

    const read = await readRepo(files)
    expect(read.problems).toEqual([])
    expect(read.items).toEqual([item.document])

    // A changed recipe reaches the endpoint the vault has.
    const changed = {
      ...HYXI_SIGNING,
      recipe: { ...HYXI_SIGNING.recipe, timestamp: "s" as const },
    }
    await applyItem(
      ctx,
      {
        ...(item.document as EndpointDocument),
        auth: { kind: "signed", signing: changed },
      },
      { id },
    )
    expect(await storedSigning(ctx, id)).toEqual(changed)
    // Its secrets stay its own.
    const { getServer } = await import("../servers")
    expect((await getServer(ctx, id)).signKeyIdSecretId).toBe(keyId.id)

    // A new vault gets the definition's recipe, without a credential until
    // the owner chooses the secrets.
    const second = await freshVault()
    const { id: made, notes } = await applyItem(second, read.items[0]!, {
      id: null,
      instance: {
        name: "HYXi",
        url: "https://open.hyxicloud.com",
        authType: "none",
        readOnly: true,
      },
    })
    expect(notes.join(" ")).toMatch(/signs its requests/)
    expect(await storedSigning(second, made)).toEqual(HYXI_SIGNING)
  })

  it("writes a JWT sign-in in format 8, without whose key it is, and refuses it in an older one", async () => {
    const ctx = await freshVault()
    const { createEndpoint } = await import("../endpoints")
    const { createSecret } = await import("../secrets")
    const key = await createSecret(ctx, { name: "Apple key", value: "PEM-1" })
    const { id } = await createEndpoint(ctx, {
      name: "Apple",
      specSource: "upload",
      specText: PETS_SPEC,
      baseUrl: "https://api.appstoreconnect.apple.com",
      readOnly: true,
      authType: "signed",
      signing: { scheme: "jwt", jwt: { preset: "app-store-connect" } },
      jwtValues: { keyId: "2X9R4HXF34", issuer: "ISSUER-1" },
      authSecretId: key.id,
    })
    const item = await localItem(ctx, "endpoint", id)
    const files = serializeItem(item.document)
    const path = "endpoints/apple/pcp.yaml"

    expect(files[path]).toContain("pcp_format: 8\n")
    expect(files[path]).toContain("preset: app-store-connect")
    expect(files[path]).not.toMatch(/2X9R4HXF34|ISSUER-1|PEM-1|Apple key/)
    expect((await readRepo(files)).items).toEqual([item.document])
    expect(
      await problemOf({
        ...files,
        [path]: files[path]!.replace("pcp_format: 8", "pcp_format: 7"),
      }),
    ).toMatch(/format 7, which has no JWT sign-in/)
  })

  it("refuses signed requests in an older format, and a recipe outside the vocabulary", async () => {
    const pcpYaml = (fields: Record<string, unknown>) => ({
      "endpoints/api/openapi.json": PETS_SPEC,
      "endpoints/api/pcp.yaml": yamlText({ name: "API", ...fields }),
    })
    const signing = { scheme: "aws-sigv4", region: "eu-west-1", service: "s3" }

    expect(
      await problemOf(
        pcpYaml({ pcp_format: 6, auth: { kind: "signed", signing } }),
      ),
    ).toMatch(/format 6, which has no signed requests/)
    expect(
      await problemOf(
        pcpYaml({
          pcp_format: 7,
          auth: { kind: "signed", signing: { ...signing, script: "x" } },
        }),
      ),
    ).toMatch(/signing configuration/)
    expect(
      (
        await readRepo(
          pcpYaml({ pcp_format: 7, auth: { kind: "signed", signing } }),
        )
      ).problems,
    ).toEqual([])
  })
})
