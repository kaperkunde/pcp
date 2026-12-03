import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { gzipSync } from "node:zlib"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { encrypt, generateDek } from "../crypto"
import {
  archiveAad,
  collectProfile,
  openArchive,
  packProfile,
  sealArchive,
  unpackProfile,
  writeProfile,
  type ProfileArchive,
} from "./profile-archive"

// The persistent profile's folder as it is kept (#205): packed, Chromium's
// caches left out, gzipped and sealed under the vault's key with the row's
// id; opened only whole, with that key and that id, and written back into a
// fresh folder without ever leaving it.

let dir: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pcp-archive-test-"))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

async function write(relative: string, text: string): Promise<void> {
  const file = path.join(dir, "profile", relative)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, text)
}

async function sampleProfile(): Promise<string> {
  await write("Local State", '{"browser":{}}')
  await write("Default/Cookies", "sqlite bytes")
  await write("Default/Cookies-journal", "")
  await write("Default/Local Storage/leveldb/000003.log", "storage")
  await write("Default/Cache/Cache_Data/index", "cached page")
  await write("Default/Code Cache/js/index", "compiled")
  await write("Default/History", "where you went")
  await write("GrShaderCache/data_0", "shaders")
  await write("BrowserMetrics-spare.pma", "metrics")
  await fs.mkdir(path.join(dir, "profile", "Default", "IndexedDB"), {
    recursive: true,
  })
  await fs.symlink(
    "/etc/passwd",
    path.join(dir, "profile", "Default", "pointing-out"),
  )
  await fs.symlink("host-123", path.join(dir, "profile", "SingletonLock"))
  return path.join(dir, "profile")
}

describe("collectProfile", () => {
  it("takes the profile's files and folders, without caches, history or links", async () => {
    const collected = await collectProfile(await sampleProfile())

    expect(collected.entries.map((entry) => entry.path).sort()).toEqual([
      "Default",
      "Default/Cookies",
      "Default/Cookies-journal",
      "Default/IndexedDB",
      "Default/Local Storage",
      "Default/Local Storage/leveldb",
      "Default/Local Storage/leveldb/000003.log",
      "Local State",
    ])
    expect(collected.bytes).toBe(
      "sqlite bytes".length + "storage".length + '{"browser":{}}'.length,
    )
  })

  it("refuses a folder over the limit", async () => {
    await write("Default/Cookies", "x".repeat(2048))

    await expect(
      collectProfile(path.join(dir, "profile"), { maxBytes: 1024 }),
    ).rejects.toThrow(/over/)
    await expect(
      collectProfile(path.join(dir, "profile"), { maxFiles: 1 }),
    ).rejects.toThrow(/over/)
  })
})

describe("sealing and opening", () => {
  const dek = generateDek()
  const vaultId = "vault-1"

  async function sealed(): Promise<{ blob: Buffer; archive: ProfileArchive }> {
    const archive: ProfileArchive = {
      ...(await collectProfile(await sampleProfile())),
      cookies: [
        {
          name: "SID",
          value: "abc",
          domain: ".google.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
        },
      ],
    }
    return { blob: await sealArchive(dek, vaultId, archive), archive }
  }

  it("round-trips the files, the folders and the cookies", async () => {
    const { blob, archive } = await sealed()
    const opened = await openArchive(dek, vaultId, blob)

    expect(opened.cookies).toEqual(archive.cookies)
    expect(opened.entries).toEqual(archive.entries)

    const out = path.join(dir, "restored")
    await writeProfile(out, opened)
    expect(
      await fs.readFile(path.join(out, "Default", "Cookies"), "utf8"),
    ).toBe("sqlite bytes")
    expect(
      (await fs.stat(path.join(out, "Default", "IndexedDB"))).isDirectory(),
    ).toBe(true)
    expect((await fs.stat(out)).mode & 0o777).toBe(0o700)
    expect(
      (await fs.stat(path.join(out, "Default", "Cookies"))).mode & 0o777,
    ).toBe(0o600)
  })

  it("is ciphertext: no file's bytes show in it", async () => {
    const { blob } = await sealed()
    expect(blob.includes(Buffer.from("sqlite bytes"))).toBe(false)
    expect(blob.includes(Buffer.from("Cookies"))).toBe(false)
  })

  it("refuses a tampered archive, another vault's id and another key", async () => {
    const { blob } = await sealed()
    const tampered = Buffer.from(blob)
    tampered[tampered.length - 20] ^= 1

    await expect(openArchive(dek, vaultId, tampered)).rejects.toThrow()
    await expect(openArchive(dek, "vault-2", blob)).rejects.toThrow()
    await expect(openArchive(generateDek(), vaultId, blob)).rejects.toThrow()
  })

  it("refuses what packs a path out of the folder, even sealed with the key", async () => {
    for (const bad of [
      "../outside",
      "/etc/passwd",
      "Default/../../x",
      "a//b",
      "./a",
      "a\\b",
    ]) {
      const packed = packProfile({
        entries: [{ path: bad, data: Buffer.from("x") }],
        cookies: [],
        bytes: 1,
      })
      const blob = encrypt(dek, gzipSync(packed), archiveAad(vaultId))

      await expect(openArchive(dek, vaultId, blob), bad).rejects.toThrow(/path/)
    }
  })

  it("refuses a pack that says more than it holds, or is not one", () => {
    const packed = packProfile({
      entries: [{ path: "a", data: Buffer.from("hello") }],
      cookies: [],
      bytes: 5,
    })

    expect(() => unpackProfile(packed.subarray(0, packed.length - 2))).toThrow()
    expect(() => unpackProfile(Buffer.from("not a profile"))).toThrow()
    expect(unpackProfile(packed).entries).toEqual([
      { path: "a", data: Buffer.from("hello") },
    ])
  })

  it("never writes into a folder that is there already", async () => {
    const { blob } = await sealed()
    const out = path.join(dir, "taken")
    await fs.mkdir(out)

    await expect(
      writeProfile(out, await openArchive(dek, vaultId, blob)),
    ).rejects.toThrow()
  })
})
