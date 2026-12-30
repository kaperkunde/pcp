# The call gate

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [The call gate: limits, cool-downs, slowdowns and
timeouts](../../../ARCHITECTURE.md#the-call-gate-limits-cool-downs-slowdowns-and-timeouts).
Related rules: [lib/core/pacing/CLAUDE.md](../pacing/CLAUDE.md).

- The call gate (`lib/core/gate/`) is PCP's layer over
  `@kaperkunde/backoff` (kaperkunde/backoff: p-queue's turns and calls a
  minute, cockatiel's circuit breaker as the cool-down, its own slowdown,
  spacing, holds, byte budgets and counters, one `Place` per server or site
  in `gate/places.ts`); a new mechanism goes there, PCP's rules (classes,
  the owner's limits, what a signal is, the words) stay here. It applies
  where pacing does and only
  there (`upstream.ts callServerTool` for every server kind but the
  browser and a wrapper, the browser per site in `browser/call.ts`, web
  fetch per site in `web-fetch.ts runFetch`), so every way in meets it: a
  server cooling down (it refused a call as too many or too fast: 429, a
  503 with Retry-After, or its protocol's own refusal, each
  `pcpThrottle: {reason, retryAfterMs?}` on an error or answer,
  `lib/core/throttle-signal.ts` the one module) is refused at once, then
  one call probes it while the others are refused, and it goes slower
  after; a server that answers but asks PCP to go slower
  (`slow` on the signal: an IMAP answer marked `[THROTTLED]`) or answers
  far slower than usual (a run of one tool's answers, or of calls past
  their time limit, as `SLOW_DETECTION` says per class) is never refused
  for it: its calls go one at a time, further apart and with a longer time
  limit (`slowedLimits`), easing off as answers come back clean. Where the
  owner set no time limit for a server, each tool's is learned from its
  answers (RFC 6298, `learnTimeout`): only raised, at most
  `LEARNED_TIMEOUT_FACTOR` times its class's, and handed to the kind in
  whole minutes (not while it goes slower). A spent
  rate limit holds the next call until its reset, then bytes a day, pacing (the server's pause and
  calls a minute as a floor, one spacing), calls at once, and the time
  limit, past which the answer is a `timeout` tool error naming the server
  and the limit; a limit the owner set reaches each kind's own requests. Every refusal is `paced` with `retryAfterMs` in
  `_meta["gg.pcp/error"]`. Defaults are per class of place in
  `gate/limits.ts`, never a vendor; a server's own limits are sealed in
  `mcp_server.limits` (`mcp_server:<id>:limits`), the instance's own, set by
  the owner on its page within the machine's bounds (`GATE_BOUNDS`). An
  assistant only proposes them (`register_server`'s `limits`, stored on the
  request and editable beside the approval; `propose_server_limits`, a
  `limits_change` with its note, written over the limits shown, `basis`)
  and reads them on demand (`get_server_limits`); limits, cool-downs and
  slowdowns never go in search, tool descriptions or the instructions. Its state and
  counters are in memory, never stored. Add a test for each new field or
  signal (`gate/gate.test.ts`, `gate/entry-points.test.ts`).
