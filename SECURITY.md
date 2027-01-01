# Security

## Reporting a vulnerability

Email security@kaperkun.de with what you found, how to reproduce it, and the
version you saw it in (the header of every page shows it). You will get an
answer within a few days. Please do not open a public issue for something
exploitable until it is fixed.

## Supported versions

Only the latest release gets fixes. Every release counts the version up, and
there are no older lines kept alive beside it, so a fix ships as a new
release: update to it (Settings → Updates says how for your install).

## What PCP protects

PCP holds credentials for other services and uses them on your behalf. The
things it defends against, and the things it does not:

**Someone with a copy of the disk or the database** sees AES-256-GCM
ciphertext and hashes. The vault's data key is stored only wrapped
under keys derived from your password (scrypt, 64 MiB), the recovery key, a
session cookie, an API token or what an app that signed in holds (its access
and refresh tokens) — none of which are on the disk. The browser's
sign-ins, kept results and your notes on servers and skills are in the vault
too, encrypted the same way, and so are the names and descriptions of your
secrets, your API tokens' names, the sites your secrets are typed at and the
sites web fetch keeps levels for, your settings (but the public address),
your servers' names, short names, addresses, descriptions, logins and
status, their tools' names, descriptions and schemas, API endpoints'
schemas, wrappers' and services' definitions, the names of kept files, and
the tools, servers, secrets and sites each line of the request log names.
What is compared or looked up without being read (a schema's or a
definition's fingerprint, a secret's name, a server's short name, a tool's
name) is a hash keyed under the vault's key, not a plain one. The vault's
own name is still in plain text: the sign-in page shows it before you
unlock. See
[ARCHITECTURE.md](ARCHITECTURE.md#encryption). In the Mac app, the window's
session cookie and the Touch ID key do sit in the app's folder, but encrypted
under a key in your login keychain, which a copy of the disk does not open.

**Someone with a running server but no credential** cannot read the vault
either: the key exists in memory only for the duration of a request that
presented one. The one thing kept decrypted longer is the browser's: while
it runs (until it has been idle for the minutes set on Settings → Resources,
an hour unless you change it; a hand-over waiting for you keeps it open),
Chromium holds its sign-ins in memory.

**An assistant with an API token** can call the tools of the servers that
token reaches, as far as you allowed them: tools ask you first until you
decide, and blocked tools are refused. It cannot answer a permission request
for you: you answer on PCP's own page, signed in. It can withdraw a request
of its own while it still waits for you, which runs and writes nothing, and
no other token's. It can only propose a new
server, API (as OpenAPI text or a schema URL) or mail account, naming a secret
rather than seeing it; nothing is added until you agree, you are shown the
address, the tools and the secret first, and a secret PCP does not hold yet is
typed in by you on that page. An MCP server it proposes reaches public
addresses only: PCP refuses private, loopback and link-local addresses, and
its own, for every request it makes there, its sign-in and each redirect
included, checked at the moment of connecting so a rebinding name does not get
past it, until you allow private addresses on the server's page. A private
address it proposes, for an MCP server or a mail server, is flagged to you on
the approval page and not told to the assistant. It can propose levels for its
own tools, but only your save on PCP's page changes them. It never receives a
stored secret, an OAuth token, or another vault's data. Revoking the token
ends its access at once.

**An assistant with an API token and an API endpoint** can call the operations
the schema lists, with your secret (a header, or a user name and password)
or OAuth token added by PCP, and nothing else. It cannot
choose the address (PCP sends to the base URL saved on the endpoint and never
follows a redirect), cannot add a header PCP owns, cannot leave the path of
the operation, and never receives the secret: PCP removes it from the API's
answer before reading it, in case the API echoes it back. An OAuth sign-in
goes only to the addresses you saw when you saved or approved the endpoint;
a later schema that moves them is reported, never followed, and so is the
provider's own metadata when it names other addresses (PCP reads it only to
learn whether it may register itself there). Read-only keeps an
endpoint to GET operations, and a token scoped to other servers does not see
it.

**An assistant with an API token and a mail account** can do what the
account's tools do, as far as you allowed them: list and search its mail,
read emails and their attachments (a file comes back as a handle), and,
unless you made the account read-only (or, over IMAP, gave it no SMTP
server), send as you, with attachments from its own kept results, move, flag,
label and delete into the Trash, create, rename and move folders, delete an
empty one, and (JMAP) turn the automatic reply on or off. Nothing deletes mail
for good (a folder that holds mail, or the inbox, Trash and the other special
ones, is never deleted), and sending cannot be undone, so leave `send_email`
and `set_vacation_response` (the automatic reply, which makes the server send
text an assistant wrote to anyone who writes in) on Ask you first unless you
mean otherwise. An account that cannot send has neither.
`create_draft` only writes into Drafts and sends nothing, so you can allow it
on its own and send what it wrote yourself.
It never receives the password or token: PCP signs in itself and removes
both from every answer. It can propose a mail account, naming its password
or token and never holding it: nothing is added until you agree on PCP's page,
where you type the value in or connect it, and a private address it proposes is
flagged there. It cannot change an account. Over JMAP,
PCP sends the credential only to the session URL's origin, over https:// (http://
only to a server on your own network), and never follows
a redirect; over IMAP and SMTP, only over an encrypted connection.

**An assistant with a token that may manage endpoints** can read an API
endpoint and rewrite one it registered, and nothing that decides where your
secrets go. A change that other assistants would see disables the endpoint
until you enable it. It cannot see, choose or change a secret. Once an
endpoint sends your secret or OAuth token, or you allow private addresses,
the endpoint is yours: it can read it and turn read-only on, and anything
else (a new name or description, edits, tool descriptions, reading the schema
URL again) is a request you answer, shown every new edit and description in
full and what it does to the tools. Its address and a whole new schema are
never its to change, so it cannot move your key or quietly add operations your
key would then perform. An API an assistant
proposes is only added when you agree, refuses private and local addresses
(checked at the moment of connecting, so a rebinding name does not get past
it) until you allow them, and sends a secret only to the address you were
shown. The right to read and change endpoints is off unless you tick it when
you make the token.

**An assistant with a token that keeps memories** writes its own notes
without asking, and only that token reads them. Anything every assistant
would read (a shared memory, or one read in every conversation) is yours to
agree to: you are shown the whole text, nothing is written before you answer,
and text with characters that do not show on screen is refused, so what you
read is all there is. The right to keep memories is off unless you tick it.

**An assistant with a token that may fetch web pages** can have PCP request
public addresses, as far as the token's method and site levels allow: a site
it has not reached before asks you first unless you allow that method
everywhere, and every site it tried is listed on the token's page. It cannot
reach a private, loopback or link-local address (checked at the moment of
connecting, as for an API an assistant proposes) unless you set **Private
addresses** to Allowed for that token or for all tokens, which an assistant
cannot ask for, and it never reaches PCP's own address. It cannot send one of
your secrets or any Authorization or Cookie header, and a redirect to another
site is reported to it rather than followed. The right is off unless you
tick it when you make the token or on its page.

**An assistant with a token that reaches an SSH server** can run one
command per call there with `run_command`, as far as you allowed the tool,
as the login you gave PCP and nothing more: PCP signs in with a key of its
own (never a password), only to a host whose key you pinned, and opens no
terminal, agent, file transfer or forwarding of its own. The one forwarding
PCP does is for an **exit** you add on the server's page: web fetch and a new
browser tab can then go out from that server instead of from PCP's own
address, for the tokens you allow on their pages (blocked unless you do, or
asking you first when you set it so). The assistant names the exit, never
where it connects to: PCP looks every name up itself (over HTTPS, through the
exit) and connects only to addresses it checked from the exit's side, never
the server's own loopback or own address, never a link-local or cloud
metadata address (169.254.169.254 and its kind, where a cloud server keeps
its own credentials) for any token, and its private network only for a
token you allowed private addresses. A tab through an exit has none of the
browser's sign-ins and saves nothing. A **VPN exit** is a VPN client
(gluetun, from PCP's common items) that PCP runs as a service on that
server: the only container PCP ever gives a capability or a device beyond
the engine's default, and only the NET_ADMIN capability and the /dev/net/tun device its tunnel
needs. Its proxy listens on the server's 127.0.0.1 alone, signed in with a
random password PCP makes for it and keeps among your secrets, and PCP
reaches it through the SSH connection; an assistant cannot propose one. PCP never asks the server to forward
connections back to it, to a Unix socket, or for an agent or X11. The request
log says which exit a call used, never the site.

**A service you give a folder of its SSH server** (on its launch form or
page, or by agreeing to an assistant's request, which shows each folder,
where the service sees it and whether it may change it) reads everything in
that folder, and with "read, change and delete" can change or delete it, as
can every later image you update it to. Give it the smallest folder that
does. PCP refuses the machine's own folders, hidden ones, a whole home and
any path with a link on the way, looks again each time it makes or starts
the container, and itself never makes, moves, deletes or relabels anything
there. It cannot look when the engine starts the container by itself, after
the machine restarts: whoever can replace the folder with a link there can
then choose what is mounted. On a machine with SELinux such a container runs
without SELinux's separation, as the alternative is new labels on all your
files.

**An assistant with a token that reaches the browser** (a server you add on
the Browser page, whose tools ask you first like any other's) drives a
Chromium on PCP's machine, and acts as you on every site you signed in to
there. It opens only the sites the token's web fetch lines allow (Browser
sites, for a token without web fetch), sites you allowed for that tab, and
private addresses only as for web fetch; never PCP's own site. It sees and
drives only its own tabs, the ones it opened and the ones you hand it:
another token's tabs and yours are not there for it, so it cannot read a
page another token or you opened, nor use a site you allowed for another
token's tab (a tab you hand to another token drops those), and it leaves a
page alone once its lines no longer let it open the site. A tab you hand
over goes only to a token you pick that is live and reaches the browser,
and the site it is at counts as allowed for that tab. Every connection goes
through PCP's proxy, which checks the address it dials, so a page, a
redirect or a script on it cannot reach your network either. No tool runs a
script, reads cookies or storage, or downloads a file. The Browser page shows
a tab's icon from the picture Chromium loaded for the page itself, as a data:
address: PCP fetches nothing for it, and opening the page makes your own
browser ask no site for anything. The sign-ins are kept
in your vault, encrypted, and shared by every token that reaches the
browser; **Forget all sites** signs it out of everything. It never sees your
secrets, but it can have PCP type one into a page (`type` with
`{"$secret": name}`): only at a site you allowed for that secret and that
token (the first use at a site asks you, with the secret's name, the site and
the tab; you allow it once, for an hour or always), only into a field of the
page's own site and not a frame from another, typed by PCP at that moment.
The value is in no answer, error or log line: the field reads as
`[secret: name]`, every password field's value is hidden, and screenshots of
the tab are refused while a field holds it. That an API endpoint sends a
secret does not let the browser type it. A one-time codes (TOTP) secret types
the code of the moment; its seed never leaves PCP. A secret it asks you for
(`request_secret`) you type on PCP's page, and it is told only the name.

**Someone with your session cookie but not your password** can use PCP as you
while the session lasts (30 days from sign-in). They cannot make an API token
(nor let an app sign in, which makes one, or give an expired token a new
expiry, which brings it back), a new recovery key, a Touch ID key
or an export, because each asks for the password again, so they cannot keep a way in once the session ends. Nor can
they change PCP's public address, which decides where sign-ins, permission
links and the address you give assistants point: that asks for the password
(or Touch ID) too. **Sign out everywhere** (Settings) ends every session, turns
Touch ID off, forgets the pinned public address and can revoke every API token
with it; recovery does the same. Pin the public address again afterwards if
you had set one, and rotate any secret they could have seen.

**Touch ID in the Mac app** unlocks PCP, and confirms a new API token (an
app's sign-in included, or a new expiry for an expired one), a new public
address, an export, a restore or
deleting the vault, with your fingerprint. It is a key of its own that PCP
makes once you have typed your password, not your password. A release built
with PCP's provisioning profile keeps it in a keychain item that macOS itself
opens only for your fingerprint, on this Mac only; otherwise the app keeps it
encrypted under a key in your login keychain and checks the fingerprint
itself. Either way it reaches PCP's own pages only, and only after Touch
ID. In the keychain item, adding or removing a fingerprint turns it off
until you set it up again. It cannot change your password,
make a recovery key or set Touch ID up again; those take the password, so
someone with your finger and not your password cannot lock you out.
Recovering with the recovery key, signing out everywhere, a restore and
deleting the vault turn it off.

**An app that signs in with OAuth** (a claude.ai connector, ChatGPT) gets an
API token like any other, and only after you approve it on PCP's own page
with your password or Touch ID; PCP is its own authorization server, so no
relay in front of it can issue one. The page shows where the app really
comes from and where PCP sends you back to; anyone can register an app and
call it "Claude", so allow a sign-in only when you just started one. A
stolen access token works for at most an hour. A refresh token works once;
if a copy is used after the app has used it, PCP ends that app's sign-ins.
Revoking the token under API tokens signs the app out.

**Password guessing** is rate-limited: 10 wrong passwords per 15 minutes per
address on the sign-in page and per session inside PCP, 60 in all. A right
password gives its try back, since it is no guess and only someone who knows
it can type it, so you never lock yourself out by signing in. Recovery keys
and export passwords are counted the same way, each on its own, and Touch ID
has a budget of its own rather than spending the password's. scrypt makes
each guess expensive. The address is the one that connected to PCP,
unless that is a proxy: PCP's server stamps the connecting address on every
request itself (a client's own stamp is removed), and reads `X-Forwarded-For`
only from loopback or from an address in `PCP_TRUSTED_PROXIES`. A client that
reaches port 3000 directly cannot choose its own address that way. A proxy PCP
was not told about is counted as one address for all its clients (the 60 for
the whole instance holds either way), and PCP says so once in its log. Behind
a reverse proxy, set `PCP_TRUSTED_PROXIES` to its own address, or the
subnet of the Docker network you share with it, and keep port 3000 reachable
from your proxies alone: PCP then
reads the header from the right, past your proxies and loopback, to the client
they saw (see
[docs/self-hosting.md](docs/self-hosting.md#i-already-have-a-proxy)). The counts
are kept in memory, so a restart starts them again.

## Hosted PCP

Hosted PCP is a PCP that pcp.gg runs for its owner, on its own servers
([ARCHITECTURE.md](ARCHITECTURE.md#hosted-edition)). It is not offered yet:
this section says what it will and will not protect, and its parts land before
it is sold. What is above holds, except for who runs the server process.

**Its operator runs the server process**, with root on the machine. Everything
under "a compromised server process" below is in the operator's reach: whoever
runs it can
change the software, and what they change can read a request's key while it is
served, and so the password at the next sign-in, a token on the next call to
`/mcp` and a secret at its next use. A copy of the disk or a backup still
shows only what it would of any PCP, and there is no operator or admin key, so
a lost password and recovery key means a lost vault. Nothing technical stops
an operator; pcp.gg's promise not to is a promise. An owner who does not want
to rest on that runs PCP themselves.

**The setup claim.** A new hosted PCP accepts no first owner without the claim
link pcp.gg shows the buyer, so whoever reaches it first cannot take it: the
setup race below does not apply.

**No private addresses.** A hosted PCP reaches public addresses only. Nothing
an owner or an assistant sets (a server or endpoint address, a mail, calendar
or SSH host, web fetch, an exit) may point at a private, loopback or
link-local address, the cloud metadata address included, and the host's
firewall refuses them too, so an app-level miss is not enough. This is the
address policy that "Addresses on your own network" below asks of a host that
lets others set addresses.

**Less that faces others.** The browser, published pages, sharing files with
others, the sandbox container and updating from inside PCP are not there, and
the network settings are pcp.gg's. SSH servers, storage folders, services and
exits are the owner's own machines and work as above.

**Limits.** Each hosted PCP has a container of its own on a network of its
own, with limits on memory, processor, processes and disk, and caps inside PCP
that its owner can lower but not raise. PCP publishes no port: it dials out to
pcp.gg's relay and keeps its own TLS, so the relay reads nothing.

Not defended against:

- **A compromised server process.** Anything that runs inside PCP while a
  request is being served can read that request's key. Keep the host
  patched and the image current.
- **A compromised browser or client.** A session cookie or an API token is
  a credential; treat it like one.
- **Software already running as you on the Mac**, against your signed-in
  session, and against Touch ID in a build without PCP's provisioning
  profile. There the fingerprint is the app's own check: the keychain gives
  the key's encryption key to PCP's own code and asks you before any other
  program, and PCP's build stops other programs from running code as it,
  but a program that gets past that can use the key without your finger, as
  it could your session. With the profile, macOS asks for the finger itself
  and the key is no use without it, but your signed-in session is as
  exposed as before.
- **The setup race.** Before the first setup, whoever reaches the site
  first becomes its owner. Set PCP up right after starting it, and do not
  expose an unconfigured instance to the internet.
- **Malicious upstream servers.** PCP passes what a server answers to the
  assistant. A server you add can lie in its tool descriptions or results
  (prompt injection); add servers you trust.
- **A schema you add is someone else's text.** PCP bounds it (size, nesting,
  aliases, no remote references), but its operation names and descriptions
  reach the assistant, and every operation it lists can be called with your
  credential, destructive ones included. Use a key with only the access the
  assistant needs, turn on Read-only, and scope the token. Read-only trusts
  the HTTP method: a GET that changes something is the API's doing.
- **Addresses on your own network.** PCP does not stop a server address, a
  schema URL or a base URL you set from pointing at a private address; that
  is often the point. What an assistant proposes is held to public addresses
  instead: an MCP server or an API until you allow private ones on its page, a
  mail account only by your agreeing to it, with a private address flagged
  when you are asked. Once you allow them, that server or API reaches your
  network as one you added would. A host that lets anyone else set addresses
  needs an address policy first (see
  [ARCHITECTURE.md](ARCHITECTURE.md#api-endpoints)).
- **Egress through an API an assistant registers.** Once you agree to an API
  and allow its tools, an assistant can have PCP send data it holds to that
  public address, as the arguments of an operation. A prompt injected into the
  assistant can do the same. Read what you are asked before you agree (it
  shows the address, the operations and whether they can change things),
  turn on Read-only where it is enough, and give a token the right to change
  endpoints only if it needs it.
- **Egress through web fetch.** A token you let fetch web pages can send
  what it holds to any public site you allow, in the address or, with a
  method that has one, in a body; a prompt injected into the assistant can do
  the same, and what a page says reaches the assistant as the page's words.
  Allow GET only where you can, keep POST and the other methods at Ask you
  first or Blocked, and read the address and the body before you allow a
  request. PCP's own address is the one the site sees, so a site that trusts
  PCP's network more than the assistant's trusts this too, and where you
  allowed private addresses, the devices on your network are in reach.
- **A secret typed into a page.** PCP types it only where you allowed it,
  but the page has it then: the site, or a script on it, can send it
  anywhere, and a page that shows it back in a way PCP does not look for (in
  an image, or changed) can show it to the assistant. Allow a secret only at
  the site it belongs to, and check the site on the request.
- **Pages the browser opens.** A page is someone else's text, and an
  assistant reading it can be steered by it, while it acts as you where the
  browser is signed in. Keep its tools at Ask you first where a click could
  cost something. In the Docker image Chromium has no sandbox of its own
  (see the next entries). Chromium installed from the Browser page (the desktop app, a
  checkout) comes from the addresses Playwright pins for it, over HTTPS,
  with no checksum of PCP's own.
- **Programs an assistant runs.** A token you let run code can call every
  tool it may call, many times over, from one program, and a prompt
  injected into the assistant can write that program. Each call still
  follows the token's levels (a tool that asks you stops the program), so
  keep tools that send, delete or pay at Ask you first. The program runs in
  QuickJS compiled to WebAssembly, with no network, files or secrets, a
  memory the WebAssembly engine caps, and limits on time and calls; a flaw
  in QuickJS or in the WebAssembly engine of Node would be what let it out,
  so keep PCP updated. A shell or Python program, where you added the
  sandbox container, runs in a container with no network, a read-only file
  system and no capabilities but changing user, as a user that cannot reach
  PCP's socket; a flaw in the kernel or the container runtime would be what
  let it out, so keep the host updated too.
- **Chromium without its own sandbox.** In the Docker image Chromium runs
  without the sandbox it normally puts around its page-rendering processes
  (`PCP_BROWSER_SANDBOX=off` in the Dockerfile: an unprivileged container has
  no user namespaces to build one from). Elsewhere PCP tries the sandbox and,
  where the machine cannot give one (running as root, an unprivileged
  container), starts Chromium without it and says nothing. So a flaw in
  Chromium that a page exploits is not contained by Chromium: it runs as
  PCP's own user in PCP's container, with the data directory (the vault's
  ciphertext, the request log, host settings, TLS keys) and the container's
  network, loopback and PCP's own port included, in reach. PCP's proxy and
  address checks do not hold against code running in the renderer. Where the
  installer gave the container the graphics card's render node (`/dev/dri`,
  so pages are drawn with the card), the card's kernel driver is in reach of
  such code too; `PCP_GPU=0` for the installer, or no `devices:` with
  Compose, keeps it out. What
  limits it: the browser is off until you add it on the Browser page, and
  Chromium starts only when a page is opened (by an assistant you let use
  its tools, by you, or by web fetch reading past a Cloudflare check when the
  browser is added), and stops once idle for the minutes set on Settings →
  Resources (an hour unless you change it). Keep the image
  current (its Chromium is the version its Playwright pins, so it moves with
  the image), do not add the browser if you do not use it, and keep its
  tools at Ask you first, with sites you do not know blocked or asked
  about.
- **Site names on disk.** The sites a token reached, with when, are stored
  unencrypted, like server addresses, so the token's page can list them. A
  copy of the disk shows them.
- **Schema text on disk.** An endpoint's OpenAPI document, and the call plans
  built from it, are stored unencrypted, like server addresses, names and the
  user name of a login. A copy of the disk shows them. Do not put a key or a
  hostname you would not want seen into a schema you upload.
- **Endpoints behind an outbound proxy.** Public-only endpoints and MCP
  servers connect directly so PCP can check the address it connects to. A
  host that must use a proxy has to allow private addresses on those, which
  turns that check off; the proxy's own egress rules are what protect it
  then.
- **A phone that holds a voice key.** With "Share voice keys with this phone"
  on, PCP hands your phone the key of your voice provider, and only that one
  of your secrets. The phone keeps it in its keychain. Turning the switch off
  or revoking the phone's token stops the next hand-off, not the copy it has:
  after a lost phone, revoke its token here and replace the key at the
  provider. The box starts ticked only for a sign-in that returns to PCP's
  own app on the phone; another app shows it unticked, so tick it only for
  one you installed yourself. Give PCP a key with a spending limit, where the
  provider offers one. Revoking the token also ends a call that is on.
- **Your phone's tools during a call.** While a call is on, every assistant
  whose token reaches your phone can use its tools at the levels you set, not
  only the one you are talking to. All your claude.ai chats share one token,
  so with the location at Allowed any of them can read where you are until
  you hang up. Keep it at Ask you first if that is too much.
- **A voice anyone can use.** In a call, whoever speaks near your phone
  speaks as you: an assistant takes the words as yours. They approve nothing
  in PCP, which you do on its page, signed in, or with a knock if you turned
  that on; but a tool you set to Allowed runs on them.
- **A phone whose knocks you trust.** With "Approve with a knock" on, two
  knocks on your phone approve the request it just read out, once: any
  request, also one that deletes. Whoever holds the phone during a call can
  knock, and what is read out can be heard by others. PCP checks that the
  phone's own key signed the knock for exactly what it was sent to read out,
  and refuses it where that could not be said in full and plainly. That the
  phone did read it to the end, and that what it felt was a knock, is the
  word of the app. It is off until you say yes on PCP's page. Turn it off on
  the phone's page under Assistants, and revoke the token of a lost phone.
- **What is in your mail.** An email is someone else's text: one an
  assistant reads can carry instructions meant for it (prompt injection),
  and could ask it to send or forward mail. Keep sending (and the automatic
  reply) on Ask you first, or make the account read-only, for an assistant
  that reads mail from strangers.
- **Mail servers with certificates your system does not trust.** PCP checks
  the certificate of every JMAP, IMAP and SMTP server and refuses one it
  cannot verify, a self-signed one included.
- **A key an API alters before echoing it.** PCP removes the secret as sent;
  an API that hashes or truncates it first is not caught.
- **Being locked out by someone else's guesses.** Anyone who reaches the
  sign-in page can spend the instance's 60 password tries and keep you from
  signing in, or confirming with your password, until the 15 minutes are
  up. A session you already have keeps working.

## Operational notes

- Run behind TLS: your own proxy, or PCP's built-in HTTPS (Settings). Most
  OAuth servers require an `https` redirect URL, and the session cookie is
  only marked `Secure` when the request arrived over TLS. Port 3000 stays
  plain HTTP either way; do not expose it to the internet. With PCP's own
  HTTPS on (`PCP_HTTPS=1`, or `docker-compose.https.yaml`), the installer and
  the compose file publish it on `127.0.0.1` only, because a port Docker
  publishes skips the host's firewall rules (ufw included). Without PCP's
  HTTPS it is published on every interface, for your home network; behind a
  proxy of your own, keep it off the internet yourself (bind it to
  `127.0.0.1` or firewall it at the provider).
- In the container image the app's files belong to root and PCP's user only
  reads them; it writes to `/data` and `/tmp`. The installer and
  `docker-compose.yaml` start the container with no capabilities and with
  `no-new-privileges`. Docker from the snap store cannot start a container
  with the latter, so there the installer leaves it out. If you start the
  image another way, pass `--cap-drop ALL --security-opt no-new-privileges`
  yourself.
- With dynamic DNS on, the service's token or password is stored
  **unencrypted** in the database (the `host_setting` table), because PCP uses
  it while nobody is signed in. Someone who reads the data directory can move
  your DNS name (with Porkbun, do whatever its keys may: give them only the
  read and DNS permissions). With HTTPS on, the certificate's private key and the ACME
  account key are files under `tls/` in the data directory (mode 0600). Treat
  backups of the data volume accordingly.
- A pcp.gg connection key is stored the same way: **unencrypted** in the
  `host_setting` table (`pcpgg.config`), because PCP stays connected while
  nobody is signed in. Whoever holds it can connect as your name and take it
  over: pcp.gg sends them the name's traffic instead of PCP. It is never in an
  export and never sent back to the browser, but it is in the data
  directory and in any copy of it, like the dynamic DNS token above.
- What pcp.gg can and cannot see. TLS for a pcp.gg name ends in your PCP, with
  a certificate PCP gets for it from Let's Encrypt, so the relay carries
  bytes it cannot read: it sees the name, sizes, timing and the clients'
  addresses, not the requests or the answers. But pcp.gg runs the DNS zone
  for the name and receives all of its traffic, so it could itself obtain a
  certificate for your name (Let's Encrypt validates by DNS or by the
  traffic pcp.gg carries) and stand in for PCP without your knowing. Using
  pcp.gg means trusting it not to. If you do not extend that trust, use your
  own name and router, or a proxy of your own.
- Every client reaches PCP through the pcp.gg tunnel from `127.0.0.1`, so
  PCP's limit on sign-in tries per address (above) counts all of them as one:
  someone guessing at your name spends the same tries as you do. The 60 tries
  for the whole instance hold either way.
- PCP's own HTTPS listeners face the internet directly and overwrite any
  `X-Forwarded-*` header a client sends.
- The desktop app's own port (3000) answers this computer only
  (`127.0.0.1`) until its owner turns on **Accept connections from other
  devices** in the app's menu; then it listens on every interface, like the
  Docker image, for other devices on the home network. PCP's built-in HTTPS,
  once turned on under Settings, listens on ports 80 and 443 on every
  interface whatever that menu says, since a router's port forward needs
  exactly that. A tunnel needs neither.
- Mac app releases carry PCP's Developer ID signature, so an update keeps
  its keychain item. A Mac app you build yourself without the certificate is
  signed ad hoc and tied to the exact build: after a rebuild macOS asks once
  for your Mac's password before PCP may use it. Choose **Always Allow**;
  denying it signs the app out and turns its Touch ID off.
- The update check asks GitHub for PCP's latest release once a day, once you
  have set PCP up and until you turn it off (Settings → Updates); GitHub sees
  your address and PCP's version, which is all it sends. The answer is read as
  untrusted text: the version, date, notes and file names, never a link. In a
  container or a checkout PCP never updates itself. The Linux installer's
  daily update (`PCP_AUTO_UPDATE=1`, by its own timer) starts PCP again from
  the image published as `ghcr.io/kaperkunde/pcp:latest`, with no step for
  you to look first, once its signature checks out (below).
- A service PCP updates by itself (off until you turn it on for that
  service) runs what the GitHub workflow you named signed for the branch or
  tags you named: whoever can push there, or change that workflow, decides
  what runs on your SSH server, within the container the service already
  has. PCP checks each digest's signed provenance with cosign on that SSH
  server first; a push to the registry alone deploys nothing.
- Every image PCP publishes (`pcp` and `pcp-sandbox`, releases and develop's
  builds) is signed with cosign, keyless, by the workflow that built it
  (`build-images.yml`, run from `main` or `develop`, with GitHub Actions'
  OIDC token; the signature is in Sigstore's public log), and attested by
  GitHub's build provenance; each release's notes list both digests. The
  installer checks the signature of every image it pulls before it starts
  it or reads its installer, with cosign's own image pinned by digest, and
  then runs that digest, never the tag; one that does not check out is not
  started, and PCP goes on running as it was. So a push to the registry
  alone (a leaked package token, say) reaches no installer's PCP: it takes
  a run of that workflow from `main` or `develop`, which takes a push there.
  `PCP_INSECURE_SKIP_VERIFY=1` turns the check off for one run, never
  remembered. Compose checks nothing by itself: pin the digests you checked
  (`PCP_TAG`, `PCP_SANDBOX_TAG`; [self-hosting](docs/self-hosting.md)).
  Podman's own `podman-auto-update.timer` checks no signature either, so
  the installer no longer uses it: under Quadlet its own timer updates, and
  PCP's unit runs the digest. (A `policy.json` rule could make Podman check
  it, but Podman reads one such file for every image a user runs, so it
  cannot be added for PCP's image without rewriting the host's policy for
  all the others.) A Quadlet install from before this keeps Podman's timer
  and the label on its unit until the installer runs again (the install
  line, or Install and restart).
- What the signature does not say, by design: which channel or version an
  image is. The installer accepts an image signed from `develop` on the
  stable channel too (both are PCP's own workflow on a branch only its
  maintainers push to), and nothing ties a digest to a version, so an older
  signed image, pushed back under `latest` by someone who can push to the
  registry, passes the check: a rollback to a release PCP once published,
  never to an image PCP did not build.
- **Install and restart** under the Linux installer does the same when you
  choose it: PCP writes the request (an id and a time, nothing else) in its
  data folder, and the installer's watcher on the host reads it through
  `docker exec` every 30 seconds and runs its own update. PCP gets no Docker
  socket and no way to reach the host. The watcher reads the file as
  untrusted, so even a PCP that was taken over could do no more than have
  the published image pulled again, at most once every five minutes.
  `PCP_UPDATE_BUTTON=0` turns it off.
- The installer's own updates (its daily timer, and Install and restart)
  run the installer the image carries (`/app/install.sh`) once it differs
  from the copy the installer saved: read out of the image just pulled, by
  the digest whose signature checked out, in a throwaway container with no
  network and nothing mounted, never out of the running PCP. So the host runs what it trusts as
  much as the image it is about to start, and a PCP that was taken over still
  cannot change what the host runs. It replaces the saved copy, so the unit
  follows the version installed (the graphics card, for one). A file that is
  not an installer that copy takes (no `#!/bin/sh`, no format line it knows,
  one `sh -n` refuses, over 256 KB), or none at all, leaves the update to the
  saved copy, with a note.
- The desktop app installs an update only when you choose **Install and
  restart**, downloading it from PCP's GitHub releases over HTTPS. On a Mac,
  the updater takes only an app signed with the same Developer ID; the
  Windows app is not signed yet, so there the download is checked against
  the checksum published beside it, and no more.
- What you delete does not linger in the database file: every connection
  has SQLite write zeros over deleted rows (`secure_delete`), removing a
  server or a secret truncates the write-ahead log, and deleting the vault
  or restoring over it rebuilds the file. A copy of the data volume taken
  before the delete, a backup or a snapshot of the disk, keeps what it had.
- While PCP's browser runs, it keeps a few things in clear in the system's
  temporary folder: a file a `download` call waits for (read and removed
  before the call answers), Chromium's crash reporter and cache folders, and
  the virtual display's cookie. Its sign-ins are not among them (the
  browser's contexts are off the record, in memory; the saved copy is in the
  vault). A PCP that crashes or is killed leaves these folders behind; the
  cleanup removes them when PCP starts and on its schedule. In the container
  image (the installer, `docker-compose.yaml`) `/tmp` is a tmpfs of at most
  1 GB, so none of it is ever on the disk; that memory counts against the
  machine's.
- Back up the data volume, or export from Settings. Losing both loses the
  vault.
- An export file (Settings → Export) holds the vault's rows as they are: the
  ciphertext, and the data key wrapped under your password, the recovery key
  and each API token, all encrypted again under the export password you chose
  (scrypt, as for the password). Reading a secret out of it takes the export
  password and one of those credentials. With dynamic DNS on, its token or
  password is in the file unencrypted under the vault's key, as it is in the
  database, so the export password alone opens it; the certificate's key is
  not in it, and neither are sessions or the Touch ID key.
- Keep the recovery key somewhere safe. Losing it and the password loses the
  data; that is the design.
- The request log (`logs/*.jsonl` in the data directory) records which tools
  were called, by which token, and whether they worked, never their
  arguments or results. The names on each line are encrypted under the
  vault's key; the times, token ids and outcomes are not. The Log page shows
  it to the signed-in owner, and the cleanup deletes the days older than the
  owner keeps (Settings → Cleanup, 90 by default) by their dates, without
  reading them.
- An answer too long to pass on in one piece (a large API response, a long
  email), and a file or value handed back as a handle (an attachment, an
  image), is kept for a day: encrypted under the vault's key, readable and
  usable only by the token that asked, and deleted once it has expired (by the
  cleanup, which runs at least once a day, or when that token keeps another). A handle in a later call's
  arguments is replaced only with that token's own results; the permission
  page shows what each handle is (name, type, size), never its content, and
  the request log records neither.
