/**
 * Bounds on a tool's groups (#232, lib/core/tool-groups/). A grouping comes
 * from the owner, or from an assistant's proposal the owner reads all of
 * before agreeing, so each part is kept to what a person can read; its two
 * programs run on the owner's machine like a wrapper's, under run_code's
 * limits (code/limits.ts) and these.
 */

/** Groups one tool has, besides those made one per value. */
export const MAX_GROUPS_PER_TOOL = 20
/**
 * Groups a per-value grouping holds that the owner's answers made, one per
 * value (each person a message went to): counted apart from
 * MAX_GROUPS_PER_TOOL, since a group is made by an answer rather than
 * typed. At the bound an ask offers no answer for the value alone.
 */
export const MAX_VALUE_GROUPS_PER_GROUPING = 1000
/** Values one group holds. */
export const MAX_VALUES_PER_GROUP = 200
/** One value (a canonical id), in characters. */
export const MAX_GROUP_VALUE_CHARS = 200
/** The name shown for one value, in characters. */
export const MAX_GROUP_LABEL_CHARS = 100
/** A group's name, in characters. */
export const MAX_GROUP_NAME_CHARS = 60
/** One of the two programs, in characters: the owner reads it whole. */
export const MAX_SCRIPT_CHARS = 10_000
/** The tools of its server the programs may call. */
export const MAX_GROUP_CALLS = 10
/** One argument's JSON Pointer, in characters. */
export const MAX_GROUP_ARGUMENT_CHARS = 200
/**
 * Arguments one grouping is decided by (#246): a mail's /to, /cc and /bcc,
 * every value of each counting.
 */
export const MAX_GROUP_ARGUMENTS = 5
/**
 * Values one call is decided by, a list's items each counting, over all
 * of the grouping's arguments (#246). A call with more is unreadable for
 * grouping (decide.ts), never decided by the first of them.
 */
export const MAX_GROUP_CALL_VALUES = 50
/**
 * One run of a program, from start to end, the calls it waits on included;
 * also every run one call's values take together (a list's items run one
 * at a time, each within what is left of it).
 */
export const GROUP_SCRIPT_TIMEOUT_MS = 20_000
/** Calls one run of a program makes. */
export const MAX_GROUP_SCRIPT_CALLS = 5
/** The most characters of a call's answer a program is handed. */
export const MAX_GROUP_ANSWER_CHARS = 100_000
/**
 * Values a save runs the programs on: the ones typed on the owner's page (a
 * canonical id made of each) and the new ones of a proposal (a name made of
 * each). A value past it is left without a name, or refused on the page.
 */
export const MAX_SCRIPTED_VALUES_PER_SAVE = 50
