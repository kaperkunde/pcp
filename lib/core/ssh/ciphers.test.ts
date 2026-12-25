import { afterEach, describe, expect, it, vi } from "vitest"

/**
 * The desktop app runs PCP on Electron, whose crypto is BoringSSL and has no
 * plain ChaCha20. This hides it before ssh2 loads, so ssh2 refuses the
 * cipher here the way it does there.
 */
await vi.hoisted(async () => {
  const { default: crypto } = await import("node:crypto")
  const { syncBuiltinESMExports } = await import("node:module")
  const all = crypto.getCiphers()
  crypto.getCiphers = () => all.filter((name) => name !== "chacha20")
  syncBuiltinESMExports()
})

import { sshExec } from "./client"
import { startFakeSsh, type FakeSsh } from "./fake-server"
import { generateOwnKey } from "./keys"

let server: FakeSsh | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

describe("on a runtime without ChaCha20", () => {
  it("connects with the ciphers that are there", async () => {
    const own = generateOwnKey("pcp-test")
    server = await startFakeSsh({
      authorizedKey: () => own.publicKey,
      run: () => ({ stdout: "ok", exitCode: 0 }),
    })

    const result = await sshExec(
      {
        host: "127.0.0.1",
        port: server.port,
        username: "deploy",
        hostKey: server.hostKey,
      },
      { privateKey: own.privateKey },
      { command: "uptime", timeoutMs: 5000, maxOutputBytes: 1024 },
      async () => {},
    )

    expect(result.stdout.toString()).toBe("ok")
  })
})
