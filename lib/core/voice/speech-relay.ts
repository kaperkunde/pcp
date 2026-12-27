import { z } from "zod"

import { send } from "../openapi/transport"
import { PcpError } from "../errors"
import { voiceService, type OwnService } from "../upstream"
import { requireVoiceProvider } from "./config"
import type { VoiceScope } from "./device-token"
import { VoiceError, voiceSetupNeeded } from "./errors"
import {
  MAX_RELAY_AUDIO_BYTES,
  MAX_RELAY_CHARS,
  MAX_RELAY_LINE_BYTES,
  MAX_VOICE_ID_CHARS,
  MAX_VOICE_MODEL_CHARS,
  RELAY_AUDIO_CHUNK_BYTES,
  RELAY_SPEECH_AT_ONCE,
  RELAY_SPEECH_TIMEOUT_MS,
} from "./limits"
import { voiceTarget } from "./target"
import { WordAligner, type WordTime } from "./word-times"

/**
 * Speech from a self-hosted voice, passed on to the phone as it is made
 * (POST /voice/speech): PCP asks the service through the SSH connection and
 * nowhere else, and answers one JSON object a line. The service's words
 * reach no error; its sound is bounded, and read only as fast as the phone
 * takes it. Kept nowhere.
 */

export const SPEECH_BODY = z.object({
  provider_id: z.string().min(1).max(200),
  voice: z.string().trim().min(1).max(MAX_VOICE_ID_CHARS),
  model: z.string().trim().min(1).max(MAX_VOICE_MODEL_CHARS).nullish(),
  text: z.string().trim().min(1).max(MAX_RELAY_CHARS),
  /** What the text is in; the voice itself decides how it is spoken. */
  lang: z.string().max(35).nullish(),
  format: z.literal("pcm_s16le_24000"),
  timestamps: z.boolean(),
})

export type SpeechBody = z.infer<typeof SPEECH_BODY>

export type SpeechLine =
  | { t: "audio"; seq: number; pcm: string }
  | { t: "words"; words: WordTime[] }
  | { t: "end"; ms: number }
  | { t: "error"; code: string; message: string }

/** s16le mono at 24 kHz. */
const BYTES_PER_MS = 48

const SPEAKING = Symbol.for("pcp.voice-relay")

/** How many each phone has under way; on globalThis, as the routes need. */
function speaking(): Map<string, number> {
  const holder = globalThis as unknown as { [SPEAKING]?: Map<string, number> }
  return (holder[SPEAKING] ??= new Map())
}

function takeTurn(tokenId: string): () => void {
  const turns = speaking()
  const now = turns.get(tokenId) ?? 0

  if (now >= RELAY_SPEECH_AT_ONCE) {
    throw new VoiceError("paced", "PCP is speaking for this phone already.", {
      retry_after_ms: 1_000,
    })
  }

  turns.set(tokenId, now + 1)
  let given = false
  return () => {
    if (given) return
    given = true
    const left = (turns.get(tokenId) ?? 1) - 1
    if (left > 0) turns.set(tokenId, left)
    else turns.delete(tokenId)
  }
}

const upstream = (message: string) => new VoiceError("upstream", message)

/**
 * The answer's lines. Resolves once the voice has something to pass on, so
 * a failure before that is a refusal like any other (thrown); one after it
 * is the stream's last line.
 */
export async function relaySpeech(
  scope: Pick<VoiceScope, "ctx" | "tokenId" | "publicUrl">,
  body: SpeechBody,
  gone?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  const release = takeTurn(scope.tokenId)
  const stop = new AbortController()
  const late = AbortSignal.timeout(RELAY_SPEECH_TIMEOUT_MS)
  const signal = AbortSignal.any([stop.signal, late, ...(gone ? [gone] : [])])
  // Whatever the phone does with the stream, its turn ends with its time.
  signal.addEventListener("abort", release, { once: true })
  const asRefusal = (error: unknown) =>
    late.aborted
      ? new VoiceError("timeout", "The voice took too long.")
      : error instanceof VoiceError
        ? error
        : upstream("The voice stopped before it was done.")

  const lines = speak(scope, body, signal)
  let first: IteratorResult<SpeechLine>

  try {
    first = await lines.next()
  } catch (error) {
    release()
    stop.abort()
    throw asRefusal(error)
  }

  const encoder = new TextEncoder()
  const encode = (line: SpeechLine) =>
    encoder.encode(`${JSON.stringify(line)}\n`)
  let held: IteratorResult<SpeechLine> | null = first
  let over = false
  const finish = () => {
    if (over) return
    over = true
    stop.abort()
    release()
    void lines.return().catch(() => {})
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = held ?? (await lines.next())
          held = null
          if (over) return

          if (next.done) {
            finish()
            controller.close()
          } else {
            controller.enqueue(encode(next.value))
          }
        } catch (error) {
          if (over) return
          const { code, message } = asRefusal(error)
          finish()
          controller.enqueue(encode({ t: "error", code, message }))
          controller.close()
        }
      },
      cancel: finish,
    },
    // One line ahead of the phone, no more: a slow phone slows the voice.
    { highWaterMark: 1 },
  )
}

async function* speak(
  { ctx, publicUrl }: Pick<VoiceScope, "ctx" | "publicUrl">,
  body: SpeechBody,
  signal: AbortSignal,
): AsyncGenerator<SpeechLine, void> {
  const provider = await requireVoiceProvider(ctx, body.provider_id)
  const target = await voiceTarget(ctx, provider)

  if (target.driver !== "pcp_relay") {
    throw new VoiceError(
      "validation",
      "provider_id: the phone speaks with this provider itself.",
      { field: "provider_id" },
    )
  }

  if (target.problem) throw voiceSetupNeeded(publicUrl, target.problem)

  const service = await voiceService(ctx, provider, publicUrl).catch(
    (error: unknown) => {
      throw error instanceof PcpError && error.code === "state"
        ? voiceSetupNeeded(publicUrl, error.message)
        : error
    },
  )
  const model = body.model ?? target.defaultModel
  const timed =
    body.timestamps &&
    target.models.some((one) => one.id === model && one.timestamps === "word")
  const request = {
    ...(model ? { model } : {}),
    input: body.text,
    voice: body.voice,
    response_format: "pcm",
    stream: true,
  }

  let answer = timed
    ? await ask(
        service,
        "/dev/captioned_speech",
        { ...request, return_timestamps: true },
        signal,
      )
    : null
  // A version of the service without word times still speaks.
  const captioned = answer !== null && ![404, 405].includes(answer.status)

  if (!captioned) {
    await answer?.body?.cancel().catch(() => {})
    answer = await ask(service, "/v1/audio/speech", request, signal)
  }

  if (!answer!.ok || !answer!.body) {
    await answer!.body?.cancel().catch(() => {})
    throw answer!.status === 400 || answer!.status === 422
      ? new VoiceError(
          "validation",
          "The voice service took neither this voice nor this text.",
        )
      : upstream(`The voice service answered HTTP ${answer!.status}.`)
  }

  const sound = new Sound()

  if (captioned) {
    const words = new WordAligner(body.text)

    for await (const line of jsonLines(answer!.body)) {
      yield* sound.add(Buffer.from(line.audio ?? "", "base64"))
      const found = words.add(
        (line.timestamps ?? []).map((one) => ({
          word: one.word,
          s: one.start_time * 1_000,
          e: one.end_time * 1_000,
        })),
      )
      if (found.length > 0) yield { t: "words", words: found }
    }

    const rest = words.end()
    if (rest.length > 0) yield { t: "words", words: rest }
  } else {
    for await (const chunk of chunksOf(answer!.body)) yield* sound.add(chunk)
  }

  if (sound.bytes === 0) throw upstream("The voice made no sound.")
  yield { t: "end", ms: Math.round(sound.bytes / BYTES_PER_MS) }
}

/** Asks once more when it was not reached and could be started. */
async function ask(
  service: OwnService,
  path: string,
  body: object,
  signal: AbortSignal,
): Promise<Response> {
  const once = () =>
    send(
      `${service.origin}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      },
      { dial: service.dial },
    )

  try {
    return await once()
  } catch {
    signal.throwIfAborted()
    try {
      if (await service.wake()) return await once()
    } catch {
      signal.throwIfAborted()
    }
    throw upstream("The voice service could not be reached.")
  }
}

/** Sound cut into lines the phone takes, on whole samples. */
class Sound {
  bytes = 0
  private seq = 0
  private odd: Buffer = Buffer.alloc(0);

  *add(more: Buffer): Generator<SpeechLine> {
    const all = this.odd.length > 0 ? Buffer.concat([this.odd, more]) : more
    const whole = all.length - (all.length % 2)
    this.odd = Buffer.from(all.subarray(whole))
    this.bytes += whole

    if (this.bytes > MAX_RELAY_AUDIO_BYTES) {
      throw upstream("The voice went on longer than PCP passes on.")
    }

    for (let at = 0; at < whole; at += RELAY_AUDIO_CHUNK_BYTES) {
      yield {
        t: "audio",
        seq: this.seq++,
        pcm: all
          .subarray(at, Math.min(whole, at + RELAY_AUDIO_CHUNK_BYTES))
          .toString("base64"),
      }
    }
  }
}

async function* chunksOf(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Buffer> {
  const reader = body.getReader()

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      yield Buffer.from(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

const Seconds = z.number().min(0).max(3_600)

/** One line of Kokoro's captioned speech, as its API answers it. */
const CAPTIONED_LINE = z.object({
  audio: z.string().nullish(),
  timestamps: z
    .array(
      z.object({
        word: z.string().max(500),
        start_time: Seconds,
        end_time: Seconds,
      }),
    )
    .max(5_000)
    .nullish(),
})

async function* jsonLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<z.infer<typeof CAPTIONED_LINE>> {
  let parts: Buffer[] = []
  let size = 0
  const line = () => {
    const text = Buffer.concat(parts).toString("utf8").trim()
    parts = []
    size = 0
    if (!text) return null

    try {
      return CAPTIONED_LINE.parse(JSON.parse(text))
    } catch {
      throw upstream("The voice service's answer could not be read.")
    }
  }

  for await (const chunk of chunksOf(body)) {
    let from = 0

    for (;;) {
      const end = chunk.indexOf(0x0a, from)
      const piece = chunk.subarray(from, end < 0 ? undefined : end)
      size += piece.length

      if (size > MAX_RELAY_LINE_BYTES) {
        throw upstream("The voice service's answer could not be read.")
      }

      parts.push(piece)
      if (end < 0) break
      const read = line()
      if (read) yield read
      from = end + 1
    }
  }

  const read = line()
  if (read) yield read
}
