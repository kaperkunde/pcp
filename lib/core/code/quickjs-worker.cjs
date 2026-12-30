/* eslint-disable @typescript-eslint/no-require-imports -- a plain worker file */
// Runs one program in QuickJS off PCP's main thread (lib/core/code/quickjs.ts
// starts it, one worker for each run): QuickJS computes synchronously, so in
// the main thread a busy program would hold up everything PCP does, its
// HTTPS and its connection to pcp.gg included. A worker thread, not a
// process, so it also runs in the desktop app. Plain CommonJS that requires
// nothing but the engine, because the standalone build carries it as a file,
// not as part of a bundle (next.config.ts outputFileTracingIncludes).
//
// It decides nothing: the program's text, its prelude and every limit come
// in workerData, and each request goes to the main thread as an operation
// name and JSON text, whose bridge answers it (run.ts).
"use strict"

const { randomBytes } = require("node:crypto")
const { parentPort, workerData } = require("node:worker_threads")
const singleFile = require("@jitl/quickjs-singlefile-cjs-release-sync")
const {
  newQuickJSWASMModuleFromVariant,
  newVariant,
} = require("quickjs-emscripten-core")

const {
  source,
  prelude,
  input,
  halt,
  pages,
  stackBytes,
  cpuMs,
  maxRequests,
  tooManyRequests,
  maxRandomBytes,
  maxOutputChars,
} = workerData

/** Set by the main thread, also while the program computes: 0 is run on. */
const halted = new Int32Array(halt)

/** How long printed lines wait before they are handed on, and how many. */
const FLUSH_MS = 250
const FLUSH_CHARS = 65_536

// What the program printed and the main thread was not handed yet. Past the
// limit the rest is counted only, so a loop that prints forever fills
// neither this thread's memory nor the main one's.
let printed = ""
let printedInAll = 0
let dropped = 0
let flushedAt = Date.now()

function print(line) {
  const text = `${line}\n`
  const kept = text.slice(0, Math.max(0, maxOutputChars - printedInAll))
  printed += kept
  printedInAll += kept.length
  dropped += text.length - kept.length

  if (
    printed.length > FLUSH_CHARS ||
    (printed && Date.now() - flushedAt > FLUSH_MS)
  ) {
    parentPort.postMessage({ type: "printed", ...takePrinted() })
  }
}

function takePrinted() {
  const taken = { printed, dropped }
  printed = ""
  dropped = 0
  flushedAt = Date.now()
  return taken
}

async function run() {
  const memory = new WebAssembly.Memory({
    initial: pages.initial,
    maximum: pages.maximum,
  })
  const engine = await newQuickJSWASMModuleFromVariant(
    newVariant(singleFile.default ?? singleFile, { wasmMemory: memory }),
  )
  const runtime = engine.newRuntime()
  const vm = runtime.newContext()

  let cpu = 0
  let enteredAt = null
  let overCpu = false
  /** Set when a reply could not be handed over: the program's memory is full. */
  let broken = false
  let requests = 0
  /** Set once the program asked for more than a run may. */
  let overRequests = false
  /** The program's promises waiting on the main thread, by request. */
  const waiting = new Map()
  let wake = () => {}

  runtime.setMaxStackSize(stackBytes)
  runtime.setInterruptHandler(() => {
    if (broken || Atomics.load(halted, 0) !== 0) {
      return true
    }

    if (enteredAt !== null && cpu + (Date.now() - enteredAt) > cpuMs) {
      overCpu = true
      return true
    }

    return false
  })

  /** Runs the program's code, counting the time it takes. */
  function inGuest(task) {
    enteredAt = Date.now()

    try {
      return task()
    } finally {
      cpu += Date.now() - enteredAt
      enteredAt = null
    }
  }

  /** Why the program stopped when the engine interrupted it or it threw. */
  function failure(thrown) {
    // Dumping a thrown object runs its getters and toJSON, which are the
    // program's code: on its CPU budget, so one that never returns is
    // interrupted too.
    let value
    try {
      value = inGuest(() => vm.dump(thrown))
    } catch {
      value = undefined
    }

    if (Atomics.load(halted, 0) !== 0) return { kind: "halted" }
    if (broken) return { kind: "broken" }
    if (overCpu) return { kind: "cpu" }
    return { kind: "threw", value, overRequests }
  }

  parentPort.on("message", ({ id, reply }) => {
    const deferred = waiting.get(id)

    if (deferred && !broken && Atomics.load(halted, 0) === 0) {
      waiting.delete(id)

      try {
        const json = vm.newString(reply)
        deferred.resolve(json)
        json.dispose()
      } catch {
        // A failed allocation traps the instance, which is then unusable:
        // nothing touches it again.
        broken = true
      }
    }

    wake()
  })

  const functions = {
    __pcp_print: (text) => {
      if (vm.typeof(text) === "string") {
        print(vm.getString(text))
      }
    },
    __pcp_host: (opHandle, payloadHandle) => {
      if (
        vm.typeof(opHandle) !== "string" ||
        vm.typeof(payloadHandle) !== "string"
      ) {
        throw new TypeError("PCP's bridge takes two strings.")
      }

      // The bridge counts them too, for every executor (run.ts); here one
      // past the limit is refused before a promise is made for it.
      if (++requests > maxRequests) {
        overRequests = true
        throw new Error(tooManyRequests)
      }

      const deferred = vm.newPromise()
      waiting.set(requests, deferred)
      parentPort.postMessage({
        type: "request",
        id: requests,
        op: vm.getString(opHandle),
        payload: vm.getString(payloadHandle),
        ...takePrinted(),
      })

      return deferred.handle
    },
    __pcp_random: (countHandle) => {
      const count =
        vm.typeof(countHandle) === "number" ? vm.getNumber(countHandle) : -1

      if (!Number.isInteger(count) || count < 0 || count > maxRandomBytes) {
        throw new RangeError(
          `Random bytes come ${maxRandomBytes} at most at once.`,
        )
      }

      return vm.newString(randomBytes(count).toString("hex"))
    },
  }

  for (const [name, body] of Object.entries(functions)) {
    const handle = vm.newFunction(name, body)
    vm.setProp(vm.global, name, handle)
    handle.dispose()
  }

  if (input !== undefined) {
    const text = vm.newString(input)
    vm.setProp(vm.global, "__pcp_input", text)
    text.dispose()
  }

  const prepared = inGuest(() => vm.evalCode(prelude, "pcp.js"))

  if (prepared.error) {
    return failure(prepared.error)
  }

  prepared.value.dispose()

  const started = inGuest(() => vm.evalCode(source, "code.js"))

  if (started.error) {
    return failure(started.error)
  }

  for (;;) {
    const jobs = inGuest(() => runtime.executePendingJobs())

    if (jobs.error) {
      return failure(jobs.error)
    }

    if (Atomics.load(halted, 0) !== 0) {
      return { kind: "halted" }
    }

    const state = vm.getPromiseState(started.value)

    if (state.type === "fulfilled") {
      // The wrapper returns the program's value as JSON text, or null. Only
      // a string is read: dumping anything else (a program can replace
      // JSON.stringify) would run its code outside the CPU budget.
      return {
        kind: "done",
        returned:
          vm.typeof(state.value) === "string"
            ? vm.getString(state.value)
            : null,
      }
    }

    if (state.type === "rejected") {
      return failure(state.error)
    }

    if (waiting.size === 0) {
      return { kind: "idle" }
    }

    await new Promise((resolve) => {
      wake = resolve
    })

    if (broken) {
      return { kind: "broken" }
    }
  }
}

run().then((end) => {
  const last = { type: "end", ...takePrinted() }

  try {
    parentPort.postMessage({ ...last, end })
  } catch {
    // A thrown value that cannot be copied (a symbol) goes as its text.
    parentPort.postMessage({
      ...last,
      end: { ...end, value: String(end.value) },
    })
  }
})
