#!/usr/bin/env node
// A consistent copy of PCP's database, while PCP runs:
//
//   node scripts/snapshot.mjs <out>
//
// SQLite's VACUUM INTO reads the database in one transaction and writes a
// compact copy, the write-ahead log included, so a backup never catches a
// half-written page. The copy is the database as it is: the vault stays
// encrypted in it. It is written beside <out> and renamed into place, and a
// failure leaves <out> as it was and exits non-zero.
//
// The host of a hosted PCP runs this with `docker exec` as the image's user
// before it backs the data folder up. PCP_DATA_DIR names the data folder
// (the image sets /data).

import { chmodSync, existsSync, renameSync, rmSync } from "node:fs"
import path from "node:path"
import process from "node:process"

import Database from "better-sqlite3"

function snapshot(out) {
  if (!out) {
    throw new Error("usage: node scripts/snapshot.mjs <out>")
  }

  const source = path.resolve(
    process.env.PCP_DATA_DIR?.trim() || "data",
    "pcp.db",
  )
  const target = path.resolve(out)

  if (!existsSync(source)) {
    throw new Error(`there is no database at ${source}`)
  }

  if (target === source) {
    throw new Error("the copy cannot be the database itself")
  }

  const part = `${target}.${process.pid}.part`
  const db = new Database(source, { fileMustExist: true })

  try {
    // PCP writes meanwhile: wait for its locks rather than fail.
    db.pragma("busy_timeout = 60000")
    rmSync(part, { force: true })
    db.prepare("VACUUM INTO ?").run(part)
    chmodSync(part, 0o600)
    renameSync(part, target)
  } catch (error) {
    rmSync(part, { force: true })
    throw error
  } finally {
    db.close()
  }
}

try {
  snapshot(process.argv[2])
} catch (error) {
  console.error(
    `snapshot failed: ${error instanceof Error ? error.message : error}`,
  )
  process.exit(1)
}
