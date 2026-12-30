import { Worker } from "node:worker_threads"

import singleFile from "@jitl/quickjs-singlefile-cjs-release-sync"
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSSyncVariant,
} from "quickjs-emscripten-core"

import {
  MAX_ERROR_CHARS,
  MAX_OUTPUT_CHARS,
  MAX_RANDOM_BYTES,
  MAX_REQUESTS_PER_RUN,
  MAX_STEP_NAME_CHARS,
  PROGRAM_STOP_GRACE_MS,
  RUN_CPU_MS,
  RUN_STACK_BYTES,
  TOO_MANY_REQUESTS,
} from "./limits"
import { resourceLimits } from "../resources/state"
import { workerFile } from "../worker-file"
import { Output } from "./output"
import type { BridgeReply, Executor, RunEnd, RunResult } from "./types"

/**
 * run_code's default executor: JavaScript in QuickJS, compiled to
 * WebAssembly. The program runs inside the WebAssembly instance's own
 * memory, with nothing of Node's: no require, no process, no fetch, no
 * timers, no file system. What it can reach is what this file hands it,
 * three functions the prelude below takes off the global object at once and
 * wraps as `pcp`, `console` and `crypto`:
 *
 * - `__pcp_host(op, json)` sends one request to the bridge (run.ts) and
 *   returns a promise of its JSON reply;
 * - `__pcp_print(text)` adds a line to the output;
 * - `__pcp_random(count)` returns that many random bytes, as hex.
 *
 * No timer reaches the program: `pcp.sleep(ms)` and `pcp.withTimeout(ms,
 * fn)` ask the bridge to wait (ops "sleep", "deadline" and "cancel"), which
 * holds the time on the run's wall clock (limits.ts MAX_SLEEP_MS, a sleep).
 *
 * `pcp.step(name, fn)` is the prelude's alone: it runs fn, sends the step's
 * name along with each call made in it, and rethrows an error from it with
 * the step named, so no operation of the bridge's is added for it.
 *
 * The prelude also gives the program what the language lacks and the web
 * has (atob, btoa, TextEncoder, TextDecoder), written in JavaScript inside
 * the engine, so a program can read and build a file's bytes.
 *
 * Only strings cross, both ways; the host never holds one of the program's
 * objects. Each run gets a WebAssembly instance of its own, so its memory is
 * gone when it ends and no run can see another's. That memory is made here
 * with a maximum, which the WebAssembly engine enforces: QuickJS's own
 * memory limit counts nothing in these builds (they lack
 * malloc_usable_size), so it is not relied on.
 *
 * The program's time is counted while it computes, not while it waits on a
 * call or a sleep (those count against the run's wall clock): an interrupt
 * stops it past RUN_CPU_MS, when the run is aborted, and when the bridge
 * says stop, and none of those can be caught by the program. After a stop
 * nothing of it runs again.
 *
 * QuickJS computes synchronously, so each run has a worker thread of its own
 * (quickjs-worker.cjs) and this file only answers it: in PCP's main thread a
 * program busy for its fifteen seconds kept every other request waiting,
 * new HTTPS connections and the health check included. The thread is no
 * boundary, and none is claimed for it: the WebAssembly instance is. The
 * engine is loaded here only to check that a program compiles, which also
 * puts its packages in the build beside the worker's file.
 */

/**
 * The engine's build: the module's default export, which an ES import of a
 * CommonJS package may wrap once more.
 */
const VARIANT = ((singleFile as unknown as { default?: QuickJSSyncVariant })
  .default ?? singleFile) as QuickJSSyncVariant

/** WebAssembly pages are 64 KiB; QuickJS starts with 16 MiB. */
const PAGE_BYTES = 65_536
const INITIAL_PAGES = 256

const PRELUDE = `(() => {
  const host = globalThis.__pcp_host
  const print = globalThis.__pcp_print
  const random = globalThis.__pcp_random
  delete globalThis.__pcp_host
  delete globalThis.__pcp_print
  delete globalThis.__pcp_random

  const U8 = Uint8Array
  const isView = ArrayBuffer.isView
  const fromCodes = (codes) => String.fromCharCode.apply(null, codes)
  const CHUNK = 8192

  const named = (name, message) => {
    const error = new Error(message)
    error.name = name
    return error
  }

  const asBytes = (value, what) => {
    if (value instanceof ArrayBuffer) return new U8(value)
    if (isView(value)) return new U8(value.buffer, value.byteOffset, value.byteLength)
    throw new TypeError(what + " takes bytes: a Uint8Array, another typed array or an ArrayBuffer.")
  }

  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  const CODES = []
  const INDEX = new Int16Array(128).fill(-1)
  for (let i = 0; i < 64; i++) {
    CODES.push(ALPHABET.charCodeAt(i))
    INDEX[ALPHABET.charCodeAt(i)] = i
  }

  const encode64 = (bytes) => {
    const parts = []
    let codes = []
    for (let i = 0; i < bytes.length; i += 3) {
      const rest = bytes.length - i
      const n = (bytes[i] << 16) | (rest > 1 ? bytes[i + 1] << 8 : 0) | (rest > 2 ? bytes[i + 2] : 0)
      codes.push(CODES[n >> 18], CODES[(n >> 12) & 63], rest > 1 ? CODES[(n >> 6) & 63] : 61, rest > 2 ? CODES[n & 63] : 61)
      if (codes.length >= CHUNK) {
        parts.push(fromCodes(codes))
        codes = []
      }
    }
    parts.push(fromCodes(codes))
    return parts.join("")
  }

  const decode64 = (text) => {
    let clean = String(text).replace(/[\\t\\n\\f\\r ]+/g, "")
    if (clean.length % 4 === 0) clean = clean.replace(/={1,2}$/, "")
    if (clean.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(clean)) {
      throw named("InvalidCharacterError", "That is not base64.")
    }
    const out = new U8(Math.floor((clean.length * 3) / 4))
    let at = 0
    for (let i = 0; i < clean.length; i += 4) {
      const rest = clean.length - i
      const n =
        (INDEX[clean.charCodeAt(i)] << 18) |
        (INDEX[clean.charCodeAt(i + 1)] << 12) |
        (rest > 2 ? INDEX[clean.charCodeAt(i + 2)] << 6 : 0) |
        (rest > 3 ? INDEX[clean.charCodeAt(i + 3)] : 0)
      out[at++] = n >> 16
      if (rest > 2) out[at++] = (n >> 8) & 255
      if (rest > 3) out[at++] = n & 255
    }
    return out
  }

  const latin1 = (bytes) => {
    const parts = []
    for (let i = 0; i < bytes.length; i += CHUNK) parts.push(fromCodes(bytes.subarray(i, i + CHUNK)))
    return parts.join("")
  }

  const btoa = (value) => {
    const text = String(value)
    const bytes = new U8(text.length)
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i)
      if (code > 255) throw named("InvalidCharacterError", "btoa takes characters up to U+00FF; encode other text with TextEncoder first.")
      bytes[i] = code
    }
    return encode64(bytes)
  }

  const atob = (value) => latin1(decode64(value))

  class TextEncoder {
    get encoding() {
      return "utf-8"
    }
    encode(input = "") {
      const text = String(input)
      const out = []
      for (let i = 0; i < text.length; i++) {
        let code = text.charCodeAt(i)
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
          const next = text.charCodeAt(i + 1)
          if (next >= 0xdc00 && next <= 0xdfff) {
            code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00)
            i++
          } else {
            code = 0xfffd
          }
        } else if (code >= 0xd800 && code <= 0xdfff) {
          code = 0xfffd
        }
        if (code < 0x80) out.push(code)
        else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63))
        else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
        else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63))
      }
      return new U8(out)
    }
  }

  class TextDecoder {
    #fatal
    #ignoreBOM
    constructor(label = "utf-8", options = {}) {
      if (!["utf-8", "utf8", "unicode-1-1-utf-8"].includes(String(label).trim().toLowerCase())) {
        throw new RangeError("TextDecoder here decodes UTF-8 only.")
      }
      this.#fatal = Boolean(options?.fatal)
      this.#ignoreBOM = Boolean(options?.ignoreBOM)
    }
    get encoding() {
      return "utf-8"
    }
    get fatal() {
      return this.#fatal
    }
    get ignoreBOM() {
      return this.#ignoreBOM
    }
    decode(input) {
      const bytes = input === undefined ? new U8(0) : asBytes(input, "TextDecoder.decode")
      const parts = []
      let codes = []
      const bad = () => {
        if (this.#fatal) throw new TypeError("Those bytes are not UTF-8.")
        codes.push(0xfffd)
      }
      let i = !this.#ignoreBOM && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
      while (i < bytes.length) {
        const lead = bytes[i]
        let need = 0
        let code = 0
        let lower = 0x80
        let upper = 0xbf
        if (lead < 0x80) {
          codes.push(lead)
          i++
        } else {
          if (lead >= 0xc2 && lead <= 0xdf) {
            need = 1
            code = lead & 0x1f
          } else if (lead >= 0xe0 && lead <= 0xef) {
            need = 2
            code = lead & 0x0f
            if (lead === 0xe0) lower = 0xa0
            if (lead === 0xed) upper = 0x9f
          } else if (lead >= 0xf0 && lead <= 0xf4) {
            need = 3
            code = lead & 0x07
            if (lead === 0xf0) lower = 0x90
            if (lead === 0xf4) upper = 0x8f
          }
          let seen = 1
          for (; seen <= need; seen++) {
            const next = bytes[i + seen]
            if (next === undefined || next < (seen === 1 ? lower : 0x80) || next > (seen === 1 ? upper : 0xbf)) break
            code = (code << 6) | (next & 0x3f)
          }
          if (need === 0 || seen <= need) {
            bad()
            i += seen
          } else {
            i += need + 1
            if (code >= 0x10000) {
              code -= 0x10000
              codes.push(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff))
            } else {
              codes.push(code)
            }
          }
        }
        if (codes.length >= CHUNK) {
          parts.push(fromCodes(codes))
          codes = []
        }
      }
      parts.push(fromCodes(codes))
      return parts.join("")
    }
  }

  const getRandomValues = (array) => {
    if (!isView(array) || array instanceof DataView || array instanceof Float32Array || array instanceof Float64Array) {
      throw new TypeError("crypto.getRandomValues fills an integer typed array, such as a Uint8Array.")
    }
    if (array.byteLength > ${MAX_RANDOM_BYTES}) {
      throw named("QuotaExceededError", "crypto.getRandomValues fills ${MAX_RANDOM_BYTES} bytes at most at once.")
    }
    const hex = random(array.byteLength)
    const view = new U8(array.buffer, array.byteOffset, array.byteLength)
    for (let i = 0; i < view.length; i++) view[i] = parseInt(hex.substr(i * 2, 2), 16)
    return array
  }

  const randomUUID = () => {
    const bytes = getRandomValues(new U8(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20)
  }

  const show = (value) => {
    if (typeof value === "string") return value
    if (value instanceof Error) return value.stack ? value.name + ": " + value.message + "\\n" + value.stack : value.name + ": " + value.message
    try {
      const json = JSON.stringify(value)
      return json === undefined ? String(value) : json
    } catch {
      return String(value)
    }
  }

  // A call PCP's pacing refused throws an error with code "paced" and
  // retryAfterMs, for a program that tells it apart from the tool's own; a
  // tool error with a code of its own ("timeout", "browser_busy") carries
  // that code, and retryAfterMs where it says when to try again.
  const ask = async (op, payload) => {
    const reply = JSON.parse(await host(op, JSON.stringify(payload)))
    if (!reply.ok) {
      const error = new Error(reply.error)
      if (typeof reply.code === "string") {
        error.code = reply.code
        if (typeof reply.retryAfterMs === "number") error.retryAfterMs = reply.retryAfterMs
        else if (reply.code === "paced") error.retryAfterMs = 0
      }
      throw error
    }
    return reply.value
  }

  // Waits are PCP's: the bridge holds the time, on the run's wall clock, and
  // the program gets only a promise. pcp.withTimeout races its function
  // against a timer of the bridge's, which it cancels when the function
  // settles first; a timer's id stays in here.
  const msOf = (ms, what) => {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      throw new TypeError(what + " takes a number of milliseconds, 0 or more.")
    }
    return ms
  }
  const sleep = async (ms) => {
    await ask("sleep", { ms: msOf(ms, "pcp.sleep") })
  }
  let timers = 0
  const NEVER = new Promise(() => {})
  const TIMEOUT_USAGE = "pcp.withTimeout takes milliseconds and a function: await pcp.withTimeout(10000, () => pcp.call(…))."
  const withTimeout = async (ms, fn) => {
    msOf(ms, "pcp.withTimeout")
    if (typeof fn !== "function") throw new TypeError(TIMEOUT_USAGE)
    const id = "t" + ++timers
    let fired = false
    const timer = ask("deadline", { ms, id }).then((up) => {
      if (!up) return NEVER
      fired = true
      const error = new Error(
        "pcp.withTimeout: no result within " + ms + " ms, so the program went on without it. " +
          "What it started may still finish: a call under way is not taken back and may have gone through, so check before you try it again."
      )
      error.name = "TimeoutError"
      error.code = "timeout"
      throw error
    })
    try {
      return await Promise.race([(async () => fn())(), timer])
    } finally {
      if (!fired) {
        try {
          host("cancel", JSON.stringify({ id })).catch(() => {})
        } catch {
          // Past the run's requests: the timer ends with the run.
        }
      }
    }
  }

  const idOf = (handle) =>
    typeof handle === "string" ? handle : handle !== null && typeof handle === "object" ? handle.$result : undefined

  // pcp.step: the step under way, which each call carries into the run's
  // trace, and a mark on an error a step already named, so an outer step
  // passes it on as it is. Steps are meant one after another: run side by
  // side, a call carries whichever began last.
  let currentStep = null
  const STEPPED = Symbol("pcp.step")
  const STEP_USAGE = 'pcp.step takes a name and a function: await pcp.step("open compose", async () => { … }).'
  const stepName = (name) => {
    if (typeof name !== "string") throw new TypeError(STEP_USAGE)
    const flat = name.replace(/[\\u0000-\\u001f\\u007f]+/g, " ").trim()
    if (flat === "") throw new TypeError(STEP_USAGE)
    return flat.length > ${MAX_STEP_NAME_CHARS} ? flat.slice(0, ${MAX_STEP_NAME_CHARS - 1}) + "…" : flat
  }
  const step = async (name, fn) => {
    const label = stepName(name)
    if (typeof fn !== "function") throw new TypeError(STEP_USAGE)
    const outer = currentStep
    currentStep = label
    try {
      return await fn()
    } catch (error) {
      if (error !== null && typeof error === "object" && error[STEPPED] === true) throw error
      const isError = error instanceof Error
      const named = new Error("failed at step '" + label + "': " + (isError ? error.message : show(error)))
      if (isError) {
        named.name = error.name
        if (typeof error.stack === "string") named.stack = error.stack
      }
      named.step = label
      Object.defineProperty(named, STEPPED, { value: true })
      throw named
    } finally {
      currentStep = outer
    }
  }

  const pcp = Object.freeze({
    call: (server, tool, args, options) =>
      ask("call", {
        server,
        tool,
        args: args === undefined ? {} : args,
        fields: options?.fields,
        decode: options?.decode,
        keep: options?.keep,
        pace: options?.pace,
        rerun: options?.rerun,
        reason: options?.reason,
        step: currentStep ?? undefined,
      }),
    step,
    sleep,
    withTimeout,
    read: async (handle, options) => {
      const as = options?.as ?? "text"
      const range = { offset: options?.offset, length: options?.length }
      if (as === "bytes") return decode64(await ask("read", { id: idOf(handle), as: "base64", ...range }))
      return ask("read", { id: idOf(handle), as, ...range })
    },
    keep: (value, options) => {
      if (value instanceof ArrayBuffer || isView(value)) {
        return ask("keep", {
          value: encode64(asBytes(value, "pcp.keep")),
          encoding: "base64",
          type: options?.type ?? "application/octet-stream",
          name: options?.name,
        })
      }
      if (options?.encoding === "base64") {
        return ask("keep", { value: String(value), encoding: "base64", type: options?.type, name: options?.name })
      }
      return ask("keep", {
        value: typeof value === "string" ? value : JSON.stringify(value),
        type: options?.type ?? (typeof value === "string" ? "text/plain" : "application/json"),
        name: options?.name,
      })
    },
    tools: (server) => ask("tools", { server: server ?? null }),
    describe: (server, tool) => ask("describe", { server, tool }),
    // Decoded by PCP, not here: the handle and the options go, a handle comes back.
    image: Object.freeze({
      compress: (handle, options) => ask("media", { kind: "image", id: idOf(handle), options: options ?? {} }),
    }),
    video: Object.freeze({
      frames: (handle, options) => ask("media", { kind: "frames", id: idOf(handle), options: options ?? {} }),
    }),
  })
  const log = (...values) => print(values.map(show).join(" "))

  Object.defineProperty(globalThis, "pcp", { value: pcp, enumerable: true })
  Object.defineProperty(globalThis, "console", {
    value: Object.freeze({ log, info: log, warn: log, error: log, debug: log }),
    enumerable: true,
  })
  Object.defineProperty(globalThis, "crypto", {
    value: Object.freeze({ getRandomValues, randomUUID }),
    enumerable: true,
  })
  for (const [name, value] of Object.entries({ atob, btoa, TextEncoder, TextDecoder })) {
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true })
  }
})()`

/**
 * The program as an async function's body, so it can await and return; its
 * value comes back as JSON text, made inside the engine. It starts on the
 * first line, so the line numbers in an error are the program's own.
 */
function wrap(code: string, withInput = false): string {
  // A wrapper tool's program reads its arguments as `args`: parsed inside
  // the engine from the text PCP set, which is gone before the program runs.
  return withInput
    ? `(async (args) => { delete globalThis.__pcp_input; const value = await (async () => {${code}\n})(); const json = JSON.stringify(value); return json === undefined ? null : json })(JSON.parse(globalThis.__pcp_input))`
    : `(async () => { const value = await (async () => {${code}\n})(); const json = JSON.stringify(value); return json === undefined ? null : json })()`
}

/**
 * Whether a program compiles, without running any of it: null when it does,
 * else the engine's message. For a wrapper's programs, checked before the
 * owner is asked about them (lib/core/wrappers/definition.ts).
 */
export async function checkSyntax(code: string): Promise<string | null> {
  // Compiling runs none of the program; its memory is capped all the same.
  const memory = new WebAssembly.Memory({
    initial: INITIAL_PAGES,
    maximum: Math.max(
      INITIAL_PAGES,
      Math.floor((64 * 1024 * 1024) / PAGE_BYTES),
    ),
  })
  const engine = await newQuickJSWASMModuleFromVariant(
    newVariant(VARIANT, { wasmMemory: memory }),
  )
  const runtime = engine.newRuntime()
  const vm = runtime.newContext()

  try {
    const compiled = vm.evalCode(wrap(code, true), "code.js", {
      compileOnly: true,
    })

    if (compiled.error) {
      const thrown = vm.dump(compiled.error) as unknown
      compiled.error.dispose()
      return describeThrown(thrown)
    }

    compiled.value.dispose()
    return null
  } finally {
    vm.dispose()
    runtime.dispose()
  }
}

function clip(text: string): string {
  return text.length > MAX_ERROR_CHARS
    ? `${text.slice(0, MAX_ERROR_CHARS)}… (cut short)`
    : text
}

/** What the program threw, as text: an error's name, message and stack. */
export function describeThrown(value: unknown): string {
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { message?: unknown }).message === "string"
  ) {
    const { name, message, stack } = value as {
      name?: unknown
      message: string
      stack?: unknown
    }
    const head = `${typeof name === "string" ? name : "Error"}: ${message}`
    const trace = typeof stack === "string" ? stack.trimEnd() : ""

    return clip(trace ? `${head}\n${trace}` : head)
  }

  let shown: string

  try {
    shown = typeof value === "string" ? value : String(JSON.stringify(value))
  } catch {
    shown = String(value)
  }

  return clip(`Uncaught ${shown}`)
}

/**
 * The executor, with the limits it holds a program to; tests pass smaller
 * ones to reach them quickly. Its memory is otherwise the owner's resource
 * setting (lib/core/resources/), read as each run starts.
 */
export function javaScriptExecutor({
  cpuMs = RUN_CPU_MS,
  memoryBytes,
}: { cpuMs?: number; memoryBytes?: number } = {}): Executor {
  return (input) =>
    runInQuickJs(input, {
      cpuMs,
      memoryBytes: memoryBytes ?? resourceLimits().programMemoryBytes,
    })
}

export const runJavaScript: Executor = javaScriptExecutor()

/** The worker's file, started by its path (worker-file.ts). */
const WORKER_FILE = "lib/core/code/quickjs-worker.cjs"

/** How the worker says a run ended; "halted" is the main thread's own stop. */
type WorkerEnd =
  | { kind: "done"; returned: string | null }
  | { kind: "threw"; value: unknown; overRequests: boolean }
  | { kind: "halted" | "broken" | "cpu" | "idle" }

type WorkerMessage = {
  /** What the program printed since the last message, and what was dropped. */
  printed: string
  dropped: number
} & (
  | { type: "printed" }
  | { type: "request"; id: number; op: string; payload: string }
  | { type: "end"; end: WorkerEnd }
)

async function runInQuickJs(
  { code, input, bridge, signal, output: sink }: Parameters<Executor>[0],
  { cpuMs, memoryBytes }: { cpuMs: number; memoryBytes: number },
): Promise<RunResult> {
  const output = sink ?? new Output()
  const ended = (end: RunEnd): RunResult => ({
    ...end,
    output: output.text(),
    dropped: output.dropped,
  })

  if (signal.aborted) {
    return ended({ kind: "error", message: abortMessage(signal) })
  }

  const file = workerFile(WORKER_FILE)

  if (!file) {
    throw new Error(`${WORKER_FILE} is not beside PCP's code`)
  }

  // Shared with the worker, which reads it while the program computes and
  // takes no message: anything but 0 stops the program where it is.
  const halt = new SharedArrayBuffer(4)
  const halted = new Int32Array(halt)
  const worker = new Worker(file, {
    workerData: {
      source: wrap(code, input !== undefined),
      prelude: PRELUDE,
      input,
      halt,
      pages: {
        initial: INITIAL_PAGES,
        maximum: Math.max(INITIAL_PAGES, Math.floor(memoryBytes / PAGE_BYTES)),
      },
      stackBytes: RUN_STACK_BYTES,
      cpuMs,
      maxRequests: MAX_REQUESTS_PER_RUN,
      tooManyRequests: TOO_MANY_REQUESTS,
      maxRandomBytes: MAX_RANDOM_BYTES,
      maxOutputChars: MAX_OUTPUT_CHARS,
    },
    // Nothing of PCP's environment or its own start-up flags goes along.
    env: {},
    execArgv: [],
  })

  /** Set once the bridge stopped the run: the owner has to act first. */
  let stopped = false
  let finished = false
  let grace: NodeJS.Timeout | undefined
  let settle!: (result: RunResult) => void
  let fail!: (error: unknown) => void
  const result = new Promise<RunResult>((resolve, reject) => {
    settle = resolve
    fail = reject
  })

  const halting = (): RunEnd =>
    stopped
      ? { kind: "stopped" }
      : { kind: "error", message: abortMessage(signal) }

  /** Stops the program, and the worker too if it does not answer to it. */
  function stop(): void {
    Atomics.store(halted, 0, 1)
    worker.postMessage({})
    grace ??= setTimeout(() => settle(ended(halting())), PROGRAM_STOP_GRACE_MS)
  }

  async function answer(op: string, text: string): Promise<BridgeReply> {
    let payload: unknown

    try {
      payload = JSON.parse(text)
    } catch {
      return { ok: false, error: "That request is not JSON." }
    }

    try {
      return await bridge(op, payload)
    } catch {
      return { ok: false, error: "Something went wrong inside PCP." }
    }
  }

  async function request(id: number, op: string, text: string) {
    const reply = await answer(op, text)

    if (finished) {
      return
    }

    if ("stop" in reply) {
      stopped = true
      stop()
      return
    }

    let json = JSON.stringify(reply)

    // A reply that cannot fit is an error the program sees, rather than
    // an allocation that fails inside the engine.
    if (Buffer.byteLength(json) > memoryBytes / 4) {
      json = JSON.stringify({
        ok: false,
        error: `That answer is ${Buffer.byteLength(json).toLocaleString("en")} bytes, too large for the program's memory (${megabytes(memoryBytes)} MB). Ask for less: fields, or fewer items.`,
      })
    }

    worker.postMessage({ id, reply: json })
  }

  function endOf(end: WorkerEnd): RunEnd {
    switch (end.kind) {
      case "done":
        return end
      case "halted":
        return halting()
      case "broken":
        return {
          kind: "error",
          message: `The program ran out of memory (${megabytes(memoryBytes)} MB) taking in an answer, and was stopped.`,
          reason: "memory",
        }
      case "cpu":
        return {
          kind: "error",
          message: `The program computed for more than ${cpuMs / 1000} seconds and was stopped.`,
          reason: "cpu",
        }
      case "idle":
        return {
          kind: "error",
          message:
            "The program is waiting on a promise that nothing will settle, so it was stopped. PCP has no setTimeout: wait with await pcp.sleep(ms).",
        }
      case "threw": {
        const message = describeThrown(end.value)

        // QuickJS throws an InternalError when its allocator is refused; a
        // program that made more requests than a run may throws on the last.
        return {
          kind: "error",
          message,
          ...(/^InternalError: out of memory/.test(message)
            ? { reason: "memory" as const }
            : end.overRequests
              ? { reason: "calls" as const }
              : {}),
        }
      }
    }
  }

  worker.on("message", (message: WorkerMessage) => {
    if (finished) {
      return
    }

    output.add(message.printed, message.dropped)

    if (message.type === "request") {
      request(message.id, message.op, message.payload).catch(fail)
    } else if (message.type === "end") {
      settle(ended(endOf(message.end)))
    }
  })
  worker.on("error", (error: Error & { code?: string }) => {
    // What it copies out of the engine is on the thread's own heap.
    if (error.code === "ERR_WORKER_OUT_OF_MEMORY") {
      settle(ended(endOf({ kind: "broken" })))
    } else {
      fail(error)
    }
  })
  worker.once("exit", () => fail(new Error("the program's worker ended")))
  signal.addEventListener("abort", stop, { once: true })

  try {
    return await result
  } finally {
    finished = true
    clearTimeout(grace)
    signal.removeEventListener("abort", stop)
    // Its memory goes with it, and so does a program that would not stop.
    void worker.terminate()
  }
}

function megabytes(bytes: number): number {
  return Math.round(bytes / 1024 / 1024)
}

/** What the run's abort reason says, for the assistant. */
function abortMessage(signal: AbortSignal): string {
  return typeof signal.reason === "string"
    ? signal.reason
    : "The run was stopped."
}
