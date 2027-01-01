/**
 * Bounds on a service: what its definition may hold, and how long and how
 * much PCP waits for and reads from the engine on the SSH server.
 */

/** Ports a service may publish. */
export const MAX_SERVICE_PORTS = 8
/** Environment variables a definition may name. */
export const MAX_SERVICE_ENV = 64
/** Named volumes a service may mount. */
export const MAX_SERVICE_VOLUMES = 8
/** Folders of its SSH server a service may be given (services/folders.ts). */
export const MAX_SERVICE_FOLDERS = 8
/** Arguments after the image, and the length of each. */
export const MAX_SERVICE_ARGS = 32
export const MAX_SERVICE_ARG_CHARS = 1000
/** An image reference, as Docker allows it (255 for the name, plus tag or digest). */
export const MAX_IMAGE_CHARS = 400
/** An environment variable's description, and a fixed value in a definition. */
export const MAX_ENV_DESCRIPTION_CHARS = 300
export const MAX_ENV_VALUE_CHARS = 4000
/** A path in the container, or on the service's HTTP side. */
export const MAX_PATH_CHARS = 400
/** A definition as JSON. */
export const MAX_SERVICE_DEFINITION_BYTES = 64 * 1024
/** Build arguments a definition built from a repository may name. */
export const MAX_BUILD_ARGS = 32
/** One environment variable's value, from a secret. */
export const MAX_ENV_SECRET_BYTES = 32 * 1024

/** Reading the engine's version, inspecting, starting, stopping. */
export const ENGINE_COMMAND_TIMEOUT_MS = 60_000
/** Pulling an image. */
export const ENGINE_PULL_TIMEOUT_MS = 10 * 60_000
/** Building one from a repository: the download, the build and its checks. */
export const BUILD_TIMEOUT_MS = 30 * 60_000
/** The repository's tarball at the commit, as GitHub serves it. */
export const MAX_BUILD_SOURCE_BYTES = 256 * 1024 * 1024
/** The image a build makes; a larger one is removed again. */
export const MAX_BUILT_IMAGE_BYTES = 8 * 1024 * 1024 * 1024
/** The build's last lines PCP keeps for an error. */
export const BUILD_LOG_TAIL_BYTES = 3000
/** What PCP reads back from one engine command. */
export const ENGINE_OUTPUT_BYTES = 256 * 1024
/** How long `stop` gives the container before the engine kills it. */
export const STOP_GRACE_SECONDS = 30

/** Log lines an assistant or the owner may ask for at once. */
export const MAX_LOG_LINES = 500
export const DEFAULT_LOG_LINES = 100
/** How far back `logs` may look, in minutes (a week). */
export const MAX_LOG_SINCE_MINUTES = 7 * 24 * 60
/** What PCP keeps of the logs it reads. */
export const MAX_LOG_BYTES = 128 * 1024

/** How long a launch, update or restart waits for the service to be healthy. */
export const HEALTH_WAIT_MS = 90_000
/** Between two health checks while waiting. */
export const HEALTH_INTERVAL_MS = 1_500
/** One health check. */
export const HEALTH_REQUEST_TIMEOUT_MS = 5_000
/**
 * An update that starts the new container beside the old one (beside.ts):
 * how long one with no health check and nothing to read must stay up to
 * count as working.
 */
export const BESIDE_STEADY_MS = 5_000
/** How long what is under way on the old container may take to finish. */
export const BESIDE_DRAIN_MS = 60_000
/** With nothing open to it for this long, nothing is under way. */
export const BESIDE_QUIET_MS = 1_000
/** How long the old one, with nothing under way, gets to stop by itself. */
export const BESIDE_STOP_GRACE_SECONDS = 10
/** What PCP reads of a health check's answer before it lets go of it. */
export const HEALTH_BODY_BYTES = 64 * 1024
/**
 * How long a call to what a stopped service serves waits for it to start
 * and be healthy before it gives up (services.ts startOnDemand).
 */
export const START_ON_DEMAND_WAIT_MS = 45_000
/** The reconcile pass looks at a vault's services at most this often. */
export const SERVICE_RECONCILE_INTERVAL_MS = 10 * 60_000
/** And stops starting more once this long has gone. */
export const SERVICE_RECONCILE_BUDGET_MS = 2 * 60_000

/** A new image is looked for, for automatic updates, at most this often. */
export const SERVICE_UPDATE_CHECK_INTERVAL_MS = 15 * 60_000
/** An assistant has one service looked at at once (`update`) this often. */
export const SERVICE_UPDATE_NOW_INTERVAL_MS = 60_000
/** And no further service is looked at once this long has gone. */
export const SERVICE_UPDATE_CHECK_BUDGET_MS = 5 * 60_000
/** Checking an image's provenance, cosign's own image pulled first. */
export const PROVENANCE_TIMEOUT_MS = 5 * 60_000
/** Updates of a service PCP remembers, the newest. */
export const MAX_UPDATE_HISTORY = 20
/** A reason kept with one. */
export const MAX_UPDATE_REASON_CHARS = 600

/** A file's name in a service's files folder, and each folder or name in it. */
export const MAX_FILE_NAME_CHARS = 200
export const MAX_FILE_NAME_PART_CHARS = 100
/** Copying one file into or out of a container (put_file, get_file). */
export const FILE_COPY_TIMEOUT_MS = 5 * 60_000
/** What PCP reads of a name's tar stream to see whether it is there, and what it is. */
export const FILE_PROBE_BYTES = 8 * 1024
/**
 * The tar stream's own bytes around a file get_file reads (its headers,
 * padding and end): the most read back is the largest file plus these.
 */
export const FILE_TAR_OVERHEAD_BYTES = 64 * 1024

/** A value PCP makes for a `generated` variable: its length by default and bounds. */
export const GENERATED_VALUE_LENGTH = 40
export const MIN_GENERATED_VALUE_LENGTH = 16
export const MAX_GENERATED_VALUE_LENGTH = 128

/** The longest sign-in address a service's start tool may hand the owner. */
export const MAX_SIGNIN_URL_CHARS = 4000
/** The longest code the owner pastes on a service's sign-in page. */
export const MAX_SIGNIN_CODE_CHARS = 2000
/** The most of a start tool's own instructions shown on the sign-in page. */
export const MAX_SIGNIN_INSTRUCTIONS_CHARS = 500
/** How long one sign-in call (status, start, finish) may take, at most. */
export const SIGNIN_CALL_TIMEOUT_MS = 60_000
/** How often check_server reads a service's sign-in while the owner is on it. */
export const SIGNIN_POLL_MS = 3_000
/** The furthest ahead a sign-in's end is believed; past it, it is unknown. */
export const MAX_SIGNIN_EXPIRY_MS = 24 * 60 * 60_000

/** PCP's own MCP address, as a service is handed it (pcp-access.ts). */
export const MAX_PCP_ADDRESS_CHARS = 500

/**
 * Requests from outside a service's public address passes on at once
 * (publication.ts), and those of every service together. Each takes a
 * channel of the SSH connection PCP's own calls share
 * (SSH_EXIT_MAX_CHANNELS), so they never have all of them. A stream that
 * stays open counts.
 */
export const MAX_PUBLIC_REQUESTS_PER_SERVICE = 32
export const MAX_PUBLIC_REQUESTS = 64
/** How often a request under way is checked to still be allowed. */
export const PUBLIC_RECHECK_MS = 15_000
/** What a client is told to wait while the service is not there. */
export const PUBLIC_RETRY_SECONDS = 30
