# Programs: run_<tier>, and PCP's own tools in them

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Running code](../../../ARCHITECTURE.md#running-code) and
[Web search and PCP's own tools in
programs](../../../ARCHITECTURE.md#web-search-and-pcps-own-tools-in-programs).
Related rules: [lib/core/wrappers/CLAUDE.md](../wrappers/CLAUDE.md).

- run_<tier> (`lib/core/code/`, run_code before #113) runs an assistant's program in QuickJS
  compiled to WebAssembly, a fresh instance per run, never in Node itself
  (not `vm`, not Node's permission model, not Pyodide in Node: none of
  those is a boundary). Each run computes in a worker thread of its own
  (`code/quickjs-worker.cjs`), never in PCP's main thread, where a busy
  program would hold up every other request; the thread is no boundary. The program's only way out is the bridge
  (`code/run.ts`), and the bridge's only way to a tool is the gateway's
  `resolveCall` and `runCodeCall`: the token's own tools at its own levels,
  an "ask" tool stopping the run with the usual permission request, every
  call in the request log, files as handles (read as base64 only when the
  program asks, whole or a part: `pcp.read(handle, { offset, length })`).
  Listing (`pcp.tools`) shows what `list_tools` would. No credential, network, file
  or timer ever reaches the program, and nothing but strings crosses into
  it (a wrapper's program gets its arguments the same way, as text). Waits
  (`pcp.sleep`, `pcp.withTimeout`) happen only in PCP's bridge, as timers
  of the bridge's that the program holds no handle to, capped in
  `code/limits.ts` and counted against the run's wall clock. Its
  memory is capped by the `WebAssembly.Memory` maximum (QuickJS's
  own limit counts nothing in these builds). The sandbox container
  (`code/sandbox.ts`, `sandbox/`, `docker-compose.sandbox.yaml`) is a second
  executor behind the same bridge: PCP only listens on its socket, and only
  when `PCP_SANDBOX_SOCKET` is set; it never touches the Docker socket. The
  container keeps no network, a read-only root and no capabilities but
  SETUID/SETGID, programs run as their own user out of reach of PCP's
  socket, and everything of theirs is killed and removed after each run
  (`scripts/sandbox.test.ts` pins the compose file). New limits go in
  `code/limits.ts`, and a new bridge operation gets a test.
- A yes to a run (`requires`) is for one run; it is given back only when that
  run certainly did nothing (`RunCoverage.unused`, `calls/guard.ts
didNothing`), until the time it always had. What is not known to have done
  nothing uses it up: a new kind of error or server counts as unknown.
- PCP's own tools in programs (#164, `lib/core/program-tools.ts`): a
  wrapper's program and a `run_<tier>` program call PCP's own tools only from
  that one list (data tools, never an admin or owner tool) and only those the
  token can call itself (`tokenHasOwnTool`: web_search with 'Search the web'
  on, web_fetch with 'Read web pages' on, the rest always; no setting of
  their own), through
  `gateway.ts ownProgramCall` (the validator, the tier gate, the duplicate
  guard, the request log), as `pcp.call("pcp", tool)` or `pcp/<tool>` in a
  wrapper's `calls` (`serverId` `pcp`). A tool added to the list gets its tier
  in it (`gateway-tools.test.ts` checks it against the tool). The token's
  `builtin_tools` holds only `web_search` (the Search the web switch, under
  Can also; the only one that lets a token reach no server); any other name
  in it is ignored and dropped on the next save. The token's page lists the
  list read-only, can or can't call, from `own-tool-reach.ts`.
