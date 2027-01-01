import { execFileSync, spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { parseServiceDefinition } from "./definition"
import { runScript } from "./engine"
import {
  checkServiceFolders,
  folderCheck,
  folderOptions,
  protectedFolder,
  readServiceFolders,
  sealedFolders,
  type FolderAccess,
} from "./folders"

const DEFINITION = parseServiceDefinition({
  image: `ghcr.io/example/app@sha256:${"a".repeat(64)}`,
  volumes: [{ name: "state", path: "/state" }],
})

const one = (
  folder: string,
  path = "/data",
  access: FolderAccess = "write",
) => ({ folders: [{ folder, path, access }], runAsLogin: false })

describe("which folder a service may be given", () => {
  it.each([
    "/srv/media",
    "/mnt/disk/My films (4K)",
    "/media",
    "/volume1/Médias",
    "/home/kim/media",
    "/var/home/kim/media",
    "/var/mnt/disk/media",
    "/run/media/kim/Disk",
    "/opt/app/files",
    "/Volumes/Disk/media",
  ])("takes %s", (folder) => {
    expect(
      checkServiceFolders(one(folder), DEFINITION).folders[0]!.folder,
    ).toBe(folder)
  })

  it.each([
    "/etc",
    "/etc/ssh",
    "/ETC",
    "/var",
    "/var/run",
    "/var/lib/docker/volumes",
    "/run",
    "/run/media",
    "/run/media/kim",
    "/run/user/1000",
    "/proc/1",
    "/root/media",
    "/home",
    "/home/kim",
    "/var/home/kim",
    "/Users/kim",
    "/home/kim/.ssh",
    "/home/kim/media/.hidden/x",
    "/tmp/x",
    "/System/x",
    "/opt",
  ])("never gives %s", (folder) => {
    expect(protectedFolder(folder)).not.toBeNull()
    expect(() => checkServiceFolders(one(folder), DEFINITION)).toThrow(
      /PCP gives no service/,
    )
  })

  it.each([
    "/",
    "//",
    "srv/media",
    "/srv/../etc",
    "/srv/./media",
    "/srv//media",
    "/srv/media,readonly=false",
    "/srv/media:/etc",
    '/srv/"media"',
    "/srv/me\ndia",
    "/srv/me\\dia",
    "/srv/$(id)",
    "/srv/me\u200bdia",
    "/srv/media /x",
  ])("refuses the path %j", (folder) => {
    expect(() => checkServiceFolders(one(folder), DEFINITION)).toThrow()
  })

  it("mounts each beside the others and the volumes, at a path that is the container's", () => {
    for (const at of [
      "/",
      "/state",
      "/state/x",
      "/proc/x",
      "data",
      "/a/../b",
    ]) {
      expect(() =>
        checkServiceFolders(one("/srv/media", at), DEFINITION),
      ).toThrow()
    }

    const inside = parseServiceDefinition({
      ...DEFINITION,
      volumes: [{ name: "state", path: "/data/state" }],
    })
    expect(() => checkServiceFolders(one("/srv/media"), inside)).toThrow(
      /in one another/,
    )
  })

  it("keeps what was given, and never reads a broken one as none", () => {
    const given = checkServiceFolders(one("/srv/media/"), DEFINITION)
    expect(readServiceFolders(sealedFolders(given))).toEqual(one("/srv/media"))
    expect(readServiceFolders("")).toEqual({ folders: [], runAsLogin: false })
    expect(() => readServiceFolders("{}")).toThrow()
  })
})

describe("looking at it on the SSH server", () => {
  let root: string

  beforeEach(() => {
    root = realpathSync(
      mkdtempSync(path.join(process.cwd(), "node_modules", "pcp-folders-")),
    )
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const look = (
    folder: string,
    access: FolderAccess = "write",
    env: Record<string, string> = {},
  ) =>
    spawnSync(
      "sh",
      ["-c", folderCheck("podman", one(folder, "/data", access)).join("\n")],
      { encoding: "utf8", env: { ...process.env, ...env } },
    )

  it("takes a folder that is there, whatever its name, and changes nothing", () => {
    const folder = path.join(root, "It's [a] & (b) !")
    mkdirSync(folder)
    expect(look(folder)).toMatchObject({ status: 0, stderr: "" })
    expect(look(folder, "read")).toMatchObject({ status: 0, stderr: "" })
    expect(readdirSync(root)).toHaveLength(1)
  })

  it("refuses one that holds the login's home folder, wherever that is", () => {
    const home = path.join(root, "people", "kim")
    mkdirSync(home, { recursive: true })
    for (const folder of [home, path.dirname(home)]) {
      const looked = look(folder, "write", { HOME: home })
      expect(looked.status).toBe(20)
      expect(looked.stderr).toMatch(/holds the home folder/)
    }
  })

  it("refuses read only what has another disk mounted in it", () => {
    // /dev has /dev/shm or /dev/pts mounted in it on a Linux machine.
    const mounts = execFileSync("sh", [
      "-c",
      "cat /proc/self/mountinfo 2>/dev/null || true",
    ]).toString()

    if (!/ \/dev\/\S+ /.test(mounts)) {
      return
    }

    expect(look("/dev", "read").stderr).toMatch(/another disk is mounted/)
    expect(look("/dev", "write").stderr).not.toMatch(/another disk/)
  })
})

describe("the command that mounts it", () => {
  const script = (folder: string, access: FolderAccess = "write") =>
    runScript("docker", {
      serviceId: "s",
      containerName: "pcp-app",
      definition: DEFINITION,
      publish: { address: "127.0.0.1", ports: [] },
      folders: one(folder, "/data", access),
    })

  it("mounts with --mount, which makes no folder, after looking once more, and never relabels", () => {
    const text = script("/srv/media", "read")
    const mount = "--mount type=bind,source=/srv/media,target=/data,readonly"
    expect(text.replace(/'/g, "")).toContain(mount)
    expect(text).toContain("--volume pcp-app-state:/state")
    expect(text.indexOf("[ -d /srv/media ]")).toBeGreaterThan(0)
    expect(text.indexOf("[ -d /srv/media ]")).toBeLessThan(
      text.indexOf("docker run"),
    )
    expect(text).not.toMatch(/relabel|:[zZ]\b/)
    expect(folderOptions("docker", one("/srv/media")).join("\n")).toContain(
      "label=disable",
    )
  })

  it("leaves a service without folders confined as it was", () => {
    const text = runScript("docker", {
      serviceId: "s",
      containerName: "pcp-app",
      definition: DEFINITION,
      publish: { address: "127.0.0.1", ports: [] },
      folders: { folders: [], runAsLogin: false },
    })
    expect(text).not.toMatch(/label=disable|"\$@"|--mount/)
  })
})
