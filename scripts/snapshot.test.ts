import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

// scripts/snapshot.mjs, as a hosted PCP's host runs it: a consistent copy of
// the database while PCP has it open, and a failure that says so.

const script = path.resolve(__dirname, "snapshot.mjs")

let dir: string

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pcp-snapshot-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function run(out: string) {
  return spawnSync(process.execPath, [script, out], {
    env: { ...process.env, PCP_DATA_DIR: dir },
    encoding: "utf8",
  })
}

describe("the snapshot", () => {
  it("copies what was committed, the write-ahead log included", () => {
    const live = new Database(path.join(dir, "pcp.db"))
    live.pragma("journal_mode = WAL")
    live.pragma("wal_autocheckpoint = 0")
    live.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')")
    live.exec("BEGIN; INSERT INTO t VALUES ('not committed')")
    const out = path.join(dir, "vault.db")

    execFileSync(process.execPath, [script, out], {
      env: { ...process.env, PCP_DATA_DIR: dir },
    })
    live.exec("ROLLBACK")
    live.close()

    const copy = new Database(out, { readonly: true })
    expect(copy.prepare("SELECT v FROM t").pluck().all()).toEqual(["kept"])
    expect(copy.pragma("integrity_check", { simple: true })).toBe("ok")
    copy.close()
    expect(statSync(out).mode & 0o777).toBe(0o600)
  })

  it("exits non-zero and writes nothing when it cannot", () => {
    const out = path.join(dir, "vault.db")

    const missing = run(out)
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain("snapshot failed")
    expect(existsSync(out)).toBe(false)

    new Database(path.join(dir, "pcp.db")).close()
    expect(run(path.join(dir, "no", "such", "folder.db")).status).toBe(1)
    expect(run("").status).toBe(1)
  })

  it("ships in the image at /app/scripts", () => {
    const dockerfile = execFileSync("cat", [
      path.resolve(__dirname, "..", "Dockerfile"),
    ]).toString()

    expect(dockerfile).toContain(
      "COPY --chmod=0644 scripts/snapshot.mjs ./scripts/snapshot.mjs",
    )
  })

  // A folder that COPY --chmod makes itself gets the file's mode, so PCP's
  // user could not open the script. docker-build.yml runs it in the image.
  it("is in a folder the image's user can open", () => {
    const dockerfile = readFileSync(
      path.resolve(__dirname, "..", "Dockerfile"),
      "utf8",
    )

    expect(dockerfile).toMatch(
      /^WORKDIR \/app\/scripts\nWORKDIR \/app\nCOPY --chmod=0644 scripts\//m,
    )
  })
})
