import { describe, expect, it } from "vitest"

import { budgetFor, chatMessages, tokensOf } from "./chat-context"
import type { ChatRecord } from "./chat-store"

const owner = (n: number, text: string) => ({
  by: "owner" as const,
  id: `t${n}`,
  n,
  text,
})
const model = (n: number, text: string, heard: number | null = null) => ({
  by: "model" as const,
  n,
  says: [{ id: `s${n}`, text, heard }],
})
const record = (entries: ChatRecord["entries"]): ChatRecord => ({
  gateway: "cg_x",
  model: "m",
  prompt: "You are Bo.",
  firstLine: false,
  lang: "nl",
  taken: [],
  due: null,
  entries,
})
const sent = (entries: ChatRecord["entries"], budget = 10_000) =>
  chatMessages(record(entries), budget)
    .slice(1)
    .map(({ role, content }) => `${role}: ${content}`)

describe("chatMessages", () => {
  it("begins with how to talk and the owner's own instructions", () => {
    const [system] = chatMessages(record([owner(1, "Hoi")]), 10_000)
    expect(system!.role).toBe("system")
    expect(system!.content).toMatch(/Speak Dutch.*\n\nYou are Bo\.$/s)
  })

  it("sends what was heard of an answer, and lets the roles take turns", () => {
    expect(
      sent([
        model(0, "Nobody asked."),
        owner(1, "A"),
        owner(2, "B"),
        model(2, "One two three", 7),
        owner(3, "C"),
        model(3, "Never heard", 0),
        owner(4, "D"),
      ]),
    ).toEqual(["user: A\nB", "assistant: One two…", "user: C\nD"])
  })

  it("leaves out the oldest, never the newest turn, and still begins with the owner", () => {
    const long = "word ".repeat(300)
    const entries = [
      owner(1, `first ${long}`),
      model(1, `second ${long}`),
      owner(2, `third ${long}`),
    ]
    const system = tokensOf(chatMessages(record([]), 10_000)[0]!.content)
    expect(
      sent(entries, system + 1_200).map((one) => one.slice(0, 11)),
    ).toEqual(["user: third"])
    expect(sent(entries, 10)).toHaveLength(1)
  })
})

it("counts other scripts by the character, and leaves room for the answer", () => {
  expect(tokensOf("abcdef")).toBe(2)
  expect(tokensOf("日本語")).toBe(3)
  expect(budgetFor(9_000)).toBe(6_000)
  expect(budgetFor(10_000_000)).toBeLessThan(50_000)
  expect(budgetFor(null)).toBeGreaterThan(5_000)
})
