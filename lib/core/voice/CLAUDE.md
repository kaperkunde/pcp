# Voice

Read with the root [CLAUDE.md](../../../CLAUDE.md). How it works:
ARCHITECTURE.md, [Voice](../../../ARCHITECTURE.md#voice). Related rules:
[docs/rules/secrets.md](../../../docs/rules/secrets.md).

- Voice (`lib/core/voice/`, the iOS app): a token made by a sign-in that
  asked for the `voice` scope is the owner's phone (`api_token.voice_device`,
  set once on the consent page, never by a tool or a later edit) and is not
  an assistant's: `/mcp` refuses it, and it works only on `/api/voice/v1/`
  (`lib/server/voice-route.ts`, the one wrapper). "Share voice keys with
  this phone" (`voice_keys`) is the owner's alone: ticked to start only for
  the app's own return address (`voice/app-identity.ts`), written only by
  their confirmed approval of the sign-in or the token page's switch behind
  `confirmOwner`. The one secret value PCP hands out is the key of a
  provider in the vault's `voice` setting, to such a token while the box is
  ticked, from `upstream.ts voiceKeyForDevice` alone, over
  `POST /api/voice/v1/voice/providers/<id>/key`: never through an MCP tool,
  never a secret the setting does not use, never a managed kind, with a
  request-log line that names the secret and never holds the value, at most
  `VOICE_KEY_HANDOFFS_PER_HOUR`. A key typed in the app is stored as a new
  text secret scoped to the voice setting (`handoff.ts storeTypedKey`; never
  over a name PCP holds), and an address typed there is one PCP never
  requests itself: of the direct providers it asks only ElevenLabs, for its
  voices, and Orq, for its models as Settings → Voice opens, at the address
  `voice/providers.ts` names (`voiceProviderHeader`); an assistant's
  `list_voices` asks the same lists, no more often than `VOICE_LIST_RATE`. An API endpoint of the
  owner's at Orq's router (`orqOrigin`) has Orq's models and voices too, asked
  with its own secret at its own origin (`orqEndpointHeader`). Orq's catalog is
  read without a key, both its lists as untrusted text, bounded and in memory
  for a minute (`voice/orq-models.ts`).
  PCP never chooses a voice: with none set by the owner it says so and the app
  chooses, but for an app without `picks_voice=1` (`setup.ts voiceAppOf`).
  A provider's address is never changed afterwards, and an API endpoint of
  the owner's becomes one only by their press on Settings → Voice (the use
  is the grant), for the address and key it had then: `voice/target.ts`,
  which says what each provider comes to now, asks for the press again once
  either moved. The setting is the owner's alone (`OWNER_ONLY_SETTINGS`), but
  for a provider's model and voice: `change_voice`, a tool at the owner's
  levels of the vault's server of kind `voice` (`voice/settings-server.ts`),
  sets those two through `config.ts chooseVoice` and never takes a provider,
  address, key or phone; and
  each provider's key a use of its secret (`SETTING_USES.voice`). A
  self-hosted voice is reached only through the SSH connection
  (`upstream.ts voiceService`, as `searchService`) and re-framed by
  `voice/speech-relay.ts`, bounded and kept nowhere. `speak`, `ask` and
  `listen` are PCP's own tools behind execute; the `voice_id` the phone made
  is the credential within its vault, pinned to the first token that uses
  it, and only the phone that opened it streams it. What the phone sends as
  the owner's words is framed as recognised speech from their phone (in the
  session's first message; a turn's own message is `[voice N]` and the words,
  and `needsFull` in `voice/channel.ts` says when it repeats that) and
  never answers a permission request: the phone gets the link
  (`voice/approvals.ts`) and the owner presses the button on PCP's page. The
  phone itself answers two ways, never from speech, each a route and never a
  tool. A no, by a tap (`voice/decline.ts`): only to a request that phone
  was sent as an `approval` or its own token made, as Not now on the page.
  A yes, by a knock (`voice/knock.ts`): once, as Allow once, never a level,
  and only signed with the key the owner trusts for that phone, the access
  token alone approving nothing. They trust it in a request of the phone's own
  (`knock_trust`, `voice/knock-trust.ts`) that only PCP's page answers; a no is
  remembered, and it ends with the token, on the token's page, and with a
  restore. A knock approves anything, a deletion too, but only what was read
  out in full before it: `voice/knock-rules.ts` refuses a request whose facts
  are cut, left for the page or say a thing only by a code (`plain` in
  `approval-facts.ts`: also a browser action on a ref or a point, and a key or a
  dialog's answer; a wrapper's facts name what its program may call), and one where the owner types, ticks or chooses
  something on the page (`needsPage`: a new part of the page that does goes
  there, with a test). Its `revision` covers all the phone was told, is worked
  out again at the knock, and one that comes sooner than the facts can be said
  is refused. No other route allows a request or writes a level.
  What it may say aloud of one is `voice/approval-details.ts`: PCP's own facts
  from closed lists and the vault's names, never the assistant's words, an
  argument, a site, a secret's name or an `ownerOnly` line; a new request
  kind goes there, with a test, and in `voice/approval-facts.ts`, where what it
  does not say that the page does sets `rest()`. The assistant's own sentence goes beside it as
  `why` (`lib/core/ask-why.ts`), never in the label or `details`, for the app to
  give as the assistant's words.
  A photo or file the owner sends along (`voice/files.ts`,
  `PUT /conversations/<voice_id>/files/<file_id>`) is a kept result with the
  conversation's keyed hash (`voice_call`): the phone's token holds it until the
  first token of that conversation uses its handle (`voice/file-marks.ts
mayTakeVoiceFile`), a turn hands over only the handle, and its name is shown,
  never trusted.
  What a session shows (`speak`'s `show`, and a markdown link in a spoken
  line, of which only the label is said) goes through `voice/show.ts`: https
  only, each link apart with the site it opens, no link left in the text, a
  `show` event and never an `approval`, only to an app that said it can
  (`show`).
  What the session's own app refused (auto mode, `speak`'s `blocked`) only the
  owner clears, in that session and by hand: PCP words the statement
  (`show.ts blockedContent`) and never sends it, nor passes relayed words off as
  typed by them, and it answers no request of PCP's.
  A line the session wrote before it read the owner's newest words is not said
  (`channel.ts holdBack`, `takeBackCrossed`): it goes back with those words, once
  per turn (words that went as a message, or in another answer, only by their
  number: a turn's words reach the session once), and is kept in memory to be said after `KEPT_LINE_AFTER_MS` if
  nothing takes its place, but for one the phone held and would still say
  (`turn-text.ts stillSays`), which only the session says again; a nod holds
  nothing back (`turn-text.ts changesAnswer`), and a new way to speak goes through it, with a test.
  Every bar, weight and wait that decides how a call feels is a value of
  `voice/tuning.ts`, never a constant where it is used: PCP's own are defined in
  `voice/tuning-values.ts` (name, default, range; a channel reads `tunedNow`),
  the phone's are what its app announces (`PUT /tuning`). Only what was set to
  something else than the default is kept, with each change, so a better default
  reaches everyone else; a default is changed by its value alone, never with
  anything taken from a call. What a call may hold, and how long a failing
  service is waited for, stay bounds in `voice/limits.ts`. How turns went is measured
  (`voice/measure.ts`, `voice_turn`) only while the owner has that on
  (`voice_measure_calls`, off to start with), in numbers and closed lists: never a
  word that was said, never out of this PCP, kept as long as the request log,
  gone with its conversation, and not exported. A new thing that decides about a
  waiting line notes it there (`noteLine`), and no call waits for it.
  Words that went to a busy session as a message free it by fixed rules in
  `voice/background.ts` alone: its shell work through `background_work`, its
  calls at PCP by answering early (`calls/early.ts releaseCalls`), only those of
  the token and client conversation it last spoke from. That answer never holds
  the owner's words, and never says for certain that they are for that session.
  A session whose context was compacted (`voice/compaction.ts`, from
  `session_status`'s `last_compaction`; read only where the phone's level
  allows it outright, never failing or long holding a turn) gets the call's
  rules again (`session-task.ts rulesAgain`) and the refs of the owner's
  skills for voice calls (`voice/call-skills.ts`), once per compaction, with
  its next turn message or voice answer (`rules`), never by a message of its
  own and never on ordinary turns. A new rule of a call goes in
  `callRules`, so that both the first message and the reminder have it.
  A call can be at any sessions service the phone reaches (a server with
  `start_session`, `send_message` and `session_status`, never a vendor's name;
  what one can do is read off its tools and their schemas), start a session
  there, join one that is open and switch (`voice/session-providers.ts`,
  `voice/session-join.ts`). Each session it goes to after its first gets a
  voice id of its own (`channel.ts moveCall`), so the one it left can say
  nothing more; that one is never stopped, and its requests stay on the phone.
  An environment is made only by a start, never by a look at whether one can
  start (`sessionReadiness`), only where the service's whole list has none, at
  the phone's level for `create_environment`, and with its network said; a
  service's refusal is told, never worked around (`sessions.ts
makeEnvironment`).
  A message of the owner's or of a join goes through `sessions.ts telling`, which
  says when the session takes none (`takes_no_messages`); the service's refusal
  decides that, never its state alone.
  Nothing said moves along unless the phone asks (`handover`), and a list
  never makes a request to the owner. A session that was only joined is never
  deleted or archived with the conversation: `voice/joined.ts` keeps a keyed
  hash of it, written before the session is told, the one thing of a call that
  is stored for that.
  A line the phone says itself while the session is silent, or at once after
  each turn (`first_line`; it never answers for the session)
  (`channel.ts noteFallback`) is told to the session once, with the next voice
  answer or turn message (`phone_said`), never by a message or a released call
  of its own; `activity` tells the phone the session's status and its tools by
  name only, never an argument.
  A plain chat (`voice/chat.ts`) is a call whose session is PCP itself: it asks
  a model of a gateway the owner set up, by the rules of a voice provider
  (`voice/chat-config.ts`, the vault's `voiceChats` setting: an address never
  changed, an endpoint only by the owner's press, the key a use of its secret),
  but that key is never a phone's: `voiceKeyForDevice` does not know it, and
  `upstream.ts chatGatewayAccess` alone reads it. The model is sent the chat and
  nothing else: no tools in the request, and no memory, skill, file, server or
  name of the vault in its words; a chat never gets a way to call a tool. What
  it writes is untrusted: reasoning and markdown are never said
  (`voice/chat-text.ts`), links and code go through `show.ts`. Each turn ends in
  something said or a `chat_error`, never silence, and an error carries a code,
  never the gateway's words. A chat is the one conversation PCP stores
  (`voice_chat`, sealed, `voice/chat-store.ts`): it goes with its conversation
  (`voice/delete.ts`), with "Delete all chats" and with the vault, and no tool
  reads one. An assistant may change a gateway's default model only
  (`change_chat_model`).
  Channels, inboxes and waiting calls are memory only, bounded in
  `voice/limits.ts`, never stored, logged or exported; the one thing of a
  call that is kept is what any tool call keeps (the arguments of one that
  asks the owner, sealed in its request; the duplicate guard's short
  answer). As PCP stops, both ends of a call are told (`voice/restart.ts`),
  and what would be lost with the process is refused (`refuseWhileStopping`): a
  new held call ends there too, and a new route that takes the owner's words
  asks it. Turns are marked delivered only once a live token's call that
  still has its client takes them; a phone's token that is revoked or
  deleted takes its conversations with it (`channel.ts endTokenChannels`),
  and its stream ends with the sign-in that opened it. Only a phone of
  the owner's deletes a conversation (`voice/delete.ts`, a route and never a
  tool): PCP's own part always goes, the session behind it through the
  sessions service at the phone's levels, and what is left is named; anything
  new PCP keeps of a conversation is deleted there too. What the owner's yes
  ran for the phone is never run again by its retry
  (`permissions.ts answeredCall`), and an identical call made while that
  run is under way waits for it, whoever makes it, never asking again
  (`stillRunning`). A problem the owner reports in the app
  (`voice/problems.ts`, a route and never a tool) goes on by the Support
  setting, its text and log files never stored or logged
  ([support](../support/CLAUDE.md)). A device's tools are
  PCP's fixed catalogue (`voice/device/catalogue.ts`): the phone announces
  which groups it offers and never a name, description or schema; they are
  an ordinary server's tools (kind `device`, levels start at ask, but
  for `get_session_log`, made allowed for all tokens as the phone first has it,
  the owner's alone to change), reach the phone only while its stream is open,
  and are never in a linked repository. A picture of the phone's (`get_photo`)
  is handed on as an image, never as text, and the phone asks the owner for each
  one whatever the level; only such a tool may answer with more than
  `MAX_DEVICE_RESULT_BYTES`. A new route, tool or catalogue
  entry gets a test (`voice/*.test.ts`, against `voice/fake-phone.ts`).
