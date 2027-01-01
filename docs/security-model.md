# How PCP is secured

The short version: everything sensitive is AES-256-GCM ciphertext under a
per-vault data key, and that key is stored only wrapped under keys derived from
credentials the server does not keep — your password (scrypt), a session cookie,
an API token, what an app that signed in holds (its access and refresh tokens),
the recovery key or the Mac app's Touch ID key (HKDF). A request
that presents one of those unwraps the key for its own duration and drops it.
Someone with the disk has ciphertext and hashes.
[ARCHITECTURE.md](../ARCHITECTURE.md) has the full model;
[SECURITY.md](../SECURITY.md) has the threat model and how to report a problem.

Consequences worth knowing:

- Changing the password re-wraps the key; sessions and API tokens keep
  working. Using the recovery key signs every browser out, turns Touch ID off,
  forgets the pinned public address and can revoke every API token.
- A stolen session cannot make an API token or a recovery key: both ask for
  the password again (a token, in the Mac app, takes Touch ID instead). Letting
  an app sign in makes a token, so it asks too, and so does changing PCP's
  public address, which decides where sign-ins and permission links go.
- Losing the password **and** the recovery key loses the data. That is the
  design, not a bug.
- An export is the encrypted vault as it is, under an export password of
  your own on top: reading one takes that password and your PCP password (or
  the recovery key, or a token). Nothing is decrypted to make it.
- The gateway never returns a secret to an assistant, only what the upstream
  server answered. An API's answer is scrubbed of the secret or token first,
  in case it echoes the key back in an error. An API with signed requests
  gets a signature PCP works out from the secret, never the secret; how it
  signs (a recipe or a standard scheme) is data with no code in it, and a
  token PCP fetches for it lives in memory only. A private key you store for
  an API that wants a signed token is used the same way: PCP signs with it,
  neither the key nor the token reaches an assistant, and only the token is
  kept in memory between calls.
- A service you make public can be used by anyone who has its address,
  without your levels and without PCP asking you: only the service's own
  sign-in stands in between. The address leads to one port of that service,
  never to another service, the machine or PCP, and works until you turn it
  off. It is off until you turn it on. PCP keeps no line of what passes
  through it.
- The one value PCP hands out is your voice provider's key, to a phone you
  marked as yours with "Share voice keys" ticked; a phone keeps its copy
  until you replace the key at the provider. A phone's token is not an
  assistant's: it works only with the voice app's part of PCP, and what you
  say in a call never answers a permission request. Two knocks on the phone
  do, once per request, if you turned that on for it on PCP's page, and only
  for a request it could read out to you in full. A call's words pass
  through PCP's memory and are not stored there, except a plain chat with a
  model (next line) and those a tool call has to ask you about: they are kept, encrypted, in that request, as any
  call's arguments are. An assistant may read which voice providers you set up
  and, at the level you give it, change the model and voice of one; it cannot
  add or remove one or touch its address, its key or which phones get it, and
  no answer names or holds the key.
- In a plain chat on your phone PCP sends what was said to the chat gateway
  you chose, with its key, which no phone or assistant gets. The model has no
  way into PCP: no tools, memories or secrets. PCP keeps the chat, encrypted,
  until you delete it.
- A report about PCP itself (Support) leaves your PCP only on your press
  (or an assistant's call you allow, below),
  after you read all of it: PCP sends it to its public support page, with your
  email address only if you fill it in (PCP remembers it for the next ones
  unless you untick that), or to an address and with a key you filled in; or
  you carry it to the page yourself where PCP cannot send it.
  PCP takes out what looks private first, but it cannot recognise everything:
  read it. Problems your AI agent runs into go by themselves only if you turn
  that on, and then hold nothing the agent or a request wrote.
- An assistant sends or discards a report of its own only at the level you
  gave it for that tool of PCP Support, which starts at asking you with the
  whole text. If you allow sending, its reports go out without you reading
  them, with what looks private taken out as above, at most ten a day.
- An assistant reads its own calls in the request log without asking, and
  other assistants' only at the level you gave it for that tool of PCP Log,
  which starts at asking you. Of those it gets the assistant's name, the tool,
  the time and the outcome, never an error, a secret's name, a site or an exit.
- An AI agent of your own (Settings → AI agent) sees what a request shows
  you and what the Read tools you picked for it answer, and sends it to the
  model's provider; its key is one of your secrets, sent to that address
  only. On a token's request it uses only the tools you picked that the token
  may use itself (it sees the other Read tools that token may use, and may
  ask you for one on the request's page; asking gives it nothing until you
  tick it and save). Your instructions for a tool are yours: sealed in the
  vault, saved only from your pages; the instructions it suggests on a
  request's page are its words, which the request may have shaped, and
  nothing uses them until you save them. You can turn its reviews of a
  tool off at one press, even while it reviews; a review under way then
  approves nothing. It may suggest that you always allow a tool that is not
  Destructive; only your own answer does that. Whether it reviews a tool, and its instructions, an
  assistant can only propose, for you to read and save. It reviews a token's requests a limited number of times
  an hour. It runs a call itself only for a tool you set to Agent approves,
  only when it recommends approving, at most a few dozen times an hour a
  token, and never a call that puts kept values back, names a kept result or
  that a group decides. Everything else waits for you.
