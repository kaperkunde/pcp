import { statfsSync } from "node:fs"

import { dataDir } from "../data-dir"
import { PcpError } from "../errors"

/**
 * The disk PCP keeps its data on, watched so that it never fills: past
 * DISK_WARN_SHARE the owner's bell says so, and at DISK_STOP_SHARE PCP takes
 * no new files into its own store, which would leave the database no room to
 * write. In every edition. A hosted PCP's data folder has a quota of its
 * own, which `statfs` reports as the disk.
 */

/** The share of the disk used past which the owner is told. */
export const DISK_WARN_SHARE = 0.8
/** The share used at which PCP's own store takes no new files. */
export const DISK_STOP_SHARE = 0.95

/** What is used and what PCP's user may still write, in bytes. */
export type DiskSpace = { usedBytes: number; freeBytes: number }

function readDisk(): DiskSpace | null {
  try {
    const stats = statfsSync(dataDir())
    return {
      // Blocks kept for root are neither used nor free, as `df` counts.
      usedBytes: (stats.blocks - stats.bfree) * stats.bsize,
      freeBytes: stats.bavail * stats.bsize,
    }
  } catch {
    // The folder is not there yet, or the system does not say.
    return null
  }
}

let reader: () => DiskSpace | null = readDisk

/** Tests: a disk of their own, or the real one again with null. */
export function setDiskReader(next: (() => DiskSpace | null) | null): void {
  reader = next ?? readDisk
}

/** The share of the disk used, 0 to 1; null where it cannot be read. */
export function diskUsedShare(): number | null {
  const disk = reader()
  const size = disk ? disk.usedBytes + disk.freeBytes : 0

  return disk && size > 0 ? disk.usedBytes / size : null
}

export const DISK_FULL_MESSAGE = `The disk PCP keeps its data on is ${DISK_STOP_SHARE * 100}% full, so PCP files takes nothing new: delete files you no longer need, or free space on that disk.`

/** Refuses a new file once the disk is at DISK_STOP_SHARE. */
export function refuseFullDisk(): void {
  if ((diskUsedShare() ?? 0) >= DISK_STOP_SHARE) {
    throw new PcpError("state", DISK_FULL_MESSAGE)
  }
}
