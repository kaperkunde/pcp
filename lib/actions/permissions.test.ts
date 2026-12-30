import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { decidePermission } from "@/lib/core/permissions"

// The owner's answer and the run it allows: a long one goes on after the
// answer, and what it hands on for afterwards still runs, once it ended.

const run = vi.hoisted(() => ({
  decide: null as unknown as typeof decidePermission,
  after: [] as Array<() => Promise<void>>,
  kind: "call",
}))

vi.mock("server-only", () => ({}))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
vi.mock("next/server", () => ({
  after: (task: () => Promise<void>) => run.after.push(task),
}))
vi.mock("@/lib/server/session", () => ({
  requireSession: async () => ({ ctx: {} }),
  requireContext: async () => ({}),
}))
vi.mock("@/lib/server/public-url", () => ({
  publicUrlFor: async () => "http://localhost:3000",
}))
vi.mock("@/lib/core/owner-queue", () => ({
  nextPendingRequest: async () => "/permissions/next",
}))
vi.mock("@/lib/core/permissions", () => ({
  getPermissionView: async () => ({
    kind: run.kind,
    title: "Allow a/b?",
    decisions: [{ value: "allow_once", label: "Allow once" }],
  }),
  decidePermission: (...args: Parameters<typeof decidePermission>) =>
    run.decide(...args),
}))

const { afterAnswer } = await import("@/lib/core/after-answer")
const { decidePermissionAction } = await import("./permissions")

beforeEach(() => {
  vi.useFakeTimers()
  run.after = []
  run.kind = "call"
})

afterEach(() => {
  vi.useRealTimers()
})

describe("answering a request", () => {
  it("goes on without a long run, then does what the run handed on", async () => {
    const done: string[] = []
    run.decide = async (_ctx, _id, _decision, { onClaimed }) => {
      onClaimed?.()
      await new Promise((resolve) => setTimeout(resolve, 60_000))
      done.push("ran")
      afterAnswer(async () => void done.push("afterwards"))
      return { content: [{ type: "text", text: "42" }] }
    }

    const answer = decidePermissionAction("id", "allow_once")
    await vi.advanceTimersByTimeAsync(5_000)

    expect(await answer).toMatchObject({
      status: "ok",
      running: true,
      isError: false,
      next: "/permissions/next",
      stay: false,
    })
    expect(done).toEqual([])

    const after = Promise.all(run.after.map((task) => task()))
    await vi.advanceTimersByTimeAsync(60_000)
    await after
    expect(done).toEqual(["ran", "afterwards"])
  })

  it("stays with a server that is still being added: it may need you next", async () => {
    run.kind = "register"
    run.decide = (_ctx, _id, _decision, { onClaimed }) => {
      onClaimed?.()
      return new Promise(() => {})
    }

    const answer = decidePermissionAction("id", "allow_once")
    await vi.advanceTimersByTimeAsync(5_000)

    expect(await answer).toMatchObject({
      running: true,
      next: null,
      stay: true,
    })
  })

  it("carries the outcome of a run that ends at once", async () => {
    run.decide = async (_ctx, _id, _decision, { onClaimed }) => {
      onClaimed?.()
      return { content: [{ type: "text", text: "42" }] }
    }

    const answer = await decidePermissionAction("id", "allow_once")

    expect(answer).toMatchObject({ status: "ok", message: "42" })
    expect(answer).not.toHaveProperty("running")
  })
})
