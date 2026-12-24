import { crc32, inflateRaw } from "node:zlib"
import { promisify } from "node:util"

import { invalid } from "../errors"
import { MAX_ZIP_ENTRIES } from "./limits"

/**
 * Reads a zip an assistant hands over to publish. Untrusted input: every
 * offset is checked, a file is unpacked only up to the size the zip states
 * (and `accept` was asked about), and its checksum has to match. Stored and
 * deflated files only; an encrypted or Zip64 one is refused.
 */

const inflate = promisify(inflateRaw)

const END = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
/** The end record, and the longest comment that may follow it. */
const END_BYTES = 22
const MAX_COMMENT = 0xffff

export type ZipEntry = {
  /** As the zip names it, with / between folders. */
  name: string
  size: number
  read(): Promise<Buffer>
}

const damaged = () => invalid("That zip cannot be read: it is damaged.")

/** Every file of a zip (its folders left out), nothing unpacked yet. */
export function readZip(zip: Buffer): ZipEntry[] {
  const end = endRecord(zip)
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)

  if (count === 0xffff || at === 0xffffffff) {
    throw invalid("That zip is in the Zip64 format, which PCP does not read.")
  }

  if (count > MAX_ZIP_ENTRIES) {
    throw invalid(`That zip lists more than ${MAX_ZIP_ENTRIES} entries.`)
  }

  const entries: ZipEntry[] = []

  for (let index = 0; index < count; index++) {
    if (at + 46 > end || zip.readUInt32LE(at) !== CENTRAL) throw damaged()

    const flags = zip.readUInt16LE(at + 8)
    const method = zip.readUInt16LE(at + 10)
    const crc = zip.readUInt32LE(at + 16)
    const packed = zip.readUInt32LE(at + 20)
    const size = zip.readUInt32LE(at + 24)
    const nameEnd = at + 46 + zip.readUInt16LE(at + 28)
    const local = zip.readUInt32LE(at + 42)

    if (nameEnd > end) throw damaged()

    const name = zip.toString("utf8", at + 46, nameEnd).replaceAll("\\", "/")
    at = nameEnd + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)

    if (name.endsWith("/")) continue

    if (flags & 1) {
      throw invalid("That zip is encrypted: publish one without a password.")
    }

    if (method !== 0 && method !== 8) {
      throw invalid(`${name} is packed in a way PCP does not read.`)
    }

    entries.push({
      name,
      size,
      async read() {
        if (local + 30 > zip.length || zip.readUInt32LE(local) !== LOCAL) {
          throw damaged()
        }

        const from =
          local +
          30 +
          zip.readUInt16LE(local + 26) +
          zip.readUInt16LE(local + 28)

        if (from + packed > zip.length) throw damaged()

        const raw = zip.subarray(from, from + packed)
        const bytes =
          method === 0
            ? Buffer.from(raw)
            : size === 0
              ? Buffer.alloc(0)
              : await inflate(raw, { maxOutputLength: size }).catch(() => {
                  throw damaged()
                })

        if (bytes.length !== size || crc32(bytes) !== crc) throw damaged()

        return bytes
      },
    })
  }

  return entries
}

function endRecord(zip: Buffer): number {
  const lowest = Math.max(0, zip.length - END_BYTES - MAX_COMMENT)

  for (let at = zip.length - END_BYTES; at >= lowest; at--) {
    if (
      zip.readUInt32LE(at) === END &&
      at + END_BYTES + zip.readUInt16LE(at + 20) === zip.length
    ) {
      return at
    }
  }

  throw damaged()
}
