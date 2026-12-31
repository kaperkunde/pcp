/**
 * Bounds on what run_code makes PCP do. The program comes from an assistant
 * and runs on the owner's machine, and whatever its calls bring back comes
 * from the owner's servers: nothing about one run may cost more than these.
 *
 * Those that follow the machine and the owner's settings are in
 * lib/core/resources/ (`resourceLimits()`): a program's memory, how many run
 * at once, the most of one answer, read or call's arguments a program
 * handles and returns (the largest file as base64), and the size of a
 * message to and from the sandbox's runner.
 */

/** The program's text. */
export const MAX_CODE_CHARS = 100_000
/**
 * One run from start to end, the tool calls it waits on included. Under
 * what Claude's apps wait for a tool, so the run ends with an answer rather
 * than the call timing out.
 */
export const RUN_TIMEOUT_MS = 3 * 60_000
/**
 * How long run_code holds its call before it answers: under the minute after
 * which Claude Code gives up on a tool call. A program not done by then goes
 * on (within RUN_TIMEOUT_MS) and the answer says so, with its run id for
 * check_run; check_run holds its call as long, waiting for the end.
 */
export const RUN_ANSWER_MS = 45_000
/**
 * How often a call that holds a run open sends a progress notification,
 * when the client asked for them (a progressToken).
 */
export const RUN_PROGRESS_MS = 15_000
/**
 * How long after a run ended the same program from the same token is
 * answered with that run instead of being started again (rerun: true
 * starts it all the same). A run still going is always answered so.
 */
export const DUPLICATE_RUN_MS = 5 * 60_000
/**
 * How long PCP remembers a run, for check_run: as long as its outcome is
 * kept (lib/core/tool-results.ts). Only in memory; a restart forgets them.
 */
export const REMEMBERED_RUN_MS = 24 * 60 * 60_000
/** Runs remembered at most, the oldest ended ones forgotten first. */
export const MAX_REMEMBERED_RUNS = 2_000
/**
 * The longest one pcp.sleep waits. Every wait is PCP's, in the bridge
 * (run.ts), and counts against RUN_TIMEOUT_MS: a sleep longer than what is
 * left of the run is refused rather than cut off by the run's end.
 */
export const MAX_SLEEP_MS = 60_000
/**
 * Waits one run may start: pcp.sleep's and pcp.withTimeout's together, so a
 * polling loop has room without a program that waits for nothing.
 */
export const MAX_WAITS_PER_RUN = 200
/** Time the program itself spends computing, waiting on calls not counted. */
export const RUN_CPU_MS = 15_000
/**
 * How long a program that was stopped has to end by itself (the engine asks
 * between its steps) before its thread is ended for it.
 */
export const PROGRAM_STOP_GRACE_MS = 1_000
/** How deep the program's own calls may nest. */
export const RUN_STACK_BYTES = 1024 * 1024
/** Tool calls one run may make. */
export const MAX_CALLS_PER_RUN = 100
/**
 * Entries one run's declaration (run_<tier>'s `requires`, code/declared.ts)
 * names at most: few enough that the owner's page shows each in full.
 */
export const MAX_DECLARED_ENTRIES = 20
/**
 * Calls one declaration names at most, every entry's `times` together: the
 * most one approval of a run lets through without asking again.
 */
export const MAX_DECLARED_CALLS = 50
/**
 * One entry's fixed arguments as JSON, in characters: short enough for the
 * owner to read whole on the request's page.
 */
export const MAX_DECLARED_ARGS_CHARS = 2_000
/**
 * How long the owner's yes to a declaration waits for the run it is for:
 * the same program with the same declaration, sent again through the same
 * entry by the same token. The first such run uses it, and none after,
 * unless that run certainly did nothing (permissions.ts keepApprovedRun).
 */
export const RUN_APPROVAL_MS = 30 * 60_000
/** Tool calls of one run under way at the same time; the rest wait. */
export const MAX_PARALLEL_CALLS = 5
/** Values one run may keep as results (pcp.keep). */
export const MAX_KEEPS_PER_RUN = 50
/** Kept results one run may read (pcp.read). */
export const MAX_READS_PER_RUN = 50
/**
 * Images and videos one run may work on (pcp.image.compress,
 * pcp.video.frames; code/media.ts). Each also counts as a keep, and each
 * frame a video gives is one.
 */
export const MAX_MEDIA_PER_RUN = 20
/**
 * Requests one run may send PCP, of every kind together, listings and
 * unknown ones included: a wait of pcp.withTimeout's is two (its timer and
 * the cancel). The bridge (run.ts) counts them, whatever runs the program.
 */
export const MAX_REQUESTS_PER_RUN =
  MAX_CALLS_PER_RUN +
  MAX_KEEPS_PER_RUN +
  MAX_READS_PER_RUN +
  MAX_MEDIA_PER_RUN +
  2 * MAX_WAITS_PER_RUN
/** What a program is told about a request past them. */
export const TOO_MANY_REQUESTS = `A run may ask PCP for at most ${MAX_REQUESTS_PER_RUN} things (calls, reads, keeps, images, videos and waits together).`
/**
 * Pixels of an image PCP decodes: about 200 MB as it is worked on, in PCP's
 * own process. One image is worked on at a time, whichever run asks.
 */
export const MAX_IMAGE_PIXELS = 50_000_000
/** The longest side of an image asked for, or of a crop, in pixels. */
export const MAX_IMAGE_SIDE = 16_384
/** How long one image may take to decode, change and encode. */
export const IMAGE_TIMEOUT_S = 30
/** JPEG and WebP quality when the program names none: small, still legible. */
export const DEFAULT_IMAGE_QUALITY = 75
/** Frames one pcp.video.frames takes at most (sandbox/pcp.py says so too). */
export const MAX_VIDEO_FRAMES = 30
/** Frames taken when the program names no times. */
export const DEFAULT_VIDEO_FRAMES = 5
/** A frame's width when the program names none, in pixels. */
export const DEFAULT_FRAME_WIDTH = 1280
/**
 * The longest side of a picture view_image shows (view-image.ts), in
 * pixels, unless max_width asks for less: what vision models take in
 * without scaling it down themselves. It is made smaller still when it does
 * not fit in an answer (browser/screenshot.ts INLINE_IMAGE_BYTES).
 */
export const VIEW_IMAGE_SIDE = 1568
/** Random bytes one crypto.getRandomValues fills, as the web allows. */
export const MAX_RANDOM_BYTES = 65_536
/** What the program prints, in characters; the rest is dropped and counted. */
export const MAX_OUTPUT_CHARS = 1_000_000
/**
 * A step's name (pcp.step, a wrapper's or run_code's), in characters: a
 * longer one is cut, in the trace and in the error that names it.
 */
export const MAX_STEP_NAME_CHARS = 100
/** An error's message and stack, as the assistant reads it. */
export const MAX_ERROR_CHARS = 4_000

/**
 * How long PCP waits for the runner to say a run it was told to stop has
 * ended, before giving up on it.
 */
export const SANDBOX_STOP_GRACE_MS = 10_000
