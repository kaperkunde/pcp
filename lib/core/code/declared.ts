import { z } from "zod"

import { TOOL_TIER_LABELS, type ToolTier } from "../constants"
import { placeholderIn } from "../masked-placeholders"
import { canonicalJson, visible, type ShownText } from "../permission-rules"
import { collectHandleIds } from "../result-handles"
import { findPlaceholders } from "../wrappers/placeholders"
import {
  MAX_CALLS_PER_RUN,
  MAX_DECLARED_ARGS_CHARS,
  MAX_DECLARED_CALLS,
  MAX_DECLARED_ENTRIES,
  RUN_APPROVAL_MS,
} from "./limits"

/**
 * A run's declaration (#226): run_<tier>'s `requires`, the calls a program
 * says it will make, before it starts, so that the owner answers once for
 * all of them rather than once per stop.
 *
 * Each entry names one tool exactly (a server's short name and the tool's,
 * as pcp.call takes them, or "pcp" and one of PCP's own a program may call;
 * never a pattern or a whole server), how many calls of it the run makes
 * at most (`times`, 1 when left out), and optionally arguments it fixes
 * (`args`: top-level arguments whose values a call must have exactly). An
 * argument the entry leaves out may be anything, and the owner's page says
 * so. A fixed value is text the owner can read: never a kept result's
 * handle, a secret or a placeholder for one.
 *
 * Nothing here decides a level: the gateway (gateway.ts, run_<tier>) looks
 * each entry up as a call of it would be (blocked, the entry's tier, the
 * token's levels and the tool's groups, #232), and only the entries that
 * would ask go on the owner's page, as one `run` request
 * (permissions.ts). The owner's yes covers those entries for one run of
 * that program (RUN_APPROVAL_MS, `runCoverage` below): a call that matches
 * one, while its count lasts, runs as if allowed; anything else is decided
 * as it always is.
 */

/** One entry of a declaration, as the gateway reads it. */
export type DeclaredCall = {
  server: string
  tool: string
  /** Top-level arguments with fixed values; null when it fixes none. */
  args: Record<string, unknown> | null
  times: number
}

const ARGS_DESCRIPTION =
  "Top-level arguments with exactly these values, plain ones only; those left out may be anything."

/** run_<tier>'s `requires`, as its input schema publishes it. */
export const requiresInput = z
  .array(
    z.object({
      server: z
        .string()
        .min(1)
        .max(200)
        .describe("The server's short name, or \"pcp\" for PCP's own tools."),
      tool: z
        .string()
        .min(1)
        .max(200)
        .describe("The tool's name on that server, exactly: one tool."),
      args: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(ARGS_DESCRIPTION),
      times: z
        .number()
        .int()
        .min(1)
        .max(MAX_CALLS_PER_RUN)
        .optional()
        .describe(
          "How many calls of it the run makes at most; 1 when left out.",
        ),
    }),
  )
  .min(1)
  .max(MAX_DECLARED_ENTRIES)

/** What an entry is called in an answer or on the page: server/tool. */
export function entryName(entry: { server: string; tool: string }): string {
  return `${entry.server}/${entry.tool}`
}

/**
 * The declaration as the gateway uses it, or why it is refused: every
 * entry's bounds and fixed values checked, nothing looked up yet.
 */
export function readDeclaration(
  input: ReadonlyArray<{
    server: string
    tool: string
    args?: Record<string, unknown>
    times?: number
  }>,
): { ok: true; entries: DeclaredCall[] } | { ok: false; error: string } {
  if (input.length === 0 || input.length > MAX_DECLARED_ENTRIES) {
    return {
      ok: false,
      error: `requires names 1 to ${MAX_DECLARED_ENTRIES} calls.`,
    }
  }

  const entries: DeclaredCall[] = []
  const seen = new Set<string>()
  let total = 0

  for (const given of input) {
    const name = entryName(given)
    const times = given.times ?? 1

    if (!Number.isSafeInteger(times) || times < 1) {
      return {
        ok: false,
        error: `${name}: times is a whole number, 1 or more.`,
      }
    }

    total += times
    const args =
      given.args && Object.keys(given.args).length > 0 ? given.args : null

    if (args) {
      if ((JSON.stringify(args) ?? "").length > MAX_DECLARED_ARGS_CHARS) {
        return {
          ok: false,
          error: `${name}: its args are longer than a declaration fixes (${MAX_DECLARED_ARGS_CHARS.toLocaleString("en")} characters of JSON). Leave a long value free.`,
        }
      }

      let secrets: unknown[]

      try {
        secrets = findPlaceholders(args)
      } catch {
        secrets = [true]
      }

      if (
        secrets.length > 0 ||
        collectHandleIds(args, { loose: true }).length > 0 ||
        placeholderIn(args) !== null
      ) {
        return {
          ok: false,
          error: `${name}: a declaration fixes plain values the owner can read, never a kept result's handle, a secret or a [kept: …] or [secret: …] placeholder. Leave that argument out of args: the call may then have any value there.`,
        }
      }
    }

    const key = `${name}\n${canonicalJson(args)}`

    if (seen.has(key)) {
      return {
        ok: false,
        error: `${name} is declared twice with the same args: name it once, with times.`,
      }
    }

    seen.add(key)
    entries.push({ server: given.server, tool: given.tool, args, times })
  }

  if (total > MAX_DECLARED_CALLS) {
    return {
      ok: false,
      error: `requires names ${total} calls in all; a declaration names ${MAX_DECLARED_CALLS} at most.`,
    }
  }

  return { ok: true, entries }
}

/** Whether a call's checked arguments have every value the entry fixes. */
export function argsMatch(
  fixed: Record<string, unknown> | null,
  args: Record<string, unknown>,
): boolean {
  if (!fixed) {
    return true
  }

  return Object.entries(fixed).every(
    ([key, value]) =>
      Object.hasOwn(args, key) &&
      canonicalJson(args[key]) === canonicalJson(value),
  )
}

/**
 * The names an entry fixes that the tool's inputSchema does not have, when
 * it lists its properties and takes no others; none otherwise.
 */
export function unknownArguments(
  fixed: Record<string, unknown> | null,
  inputSchema: string | null,
): string[] {
  if (!fixed || !inputSchema) {
    return []
  }

  let schema: unknown

  try {
    schema = JSON.parse(inputSchema)
  } catch {
    return []
  }

  if (
    schema === null ||
    typeof schema !== "object" ||
    typeof (schema as { properties?: unknown }).properties !== "object" ||
    (schema as { properties?: unknown }).properties === null
  ) {
    return []
  }

  const properties = (schema as { properties: Record<string, unknown> })
    .properties
  const open = (schema as { additionalProperties?: unknown })
    .additionalProperties

  if (open !== false && Object.keys(properties).length === 0) {
    return []
  }

  return Object.keys(fixed).filter((key) => !Object.hasOwn(properties, key))
}

/** One argument as the owner reads it: its name and its value as JSON. */
export type ShownArgument = { name: string; value: string }

/** An entry's fixed arguments, sorted by name, each value as JSON. */
export function shownArguments(
  fixed: Record<string, unknown> | null,
): ShownArgument[] {
  return Object.keys(fixed ?? {})
    .sort()
    .map((name) => ({ name, value: JSON.stringify(fixed![name]) ?? "null" }))
}

/** An entry's arguments in a line: the fixed ones, then what is free. */
export function argumentsText(fixed: Record<string, unknown> | null): string {
  const shown = shownArguments(fixed)

  return shown.length === 0
    ? "any arguments"
    : `${shown.map((arg) => `${arg.name} = ${arg.value}`).join(", ")}; any other arguments`
}

export function timesText(times: number): string {
  return times === 1 ? "1 call" : `up to ${times} calls`
}

/**
 * One entry the owner was asked about (permissions.ts RunAsk): the server
 * by id, for matching a call, and by short name and name, for the page.
 */
export type AskedEntry = {
  serverId: string
  slug: string
  serverName: string
  tool: string
  tier: ToolTier
  args: Record<string, unknown> | null
  times: number
  /**
   * The tool's level depends on one argument's value (#232): how it came
   * out for this entry, for the owner only (never in what an assistant
   * reads). `unreadable` when the entry leaves that argument free, so the
   * strictest of the groups' levels applied, as for a value PCP cannot
   * read; otherwise the groups its fixed value falls in.
   */
  group?: {
    argument: string
    unreadable: boolean
    groups: string[]
    label: string | null
  }
}

/**
 * What one approved run lets through: each entry the owner was shown, for
 * as many calls as it names. `take` answers whether a call that would ask
 * is one of them, and counts it; it holds no level and lifts no block (the
 * gateway asks it only for a call that came out at "ask"). Synchronous, so
 * calls the run makes at once never take the same count twice.
 */
export type RunCoverage = {
  take: (
    serverId: string,
    tool: string,
    args: Record<string, unknown>,
  ) => boolean
  /** How many of each entry's calls were made under the owner's yes. */
  lines: () => string[]
  /** When the owner said yes, and when this run took that yes. */
  allowed: RunAllowed
  /**
   * Told of every call the run makes, declared or not, as it starts; what it
   * returns is told how the call ended. One that never says so may have
   * done something.
   */
  watch: (server: string, tool: string) => (end: WatchedEnd) => void
  /**
   * Whether the run certainly did nothing the yes was for, so it may be
   * used again: the run failed, or a declared call did, and no call changed
   * anything, or may have, or read what the owner was asked about.
   */
  unused: (failed: boolean) => boolean
}

/** The owner's yes to a run, for the duplicate guard (calls/guard.ts). */
export type RunAllowed = { at: Date; takenAt: Date }

/** How a call of the run ended, as RunCoverage.watch is told. */
export type WatchedEnd = {
  ok: boolean
  /** It asked the owner instead of running. */
  asked: boolean
  /** It is in the Read tier. */
  read: boolean
  /** It certainly did nothing (calls/guard.ts didNothing). */
  nothing: boolean
}

export function runCoverage(
  entries: AskedEntry[],
  allowed: RunAllowed,
): RunCoverage {
  const used = entries.map(() => 0)
  // Calls that did something, or may have; one under way is among them.
  let effects = 0
  let missed = false
  // The entry that fixes the most first, so a call that fits a narrow
  // entry does not use up a wider one's count.
  const order = entries
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        Object.keys(b.entry.args ?? {}).length -
        Object.keys(a.entry.args ?? {}).length,
    )

  return {
    allowed,
    watch(server, tool) {
      const declared = entries.some(
        (entry) => entry.slug === server && entry.tool === tool,
      )
      effects += 1

      return ({ ok, asked, read, nothing }) => {
        if (asked || nothing || (read && !(ok && declared))) {
          effects -= 1
        }

        missed ||= declared && !ok && !asked
      }
    },
    unused: (failed) => effects === 0 && (failed || missed),
    take(serverId, tool, args) {
      for (const { entry, index } of order) {
        if (
          entry.serverId === serverId &&
          entry.tool === tool &&
          used[index]! < entry.times &&
          argsMatch(entry.args, args)
        ) {
          used[index] = (used[index] ?? 0) + 1
          return true
        }
      }

      return false
    },
    lines() {
      return entries.length === 0
        ? []
        : [
            `Calls the owner allowed for this run (#226), as declared in requires:\n${entries
              .map(
                (entry, index) =>
                  `- ${entryName({ server: entry.slug, tool: entry.tool })}: ${used[index]} of ${entry.times} made`,
              )
              .join(
                "\n",
              )}\nA call outside them, or past its count, asked as any call does.`,
          ]
    },
  }
}

/**
 * A `run` request (permissions.ts): one run of one program, by the entry it
 * came through, and the declared calls its yes covers. The whole of it is
 * the request's identity (requestHash): the same program sent again with
 * the same declaration through the same entry finds it, and nothing else
 * does.
 */
export type RunAsk = {
  /** The entry it came through: run_read, run_write or run_destructive. */
  entry: string
  tier: ToolTier
  language: string
  code: string
  /** The declaration as sent, every entry. */
  declared: DeclaredCall[]
  /** The entries that would ask: the only ones shown and covered. */
  asked: AskedEntry[]
}

/** One entry as the owner's page lists it (permissions.ts `run`). */
export type RunShownEntry = {
  name: string
  serverName: string
  tier: ToolTier
  times: number
  /** The fixed arguments; empty when every argument is free. */
  args: ShownArgument[]
}

/** A `run` request as the owner's page shows it (components/run-review.tsx). */
export type RunShown = {
  entries: RunShownEntry[]
  /** Declared entries that ask nothing (their levels allow them already). */
  alreadyAllowed: number
  language: string
  /** Minutes the yes waits for its run. */
  minutes: number
}

export function runShown(ask: RunAsk): RunShown {
  return {
    entries: ask.asked.map((entry) => ({
      name: visible(entryName({ server: entry.slug, tool: entry.tool }), {
        oneLine: true,
      }),
      serverName: visible(entry.serverName, { oneLine: true }),
      tier: entry.tier,
      times: entry.times,
      args: shownArguments(entry.args).map((arg) => ({
        name: visible(arg.name, { oneLine: true }),
        value: visible(arg.value),
      })),
    })),
    alreadyAllowed: ask.declared.length - ask.asked.length,
    language: ask.language,
    minutes: RUN_APPROVAL_MS / 60_000,
  }
}

/** A `run` request in words: for the owner's page and the assistant. */
export function describeRunAsk(ask: RunAsk): {
  title: string
  lines: string[]
  warning: string | null
  full: ShownText[]
  ownerOnly: string[]
} {
  const destructive = ask.asked.filter((entry) => entry.tier === "destructive")
  const others = ask.declared.length - ask.asked.length
  const ownerOnly = ask.asked.flatMap((entry) => {
    const name = entryName({ server: entry.slug, tool: entry.tool })

    if (!entry.group) {
      return []
    }

    return [
      entry.group.unreadable
        ? `${name}: its level depends on ${entry.group.argument}, which the declaration leaves free, so the strictest level of its groups applies; your yes covers these calls whatever value they have there, unless a group blocks it.`
        : `${name}: ${entry.group.argument} is ${entry.group.label ?? "a value"}${entry.group.groups.length > 0 ? `, in ${entry.group.groups.join(", ")}` : ""}, whose level asks you.`,
    ]
  })

  return {
    title: "Allow these calls for one run of a program?",
    lines: [
      ...ask.asked.map(
        (entry) =>
          `${entryName({ server: entry.slug, tool: entry.tool })} (${TOOL_TIER_LABELS[entry.tier]}), ${timesText(entry.times)}: ${argumentsText(entry.args)}`,
      ),
      ...(others > 0
        ? [
            others === 1
              ? "1 other tool the declaration names runs without asking: your levels allow it already."
              : `${others} other tools the declaration names run without asking: your levels allow them already.`,
          ]
        : []),
      `Your yes is for one run of this ${ask.language} program through ${ask.entry}, started within ${RUN_APPROVAL_MS / 60_000} minutes: it sets no level, and a later run asks again. Only when the run fails and certainly did nothing may the same run be tried again on your yes in that time. A call the declaration does not name, or one past its count, asks you on its own, and so does one with a kept value to put back.`,
      ...ownerOnly,
    ],
    warning:
      destructive.length > 0
        ? `${destructive.length === 1 ? "One of these is" : `${destructive.length} of these are`} Destructive: ${destructive.map((entry) => entryName({ server: entry.slug, tool: entry.tool })).join(", ")} can change or delete things for good.`
        : null,
    full: [{ label: `The program (${ask.language})`, text: visible(ask.code) }],
    ownerOnly,
  }
}

/** What the owner's yes answers, for check_permission. */
export function approvedRunText(ask: RunAsk): string {
  return `The owner allowed this run. Call ${ask.entry} again now with the same code${ask.language === "javascript" ? "" : " and language"} and the same requires, within ${RUN_APPROVAL_MS / 60_000} minutes: that run makes the declared calls the owner was asked about without stopping, each up to its count. Only one such run has this yes, and it holds for another try only when the run's answer says so; a call outside the declaration still asks.`
}
