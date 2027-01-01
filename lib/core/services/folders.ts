import { z } from "zod"

import { invalid } from "../errors"
import { pathWithin, trimPath, type ServiceDefinition } from "./definition"
import { MAX_PATH_CHARS, MAX_SERVICE_FOLDERS } from "./limits"
import { shellQuote } from "./shell"

/**
 * The folders of its SSH server a service is given, beside its own named
 * volumes: folders that are there already (a media library), each at a path
 * in the container, to read only or to change.
 *
 * They are the instance's, never the definition's: a definition travels (a
 * linked repository, another SSH server, an assistant's proposal of an
 * image), and a path on one machine means nothing, or something else, on
 * another. So nothing an image, a repository or an update brings can name
 * one: the owner types it on PCP's page, or agrees to a request that shows
 * each folder, where it is mounted and what the service may do there.
 *
 * What PCP checks, before the container is made and again in the command
 * that makes it (folderCheck):
 *
 * - the path is the folder's real one: no `..`, and no link on the way, so
 *   what the owner read is what is mounted;
 * - it is not the machine's own (protectedFolder), a hidden folder, a home
 *   folder whole, or one that holds the login's home;
 * - it is there, and the login PCP uses can read it. It is mounted with
 *   `--mount type=bind`, which refuses a folder that is missing, where `-v`
 *   would make it.
 *
 * PCP never makes, moves, copies, empties or relabels one, whatever becomes
 * of the service. On a machine with SELinux the container therefore runs
 * with `label=disable`: the alternative is relabelling every file in it.
 */

export type FolderAccess = "read" | "write"

export type ServiceFolder = {
  /** The folder on the SSH server, by its real path. */
  folder: string
  /** Where it is in the container. */
  path: string
  access: FolderAccess
}

export type ServiceFolders = {
  folders: ServiceFolder[]
  /**
   * The container's program runs as the SSH login's user rather than the
   * image's, so that it can use, and leaves behind, files that are the
   * login's: what a rootless Podman otherwise maps to another user.
   */
  runAsLogin: boolean
}

export const NO_FOLDERS: ServiceFolders = { folders: [], runAsLogin: false }

// ---- Which folder -----------------------------------------------------------

/**
 * One name in a path: letters, digits and what media folders are called.
 * No comma or quote (they end a field of --mount), colon, backslash,
 * control character or other invisible one.
 */
const FOLDER_NAME = /^[\p{L}\p{M}\p{N} ._@+()&!'[\]-]+$/u
const CONTAINER_PATH = /^\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/

/** The machine's own: none of these, nor anything in them. */
const SYSTEM_FOLDERS = [
  "/bin",
  "/boot",
  "/cores",
  "/dev",
  "/efi",
  "/etc",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/nix",
  "/ostree",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/snap",
  "/sys",
  "/sysroot",
  "/tmp",
  "/usr",
  "/var",
  // A Mac's.
  "/applications",
  "/library",
  "/network",
  "/private",
  "/system",
]

/** Where Fedora's image-based systems keep people's files. */
const OPEN_IN_VAR = ["/var/home", "/var/mnt", "/var/media", "/var/srv"]
/** Folders of homes: a home whole is refused, what is in it is not. */
const HOMES = ["/home", "/users", "/var/home"]
/** Not whole: they hold programs, or every disk there is. */
const NOT_WHOLE = ["/opt", "/volumes", "/run/media"]

/** Why PCP never gives a service this folder; null when it may be given. */
export function protectedFolder(folder: string): string | null {
  const names = folder.split("/").slice(1)
  const lower = folder.toLowerCase()

  if (names.some((name) => name.startsWith("."))) {
    return "it is hidden (a name starting with a dot), where programs keep keys and settings"
  }

  if (NOT_WHOLE.includes(lower) || HOMES.includes(lower)) {
    return "it holds more than one thing's files: name the folder in it that the service needs"
  }

  const homes = HOMES.find((home) => pathWithin(lower, home))

  if (homes && names.length === homes.split("/").length) {
    return "it is a whole home folder, with its keys and settings: name the folder in it that the service needs"
  }

  // A disk the desktop mounted: /run/media/<user>/<disk>.
  const disk = pathWithin(lower, "/run/media") && names.length >= 4

  return !disk &&
    !OPEN_IN_VAR.some((open) => pathWithin(lower, open)) &&
    SYSTEM_FOLDERS.some((system) => pathWithin(lower, system))
    ? "it is part of the machine's own system"
    : null
}

function checkFolder(raw: string): string {
  const folder = raw.trim().replace(/(?<=[^/])\/+$/, "")

  if (!folder.startsWith("/")) {
    throw invalid(
      "Name a folder by its full path on the SSH server, starting with /, like /srv/media.",
    )
  }

  if (folder === "/") {
    throw invalid("Choose a folder, not the SSH server's whole file system.")
  }

  for (const name of folder.split("/").slice(1)) {
    if (name === "" || name === "." || name === "..") {
      throw invalid(
        `${folder} is not a folder's plain path: leave out .., . and double slashes.`,
      )
    }

    if (!FOLDER_NAME.test(name) || name !== name.trim()) {
      throw invalid(
        `PCP cannot mount ${JSON.stringify(folder)}: a folder's name has letters, digits, spaces inside it and . _ @ + - ( ) & ! ' [ ] only.`,
      )
    }
  }

  const why = protectedFolder(folder)

  if (why) {
    throw invalid(`PCP gives no service ${folder}: ${why}.`)
  }

  return folder
}

function checkPath(raw: string): string {
  const path = trimPath(raw.trim())

  if (
    !CONTAINER_PATH.test(path) ||
    path.split("/").some((name) => name === "." || name === "..")
  ) {
    throw invalid(
      "Where a folder is mounted is a full path in the container other than /, like /data.",
    )
  }

  if (["/proc", "/sys", "/dev"].some((own) => pathWithin(path, own))) {
    throw invalid(`A folder is not mounted at ${path}, which is the engine's.`)
  }

  return path
}

const FoldersSchema = z.strictObject({
  folders: z
    .array(
      z.strictObject({
        folder: z.string().max(MAX_PATH_CHARS),
        path: z.string().max(MAX_PATH_CHARS),
        access: z.enum(["read", "write"]),
      }),
    )
    .max(MAX_SERVICE_FOLDERS),
  runAsLogin: z.boolean(),
})

/**
 * The folders as given, checked as far as their words go, against the
 * definition they are for: every mount is beside the others and the
 * volumes, never inside one, since the engine would make the inner one's
 * folder in the outer, among the owner's files.
 */
export function checkServiceFolders(
  value: unknown,
  definition: Pick<ServiceDefinition, "volumes" | "registers">,
): ServiceFolders {
  const parsed = FoldersSchema.safeParse(value)

  if (!parsed.success) {
    throw invalid(
      `A service's folders are at most ${MAX_SERVICE_FOLDERS}, each with the folder on the SSH server, its path in the container, and access read or write.`,
    )
  }

  const folders = parsed.data.folders.map((entry) => ({
    folder: checkFolder(entry.folder),
    path: checkPath(entry.path),
    access: entry.access,
  }))

  if (folders.length === 0) {
    if (parsed.data.runAsLogin) {
      throw invalid(
        "A service runs as the SSH login's user only for the folders it is given, and this one has none.",
      )
    }

    return NO_FOLDERS
  }

  if (definition.registers.kind === "exit") {
    throw invalid("An exit's container is given no folder of its SSH server.")
  }

  const mounted = definition.volumes.map((volume) => ({
    path: trimPath(volume.path),
    what: `the volume ${volume.name}`,
  }))

  for (const entry of folders) {
    const other = mounted.find(
      (each) =>
        pathWithin(each.path, entry.path) || pathWithin(entry.path, each.path),
    )

    if (other) {
      throw invalid(
        `${entry.folder} at ${entry.path} and ${other.what} at ${other.path} are in one another: mount each at a path of its own.`,
      )
    }

    mounted.push({ path: entry.path, what: entry.folder })
  }

  return { folders, runAsLogin: parsed.data.runAsLogin }
}

// ---- Kept with the service --------------------------------------------------

/** What the service's own part seals (own-values.ts); "" for none. */
export function sealedFolders(given: ServiceFolders): string {
  return given.folders.length > 0 ? JSON.stringify(given) : ""
}

/**
 * The folders a service keeps. What does not read throws: a service is not
 * made again without a folder it had as if it never had one.
 */
export function readServiceFolders(json: string | undefined): ServiceFolders {
  return json ? FoldersSchema.parse(JSON.parse(json)) : NO_FOLDERS
}

// ---- In words ---------------------------------------------------------------

const MAY = { read: "read only", write: "read and write" } as const

/** One line: each folder, where it is mounted and what may be done there. */
export function foldersWords({ folders, runAsLogin }: ServiceFolders): string {
  return folders.length > 0
    ? `${folders.map((entry) => `${entry.folder} at ${entry.path}, ${MAY[entry.access]}`).join("; ")}${runAsLogin ? "; it runs as the SSH login's user" : ""}`
    : "none"
}

/** What the owner reads before they agree to them. */
export function foldersExplained(
  given: ServiceFolders,
  host: string,
): string[] {
  if (given.folders.length === 0) {
    return []
  }

  const writes = given.folders.filter((entry) => entry.access === "write")

  return [
    writes.length > 0
      ? `What runs in it can change, move and delete every file in ${writes.map((entry) => entry.folder).join(" and ")} on ${host}, and every later image of it too`
      : `What runs in it can read every file in them, and every later image of it too`,
    "PCP itself changes nothing in them, and they stay as they are when the service is updated or removed",
    `If ${host} uses SELinux, the container runs without its separation, so that your files need no new labels`,
    ...(given.runAsLogin
      ? [
          `It runs as the user PCP signs in to ${host} as, not the one its image names, so new files are that user's`,
        ]
      : []),
  ]
}

// ---- On the SSH server ------------------------------------------------------

/**
 * The lines of sh that refuse a folder that is not as the owner was shown
 * it. Every path is checked (checkServiceFolders) and quoted; what the
 * machine answers is only compared and said, never run.
 */
export function folderCheck(
  engine: "docker" | "podman",
  { folders }: ServiceFolders,
): string[] {
  if (folders.length === 0) {
    return []
  }

  const refuse = (words: string) => `{ printf '%s\\n' ${words} >&2; exit 20; }`

  return [
    'h=$(cd "${HOME:-/nonexistent}" 2>/dev/null && pwd -P)',
    ...folders.flatMap(({ folder, access }) => {
      const p = shellQuote(folder)
      const say = (words: string) => refuse(shellQuote(words))

      return [
        `[ -d ${p} ] || ${say(`there is no folder ${folder} that the login PCP uses can see: PCP makes none`)}`,
        `r=$(cd ${p} 2>/dev/null && pwd -P) && [ -r ${p} ] || ${say(`the login PCP uses may not read ${folder}`)}`,
        `[ "$r" = ${p} ] || ${refuse(`${shellQuote(`${folder} is a link, or behind one: give the service the folder it leads to by its own path, `)}"$r"`)}`,
        `case "$h/" in ${p}/*) ${say(`${folder} holds the home folder of the login PCP uses, with its keys: name the folder in it that the service needs`)} ;; esac`,
        // Rootless, the container writes as the login at most.
        ...(engine === "podman" && access === "write"
          ? [
              `[ -w ${p} ] || ${say(`the login PCP uses may not write in ${folder}: give the service it read only, or let the login write there`)}`,
            ]
          : []),
        // An engine makes only the folder itself read-only, not a disk
        // mounted somewhere in it.
        ...(access === "read"
          ? [
              `if [ -r /proc/self/mountinfo ]; then while read -r _ _ _ _ m _; do case "$m" in ${shellQuote(folder.replace(/ /g, "\\040"))}/*) ${say(`another disk is mounted in ${folder}, which the engine would not keep read only: give the service each folder by itself`)} ;; esac; done </proc/self/mountinfo; fi`,
            ]
          : []),
      ]
    }),
  ]
}

/** The engine's words for them, in `run`. */
export function folderWords({ folders }: ServiceFolders): string[] {
  return folders.flatMap(({ folder, path, access }) => [
    "--mount",
    `type=bind,source=${folder},target=${path}${access === "read" ? ",readonly" : ""}`,
  ])
}

/**
 * The lines that put what depends on the machine in "$@", for `run`: no
 * SELinux separation where there is SELinux, and the login's user.
 */
export function folderOptions(
  engine: "docker" | "podman",
  { folders, runAsLogin }: ServiceFolders,
): string[] {
  if (folders.length === 0) {
    return []
  }

  return [
    "set --",
    "if [ -e /sys/fs/selinux/enforce ]; then set -- --security-opt label=disable; fi",
    ...(!runAsLogin
      ? []
      : engine === "podman"
        ? // Rootless, its own user in the container too (keep-id); as root,
          // root is root.
          [
            'if [ "$(id -u)" = 0 ]; then set -- "$@" --user 0:0; else set -- "$@" --userns keep-id; fi',
          ]
        : // A rootless Docker's root is the login.
          [
            `case "$(docker info --format '{{json .SecurityOptions}}' 2>/dev/null)" in *name=rootless*) set -- "$@" --user 0:0 ;; *) set -- "$@" --user "$(id -u):$(id -g)" ;; esac`,
          ]),
  ]
}
