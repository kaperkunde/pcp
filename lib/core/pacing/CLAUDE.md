# Pacing

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Pacing](../../../ARCHITECTURE.md#pacing). Related rules:
[lib/core/gate/CLAUDE.md](../gate/CLAUDE.md).

- Pacing (`lib/core/pacing/`) applies only in `upstream.ts callServerTool`
  (the browser by the tab's site, in `browser/call.ts`, as a turn taken on
  the tab's lane and held until the action ends, so actions at a site never
  follow closer than the pause, whatever the callers) and web fetch's
  request path (`fetch/fetch.ts`, `web-fetch.ts runFetch`), so every way in
  is paced: execute_<tier>, run_<tier>, wrappers and flows,
  owner-approved calls, each as a read or a change by its tier; and to
  search's embeddings requests, as a read (`paceEmbeddings`).
  New defaults and bounds go in `pacing/limits.ts`, by class of action;
  nothing names a site or vendor. The owner's overrides are the vault's
  `pacing` setting, never a host setting. An assistant's own pace for a
  browser action is a tab's (`tabs` action `pace`, in memory with the tab,
  never stored) or a wrapper's (its definition's `pace`, narrowed per call
  by `pcp.call`'s `pace` within it); either within the owner's bounds
  (the setting's `assistant`) or as the owner allowed it (a `tab_pace`
  request for that tab alone; the `wrapper_change` page), never below the
  owner's own pace for the site, and never written into the setting. The
  defaults are a person's: 30 to 300 ms between actions in a page, a quarter
  to nine tenths of a second before a page opens, and an assistant may set an
  action pace down to 20 ms unasked. Nothing else holds a browser action
  while it keeps its turn: the sign-ins are saved at most every
  `PROFILE_ACTION_SAVE_INTERVAL_MS` after an action (a save reads the whole
  storage state, seconds on a site with a big IndexedDB; #190), at once only
  for a cleared check, a hand-over's end, the owner's Browser page as it
  opens (`browserOverview`'s `fresh`, never its refreshes, and the page never
  waits for it: `signInsSave`) and the browser's
  close; an action waits for a save at most `PROFILE_ACTION_SAVE_WAIT_MS`
  and the owner's Done or hand-back at most `HANDOVER_SAVE_WAIT_MS`, then
  gives its turn back while the save goes on (#194). An action
  held more than a second (`HELD_NOTE_MS`) starts its answer with one line,
  `Held 4.2 s: waiting for its turn at <site> under <the setting that decided
it> 0.3 s, saving the browser's sign-ins 3.9 s.` (`heldLine`); a new wait
  inside an action adds its `Hold` there. A browser flow's run may take
  `FLOW_RUN_TIMEOUT_MS` (ten minutes).
