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
/**
 * Short turn messages in a row before one says again how to answer, for a
 * session whose context was compacted since.
 */
export const MAX_SHORT_TURN_MESSAGES = 20
/**
 * A line spoken sooner than this after a turn went as a message was on its
 * way already: no sign that the session read the turn.
 */
export const MESSAGE_READ_AFTER_MS = SECOND

/**
 * A line spoken sooner than this after an answer handed the session a turn
 * was called together with it: no session reads and writes that fast.
 */
export const CALLED_TOGETHER_MS = 300
/**
 * A line that was not said, since the owner had said more, is said after all
 * when the session comes back with nothing for this long.
 */
export const KEPT_LINE_AFTER_MS = 10 * SECOND
/**
 * A line sent to the phone at most this long before a turn arrived, and not
 * begun, crossed it on the way.
 */
export const CROSSED_LINE_MS = 5 * SECOND
/**
 * How long a model may take to say whether a waiting line still fits
 * (line-check.ts): the owner waits for it, so a late answer is none.
 */
export const LINE_CHECK_MS = 0.9 * SECOND

/** The values an app may announce to be tuned (tuning.ts), and the changes kept. */
export const MAX_PHONE_TUNING = 100
export const MAX_TUNING_CHANGES = 500
/**
 * Measured turns (measure.ts): how many one request of the phone may tell of,
 * how long anything in one may have taken, and how many are read for the
 * numbers over time.
 */
export const MAX_MEASURED_TURNS = 50
export const MAX_MEASURED_MS = 10 * MINUTE
export const MAX_COUNTED_TURNS = 10_000

/** How long PCP waits for the phone to answer one of its own tools. */
export const DEVICE_CALL_TIMEOUT_MS = 30 * SECOND
/**
 * The same where the phone asks the owner first: time to look and to tap, as
 * long as `ask` holds, which clients are known to wait for.
 */
export const DEVICE_ASKING_TIMEOUT_MS = MAX_HOLD_SECONDS * SECOND
/** Calls waiting for one phone at a time. */
export const MAX_DEVICE_CALLS = 20
/** What a phone may answer a tool with. */
export const MAX_DEVICE_RESULT_BYTES = 256 * 1024
/** The same for a tool that answers with a picture, and the picture's own. */
export const MAX_DEVICE_PICTURE_RESULT_BYTES = 3 * 1024 * 1024
export const MAX_DEVICE_PICTURE_BYTES = 1.5 * 1024 * 1024
/** The phone's own words about a failure, as passed on. */
export const MAX_DEVICE_MESSAGE_CHARS = 300

/** A comment line on a quiet stream; the phone reconnects after the other. */
export const STREAM_HEARTBEAT_MS = 15 * SECOND
export const STREAM_SILENCE_MS = 40 * SECOND
/** The stream says goodbye this long before its access token runs out. */
export const STREAM_TOKEN_MARGIN_MS = 30 * SECOND

/** Between the `bye` of a PCP that stops and the end of the stream. */
export const BYE_FLUSH_MS = 0.5 * SECOND
/** When a phone may open its stream again that asked a PCP that is stopping. */
export const RESTART_RETRY_MS = 2 * SECOND
/**
 * How long after a start of PCP a session's call may come before its phone is
 * back, and how long it then waits for it (the phone tries every 8 s or so).
 */
export const PHONE_RETURN_MS = 2 * MINUTE
export const PHONE_RETURN_WAIT_MS = 20 * SECOND
/** Requests shown again on a phone that came back to a call, newest kept. */
export const MAX_RESTORED_REQUESTS = 20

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
/**
 * How long the session has to speak after the owner's words reached it,
 * before the phone says a line of its own; and how many of those are kept.
 */
export const FALLBACK_AFTER_MS = 2 * SECOND
export const MAX_FALLBACK_CHARS = 500
export const MAX_KEPT_FALLBACKS = 20
/**
 * How long after the owner's words went to a busy session its running work
 * is moved to the background, while it says nothing (background.ts). The
 * first is before the phone would speak in its place.
 */
export const BACKGROUND_AFTER_MS: readonly number[] = [
  1.5 * SECOND,
  6 * SECOND,
  15 * SECOND,
]
/**
 * How long after those words the calls that session has open at PCP answer
 * early, the first time: sooner, since PCP needs nobody for it, and long
 * enough for the words to be there when the answer is.
 */
export const EARLY_ANSWER_AFTER_MS = 0.5 * SECOND
/** The tools an `activity` event names, newest first. */
export const MAX_ACTIVITY_TOOLS = 5
export const MAX_TURN_CHARS = 8_000
/**
 * The largest file the owner sends along (less where the owner's limit on one
 * file is lower), how many go with a turn, and how much of a name is kept.
 */
export const MAX_VOICE_FILE_BYTES = 10 * 1024 * 1024
export const MAX_TURN_FILES = 8
export const MAX_FILE_NAME_CHARS = 200
/** What a session shows on the phone at once, and how much a snapshot has. */
export const MAX_SHOW_CHARS = 4_000
export const MAX_SHOW_LINKS = 8
export const MAX_SHOW_URL_CHARS = 2_000
export const MAX_KEPT_SHOWS = 20
/** The action a session's own safety check blocked, as `speak` names it. */
export const MAX_BLOCKED_CHARS = 500

/** What a session a call moves to may be told of what was said before. */
export const MAX_HANDOVER_LINES = 12
export const MAX_HANDOVER_CHARS = 300
/** Open sessions listed per service, and how long one may take to say. */
export const DEFAULT_LISTED_SESSIONS = 20
export const MAX_LISTED_SESSIONS = 100
export const LIST_SESSIONS_TIMEOUT_MS = 20 * SECOND
/** What is offered to start a session with: models, environments. */
export const MAX_SESSION_CHOICES = 200
/** The most environments the Agent Sessions protocol lists at once. */
export const MAX_LISTED_ENVIRONMENTS = 100
/** How long a start waits to hear whether there is an environment for it. */
export const START_LOOK_TIMEOUT_MS = 5 * SECOND
/** Sessions of one conversation, as a deletion names them. */
export const MAX_CONVERSATION_SESSIONS = 20
/** Joined sessions PCP remembers, never to delete them with a conversation. */
export const MAX_REMEMBERED_JOINS = 2_000

/** Conversations deleted in one request, and how many ids PCP remembers. */
export const MAX_DELETE_CONVERSATIONS = 20
export const MAX_REMEMBERED_DELETED = 1_000
/**
 * A deletion waits this long for a session that is just starting, and this
 * long for the sessions service to put one away: together within the minute
 * a phone waits for an answer.
 */
export const DELETE_START_WAIT_MS = 15 * SECOND
export const DELETE_SESSION_TIMEOUT_MS = 35 * SECOND

/** Starting a session, and speech PCP passes on from a self-hosted voice. */
export const START_SESSION_TIMEOUT_MS = 120 * SECOND
export const RELAY_SPEECH_TIMEOUT_MS = 60 * SECOND

/** One sentence to say, and how much sound a self-hosted voice may answer. */
export const MAX_RELAY_CHARS = 1_200
export const MAX_RELAY_AUDIO_BYTES = 24 * 1024 * 1024
/** One line of a service's streamed answer: a sentence's sound as base64. */
export const MAX_RELAY_LINE_BYTES = 12 * 1024 * 1024
/** One `audio` line to the phone, decoded. */
export const RELAY_AUDIO_CHUNK_BYTES = 48 * 1024
/** How many one phone may have PCP pass on at once. */
export const RELAY_SPEECH_AT_ONCE = 2

/** The vault's voice providers (Settings → Voice). */
export const MAX_VOICE_PROVIDERS = 20
export const MAX_VOICE_NAME_CHARS = 60
export const MAX_VOICE_MODEL_CHARS = 100
export const MAX_VOICE_ID_CHARS = 200
export const MAX_VOICE_URL_CHARS = 500
/** The voices the owner types for a provider that has no list of its own. */
export const MAX_TYPED_VOICES = 100
/** What a provider's own list of voices may hold, and how long it may take. */
export const MAX_LISTED_VOICES = 500
export const VOICE_LIST_TIMEOUT_MS = 15 * SECOND
export const MAX_VOICE_LIST_BYTES = 4 * 1024 * 1024
/**
 * Orq's lists of models (orq-models.ts), read as Settings → Voice opens. The
 * workspace's has every kind of model with its parameters: some megabytes.
 */
export const ORQ_MODELS_TIMEOUT_MS = 10 * SECOND
export const MAX_ORQ_MODELS_BYTES = 16 * 1024 * 1024
export const MAX_ORQ_MODELS_READ = 10_000
export const MAX_LISTED_MODELS = 200
/** How long an answer, or its failure, is kept. */
export const ORQ_MODELS_KEEP_MS = MINUTE
/** How long GET /voice waits to read a self-hosted voice's state. */
export const SELF_HOSTED_STATE_TIMEOUT_MS = 5 * SECOND
/** When a key was last handed over, one entry per phone and provider. */
export const MAX_REMEMBERED_HANDOFFS = 200

/** How often one phone may ask for the key of a voice provider. */
export const VOICE_KEY_HANDOFFS_PER_HOUR = 10

// ---- Plain chats (chat.ts) -------------------------------------------------------

/** The vault's chat gateways (Settings → Voice → Chats). */
export const MAX_CHAT_GATEWAYS = 20
export const MAX_CHAT_MODEL_CHARS = 200
/** The models of one the phone is offered; the owner may type another. */
export const MAX_CHAT_MODELS = 500
/** An assistant asks for a gateway's models. */
export const CHAT_LIST_RATE: RateLimit = { max: 20, windowMs: MINUTE }
export const CHAT_MODELS_KEEP_MS = 5 * MINUTE
export const CHAT_MODELS_TIMEOUT_MS = 15 * SECOND
/** How long an answer waits to learn how much the model reads. */
export const CHAT_CONTEXT_WAIT_MS = 2 * SECOND
/** The owner's own instructions to a chat. */
export const MAX_CHAT_PROMPT_CHARS = 8_000
/** POST /sessions for a chat: it starts nothing anywhere else. */
export const CHAT_STARTS: RateLimit = { max: 60, windowMs: HOUR }
/** How long a model may be silent, to begin with and while it answers. */
export const CHAT_SILENCE_MS = 60 * SECOND
/** And how long it may take in all: some think for a while first. */
export const CHAT_ANSWER_TIMEOUT_MS = 5 * MINUTE
/** One answer read aloud: some ten minutes, and then PCP stops the model. */
export const MAX_CHAT_ANSWER_CHARS = 12_000
/** What a gateway may send for one answer, its reasoning included. */
export const MAX_CHAT_STREAM_BYTES = 8 * 1024 * 1024
export const MAX_CHAT_LINE_BYTES = 1024 * 1024
/** Between the tries of one answer, where the gateway names no time itself. */
export const CHAT_RETRY_MS: readonly number[] = [
  1 * SECOND,
  3 * SECOND,
  8 * SECOND,
]
/** A gateway that asks for more than this is not waited for. */
export const MAX_CHAT_RETRY_AFTER_MS = 30 * SECOND
/**
 * What a model is sent at most, in tokens as PCP counts them (chat-context.ts):
 * of a model whose context PCP does not know, and of any.
 */
export const UNKNOWN_CHAT_CONTEXT = 16_000
export const MAX_CHAT_CONTEXT = 64_000
/** What PCP keeps of one chat: past what any model is sent, the oldest goes. */
export const MAX_KEPT_CHAT_CHARS = 400_000
/** An unanswered turn this old is not asked again as the phone comes back. */
export const CHAT_RESUME_MS = 2 * MINUTE

/** A request's body, unless a route says otherwise. */
export const MAX_VOICE_BODY_BYTES = 64 * 1024

/**
 * POST /problems: what a report and its log files may hold, as the support
 * system takes them. In JSON a quote or a line end takes two bytes.
 */
export const MIN_PROBLEM_CHARS = 10
export const MAX_PROBLEM_CHARS = 10_000
export const MAX_PROBLEM_LOGS = 5
export const MAX_PROBLEM_LOG_NAME_CHARS = 100
export const MAX_PROBLEM_LOG_BYTES = 1024 * 1024
export const MAX_PROBLEM_BODY_BYTES = 3 * 1024 * 1024
/** Longer than a report without files has: a home's upload can be slow. */
export const PROBLEM_SEND_TIMEOUT_MS = 30 * SECOND

/** Every request of one phone, whatever the route. */
export const VOICE_RATE: RateLimit = { max: 600, windowMs: MINUTE }
/** POST /conversations/delete. */
export const DELETE_RATE: RateLimit = { max: 20, windowMs: MINUTE }
/** POST /permissions/{request_id}/decline. */
export const DECLINE_RATE: RateLimit = { max: 30, windowMs: MINUTE }
/** POST /permissions/{request_id}/knock. */
export const KNOCK_RATE: RateLimit = { max: 30, windowMs: MINUTE }
/** PUT and DELETE /device/knock. */
export const KNOCK_TRUST_RATE: RateLimit = { max: 10, windowMs: MINUTE }
/**
 * No voice says more than this many characters of the facts in a second: a
 * knock that comes sooner was not felt after they were read out.
 */
export const MAX_SPOKEN_CHARS_PER_SECOND = 50
/** POST /problems. */
export const PROBLEM_RATE: RateLimit = { max: 10, windowMs: 10 * MINUTE }
/** PUT /conversations/{voice_id}/files/{file_id}. */
export const FILE_RATE: RateLimit = { max: 60, windowMs: MINUTE }
/** PUT /device. */
export const ANNOUNCE_RATE: RateLimit = { max: 30, windowMs: MINUTE }
export const KEY_HANDOFF_RATE: RateLimit = {
  max: VOICE_KEY_HANDOFFS_PER_HOUR,
  windowMs: HOUR,
}

/** PUT /tuning: once as the app starts. */
export const TUNING_RATE: RateLimit = { max: 30, windowMs: MINUTE }
/** POST /conversations/{voice_id}/measurements. */
export const MEASURE_RATE: RateLimit = { max: 120, windowMs: MINUTE }

/** GET /voice/providers/{id}/voices. */
export const VOICE_LIST_RATE: RateLimit = { max: 20, windowMs: MINUTE }
/** POST /voice/providers: a key typed in the app. */
export const TYPED_KEY_RATE: RateLimit = { max: 10, windowMs: HOUR }

/** The skills the owner may choose for voice calls: each is read whole. */
export const MAX_CALL_SKILLS = 5
/**
 * Whether the session's context was compacted is asked as a turn arrives,
 * unless something read its status this lately; a turn that goes as a
 * message waits at most this long for the answer.
 */
export const COMPACTION_CHECK_EVERY_MS = 15 * SECOND
export const COMPACTION_CHECK_WAIT_MS = 1_500
/** How long each look at a session that refused a message may take. */
export const REFUSED_LOOK_WAIT_MS = 3 * SECOND

/** The name of a permission request on the phone. */
export const MAX_APPROVAL_LABEL_CHARS = 60
/** A server's or tool's name in a request's details. */
export const MAX_APPROVAL_NAME_CHARS = 200
/**
 * A request's facts, said aloud (approval-facts.ts): the whole text, one value
 * in it, a value that says whom, what or how much, and how much of a list.
 */
export const MAX_FACTS_CHARS = 600
export const MAX_FACT_VALUE_CHARS = 80
export const MAX_KEY_FACT_VALUE_CHARS = 160
export const MAX_FACT_ITEMS = 3
/** Requests whose vault PCP remembers, to say when one ends. */
export const MAX_REMEMBERED_REQUESTS = 500
/** Requests PCP remembers it sent a phone, which that phone may decline. */
export const MAX_REMEMBERED_SENT = 500
