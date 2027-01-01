# The owner's AI agent

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [The owner's AI
agent](../../../ARCHITECTURE.md#the-owners-ai-agent). Related rules:
[docs/rules/token-groups.md](../../../docs/rules/token-groups.md).

- The owner's AI agent (`lib/core/agent/`, #237, Settings → AI agent) is a
  model of the owner's through any OpenAI-compatible chat-completions API
  (presets in `agent/config.ts`; never a vendor's sign-in: Anthropic's takes
  a Console API key, never a subscription's `claude setup-token`), kept as
  the vault's sealed `aiAgent` setting. Its key is a text secret read only
  in `upstream.ts aiAgentProvider`, sent as a bearer header to that address
  (a preset's public addresses, a custom one never PCP's own); its failures
  are PCP's own words (`AgentError`), never the provider's text. It reviews
  every waiting permission request (`agent/review.ts`): the request's text
  as untrusted data inside tags named with a random value per review
  (`newFences`, `fenced`, which spells out any tag-like text inside first),
  masked with `maskKeptText`, at most `maxSteps` turns and `timeoutMs`,
  never a forced `tool_choice` or a temperature; at most
  `AGENT_REVIEWS_PER_TOKEN_HOUR` reviews of a token's requests an hour and
  `AGENT_REVIEWS_AT_ONCE` of a vault at once, one past either kept as failed
  (`limit`, `attempts` 0) for the owner to decide; its review sealed in
  `permission_review` (`permission_review:<request id>`, with the request's
  `args_hash` as its revision, stale once that moves), shown on the
  request's page only, never to an assistant. It runs only through
  `after()`/`afterAnswer` from `/mcp` and the owner's pages
  (`agent/trigger.ts`), never a timer. Its tools are the Read tools the
  owner ticked (and `web_search`), only those the asking token reaches and
  is not blocked from, groups included (`agent/tools.ts tokenReach`), each
  checked Read and in reach again at its call, no handles or placeholders,
  logged as `ai_agent` lines. It sees the list of what it could be given
  (`agent/catalogue.ts`, the token's reach only) and asks for more only
  through `pcp_request_tools` (#251), which grants nothing: the request's
  page offers the ask unticked and only the owner's save there
  (`agent/grant.ts`) adds a tool, then it reviews again; a review that
  asked never approves, nor one of a request longer than it reads
  (`requestCut`). The owner's instructions per tool (#252,
  `agent/tool-rules.ts`, sealed under `agent_tool_rule:<id>`, written only
  from the owner's pages) go into every review of the tool's calls as the
  owner's, outside the fences; instructions a review suggests
  (`submit_review`'s `instructions`, a call's only) are shown on the
  request's page to edit and are saved, with Agent approves for the token
  if the owner presses that (`agent/request-rule.ts`), only by their save.
  The same rule turns the agent's reviews of a tool off (#254, `review`
  false): `runReview`, the catch-up and `agentCovers` all leave such a
  call alone, so a review under way approves nothing once it is off. Off
  is one press of the owner's on the request's page, there while a review
  runs, which a review may suggest (`stop_reviewing`, shown, never
  applied); on is only the owner's press, or their save of a
  `propose_tool_access` that names `auto_review` or `instructions` (shown
  whole and editable, written only over the rule it was proposed against,
  `was`).
  A review that recommends approving may suggest always allowing the tool
  (`always_allow`, a call's only, kept as `suggestAlways`): a line on the
  request's page that names the owner's own Always allow answer, never a
  way of its own to write the level. PCP, not the model, says where it may
  show (`request-rule.ts` `alwaysOffered`: never a Destructive tool, nor
  one whose answer is for a group or a folder), and not from a review that
  was cut short, read only a part or asked for tools.
  A review the agent cannot decide ends at once (#263, `defer_to_owner`,
  offered every turn, winning over anything else in its turn), as does one
  whose answer is unreadable after one reminder or that ran out of turns:
  stored as `needs_you` with `deferred`, never an approval, its reason on
  the request's page; approve is the word itself, never a loose reading.
  Its numbers (`stats`, never its words) are kept and logged.
  A review whose request no longer waits stops (`agent/stop.ts stopReview`,
  called by whatever ends a request, once its write is done; the review
  reads the request again before each turn and tool call), kept as
  `stopped`, never as failed. A new way a request ends calls it.
  "Agent approves" (`agent` in `TOOL_LEVELS`)
  is a level for tool calls only, an ask everywhere but
  `approveByAgent` (`permissions.ts`): a call the agent recommends approving is claimed (`via`
  "agent") and run as allow-once runs it but never as an approved run (a
  wrapper's inner asks stop it, the duplicate guard watches its calls),
  unless `permission-cover.ts agentCovers` says no (a `restoreKept` call,
  one a group asked about or of a grouped tool, one naming a kept result, a
  server off or not connected, a tool no longer at Agent approves), the
  agent no longer reviews requests, the token is revoked, the request
  moved, the review was cut short, or the token's
  `AGENT_APPROVALS_PER_TOKEN` an hour (counted from the requests answered
  `via` "agent", the claim given back past it) is spent. It writes no level
  and settles nothing else; proposals only get a recommendation. Limits go
  in `agent/limits.ts`, and a new way the agent acts gets a test against
  `agent/fake-llm.ts` (`agent/review.test.ts`).
