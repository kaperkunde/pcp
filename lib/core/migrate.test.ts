import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import Database from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { applyMigrations, listMigrations, migrationsDir } from "./migrate"

/**
 * Migrations that may drop a table: each one read by a person who made sure
 * that no row PCP still needs points at the table it drops.
 */
const REVIEWED_DROPS: string[] = []

/** Whether a migration drops a table, its comments and texts left out. */
function dropsTable(sql: string): boolean {
  return /\bDROP\s+TABLE\b/i.test(
    sql.replace(/'(?:[^']|'')*'|--.*|\/\*[\s\S]*?\*\//g, " "),
  )
}

let scratch: string

afterEach(() => {
  if (scratch) {
    rmSync(scratch, { recursive: true, force: true })
  }
})

describe("applyMigrations", () => {
  it("applies every migration once and records it the way Prisma does", () => {
    scratch = mkdtempSync(path.join(tmpdir(), "pcp-migrate-"))
    const file = path.join(scratch, "nested", "pcp.db")
    const names = listMigrations()

    const first = applyMigrations({ file })
    expect(first.applied).toEqual(names)
    expect(first.alreadyApplied).toBe(0)

    const second = applyMigrations({ file })
    expect(second.applied).toEqual([])
    expect(second.alreadyApplied).toBe(names.length)

    const sqlite = new Database(file, { readonly: true })
    try {
      const rows = sqlite
        .prepare(
          `SELECT migration_name, checksum, finished_at, applied_steps_count
             FROM "_prisma_migrations" ORDER BY migration_name`,
        )
        .all() as Array<{
        migration_name: string
        checksum: string
        finished_at: string | null
        applied_steps_count: number
      }>

      expect(rows.map((row) => row.migration_name)).toEqual(names)

      for (const row of rows) {
        // The checksum Prisma's own CLI would have written: SHA-256 of the
        // migration file, hex encoded.
        const expected = createHash("sha256")
          .update(
            readFileSync(
              path.join(migrationsDir(), row.migration_name, "migration.sql"),
            ),
          )
          .digest("hex")
        expect(row.checksum).toBe(expected)
        expect(row.finished_at).not.toBeNull()
        expect(row.applied_steps_count).toBe(1)
      }

      const tables = sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map((row) => (row as { name: string }).name)
      expect(tables).toEqual(
        expect.arrayContaining([
          "vault",
          "secret",
          "mcp_server",
          "api_token",
          "api_token_tool_access",
          "permission_request",
        ]),
      )
      expect(sqlite.pragma("journal_mode", { simple: true })).toBe("wal")
    } finally {
      sqlite.close()
    }
  })

  it("keeps existing servers, tools and token scopes through every migration", () => {
    // A migration that rebuilds a table (Prisma's CREATE new_…, copy, DROP)
    // deletes the rows that reference it: applyMigrations runs inside a
    // transaction, where PRAGMA foreign_keys=OFF does nothing, so the DROP
    // cascades. Seed data under the first migration and apply the rest.
    scratch = mkdtempSync(path.join(tmpdir(), "pcp-migrate-"))
    const file = path.join(scratch, "pcp.db")
    const names = listMigrations()
    const first = path.join(scratch, "first")
    cpSync(path.join(migrationsDir(), names[0]!), path.join(first, names[0]!), {
      recursive: true,
    })
    applyMigrations({ file, dir: first })

    const seed = new Database(file)
    try {
      seed.exec(`
        INSERT INTO vault (id, name, updated_at) VALUES ('v', 'Ada', 0);
        INSERT INTO mcp_server (id, vault_id, name, slug, url, updated_at)
          VALUES ('s', 'v', 'GitHub', 'github', 'https://mcp.example.com', 0);
        INSERT INTO mcp_tool (id, server_id, name, input_schema, updated_at)
          VALUES ('t', 's', 'create_issue', '{}', 0);
        INSERT INTO key_grant (id, vault_id, kind, kdf, kdf_params, wrapped_dek)
          VALUES ('g', 'v', 'api_token', 'hkdf', '{}', x'00');
        INSERT INTO api_token (id, vault_id, grant_id, name, prefix, allow_all_servers)
          VALUES ('k', 'v', 'g', 'Assistant', 'pcp_x', 0);
        INSERT INTO api_token_server (token_id, server_id) VALUES ('k', 's');
      `)
    } finally {
      seed.close()
    }

    expect(applyMigrations({ file }).applied).toEqual(names.slice(1))

    const sqlite = new Database(file, { readonly: true })
    try {
      const count = (table: string) =>
        (
          sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
            n: number
          }
        ).n
      expect(count("mcp_server")).toBe(1)
      expect(count("mcp_tool")).toBe(1)
      expect(count("api_token_server")).toBe(1)
      expect(
        sqlite.prepare(`SELECT kind FROM mcp_server WHERE id = 's'`).get(),
      ).toEqual({ kind: "mcp" })
    } finally {
      sqlite.close()
    }
  })

  it("drops no table, which would delete every row that points at it", () => {
    // The test above has rows in a few early tables only; this one covers
    // every table, whatever a migration rebuilds.
    const dropping = listMigrations().filter(
      (name) =>
        !REVIEWED_DROPS.includes(name) &&
        dropsTable(
          readFileSync(
            path.join(migrationsDir(), name, "migration.sql"),
            "utf8",
          ),
        ),
    )

    expect(
      dropping,
      "These migrations drop a table (Prisma's rebuild does), which deletes every row that points at it on every install. Write them with ALTER TABLE instead: see Database in CLAUDE.md. A drop that loses nothing goes in REVIEWED_DROPS.",
    ).toEqual([])
  })

  it("knows a table rebuild from a comment about one", () => {
    expect(
      dropsTable(`
        PRAGMA foreign_keys=OFF;
        CREATE TABLE "new_secret" ("id" TEXT NOT NULL PRIMARY KEY);
        INSERT INTO "new_secret" ("id") SELECT "id" FROM "secret";
        DROP TABLE "secret";
        ALTER TABLE "new_secret" RENAME TO "secret";
      `),
    ).toBe(true)
    expect(dropsTable(`-- it's gone\ndrop table if exists secret;`)).toBe(true)
    expect(
      dropsTable(`
        -- Not the rebuild's DROP TABLE "secret".
        /* DROP TABLE
           "secret"; */
        ALTER TABLE "secret" DROP COLUMN "note";
        UPDATE "secret" SET "name" = 'DROP TABLE';
      `),
    ).toBe(false)
  })

  it("leaves every secret from before with no scope yet, for the first request to work out, and a new one in its scope only (#162)", () => {
    scratch = mkdtempSync(path.join(tmpdir(), "pcp-migrate-"))
    const file = path.join(scratch, "pcp.db")
    const names = listMigrations()
    const scope = names.indexOf("20261120013000_secret_scope")
    expect(scope).toBeGreaterThan(0)
    const before = path.join(scratch, "before")

    for (const name of names.slice(0, scope)) {
      cpSync(path.join(migrationsDir(), name), path.join(before, name), {
        recursive: true,
      })
    }

    applyMigrations({ file, dir: before })

    const seed = new Database(file)
    try {
      seed.exec(`
        INSERT INTO vault (id, name, updated_at) VALUES ('v', 'Ada', 0);
        INSERT INTO secret (id, vault_id, name, ciphertext, updated_at)
          VALUES ('old', 'v', '', x'00', 0);
      `)
    } finally {
      seed.close()
    }

    expect(applyMigrations({ file }).applied).toEqual(names.slice(scope))

    const sqlite = new Database(file)
    try {
      expect(
        sqlite
          .prepare(`SELECT scope_anywhere FROM secret WHERE id = 'old'`)
          .get(),
      ).toEqual({ scope_anywhere: null })
      sqlite.exec(`
        INSERT INTO secret (id, vault_id, name, ciphertext, updated_at)
          VALUES ('new', 'v', '', x'00', 0);
      `)
      expect(
        sqlite
          .prepare(`SELECT scope_anywhere FROM secret WHERE id = 'new'`)
          .get(),
      ).toEqual({ scope_anywhere: 0 })
      expect(
        sqlite.prepare(`SELECT count(*) AS n FROM secret_scope`).get(),
      ).toEqual({ n: 0 })
    } finally {
      sqlite.close()
    }
  })

  it("marks no stored file from before as pass-only (#158)", () => {
    scratch = mkdtempSync(path.join(tmpdir(), "pcp-migrate-"))
    const file = path.join(scratch, "pcp.db")
    const names = listMigrations()
    const added = names.indexOf("20261123010000_storage_entry_pass_only")
    expect(added).toBeGreaterThan(0)
    const before = path.join(scratch, "before")

    for (const name of names.slice(0, added)) {
      cpSync(path.join(migrationsDir(), name), path.join(before, name), {
        recursive: true,
      })
    }

    applyMigrations({ file, dir: before })

    const seed = new Database(file)
    try {
      seed.pragma("foreign_keys = OFF")
      seed.exec(`
        INSERT INTO storage_entry (id, server_id, name_key, meta)
          VALUES ('old', 's', 'k', x'00');
      `)
    } finally {
      seed.close()
    }

    expect(applyMigrations({ file }).applied).toEqual(names.slice(added))

    const sqlite = new Database(file)
    try {
      expect(
        sqlite
          .prepare(`SELECT pass_only FROM storage_entry WHERE id = 'old'`)
          .get(),
      ).toEqual({ pass_only: 0 })
    } finally {
      sqlite.close()
    }
  })

  it("refuses a migration that was edited after it was applied", () => {
    scratch = mkdtempSync(path.join(tmpdir(), "pcp-migrate-"))
    const file = path.join(scratch, "pcp.db")
    applyMigrations({ file })

    const sqlite = new Database(file)
    try {
      sqlite
        .prepare(`UPDATE "_prisma_migrations" SET checksum = 'deadbeef'`)
        .run()
    } finally {
      sqlite.close()
    }

    expect(() => applyMigrations({ file })).toThrow(/was changed after/)
  })
  it("accepts the checksum of a migration checked out with CRLF", () => {
    scratch = mkdtempSync(path.join(tmpdir(), "pcp-migrate-"))
    const file = path.join(scratch, "pcp.db")
    applyMigrations({ file })

    const dir = path.join(process.cwd(), "prisma", "migrations")
    const sqlite = new Database(file)
    try {
      for (const name of readdirSync(dir)) {
        const sql = path.join(dir, name, "migration.sql")
        if (!existsSync(sql)) continue
        const crlf = createHash("sha256")
          .update(readFileSync(sql, "utf8").replace(/\r?\n/g, "\r\n"))
          .digest("hex")
        sqlite
          .prepare(
            `UPDATE "_prisma_migrations" SET checksum = ? WHERE migration_name = ?`,
          )
          .run(crlf, name)
      }
    } finally {
      sqlite.close()
    }

    expect(() => applyMigrations({ file })).not.toThrow()
  })
})
