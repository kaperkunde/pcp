import type { RateLimit } from "@kaperkunde/security"

/**
 * The bounds of PCP Voice (lib/core/voice/): what a call may hold, wait and
 * send, all in memory. The phone learns the ones it needs from
 * GET /api/voice/v1/hello, so changing one here changes both sides.
 */

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

/** The wire's version: one number, raised only by a breaking change. */
export const VOICE_PROTOCOL = 1
export const VOICE_MIN_PROTOCOL = 1
export const VOICE_PROTOCOL_HEADER = "PCP-Voice-Protocol"

/** How long `listen` and `ask` hold, and `speak` waiting to be spoken. */
export const MAX_HOLD_SECONDS = 45
export const DEFAULT_HOLD_SECONDS = 40

/** How long PCP waits for the phone to answer one of its own tools. */
export const DEVICE_CALL_TIMEOUT_MS = 30 * SECOND
/** Calls waiting for one phone at a time. */
export const MAX_DEVICE_CALLS = 20
/** What a phone may answer a tool with. */
export const MAX_DEVICE_RESULT_BYTES = 256 * 1024
/** The phone's own words about a failure, as passed on. */
export const MAX_DEVICE_MESSAGE_CHARS = 300

/** A comment line on a quiet stream; the phone reconnects after the other. */
export const STREAM_HEARTBEAT_MS = 15 * SECOND
export const STREAM_SILENCE_MS = 40 * SECOND
/** The stream says goodbye this long before its access token runs out. */
export const STREAM_TOKEN_MARGIN_MS = 30 * SECOND

/** What a phone that reconnects is sent again. */
export const MAX_REPLAY_EVENTS = 256
export const REPLAY_WINDOW_MS = 10 * MINUTE
/** How long something to say waits for a phone that is away. */
export const SAY_TTL_MS = 10 * MINUTE

/** A channel with no stream and no call is forgotten after this. */
export const CHANNEL_IDLE_MS = 30 * MINUTE
export const MAX_CHANNELS_PER_VAULT = 20
export const MAX_WAITING_SAYS = 20
export const MAX_INBOX_TURNS = 50
export const MAX_SAY_CHARS = 1_200
export const MAX_TURN_CHARS = 8_000

/** Starting a session, and speech PCP passes on from a self-hosted voice. */
export const START_SESSION_TIMEOUT_MS = 120 * SECOND
export const RELAY_SPEECH_TIMEOUT_MS = 60 * SECOND

/** How often one phone may ask for the key of a voice provider. */
export const VOICE_KEY_HANDOFFS_PER_HOUR = 10

/** A request's body, unless a route says otherwise. */
export const MAX_VOICE_BODY_BYTES = 64 * 1024

/** Every request of one phone, whatever the route. */
export const VOICE_RATE: RateLimit = { max: 600, windowMs: MINUTE }
/** PUT /device. */
export const ANNOUNCE_RATE: RateLimit = { max: 30, windowMs: MINUTE }
export const KEY_HANDOFF_RATE: RateLimit = {
  max: VOICE_KEY_HANDOFFS_PER_HOUR,
  windowMs: HOUR,
}

/** The name of a permission request on the phone. */
export const MAX_APPROVAL_LABEL_CHARS = 60
/** Requests whose vault PCP remembers, to say when one ends. */
export const MAX_REMEMBERED_REQUESTS = 500
