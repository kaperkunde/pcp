import { describe, expect, it } from "vitest"

import {
  argsMatch,
  argumentsText,
  approvedRunText,
  describeRunAsk,
  readDeclaration,
  requiresInput,
  runCoverage,
  runShown,
  unknownArguments,
  type AskedEntry,
  type RunAsk,
} from "./declared"
import {
  MAX_CALLS_PER_RUN,
  MAX_DECLARED_ARGS_CHARS,
  MAX_DECLARED_CALLS,
  MAX_DECLARED_ENTRIES,
  RUN_APPROVAL_MS,
} from "./limits"

const SEND: AskedEntry = {
  serverId: "srv_1",
  slug: "mail",
  serverName: "Mail",
  tool: "move_email",
  tier: "write",
  args: { mailbox: "Follow up" },
  times: 2,
}

const DROP: AskedEntry = {
  serverId: "srv_1",
  slug: "mail",
  serverName: "Mail",
  tool: "delete_email",
  tier: "destructive",
  args: null,
  times: 1,
}

const ALLOWED = { at: new Date(0), takenAt: new Date(0) }

describe("a declaration as an assistant sends it", () => {
  it("takes each entry's tool, fixed arguments and count, 1 when left out", () => {
    expect(
      readDeclaration([
        { server: "mail", tool: "create_mailbox", args: { name: "Follow up" } },
        { server: "mail", tool: "move_email", args: {}, times: 3 },
      ]),
    ).toEqual({
      ok: true,
      entries: [
        {
          server: "mail",
          tool: "create_mailbox",
          args: { name: "Follow up" },
          times: 1,
        },
        { server: "mail", tool: "move_email", args: null, times: 3 },
      ],
    })
  })

  it("refuses a handle, a secret or a placeholder as a fixed value", () => {
    for (const args of [
      { file: { $result: "res_1" } },
      {
        nested: [{ $result: "res_1", name: "a.pdf", type: "application/pdf" }],
      },
      { password: { $secret: "github" } },
      { text: "Hello [kept: 0d1e-77]" },
      { text: "[secret: github]" },
    ]) {
      const read = readDeclaration([{ server: "mail", tool: "send", args }])
      expect(read.ok, JSON.stringify(args)).toBe(false)
    }
  })

  it("refuses the same entry twice, too many calls in all, and long fixed values", () => {
    expect(
      readDeclaration([
        { server: "mail", tool: "send", args: { to: "a" } },
        { server: "mail", tool: "send", args: { to: "a" } },
      ]),
    ).toMatchObject({ ok: false, error: expect.stringContaining("twice") })
    // The same tool with other fixed values is another entry.
    expect(
      readDeclaration([
        { server: "mail", tool: "send", args: { to: "a" } },
        { server: "mail", tool: "send", args: { to: "b" } },
      ]).ok,
    ).toBe(true)
    expect(
      readDeclaration([
        { server: "mail", tool: "send", times: MAX_DECLARED_CALLS },
        { server: "mail", tool: "read" },
      ]),
    ).toMatchObject({ ok: false })
    expect(
      readDeclaration([
        {
          server: "mail",
          tool: "send",
          args: { text: "x".repeat(MAX_DECLARED_ARGS_CHARS) },
        },
      ]),
    ).toMatchObject({ ok: false })
    expect(
      readDeclaration(
        Array.from({ length: MAX_DECLARED_ENTRIES + 1 }, (_, index) => ({
          server: "mail",
          tool: `t${index}`,
        })),
      ),
    ).toMatchObject({ ok: false })
  })

  it("publishes a closed shape: one tool per entry, a bounded count", () => {
    expect(
      requiresInput.safeParse([{ server: "mail", tool: "send", times: 0 }])
        .success,
    ).toBe(false)
    expect(
      requiresInput.safeParse([
        { server: "mail", tool: "send", times: MAX_CALLS_PER_RUN + 1 },
      ]).success,
    ).toBe(false)
    expect(requiresInput.safeParse([]).success).toBe(false)
    expect(
      requiresInput.safeParse([{ server: "mail", tool: "send" }]).success,
    ).toBe(true)
  })
})

describe("matching a call to an entry", () => {
  it("needs each fixed value exactly, and takes anything for the rest", () => {
    expect(argsMatch(null, { anything: 1 })).toBe(true)
    expect(
      argsMatch(
        { mailbox: "Follow up", ids: [1, 2] },
        { mailbox: "Follow up", ids: [1, 2], quiet: true },
      ),
    ).toBe(true)
    expect(argsMatch({ mailbox: "Follow up" }, { mailbox: "Inbox" })).toBe(
      false,
    )
    expect(argsMatch({ mailbox: "Follow up" }, {})).toBe(false)
    expect(argsMatch({ ids: [1, 2] }, { ids: [2, 1] })).toBe(false)
    // Key order inside a value does not matter.
    expect(argsMatch({ to: { a: 1, b: 2 } }, { to: { b: 2, a: 1 } })).toBe(true)
  })

  it("names fixed arguments a tool's schema does not have", () => {
    const schema = JSON.stringify({
      type: "object",
      properties: { mailbox: { type: "string" } },
    })

    expect(unknownArguments({ mailbox: "a", box: "b" }, schema)).toEqual([
      "box",
    ])
    expect(
      unknownArguments({ box: "b" }, JSON.stringify({ type: "object" })),
    ).toEqual([])
    expect(unknownArguments(null, schema)).toEqual([])
  })
})

describe("what one approved run covers", () => {
  it("counts each entry's calls, the narrowest entry first, and nothing past them", () => {
    const wide: AskedEntry = { ...SEND, args: null, times: 1 }
    const covered = runCoverage([wide, SEND], ALLOWED)

    // Fits both: the narrow entry is used first.
    expect(covered.take("srv_1", "move_email", { mailbox: "Follow up" })).toBe(
      true,
    )
    expect(covered.take("srv_1", "move_email", { mailbox: "Follow up" })).toBe(
      true,
    )
    // The narrow one is spent; the wide one takes the next.
    expect(covered.take("srv_1", "move_email", { mailbox: "Follow up" })).toBe(
      true,
    )
    expect(covered.take("srv_1", "move_email", { mailbox: "Inbox" })).toBe(
      false,
    )
    // Another server's tool of the same name, or another tool: never.
    expect(covered.take("srv_2", "move_email", {})).toBe(false)
    expect(covered.take("srv_1", "delete_email", {})).toBe(false)
    expect(covered.lines().join("\n")).toContain(
      "- mail/move_email: 2 of 2 made",
    )
  })

  it("says nothing for a run with nothing declared to cover", () => {
    expect(runCoverage([], ALLOWED).lines()).toEqual([])
  })
})

describe("the owner's page", () => {
  const ask: RunAsk = {
    entry: "run_destructive",
    tier: "destructive",
    language: "javascript",
    code: 'await pcp.call("mail", "move_email", {})',
    declared: [
      { server: "mail", tool: "move_email", args: SEND.args, times: 2 },
      { server: "mail", tool: "delete_email", args: null, times: 1 },
      { server: "mail", tool: "list_mailboxes", args: null, times: 1 },
    ],
    asked: [
      SEND,
      {
        ...DROP,
        group: {
          argument: "/folder",
          unreadable: true,
          groups: [],
          label: null,
        },
      },
    ],
  }

  it("shows every call that asks in full: tool, tier, count, fixed values and what is free", () => {
    const described = describeRunAsk(ask)

    expect(described.lines).toEqual(
      expect.arrayContaining([
        'mail/move_email (Write), up to 2 calls: mailbox = "Follow up"; any other arguments',
        "mail/delete_email (Destructive), 1 call: any arguments",
        "1 other tool the declaration names runs without asking: your levels allow it already.",
      ]),
    )
    expect(described.warning).toBe(
      "One of these is Destructive: mail/delete_email can change or delete things for good.",
    )
    expect(described.full).toEqual([
      { label: "The program (javascript)", text: ask.code },
    ])
    expect(runShown(ask)).toEqual({
      entries: [
        {
          name: "mail/move_email",
          serverName: "Mail",
          tier: "write",
          times: 2,
          args: [{ name: "mailbox", value: '"Follow up"' }],
        },
        {
          name: "mail/delete_email",
          serverName: "Mail",
          tier: "destructive",
          times: 1,
          args: [],
        },
      ],
      alreadyAllowed: 1,
      language: "javascript",
      minutes: RUN_APPROVAL_MS / 60_000,
    })
  })

  it("keeps a group's part for the owner only", () => {
    const described = describeRunAsk({
      ...ask,
      asked: [
        {
          ...SEND,
          group: {
            argument: "/mailbox",
            unreadable: false,
            groups: ["Clients"],
            label: "Follow up",
          },
        },
      ],
    })

    expect(described.ownerOnly).toEqual([
      "mail/move_email: /mailbox is Follow up, in Clients, whose level asks you.",
    ])
    expect(described.lines).toEqual(expect.arrayContaining(described.ownerOnly))
  })

  it("says what the yes is for, and how the run takes it", () => {
    expect(argumentsText(null)).toBe("any arguments")
    expect(approvedRunText(ask)).toContain(
      "Call run_destructive again now with the same code and the same requires",
    )
    expect(approvedRunText({ ...ask, language: "python" })).toContain(
      "the same code and language",
    )
  })
})
