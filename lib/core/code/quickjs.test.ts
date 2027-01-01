import { describe, expect, it } from "vitest"

import { Output } from "./output"
import { checkSyntax, javaScriptExecutor, runJavaScript } from "./quickjs"
import type { Bridge, BridgeReply } from "./types"

// The QuickJS executor on its own, with a bridge that answers from a table:
// what the program can reach, how it gets answers, and what stops it.

function run(
  code: string,
  bridge: Bridge = async () => ({ ok: true, value: null }),
) {
  return runJavaScript({ code, bridge, signal: new AbortController().signal })
}

describe("what a program can reach", () => {
  it("has the language and pcp, and nothing of Node's", async () => {
    const result = await run(`
      return {
        node: [typeof require, typeof process, typeof fetch, typeof setTimeout,
               typeof module, typeof Buffer, typeof WebAssembly, typeof __pcp_host],
        pcp: Object.keys(pcp).sort(),
        frozen: Object.isFrozen(pcp),
      }
    `)

    expect(result.kind).toBe("done")
    expect(JSON.parse((result as { returned: string }).returned)).toEqual({
      node: Array(8).fill("undefined"),
      pcp: [
        "call",
        "describe",
        "image",
        "keep",
        "read",
        "sleep",
        "step",
        "tools",
        "video",
        "withTimeout",
      ],
      frozen: true,
    })
  })

  it("cannot reach the host through constructors or eval", async () => {
    const result = await run(`
      const viaConstructor = (() => {}).constructor("return typeof process")()
      const viaEval = eval("typeof require")
      return [viaConstructor, viaEval, typeof globalThis.process]
    `)

    expect(result).toMatchObject({
      kind: "done",
      returned: '["undefined","undefined","undefined"]',
    })
  })
})

describe("talking to the bridge", () => {
  it("sends each request as an operation and JSON, and hands back the value", async () => {
    const seen: Array<{ op: string; payload: unknown }> = []
    const result = await run(
      `
      const one = await pcp.call("files", "list", { dir: "/" }, { fields: ["name"] })
      const [two, three] = await Promise.all([pcp.read({ $result: "r1", type: "text/plain" }), pcp.keep({ a: 1 }, { name: "a.json" })])
      console.log("got", one, two)
      return { one, two, three }
    `,
      async (op, payload) => {
        seen.push({ op, payload })
        return { ok: true, value: `${op} answered` }
      },
    )

    expect(seen).toEqual([
      {
        op: "call",
        payload: {
          server: "files",
          tool: "list",
          args: { dir: "/" },
          fields: ["name"],
        },
      },
      { op: "read", payload: { id: "r1", as: "text" } },
      {
        op: "keep",
        payload: { value: '{"a":1}', type: "application/json", name: "a.json" },
      },
    ])
    expect(result).toMatchObject({
      kind: "done",
      returned:
        '{"one":"call answered","two":"read answered","three":"keep answered"}',
      output: "got call answered read answered\n",
    })
  })

  it("sends an image or a video as its handle and options, never its bytes", async () => {
    const seen: Array<{ op: string; payload: unknown }> = []
    const result = await run(
      `
      const small = await pcp.image.compress({ $result: "r1", type: "image/png" }, { maxWidth: 800, grayscale: true })
      const shots = await pcp.video.frames("r2")
      return [small, shots]
    `,
      async (op, payload) => {
        seen.push({ op, payload })
        return { ok: true, value: { from: op } }
      },
    )

    expect(seen).toEqual([
      {
        op: "media",
        payload: {
          kind: "image",
          id: "r1",
          options: { maxWidth: 800, grayscale: true },
        },
      },
      { op: "media", payload: { kind: "frames", id: "r2", options: {} } },
    ])
    expect(result).toMatchObject({
      kind: "done",
      returned: '[{"from":"media"},{"from":"media"}]',
    })
  })

  it("throws a refusal into the program, which may catch it", async () => {
    const result = await run(
      `
      try {
        await pcp.call("files", "delete")
      } catch (error) {
        return "caught: " + error.message
      }
    `,
      async () => ({ ok: false, error: "The owner has blocked files/delete." }),
    )

    expect(result).toMatchObject({
      kind: "done",
      returned: '"caught: The owner has blocked files/delete."',
    })
  })

  it("stops at a stop, and runs nothing of the program after it, caught or not", async () => {
    const after: string[] = []
    const result = await run(
      `
      try {
        await pcp.call("mail", "send")
      } catch {
        await pcp.call("mail", "after")
      }
      await pcp.call("mail", "after")
    `,
      async (op, payload): Promise<BridgeReply> => {
        const tool = (payload as { tool: string }).tool
        if (tool === "send") return { stop: true }
        after.push(tool)
        return { ok: true, value: null }
      },
    )

    expect(result.kind).toBe("stopped")
    expect(after).toEqual([])
  })
})

describe("what the web has and the language lacks", () => {
  it("encodes and decodes base64 as atob and btoa do", async () => {
    const result = await run(`
      let refused
      try { btoa("€") } catch (error) { refused = error.name }
      let bad
      try { atob("a") } catch (error) { bad = error.name }
      return [btoa(""), btoa("f"), btoa("fo"), btoa("foo"), btoa("\\x00\\xff\\x80"),
              atob("Zm9v"), atob("Zg=="), atob("Zm8"), atob(" Zm 9v\\n"), refused, bad]
    `)

    expect(JSON.parse((result as { returned: string }).returned)).toEqual([
      "",
      "Zg==",
      "Zm8=",
      "Zm9v",
      Buffer.from([0, 255, 128]).toString("base64"),
      "foo",
      "f",
      "fo",
      "foo",
      "InvalidCharacterError",
      "InvalidCharacterError",
    ])
  })

  it("turns text into UTF-8 and back, as Node does", async () => {
    const text = "Grüße, 東京 🌍 \ud800 end"
    const result = await run(`
      const bytes = new TextEncoder().encode(${JSON.stringify(text)})
      const broken = new Uint8Array([0x61, 0xc3, 0x28, 0xe2, 0x82, 0xf0, 0x9f, 0x98, 0x80, 0xff, 0x62])
      let fatal
      try { new TextDecoder("utf-8", { fatal: true }).decode(broken) } catch (error) { fatal = error.name }
      return {
        bytes: Array.from(bytes),
        back: new TextDecoder().decode(bytes),
        broken: new TextDecoder().decode(broken.buffer),
        bom: new TextDecoder().decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])),
        fatal,
      }
    `)
    const broken = Buffer.from([
      0x61, 0xc3, 0x28, 0xe2, 0x82, 0xf0, 0x9f, 0x98, 0x80, 0xff, 0x62,
    ])

    expect(JSON.parse((result as { returned: string }).returned)).toEqual({
      bytes: Array.from(Buffer.from(text.toWellFormed(), "utf8")),
      back: text.toWellFormed(),
      broken: new TextDecoder().decode(broken),
      bom: "A",
      fatal: "TypeError",
    })
  })

  it("has random bytes and UUIDs from the host, and only so many at once", async () => {
    const result = await run(`
      const a = crypto.getRandomValues(new Uint8Array(32))
      const b = crypto.getRandomValues(new Uint32Array(4))
      let tooMany
      try { crypto.getRandomValues(new Uint8Array(65537)) } catch (error) { tooMany = error.name }
      let floats
      try { crypto.getRandomValues(new Float64Array(2)) } catch (error) { floats = error.name }
      return { a: Array.from(a), b: Array.from(b), uuids: [crypto.randomUUID(), crypto.randomUUID()], tooMany, floats }
    `)

    const value = JSON.parse((result as { returned: string }).returned) as {
      a: number[]
      b: number[]
      uuids: string[]
      tooMany: string
      floats: string
    }
    expect(value.a).toHaveLength(32)
    expect(new Set(value.a).size).toBeGreaterThan(8)
    expect(value.b.some((n) => n > 0xffffff)).toBe(true)
    for (const uuid of value.uuids) {
      expect(uuid).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
    }
    expect(value.uuids[0]).not.toBe(value.uuids[1])
    expect(value.tooMany).toBe("QuotaExceededError")
    expect(value.floats).toBe("TypeError")
  })

  it("reads a file as bytes and keeps bytes as base64", async () => {
    const pdf = Buffer.concat([
      Buffer.from("%PDF-1.7\n"),
      Buffer.alloc(300, 0xfe),
    ])
    const seen: Array<{ op: string; payload: unknown }> = []
    const result = await run(
      `
      const bytes = await pcp.read({ $result: "pdf" }, { as: "bytes" })
      const kept = await pcp.keep(bytes.subarray(0, 8), { name: "head.bin" })
      await pcp.keep("aGk=", { encoding: "base64", type: "text/plain" })
      return { length: bytes.length, head: new TextDecoder().decode(bytes.subarray(0, 8)), kept }
    `,
      async (op, payload) => {
        seen.push({ op, payload })
        return op === "read"
          ? { ok: true, value: pdf.toString("base64") }
          : { ok: true, value: "handle" }
      },
    )

    expect(JSON.parse((result as { returned: string }).returned)).toEqual({
      length: pdf.length,
      head: "%PDF-1.7",
      kept: "handle",
    })
    expect(seen).toEqual([
      { op: "read", payload: { id: "pdf", as: "base64" } },
      {
        op: "keep",
        payload: {
          value: Buffer.from("%PDF-1.7").toString("base64"),
          encoding: "base64",
          type: "application/octet-stream",
          name: "head.bin",
        },
      },
      {
        op: "keep",
        payload: { value: "aGk=", encoding: "base64", type: "text/plain" },
      },
    ])
  })

  it("moves a few megabytes through base64 well inside its time", async () => {
    const result = await run(
      `
      const bytes = new Uint8Array(3 * 1024 * 1024)
      for (let i = 0; i < bytes.length; i++) bytes[i] = i * 7
      const back = new Uint8Array(atob(btoa(String.fromCharCode.apply(null, bytes.subarray(0, 4096)))).length)
      const text = await pcp.keep(bytes)
      return [back.length, text]
    `,
      async (_op, payload) => ({
        ok: true,
        value: (payload as { value: string }).value.length,
      }),
    )

    expect(result).toMatchObject({
      kind: "done",
      returned: JSON.stringify([4096, 4 * 1024 * 1024]),
    })
  })
})

describe("how a run ends", () => {
  it("says null for a program that returns nothing", async () => {
    expect(await run(`const x = 1`)).toMatchObject({
      kind: "done",
      returned: null,
    })
  })

  it("reports a syntax error and an uncaught error with the program's line", async () => {
    const syntax = await run(`return (`)
    expect(syntax.kind).toBe("error")
    expect((syntax as { message: string }).message).toContain("SyntaxError")

    const thrown = await run(`const a = 1\nnull.x`)
    expect(thrown.kind).toBe("error")
    expect((thrown as { message: string }).message).toMatch(/TypeError/)
    expect((thrown as { message: string }).message).toContain("code.js:2")
  })

  it("keeps what was printed before an error", async () => {
    const result = await run(
      `console.log("first"); throw new Error("then this")`,
    )

    expect(result).toMatchObject({
      kind: "error",
      output: "first\n",
    })
    expect((result as { message: string }).message).toContain("then this")
  })

  it("stops a program that computes too long, even one that catches", async () => {
    const started = Date.now()
    const result = await javaScriptExecutor({ cpuMs: 300 })({
      code: `for (;;) { try { while (true) {} } catch {} }`,
      bridge: async () => ({ ok: true, value: null }),
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({ kind: "error", reason: "cpu" })
    expect((result as { message: string }).message).toContain(
      "more than 0.3 seconds",
    )
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it("leaves PCP answering everything else while it computes", async () => {
    let last = performance.now()
    let longest = 0
    const beat = setInterval(() => {
      const now = performance.now()
      longest = Math.max(longest, now - last)
      last = now
    }, 10)

    const result = await javaScriptExecutor({ cpuMs: 1_500 })({
      code: `for (;;) {}`,
      bridge: async () => ({ ok: true, value: null }),
      signal: new AbortController().signal,
    })
    clearInterval(beat)

    expect(result).toMatchObject({ kind: "error", reason: "cpu" })
    // In PCP's own thread this is the whole 1.5 seconds.
    expect(longest).toBeLessThan(750)
  })

  it("stops a program that computes when the run is aborted", async () => {
    const controller = new AbortController()
    const output = new Output()
    const running = runJavaScript({
      code: `console.log("began"); await pcp.call("files", "list"); for (;;) {}`,
      bridge: async () => {
        setTimeout(() => controller.abort("Out of time."), 100)
        return { ok: true, value: null }
      },
      signal: controller.signal,
      output,
    })

    expect(await running).toMatchObject({
      kind: "error",
      message: "Out of time.",
      output: "began\n",
    })
  })

  it("stops a program that computes when one of its calls needs the owner", async () => {
    const result = await run(
      `pcp.call("mail", "send"); await pcp.call("files", "list"); for (;;) {}`,
      async (_op, payload) => {
        if ((payload as { tool: string }).tool === "list") {
          return { ok: true, value: null }
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
        return { stop: true }
      },
    )

    expect(result.kind).toBe("stopped")
  })

  it("stops a thrown value whose getter never returns", async () => {
    const result = await javaScriptExecutor({ cpuMs: 300 })({
      code: `const e = {}; Object.defineProperty(e, "x", { enumerable: true, get() { for (;;) {} } }); throw e`,
      bridge: async () => ({ ok: true, value: null }),
      signal: new AbortController().signal,
    })

    expect(result.kind).toBe("error")
  })

  it("reads no value a program made that is not its JSON text", async () => {
    const result = await javaScriptExecutor({ cpuMs: 300 })({
      code: `JSON.stringify = () => ({ toJSON() { for (;;) {} } }); return 1`,
      bridge: async () => ({ ok: true, value: null }),
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({ kind: "done", returned: null })
  })

  it("stops a program that waits on a promise nothing settles", async () => {
    const result = await run(`await new Promise(() => {})`)

    expect(result.kind).toBe("error")
    expect((result as { message: string }).message).toContain(
      "nothing will settle",
    )
  })

  it("stops at once when aborted, with the reason given", async () => {
    const controller = new AbortController()
    const running = runJavaScript({
      code: `await pcp.call("slow", "tool")`,
      bridge: () => new Promise(() => {}),
      signal: controller.signal,
    })

    controller.abort("The run took longer than 3 minutes and was stopped.")

    expect(await running).toMatchObject({
      kind: "error",
      message: "The run took longer than 3 minutes and was stopped.",
    })
  })

  it("refuses memory past its limit", async () => {
    const result = await javaScriptExecutor({ memoryBytes: 32 * 1024 * 1024 })({
      code: `const parts = []; for (;;) parts.push("x".repeat(1 << 16) + parts.length)`,
      bridge: async () => ({ ok: true, value: null }),
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({ kind: "error", reason: "memory" })
    expect((result as { message: string }).message).toMatch(/out of memory/i)
  })

  it("refuses an answer too large for its memory, as an error it can catch", async () => {
    const result = await javaScriptExecutor({ memoryBytes: 32 * 1024 * 1024 })({
      code: `try { await pcp.call("files", "huge") } catch (error) { return error.message }`,
      bridge: async () => ({ ok: true, value: "z".repeat(10_000_000) }),
      signal: new AbortController().signal,
    })

    expect(result.kind).toBe("done")
    expect((result as { returned: string }).returned).toContain(
      "too large for the program's memory (32 MB)",
    )
  })

  it("stops a program whose memory is too full to take an answer", async () => {
    const result = await javaScriptExecutor({ memoryBytes: 32 * 1024 * 1024 })({
      code: `
        const hoard = []
        try { for (;;) hoard.push("x".repeat(1 << 16) + hoard.length) } catch {}
        try { await pcp.call("files", "list") } catch { return "went on" }
        return "went on"
      `,
      bridge: async () => ({ ok: true, value: "z".repeat(4_000_000) }),
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({ kind: "error", reason: "memory" })
    expect((result as { message: string }).message).toContain(
      "ran out of memory (32 MB)",
    )
  })

  it("names the request cap when it ends the run, and no limit for an error of the program's", async () => {
    const capped = await run(
      `for (;;) await pcp.call("files", "list")`,
      async () => ({ ok: true, value: null }),
    )
    expect(capped).toMatchObject({ kind: "error", reason: "calls" })
    expect((capped as { message: string }).message).toContain(
      "at most 620 things",
    )

    const thrown = await run(`throw new Error("mine")`)
    expect(thrown.kind).toBe("error")
    expect(thrown).not.toHaveProperty("reason")
  })

  it("prints into the output it was handed, so the bridge keeps it", async () => {
    const output = new Output()
    const result = await runJavaScript({
      code: `console.log("kept"); return 1`,
      bridge: async () => ({ ok: true, value: null }),
      signal: new AbortController().signal,
      output,
    })

    expect(result.output).toBe("kept\n")
    expect(output.text()).toBe("kept\n")
  })

  it("cuts what it prints past the limit and counts the rest", async () => {
    const result = await run(
      `for (let i = 0; i < 3000; i++) console.log("y".repeat(1000))`,
    )

    expect(result.kind).toBe("done")
    expect(result.output.length).toBe(1_000_000)
    expect(result.dropped).toBe(3000 * 1001 - 1_000_000)
  })

  it("lets one run see nothing of another", async () => {
    await run(`globalThis.leftBehind = "secret"`)

    expect(await run(`return typeof leftBehind`)).toMatchObject({
      returned: '"undefined"',
    })
  })
})

describe("a wrapper tool's program", () => {
  it("reads its arguments as args, parsed from the text it was handed", async () => {
    const result = await runJavaScript({
      code: "return { args, left: typeof globalThis.__pcp_input }",
      input: JSON.stringify({ word: "hi", n: 2 }),
      bridge: async () => ({ ok: true, value: null }),
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      kind: "done",
      returned: '{"args":{"word":"hi","n":2},"left":"undefined"}',
    })
  })

  it("is checked for its syntax without running", async () => {
    expect(await checkSyntax("return args.word")).toBeNull()
    expect(await checkSyntax("while (true) {}")).toBeNull()
    expect(await checkSyntax("return (")).toMatch(/SyntaxError/)
  })
})

describe("pcp.step", () => {
  it("sends the step a call is made in, and none outside one", async () => {
    const seen: unknown[] = []
    const result = await run(
      `
      await pcp.call("browser", "snapshot", { tab: "t1" })
      const inside = await pcp.step("open compose", async () => {
        await pcp.call("browser", "click", { tab: "t1" })
        return "opened"
      })
      await pcp.call("browser", "find", { tab: "t1" })
      return inside
    `,
      async (_op, payload) => {
        seen.push((payload as { step?: string }).step ?? null)
        return { ok: true, value: null }
      },
    )

    expect(result).toMatchObject({ kind: "done", returned: '"opened"' })
    expect(seen).toEqual([null, "open compose", null])
  })

  it("names the step that failed, once, with the error it caught", async () => {
    const result = await run(`
      await pcp.step("send", async () => {
        await pcp.step("open compose", async () => {
          throw new TypeError("no such button")
        })
      })
    `)

    expect(result.kind).toBe("error")
    expect((result as { message: string }).message).toMatch(
      /^TypeError: failed at step 'open compose': no such button/,
    )
    expect((result as { message: string }).message).not.toContain("'send'")
  })

  it("lets the program read which step failed, and cuts a long name", async () => {
    const result = await run(`
      try {
        await pcp.step("x".repeat(500) + "\\nmore", async () => { throw "plain" })
      } catch (error) {
        return { step: error.step.length, message: error.message.slice(-30) }
      }
    `)

    expect(result.kind).toBe("done")
    const caught = JSON.parse((result as { returned: string }).returned)
    expect(caught.step).toBe(100)
    expect(caught.message).toContain("…': plain")
  })

  it("refuses what is not a name and a function", async () => {
    for (const code of [
      'await pcp.step("", async () => 1)',
      "await pcp.step(1, async () => 1)",
      'await pcp.step("name")',
    ]) {
      const result = await run(code)

      expect(result.kind).toBe("error")
      expect((result as { message: string }).message).toContain(
        "TypeError: pcp.step takes a name and a function",
      )
    }
  })
})
