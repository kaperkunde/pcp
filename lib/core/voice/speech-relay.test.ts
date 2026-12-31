import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { VaultContext } from "../context"
import { getServer } from "../servers"
import { startFakeDocker, type FakeDocker } from "../services/fake-docker"
import { closeAllSshConnections } from "../ssh/client"
import { startFakeSsh, type FakeSsh } from "../ssh/fake-server"
import { createSshServer } from "../ssh/hosts"
import { scratchDatabase } from "../test-db"
import { launchService, runServiceAction, syncServerTools } from "../upstream"
import { setupVault } from "../vault"
import { addVoiceProvider, type VoiceProvider } from "./config"
import { MAX_RELAY_CHARS, RELAY_AUDIO_CHUNK_BYTES } from "./limits"
import { voiceSetup } from "./setup"
import { relaySpeech, SPEECH_BODY, type SpeechLine } from "./speech-relay"
import { listVoices } from "./voices"

// A self-hosted voice end to end in the core: the service is a container of
// the fake engine on the test's SSH server, and its HTTP server is the
// test's own, which only the SSH connection's channels reach by the port
// the container is published on.

const PUBLIC = { publicUrl: "https://alice.pcp.gg" }
const FAST = { ...PUBLIC, timing: { waitMs: 1_500, intervalMs: 50 } }
const IMAGE = "ghcr.io/remsky/kokoro-fastapi-cpu"

type Handler = (
  body: { input: string; voice: string } & Record<string, unknown>,
  response: ServerResponse,
) => void

let cleanup: () => Promise<void>
let ctx: VaultContext
let ssh: FakeSsh
let docker: FakeDocker
let http: Server
let port: number
let handlers: Record<string, Handler>
let asked: Array<{ path: string; body: unknown; headers: unknown }>
let provider: VoiceProvider
let service: string
let scope: { ctx: VaultContext; tokenId: string; publicUrl: string }

const json = (response: ServerResponse, value: unknown, status = 200) => {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(value))
}

async function serve(request: IncomingMessage, response: ServerResponse) {
  const path = request.url ?? ""
  if (path === "/health") return json(response, { status: "healthy" })
  let text = ""
  for await (const chunk of request) text += String(chunk)
  const body = text ? JSON.parse(text) : {}
  asked.push({ path, body, headers: request.headers })
  const handler = handlers[path]
  if (handler) handler(body, response)
  else json(response, { detail: "Not Found" }, 404)
}

beforeEach(async () => {
  ;({ cleanup } = await scratchDatabase())
  ctx = await setupVault({ name: "Ada", password: "correct horse battery" })
  scope = { ctx, tokenId: `phone-${Math.random()}`, ...PUBLIC }
  handlers = {}
  asked = []
  http = createServer((request, response) => void serve(request, response))
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done))
  port = (http.address() as AddressInfo).port

  let authorized: string | null = null
  docker = startFakeDocker({ engine: "docker" })
  ssh = await startFakeSsh({
    authorizedKey: () => authorized,
    run: docker.run,
    allowForwarding: true,
    connectTo: (host, to) =>
      to === port &&
      Object.values(docker.state().containers).some(
        (container) => container.state === "running",
      )
        ? { host, port }
        : null,
  })
  const { id: hostId } = await createSshServer(ctx, {
    name: "Build box",
    host: "127.0.0.1",
    port: ssh.port,
    username: "deploy",
  })
  authorized = (await getServer(ctx, hostId)).sshPublicKey
  await syncServerTools(ctx, await getServer(ctx, hostId), {
    ...PUBLIC,
    byOwner: true,
  })
  service = (
    await launchService(
      ctx,
      {
        name: "Kokoro",
        description: "A voice.",
        hostId,
        definition: {
          image: `${IMAGE}@sha256:${"a".repeat(64)}`,
          source: `${IMAGE}:v0.2.4`,
          ports: [{ container: 8880 }],
          env: [],
          volumes: [],
          health: { kind: "http", port: 8880, path: "/health" },
          registers: { kind: "none" },
        },
        publish: {
          address: "127.0.0.1",
          ports: [{ container: 8880, host: port }],
        },
        env: {},
      },
      FAST,
    )
  ).id
  provider = await addVoiceProvider(ctx, {
    kind: "service",
    name: "Kokoro",
    serviceId: service,
    addedBy: "owner",
  })
}, 30_000)

afterEach(async () => {
  closeAllSshConnections()
  http.closeAllConnections()
  await new Promise<void>((done) => http.close(() => done()))
  await ssh.close()
  docker.close()
  await cleanup()
})

const body = (over: object = {}) =>
  SPEECH_BODY.parse({
    provider_id: provider.id,
    voice: "af_heart",
    model: null,
    text: "Hello, world",
    lang: "en",
    format: "pcm_s16le_24000",
    timestamps: true,
    ...over,
  })

async function lines(
  stream: ReadableStream<Uint8Array>,
): Promise<SpeechLine[]> {
  return (await new Response(stream).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as SpeechLine)
}

const speak = async (over?: object) =>
  lines(await relaySpeech(scope, body(over)))

const pcmOf = (all: SpeechLine[]) =>
  Buffer.concat(
    all.flatMap((line) =>
      line.t === "audio" ? [Buffer.from(line.pcm, "base64")] : [],
    ),
  )

const captioned =
  (...answers: object[]): Handler =>
  (_body, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    for (const answer of answers) response.write(`${JSON.stringify(answer)}\n`)
    response.end()
  }

const sound = (bytes: number) => Buffer.alloc(bytes, 7)

describe("speech from a self-hosted voice", { timeout: 30_000 }, () => {
  it("is re-framed as lines of sound and word times, through the SSH connection", async () => {
    handlers["/dev/captioned_speech"] = captioned(
      {
        audio: sound(RELAY_AUDIO_CHUNK_BYTES + 101).toString("base64"),
        audio_format: "audio/pcm",
        timestamps: [{ word: "Hello", start_time: 0.1, end_time: 0.4 }],
      },
      {
        audio: sound(99).toString("base64"),
        audio_format: "audio/pcm",
        timestamps: null,
      },
      {
        audio: "",
        audio_format: "audio/pcm",
        timestamps: [
          { word: ",", start_time: 0.4, end_time: 0.5 },
          { word: "world", start_time: 0.5, end_time: 0.9 },
        ],
      },
    )
    const before = ssh.forwards.length
    const all = await speak()

    expect(all.map((line) => line.t)).toEqual([
      "audio",
      "audio",
      "words",
      "audio",
      "words",
      "end",
    ])
    expect(pcmOf(all)).toEqual(sound(RELAY_AUDIO_CHUNK_BYTES + 200))
    for (const line of all) {
      if (line.t !== "audio") continue
      const { length } = Buffer.from(line.pcm, "base64")
      expect(length % 2).toBe(0)
      expect(length).toBeLessThanOrEqual(RELAY_AUDIO_CHUNK_BYTES)
    }
    expect(
      all.flatMap((line) => (line.t === "audio" ? [line.seq] : [])),
    ).toEqual([0, 1, 2])
    expect(
      all.flatMap((line) => (line.t === "words" ? line.words : [])),
    ).toEqual([
      { w: "Hello,", s: 100, e: 400 },
      { w: "world", s: 500, e: 900 },
    ])
    expect(all.at(-1)).toEqual({
      t: "end",
      ms: Math.round((RELAY_AUDIO_CHUNK_BYTES + 200) / 48),
    })

    expect(asked).toHaveLength(1)
    expect(asked[0]!.body).toEqual({
      model: "kokoro",
      input: "Hello, world",
      voice: "af_heart",
      response_format: "pcm",
      stream: true,
      return_timestamps: true,
    })
    expect(asked[0]!.headers).not.toHaveProperty("authorization")
    expect(ssh.forwards.length).toBeGreaterThan(before)
  })

  it("speaks without word times when none are asked, or the service has none", async () => {
    handlers["/v1/audio/speech"] = (_body, response) => {
      response.writeHead(200, { "content-type": "audio/pcm" })
      // Cut in the middle of a sample.
      response.write(sound(3))
      setTimeout(() => response.end(sound(5)), 20)
    }
    for (const timestamps of [false, true]) {
      asked = []
      const all = await speak({ timestamps })
      expect(pcmOf(all)).toEqual(sound(8))
      expect(all.at(-1)).toEqual({ t: "end", ms: 0 })
      expect(all.some((line) => line.t === "words")).toBe(false)
      expect(asked.map(({ path }) => path)).toEqual([
        ...(timestamps ? ["/dev/captioned_speech"] : []),
        "/v1/audio/speech",
      ])
    }
  })

  it("ends with an error line when the voice breaks off, in PCP's words", async () => {
    handlers["/dev/captioned_speech"] = (_body, response) => {
      response.writeHead(200)
      response.write(
        `${JSON.stringify({ audio: sound(10).toString("base64") })}\n`,
      )
      setTimeout(() => response.destroy(), 50)
    }
    const cut = await speak()
    expect(cut[0]).toMatchObject({ t: "audio" })
    expect(cut.at(-1)).toEqual({
      t: "error",
      code: "upstream",
      message: "The voice stopped before it was done.",
    })

    handlers["/dev/captioned_speech"] = (_body, response) =>
      void response.end(
        `${JSON.stringify({ audio: sound(10).toString("base64") })}\n{"audio": secret words\n`,
      )
    const odd = await speak()
    expect(odd.at(-1)).toMatchObject({ t: "error", code: "upstream" })
    expect(JSON.stringify(odd)).not.toContain("secret words")
  })

  it("is refused before anything is streamed when the voice takes nothing, or makes no sound", async () => {
    handlers["/dev/captioned_speech"] = (_body, response) =>
      json(response, { detail: "Voice zz_top not found: secret words" }, 400)
    const refusal = relaySpeech(scope, body({ voice: "zz_top" }))
    await expect(refusal).rejects.toMatchObject({ code: "validation" })
    await expect(refusal).rejects.not.toThrow(/secret words/)

    handlers["/dev/captioned_speech"] = (_body, response) =>
      json(response, {}, 500)
    await expect(relaySpeech(scope, body())).rejects.toMatchObject({
      code: "upstream",
    })
    handlers["/dev/captioned_speech"] = captioned()
    await expect(relaySpeech(scope, body())).rejects.toMatchObject({
      code: "upstream",
      message: "The voice made no sound.",
    })
  })

  it("speaks two at once for a phone, and gives the turn back however one ends", async () => {
    const open: ServerResponse[] = []
    handlers["/dev/captioned_speech"] = (_body, response) => {
      open.push(response)
      response.writeHead(200)
      response.write(
        `${JSON.stringify({ audio: sound(10).toString("base64") })}\n`,
      )
    }
    const one = await relaySpeech(scope, body())
    const leaving = new AbortController()
    await relaySpeech(scope, body(), leaving.signal)
    await expect(relaySpeech(scope, body())).rejects.toMatchObject({
      code: "paced",
    })
    // Another phone's are its own.
    await (await relaySpeech({ ...scope, tokenId: "other" }, body())).cancel()

    const closed = new Promise((done) => open[0]!.once("close", done))
    await one.cancel()
    await closed
    leaving.abort()
    await (await relaySpeech(scope, body())).cancel()
    await (await relaySpeech(scope, body())).cancel()
    await (await relaySpeech(scope, body())).cancel()
  })

  it("bounds the text, and is for a voice of PCP's own only", async () => {
    for (const over of [
      { text: "" },
      { text: "a".repeat(MAX_RELAY_CHARS + 1) },
      { format: "mp3" },
      { voice: "" },
    ]) {
      expect(() => body(over), JSON.stringify(over)).toThrow()
    }
    await expect(
      relaySpeech(scope, body({ provider_id: "vp_none" })),
    ).rejects.toMatchObject({ code: "not_found" })
  })

  it("starts a service the owner left running, and leaves one they stopped", async () => {
    handlers["/dev/captioned_speech"] = captioned({
      audio: sound(10).toString("base64"),
    })
    docker.update((state) => {
      state.containers["pcp-kokoro"]!.state = "exited"
    })
    expect((await speak()).at(-1)).toMatchObject({ t: "end" })
    expect(docker.state().calls).toContainEqual(["start", "pcp-kokoro"])

    await runServiceAction(ctx, service, "stop", FAST)
    await expect(relaySpeech(scope, body())).rejects.toMatchObject({
      code: "upstream",
      message: "The voice service could not be reached.",
    })
    expect(asked).toHaveLength(1)
  })

  it("is what GET /voice says of it, with its own voices", async () => {
    const setup = (picksVoice = false) =>
      voiceSetup(
        { ...scope, shareKeys: true } as Parameters<typeof voiceSetup>[0],
        { picksVoice },
      )
    expect((await setup(true)).providers[0]!.default_voice).toBeNull()
    expect(await setup()).toMatchObject({
      providers: [
        {
          kind: "service",
          driver: "pcp_relay",
          base_url: null,
          default_model: "kokoro",
          default_voice: "af_heart",
          models: [{ id: "kokoro", timestamps: "word" }],
          key: { state: "none", version: null },
          ready: true,
        },
      ],
      self_hosted: {
        state: "running",
        url: `https://alice.pcp.gg/servers/${service}`,
      },
    })

    handlers["/v1/audio/voices"] = (_body, response) =>
      json(response, {
        voices: [{ id: "af_heart", name: "af_heart", grade: "A" }, "ff_siwis"],
      })
    expect(await listVoices(scope, provider.id)).toMatchObject({
      complete: true,
      voices: [
        { id: "af_heart", languages: ["en"] },
        { id: "ff_siwis", name: "Siwis", languages: ["fr"] },
      ],
    })

    await runServiceAction(ctx, service, "stop", FAST)
    expect((await setup()).self_hosted.state).toBe("stopped")
  })
})
