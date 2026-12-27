/**
 * A three-way merge of texts, line by line, as diff3 does it: what changed
 * from the base on one side only is taken from that side, what both sides
 * changed the same way is taken once, and what they changed differently is
 * a conflict, written between markers for a person to settle. Pure: no
 * database, no I/O.
 */

export const CONFLICT_START = "<<<<<<< Yours"
export const CONFLICT_MIDDLE = "======="
export const CONFLICT_END = ">>>>>>> PCP's suggestion"

export type LineMerge = {
  text: string
  /** How many places are marked for a person to settle. */
  conflicts: number
}

/** The most lines a side may have; past it, the whole text is one conflict. */
const MAX_LINES = 2_000
/**
 * The same for a diff, which compares two texts once: a skill's longest text
 * (MAX_SKILL_BODY) in lines of 12 characters, in a table of 32 MB.
 */
const MAX_DIFF_LINES = 4_000

function lines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n")
}

/**
 * The pairs of indices of a longest common subsequence of two lists of
 * lines, in order.
 */
function commonLines(a: string[], b: string[]): Array<[number, number]> {
  const rows = a.length + 1
  const cols = b.length + 1
  // 16 bits hold any count up to the bounds above.
  const table = new Uint16Array(rows * cols)

  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] =
        a[i] === b[j]
          ? table[(i + 1) * cols + j + 1]! + 1
          : Math.max(table[(i + 1) * cols + j]!, table[i * cols + j + 1]!)
    }
  }

  const pairs: Array<[number, number]> = []
  let i = 0
  let j = 0

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      pairs.push([i, j])
      i++
      j++
    } else if (table[(i + 1) * cols + j]! >= table[i * cols + j + 1]!) {
      i++
    } else {
      j++
    }
  }

  return pairs
}

function same(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index])
}

function conflict(mine: string[], theirs: string[]): string[] {
  return [CONFLICT_START, ...mine, CONFLICT_MIDDLE, ...theirs, CONFLICT_END]
}

/** Merges `mine` and `theirs`, both changed from `base`. */
export function mergeLines(
  base: string,
  mine: string,
  theirs: string,
): LineMerge {
  const original = lines(base)
  const ours = lines(mine)
  const other = lines(theirs)

  if (same(ours, other) || same(other, original)) {
    return { text: ours.join("\n"), conflicts: 0 }
  }

  if (same(ours, original)) {
    return { text: other.join("\n"), conflicts: 0 }
  }

  if (
    original.length > MAX_LINES ||
    ours.length > MAX_LINES ||
    other.length > MAX_LINES
  ) {
    return { text: conflict(ours, other).join("\n"), conflicts: 1 }
  }

  const toMine = new Map(commonLines(original, ours))
  const toTheirs = new Map(commonLines(original, other))
  // Lines of the base both sides kept: the merge is settled around them.
  const anchors: Array<[number, number, number]> = []

  for (let index = 0; index < original.length; index++) {
    const m = toMine.get(index)
    const t = toTheirs.get(index)

    if (m !== undefined && t !== undefined) {
      anchors.push([index, m, t])
    }
  }

  anchors.push([original.length, ours.length, other.length])

  const out: string[] = []
  let conflicts = 0
  let at: [number, number, number] = [0, 0, 0]

  for (const anchor of anchors) {
    const was = original.slice(at[0], anchor[0])
    const left = ours.slice(at[1], anchor[1])
    const right = other.slice(at[2], anchor[2])

    if (same(left, right) || same(right, was)) {
      out.push(...left)
    } else if (same(left, was)) {
      out.push(...right)
    } else {
      out.push(...conflict(left, right))
      conflicts++
    }

    if (anchor[0] < original.length) {
      out.push(original[anchor[0]]!)
    }

    at = [anchor[0] + 1, anchor[1] + 1, anchor[2] + 1]
  }

  return { text: out.join("\n"), conflicts }
}

/** One line of a diff: kept, taken out, or put in. */
export type DiffLine = { kind: "same" | "removed" | "added"; text: string }

/**
 * The lines of `after` against `before`, in order: what both keep, what is
 * taken out, what is put in. What both start and end with is set aside
 * first, so a small change to a long text still shows as one; where what is
 * left has more than MAX_DIFF_LINES on a side, every line of the one is taken out
 * and every line of the other put in.
 */
export function diffLines(before: string, after: string): DiffLine[] {
  const allOld = before === "" ? [] : lines(before)
  const allNow = after === "" ? [] : lines(after)
  const shorter = Math.min(allOld.length, allNow.length)
  let start = 0
  let end = 0

  while (start < shorter && allOld[start] === allNow[start]) {
    start++
  }

  while (end < shorter - start && allOld.at(-1 - end) === allNow.at(-1 - end)) {
    end++
  }

  const kept = (text: string): DiffLine => ({ kind: "same", text })

  return [
    ...allOld.slice(0, start).map(kept),
    ...diffMiddle(
      allOld.slice(start, allOld.length - end),
      allNow.slice(start, allNow.length - end),
    ),
    ...allOld.slice(allOld.length - end).map(kept),
  ]
}

function diffMiddle(old: string[], now: string[]): DiffLine[] {
  if (old.length > MAX_DIFF_LINES || now.length > MAX_DIFF_LINES) {
    return [
      ...old.map((text) => ({ kind: "removed" as const, text })),
      ...now.map((text) => ({ kind: "added" as const, text })),
    ]
  }

  const out: DiffLine[] = []
  let i = 0
  let j = 0
  const anchors: Array<[number, number]> = [
    ...commonLines(old, now),
    [old.length, now.length],
  ]

  for (const [a, b] of anchors) {
    for (; i < a; i++) out.push({ kind: "removed", text: old[i]! })
    for (; j < b; j++) out.push({ kind: "added", text: now[j]! })

    if (a < old.length) {
      out.push({ kind: "same", text: old[a]! })
    }

    i = a + 1
    j = b + 1
  }

  return out
}

/** Whether a text still has a marker of a conflict in it. */
export function hasConflictMarkers(text: string): boolean {
  return lines(text).some(
    (line) =>
      line.startsWith("<<<<<<< ") ||
      line.startsWith(">>>>>>> ") ||
      line === CONFLICT_MIDDLE,
  )
}
