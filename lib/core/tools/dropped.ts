/**
 * Arguments a tool no longer takes: for one release a call that still gives
 * one runs without it, with a note in front of the answer, and then it is
 * refused like any unknown key (docs/breaking-changes.md). Never published:
 * the tool's schema does not know it. A renamed argument is an alias
 * instead (define.ts).
 */

/** Each name, and why it is gone: "a link has no download limit". */
export type DroppedArguments = Readonly<Record<string, string>>

/** The arguments without those the tool dropped, and a note for each. */
export function withoutDropped(
  args: Record<string, unknown>,
  dropped: DroppedArguments | undefined,
): { args: Record<string, unknown>; names: string[]; notes: string[] } {
  const names = Object.keys(dropped ?? {}).filter((name) =>
    Object.hasOwn(args, name),
  )

  return {
    args:
      names.length === 0
        ? args
        : Object.fromEntries(
            Object.entries(args).filter(([name]) => !names.includes(name)),
          ),
    names,
    notes: names.map(
      (name) =>
        `${name} was removed and does nothing: ${dropped![name]}. Leave it out.`,
    ),
  }
}
