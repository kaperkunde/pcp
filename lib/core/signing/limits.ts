/**
 * Bounds on a signed request's recipe and on what its token step may make
 * PCP do (lib/core/signing/). A recipe is untrusted input: an assistant
 * proposes one through register_server and a linked repository's document
 * carries one, so nothing in it may cost more than these.
 */

/** The whole signing configuration, as JSON. */
export const MAX_SIGNING_CHARS = 16_000
/** Parts of the string to sign. */
export const MAX_RECIPE_PARTS = 32
/** Headers a recipe places. */
export const MAX_RECIPE_HEADERS = 12
/** Parts one header's value is made of. */
export const MAX_HEADER_VALUE_PARTS = 8
/** A literal part, a separator or a prefix. */
export const MAX_LITERAL_CHARS = 256
/** A header's name. */
export const MAX_HEADER_NAME_CHARS = 100
/** A nonce's length, in characters. */
export const MIN_NONCE_LENGTH = 8
export const MAX_NONCE_LENGTH = 64
/** The token call's body, sent as it is. */
export const MAX_TOKEN_BODY_CHARS = 4096
/** The token call's query parameters and fixed headers. */
export const MAX_TOKEN_QUERY = 10
export const MAX_TOKEN_HEADERS = 8
/** The token call's path. */
export const MAX_TOKEN_PATH_CHARS = 512
/** A path into a JSON answer ("data.access_token"): segments, and each one. */
export const MAX_JSON_PATH_SEGMENTS = 8
export const MAX_JSON_PATH_SEGMENT_CHARS = 64
/** The API's own result codes a recipe names, and each one's length. */
export const MAX_ANSWER_CODES = 50
export const MAX_ANSWER_CODE_CHARS = 32
/** HTTP statuses that mean "sign in again". */
export const MAX_RENEW_STATUSES = 10
/** A token's lifetime, when the answer says none, and its bounds. */
export const DEFAULT_TOKEN_LIFETIME_S = 3600
export const MIN_TOKEN_LIFETIME_S = 30
export const MAX_TOKEN_LIFETIME_S = 30 * 24 * 60 * 60
/** How long before it runs out a token is asked for again. */
export const DEFAULT_REFRESH_EARLY_S = 300
export const MAX_REFRESH_EARLY_S = 3600
/** A token as an API hands it out: printable ASCII, no spaces inside. */
export const MIN_TOKEN_CHARS = 8
export const MAX_TOKEN_CHARS = 8192
/** Tokens kept in memory at once, across every endpoint; the oldest goes. */
export const MAX_CACHED_TOKENS = 500
/** An AWS region or service name. */
export const MAX_AWS_NAME_CHARS = 32
/** A JWT's lifetime and how far back it may be dated, in seconds. */
export const MIN_JWT_LIFETIME_S = 60
export const MAX_JWT_LIFETIME_S = 24 * 60 * 60
export const MAX_JWT_BACKDATE_S = 600
/** A JWT's key id, issuer, subject, audience or scope. */
export const MAX_JWT_VALUE_CHARS = 1000
/** The answer of a token address a JWT is exchanged at. */
export const MAX_JWT_ANSWER_BYTES = 64 * 1024
/** How long before its end a token made with a JWT is replaced. */
export const JWT_RENEW_EARLY_MS = 60_000
/** An OAuth 1.0a realm. */
export const MAX_REALM_CHARS = 200
