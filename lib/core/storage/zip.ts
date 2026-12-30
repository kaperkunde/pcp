import type { Readable } from "node:stream"
import { PassThrough } from "node:stream"

import { ZipFile } from "yazl"

import { PcpError } from "../errors"
import type { StorageFolder } from "./files"
import { MAX_DEPTH, MAX_ZIP_ENTRIES } from "./limits"

/**
 * A whole store as one zip, for the owner's own page (the Files page's
 * "Download all files"): every folder is listed first, so what cannot be
 * zipped is refused before anything is sent, then each file is opened,
 * decrypted and streamed in turn as the zip is read. Nothing is compressed
 * (most stored files already are, and it would cost the machine), and
 * nothing is kept or written anywhere.
 *
 * Links are left out: a plain folder's could point anywhere. A file that
 * changes while the zip is made breaks the download rather than leaving a
 * wrong file in it.
 */

type Listed = { path: string; folder: boolean; size: number; modified: Date }

/** Every file and folder under the root, MAX_ZIP_ENTRIES at most. */
async function listAll(folder: StorageFolder): Promise<Listed[]> {
  const found: Listed[] = []
  const queue = [{ path: "", depth: 0 }]

  while (queue.length > 0) {
    const at = queue.shift()!
    const listing = await folder.list(at.path, MAX_ZIP_ENTRIES, MAX_ZIP_ENTRIES)

    for (const entry of listing.entries) {
      if (entry.type !== "file" && entry.type !== "folder") continue

      found.push({
        path: entry.path,
        folder: entry.type === "folder",
        size: entry.size ?? 0,
        modified: new Date(entry.modified),
      })

      if (entry.type === "folder") {
        if (at.depth >= MAX_DEPTH) {
          throw tooMuch("folders are nested too deep")
        }

        queue.push({ path: entry.path, depth: at.depth + 1 })
      }
    }

    if (listing.truncated || found.length > MAX_ZIP_ENTRIES) {
      throw tooMuch(`there are more than ${MAX_ZIP_ENTRIES} files and folders`)
    }
  }

  return found
}

function tooMuch(why: string): PcpError {
  return new PcpError(
    "state",
    `PCP cannot zip this store: ${why}. Download folders' files one by one.`,
  )
}

/** A name as a zip takes it: no backslash, which would read as a folder. */
function zipPath(top: string, path: string): string {
  return `${top}/${path}`.replaceAll("\\", "_")
}

/**
 * The zip's bytes as they are made, under a top folder `top`; `close` is
 * called once, when the zip is done, broke or was given up on.
 */
export async function zipStore(
  folder: StorageFolder,
  top: string,
  close: () => void,
): Promise<Readable> {
  let ended = false
  const end = () => {
    if (ended) return
    ended = true
    close()
  }

  try {
    const entries = await listAll(folder)
    const zip = new ZipFile()
    const out = new PassThrough()
    let current: Readable | null = null

    const fail = (error: unknown) => {
      current?.destroy()
      out.destroy(error instanceof Error ? error : new Error(String(error)))
    }

    out.once("close", () => {
      current?.destroy()
      end()
    })
    zip.on("error", fail)

    for (const entry of entries) {
      const name = zipPath(top, entry.path)

      if (entry.folder) {
        zip.addEmptyDirectory(name, { mtime: entry.modified })
        continue
      }

      zip.addReadStreamLazy(
        name,
        { compress: false, size: entry.size, mtime: entry.modified },
        (done) => {
          if (out.destroyed) return

          folder.open(entry.path).then(
            (file) => {
              current = file.stream
              file.stream.once("error", fail)

              if (out.destroyed) {
                file.stream.destroy()
                return
              }

              done(null, file.stream)
            },
            (error: unknown) => fail(error),
          )
        },
      )
    }

    zip.outputStream.pipe(out)
    zip.end()
    return out
  } catch (error) {
    end()
    throw error
  }
}
