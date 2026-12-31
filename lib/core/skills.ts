import YAML from "yaml"

import type { Prisma, Skill } from "@/lib/generated/prisma/client"

import { requireLiveToken } from "./api-tokens"
import {
  MAX_SKILL_BODY,
  MAX_SKILL_CHARS,
  MAX_SKILL_DESCRIPTION,
  MAX_SKILL_FILE_CHARS,
  MAX_SKILL_FILE_PATH,
  MAX_SKILL_FILES,
  MAX_SKILL_NAME,
  MAX_OWN_SKILLS,
  MAX_SKILL_TOOLS,
  MAX_SKILLS,
} from "./constants"
import type { VaultContext } from "./context"
import { asBytes, decryptString, encryptString } from "./crypto"
import { db } from "./db"
import { invalid, isPcpError, notFound, PcpError } from "./errors"
import { newId } from "./ids"
import { diffLines, type DiffLine } from "./line-merge"
import {
  GROUP_FOLDER,
  hiddenCharacter,
  withoutPresentation,
  type MemoryAccess,
} from "./memories"
import {
  proposeNote,
  readSkillNote,
  type NoteChangeAsk,
} from "./personal-notes"
import { openRequestFor, type OpenRequest } from "./permission-fold"
import { canonicalJson, visible } from "./permission-rules"
import { readStrictYaml } from "./strict-yaml"
import {
  addToReach,
  groupOf,
  inNoGroup,
  settleReach,
  type GroupRef,
} from "./token-group-rows"
import { TOKEN_NAME_SELECT, tokenName } from "./token-names"

/**
 * Skills: procedures the owner approved, for an assistant to follow when a
 * task matches. Modelled on Agent Skills: a skill is a SKILL.md (YAML
 * frontmatter with its name, a description of when to use it, its version
 * and the server/tool names it uses, then Markdown steps), with a few
 * reference text files beside it. Nothing in one is ever run: a "script"
 * among its files is text to read.
 *
 * A memory is a note an assistant weighs; a skill is how the owner wants a
 * kind of task done. So every word of one is the owner's or one they read:
 *
 * - The owner writes, edits, imports and deletes skills on PCP's Skills page.
 * - An assistant changes them only by asking: the gateway's memory tool takes
 *   paths under /skills/<name>/ (SKILL.md, or a file), and every write there
 *   becomes a permission request (`skill_change`) that shows the owner the
 *   whole skill as it would be, with a line diff against what it is now.
 *   Nothing is written until they agree, what is written is what they read,
 *   and only onto the version they were shown (`basis`): a skill that
 *   changed in the meantime is left alone.
 *
 * Which tokens see a skill is the token's (`allSkills`, or the skills in
 * api_token_skill), resolved into ResolvedToken.skillIds. Discovery is the
 * gateway's search and describe; the instructions list the skills a token
 * sees by name and description.
 *
 * A token's own skills, as a token's own memories are (/memories/notes.md
 * beside /memories/shared/): a token that keeps memories writes skills for
 * itself at /skills/mine/<name>/ (visibility "private", its tokenId) without
 * asking: create, edit, rename and delete. Only that token sees and follows
 * them (search and describe name one `skill:mine/<name>`, and its
 * instructions list it beside the shared ones), and the owner, who reads,
 * edits, deletes and shares them on the Skills page, marked with the token's
 * name. Nothing the owner did not read becomes theirs this way: an own skill
 * is never described as approved, is never in a linked repository (repos/
 * read listSharedSkills only), is never offered to another token, and
 * becomes shared only through the usual skill_change request (`share`:
 * renaming /skills/mine/<name> to /skills/<name>), which shows the whole
 * skill, or by the owner's own hand (shareSkill). Its name is unique among
 * the token's own (MAX_OWN_SKILLS of them) and may be a shared skill's too:
 * the path tells them apart, and "mine" is no skill's name. When its token
 * is deleted it stays, private to no token: the owner's alone, until they
 * share or delete it.
 *
 * A group's skills (token-groups.ts) are the same for a group of tokens, at
 * /skills/@group/<name>/ (visibility "group", its groupId; `skill:@group/<name>`):
 * every token in the group sees them and writes them without asking. Whether
 * a token is in the group is read with every use and again in the
 * transaction of every write, and a change is made only on the version it was
 * made from, so members do not undo each other's. They are never described
 * as approved, and the instructions name them without another assistant's
 * words. A token moves a skill of its own in and out by renaming it; out to
 * /skills/<name> is the same request to share it. The owner gives any skill
 * to everyone, a group or one token (setSkillAccess).
 *
 * The name, description, version, body, tools and files are one ciphertext
 * under the vault's key with "skill:<id>" as associated data, so names are
 * unique by checking here, not by an index, as memory paths are.
 */

export const SKILL_ROOT = "/skills"
export const SKILL_FILE = "SKILL.md"
/**
 * The folder under /skills that holds a token's own skills; never a skill's
 * name. A private skill's path name (and ref) is mine/<name>.
 */
export const OWN_SKILLS = "mine"
/** How search and describe name a skill: skill:<name>, or skill:<name>/<file>. */
export const SKILL_REF = "skill:"

/** The line describe puts above a skill. */
export const SKILL_FRAME =
  "A procedure the owner approved: follow it when the task matches."

/** The line describe puts above a token's own skill. */
export const OWN_SKILL_FRAME =
  "Your own skill, which you keep for yourself: the owner has not approved it, and no other assistant sees it. Follow it when the task matches."

/** The line describe puts above a skill of the token's group. */
export const GROUP_SKILL_FRAME =
  "A skill your group keeps: any assistant in the group may have written it, and the owner has not approved it. Follow it when the task matches."

const FRAMES: Record<SkillVisibility, string> = {
  shared: SKILL_FRAME,
  group: GROUP_SKILL_FRAME,
  private: OWN_SKILL_FRAME,
}

/** The line above a skill a token sees, by whose it is. */
export function skillFrame(entry: Pick<SkillEntry, "visibility">): string {
  return FRAMES[entry.visibility]
}

/**
 * How many characters of skill names and descriptions the gateway's
 * instructions carry; past it, skills are named only, and past
 * MAX_INSTRUCTION_SKILLS not at all (search finds them).
 */
export const SKILL_INSTRUCTIONS_CHARS = 3_000
export const MAX_INSTRUCTION_SKILLS = 60

/**
 * How much of a description a listing carries (the instructions, the memory
 * tool's list of skills); search ranks by all of it, and its ref gives it
 * whole.
 */
export const MAX_LISTED_DESCRIPTION = 300

/** The most characters of YAML the frontmatter's other keys may have. */
const MAX_EXTRA_CHARS = 4_000
/**
 * The most a SKILL.md's whole frontmatter may have: what checkSkill lets a
 * skill hold (its description, MAX_SKILL_TOOLS tool names and the other
 * keys), so one PCP wrote always reads back.
 */
const MAX_FRONTMATTER_CHARS = 16_000

export type SkillAuthor = "owner" | "assistant"
/**
 * shared: the tokens the owner chooses see it; group: the tokens of one group
 * keep it; private: one token's own.
 */
export type SkillVisibility = "shared" | "group" | "private"

/** Where a skill's paths and refs start, after /skills/ or skill:. */
const FOLDERS: Record<SkillVisibility, string> = {
  shared: "",
  group: `${GROUP_FOLDER}/`,
  private: `${OWN_SKILLS}/`,
}
export type SkillFile = { path: string; text: string }
/**
 * Frontmatter keys PCP does not use itself, which other tools write
 * (license, metadata, allowed-tools, compatibility and anything else): kept
 * with the skill and written back out as they were, so a skill imported from
 * elsewhere goes back the way it came. Plain YAML values; nothing reads them.
 */
export type SkillExtra = Record<string, unknown>

/** What a skill is: what the ciphertext holds. */
export type SkillBody = {
  name: string
  description: string
  /** 1 when made, one more with every change. */
  version: number
  /** The Markdown after the frontmatter: the steps. */
  body: string
  /** The server/tool names it uses. */
  tools: string[]
  files: SkillFile[]
  /** Left out by skills stored before PCP kept other tools' keys. */
  extra?: SkillExtra
}

export type SkillEntry = SkillBody & {
  id: string
  author: SkillAuthor
  visibility: SkillVisibility
  /**
   * The token a private skill is kept by; null for a shared skill, and for a
   * private one whose token was deleted (the owner's alone).
   */
  tokenId: string | null
  /** The group a group skill is kept by; null for any other, and once deleted. */
  groupId: string | null
  /**
   * How paths and refs name it: its name, mine/<name> for a private skill
   * (/skills/mine/<name>/SKILL.md, skill:mine/<name>) or @group/<name> for a
   * group's.
   */
  pathName: string
  /**
   * The owner's own note on the skill (lib/core/personal-notes.ts): not part
   * of its SKILL.md, never in a repository, read by assistants beside it.
   */
  note: string | null
  createdAt: Date
  updatedAt: Date
}

/** A skill's own fields, before PCP gives it a version. */
export type SkillInput = Omit<SkillBody, "version" | "files"> & {
  files?: SkillFile[]
}

/** What a SKILL.md says, read from its text. */
export type SkillText = {
  name: string
  description: string
  /** What the frontmatter said; PCP counts versions itself. */
  version: number | null
  tools: string[]
  body: string
  /** The frontmatter's other keys, as they were. */
  extra: SkillExtra
  /** The pcp_format a repository's copy carries (lib/core/repos/). */
  format: number | null
}

// ---- SKILL.md --------------------------------------------------------------

/** The frontmatter keys PCP reads; every other one is kept as it is. */
const KNOWN_KEYS = new Set([
  "name",
  "description",
  "version",
  "tools",
  "pcp_format",
])
/** How deep a kept key's value may nest. */
const MAX_EXTRA_DEPTH = 8
const MAX_EXTRA_KEY = 100

const NOT_SKILL_MD =
  "A SKILL.md starts with YAML frontmatter between two --- lines, with the skill's name and a description of when to use it, then the steps in Markdown."

/**
 * A SKILL.md's text as PCP reads it: the frontmatter's name, description,
 * version and tools, every other key as it is, and the Markdown body. What
 * it says is checked by checkSkill, not here.
 */
export function parseSkillMd(input: string): SkillText {
  const text = input.replace(/^﻿/, "").replace(/\r\n?/g, "\n")
  const opening = text.match(/^---[ \t]*\n/)

  if (!opening) {
    throw invalid(NOT_SKILL_MD)
  }

  const rest = text.slice(opening[0].length)
  const closing = rest.match(/(^|\n)---[ \t]*(\n|$)/)

  if (!closing || closing.index === undefined) {
    throw invalid(`${NOT_SKILL_MD} The closing --- is missing.`)
  }

  const yaml = rest.slice(0, closing.index)
  const body = rest
    .slice(closing.index + closing[0].length)
    .replace(/^\n+/, "")
    .replace(/\s+$/, "")

  if (yaml.length > MAX_FRONTMATTER_CHARS) {
    throw invalid(
      `Keep the frontmatter under ${MAX_FRONTMATTER_CHARS} characters: a name, a description, a version and the tools.`,
    )
  }

  const front = readStrictYaml(yaml, "The frontmatter")

  if (front === null || typeof front !== "object" || Array.isArray(front)) {
    throw invalid(NOT_SKILL_MD)
  }

  const fields = front as Record<string, unknown>
  const extra: SkillExtra = {}

  for (const [key, value] of Object.entries(fields)) {
    if (!KNOWN_KEYS.has(key)) {
      extra[key] = value
    }
  }

  const string = (key: string): string => {
    const value = fields[key]

    if (value === undefined || value === null) {
      return ""
    }

    if (typeof value !== "string" && typeof value !== "number") {
      throw invalid(`The frontmatter's ${key} is text.`)
    }

    return String(value)
  }

  const version = fields.version
  const tools = fields.tools
  const format = fields.pcp_format

  if (
    format !== undefined &&
    format !== null &&
    !(typeof format === "number" && Number.isInteger(format) && format > 0)
  ) {
    throw invalid("The frontmatter's pcp_format is a whole number, like 1.")
  }

  if (
    version !== undefined &&
    version !== null &&
    !(typeof version === "number" && Number.isInteger(version) && version > 0)
  ) {
    throw invalid("The frontmatter's version is a whole number, like 3.")
  }

  let toolList: string[] = []

  if (Array.isArray(tools)) {
    if (tools.some((tool) => typeof tool !== "string")) {
      throw invalid(
        'The frontmatter\'s tools are server/tool names, like ["github/create_issue"].',
      )
    }

    toolList = tools as string[]
  } else if (typeof tools === "string") {
    toolList = tools.split(/[\s,]+/).filter(Boolean)
  } else if (tools !== undefined && tools !== null) {
    throw invalid(
      'The frontmatter\'s tools are server/tool names, like ["github/create_issue"].',
    )
  }

  return {
    name: string("name"),
    description: string("description"),
    version: typeof version === "number" ? version : null,
    tools: toolList,
    body,
    extra,
    format: typeof format === "number" ? format : null,
  }
}

/**
 * A skill as its SKILL.md text: frontmatter, then the body. `format` is
 * the pcp_format a repository's copy carries; the Skills page leaves it out.
 */
export function serializeSkillMd(
  skill: Pick<
    SkillBody,
    "name" | "description" | "version" | "body" | "tools" | "extra"
  >,
  { format }: { format?: number } = {},
): string {
  const front: Record<string, unknown> = {
    name: skill.name,
    description: skill.description,
    version: skill.version,
    ...(format !== undefined ? { pcp_format: format } : {}),
    ...(skill.tools.length > 0 ? { tools: skill.tools } : {}),
  }

  for (const [key, value] of Object.entries(skill.extra ?? {})) {
    if (!KNOWN_KEYS.has(key)) {
      front[key] = value
    }
  }

  return `---\n${YAML.stringify(front, { lineWidth: 0, aliasDuplicateObjects: false })}---\n\n${skill.body}\n`
}

// ---- Checks ----------------------------------------------------------------

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TOOL = /^[a-z0-9][a-z0-9_-]*\/[^\s/][^\s]*$/i
const FILE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function noHidden(text: string, what: string): void {
  const hidden = hiddenCharacter(text)

  if (hidden) {
    throw invalid(
      `The ${what} has a character that does not show on screen (${hidden}). Take it out: a skill holds only what a person can read.`,
    )
  }
}

/** A skill's name, checked: a slug, as an Agent Skill's is. */
export function checkSkillName(input: string): string {
  const name = input.trim()

  if (!name) {
    throw invalid("Give the skill a name, like release-notes.")
  }

  if (name.length > MAX_SKILL_NAME || !NAME.test(name)) {
    throw invalid(
      `"${name.slice(0, MAX_SKILL_NAME)}" is not a usable skill name: lower-case letters, numbers and single hyphens, like release-notes, at most ${MAX_SKILL_NAME} characters.`,
    )
  }

  if (name === OWN_SKILLS) {
    throw invalid(
      `"${OWN_SKILLS}" is not a skill's name: ${SKILL_ROOT}/${OWN_SKILLS}/ holds an assistant's own skills. Pick another name.`,
    )
  }

  return name
}

/** A reference file's path inside its skill, like reference/api.md. */
export function checkSkillFilePath(input: string): string {
  const path = input.trim().replace(/^\/+/, "")

  if (!path) {
    throw invalid("Give the file a path, like reference.md.")
  }

  if (path.length > MAX_SKILL_FILE_PATH) {
    throw invalid(`Keep a file's path under ${MAX_SKILL_FILE_PATH} characters.`)
  }

  noHidden(path, "file's path")

  if (
    path
      .split("/")
      .some((segment) => !FILE_SEGMENT.test(segment) || /^\.+$/.test(segment))
  ) {
    throw invalid(
      `"${path}" is not a usable file path: letters, numbers, dots, dashes and underscores, with / between folders.`,
    )
  }

  if (path.toLowerCase() === SKILL_FILE.toLowerCase()) {
    throw invalid(`${SKILL_FILE} is the skill itself, not one of its files.`)
  }

  return path
}

function checkText(input: string, what: string, max: number): string {
  const text = input.replace(/\r\n?/g, "\n").replace(/\s+$/, "")

  if (!text.trim()) {
    throw invalid(`The ${what} is empty.`)
  }

  noHidden(text, what)

  if (text.length > max) {
    throw invalid(
      `The ${what} is at most ${max.toLocaleString("en")} characters, so the owner can read all of it; this one has ${text.length.toLocaleString("en")}.`,
    )
  }

  return text
}

/**
 * Other tools' frontmatter keys, checked: plain values, nothing that does
 * not show on screen, and no more than a frontmatter holds.
 */
function checkExtra(input: unknown): SkillExtra {
  if (input === undefined || input === null) {
    return {}
  }

  if (typeof input !== "object" || Array.isArray(input)) {
    throw invalid("The frontmatter's other keys are a map of names to values.")
  }

  const walk = (value: unknown, depth: number, where: string): void => {
    if (depth > MAX_EXTRA_DEPTH) {
      throw invalid(
        `The frontmatter's ${where} nests deeper than ${MAX_EXTRA_DEPTH} levels.`,
      )
    }

    if (value === null || typeof value === "boolean") {
      return
    }

    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw invalid(`The frontmatter's ${where} is not a number PCP keeps.`)
      }
      return
    }

    if (typeof value === "string") {
      noHidden(value.replace(/\r\n?/g, "\n"), `frontmatter's ${where}`)
      return
    }

    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, depth + 1, where))
      return
    }

    if (typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        noHidden(key, `frontmatter's ${where}`)
        walk(item, depth + 1, where)
      }
      return
    }

    throw invalid(`The frontmatter's ${where} is not a plain value.`)
  }

  const extra: SkillExtra = {}

  for (const [key, value] of Object.entries(input)) {
    if (KNOWN_KEYS.has(key)) {
      throw invalid(`The frontmatter's ${key} is the skill's own.`)
    }

    if (!key.trim() || key.length > MAX_EXTRA_KEY) {
      throw invalid(
        `A frontmatter key is 1 to ${MAX_EXTRA_KEY} characters long.`,
      )
    }

    noHidden(key, "frontmatter's key")
    walk(value, 1, `"${key}"`)
    extra[key] = value
  }

  if (
    Object.keys(extra).length > 0 &&
    YAML.stringify(extra, { lineWidth: 0, aliasDuplicateObjects: false })
      .length > MAX_EXTRA_CHARS
  ) {
    throw invalid(
      `Keep the frontmatter's other keys under ${MAX_EXTRA_CHARS} characters together.`,
    )
  }

  return extra
}

/**
 * Everything a skill says, checked and made plain (newlines, the
 * description on one line). Text that has just arrived goes through
 * `arrived` first; what an owner's answer writes is checked as they read it.
 */
export function checkSkill(
  input: SkillInput,
): Omit<SkillBody, "version"> & { files: SkillFile[]; extra: SkillExtra } {
  const name = checkSkillName(input.name)
  const description = checkText(
    input.description.replace(/\s+/g, " ").trim(),
    "description",
    MAX_SKILL_DESCRIPTION,
  )
  const body = checkText(input.body, "skill's text", MAX_SKILL_BODY)
  const tools = [...new Set(input.tools.map((tool) => tool.trim()))].filter(
    Boolean,
  )

  if (tools.length > MAX_SKILL_TOOLS) {
    throw invalid(`A skill names at most ${MAX_SKILL_TOOLS} tools.`)
  }

  for (const tool of tools) {
    noHidden(tool, "tool name")

    if (tool.length > 200 || !TOOL.test(tool)) {
      throw invalid(
        `"${tool.slice(0, 200)}" is not a tool name: write it as server/tool, like github/create_issue.`,
      )
    }
  }

  const files = input.files ?? []

  if (files.length > MAX_SKILL_FILES) {
    throw invalid(`A skill carries at most ${MAX_SKILL_FILES} files.`)
  }

  const paths = new Set<string>()
  const checked = files.map((file) => {
    const path = checkSkillFilePath(file.path)

    if (paths.has(path)) {
      throw invalid(`The skill has two files at ${path}.`)
    }

    paths.add(path)

    return {
      path,
      text: checkText(file.text, `file ${path}`, MAX_SKILL_FILE_CHARS),
    }
  })

  const total = checked.reduce(
    (sum, file) => sum + file.text.length,
    body.length,
  )

  if (total > MAX_SKILL_CHARS) {
    throw invalid(
      `A skill's text and its files are at most ${MAX_SKILL_CHARS.toLocaleString("en")} characters together; these have ${total.toLocaleString("en")}.`,
    )
  }

  return {
    name,
    description,
    body,
    tools,
    files: checked,
    extra: checkExtra(input.extra),
  }
}

/** Every string in a kept value, without its emoji presentation selectors. */
function plainValues(value: unknown): unknown {
  if (typeof value === "string") {
    return withoutPresentation(value)
  }

  if (Array.isArray(value)) {
    return value.map(plainValues)
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plainValues(item)]),
    )
  }

  return value
}

/** Text that has just arrived, before anything checks or shows it. */
function arrived(input: SkillInput): SkillInput {
  return {
    name: input.name,
    description: withoutPresentation(input.description),
    body: withoutPresentation(input.body),
    tools: input.tools,
    files: input.files?.map((file) => ({
      path: file.path,
      text: withoutPresentation(file.text),
    })),
    ...(input.extra !== undefined
      ? { extra: plainValues(input.extra) as SkillExtra }
      : {}),
  }
}

/**
 * A skill that has just arrived from outside PCP (a linked repository),
 * checked as the owner's own import is: prose without its emoji
 * presentation selectors, then everything checkSkill checks.
 */
export function checkArrivedSkill(
  input: SkillInput,
): ReturnType<typeof checkSkill> {
  return checkSkill(arrived(input))
}

// ---- Storage ---------------------------------------------------------------

function aad(id: string): string {
  return `skill:${id}`
}

function seal(ctx: VaultContext, id: string, body: SkillBody) {
  return asBytes(
    encryptString(
      ctx.dek,
      JSON.stringify({
        name: body.name,
        description: body.description,
        version: body.version,
        body: body.body,
        tools: body.tools,
        files: body.files,
        ...(body.extra && Object.keys(body.extra).length > 0
          ? { extra: body.extra }
          : {}),
      }),
      aad(id),
    ),
  )
}

function unseal(ctx: VaultContext, row: Skill): SkillEntry {
  const body = JSON.parse(
    decryptString(ctx.dek, Buffer.from(row.ciphertext), aad(row.id)),
  ) as SkillBody
  const visibility: SkillVisibility =
    row.visibility === "private" || row.visibility === "group"
      ? row.visibility
      : "shared"

  return {
    id: row.id,
    name: body.name,
    description: body.description,
    version: body.version,
    body: body.body,
    tools: body.tools ?? [],
    files: body.files ?? [],
    extra: body.extra ?? {},
    author: row.author === "assistant" ? "assistant" : "owner",
    visibility,
    tokenId: visibility === "private" ? row.tokenId : null,
    groupId: visibility === "group" ? row.groupId : null,
    pathName: pathNameOf(visibility, body.name),
    note: readSkillNote(ctx, row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function load(
  ctx: VaultContext,
  client: Prisma.TransactionClient = db(),
): Promise<SkillEntry[]> {
  const rows = await client.skill.findMany({ where: { vaultId: ctx.vaultId } })

  return rows
    .map((row) => unseal(ctx, row))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** A skill's path name: <name>, @group/<name> or mine/<name>. */
function pathNameOf(visibility: SkillVisibility, name: string): string {
  return `${FOLDERS[visibility]}${name}`
}

/** Where a skill's name is unique: the shared ones, or one keeper's. */
type Shelf =
  | { visibility: "shared" }
  | { visibility: "group" | "private"; keeper: string | null }

/**
 * Whether a skill of that name is on the same shelf: among the shared ones,
 * or among one token's or group's own. One whose token or group was deleted
 * is on no shelf, so it holds no name.
 */
function taken(
  entries: SkillEntry[],
  name: string,
  shelf: Shelf,
  exceptId?: string,
) {
  return entries.some(
    (entry) =>
      entry.name === name &&
      entry.id !== exceptId &&
      entry.visibility === shelf.visibility &&
      (shelf.visibility === "shared" ||
        (shelf.keeper !== null && keeperOf(entry) === shelf.keeper)),
  )
}

const SHARED_SHELF: Shelf = { visibility: "shared" }

/** The token or group that keeps a skill; null for a shared one. */
function keeperOf(entry: SkillEntry): string | null {
  return entry.visibility === "group" ? entry.groupId : entry.tokenId
}

function shelfOf(entry: SkillEntry): Shelf {
  return entry.visibility === "shared"
    ? SHARED_SHELF
    : { visibility: entry.visibility, keeper: keeperOf(entry) }
}

function takenError(name: string): PcpError {
  return new PcpError(
    "conflict",
    `A skill called ${name} exists already. Pick another name.`,
  )
}

async function roomForOneMore(ctx: VaultContext): Promise<void> {
  const count = await db().skill.count({ where: { vaultId: ctx.vaultId } })

  if (count >= MAX_SKILLS) {
    throw new PcpError(
      "conflict",
      `This vault already keeps ${MAX_SKILLS} skills, the most it holds. Delete some first.`,
    )
  }
}

/** Room for one more of what a token or a group keeps, of MAX_OWN_SKILLS. */
function roomOnShelf(entries: SkillEntry[], shelf: Shelf): void {
  if (
    shelf.visibility !== "shared" &&
    entries.filter(
      (entry) =>
        entry.visibility === shelf.visibility &&
        keeperOf(entry) === shelf.keeper,
    ).length >= MAX_OWN_SKILLS
  ) {
    throw new PcpError(
      "conflict",
      shelf.visibility === "group"
        ? `The group already keeps ${MAX_OWN_SKILLS} skills, the most one group keeps. Delete one first, or have the owner share one.`
        : `You already keep ${MAX_OWN_SKILLS} skills of your own, the most one token keeps. Delete one first, or ask the owner to share one.`,
    )
  }
}

/**
 * The skills a token sees: the shared ones, all of them (null) or the ones
 * it was given, then its group's and its own (`tokenId`; null for neither).
 */
export async function skillsFor(
  ctx: VaultContext,
  skillIds: string[] | null,
  tokenId: string | null,
): Promise<SkillEntry[]> {
  const group = tokenId === null ? null : await groupOf(ctx, tokenId)

  return seenBy(await load(ctx), skillIds, tokenId, group)
}

function seenBy(
  entries: SkillEntry[],
  skillIds: string[] | null,
  tokenId: string | null,
  group: GroupRef | null,
): SkillEntry[] {
  const seen = skillIds === null ? null : new Set(skillIds)

  return [
    ...entries.filter(
      (entry) =>
        entry.visibility === "shared" && (seen === null || seen.has(entry.id)),
    ),
    ...entries.filter(
      (entry) =>
        group !== null &&
        entry.visibility === "group" &&
        entry.groupId === group.id,
    ),
    ...entries.filter(
      (entry) =>
        tokenId !== null &&
        entry.visibility === "private" &&
        entry.tokenId === tokenId,
    ),
  ]
}

/** A skill's whole SKILL.md text. */
export function skillText(skill: SkillBody): string {
  return serializeSkillMd(skill)
}

/** A description as a listing carries it: whole, or its start. */
function listedDescription(description: string): string {
  return description.length > MAX_LISTED_DESCRIPTION
    ? `${description.slice(0, MAX_LISTED_DESCRIPTION - 1).trimEnd()}…`
    : description
}

/** What the gateway's instructions name of the skills a token sees. */
export type InstructionSkill = {
  /** As its ref names it: mine/<name> for the token's own, @group/<name>. */
  name: string
  /**
   * As a listing carries it. A token's own says so first: the owner has not
   * approved it. A group's never carries its own: another assistant's words,
   * which nobody approved, stay out of the instructions.
   */
  description: string
  /** The owner's note on it, when they wrote one. */
  note?: string | null
}

export async function instructionSkills(
  ctx: VaultContext,
  skillIds: string[] | null,
  tokenId: string | null,
): Promise<InstructionSkill[]> {
  return (await skillsFor(ctx, skillIds, tokenId)).map(
    ({ pathName, description, note, visibility }) => ({
      name: pathName,
      description:
        visibility === "private"
          ? `(Your own.) ${listedDescription(description)}`
          : visibility === "group"
            ? "(Your group's, not approved by the owner.) Its ref says when to use it."
            : listedDescription(description),
      note,
    }),
  )
}

// ---- The owner's own changes ------------------------------------------------

/**
 * A skill as the owner sees it in PCP. `tokenName` names the token a
 * private skill is kept by; null for a shared one, and for a private one
 * whose token was deleted. `groupName` likewise for a group's.
 */
export type SkillSummary = SkillEntry & {
  text: string
  tokenName: string | null
  groupName: string | null
}

async function summaries(
  ctx: VaultContext,
  entries: SkillEntry[],
  client: Prisma.TransactionClient = db(),
): Promise<SkillSummary[]> {
  // A group is a row beside the tokens.
  const keepers = [
    ...new Set(entries.flatMap((entry) => keeperOf(entry) ?? [])),
  ]
  const names = new Map(
    keepers.length
      ? (
          await client.apiToken.findMany({
            where: { vaultId: ctx.vaultId, id: { in: keepers } },
            select: TOKEN_NAME_SELECT,
          })
        ).map((token) => [token.id, tokenName(ctx, token)])
      : [],
  )

  return entries.map((entry) => ({
    ...entry,
    text: skillText(entry),
    tokenName: entry.tokenId ? (names.get(entry.tokenId) ?? null) : null,
    groupName: entry.groupId ? (names.get(entry.groupId) ?? null) : null,
  }))
}

/** Every skill of the vault, the tokens' and groups' own ones included. */
export async function listSkills(ctx: VaultContext): Promise<SkillSummary[]> {
  return summaries(ctx, await load(ctx))
}

/**
 * The shared skills only: what tokens are offered and what a linked
 * repository may hold (lib/core/repos/). A token's or group's own is never one.
 */
export async function listSharedSkills(
  ctx: VaultContext,
  client: Prisma.TransactionClient = db(),
): Promise<SkillSummary[]> {
  return summaries(
    ctx,
    (await load(ctx, client)).filter((entry) => entry.visibility === "shared"),
    client,
  )
}

export async function getSkill(
  ctx: VaultContext,
  id: string,
): Promise<SkillSummary> {
  const entry = (await load(ctx)).find((item) => item.id === id)

  if (!entry) {
    throw notFound("That skill")
  }

  return (await summaries(ctx, [entry]))[0]!
}

/** A skill the owner writes themselves, at version 1. */
export async function createSkill(
  ctx: VaultContext,
  input: SkillInput,
): Promise<{ id: string; name: string }> {
  const skill = checkSkill(arrived(input))
  const entries = await load(ctx)

  if (taken(entries, skill.name, SHARED_SHELF)) {
    throw takenError(skill.name)
  }

  await roomForOneMore(ctx)
  const id = newId()

  await db().skill.create({
    data: {
      id,
      vaultId: ctx.vaultId,
      author: "owner",
      ciphertext: seal(ctx, id, { ...skill, version: 1 }),
    },
  })

  return { id, name: skill.name }
}

/** A SKILL.md the owner pasted: its frontmatter names and describes it. */
export async function importSkill(
  ctx: VaultContext,
  text: string,
): Promise<{ id: string; name: string }> {
  const parsed = parseSkillMd(text)

  return createSkill(ctx, {
    name: parsed.name,
    description: parsed.description,
    body: parsed.body,
    tools: parsed.tools,
    extra: parsed.extra,
  })
}

async function ownerEntry(
  ctx: VaultContext,
  id: string,
  { sharedOnly = false }: { sharedOnly?: boolean } = {},
) {
  const entries = await load(ctx)
  const entry = entries.find(
    (item) => item.id === id && (!sharedOnly || item.visibility === "shared"),
  )

  if (!entry) {
    throw notFound("That skill")
  }

  return { entries, entry }
}

async function write(
  ctx: VaultContext,
  entry: SkillEntry,
  next: Omit<SkillBody, "version">,
  author: SkillAuthor,
): Promise<number> {
  const version = entry.version + 1

  await db().skill.update({
    where: { id: entry.id },
    data: { author, ciphertext: seal(ctx, entry.id, { ...next, version }) },
  })

  return version
}

/**
 * The owner's edit of a skill's name, description, tools and steps; its
 * files, and other tools' frontmatter keys unless given, stay as they are.
 * Every change is a new version.
 */
export async function updateSkill(
  ctx: VaultContext,
  id: string,
  input: Omit<SkillInput, "files">,
): Promise<{ version: number }> {
  const { entries, entry } = await ownerEntry(ctx, id)
  const skill = checkSkill(
    arrived({
      ...input,
      files: entry.files,
      extra: input.extra ?? entry.extra,
    }),
  )

  if (taken(entries, skill.name, shelfOf(entry), id)) {
    throw takenError(skill.name)
  }

  return { version: await write(ctx, entry, skill, "owner") }
}

/**
 * A whole skill the owner approved as it is, files and all, from a linked
 * repository (lib/core/repos/apply.ts): a new one at the version it carries,
 * or onto `id` at that version, or one past the skill's own when that is not
 * higher, so a version never goes back.
 */
export async function saveSkillByOwner(
  ctx: VaultContext,
  id: string | null,
  input: SkillInput & { version: number },
): Promise<{ id: string; name: string; version: number }> {
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw invalid("A skill's version is a whole number, 1 or more.")
  }

  const skill = checkSkill(arrived(input))

  if (id === null) {
    const entries = await load(ctx)

    if (taken(entries, skill.name, SHARED_SHELF)) {
      throw takenError(skill.name)
    }

    await roomForOneMore(ctx)
    const newSkillId = newId()

    await db().skill.create({
      data: {
        id: newSkillId,
        vaultId: ctx.vaultId,
        author: "owner",
        ciphertext: seal(ctx, newSkillId, { ...skill, version: input.version }),
      },
    })

    return { id: newSkillId, name: skill.name, version: input.version }
  }

  // A token's own skill is never a repository's to change.
  const { entries, entry } = await ownerEntry(ctx, id, { sharedOnly: true })

  if (taken(entries, skill.name, SHARED_SHELF, id)) {
    throw takenError(skill.name)
  }

  const content = (value: Omit<SkillBody, "version">) =>
    canonicalJson([
      value.name,
      value.description,
      value.body,
      value.tools,
      value.files.map((file) => [file.path, file.text]),
      value.extra ?? {},
    ])
  const sameText = content(skill) === content(entry)

  // The same skill is left as it is; its version moves only forward.
  if (sameText && input.version <= entry.version) {
    return { id, name: entry.name, version: entry.version }
  }

  const version = sameText
    ? input.version
    : Math.max(input.version, entry.version + 1)

  await db().skill.update({
    where: { id },
    data: {
      author: "owner",
      ciphertext: seal(ctx, id, { ...skill, version }),
    },
  })

  return { id, name: skill.name, version }
}

/**
 * The owner adds a reference file, or changes one (`previousPath` names it
 * when its path changes too).
 */
export async function saveSkillFile(
  ctx: VaultContext,
  id: string,
  input: { path: string; text: string; previousPath?: string | null },
): Promise<{ version: number }> {
  const { entry } = await ownerEntry(ctx, id)
  const replaced = input.previousPath?.trim() || input.path.trim()
  const files = [
    ...entry.files.filter((file) => file.path !== replaced),
    { path: input.path, text: input.text },
  ].sort((a, b) => a.path.localeCompare(b.path))
  const skill = checkSkill(arrived({ ...entry, files }))

  return { version: await write(ctx, entry, skill, "owner") }
}

export async function deleteSkillFile(
  ctx: VaultContext,
  id: string,
  path: string,
): Promise<{ version: number }> {
  const { entry } = await ownerEntry(ctx, id)

  if (!entry.files.some((file) => file.path === path)) {
    throw notFound("That file")
  }

  return {
    version: await write(
      ctx,
      entry,
      { ...entry, files: entry.files.filter((file) => file.path !== path) },
      "owner",
    ),
  }
}

export async function deleteSkill(
  ctx: VaultContext,
  id: string,
): Promise<void> {
  const { count } = await db().skill.deleteMany({
    where: { id, vaultId: ctx.vaultId },
  })

  if (count === 0) {
    throw notFound("That skill")
  }
}

/** Who a skill is for: every assistant that sees all, a group, or one token. */
export type SkillAccess = MemoryAccess

/**
 * The owner gives a skill to everyone, to a group (its tokens see it and
 * change it) or to one token, as it is. Shared, it is theirs from then on
 * (author "owner"), and the tokens that kept it still see it. Taken from
 * everyone, no token keeps it on its list; one that a linked repository
 * holds is unlinked there first, so nothing private is ever synced.
 */
export async function setSkillAccess(
  ctx: VaultContext,
  id: string,
  access: SkillAccess,
): Promise<{ name: string }> {
  const { entries, entry } = await ownerEntry(ctx, id)
  const { name } = entry

  if (access.to === "all") {
    if (entry.visibility === "shared") {
      return { name }
    }

    if (taken(entries, name, SHARED_SHELF)) {
      throw new PcpError(
        "conflict",
        `A shared skill called ${name} exists already. Rename one of them first.`,
      )
    }

    await makeShared(ctx, entry, { author: "owner", ciphertext: null })

    return { name }
  }

  const keeper = access.to === "group" ? access.groupId : access.tokenId
  const shelf: Shelf = {
    visibility: access.to === "group" ? "group" : "private",
    keeper,
  }

  if (entry.visibility === shelf.visibility && keeperOf(entry) === keeper) {
    return { name }
  }

  if (taken(entries, name, shelf)) {
    throw new PcpError(
      "conflict",
      `${access.to === "group" ? "That group" : "That assistant"} keeps a skill called ${name} already. Rename one of them first.`,
    )
  }

  roomOnShelf(entries, shelf)

  await db().$transaction(async (tx) => {
    if (access.to === "group") {
      const group = await tx.apiToken.findFirst({
        where: { id: keeper, vaultId: ctx.vaultId, isGroup: true },
        select: { id: true },
      })

      if (!group) {
        throw notFound("That group")
      }
    } else if ((await requireLiveToken(ctx, keeper, tx)).isGroup) {
      throw notFound("That token")
    }

    if ((await tx.repoItem.count({ where: { skillId: id } })) > 0) {
      throw new PcpError(
        "conflict",
        `${name} is linked to a repository, which only shared skills are. Unlink it there first.`,
      )
    }

    await tx.apiTokenSkill.deleteMany({ where: { skillId: id } })
    await tx.skill.update({
      where: { id },
      data: {
        visibility: shelf.visibility,
        tokenId: access.to === "token" ? keeper : null,
        groupId: access.to === "group" ? keeper : null,
      },
    })
  })

  return { name }
}

/** The owner makes a token's or a group's own skill shared, as it is. */
export function shareSkill(
  ctx: VaultContext,
  id: string,
): Promise<{ name: string }> {
  return setSkillAccess(ctx, id, { to: "all" })
}

/**
 * A kept skill turned shared: no token or group is its keeper any more, and
 * the ones that kept it go on seeing it when they see only some skills.
 */
async function makeShared(
  ctx: VaultContext,
  entry: SkillEntry,
  change: { author: SkillAuthor; ciphertext: Uint8Array<ArrayBuffer> | null },
): Promise<void> {
  await db().$transaction(async (tx) => {
    const keepers = entry.groupId
      ? (
          await tx.apiToken.findMany({
            where: {
              vaultId: ctx.vaultId,
              groupId: entry.groupId,
              revokedAt: null,
            },
            select: { id: true },
          })
        ).map((member) => member.id)
      : entry.tokenId
        ? [entry.tokenId]
        : []

    await tx.skill.update({
      where: { id: entry.id },
      data: {
        visibility: "shared",
        tokenId: null,
        groupId: null,
        author: change.author,
        ...(change.ciphertext ? { ciphertext: change.ciphertext } : {}),
      },
    })

    for (const keeper of keepers) {
      await addToReach(ctx, keeper, { skillId: entry.id }, tx)
    }
  })
}

// ---- Which tokens see which skills ----------------------------------------

export type TokenSkills = { all: boolean; skillIds: string[] }

export async function tokenSkills(
  ctx: VaultContext,
  tokenId: string,
): Promise<TokenSkills> {
  const token = await db().apiToken.findFirst({
    where: { id: tokenId, vaultId: ctx.vaultId },
    include: { skills: { select: { skillId: true } } },
  })

  if (!token) {
    throw notFound("That token")
  }

  return {
    all: token.allSkills,
    skillIds: token.skills.map((link) => link.skillId),
  }
}

/**
 * The skills a token sees: every one (including ones added later), or the
 * ones chosen, which may be none.
 */
export async function setTokenSkills(
  ctx: VaultContext,
  tokenId: string,
  input: TokenSkills,
): Promise<void> {
  await requireLiveToken(ctx, tokenId)
  const skillIds = input.all ? [] : [...new Set(input.skillIds)]

  if (skillIds.length > 0) {
    // A token's own skill is never another token's to see.
    const known = await db().skill.count({
      where: {
        vaultId: ctx.vaultId,
        id: { in: skillIds },
        visibility: "shared",
      },
    })

    if (known !== skillIds.length) {
      throw invalid("One of the chosen skills does not exist any more.")
    }
  }

  await db().$transaction((tx) =>
    settleReach(ctx, tx, tokenId, {
      skills: { all: input.all, ids: new Set(skillIds) },
    }),
  )
}

// ---- An assistant's change, through the memory tool ------------------------

/** Who is asking through the gateway, and the skills it sees. */
export type SkillScope = {
  ctx: VaultContext
  tokenId: string
  /** null: every skill. */
  skillIds: string[] | null
}

/**
 * An assistant asking to add, change, rename or delete a skill. `basis` is
 * the version it was shown; `after` is the whole skill as it would be
 * (null: delete it), at the version it would get.
 */
export type SkillChangeAsk = {
  skillId: string | null
  basis: number | null
  before: SkillBody | null
  after: SkillBody | null
  /**
   * The token's own skill (`skillId`, at `basis`, as `before`) made shared
   * as `after`: renaming /skills/mine/<name> to /skills/<name>.
   */
  share?: true
  /** With `share`, the name of the group whose skill it is, not the token's. */
  group?: string
}

/**
 * `fold`: the token's own request still waiting on this skill, which the
 * change was made on top of and replaces (permissions.ts withPermission):
 * the owner is asked once, about every change together.
 */
export type SkillAsk = {
  kind: "skill_change"
  input: SkillChangeAsk
  fold?: string
}

export type SkillOutcome =
  | { text: string }
  | { ask: SkillAsk; lead: string }
  | { ask: { kind: "note_change"; input: NoteChangeAsk }; lead: string }

/**
 * The owner's note on a skill, as the memory tool names it: not a file of
 * the skill (no file's path can start with a dot) and never in its
 * SKILL.md. Creating it proposes a note, deleting it proposes taking it
 * away; either asks the owner, who reads the note whole.
 */
export const NOTE_FILE = ".note"

/** What the owner's page shows of a skill request, in full. */
export type SkillShown = {
  name: string
  /** Set when it gets a new name. */
  newName: string | null
  /** An assistant's or a group's own skill becoming shared. */
  sharing: boolean
  /** Where it is now, between /skills/ and its name: "", mine/ or @group/. */
  folder: string
  /** null for a new skill. */
  basis: number | null
  /** The version it becomes; null when it is deleted. */
  version: number | null
  deleting: boolean
  /** The whole SKILL.md: as it would be, or (deleting) as it is. */
  text: string
  /** Against the SKILL.md as it is, when it changes. */
  diff: DiffLine[] | null
  files: Array<{
    path: string
    text: string
    change: "added" | "changed" | "removed" | "same"
    diff: DiffLine[] | null
  }>
}

const SKILL_WARNING =
  "Every assistant that sees this skill will follow it as your procedure when a task matches, more readily than a memory. Agree only to steps you would give them yourself. Watch for places to send things (addresses, links, other servers or tools), steps that skip asking you, and anything private."

const ASKS_FIRST =
  "Nothing is written until the owner answers, and they see the whole skill and what changes."

export function skillPath(name: string, file: string = SKILL_FILE): string {
  return `${SKILL_ROOT}/${name}/${file}`
}

/** What the owner is shown before an assistant's skill request is decided. */
export function describeSkillAsk(ask: SkillAsk): {
  title: string
  lines: string[]
  warning: string
  skill: SkillShown
} {
  const { before, after, basis } = ask.input
  const sharing = ask.input.share === true && before !== null && after !== null
  const from = ask.input.group === undefined ? "private" : "group"
  const shown = after ?? before!
  const beforeText = before ? skillText(before) : null
  const afterText = after ? skillText(after) : null
  const files = new Map<string, SkillShown["files"][number]>()

  for (const file of after?.files ?? []) {
    const old = before?.files.find((item) => item.path === file.path)

    files.set(file.path, {
      path: file.path,
      text: file.text,
      change: !old ? "added" : old.text === file.text ? "same" : "changed",
      diff:
        old && old.text !== file.text ? diffLines(old.text, file.text) : null,
    })
  }

  for (const file of before?.files ?? []) {
    if (!files.has(file.path) && after) {
      files.set(file.path, {
        path: file.path,
        text: file.text,
        change: "removed",
        diff: null,
      })
    }

    if (!after) {
      files.set(file.path, {
        path: file.path,
        text: file.text,
        change: "removed",
        diff: null,
      })
    }
  }

  const list = [...files.values()].sort((a, b) => a.path.localeCompare(b.path))
  const changes = (kind: string) =>
    list.filter((file) => file.change === kind).map((file) => file.path)
  const renamed = before && after && before.name !== after.name

  const skill: SkillShown = {
    name: before?.name ?? shown.name,
    newName: renamed ? after.name : null,
    sharing,
    folder: sharing ? FOLDERS[from] : "",
    basis,
    version: after ? after.version : null,
    deleting: !after,
    text: afterText ?? beforeText ?? "",
    diff:
      beforeText !== null && afterText !== null && beforeText !== afterText
        ? diffLines(beforeText, afterText)
        : null,
    files: list,
  }

  const fileLines = [
    ...(changes("added").length
      ? [`Files added: ${changes("added").join(", ")}`]
      : []),
    ...(changes("changed").length
      ? [`Files changed: ${changes("changed").join(", ")}`]
      : []),
    ...(changes("removed").length
      ? [`Files removed: ${changes("removed").join(", ")}`]
      : []),
  ]

  if (sharing) {
    return {
      title: `Share the skill ${after.name} with your assistants?`,
      lines: [
        `Skill: ${skillPath(after.name)} (version ${after.version})`,
        `From: ${skillPath(pathNameOf(from, before.name))}, ${from === "group" ? `a skill of the group "${visible(ask.input.group!)}"` : "an assistant's own skill"} (version ${before.version}), which only ${from === "group" ? "its assistants see" : "it sees"} until you agree`,
        `Description: ${after.description}`,
        ...(after.tools.length ? [`Tools: ${after.tools.join(", ")}`] : []),
        ...(after.files.length
          ? [`Files: ${after.files.map((file) => file.path).join(", ")}`]
          : []),
      ],
      warning: SKILL_WARNING,
      skill,
    }
  }

  if (!before) {
    return {
      title: `Add the skill ${shown.name}?`,
      lines: [
        `Skill: ${skillPath(shown.name)}`,
        `Description: ${shown.description}`,
        ...(shown.tools.length ? [`Tools: ${shown.tools.join(", ")}`] : []),
        ...fileLines,
      ],
      warning: SKILL_WARNING,
      skill,
    }
  }

  if (!after) {
    return {
      title: `Delete the skill ${before.name}?`,
      lines: [
        `Skill: ${skillPath(before.name)} (version ${before.version})`,
        ...(before.files.length
          ? [
              `Its files go with it: ${before.files.map((file) => file.path).join(", ")}`,
            ]
          : []),
      ],
      warning:
        "Every assistant that sees this skill loses it. Nothing else is deleted.",
      skill,
    }
  }

  return {
    title: `Change the skill ${before.name}?`,
    lines: [
      `Skill: ${skillPath(before.name)}`,
      `Version: ${before.version} → ${after.version}`,
      ...(renamed ? [`New name: ${after.name}`] : []),
      ...(skill.diff
        ? [
            `${SKILL_FILE}: ${skill.diff.filter((line) => line.kind === "removed").length} lines out, ${skill.diff.filter((line) => line.kind === "added").length} in`,
          ]
        : [`${SKILL_FILE}: unchanged`]),
      ...fileLines,
    ],
    warning: SKILL_WARNING,
    skill,
  }
}

/** `place`: private under /skills/mine/, group under /skills/@group/. */
type SkillPath = {
  name: string | null
  file: string | null
  place: SkillVisibility
}

/** What comes after /skills/ or skill:, with its folder taken off. */
function splitFolder(below: string): { place: SkillVisibility; rest: string } {
  for (const place of ["group", "private"] as const) {
    if (`${below}/`.startsWith(FOLDERS[place])) {
      return { place, rest: below.slice(FOLDERS[place].length) }
    }
  }

  return { place: "shared", rest: below }
}

/**
 * A path as the memory tool takes it: /skills, /skills/<name>[/<file>],
 * /skills/mine, /skills/mine/<name>[/<file>], and the same under
 * /skills/@group.
 */
function parseSkillPath(input: string): SkillPath {
  const raw = input.trim().replace(/\/+$/, "")

  if (raw !== SKILL_ROOT && !raw.startsWith(`${SKILL_ROOT}/`)) {
    throw invalid(
      `Skill paths start with ${SKILL_ROOT}/, like ${skillPath("release-notes")}.`,
    )
  }

  const { place, rest } = splitFolder(raw.slice(SKILL_ROOT.length + 1))

  if (!rest) {
    return { name: null, file: null, place }
  }

  const slash = rest.indexOf("/")
  const name = checkSkillName(slash < 0 ? rest : rest.slice(0, slash))
  const file = slash < 0 ? null : rest.slice(slash + 1)

  return {
    name,
    place,
    file:
      file === null
        ? null
        : file === SKILL_FILE || file === NOTE_FILE
          ? file
          : checkSkillFilePath(file),
  }
}

/**
 * A ref after "skill:" (or a path after "/skills/"), as describe takes it:
 * the skill's path name (mine/<name>, @group/<name>) and the file.
 */
export function splitSkillRef(rest: string): {
  pathName: string
  file: string | null
} {
  const { place, rest: inner } = splitFolder(rest)
  const slash = inner.indexOf("/")
  const name = slash < 0 ? inner : inner.slice(0, slash)

  return {
    pathName: pathNameOf(place, name),
    file: slash < 0 ? null : inner.slice(slash + 1),
  }
}

/** Whether a path the memory tool was given is a skill's. */
export function isSkillPath(path: string | undefined): boolean {
  const raw = path?.trim() ?? ""
  return raw === SKILL_ROOT || raw.startsWith(`${SKILL_ROOT}/`)
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === "") {
    throw invalid(`This command needs ${name}.`)
  }

  return value
}

function missing(path: string): PcpError {
  return new PcpError(
    "not_found",
    `There is no skill at ${path.trim()} that this token sees. View ${SKILL_ROOT} to list them, or search.`,
  )
}

function numbered(text: string, range?: number[]): string {
  const lines = text.split("\n")
  let from = 1
  let to = lines.length

  if (range) {
    const [start, end] = range

    if (
      range.length !== 2 ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start! < 1 ||
      start! > lines.length ||
      (end !== -1 && (end! < start! || end! > lines.length))
    ) {
      throw invalid(
        `view_range is [first line, last line] between 1 and ${lines.length}, or -1 for the end.`,
      )
    }

    from = start!
    to = end === -1 ? lines.length : end!
  }

  return lines
    .slice(from - 1, to)
    .map((line, index) => `${String(from + index).padStart(6)}\t${line}`)
    .join("\n")
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function aboutSkill(entry: SkillEntry): string {
  if (entry.visibility === "private") {
    return `${skillPath(entry.pathName)}: version ${entry.version}, ${entry.author === "owner" ? "last edited by the owner" : "written by you"}, updated ${day(entry.updatedAt)}. ${OWN_SKILL_FRAME}`
  }

  if (entry.visibility === "group") {
    return `${skillPath(entry.pathName)}: version ${entry.version}, ${entry.author === "owner" ? "last edited by the owner" : "written by an assistant"}, updated ${day(entry.updatedAt)}. ${GROUP_SKILL_FRAME}`
  }

  return `${skillPath(entry.name)}: version ${entry.version}, ${entry.author === "owner" ? "written by the owner" : "written by an assistant, and the owner agreed to it"}, updated ${day(entry.updatedAt)}. ${SKILL_FRAME}`
}

/** One line per skill, for a listing. */
function skillLine(entry: SkillEntry): string {
  return `- ${skillPath(entry.pathName)} (version ${entry.version}${entry.files.length ? `, files: ${entry.files.map((file) => file.path).join(", ")}` : ""}): ${listedDescription(entry.description)}`
}

/** A skill's SKILL.md, or one of its files, as describe and view give it. */
export function viewSkill(
  entry: SkillEntry,
  file: string | null,
  range?: number[],
): string {
  if (file === null || file === SKILL_FILE) {
    return `${aboutSkill(entry)}\n${numbered(skillText(entry).replace(/\n$/, ""), range)}`
  }

  const found = entry.files.find((item) => item.path === file)

  if (!found) {
    throw missing(skillPath(entry.pathName, file))
  }

  return `${skillPath(entry.pathName, file)}: a file of the skill ${entry.pathName} (version ${entry.version}).\n${numbered(found.text, range)}`
}

/**
 * The ask for a skill as `next` would make it. `entry` is what the change
 * was made on: the stored skill, or with `fold` the skill as the token's
 * waiting request would make it, whose `before` and `basis` the ask keeps,
 * so the owner sees every change together against the skill they have.
 */
function change(
  entry: SkillEntry | null,
  next: Omit<SkillBody, "version">,
  verb: string,
  fold: OpenRequest<SkillChangeAsk> | null = null,
): SkillOutcome {
  const skill = checkSkill(arrived(next))

  if (
    entry &&
    skillText({ ...skill, version: entry.version }) === skillText(entry) &&
    JSON.stringify(skill.files) === JSON.stringify(entry.files)
  ) {
    return {
      text: fold
        ? `Nothing changed: your open request ${fold.id} already makes the skill that.`
        : "Nothing changed: the skill is the same.",
    }
  }

  const before: SkillBody | null = fold
    ? fold.args.before
    : entry
      ? bodyOf(entry)
      : null
  const basis = fold ? fold.args.basis : (entry?.version ?? null)

  return {
    ask: {
      kind: "skill_change",
      input: {
        skillId: fold ? fold.args.skillId : (entry?.id ?? null),
        basis,
        before,
        after: { ...skill, version: (basis ?? 0) + 1 },
      },
      ...(fold ? { fold: fold.id } : {}),
    },
    lead: `${fold && !before ? "Adding" : verb} a skill asks the owner. ${ASKS_FIRST}`,
  }
}

/** What the ciphertext holds of a skill. */
function bodyOf(entry: SkillEntry): SkillBody {
  return {
    name: entry.name,
    description: entry.description,
    version: entry.version,
    body: entry.body,
    tools: entry.tools,
    files: entry.files,
    extra: entry.extra ?? {},
  }
}

/**
 * The token's or its group's own skill made shared under `name`: a request,
 * since every token that sees every skill would follow it. Until the owner
 * agrees, it stays where it is.
 */
function shareAsk(
  all: SkillEntry[],
  entry: SkillEntry,
  name: string,
  group: GroupRef | null,
): SkillOutcome {
  if (taken(all, name, SHARED_SHELF)) {
    throw new PcpError(
      "conflict",
      `A shared skill called ${name} exists already. Pick another name, or propose your change to ${skillPath(name)} itself.`,
    )
  }

  const before = bodyOf(entry)
  const skill = checkSkill(arrived({ ...before, name }))

  return {
    ask: {
      kind: "skill_change",
      input: {
        skillId: entry.id,
        basis: entry.version,
        before,
        after: { ...skill, version: entry.version + 1 },
        share: true,
        ...(group ? { group: group.name } : {}),
      },
    },
    lead: `Sharing a skill of your ${group ? "group" : "own"} with other assistants asks the owner. ${ASKS_FIRST} Until they agree, it stays ${group ? "your group's" : "yours alone"} at ${skillPath(entry.pathName)}.`,
  }
}

/**
 * Which row a write without asking may touch, read in its transaction: a
 * skill still the token's own, or still its group's while the token is in
 * that group and nobody changed the skill since `entry` was read.
 */
async function keptWhere(
  scope: SkillScope,
  entry: SkillEntry,
  tx: Prisma.TransactionClient,
): Promise<Prisma.SkillWhereInput> {
  const row = { id: entry.id, vaultId: scope.ctx.vaultId }

  if (entry.visibility !== "group") {
    return { ...row, visibility: "private", tokenId: scope.tokenId }
  }

  const { groupId } = await keeperFor(scope, "group", tx)

  return { ...row, visibility: "group", groupId, updatedAt: entry.updatedAt }
}

/** Who keeps what the token writes there: itself, or the group it is in. */
async function keeperFor(
  scope: SkillScope,
  place: "group" | "private",
  tx: Prisma.TransactionClient,
): Promise<{ tokenId: string | null; groupId: string | null }> {
  if (place === "private") {
    return { tokenId: scope.tokenId, groupId: null }
  }

  const group = await groupOf(scope.ctx, scope.tokenId, tx)

  if (!group) {
    throw inNoGroup()
  }

  return { tokenId: null, groupId: group.id }
}

function movedOn(entry: SkillEntry): PcpError {
  return entry.visibility === "group"
    ? new PcpError(
        "conflict",
        `${skillPath(entry.pathName)} changed or was deleted in the meantime, so nothing was done. View it again first.`,
      )
    : missing(skillPath(entry.pathName))
}

/**
 * A write to a skill the token or its group keeps, made at once: `base` null
 * creates it, and `place` is where it goes, also from the other of the two.
 */
async function saveKept(
  scope: SkillScope,
  place: "group" | "private",
  base: SkillEntry | null,
  next: Omit<SkillBody, "version">,
): Promise<SkillOutcome> {
  const skill = checkSkill(arrived(next))
  const path = skillPath(pathNameOf(place, skill.name))

  if (!base) {
    const id = newId()

    await db().$transaction(async (tx) => {
      await tx.skill.create({
        data: {
          id,
          vaultId: scope.ctx.vaultId,
          author: "assistant",
          visibility: place,
          ...(await keeperFor(scope, place, tx)),
          ciphertext: seal(scope.ctx, id, { ...skill, version: 1 }),
        },
      })
    })

    return {
      text: `Saved ${path}, version 1: ${place === "group" ? "your group's skill, which every assistant in the group sees, follows and may change" : "your own skill, which only you see and follow"}. Sharing it with other assistants asks the owner: rename it to ${skillPath(skill.name)}.`,
    }
  }

  if (
    base.visibility === place &&
    skillText({ ...skill, version: base.version }) === skillText(base) &&
    JSON.stringify(skill.files) === JSON.stringify(base.files)
  ) {
    return { text: "Nothing changed: the skill is the same." }
  }

  const version = base.version + 1

  await db().$transaction(async (tx) => {
    const { count } = await tx.skill.updateMany({
      where: await keptWhere(scope, base, tx),
      data: {
        author: "assistant",
        ...(base.visibility === place
          ? {}
          : { visibility: place, ...(await keeperFor(scope, place, tx)) }),
        ciphertext: seal(scope.ctx, base.id, { ...skill, version }),
      },
    })

    if (count === 0) {
      throw movedOn(base)
    }
  })

  return { text: `Saved ${path}, version ${version}.` }
}

async function deleteKept(
  scope: SkillScope,
  entry: SkillEntry,
): Promise<SkillOutcome> {
  await db().$transaction(async (tx) => {
    const { count } = await tx.skill.deleteMany({
      where: await keptWhere(scope, entry, tx),
    })

    if (count === 0) {
      throw movedOn(entry)
    }
  })

  return {
    text: `Deleted ${skillPath(entry.pathName)}, and its files with it.`,
  }
}

function deleteAsk(
  entry: SkillEntry,
  fold: OpenRequest<SkillChangeAsk> | null = null,
): SkillOutcome {
  return {
    ask: {
      kind: "skill_change",
      ...(fold ? { fold: fold.id } : {}),
      input: {
        skillId: entry.id,
        basis: entry.version,
        before: bodyOf(entry),
        after: null,
      },
    },
    lead: `Deleting a skill asks the owner. ${ASKS_FIRST}`,
  }
}

/** The SKILL.md text an edit made, read back into the skill. */
function fromText(
  entry: SkillEntry | null,
  text: string,
  pathName: string,
): Omit<SkillBody, "version"> {
  const parsed = parseSkillMd(withoutPresentation(text))

  return {
    name: parsed.name.trim() || pathName,
    description: parsed.description,
    body: parsed.body,
    tools: parsed.tools,
    files: entry?.files ?? [],
    extra: parsed.extra,
  }
}

function replaceOnce(text: string, old: string, next: string): string {
  const count = text.split(old).length - 1

  if (count === 0) {
    throw invalid("old_str is not in it. View it and copy the text exactly.")
  }

  if (count > 1) {
    throw invalid(
      `old_str appears ${count} times. Include more of the text around it so it appears once.`,
    )
  }

  return text.replace(old, () => next)
}

function insertAt(text: string, at: number | undefined, insert: string) {
  const lines = text.split("\n")

  if (
    at === undefined ||
    !Number.isInteger(at) ||
    at < 0 ||
    at > lines.length
  ) {
    throw invalid(
      `insert_line is the line to insert after: 0 for the top, up to ${lines.length}.`,
    )
  }

  lines.splice(at, 0, ...insert.split("\n"))
  return lines.join("\n")
}

/** The command arguments the memory tool takes, as skills use them. */
export type SkillCommand = {
  command: string
  path?: string
  view_range?: number[]
  file_text?: string
  old_str?: string
  new_str?: string
  insert_line?: number
  insert_text?: string
  new_path?: string
  query?: string
}

/**
 * /skills/<name>/.note: the owner's note on the skill. view reads it;
 * create proposes one and delete proposes taking it away, each a
 * note_change request the owner reads whole (personal-notes.ts).
 */
async function noteCommand(
  scope: SkillScope,
  entry: SkillEntry,
  args: SkillCommand,
): Promise<SkillOutcome> {
  const path = skillPath(entry.pathName, NOTE_FILE)

  if (args.command === "view") {
    return {
      text: entry.note
        ? `${path}: the owner's note on the skill ${entry.name}, which every assistant that sees it reads as theirs.\n${entry.note}`
        : `The skill ${entry.name} has no note of the owner's. Create ${path} to propose one.`,
    }
  }

  if (args.command !== "create" && args.command !== "delete") {
    throw invalid(
      `${NOTE_FILE} takes view, create (to propose the owner's note) and delete (to propose taking it away).`,
    )
  }

  const row = await db().skill.findFirstOrThrow({
    where: { id: entry.id, vaultId: scope.ctx.vaultId },
    select: { id: true, personalNote: true },
  })

  return {
    ask: {
      kind: "note_change",
      input: proposeNote(
        scope.ctx,
        {
          kind: "skill",
          row,
          name: entry.pathName,
          label: skillPath(entry.pathName),
        },
        args.command === "create" ? required(args.file_text, "file_text") : "",
        "memory",
      ),
    },
    lead: "The note is the owner's words, so it asks them. Nothing is written until they answer, and they read the whole note.",
  }
}

/**
 * One memory tool command on a /skills path. Reads are answered here; every
 * write to a shared skill comes back as an ask for the owner, which the
 * gateway hands to permissions.ts, and a write to the token's own
 * (/skills/mine/) or its group's (/skills/@group/) is made at once. Only the skills the token sees can be
 * read or changed.
 */
export async function runSkillCommand(
  scope: SkillScope,
  args: SkillCommand,
): Promise<SkillOutcome> {
  const all = await load(scope.ctx)
  const group = await groupOf(scope.ctx, scope.tokenId)
  const seen = seenBy(all, scope.skillIds, scope.tokenId, group)
  const at = (place: SkillVisibility) =>
    seen.filter((item) => item.visibility === place)
  const target = parseSkillPath(required(args.path, "path"))
  const entry =
    target.name !== null
      ? (at(target.place).find((item) => item.name === target.name) ?? null)
      : null

  if (
    !group &&
    (target.place === "group" ||
      (args.new_path !== undefined &&
        isSkillPath(args.new_path) &&
        parseSkillPath(args.new_path).place === "group"))
  ) {
    throw inNoGroup()
  }

  const needEntry = (): SkillEntry => {
    if (!entry) {
      throw missing(args.path!)
    }

    return entry
  }

  // The owner's note: never a file of the skill, every change theirs.
  if (target.file === NOTE_FILE) {
    return noteCommand(scope, needEntry(), args)
  }

  if (
    args.new_path !== undefined &&
    isSkillPath(args.new_path) &&
    parseSkillPath(args.new_path).file === NOTE_FILE
  ) {
    throw invalid(`${NOTE_FILE} is the owner's note, not a file of the skill.`)
  }

  switch (args.command) {
    case "view": {
      const [shared, kept, own] = [at("shared"), at("group"), at("private")]
      const list = (skills: SkillEntry[]) =>
        skills.length ? skills.map(skillLine) : ["  (none)"]
      const ownList = [
        `${SKILL_ROOT}/${OWN_SKILLS}: your own skills, which only you see and the owner has not approved; write them freely (${own.length})`,
        ...list(own),
      ]
      const groupList = group
        ? [
            `${SKILL_ROOT}/${GROUP_FOLDER}: kept by your group "${group.name}", whose assistants all see and write them without asking; the owner has not approved them (${kept.length})`,
            ...list(kept),
          ]
        : []

      if (target.name === null && target.place !== "shared") {
        return {
          text: (target.place === "group" ? groupList : ownList).join("\n"),
        }
      }

      if (target.name === null) {
        return {
          text: [
            `${SKILL_ROOT}: procedures the owner approved, to follow when a task matches (${shared.length})`,
            ...list(shared),
            "",
            ...(group ? [...groupList, ""] : []),
            ...ownList,
          ].join("\n"),
        }
      }

      const found = needEntry()

      return { text: viewSkill(found, target.file, args.view_range) }
    }

    case "search": {
      const terms = required(args.query, "query")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
      const inside = target.name
        ? seen.filter((item) => item === entry)
        : target.place === "shared"
          ? seen
          : at(target.place)
      const hits = inside
        .map((item) => {
          const haystack =
            `${item.name}\n${item.description}\n${item.body}\n${item.files.map((file) => `${file.path}\n${file.text}`).join("\n")}`.toLowerCase()
          return {
            item,
            score: terms.filter((term) => haystack.includes(term)).length,
          }
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)

      return {
        text: hits.length
          ? hits.map(({ item }) => skillLine(item)).join("\n")
          : "No skill mentions that.",
      }
    }

    case "create":
    case "str_replace":
    case "insert":
    case "delete":
    case "rename":
      // The token's own or its group's: written at once, nothing to fold into.
      return target.place !== "shared"
        ? writeSkill({ ...scope, group }, all, target, entry, args, null)
        : writeCommand(scope, all, target, entry, args)

    default:
      throw invalid(
        `${args.command} does not go with a skill: view, create, str_replace, insert, delete, rename and search do.`,
      )
  }
}

/** The memory tool's commands that change a skill. */
type WriteCommand = "create" | "str_replace" | "insert" | "delete" | "rename"

/**
 * The token's own request still waiting on a skill, for a new change to
 * fold into: for a stored skill, only while it is still at the version that
 * request was made on and the request keeps it (a deletion folds nothing
 * in); for a skill not added yet, the request that adds it by that name.
 */
async function openChange(
  scope: SkillScope,
  entry: SkillEntry | null,
  name: string | null,
): Promise<OpenRequest<SkillChangeAsk> | null> {
  if (entry) {
    const open = await openRequestFor<SkillChangeAsk>(
      scope.ctx,
      scope.tokenId,
      "skill_change",
      `skill:${entry.id}`,
    )

    return open &&
      open.args.skillId === entry.id &&
      open.args.basis === entry.version &&
      open.args.after
      ? open
      : null
  }

  if (name === null) {
    return null
  }

  const open = await openRequestFor<SkillChangeAsk>(
    scope.ctx,
    scope.tokenId,
    "skill_change",
    `skill:${name}`,
  )

  return open && open.args.skillId === null && open.args.after ? open : null
}

/** The skill as a waiting request would make it, to change further. */
function asEntry(stored: SkillEntry | null, after: SkillBody): SkillEntry {
  return {
    id: stored?.id ?? "",
    author: stored?.author ?? "assistant",
    // Only a shared skill's changes wait on the owner.
    visibility: "shared",
    tokenId: null,
    groupId: null,
    pathName: after.name,
    note: stored?.note ?? null,
    createdAt: stored?.createdAt ?? new Date(0),
    updatedAt: stored?.updatedAt ?? new Date(0),
    name: after.name,
    description: after.description,
    version: stored?.version ?? 0,
    body: after.body,
    tools: after.tools,
    files: after.files,
    extra: after.extra ?? {},
  }
}

/**
 * A write on a skill path. While the token has a request waiting on the
 * skill, the change is made on top of what that request would make and
 * folds into it (one request, one diff against the skill as it is), so two
 * edits in one turn are not two requests at one version of which the
 * second would fail. The same change asked again is the request it made.
 */
async function writeCommand(
  scope: SkillScope,
  all: SkillEntry[],
  target: SkillPath,
  stored: SkillEntry | null,
  args: SkillCommand,
): Promise<SkillOutcome> {
  const open = await openChange(scope, stored, target.name)

  if (!open) {
    return writeSkill(
      { ...scope, group: null },
      all,
      target,
      stored,
      args,
      null,
    )
  }

  const again = await writeSkill(
    { ...scope, group: null },
    all,
    target,
    stored,
    args,
    null,
  ).catch(() => null)

  if (
    again &&
    "ask" in again &&
    again.ask.kind === "skill_change" &&
    canonicalJson(again.ask.input) === canonicalJson(open.args)
  ) {
    return again
  }

  try {
    return await writeSkill(
      { ...scope, group: null },
      all,
      target,
      stored,
      args,
      open,
    )
  } catch (error) {
    if (isPcpError(error) && error.code === "validation") {
      throw invalid(
        `${error.message} Your open request ${open.id} holds your earlier changes to this skill, and this one applies on top of them.`,
      )
    }

    throw error
  }
}

/**
 * One write on a skill path: an ask for the owner on a shared skill, or
 * made at once on the token's or its group's own (`target.place`). Renaming
 * one of those to /skills/<name> is the ask to share it; between the two, it
 * just moves.
 */
async function writeSkill(
  scope: SkillScope & { group: GroupRef | null },
  all: SkillEntry[],
  target: SkillPath,
  stored: SkillEntry | null,
  args: SkillCommand,
  fold: OpenRequest<SkillChangeAsk> | null,
): Promise<SkillOutcome> {
  const { place } = target
  const shelfAt = (at: SkillVisibility): Shelf =>
    at === "shared"
      ? SHARED_SHELF
      : {
          visibility: at,
          keeper: at === "group" ? (scope.group?.id ?? null) : scope.tokenId,
        }
  const here = (name: string, file?: string) =>
    skillPath(pathNameOf(place, name), file)
  const entry = fold ? asEntry(stored, fold.args.after!) : stored
  const needEntry = (): SkillEntry => {
    if (!entry) {
      throw missing(args.path!)
    }

    return entry
  }
  const changed = (
    base: SkillEntry | null,
    next: Omit<SkillBody, "version">,
    verb: string,
  ): SkillOutcome | Promise<SkillOutcome> =>
    place === "shared"
      ? change(base, next, verb, fold)
      : saveKept(scope, place, base, next)
  const takenAt = (
    at: SkillVisibility,
    name: string,
    exceptId?: string,
  ): PcpError | null =>
    taken(all, name, shelfAt(at), exceptId)
      ? new PcpError(
          "conflict",
          at !== "shared"
            ? `${at === "group" ? "Your group keeps" : "You keep"} a skill called ${name} already, at ${skillPath(pathNameOf(at, name))}. Pick another name.`
            : `A skill called ${name} exists already. Pick another name.`,
        )
      : null

  switch (args.command as WriteCommand) {
    case "create": {
      if (target.name === null || target.file === null) {
        throw invalid(
          `Name the skill's ${SKILL_FILE} or one of its files, like ${here("release-notes")}.`,
        )
      }

      const text = required(args.file_text, "file_text")

      if (target.file === SKILL_FILE) {
        const next = fromText(entry, text, target.name)

        if (next.name !== target.name) {
          throw invalid(
            `The frontmatter names the skill ${next.name}, but the path names ${target.name}. Make them the same; rename moves a skill.`,
          )
        }

        const clash = entry ? null : takenAt(place, target.name)

        if (clash) {
          throw clash
        }

        if (!entry) {
          await roomForOneMore(scope.ctx)
          roomOnShelf(all, shelfAt(place))
        }

        return changed(entry, next, entry ? "Changing" : "Adding")
      }

      const found = needEntry()

      return changed(
        found,
        {
          ...found,
          files: [
            ...found.files.filter((file) => file.path !== target.file),
            { path: target.file, text },
          ].sort((a, b) => a.path.localeCompare(b.path)),
        },
        "Changing",
      )
    }

    case "str_replace":
    case "insert": {
      const found = needEntry()
      const edit = (text: string) =>
        args.command === "str_replace"
          ? replaceOnce(
              text,
              required(args.old_str, "old_str"),
              args.new_str ?? "",
            )
          : insertAt(
              text,
              args.insert_line,
              required(args.insert_text, "insert_text"),
            )

      if (target.file === null || target.file === SKILL_FILE) {
        const next = fromText(found, edit(skillText(found)), found.name)
        const clash =
          next.name !== found.name ? takenAt(place, next.name, found.id) : null

        if (clash) {
          throw clash
        }

        return changed(found, next, "Changing")
      }

      const file = found.files.find((item) => item.path === target.file)

      if (!file) {
        throw missing(args.path!)
      }

      return changed(
        found,
        {
          ...found,
          files: found.files.map((item) =>
            item === file ? { path: item.path, text: edit(item.text) } : item,
          ),
        },
        "Changing",
      )
    }

    case "delete": {
      if (target.name === null) {
        throw invalid(
          `Name the skill to delete, like ${here("release-notes")}.`,
        )
      }

      const found = needEntry()

      if (target.file === null || target.file === SKILL_FILE) {
        if (place !== "shared") {
          return deleteKept(scope, found)
        }

        if (fold) {
          if (fold.args.skillId === null) {
            throw new PcpError(
              "conflict",
              `The skill ${found.name} is not added yet: your open request ${fold.id} proposes it. Take that back with withdraw_request instead.`,
            )
          }

          return deleteAsk(stored!, fold)
        }

        return deleteAsk(found)
      }

      if (!found.files.some((file) => file.path === target.file)) {
        throw missing(args.path!)
      }

      return changed(
        found,
        {
          ...found,
          files: found.files.filter((file) => file.path !== target.file),
        },
        "Changing",
      )
    }

    case "rename": {
      const found = needEntry()
      const to = parseSkillPath(required(args.new_path, "new_path"))

      if (to.name === null) {
        throw invalid(`new_path names where it goes, like ${here("new-name")}.`)
      }

      if (target.file === null || target.file === SKILL_FILE) {
        if (to.file !== null && to.file !== SKILL_FILE) {
          throw invalid(
            `A skill moves to ${here("<new name>")}; its files go with it.`,
          )
        }

        // Out of /skills/mine/ or /skills/@group/: the ask to share it.
        if (place !== "shared" && to.place === "shared") {
          return shareAsk(
            all,
            found,
            to.name,
            place === "group" ? scope.group : null,
          )
        }

        if (place === "shared" && to.place !== "shared") {
          throw invalid(
            `A shared skill stays shared: to keep a copy of your ${to.place === "group" ? "group's" : "own"}, create ${skillPath(pathNameOf(to.place, found.name))}.`,
          )
        }

        if (to.name === found.name && to.place === place) {
          return { text: "Nothing changed: that is its name already." }
        }

        const clash = takenAt(to.place, to.name, found.id)

        if (clash) {
          throw clash
        }

        if (to.place !== "shared" && to.place !== place) {
          roomOnShelf(all, shelfAt(to.place))
          return saveKept(scope, to.place, found, { ...found, name: to.name })
        }

        return changed(found, { ...found, name: to.name }, "Renaming")
      }

      if (
        to.place !== place ||
        to.name !== found.name ||
        to.file === null ||
        to.file === SKILL_FILE
      ) {
        throw invalid(
          `A file moves within its skill: new_path is ${here(found.name, "<new path>")}.`,
        )
      }

      const file = found.files.find((item) => item.path === target.file)

      if (!file) {
        throw missing(args.path!)
      }

      if (found.files.some((item) => item.path === to.file)) {
        throw new PcpError(
          "conflict",
          `${here(found.name, to.file)} is taken. Pick another path.`,
        )
      }

      return changed(
        found,
        {
          ...found,
          files: found.files
            .map((item) =>
              item === file ? { path: to.file!, text: item.text } : item,
            )
            .sort((a, b) => a.path.localeCompare(b.path)),
        },
        "Changing",
      )
    }

    default:
      throw invalid(`${args.command} does not change a skill.`)
  }
}

/**
 * The skill a request carries, checked again and refused unless the check
 * leaves it exactly as the owner read it.
 */
function asShown(after: SkillBody): Omit<SkillBody, "version"> {
  const skill = checkSkill(after)
  const canonical = (value: Omit<SkillBody, "version">) =>
    JSON.stringify([
      value.name,
      value.description,
      value.body,
      value.tools,
      value.files.map((file) => [file.path, file.text]),
      canonicalJson(value.extra ?? {}),
    ])

  if (canonical(skill) !== canonical(after)) {
    throw invalid("The skill is not as the owner was shown it; ask again.")
  }

  return skill
}

/**
 * A change the owner agreed to onto a version the skill has left behind
 * (another change was saved first: another request, or the owner's own
 * edit): what check_permission tells the assistant, with the version the
 * skill is at now, to propose the change anew on.
 */
function stale(entry: SkillEntry, basis: number | null): PcpError {
  return new PcpError(
    "conflict",
    `The skill ${entry.name} changed since the owner was asked (they were shown a change to version ${basis ?? 0}; it is at version ${entry.version} now), so nothing was written. Read it again with search (ref "${SKILL_REF}${entry.name}") and propose your change anew on top of version ${entry.version}.`,
  )
}

/**
 * The owner agreed to a skill request (permissions.ts, once the row is
 * claimed). Writes exactly the skill they were shown, onto the version they
 * were shown it against; anything else is refused and nothing is written.
 */
export async function applySkillChange(
  ctx: VaultContext,
  tokenId: string,
  ask: SkillChangeAsk,
): Promise<string> {
  const entries = await load(ctx)

  if (ask.share) {
    return applyShare(ctx, tokenId, entries, ask)
  }

  if (ask.skillId === null) {
    if (!ask.after) {
      throw invalid("There is nothing to add.")
    }

    if (taken(entries, ask.after.name, SHARED_SHELF)) {
      throw new PcpError(
        "conflict",
        `A skill called ${ask.after.name} was added since the owner was asked, so nothing was written. Read it with search (ref "${SKILL_REF}${ask.after.name}") and propose your change on top of it, or pick another name.`,
      )
    }

    const skill = asShown(ask.after)
    const { version } = ask.after
    await roomForOneMore(ctx)
    const id = newId()

    await db().$transaction(async (tx) => {
      await tx.skill.create({
        data: {
          id,
          vaultId: ctx.vaultId,
          author: "assistant",
          ciphertext: seal(ctx, id, { ...skill, version }),
        },
      })
      // A token that sees only some skills sees the one it proposed.
      await addToReach(ctx, tokenId, { skillId: id }, tx)
    })

    return `The owner agreed: the skill ${skill.name} is added, at version ${ask.after.version}. Read it with search and ref "${SKILL_REF}${skill.name}".`
  }

  const entry = entries.find(
    (item) => item.id === ask.skillId && item.visibility === "shared",
  )
  const name = ask.before?.name ?? ask.after?.name ?? "it"

  if (!entry) {
    throw new PcpError(
      "conflict",
      `The skill ${name} was deleted since the owner was asked, so nothing was written.`,
    )
  }

  if (entry.version !== ask.basis) {
    throw stale(entry, ask.basis)
  }

  if (!ask.after) {
    await db().skill.delete({ where: { id: entry.id } })
    return `The owner agreed: the skill ${entry.name} is deleted.`
  }

  if (taken(entries, ask.after.name, SHARED_SHELF, entry.id)) {
    throw new PcpError(
      "conflict",
      `A skill called ${ask.after.name} was added since the owner was asked, so nothing was written. Pick another name and propose it anew.`,
    )
  }

  const skill = asShown(ask.after)

  await db().skill.update({
    where: { id: entry.id },
    data: {
      author: "assistant",
      ciphertext: seal(ctx, entry.id, { ...skill, version: ask.after.version }),
    },
  })

  return `The owner agreed: the skill ${skill.name} is saved as version ${ask.after.version}.`
}

/**
 * The owner agreed to share the token's or its group's own skill: written as
 * they read it, while it is still that at the version they were shown and,
 * for a group's, the token is still in the group.
 */
async function applyShare(
  ctx: VaultContext,
  tokenId: string,
  entries: SkillEntry[],
  ask: SkillChangeAsk,
): Promise<string> {
  const group = ask.group === undefined ? null : await groupOf(ctx, tokenId)
  const entry = entries.find(
    (item) =>
      item.id === ask.skillId &&
      (ask.group === undefined
        ? item.visibility === "private" && item.tokenId === tokenId
        : item.visibility === "group" &&
          group !== null &&
          item.groupId === group.id),
  )
  const name = ask.before?.name ?? "it"

  if (!entry || !ask.after) {
    throw new PcpError(
      "conflict",
      `Your skill ${name} was deleted or shared, or is no longer yours to share, since the owner was asked, so nothing was written.`,
    )
  }

  if (entry.version !== ask.basis) {
    throw new PcpError(
      "conflict",
      `Your skill ${entry.name} changed since the owner was asked (they were shown version ${ask.basis ?? 0}; it is at version ${entry.version} now), so nothing was shared. Rename ${skillPath(entry.pathName)} again to ask anew.`,
    )
  }

  if (taken(entries, ask.after.name, SHARED_SHELF)) {
    throw new PcpError(
      "conflict",
      `A shared skill called ${ask.after.name} was added since the owner was asked, so nothing was written. Pick another name and ask anew.`,
    )
  }

  const skill = asShown(ask.after)

  await makeShared(ctx, entry, {
    author: "assistant",
    ciphertext: seal(ctx, entry.id, { ...skill, version: ask.after.version }),
  })

  return `The owner agreed: your skill is shared as ${skill.name}, at version ${ask.after.version}, and ${skillPath(entry.pathName)} is gone. Read it with search and ref "${SKILL_REF}${skill.name}".`
}
