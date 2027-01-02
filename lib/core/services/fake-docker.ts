import { spawn, spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Duplex } from "node:stream"

import type { FakeRun } from "../ssh/fake-server"

/**
 * A Docker (or Podman) for tests: the command the SSH test server gets is
 * run by a real sh, with a `docker` on its PATH that hands each call's words
 * to the test's process, which records them and the env file it was handed,
 * and keeps the containers. So quoting is tested against a real
 * shell, and what reached the engine's command line against what PCP sent.
 * Never used outside tests.
 */

export type FakeContainer = {
  name: string
  image: string
  label: string | null
  state: string
  exitCode: number
  health: string | null
  args: string[]
  publish: string[]
  volumes: string[]
  capAdd: string[]
  devices: string[]
  /** Each --mount, and every other option that says how it is confined. */
  mounts: string[]
  confined: string[]
  /** The env file's text as the engine read it. */
  env: string
}

export type FakeDockerState = {
  version: string
  containers: Record<string, FakeContainer>
  /** What `run` makes: running unless a test says otherwise. */
  runState: string
  /** The image's own health check, if it has one. */
  runHealth: string | null
  /** What `logs` writes. */
  logs: string
  /** The digest a tag resolves to. */
  digest: string
  /** Pulls of these fail. */
  failPull: string[]
  /** Calls, as the words the engine got. */
  calls: string[][]
  /** Env files read by `run`. */
  envFiles: string[]
  /** Named volumes on the host, made by `run` (or a test). */
  volumes: string[]
  volumesRemoved: string[]
  /**
   * `run` makes the container (and its volumes) and then fails to start
   * it with this error, as Docker does when a port is taken.
   */
  runFailsAfterCreate: string | null
  /**
   * Ports something else on the host listens on: `ss` lists them, and
   * `run` fails to publish one ("address already in use"), as an engine does.
   */
  busyPorts: number[]
  /** `rm` of a container that is there fails with this error. */
  failRm: string | null
  /** `rename` fails with this error. */
  failRename: string | null
  /** What `stats` says a container uses; the free memory is the machine's. */
  memoryUsed: string
  /** `volume rm` fails with this error. */
  failVolumeRm: string | null
  /** The tarball `curl` and `wget` hand over: a test's repository. */
  tarball: string | null
  /** Addresses downloaded, and with which program. */
  downloads: Array<{ program: string; url: string; args: string[] }>
  /** Builds, as the engine got them. */
  builds: Array<{
    file: string
    containerfile: string
    context: string
    contextFiles: string[]
    tag: string | null
    buildArgs: string[]
  }>
  /** The image id a build makes (64 hex), and its size in bytes. */
  buildId: string
  imageSize: number
  /** A build fails with this error. */
  failBuild: string | null
  /** The volumes every image keeps for itself. */
  imageVolumes: Record<string, object> | null
  /** Images on the host by id (sha256:…), made by `build`. */
  images: string[]
  imagesRemoved: string[]
  /** What `cp -` was handed: where to, and how many bytes of tar stream. */
  copiedIn: Array<{ to: string; bytes: number }>
  /** The signed provenance of each image that has one, by digest. */
  provenance: Record<string, FakeProvenance>
  /** cosign cannot do its work, with this error. */
  failCosign: string | null
  /** What cosign says of one image instead of checking it, by digest. */
  cosignErrors: Record<string, string>
  /** What an image asks for (`.Config`), by digest; nothing by default. */
  configs: Record<string, Record<string, unknown>>
  /** Containers of these images exit at once. */
  brokenImages: string[]
  /** More digests the engine names a pulled tag by, before `digest`. */
  otherDigests: string[]
}

/** Who signed an image's provenance, as its certificate says. */
export type FakeProvenance = {
  identity: string
  repository: string
  ref: string
  run: number
  /** Another kind of attestation than a build provenance. */
  predicateType?: string
}

export type FakeDocker = {
  run: FakeRun
  state: () => FakeDockerState
  update: (change: (state: FakeDockerState) => void) => void
  /** Files left in the temporary directory commands use. */
  leftovers: () => string[]
  /** The fake's own folder, for a test's repository tarball. */
  dir: string
  /** Where a named volume's files are, in the fake's own folder. */
  volumeDir: (volume: string) => string
  /** Takes curl or wget off the login's PATH. */
  withoutDownloader: (program: "curl" | "wget") => void
  /** Takes `ss` off the login's PATH: PCP then relies on the engine's refusal. */
  withoutSs: () => void
  /** Every process's command line PCP's commands ran with (as `ps` would show). */
  commands: string[]
  close: () => void
}

/**
 * What `docker`, `podman`, `ss`, `curl` and `wget` are on the login's PATH:
 * a few lines of sh that hand the words they got, exactly, to the test's
 * process over file descriptor 3 (each ended by a NUL, which no word can
 * hold, and their count first), then write what it answered and exit as it
 * said. The programs themselves are the functions below. They were Node
 * programs once, and starting Node for every call was over half of what the
 * services' tests spent.
 */
const CLIENT = String.raw`#!/bin/sh
if [ "$1" = cp ] && [ "$2" = - ]; then cat >"$FAKE_DOCKER_IO/in"; fi
printf '%s\0' "$#" "${"$"}{0##*/}" "$PWD" "$@" >&3
IFS= read -r code <&3 || exit 70
if [ -s "$FAKE_DOCKER_IO/out" ]; then cat "$FAKE_DOCKER_IO/out"; fi
if [ -s "$FAKE_DOCKER_IO/err" ]; then cat "$FAKE_DOCKER_IO/err" >&2; fi
exit "$code"
`

/** One program's call: its words, where it ran, and what reads its stdin. */
type Call = {
  program: string
  args: string[]
  cwd: string
  stdin: () => Buffer
}

type Answer = { out?: string | Buffer; err?: string; code?: number }

/** Ends a program with an error, as its process would. */
class Failed extends Error {
  constructor(
    readonly text: string,
    readonly code = 1,
  ) {
    super(text)
  }
}

function fail(text: string, code?: number): never {
  throw new Failed(text, code)
}

function answer(state: FakeDockerState, dir: string, call: Call): Answer {
  try {
    switch (call.program) {
      case "ss":
        return { out: listening(state) }
      case "curl":
      case "wget":
        return download(state, call)
      default:
        return { out: engineCall(state, dir, call) }
    }
  } catch (error) {
    return error instanceof Failed
      ? { err: error.text, code: error.code }
      : { err: `${String(error)}\n`, code: 1 }
  }
}

function container(state: FakeDockerState, name: string): FakeContainer {
  return state.containers[name] ?? fail(`Error: No such container: ${name}\n`)
}

/** The engine: changes `state` and answers what it writes. */
function engineCall(
  state: FakeDockerState,
  dir: string,
  { args, cwd, stdin }: Call,
): string | Buffer {
  state.calls.push(args)
  const [command, second] = args
  const last = args[args.length - 1] ?? ""
  const option = (name: string): string | null => {
    const at = args.indexOf(name)
    return at === -1 ? null : (args[at + 1] ?? null)
  }

  switch (command) {
    case "version":
      return `${state.version}\n`

    case "info":
      return '["name=seccomp,profile=builtin"]\n'

    case "pull":
      if (state.failPull.includes(last)) {
        fail(`Error: pull access denied for ${last}\n`)
      }
      return `${last}\n`

    case "build": {
      if (state.failBuild) {
        fail(`${state.failBuild}\n`)
      }
      const file = path.resolve(cwd, option("--file")!)
      const context = path.resolve(cwd, last)
      if (!existsSync(file)) {
        fail(`Error: no such file ${file}\n`)
      }
      if (!statSync(context).isDirectory()) {
        fail("Error: context is no folder\n")
      }
      const id = `sha256:${state.buildId}`
      state.builds.push({
        file,
        containerfile: readFileSync(file, "utf8"),
        context,
        contextFiles: filesUnder(context).sort(),
        tag: option("--tag"),
        buildArgs: args.filter((_, at) => args[at - 1] === "--build-arg"),
      })
      writeFileSync(path.resolve(cwd, option("--iidfile")!), id)
      if (!state.images.includes(id)) {
        state.images.push(id)
      }
      return "STEP 1/2: FROM scratch\n"
    }

    case "rmi":
      state.images = state.images.filter((each) => each !== last)
      state.imagesRemoved.push(last)
      return ""

    case "image": {
      if (second !== "inspect") {
        break
      }
      if (args.includes("{{json .Config.Volumes}}")) {
        return `${JSON.stringify(state.imageVolumes)}\n`
      }
      const size = args.includes("{{.Size}}")
      if (size || args.includes("{{.Id}}")) {
        if (!state.images.includes(last)) {
          fail(`Error: No such image: ${last}\n`)
        }
        return `${size ? state.imageSize : last}\n`
      }
      if (args.includes("{{json .Config}}")) {
        return `${JSON.stringify(state.configs[last] ?? {})}\n`
      }
      const repo = last.replace(/:[^:/]+$/, "")
      return `${JSON.stringify(
        [...state.otherDigests, state.digest].map((each) => `${repo}@${each}`),
      )}\n`
    }

    case "run":
      if (args.includes("verify-attestation")) {
        return cosign(state, last, option)
      }
      return runContainer(state, dir, args, cwd, option)

    case "inspect": {
      const c =
        state.containers[last] ?? fail(`Error: No such object: ${last}\n`)
      const status = {
        Status: c.state,
        Running: c.state === "running",
        StartedAt: "2026-10-29T10:00:00Z",
        ExitCode: c.exitCode,
        Error: "",
        ...(c.health ? { Health: { Status: c.health } } : {}),
      }
      const imageId = c.image.startsWith("sha256:")
        ? c.image
        : `sha256:${"f".repeat(64)}`
      const labels = c.label ? { "pcp.service": c.label } : {}
      return `${JSON.stringify([status, c.image, labels, imageId])}\n`
    }

    case "logs":
      container(state, last)
      return state.logs

    case "start":
    case "restart":
    case "stop": {
      const c = container(state, last)
      c.state = command === "stop" ? "exited" : "running"
      c.exitCode = 0
      return ""
    }

    case "rename": {
      const c = container(state, second ?? "")
      if (state.failRename) {
        fail(`${state.failRename}\n`)
      }
      if (state.containers[last]) {
        fail(`Error: Conflict. The container name "/${last}" is in use\n`)
      }
      delete state.containers[c.name]
      c.name = last
      state.containers[last] = c
      return ""
    }

    case "stats":
      container(state, last)
      return `${state.memoryUsed} / 1024TiB\n`

    case "rm":
      container(state, last)
      if (state.failRm) {
        fail(`${state.failRm}\n`)
      }
      delete state.containers[last]
      return ""

    case "volume":
      if (second === "rm") {
        if (state.failVolumeRm) {
          fail(`${state.failVolumeRm}\n`)
        }
        for (const volume of args.slice(2)) {
          if (!state.volumes.includes(volume)) {
            fail(`Error: No such volume: ${volume}\n`)
          }
          state.volumes = state.volumes.filter((each) => each !== volume)
          state.volumesRemoved.push(volume)
        }
        return ""
      }
      if (second === "inspect") {
        if (!state.volumes.includes(last)) {
          fail(`Error: No such volume: ${last}\n`)
        }
        return `${JSON.stringify([{ Name: last }])}\n`
      }
      break

    case "cp":
      return copy(state, dir, args, stdin)
  }

  return fail(`unknown command ${command}\n`)
}

function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(path.join(dir, entry.name), `${prefix}${entry.name}/`)
      : [prefix + entry.name],
  )
}

/**
 * cosign's `verify-attestation`, as far as PCP uses it: the certificate's
 * identity, repository and ref against the ones asked for, and the signed
 * envelope on standard output.
 */
function cosign(
  state: FakeDockerState,
  image: string,
  option: (name: string) => string | null,
): string {
  if (state.failCosign) {
    fail(`Error: ${state.failCosign}\n`)
  }

  // As cosign does: everything twice.
  const refuse = (words: string) =>
    fail(`Error: ${words}\nerror during command execution: ${words}\n`)

  if (state.cosignErrors[image]) {
    refuse(state.cosignErrors[image])
  }

  const signed = state.provenance[image]
  const exact = option("--certificate-identity")
  const pattern = option("--certificate-identity-regexp")
  const ref = option("--certificate-github-workflow-ref")

  if (
    !signed ||
    (exact !== null && exact !== signed.identity) ||
    (pattern !== null && !new RegExp(pattern).test(signed.identity)) ||
    (exact === null && pattern === null) ||
    option("--certificate-github-workflow-repository") !== signed.repository ||
    (ref !== null && ref !== signed.ref)
  ) {
    refuse("no matching attestations: ")
  }

  if (signed.predicateType) {
    refuse(
      `none of the attestations matched the predicate type: ${option("--type")}, found: ${signed.predicateType}`,
    )
  }

  const payload = fakeStatement(image, signed)
  return `${JSON.stringify({
    payloadType: "application/vnd.in-toto+json",
    payload: Buffer.from(JSON.stringify(payload)).toString("base64"),
    signatures: [{ sig: "c2ln" }],
  })}\n`
}

/** GitHub's provenance statement, as actions/attest-build-provenance signs it. */
export function fakeStatement(image: string, signed: FakeProvenance) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [
      {
        name: image.split("@")[0],
        digest: { sha256: image.split("@sha256:")[1] },
      },
    ],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: "https://actions.github.io/buildtypes/workflow/v1",
        externalParameters: {
          workflow: {
            ref: signed.ref,
            repository: `https://github.com/${signed.repository}`,
            path: ".github/workflows/release.yml",
          },
        },
        resolvedDependencies: [{ digest: { gitCommit: "c".repeat(40) } }],
      },
      runDetails: {
        builder: { id: signed.identity },
        metadata: {
          invocationId: `https://github.com/${signed.repository}/actions/runs/${signed.run}/attempts/1`,
        },
      },
    },
  }
}

function runContainer(
  state: FakeDockerState,
  dir: string,
  args: string[],
  cwd: string,
  option: (name: string) => string | null,
): string {
  const name = option("--name")!
  if (state.containers[name]) {
    fail(
      `Error: Conflict. The container name "/${name}" is already in use\n`,
      125,
    )
  }

  const env = readFileSync(path.resolve(cwd, option("--env-file")!), "utf8")
  state.envFiles.push(env)

  const given: Record<string, string[]> = {
    "--publish": [],
    "--volume": [],
    "--cap-add": [],
    "--device": [],
    "--mount": [],
    "--user": [],
    "--userns": [],
  }
  let at = 1
  while (at < args.length && args[at]!.startsWith("--")) {
    given[args[at]!]?.push(args[at + 1]!)
    at += args[at] === "--detach" ? 1 : 2
  }
  const publish = given["--publish"]!
  const volumes = given["--volume"]!

  for (const mount of volumes) {
    const volume = mount.split(":")[0]!
    if (!state.volumes.includes(volume)) {
      state.volumes.push(volume)
    }
    mkdirSync(path.join(dir, "volumes", volume), { recursive: true })
  }

  for (const mount of given["--mount"]!) {
    const source = /(?:^|,)source=([^,]+)/.exec(mount)?.[1] ?? ""
    if (!existsSync(source)) {
      fail(
        `Error: invalid mount config: bind source path does not exist: ${source}\n`,
        125,
      )
    }
  }

  const made: FakeContainer = {
    name,
    image: args[at]!,
    label: (option("--label") ?? "").replace(/^pcp\.service=/, "") || null,
    state: "created",
    exitCode: 0,
    health: null,
    args: args.slice(at + 1),
    publish,
    volumes,
    capAdd: given["--cap-add"]!,
    devices: given["--device"]!,
    mounts: given["--mount"]!,
    confined: ["--user", "--userns"].flatMap((name) =>
      given[name]!.map((value) => `${name} ${value}`),
    ),
    env,
  }
  state.containers[name] = made

  const taken = publish
    .map((spec) => Number(spec.split(":").slice(-2, -1)[0]))
    .find((port) => state.busyPorts.includes(port))
  if (taken !== undefined) {
    fail(
      `Error: cannot listen on the TCP port: listen tcp4 127.0.0.1:${taken}: bind: address already in use\n`,
      126,
    )
  }
  if (state.runFailsAfterCreate) {
    fail(`${state.runFailsAfterCreate}\n`, 125)
  }

  made.state = state.brokenImages.includes(made.image)
    ? "exited"
    : state.runState
  made.exitCode = made.state === "exited" ? 1 : 0
  made.health = state.runHealth
  return "c0ffee\n"
}

/**
 * `cp` in and out. A container's volumes are folders of the fake's own
 * (volumes/<name>), and the tar streams the machine's own tar: what PCP
 * builds and reads is tested against a real one.
 */
function copy(
  state: FakeDockerState,
  dir: string,
  args: string[],
  stdin: () => Buffer,
): string | Buffer {
  const resolve = (spec: string) => {
    const at = spec.indexOf(":")
    const name = spec.slice(0, at)
    const inner = spec.slice(at + 1)

    for (const mount of container(state, name).volumes) {
      const [volume, mounted] = mount.split(":") as [string, string]
      if (inner === mounted || inner.startsWith(`${mounted}/`)) {
        const root = path.join(dir, "volumes", volume)
        mkdirSync(root, { recursive: true })
        return {
          name,
          inner,
          where: path.join(root, inner.slice(mounted.length)),
        }
      }
    }
    return fail(
      `Error: the fake keeps files in volumes only, not at ${inner}\n`,
    )
  }
  const tar = (words: string[], input?: Buffer): Buffer => {
    const made = spawnSync("tar", words, {
      input,
      maxBuffer: 1024 * 1024 * 1024,
    })
    if (made.status !== 0) {
      fail(`Error: ${String(made.stderr)}`)
    }
    return made.stdout
  }

  if (args[1] === "-") {
    const target = resolve(args[2]!)
    if (!statSync(target.where, { throwIfNoEntry: false })?.isDirectory()) {
      fail(`Error: No such container:path: ${args[2]}\n`)
    }
    const input = stdin()
    state.copiedIn.push({ to: target.inner, bytes: input.length })
    tar(["-x", "-f", "-", "-C", target.where, "--no-same-owner"], input)
    return ""
  }

  const source = resolve(args[1]!)
  if (!lstatSync(source.where, { throwIfNoEntry: false })) {
    fail(
      `Error response from daemon: Could not find the file ${source.inner} in container ${source.name}\n`,
    )
  }
  return tar([
    "-c",
    "-f",
    "-",
    "-C",
    path.dirname(source.where),
    path.basename(source.where),
  ])
}

/**
 * ss for tests: the listening TCP ports of the fake host, as `ss -Hltn`
 * writes them: the busy ports a test set (the fake does not make a
 * container's own ports busy: tests launch several on one port).
 */
function listening(state: FakeDockerState): string {
  return state.busyPorts
    .map((port) => `LISTEN 0 4096 0.0.0.0:${port} 0.0.0.0:*\n`)
    .join("")
}

/**
 * curl and wget for tests: each records the address it was given and hands
 * over the test's tarball (state.tarball), as GitHub would.
 */
function download(
  state: FakeDockerState,
  { program, args, cwd }: Call,
): Answer {
  const url = args[args.length - 1] ?? ""
  state.downloads.push({ program, url, args })

  if (!state.tarball || !url.startsWith("https://")) {
    fail(`${program}: (22) The requested URL returned error: 404\n`, 22)
  }

  const at = args.indexOf(program === "curl" ? "-o" : "-O")
  copyFileSync(state.tarball, path.resolve(cwd, args[at + 1]!))
  return {}
}

/**
 * Runs a command as the login shell would, and answers the programs it
 * calls (CLIENT) one after the other, as a script calls them.
 */
async function runInShell(
  command: string,
  stdin: Buffer,
  {
    dir,
    env,
    answerCall,
  }: {
    dir: string
    env: Record<string, string>
    answerCall: (call: Call) => Answer
  },
): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }> {
  const io = mkdtempSync(path.join(dir, "io-"))

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd: dir,
        env: { ...env, FAKE_DOCKER_IO: io } as unknown as NodeJS.ProcessEnv,
        timeout: 20_000,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      const calls = child.stdio[3] as Duplex
      let asked = Buffer.alloc(0)

      child.stdout!.on("data", (data: Buffer) => stdout.push(data))
      child.stderr!.on("data", (data: Buffer) => stderr.push(data))
      // A command that reads none of its standard input, or ends before its
      // answer, is no failure of the test's.
      child.stdin!.on("error", () => {})
      calls.on("error", () => {})

      calls.on("data", (data: Buffer) => {
        asked = Buffer.concat([asked, data])
        const words = asked.toString("utf8").split("\0")
        // The count, the program, its folder, its words, and what follows
        // the last NUL.
        if (words.length < 2 || words.length < Number(words[0]) + 4) {
          return
        }
        asked = Buffer.alloc(0)

        // The test ended, and its folder went, with the command under way.
        if (!existsSync(io)) {
          child.kill()
          return
        }

        const [, program, cwd, ...args] = words.slice(0, -1) as [
          string,
          string,
          string,
          ...string[],
        ]
        const { out, err, code } = answerCall({
          program,
          args,
          cwd,
          stdin: () => readFileSync(path.join(io, "in")),
        })
        writeFileSync(path.join(io, "out"), out ?? "")
        writeFileSync(path.join(io, "err"), err ?? "")
        calls.write(`${code ?? 0}\n`)
      })

      child.on("error", reject)
      child.on("close", (exitCode) =>
        resolve({
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          exitCode: exitCode ?? 1,
        }),
      )
      child.stdin!.end(stdin)
    })
  } finally {
    rmSync(io, { recursive: true, force: true })
  }
}

/**
 * A repository's tarball at a commit as GitHub's codeload serves it: every
 * file under one folder named after the repository and the commit. Made
 * with the machine's own tar, for tests only.
 */
export function fakeRepositoryTarball(
  dir: string,
  files: Record<string, string>,
  { links = {} }: { links?: Record<string, string> } = {},
): string {
  const root = path.join(dir, "repo-src")
  const top = path.join(root, "repo-0123456789")

  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(top, name)), { recursive: true })
    writeFileSync(path.join(top, name), content)
  }

  for (const [name, target] of Object.entries(links)) {
    mkdirSync(path.dirname(path.join(top, name)), { recursive: true })
    symlinkSync(target, path.join(top, name))
  }

  const tarball = path.join(dir, "repo.tar.gz")
  const made = spawnSync("tar", [
    "-czf",
    tarball,
    "-C",
    root,
    "repo-0123456789",
  ])

  if (made.status !== 0) {
    throw new Error(`tar did not make the test's repository: ${made.stderr}`)
  }

  rmSync(root, { recursive: true, force: true })
  return tarball
}

export function startFakeDocker({
  engine = "docker",
}: { engine?: "docker" | "podman" } = {}): FakeDocker {
  const dir = mkdtempSync(path.join(tmpdir(), "pcp-fake-docker-"))
  const bin = path.join(dir, "bin")
  const basics = path.join(dir, "basics")
  const tmp = path.join(dir, "tmp")
  mkdirSync(bin)
  mkdirSync(basics)
  mkdirSync(tmp)

  // Only what the scripts use, so an engine installed on the test machine
  // is never the one found.
  for (const tool of [
    "sh",
    "cat",
    "rm",
    "mktemp",
    "true",
    "mkdir",
    "wc",
    "tail",
    "tar",
    "gzip",
    "id",
  ]) {
    const found = ["/bin", "/usr/bin"]
      .map((where) => path.join(where, tool))
      .find((candidate) => existsSync(candidate))
    if (found) {
      symlinkSync(found, path.join(basics, tool))
    }
  }

  // A test takes a program away by deleting it (`withoutDownloader`).
  for (const program of [engine, "ss", "curl", "wget"]) {
    writeFileSync(path.join(bin, program), CLIENT, { mode: 0o755 })
  }

  const state: FakeDockerState = {
    version: "27.3.1",
    containers: {},
    runState: "running",
    runHealth: null,
    logs: "",
    digest: `sha256:${"b".repeat(64)}`,
    failPull: [],
    calls: [],
    envFiles: [],
    volumes: [],
    volumesRemoved: [],
    runFailsAfterCreate: null,
    busyPorts: [],
    failRm: null,
    failRename: null,
    memoryUsed: "1MiB",
    failVolumeRm: null,
    tarball: null,
    downloads: [],
    builds: [],
    buildId: "d".repeat(64),
    imageSize: 50 * 1024 * 1024,
    failBuild: null,
    imageVolumes: null,
    images: [],
    imagesRemoved: [],
    copiedIn: [],
    provenance: {},
    failCosign: null,
    cosignErrors: {},
    configs: {},
    brokenImages: [],
    otherDigests: [],
  }
  const commands: string[] = []
  let closed = false

  return {
    commands,
    run: (command, stdin) => {
      commands.push(command)

      if (closed) {
        return { stderr: "the fake engine is closed\n", exitCode: 1 }
      }

      // The login shell: sh, with only the fake engine and the basics on
      // its PATH.
      return runInShell(command, stdin, {
        dir,
        env: { PATH: `${bin}:${basics}`, TMPDIR: tmp },
        answerCall: (call) => answer(state, dir, call),
      })
    },
    // A copy: what a test read stays as it was.
    state: () => structuredClone(state),
    update: (change) => change(state),
    leftovers: () => readdirSync(tmp),
    dir,
    volumeDir: (volume) => path.join(dir, "volumes", volume),
    withoutDownloader: (program) => rmSync(path.join(bin, program)),
    withoutSs: () => rmSync(path.join(bin, "ss")),
    close: () => {
      closed = true
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}
