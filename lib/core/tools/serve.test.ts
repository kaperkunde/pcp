import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { McpServer } from "@modelcontextprotocol/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"

import { PcpError } from "../errors"
import { defineTool } from "./define"
import {
  ERROR_META_KEY,
  NEEDS_OWNER,
  NOTES_META_KEY,
  ok,
  passOn,
} from "./outcome"
import {
  ARGUMENTS_DID_NOT_FIT,
  masked,
  MASKED_OUT_OF_SHAPE,
  permissionLinkIn,
  registerTool,
  TOOL_REPORTED_ERROR,
  withLeadText,
  withStructuredJson,
  type CallLine,
} from "./serve"

const PUBLIC_URL = "https://pcp.example"
const annotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
}

let lines: CallLine[]
let client: Client
let ran: unknown[]

beforeEach(async () => {
  lines = []
  ran = []
  const server = new McpServer({ name: "test", version: "1.0.0" })
  const hooks = {
    publicUrl: PUBLIC_URL,
    log: (line: CallLine) => lines.push(line),
  }

  registerTool(
    server,
    defineTool({
      name: "echo",
      title: "Echo",
      description: "Says it back.",
      input: z.object({
        text: z.string().max(5).describe("What to say."),
        server: z.string().optional().describe("A server, for the log."),
      }),
      aliases: { oldText: "text" },
      annotations,
      log: (args) => ({ server: args.server as string }),
      run: async (args) => {
        ran.push(args)
        return ok(args.text)
      },
    }),
    hooks,
  )
  registerTool(
    server,
    defineTool({
      name: "count",
      title: "Count",
      description: "Counts.",
      input: z.object({
        wrong: z.boolean().optional().describe("Answer the wrong shape."),
      }),
      output: z.object({ n: z.number() }),
      annotations,
      run: async (args) => ok(args.wrong ? { n: "three" } : { n: 3 }),
    }),
    hooks,
  )
  registerTool(
    server,
    defineTool({
      name: "fails",
      title: "Fails",
      description: "Throws.",
      input: z.object({
        pcp: z.boolean().describe("A PcpError, or anything else."),
      }),
      annotations,
      run: async (args) => {
        if (args.pcp) {
          throw new PcpError("not_found", "No such thing.")
        }

        throw new Error("a bug's details")
      },
    }),
    hooks,
  )
  registerTool(
    server,
    defineTool({
      name: "asks",
      title: "Asks",
      description: "Asks the owner.",
      input: z.object({}),
      output: NEEDS_OWNER,
      annotations,
      run: async () =>
        passOn({
          content: [
            {
              type: "text",
              text: `Not done yet.\n\nEnd your reply with this link.\n${PUBLIC_URL}/permissions/req_1`,
            },
          ],
        }),
    }),
    hooks,
  )

  registerTool(
    server,
    defineTool({
      name: "relays",
      title: "Relays",
      description: "Passes on another tool's error.",
      input: z.object({}),
      annotations,
      run: async () =>
        passOn({
          content: [{ type: "text", text: "upstream said: token sk_123 bad" }],
          isError: true,
        }),
    }),
    hooks,
  )

  registerTool(
    server,
    defineTool({
      name: "forwards",
      title: "Forwards",
      description: "Passes on another tool's answer, with or without a lead.",
      input: z.object({
        lead: z.boolean().describe("Put a note of PCP's before it."),
      }),
      aliases: { oldLead: "lead" },
      annotations,
      run: async (args) =>
        passOn({
          content: [
            ...(args.lead
              ? [
                  {
                    type: "text" as const,
                    text: "This is the earlier run's answer.",
                  },
                ]
              : []),
            { type: "text", text: JSON.stringify({ id: 7 }) },
          ],
          structuredContent: { id: 7 },
        }),
    }),
    hooks,
  )
  registerTool(
    server,
    defineTool({
      name: "counts_renamed",
      title: "Counts, renamed",
      description: "Counts, with an old argument name.",
      input: z.object({
        by: z.number().optional().describe("How much to count by."),
      }),
      aliases: { step: "by" },
      output: z.object({ n: z.number() }),
      annotations,
      run: async () => ok({ n: 3 }),
    }),
    hooks,
  )

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(clientSide)
})

afterEach(async () => {
  await client.close()
})

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  const content = result.content as Array<{ type: string; text?: string }>

  return {
    result,
    isError: result.isError === true,
    texts: content.map((part) => part.text ?? ""),
  }
}

describe("serveTool", () => {
  it("publishes the schemas and annotations as defined", async () => {
    const { tools } = await client.listTools()
    const echo = tools.find((tool) => tool.name === "echo")!
    const count = tools.find((tool) => tool.name === "count")!

    expect(echo.inputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
    })
    expect(echo.annotations).toEqual(annotations)
    expect(echo.outputSchema).toBeUndefined()
    expect(count.outputSchema).toMatchObject({ type: "object" })
  })

  it("refuses an unknown key in its own words, logged without the arguments", async () => {
    const answer = await call("echo", { text: "hi", txet: "oops" })

    expect(answer.isError).toBe(true)
    expect(answer.texts.join("")).toBe(
      'These arguments do not fit echo\'s inputSchema, so nothing was done:\n- "txet" is not an argument of this tool (it takes: text, server).',
    )
    expect(answer.result._meta?.[ERROR_META_KEY]).toEqual({
      code: "invalid_arguments",
    })
    expect(ran).toEqual([])
    expect(lines).toEqual([
      expect.objectContaining({
        tool: "echo",
        ok: false,
        error: ARGUMENTS_DID_NOT_FIT,
      }),
    ])
  })

  it("checks lengths and types before running", async () => {
    const answer = await call("echo", { text: "too long" })

    expect(answer.isError).toBe(true)
    expect(answer.texts.join("")).toContain(
      '"text" is 8 characters long, but the inputSchema says at most 5.',
    )
    expect(ran).toEqual([])
  })

  it("takes an old name for one release, with a note in front", async () => {
    const answer = await call("echo", { oldText: "hi", server: "mail" })

    expect(answer.isError).toBe(false)
    expect(answer.texts).toEqual([
      "oldText was renamed to text; use text.",
      "hi",
    ])
    expect(ran).toEqual([{ text: "hi", server: "mail" }])
    expect(lines[0]).toMatchObject({ ok: true, names: { server: "mail" } })

    const both = await call("echo", { oldText: "hi", text: "hi" })
    expect(both.isError).toBe(true)
    expect(both.texts.join("")).toContain("pass only text")
  })

  it("keeps a PcpError's code, and says nothing of any other error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})

    const known = await call("fails", { pcp: true })
    expect(known.texts.at(-1)).toBe("No such thing.")
    expect(known.result._meta?.[ERROR_META_KEY]).toEqual({ code: "not_found" })
    expect(lines.at(-1)).toMatchObject({ ok: false, error: "No such thing." })

    const bug = await call("fails", { pcp: false })
    const told = bug.texts.at(-1)!
    expect(told).toMatch(
      /^Something went wrong inside PCP: an unexpected error\. Reference err-[0-9a-f]{8}, also in PCP's server log\.$/,
    )
    // The same reference in the server log and on the request log's line.
    const reference = /err-[0-9a-f]{8}/.exec(told)![0]
    expect(logged).toHaveBeenLastCalledWith(
      "[gateway] tool failed",
      expect.objectContaining({ reference, reason: "unexpected" }),
    )
    expect(lines.at(-1)!.error).toContain(reference)
    expect(bug.result._meta?.[ERROR_META_KEY]).toEqual({ code: "internal" })
  })

  it("answers structured values, and never one that does not fit", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})

    const fits = await call("count", {})
    expect(fits.result.structuredContent).toEqual({ n: 3 })
    expect(JSON.parse(fits.texts[0]!)).toEqual({ n: 3 })

    const wrong = await call("count", { wrong: true })
    expect(wrong.isError).toBe(true)
    expect(logged.mock.lastCall![1]).toMatchObject({
      reference: /err-[0-9a-f]{8}/.exec(wrong.texts.at(-1)!)![0],
    })
    expect(wrong.result._meta?.[ERROR_META_KEY]).toEqual({ code: "internal" })
  })

  it("logs another tool's error without its words", async () => {
    const answer = await call("relays", {})

    expect(answer.isError).toBe(true)
    expect(answer.result.structuredContent).toBeUndefined()
    expect(lines.at(-1)).toMatchObject({
      ok: false,
      error: TOOL_REPORTED_ERROR,
    })
  })

  it("marks a permission request passed on as one, its link still last", async () => {
    const answer = await call("asks", {})

    expect(answer.result.structuredContent).toEqual({
      kind: "needs_owner",
      reason: "permission",
      url: `${PUBLIC_URL}/permissions/req_1`,
      label: "Answer the request in PCP",
      request: "req_1",
      // The whole text too, for a client that shows only structuredContent.
      message: `Not done yet.\n\nEnd your reply with this link.\n${PUBLIC_URL}/permissions/req_1`,
    })
    expect(answer.texts.at(-1)!.split("\n").at(-1)).toBe(
      `${PUBLIC_URL}/permissions/req_1`,
    )
  })
})

describe("what a client that shows only structuredContent gets", () => {
  it("keeps another tool's structuredContent when the text is just its JSON", async () => {
    const answer = await call("forwards", { lead: false })

    expect(answer.result.structuredContent).toEqual({ id: 7 })
  })

  it("leaves it out when PCP's text says more, so nothing is hidden", async () => {
    const answer = await call("forwards", { lead: true })

    expect(answer.result.structuredContent).toBeUndefined()
    expect(answer.texts[0]).toBe("This is the earlier run's answer.")

    const renamed = await call("forwards", { oldLead: false })
    expect(renamed.result.structuredContent).toBeUndefined()
    expect(renamed.texts[0]).toMatch(/oldLead was renamed to lead/)
  })

  it("puts a declared answer's notes in _meta as well as the text", async () => {
    const answer = await call("counts_renamed", { step: 2 })

    expect(answer.result.structuredContent).toEqual({ n: 3 })
    expect(answer.result._meta?.[NOTES_META_KEY]).toEqual([
      expect.stringMatching(/step was renamed to by/),
    ])
  })
})

describe("permissionLinkIn", () => {
  const result = (text: string) => ({
    content: [{ type: "text" as const, text }],
  })

  it("reads the link alone or as a Markdown link, on PCP's own address", () => {
    expect(
      permissionLinkIn(result(`x\n${PUBLIC_URL}/permissions/a1`), PUBLIC_URL)
        ?.request,
    ).toBe("a1")
    expect(
      permissionLinkIn(
        result(`x\n[Allow it?](${PUBLIC_URL}/permissions/a1)`),
        PUBLIC_URL,
      ),
    ).toMatchObject({
      url: `${PUBLIC_URL}/permissions/a1`,
      label: "Allow it?",
      request: "a1",
    })
    expect(
      permissionLinkIn(
        result("x\nhttps://evil.example/permissions/a1"),
        PUBLIC_URL,
      ),
    ).toBeNull()
    expect(
      permissionLinkIn(
        result(`${PUBLIC_URL}/permissions/a1\nthen more`),
        PUBLIC_URL,
      ),
    ).toBeNull()
  })
})

describe("a lead in front of an answer (#59)", () => {
  it("goes first as a text of its own, and leaves structuredContent as it is", () => {
    const plain = withLeadText(
      { content: [{ type: "text", text: "Done." }] },
      "Answered since: …",
    )
    expect(plain).toEqual({
      content: [
        { type: "text", text: "Answered since: …" },
        { type: "text", text: "Done." },
      ],
    })

    const structured = withLeadText(
      {
        content: [{ type: "text", text: '{"a":1}' }],
        structuredContent: { a: 1 },
        _meta: { [NOTES_META_KEY]: ["renamed"] },
      },
      "Answered since: …",
    )
    expect(structured.structuredContent).toEqual({ a: 1 })
    expect(structured._meta?.[NOTES_META_KEY]).toEqual([
      "Answered since: …",
      "renamed",
    ])
    expect(structured.content[0]).toEqual({
      type: "text",
      text: "Answered since: …",
    })
  })
})

describe("an answer for an app that reads only structuredContent", () => {
  const texts = (...lines: string[]) => ({
    content: lines.map((text) => ({ type: "text" as const, text })),
  })

  it("has the JSON its text is, and keeps the text", () => {
    expect(withStructuredJson(texts('{"a":null}'))).toEqual({
      ...texts('{"a":null}'),
      structuredContent: { a: null },
    })
    expect(withStructuredJson(texts("[1,2]")).structuredContent).toEqual([1, 2])
  })

  it("has the words beside the JSON too", () => {
    expect(
      withStructuredJson(texts("Answered since: …", '{"a":1}', "A reminder."))
        .structuredContent,
    ).toEqual({ a: 1, pcp_notes: ["Answered since: …", "A reminder."] })
    expect(
      withStructuredJson(texts("[1]", "A reminder.")).structuredContent,
    ).toEqual({ result: [1], pcp_notes: ["A reminder."] })
  })

  it("is left as it is where one value cannot stand for it", () => {
    for (const result of [
      texts("Done."),
      texts("null"),
      texts("3"),
      texts('{"a":1}', '{"b":2}'),
      { ...texts('{"a":1}'), isError: true },
      { ...texts('{"a":1}'), structuredContent: { kind: "needs_owner" } },
      {
        content: [
          ...texts('{"a":1}').content,
          { type: "image" as const, data: "aa", mimeType: "image/png" },
        ],
      },
    ]) {
      expect(withStructuredJson(result)).toBe(result)
    }
  })
})

describe("an answer masked last (#158)", () => {
  const output = () => ({
    type: "object",
    properties: { n: { type: "number" }, note: { type: "string" } },
    required: ["n"],
  })
  const answer = {
    content: [{ type: "text" as const, text: '{"n":3,"note":"tok_abc"}' }],
    structuredContent: { n: 3, note: "tok_abc" },
  }

  it("fails closed: PCP's own fault, never the answer unmasked", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const result = await masked(
      answer,
      async () => {
        throw new Error("the database went away")
      },
      "count",
      output,
    )
    error.mockRestore()

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain("tok_abc")
    expect(result._meta?.[ERROR_META_KEY]).toMatchObject({ code: "internal" })
  })

  it("passes a masked answer that still has the tool's shape", async () => {
    const result = await masked(
      answer,
      async (shown) => ({
        ...shown,
        structuredContent: { n: 3, note: "[kept: r1]" },
      }),
      "count",
      output,
    )

    expect(result.structuredContent).toEqual({ n: 3, note: "[kept: r1]" })
  })

  it("says why when masking left the answer outside the tool's shape", async () => {
    const result = await masked(
      { ...answer, structuredContent: { n: 12345678 } },
      async (shown) => ({
        ...shown,
        structuredContent: { n: "[kept: r1]" },
      }),
      "count",
      output,
    )

    expect(result.isError).toBe(true)
    expect(result._meta?.[ERROR_META_KEY]).toMatchObject({ code: "pass_only" })
    expect((result.content[0] as { text: string }).text).toBe(
      MASKED_OUT_OF_SHAPE,
    )
  })
})
