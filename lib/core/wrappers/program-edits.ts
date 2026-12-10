import { invalid } from "../errors"

/**
 * update_wrapper's program_edits (#215): a tool's program changed by exact
 * replacements rather than sent whole, so a small fix to a big program costs
 * a few hundred characters. Each edit's `old` must be in the program exactly
 * once as the edits before it left it; they apply in order. The program they
 * make is checked as a whole one is (definition.ts resolveDefinition) and
 * shown to the owner in full, with its diff, like any other.
 */

export type ProgramEdit = { old: string; new: string }

/** The program's own line ends, as resolveDefinition reads a program. */
function lineEnds(text: string): string {
  return text.replace(/\r\n?/g, "\n")
}

function ordinal(n: number): string {
  const tens = n % 100
  const suffix =
    tens >= 11 && tens <= 13
      ? "th"
      : (({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ??
        "th")
  return `${n}${suffix}`
}

function occurrences(text: string, part: string): number {
  let count = 0
  let at = text.indexOf(part)

  while (at !== -1) {
    count += 1
    at = text.indexOf(part, at + part.length)
  }

  return count
}

/**
 * The program `edits` make of `program`, the tool's as it stands. Throws a
 * validation error naming the first edit that misses, and why, so nothing
 * is asked of the owner.
 */
export function applyProgramEdits(
  tool: string,
  program: string,
  edits: readonly ProgramEdit[],
): string {
  let current = lineEnds(program)

  edits.forEach((edit, index) => {
    const which = `${tool}'s program_edits[${index}] (the ${ordinal(index + 1)})`
    const old = lineEnds(edit.old)

    if (old.length === 0) {
      throw invalid(
        `${which}: its old text is empty. Give the exact text to replace.`,
      )
    }

    const count = occurrences(current, old)

    if (count === 0) {
      throw invalid(
        `${which}: its old text is not in the program as the edits before it left it. Copy it exactly from get_wrapper's program, white space and line ends included.`,
      )
    }

    if (count > 1) {
      throw invalid(
        `${which}: its old text is in the program ${count} times. Take in more of the text around it, so it names one place.`,
      )
    }

    const at = current.indexOf(old)
    current =
      current.slice(0, at) + lineEnds(edit.new) + current.slice(at + old.length)
  })

  return current
}
