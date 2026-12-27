/**
 * Bounds on the owner's AI agent (lib/core/agent/, #237). The provider is
 * the owner's choice and may be slow, down, far away or talkative, and a
 * review runs inside a request PCP already answered (after()): everything
 * it waits for, sends and reads is bounded here.
 */

const SECOND = 1_000
const MINUTE = 60 * SECOND

/** Steps of one review: model turns, each with the tool calls it asked for. */
export const AGENT_DEFAULT_STEPS = 6
export const AGENT_MIN_STEPS = 1
export const AGENT_MAX_STEPS = 12

/**
 * The longest one review may take, all its turns and tool calls together
 * (one deadline for the whole review, not per turn). A slow reasoning model
 * may think for half a minute or more on each of several turns, so the
 * default allows six of those; the owner sets it up to the maximum.
 */
export const AGENT_DEFAULT_TIMEOUT_MS = 300 * SECOND
export const AGENT_MIN_TIMEOUT_MS = 10 * SECOND
export const AGENT_MAX_TIMEOUT_MS = 900 * SECOND

/**
 * The default before it was raised: settings saved with the form's first
 * value hold exactly this, never a choice, and read as the current default.
 */
export const AGENT_LEGACY_DEFAULT_TIMEOUT_MS = 60 * SECOND

/**
 * How long a review that is still marked running counts as under way past
 * its own time: one older than its time and this is a crash's, and the
 * next look at the request takes it over.
 */
export const AGENT_STALE_MARGIN_MS = 30 * SECOND

/** Tries at one version of a request before PCP stops starting reviews of it. */
export const AGENT_MAX_ATTEMPTS = 2

/** The test on the agent's page waits this long for its one answer. */
export const AGENT_TEST_TIMEOUT_MS = 20 * SECOND

/** The largest request body PCP sends the provider. */
export const AGENT_MAX_REQUEST_BYTES = 400 * 1024

/** The largest answer read from the provider. */
export const AGENT_MAX_RESPONSE_BYTES = 1024 * 1024

/** Characters of the request's text the agent reads; past it, it only advises. */
export const AGENT_MAX_REQUEST_TEXT_CHARS = 60_000

/** Characters of one tool answer the agent reads. */
export const AGENT_MAX_TOOL_ANSWER_CHARS = 12_000

/** Tool calls the model may ask for in one turn; the rest are refused. */
export const AGENT_MAX_CALLS_PER_STEP = 4

/**
 * What the agent reads of the tools it could be given (#251): lines of one
 * list, characters of one tool's description, and the tools it may ask
 * the owner for in one review, each with a reason of at most this long.
 */
export const AGENT_MAX_CATALOGUE_LINES = 40
export const AGENT_MAX_DESCRIPTION_CHARS = 4_000
export const AGENT_MAX_TOOL_ASKS = 5
export const AGENT_MAX_ASK_REASON_CHARS = 300

/** Tools the owner may pick for the agent. */
export const AGENT_MAX_TOOLS = 100

/**
 * The owner's instructions to the agent for one tool (#252): characters of
 * one tool's, and tools with instructions in one vault. A review may
 * suggest some, at most this long, for the owner to edit and save.
 */
export const AGENT_MAX_INSTRUCTIONS_CHARS = 1_500
export const AGENT_MAX_TOOL_RULES = 500

/** What a review may say, as the owner reads it. */
export const AGENT_MAX_SUMMARY_CHARS = 1_200
export const AGENT_MAX_REASONS = 8
export const AGENT_MAX_REASON_CHARS = 400

/**
 * The model's output, per turn. A reasoning model counts its thinking in
 * it: at 2,000 a slow one could spend it all before its review and send
 * one cut off mid-word, which PCP could not read (#263).
 */
export const AGENT_MAX_OUTPUT_TOKENS = 8_000

/** The address and the model as the owner may type them. */
export const AGENT_MAX_URL_CHARS = 500
export const AGENT_MAX_MODEL_CHARS = 200

/**
 * Calls one token may have the agent approve in an hour, counted from the
 * requests it answered (via "agent"): past it, the owner is asked as with
 * Ask until the hour is over.
 */
export const AGENT_APPROVALS_PER_TOKEN = 30
export const AGENT_APPROVALS_WINDOW_MS = 60 * MINUTE

/**
 * Reviews of one token's requests that may start in an hour (counted from
 * the reviews' rows), and reviews of one vault at once in this process:
 * past either, a review is not started and the owner decides as with Ask.
 * An assistant cannot spend the owner's credit by asking without end.
 */
export const AGENT_REVIEWS_PER_TOKEN_HOUR = 60
export const AGENT_REVIEWS_WINDOW_MS = 60 * MINUTE
export const AGENT_REVIEWS_AT_ONCE = 2

/**
 * Requests a look from the owner's pages or /mcp starts reviews for at
 * most, and how often per vault (in memory): a review that did not run
 * when its request was made (no request scope open, PCP restarted).
 */
export const AGENT_CATCH_UP_BATCH = 3
export const AGENT_CATCH_UP_EVERY_MS = 30 * SECOND

/**
 * How long a call at Agent approves waits for its review inside the
 * request that made it, before it answers with the owner's link as Ask
 * does. Under what an assistant's app waits for a tool's answer.
 */
export const AGENT_INLINE_WAIT_MS = 25 * SECOND
