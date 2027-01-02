# Using PCP

## Talking to Claude

Talking to your assistant is a way to use PCP of its own. Every page in PCP
still does everything, but anything PCP can do can also be found from the
conversation: when you ask for something PCP could do but you have not set up,
the assistant says what it takes ("you just have to sign in here", "I'd launch
the Whisper service on your server; approve it here") and then does the work,
asking you first on PCP's page.

1. **Sign up.** Set PCP up with a password, and save the recovery key.
2. **Add PCP to Claude.** **Connect an assistant** under Assistants: in
   Claude's apps it is a custom connector with PCP's address, which signs in at
   PCP; in Claude Code, one command.
3. **Say what you want.** PCP's Home shows a few things to try:
   - "I'd like to add my Gmail"
   - "Can you connect to my printer?"
   - "I'd like to set up an SSH connection to my server so I can host things"

How it knows: PCP keeps a short list of what it can set up (the browser, PDF
tools, document conversion, search by meaning, a VPN
exit, bunq, mail accounts, calendar accounts and SSH servers; Whisper
transcription is not a ready-made item yet). When the assistant searches with
your words and it has not got one of them, the answer says what it does, what
it takes from you and how to go about it, with a link to its page in PCP (the
common items' are under `/plugins/<name>`). For a mail or calendar account the
assistant proposes it, a request you approve. For one of PCP's common items it
hands you the link to its page, where you read it and launch it on your SSH
server in one click ("I'd launch it on your server; approve it here"). Where
only you can do it (installing the browser, adding an SSH server, a VPN exit) it
hands you the link too. What counts as set up is what that assistant can reach:
one you gave only some servers is told you may have it already, and asks
whether to give it access rather than set up another. Search by meaning counts
once you chose a provider on Settings → Search. Its instructions say so too.

## In PCP

1. **Secrets.** Add the API keys and personal access tokens your servers
   need. Each is stored encrypted and can be revealed, rotated or deleted.
2. **Servers.** Add an MCP server by URL, describe what it is for in a
   sentence, and choose how PCP authenticates to it: nothing, a secret in a
   header (`Authorization: Bearer {{secret}}` by default, with further
   headers when the credential has several parts), or OAuth. For
   OAuth, choose **Connect** on the server page: PCP discovers the
   authorization server, registers itself if it can, sends you to sign in
   and keeps the tokens as a managed secret. Many large providers (Google,
   Slack, GitHub and others) let no app register itself: PCP then says so,
   and you create an OAuth client in the provider's developer settings with
   the redirect URI the server form shows, and enter its client ID and
   secret. Some providers only keep you signed in when the sign-in asks for
   it: PCP adds what it knows (Google's `access_type=offline`) itself, and
   **Extra sign-in parameters** takes anything else. A server that refuses
   PCP shows why on its page. PCP reads each server's tool list; you can
   rewrite any tool's description so an assistant picks it correctly.
   Every server's page has a **Limits** section: how many calls may run at
   once, a pause between them, calls a minute, how long PCP waits for one,
   bytes a day and how long it lets the server cool down when it asks PCP
   to slow down (a "too many requests" answer, or answers that suddenly
   take far longer than usual). Empty fields follow PCP's defaults for the
   kind of server. While a server cools down its calls are refused at once
   with when to try again, and the section says why and until when, with
   its calls, failures and answer times over the last minute, hour and day.
   An assistant can propose limits; you see them beside its request and
   save them as you leave them.

   For Google Workspace, **Add → Google** signs in to Google once for all of
   Google's own servers. You make a Google client of your own (the page links
   Google's page for it and shows the redirect address to give it), tick the
   products you want (Gmail, Calendar, search, Drive, Docs, Sheets, Slides,
   Tasks and contacts, and Chat and Classroom if you like) and choose
   **Connect**: one Google consent covers them all, and PCP keeps a server
   for each product, signed in through that one sign-in and renewed on its
   own. Gmail can draft mail and manage your filters but not send mail, and
   Drive can write only the files PCP made or you opened with it. Every tool starts at **Ask you
   first**. Adding a product later asks Google only for what it lacks. When a
   newer PCP asks for a permission your sign-in does not have yet (managing
   Gmail's filters, for one), your servers keep working without it and the
   Google page shows that it is waiting, with **Allow at Google**; a tool that
   needs it answers with a link to that page.
   **Disconnect Google** revokes PCP's access at Google. Only you set this up:
   an assistant that needs it is sent to the page.

3. **API endpoints.** Add an API by giving PCP its OpenAPI 3 schema, as a URL or
   an uploaded JSON or YAML file. PCP turns each operation into a tool, with the
   arguments the schema describes, and tells you what it left out (cookies, for
   one). An operation that takes a file upload takes a file PCP kept for the
   assistant, such as an email attachment, by its handle. Choose a secret to
   send in a header (more than one, each in its own header, for an API that
   wants a key and a secret key), a user name and password (HTTP Basic
   authentication, which PCP encodes), or, for an API whose schema declares an
   OAuth sign-in (Google's, Microsoft Graph, Stalwart), **Connect**: PCP
   registers itself with the provider when it lets apps do that, and otherwise
   asks for your own OAuth client. **Signed requests** are for an API that
   wants each call signed rather than a key sent: AWS Signature Version 4,
   OAuth 1.0a (HMAC-SHA1, with a token you already have), or a **recipe**
   for the many APIs that sign a few parts of each call with an HMAC, a time
   and a nonce, often with a short-lived token PCP fetches first (Tuya's
   cloud and those built like it, such as HYXi's). The recipe is JSON that
   says which parts are signed in which order and which header each value
   goes in; it holds no secret and runs nothing. You choose the key id and
   the secret it signs with; PCP keeps the token in memory only, gets a new
   one when the API says so, and never sends the secret itself.
   Signed requests are also how you add an API that wants a **token signed
   with a private key** (a JWT): Apple's App Store Connect, a GitHub App, a
   Google service account, Snowflake. Paste the text of the `.p8` or `.pem`
   file as the secret, and enter the key id and issuer the provider shows
   beside it. PCP makes the token itself, uses it for a few minutes and
   replaces it in time; where the API wants that, it is first exchanged for
   an access token. For an API without a ready-made setting, choose Another
   API and fill in what its documentation says. For App Store Connect,
   upload the `openapi.oas.json` from Apple's own OpenAPI download and enter
   `https://api.appstoreconnect.apple.com` as the base URL; with
   **Read-only** off its tools can change your apps.
   **Read-only** offers only GET operations.
   Requests go to the base URL saved on the endpoint, which PCP never changes on
   its own when the schema does. A secret is only sent to an address you typed,
   or to the origin the schema was downloaded from, so with an uploaded file you
   enter the base URL yourself. **Edits** (a JSON Patch) fix or narrow a schema
   you do not control, and are kept when it is read again.

   One API on two hosts (Coolify on two machines, say) is one definition
   with two servers: **Clone** on a server's or endpoint's page makes
   another with its own address, secret and note, the same description,
   schema, edits and tool descriptions, and the first one's levels. A change
   to what they share reaches both, after PCP says which servers it changes;
   **Detach** gives one its own again. PCP offers to merge endpoints that
   already have the same schema. **Your note**, under About on any server or
   skill, is a private line about that one (which host, what it is for):
   assistants read it as your note beside the description, and it is never
   synced or shared. An assistant can propose each of these too: another
   server of one it sees (`register_server` or `create_wrapper` with
   `definition`), detaching one (`detach` on `update_endpoint` or
   `update_wrapper`), or a note (`note` there, or `/skills/<name>/.note` in
   its memory tool). You see the whole note and what is shared, and nothing
   changes until you agree.

4. **Mail accounts.** Add one over **JMAP** with its session URL (usually
   `https://<mail server>/.well-known/jmap`), signing in with a user name and an
   app password, a bearer token, or OAuth: choose **Connect** on its page, as
   for an OAuth server (PCP asks for `offline_access` itself when the server
   offers it, so it stays signed in). Or add one over **IMAP**, with an SMTP
   server to send through if it should send; PCP files a copy of what it
   sends in Sent only when the mail server did not file one itself, as Gmail
   and Outlook do (**Save a copy in Sent** in its settings: Automatic, Always
   or Never). Passwords and tokens are secrets
   you pick, and mail only travels encrypted (TLS, or STARTTLS on `imap://` and
   `smtp://`; a JMAP session URL is `https://`, or `http://` for a server on
   your own network only). Every account offers the same tools: list mailboxes, search one
   mailbox or all of them, read an email or an attachment (a text one as text,
   any other as a handle), move, flag, label (keywords) and delete into the
   Trash (never for good), many emails in one call, write a draft and send,
   create, rename and move folders and delete an empty one, plus conversations,
   identities and the automatic reply (out of office) on JMAP. A draft (`create_draft`) goes into
   the account's Drafts and is sent by nobody but you, so you can allow
   drafting and keep sending on **Ask you first**; it needs no SMTP server.
   The automatic reply counts as sending (the server sends the text to whoever
   writes in), so an account that cannot send has no tool to set it.
   **Read-only** offers only the tools that read. An
   assistant can propose an account too, with `register_server`: you see the
   server, the user name and how PCP signs in, type the app password on that
   page (it never passes through the assistant) or connect it with OAuth, and
   nothing exists until you agree.
5. **Calendar accounts.** Add one under **Servers → Add → Calendar account**:
   **iCloud** (`https://caldav.icloud.com`, your Apple ID and an
   [app-specific password](https://support.apple.com/102654), never your Apple
   ID password), **Fastmail**, or any other CalDAV server (Nextcloud,
   Radicale, Baïkal) by its address, signing in with a user name and password,
   a bearer token or OAuth. The password can be typed into the form, where it
   is saved under Secrets. PCP finds the calendars itself and sends your
   sign-in only to that host and, over `https://`, others of its domain (iCloud
   keeps each account's calendars on `p<n>-caldav.icloud.com`). Every account
   offers the same tools: list calendars and reminder lists, list events
   between two times (each occurrence of a repeating event on its own, in its
   own time zone across summer time), read one, find free time within working
   hours, create, change, move to another calendar and delete events (one
   occurrence, or the whole series), list, create, change and complete
   reminders (a repeating one moves on to its next due date), and make a new
   calendar or reminder list. Changes are written only over the copy PCP read
   (ETags), so nothing made in between is overwritten, and no tool invites
   anyone. **Read-only** offers only the tools that read. iCloud serves over
   CalDAV only the reminder lists it keeps as tasks: lists upgraded in Apple's
   Reminders app stay there. An assistant can propose an account with
   `register_server` (kind `caldav`), as for a mail account.
6. **SSH servers.** Add one with its host, port and the login PCP uses. PCP
   makes a key of its own for the server and shows it on the server's page:
   put it in that login's `~/.ssh/authorized_keys` and choose **Check
   sign-in**. PCP never uses a password. It pins the server's host key the
   first time it connects, shows its fingerprint for you to compare, and
   refuses any other key until you choose **Forget host key**. Its one tool,
   `run_command`, runs a command and returns the exit code, standard output
   and standard error; leave it on **Ask you first** and you see each command
   before it runs. Only you add SSH servers; an assistant cannot propose one.
   **Services** run on them: **Add → Service** takes a definition (the image
   pinned by digest, its ports, the names of its variables, named volumes, a
   health check, and what it serves: an API endpoint from its OpenAPI schema,
   an MCP server, or nothing), where its ports are published on the SSH
   server, and a secret for each variable. PCP runs it with the Docker or
   Podman already there, through its command line over SSH (it installs
   nothing and never touches the engine's socket), waits for it to be
   healthy and adds what it serves; if anything fails it takes it all back.
   Changing a secret it uses restarts it with the new value.
   An update that does not work leaves the service with the image it had. A
   service with no volume and no folder it may write in, whose host ports
   PCP picked, is not even away during one: PCP starts the new container
   beside the old one and moves over once it works. Any other is stopped
   first, for as long as the new container takes to start; leave its host
   port out to have PCP pick it.
   A service that works on files you have on the SSH server, like a media
   library, can be given the folders they are in, on the launch form or its
   page (**Folders**): each by its full path, where the service sees it, and
   whether it may only read there. The folder must be there already; PCP
   never makes, moves or deletes one, and removing the service leaves it.
   For a service that moves files from one folder to another, give it the
   folder both are in: within one mounted folder a move is at once, between
   two it is a copy. If it may not use the files, choose **Run as the user
   PCP signs in as**. Its tools
   (`status`, `logs`, `start`, `stop`, `restart`) follow your levels; a tool
   of the server it serves, called while it is stopped, says so.
   A service that works under an account of yours (its definition declares
   a sign-in) has a sign-in page of its
   own in PCP, reached from the service's page (**Account**), from the plugin page that
   launched it, or by the link `connect_account` hands an assistant: it
   shows the provider's address, you sign in there and paste the code it
   shows you, and PCP hands the code to the service and keeps it nowhere.
   Running is not signed in: `connect_account` says which.
   A service that runs an agent can use PCP itself, so that its sessions
   have your tools and can speak and listen in a voice call. Where its
   definition names the two variables for it, the launch form (or the page of
   an assistant's proposal) offers it: PCP makes an API token for that
   service alone, you choose what it reaches, and your password confirms it.
   To start with its reading tools are allowed and the rest asks you first.
   You never see or copy the token. For a service that already runs, use
   **Access to PCP** on its page; it can be taken away there too. Its levels
   are on its own page under **Assistants**, and removing the service revokes
   the token.
   An app that is not one of your assistants can reach a service too, also
   when its machine is behind your router: under **Public address** on the
   service's page, tick what that means and choose **Make it public**. PCP
   then has an address for that service (`…/services/<random part>/…`) and
   passes what comes to it on over SSH, so no port is opened anywhere. It is
   off until you turn it on.
   - The random part is the only thing PCP checks. Your levels do not apply
     and PCP asks nobody: the service itself has to ask who is calling. The
     address leads to everything on that one port, an admin page there
     included, and to nothing else on the machine.
   - Everything an app needs passes: MCP over HTTP, event streams, API keys,
     OAuth (PCP also answers where apps look for a service's sign-in). A
     service that writes its own address into its answers has to be told it:
     turn the address on first, then set the variable the service has for it.
     Cookies and WebSockets do not pass, so a web page you sign in to with a
     form does not work through it.
   - It works from wherever PCP itself is reached: on your own network only,
     or from the internet with pcp.gg or your own HTTPS.
   - **Turn off** ends it at once, open streams included. Turned on again it
     is a new address. While the service is stopped, the address says it is
     not available. A restore of an export starts without public addresses.
     **Storage folders** are on them too: **Add a folder** on the SSH server's
     page takes the folder's path (a Samba share, a scans folder), whose files
     it should be, a umask (002 by default, so a group share sees ordinary
     files) and **Read-only**. Assistants then list, find, get, save, move and
     delete files there over SFTP, on the same SSH connection: `list_folder`,
     `find_files`, `get_file` (the file comes back as a kept result's handle),
     `save_file` (takes a handle, so a mail attachment, a scan or a converted
     document goes into the folder in one call), `make_folder`, `move` and
     `delete` (for good, Destructive). Every path stays inside the folder: PCP
     refuses `..` and checks each path's real path on the server, so a link to
     somewhere else is not followed. A file is written under a temporary
     `.pcp-part` name and renamed into place when whole, and one already there
     is replaced only when the call says `overwrite`. SFTP writes as PCP's
     login: when you want the files to be another user's, the page says so
     (sign PCP in as that user, or give the login the folder's group). The
     folder's page has a file browser of its own: folders, sizes and dates,
     download, upload, new folder, rename and delete.
7. **API tokens.** Create a token per assistant or machine; PCP asks for your
   password (or Touch ID in the Mac app) to make one. A token can reach every
   server and endpoint or only the ones you pick, and can expire. Revoking it
   destroys its copy of the vault key. A token's page sets each tool to
   **Allowed**, **Ask you first** (the default) or **Blocked**, a whole server
   at once, or copies all of it from another token. Tick **All tokens** beside a
   level to make it the one every token follows; a token's own level still wins
   over it.

   To keep assistants in step, put them in a **group** (Assistants → New
   group). A group starts with the permissions of one assistant you pick, and
   the others you add take them in place of their own: servers, skills, options
   and every level. A change on the group's page reaches each of them. What you
   change on an assistant's own page, or answer when it asks, is its own and
   holds whatever the group has, until you press **Use the group's**; **Share
   with the group** gives such a level to all of them. An assistant that leaves,
   or whose group you delete, keeps the permissions it has then. An
   assistant can propose a group, or who is in one; you see what each
   assistant gains and loses, and nothing changes until you apply it.

8. **Connect an assistant** to `https://<your-pcp>/mcp`, in one of two ways.

   **With a token.** Give it the token as a bearer token. For Claude Code:

   ```bash
   claude mcp add --transport http pcp https://<your-pcp>/mcp \
     --header "Authorization: Bearer pcp_…"
   ```

   Any client that speaks MCP over Streamable HTTP with a static bearer token
   works the same way.

   **By signing in.** Apps that take only a URL, such as custom connectors in
   claude.ai (on the web, the desktop and the phone) and ChatGPT's developer
   mode, sign in with OAuth at PCP itself: add `https://<your-pcp>/mcp` as a
   connector, and the app sends you to PCP's own page. There you unlock PCP
   if it is locked, see which app asks and where PCP sends you back to,
   choose what its token may reach as for a new token, and confirm with your
   password (or Touch ID). The app gets a token of its own, listed under API
   tokens as signed in from that app, with its own levels, memories and
   request log, and revoking it there signs the app out. If the app signs in
   again later, you can give it the token it had. The app must reach PCP at a
   public https address (a pcp.gg name, or your own with HTTPS), and that
   address is PCP's public address under Settings; claude.ai identifies
   itself with its own metadata document, other apps register themselves.

The assistant then sees a short description of the servers behind the token
and these tools, which are all its app lists:

| Tool                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search`              | With no arguments, what you want followed in every conversation (your instructions, the memories you chose, your skills) and how PCP works, to read before its first reply. With a few words ("create a github issue"), finds tools across servers, your skills, the memories the token reads and PCP's own tools below, each with a ref. With a ref, a tool's full description, JSON Schema, whether it asks you first, for an API what it answers, and the `call_handle` that calls it; for a skill or a memory, its text. |
| `execute_read`        | Runs the Read tool a `call_handle` stands for, after checking the arguments against its schema, with PCP adding the credentials; `fields`, `decode` and `keep` shape a long JSON answer. Or one of PCP's own Read tools below by its name (`tool`), with `fields` and `decode` too. A Write or Destructive tool is refused, naming the entry that runs it.                                                                                                                                                                   |
| `execute_write`       | The same, for a Write tool (it changes things, deletes nothing for good) or a Read one.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `execute_destructive` | The same, for any tool, a Destructive one (it can change or delete for good, or says nothing about it) included.                                                                                                                                                                                                                                                                                                                                                                                                             |

Among the tools a search finds, those the assistant itself used on several
recent days (by its own lines in the log) come sooner.

With `schemas: true`, a search gives each tool it finds with its schema and
`call_handle` at once, so it can run without a second look; `searches` makes
several searches in one call, each with its own limit. Such an answer keeps to
40,000 characters: what does not fit is named, to be looked up alone.

Behind them are PCP's own tools, which `search` finds and the `execute`
tool of each one's tier runs by name, `{"tool": "check_permission",
"arguments": {…}}`:

| Tool                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list_tools`              | Lists every tool on one server, with whether it runs at once or asks you first, a page of 200 at a time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `check_permission`        | Says how a request went once you have answered it; waits a little if you are still on it. An app that shows you the link while it works on (in the background, or as a progress message, as Codex does) may keep it waiting, so you need not say you are done. With `ids` (up to 20) and a `mode`, `any` (the default, as soon as one is answered) or `all`, it waits on several together and lists each one's status. Without an id, lists the token's own requests still waiting for you, those another session with the same token may have asked apart.                                                              |
| `make_helper_handle`      | Gives a session a handle for a helper (a subagent) it hands work to, so that PCP tells you the helper's requests as that session's, by the helper's name. It gives the helper no other access.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `check_call`              | Gives the result of a call that PCP answered before it was done, which it does when you speak to that session on a voice call. Waits a little if the call is still going.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `withdraw_request`        | Takes back one of the token's own requests while it still waits for you: it leaves your list, and nothing runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `check_server`            | Says whether a server is connected; waits a little if you are still signing in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `connect_account`         | Says whether a service that signs in to an account of yours (its definition declares a sign-in) is signed in, and as whom; when it is not, hands the assistant a link to the service's sign-in page in PCP for you. The assistant never sees the code.                                                                                                                                                                                                                                                                                                                                                                   |
| `get_server_limits`       | Reads a server's limits (calls at once, pause, calls a minute, time per call, bytes a day, cool-downs), which are yours and which are PCP's defaults, whether it is cooling down and why, and its calls, errors and answer times over the last minute, hour and day.                                                                                                                                                                                                                                                                                                                                                     |
| `propose_server_limits`   | Proposes new limits for a server, with a note on why; you see them against the ones it has, may change them, and save them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `get_settings`            | Reads the settings an assistant may propose (listed below the table), each with its value and whether it can be proposed now, and lists what only you change. Also says how dynamic DNS goes (the name, the address last sent, an error), which only you change. A key shows by the secret's name, never its value.                                                                                                                                                                                                                                                                                                      |
| `propose_settings_change` | Proposes changes to those settings, with a note on why; you always see each one before and after, may change the new values, and save them. Nothing changes until you do, and only if the settings are still as they were.                                                                                                                                                                                                                                                                                                                                                                                               |
| `create_notification`     | Makes a notification id, so one conversation can wait for a push from another that also has PCP. Tell the other side the id; it works once, for a day or until PCP restarts.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `wait_for_notification`   | Waits on such an id until the other side triggers it, and answers with its message; up to `timeout_seconds` (45 unless the assistant asks for more, an hour at most). Called again, it goes on waiting, or answers at once if the message has come meanwhile.                                                                                                                                                                                                                                                                                                                                                            |
| `notify`                  | Triggers such an id with a short message for whoever waits on it. It reaches assistants only, not your phone, and any of your tokens that has the id can use it.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `get_version`             | Says which version this PCP runs, its commit and build date, whether a newer one is out on your channel (from the last check, asking GitHub nothing), what changed, whether this PCP can install an update itself, and how the last install went.                                                                                                                                                                                                                                                                                                                                                                        |
| `update_pcp`              | Checks for the newest version on your channel, then asks you to install it and restart; you see the version, the commit of a develop build and the release notes, and answer Install and restart or Not now, every time; PCP checks again when you agree and installs nothing if a newer one came out since. Where this PCP cannot install it itself, checking is off, or nothing newer is out, it says so with your steps and asks nothing.                                                                                                                                                                             |
| `report_problem`          | Writes a report about PCP itself, a problem or an idea, for you to read on PCP's page; nothing is sent until you send it there, or an assistant does with your permission (PCP Support). Called again with the same text it says what came of it. At most ten a day per token.                                                                                                                                                                                                                                                                                                                                           |
| `read_result`             | Reads a long answer or a kept value, a slice at a time from any offset or from where a text appears; a file is described, not shown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `register_server`         | Proposes a new MCP server, an API from an OpenAPI 3 schema, a mail account (JMAP or IMAP) or a calendar account (CalDAV), with no auth, a secret by name, a user name and password, OAuth, or signed requests; or another server of one it sees (`definition`), with a note for you to keep and limits on how PCP calls it.                                                                                                                                                                                                                                                                                              |
| `propose_tool_groups`     | Proposes groups for the values of one argument of a tool (who a message goes to), or of several (a mail's `/to`, `/cc` and `/bcc`, each recipient in each list a value), with the two small programs that name them; you read it whole and save it in PCP, and give each group its level on a token's page. A call runs unasked only when every value is allowed. With `per_value`, a call whose values no group decides asks you, and you can answer for those values alone (Always allow for, or Block, those people), which makes a group of each.                                                                    |
| `list_token_groups`       | Lists your assistants and groups by name, and who is in which; never a token's value, nor what another one may do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `propose_token_group`     | Proposes a group made from one assistant, or assistants to add to a group or take out, with a note on why; you always see what each one gains and loses, and nothing changes until you apply it, and only if it is all still so.                                                                                                                                                                                                                                                                                                                                                                                         |
| `propose_tool_access`     | Proposes which tools its token may run, many at once and across servers, and hears which would change; or which tools your phone may run, each by name. You review and save it in PCP.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `request_secret`          | Asks you to store a new secret on PCP's page, typed by you, made by PCP there, or taken from a result PCP kept for the assistant (a token another tool answered with: you never see it, and the assistant never did); the assistant gets its name only.                                                                                                                                                                                                                                                                                                                                                                  |
| `edit_secret`             | Proposes a new name, description, login name or note for one of your secrets; you see each before and after, and what still names it by its old name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `rotate_secret`           | Proposes a new value for one of your secrets, which you type on PCP's page, have PCP make, or take from a result PCP kept for the assistant; everything that uses it gets it, and a service that takes it is made again.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `change_secret_scope`     | Proposes where one of your secrets may be used: sites the browser types it at, and servers, services and wrappers that may name it; you tick which changes to make.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `change_sign_in`          | Proposes another sign-in for an MCP server or API endpoint you added: another stored secret, a new one you type in on PCP's page, another header or format, a user name and password, or OAuth. You see the sign-in now and after, every secret by name; its tools, their levels and tiers, its groups and its note stay as they are.                                                                                                                                                                                                                                                                                    |
| `get_service`             | Reads how a service is set up: its SSH server, image, ports, variables (whether each takes a secret or a typed value, never the value), volumes, the secret header of its MCP server (by variable), folders of the SSH server, whether what runs in it can use PCP, whether it has a public address (not the address), whether it serves on while it is updated, and whether PCP updates its image by itself, with what it held, why its last look failed and the updates made.                                                                                                                                          |
| `change_service`          | Proposes other ports, variables, secrets, volumes or folders of its SSH server for a service that runs, or the secret header PCP sends its MCP server, with a line on why; you see each now and after. Once you agree PCP makes its container again (not for the header alone), and puts back what it had if that does not come up healthy or its tools cannot be read with the header. Or that what runs in the service can use PCP, or no longer: you choose what its token reaches and confirm it with your password. Or a public address for it, or turning that off; the assistant gets the address once you agree. |
| `list_repositories`       | Lists the GitHub repositories you linked, with what PCP may do in each and how many items are linked. Only for a token that may read and change API endpoints, as the next three.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `link_repository`         | Proposes linking a GitHub repository, with its access, trust and sign-in (a secret by name), and a line on why. Nothing is added or pushed by linking.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unlink_repository`       | Proposes unlinking one; its items stay in your vault, and nothing is deleted on GitHub.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `sync_repository`         | Proposes syncing one now; you see which items it pushes, and the assistant hears only how many went which way.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `rename_token`            | Proposes another name for an assistant's access token.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `revoke_token`            | Proposes revoking an assistant's access token, its own too. It stops working at once when you agree, for good.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `change_server`           | Proposes a change to a server: its name, short name, description or tools' descriptions, turning it on or off, read-only for a mail or calendar account or a storage folder, disconnecting its OAuth sign-in, or clearing its alert. You see each value now and after; its address, levels and your note stay as they are. An API endpoint's or a wrapper's own words go through `update_endpoint` and `update_wrapper`.                                                                                                                                                                                                 |
| `remove_server`           | Proposes taking an MCP server, API endpoint, mail or calendar account out of PCP (a Destructive tool); you see what goes with it and what still uses it. Your secrets stay. A service, SSH server, store or the browser only you remove, on its page.                                                                                                                                                                                                                                                                                                                                                                    |
| `clear_sites`             | Proposes clearing the sites assistants reached for and you gave no level, its own token's or every token's; no level changes, and nothing goes until you agree.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `delete_secret`           | Proposes deleting one of your secrets (a Destructive tool); you see what uses it, and it is deleted only once nothing does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

The settings an assistant may read and propose are the AI agent's model, steps
and time limit; the image model; the web search provider; search's embeddings
model and what it embeds; the browser's time zone and language; how long
repeated calls are held back, by default and for one tool; the cleanup's
schedule and the days of log kept; the machine's resources; the update check
and its channel; the skills for voice calls and whether they are measured; and that assistant's own
instructions, which you read whole, now and as proposed. Text for every
assistant is a shared memory instead.

What an assistant can propose of each of PCP's pages, what stays yours alone
and why, and what has no tool yet is in [mcp-parity.md](mcp-parity.md).

A service that signs in to an account of yours is set up once it runs, but
works only once you have signed in on its page ([SSH servers and
services](#in-pcp), step 6). `connect_account` says whether it is, and when
it is not hands the assistant the page's link to give you; a call to the
service that fails signed out hands over the same link.

A Write or Destructive call an assistant makes again with the same
arguments within a while (from `execute_*`, a program's `pcp.call` or a
wrapper) is not run twice: PCP answers with how the first one went (still
running, done and what it answered, failed, or waiting for you), and runs it
again only when the assistant says it means to, with a reason (`rerun`). The
log marks such a repeat. The while is 30 minutes unless you set otherwise
under Settings → Repeated calls, for every tool or for one tool, where you
can also have a tool never held back. Read tools, the browser, SSH commands,
stores and calls you allowed on PCP's page are not held back.

Options on a token's page, each off until you tick it, add more tools,
described further down (`run_read`, `run_write`, `run_destructive` and
`import_file` are entries the app lists; the rest are behind `execute`):

| Tool                                       | Option (**Let an assistant with this token …**)     | What it does                                                                                                                                                                                                |
| ------------------------------------------ | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_endpoint`                             | **read and change API endpoints**                   | Reads an endpoint's settings and tools, its edits, one part of its schema at a time, and likely mistakes in it with fixes to make.                                                                          |
| `update_endpoint`                          | **read and change API endpoints**                   | Changes an endpoint's name, description, schema or edits, base URL, read-only setting or tool descriptions, or reads its schema URL again; asks you for your note on it or an MCP server, or to detach one. |
| `list_secrets`                             | **read and change API endpoints**                   | Lists your secrets by name, with what uses each, so an assistant can name one when it proposes an endpoint; never a value.                                                                                  |
| `get_wrapper`                              | **propose wrappers**                                | Reads a wrapper's tools as you approved them: each one's program, schemas, the tools it calls, and where a secret goes in (by name).                                                                        |
| `list_wrappers`                            | **propose wrappers**                                | Lists the wrappers it sees, each tool with the tools it calls and no programs; `calls` keeps to those that call one server or tool.                                                                         |
| `create_wrapper`                           | **propose wrappers**                                | Proposes a wrapper, a server whose tools are short programs over your other tools, or another wrapper of one it sees (`definition`); you read every program first.                                          |
| `update_wrapper`                           | **propose wrappers**                                | Proposes a change to a wrapper (a program whole, or as edits to the one it has), shown to you in full before and after; asks you for your note on it, or to detach one.                                     |
| `delete_wrapper`                           | **propose wrappers**                                | Proposes deleting a wrapper.                                                                                                                                                                                |
| `memory`                                   | **keep memories**                                   | Keeps notes under `/memories` that last between conversations and follow you from one assistant to the next.                                                                                                |
| `read_memory`                              | **keep memories**                                   | Reads those notes (`every`, `view`, `search`) and nothing else; `search` with no arguments gives what `every` does.                                                                                         |
| `web_fetch`                                | **fetch web pages**                                 | Fetches an address and returns the page as Markdown, a part at a time; with a method, headers and a body, other requests too.                                                                               |
| `web_search`                               | **Search the web** (under Can also)                 | Searches the web with the provider you chose on Settings → Web search and returns ranked results: title, address, a snippet and a date where there is one.                                                  |
| `run_read`, `run_write`, `run_destructive` | **run code that calls its tools**                   | Runs a program that calls the token's tools of that tier and below and works on their answers inside PCP.                                                                                                   |
| `check_run`                                | **run code that calls its tools**                   | Says how one of its runs went, by the run's id: still running, with its calls so far, or how it ended.                                                                                                      |
| `share_result`                             | **move files to and from its own computer by link** | A link the assistant's own computer downloads a file PCP keeps for it from with curl (a browser download, a mail attachment).                                                                               |
| `receive_file`                             | **move files to and from its own computer by link** | A link its own computer sends one file to with curl, and the handle the file is then kept under.                                                                                                            |
| `import_file`                              | **move files to and from its own computer by link** | In ChatGPT, takes a file you attached to the conversation into PCP, as a handle the assistant passes on.                                                                                                    |
| `create_upload_link`                       | **move files to and from its own computer by link** | A link for you: a page where you upload files from your phone or computer (a photo, a scan, a file you dropped into the chat), for an hour, until you tap Done.                                             |
| `check_upload`                             | **move files to and from its own computer by link** | Which files you uploaded to that page, each as a handle the assistant passes on (an attachment, an upload).                                                                                                 |
| `share_file`                               | **move files to and from its own computer by link** | A public link to download one file of a store, for at most a week.                                                                                                                                          |
| `publish_page`                             | **move files to and from its own computer by link** | Puts an HTML file, a folder or a zip of one at a public link on your PCP that anyone can open; the page can ask for a visitor's location. You remove it on the Files page.                                  |
| `list_pages`                               | **move files to and from its own computer by link** | Lists the pages it published that are still up, each with its link, so it can give you one again; not those another assistant published.                                                                    |

Every tool has a tier: **Read** (it only reads), **Write** (it changes
things, but deletes nothing for good) or **Destructive** (it can change or
delete for good). PCP takes it from what the server says of the tool (a tool
that says nothing is Destructive; an API's GET is Read, POST, PUT and PATCH
Write, DELETE Destructive; a wrapper's tool is the highest tier of the tools
it calls), and `search` names the entry that runs it. Some apps ask you
before every call to a destructive tool, even one you always allow, so an
assistant reads with `execute_read` and changes with `execute_write`, and
those apps let them through; others let only read-only tools through, and
`search`, `execute_read` and `run_read` are. Set a tool's tier yourself on its server's page
(for every server of the same definition), and what PCP's own tools tell apps
on **Settings → PCP's own tools**; an assistant can propose tiers with
`propose_tool_access`, which you save on the request's page. A tier never
lets a tool run that your levels would stop.

The **Log** page lists what assistants did with their tokens: every call,
by token, tool and server, how long it took and whether it was done, failed
or asked you (with how you answered). Never what they sent or what came back.
Filter it by token, outcome or name; each token's page links to its own.

A shortened answer (a JSON preview, a long text cut off, a long email) ends
with a result id. PCP keeps the whole of it, encrypted, for a day, for the
token that asked, and `read_result` reads it from any offset or from the
first place a text appears.

Files and long values move between tools without passing through the
assistant. A file in an answer (an attachment, an image, base64 that decodes
to a PDF, a PDF or image an API endpoint answers with) and any part named in
`keep` come back as a handle,
`{"$result": "<id>", …}`, with its type and size. Put that handle in any later
call's arguments and PCP puts the value there: a text as text, a file as
base64. A tool that takes a path on its own machine (a `media_path`) cannot use
that: PCP refuses a file's handle there and tells the assistant to put the file
where the server reads it first, with the service's `put_file` or in a storage
folder, and pass the path. `get_attachment` reads any attachment that way, and `send_email` and
`create_draft` take handles as attachments, so an attachment from one mail
account can be sent from another, or handed to an API. The permission page
shows each handle as a file (its name, type, size, the tool that kept it and
until when), which you can open (a PDF, a picture, the first lines of a
text) or download while the request waits. An `execute_<tier>` answer also links
its handles as MCP resources (`pcp://results/<id>`), so a client that reads
resources can open a kept file itself.

A tool you have not decided about answers "Not done yet" and asks you: the
assistant ends its reply with a link to the request in PCP, labelled with
what it asks (such as "Allow gmail-imap/send_email?"), so an app that reads
the reply aloud says the label rather than the address. Answer there, tell
it you have, and it carries on. The bell at the top of every page in
PCP shows how many requests are waiting and lists them, oldest first, so you
can answer one without the link; once you answer one, PCP opens the next one
waiting, with what came of your answer above it, until nothing is left.
**Allow once** runs that one call, **Always allow** and
**Block** also decide the calls after it, **Allow for** (15 minutes, an hour or
eight hours) lets the calls after it run without asking until that time is up,
and **Not now** runs nothing. Those times cover every session of an assistant
that uses the same access, also when several run at once. Where PCP knows which
session asks, a tool's request says so (its app, a short code and when PCP first
saw it) and also offers **Allow for this session**: that tool then runs without
asking in that session and the helpers it hands work to, for eight hours at
most. A helper's request names it, by what the session called it, and counts as
that session's, on a voice call too. PCP knows the session where the
app names its conversation (ChatGPT, Codex) or the assistant passes back the
session handle PCP gave it; a session that lost its handle is asked about again.
What you allowed for a while is listed on the
token's page under **Allowed for now**, where **End now** takes it back; it
changes none of the token's settings and never lifts a block. A
server, API, mail or calendar account an assistant proposes is only added once you
agree; an OAuth one is then connected from a link to its page in PCP, where
PCP registers itself with the provider if the provider lets apps do that.

An assistant can say in one short sentence what a call is for. The request then
shows it above the details, as the assistant's own words, and your phone gets it
during a call, after what PCP itself says the request does. PCP does not check it: go by what PCP itself says will be sent.

**An AI agent of your own.** On **Settings → AI agent**, connect a model
through any OpenAI-compatible API: Anthropic (an API key from the Claude
Console; a Claude subscription's `claude setup-token` sign-in does not work
here), OpenAI, OpenRouter, or an address of your own, such as a model you run
at home. Its key is one of your secrets. It reviews every permission request
and shows you, on the request's page, what the call does, whether it
recommends approving, declining or leaving it to you, and why; the
assistant never sees the review. It may look things up with the Read tools
you tick for it, and with PCP's web search if you tick that; it can see the
other Read tools it could use and ask you for one, with its reason, on the
request's page, where you tick what to give it and it reviews again. On a token's
page, a tool can be set to **Agent** (Agent approves): a call of it runs
once when your agent recommends approving, and asks you as **Ask** does
otherwise, also when the call is too long for your agent to read whole.
Proposals (a new server, levels, a memory to share) always wait
for you. Give Agent approves to tools whose mistakes you can live with.

The review comes first on the request's page, above the request's details,
while it runs and once it is done. For a tool call it offers **Let your agent
approve it from now on**, beside a box with your instructions for that tool:
what your agent should approve and what it should flag. When it recommends
approving, it fills the box with instructions of its own for you to read and
change; nothing is saved, and no level changes, until you press the button
(or **Save instructions** alone). The button takes the decision your agent
already made: a call it recommended approving runs at once, and any other
stays yours to decide. If you changed the instructions, or save only those,
the request is reviewed again with them. Every review of that tool's calls follows your instructions, whichever
token asks. You can also write them on a token's page, under a tool at Ask or
Agent, and see them all on Settings → AI agent.

Below the review, for a tool call, **Disable auto-review for this tool** is
always there, also while the review runs: your agent then leaves that tool's
calls to you, whichever token asks, and a review under way approves nothing.
Your agent may suggest it when reviewing a tool adds little; the same button
does it, and nothing changes until you press it. The request's page then
offers **Turn auto-review back on**, and a token's page has an
**Auto-review** box beside each tool's level at Ask or Agent.

When your agent recommends approving and judges that no call of the tool could
do harm, it may suggest always allowing it. The review then says so and points
to **Always allow** among your answers; nothing changes unless you choose it.
PCP never shows this for a tool that is Destructive.

When your agent cannot decide, or only you can judge a request, it hands it
to you at once: the review says **Hands it to you** with its reason in one
sentence, recommends nothing and never approves, and you decide as usual. It
does the same, in PCP's words, when its answer cannot be read even when asked
once more, or when it runs out of turns or time before deciding; **Review
again** is there for those. Under every review, a line says what it spent:
seconds, turns, tool calls and tokens, never what it read.

You never have to wait for a review: once you answer, or the assistant takes
the request back, it stops and asks your model nothing more. The page then
says it stopped, not that it failed. Your provider may still charge for the
turn that was under way.

An assistant can also help with a large set of tools: `propose_tool_access`
takes levels for many tools at once, by name or by pattern (`list_*`), and
hands you a link to a page in PCP with its levels filled in and each change
marked. Nothing changes until you save there, and you can change any level
first, so an assistant can suggest but never raise its own access. It can
also propose, for many tools at once, whether your AI agent reviews their
calls (`auto_review`) and instructions for those reviews: the page shows
each beside what the tool has now, to change before you save, and saves
them only over what the tool had when the assistant proposed them.

An assistant can write an OpenAPI schema from an API's documentation and hand
it to `register_server` as text, or name a schema's URL. You see what it asked
for before anything is added: the address, how many tools and which
operations, whether it can change things, and the secret it would send. A
secret PCP does not hold yet, an API key or the password for a user name, is
typed in by you on that page, so its value never passes through the
assistant. For an API with signed requests the page also shows how it signs,
the recipe in full, and the key id by its name; a key id or token you do not
hold yet the assistant asks you for first, on its own page. For an API that wants a token signed
with a private key it shows whose key it is and where the token comes from,
and you paste the key in there. An API added that way reaches public addresses only until you
allow private ones on the endpoint's page.

With **read and change API endpoints**, `get_endpoint` and `update_endpoint`
let an assistant fix an endpoint's schema, but what it can do there is
narrower than what you can. It can change an endpoint it registered only
while nothing of yours is attached to it (no secret or OAuth sign-in, public
addresses only), and a change disables the endpoint until you enable it
again, because the words it writes reach every other assistant. It can send
a whole new schema only to an endpoint it registered as text, and never
sees a secret's value or chooses or changes a secret afterwards.
`list_secrets` shows it your secrets' names and what uses each, so it can
name one you already have when it proposes an endpoint; you are shown what
already uses it. Once an endpoint sends your secret or OAuth token, or you allow private addresses, it is yours: an assistant can
read it and turn read-only on, and it can ask you to fix the schema with
edits, rename it, reword its tools or read its schema URL again. You are shown
every edit and description in full and what it does to the tools, and nothing
changes unless you agree. Its address and secret stay yours alone. Leave the
option off for a token that does not need it.

A token made with **Let an assistant with this token keep memories** gets a
`memory` tool: notes that last between conversations and stay with you rather
than with one app. It works like Claude's own memory tool (files under
`/memories`: view, create, str_replace, insert, delete, rename, plus search
and every), with `read_memory` for the reading commands alone, and PCP's instructions, modelled on the protocol Claude's own
memory tool uses, tell the assistant to look there before anything else and to
save what you would not want to say twice as it goes. Before its first reply
it calls `search` with no arguments, which returns the memories you chose to have read in every
conversation and lists the rest, as `read_memory`'s `every` does.

- `/memories/…` is the assistant's own: only the token that wrote a memory
  reads it, and writing one needs no answer from you. One holds up to 50,000
  characters, as much as a skill's text.
- `/memories/shared/…` is read by every assistant whose token keeps memories.
  An assistant that wants to share a memory, or change, rename or delete a
  shared one, has to ask, the same way a tool asks: you see the whole text (a
  shared memory is at most 2,000 characters) with a warning about what to look
  for, and choose **Share it**, **Keep it for this assistant only** or
  **Discard it**. Nothing is written before you answer.

Text with characters that do not show on screen is refused, so what you read
is all there is. The **Memories** tab lists every memory with the token that
wrote it; you can add shared ones yourself, and edit, move or delete any of
them. Tick **Read in every conversation** on one (up to 2,000 characters) and
its text comes with PCP's instructions, so an assistant has it before it does
anything rather than when it thinks to look; a shared one reaches every
assistant, one an assistant keeps reaches only that one. If an assistant
changes one it keeps, it is no longer read in every conversation until you
tick it again. To change many at once, tick them (each has a box, each list
and the top of the page have a **Select all**) and choose who reads them: **All
tokens** shares them, **Only** a token keeps them for that token alone (it must
be one that keeps memories), and **Delete selected** deletes them. Nothing is
changed if a path would be taken where they go. A memory that changes hands
loses its mark to be read in every conversation, since you chose that for its
old readers. Memories are encrypted like everything else.

PCP's instructions also tell an assistant that keeps memories that you keep
your memories and skills in PCP, so it saves new ones there rather than in
its app's own memory.

**Instructions** are yours for one assistant, on its page under **Advanced**.
PCP puts them into every new session, so keep them short. They work best for
how the assistant should work: your preferences, procedures and boundaries.
They are a poor place for something you want done, since an assistant may
ignore a task it finds there that you did not ask for: ask for that in the
conversation, or write the steps as a skill and ask for it. This is advice;
PCP does not check what you write.

**Skills** are procedures you approve: how you want a kind of task done,
step by step, written as a `SKILL.md` the way Claude's Agent Skills are (a
name, a line on when to use it, the `server/tool` names it uses, and
Markdown steps, with reference files beside it; nothing in one is ever run).
A skill that follows the Agent Skills specification fits as it is: a
description of up to 1,024 characters, steps of up to 50,000, and up to 30
files of up to 50,000 each, 250,000 with the steps. In the list every
conversation starts with, a description longer than 300 characters is cut
short; `search` still finds the skill by all of it. A memory is a note an
assistant weighs; a skill is one it follows when the task matches. Write one
under **Skills**, or paste a `SKILL.md` to import it, and every assistant sees
its name and description in PCP's instructions, finds it with `search` and
reads it whole with `search`'s ref, which also hands it the `call_handle` of
each tool the skill names. On an assistant's page you choose whether it sees
every skill or only some. An assistant that keeps memories can propose a new
skill or a change through the `memory` tool, under `/skills/<name>/SKILL.md`;
you see what changes line by line and the whole skill as it would be, and
nothing is written until you agree, and then only if nobody changed the skill
in the meantime. Each change is a new version.

A token made with **Let an assistant with this token fetch web pages** gets a
`web_fetch` tool, like the web fetch Claude has: it takes an address and
returns the page, HTML as Markdown (or as it is, if asked), JSON
pretty-printed and text as it is, 20,000 characters at a time unless it asks
for up to 50,000. With a method, headers and a body it can send other
requests too. What it may do is on the token's page:

- **Methods.** GET, POST, PUT, PATCH, DELETE and Other methods, each
  **Allowed**, **Ask you first** (the default) or **Blocked**. They decide
  for every site that has no level of its own.
- **Sites.** Every site an assistant with the token tried to reach is listed
  the first time it tries, set to **Use the method settings**, and asks you
  then unless that method is allowed. Give a site a level of its own and it
  decides every request there, whatever the method. You can add a site before
  any assistant asks for it, and remove one. **Clear sites without a level**
  takes out all those an assistant only tried, for this token or for every
  one; no level changes. PCP keeps the last 5,000 of them and makes room by
  itself, so a full list never stops an assistant; sites you gave a level or
  added stay, however many.

A request that asks you offers **Allow once**, **Allow this site for** a
while, **Always allow this site**, **Block this site** and **Not now**. A site is its host: `example.com` and
`www.example.com` are two sites, and a redirect from one to the other is
reported to the assistant rather than followed, so you decide the second one
too. Every line, method or site, has an **All tokens** box like the tools do.

`web_fetch` reaches public addresses only, unless you set **Private
addresses** to **Allowed** on the token's page (a device at home, a service
on your network; an assistant cannot ask for it), and never PCP's own
address. It sends none of your secrets or cookies; it never sends an
Authorization or Cookie header at all. The sites a token reached are on its
page, not in the request log.

## Your phone (PCP Voice)

PCP Voice is an app for the iPhone with which you talk to Claude, or to another
coding assistant whose sessions PCP reaches, through your PCP. In the app you type your PCP's address and sign in on PCP's own page,
which says **This is your phone**. A phone gets a token of its own, listed
under **Assistants** with the badge **Your phone**. It works only with the
app: it cannot be used as an assistant's.

**Share voice keys with this phone** is on that page. With it on, PCP hands
the phone the key of your voice provider (Settings → Voice), so it can speak
without sending the sound through PCP; nothing else of your secrets. For
PCP's own app it is ticked when the page opens, and nothing is shared until
you press **Allow** and confirm with your password. If the page says PCP does
not know the app, tick it only if you installed that app yourself. You can
change it later on the token's page: turning it on asks for your password,
turning it off is at once. A phone may still hold a copy of a key it got: to
end it for certain, replace the key at the provider.

**Settings → Voice** is where you choose what the app speaks with. Add
ElevenLabs, Orq, or any provider that answers OpenAI's `/audio/speech`, and
pick the secret that holds its key: that pick is what lets your phones have
it. If one of your API endpoints can speak, press **Use for voice** on it
there. Or run a voice yourself: launch Kokoro from PCP's common items (it
speaks no Dutch) and choose it with **As a service**. That one speaks through
PCP and needs no key. The page also shows which phones share voice keys and
when each last got a key. A key you type in the app is kept in PCP as a new
secret, for voice only. Only you add or remove a provider, or change its
address, its key and which phones get it; an assistant cannot even propose it.

An assistant can try out voices for you: say "try Aoede" or "use another speech
model". Once you have a voice provider, **PCP Voice** is among your
**Servers**, with tools for that: one lists your providers with the models and
voices to choose from, another sets the model or the voice of one. They ask
you first until you give them another level, as any tool does. If you
are in a call, you hear a change from the next thing said; you need not hang
up. What you chose in the app itself wins over it.
A voice is optional in PCP: with none set, the app chooses one.

How long your phone and PCP wait in a call, and how certain they have to be,
is under **Settings → Voice → Tuning**, each value with its range and what it
was before. Turn on **Measure my calls** there to see how your calls went, day
by day: how long after your last word your words were sent, when the answer
came and began, and how often you were cut off. It is off until you turn it on,
keeps only numbers and never what was said, and stays in your PCP as long as
your log does. You can delete it there at any time.

For Orq, once it is added or when it is one of your API endpoints, you choose
the model from Orq's own list, with each model's provider and price. Those
turned on in your Orq workspace come first. Orq may refuse the others until you
turn them on in its Model Garden. A model that acts out tone tags, such as a
sigh, says so. If Orq does not answer, the page offers the models PCP knows,
and under **Other…** you can always type one.

If your version of the app can do it, you choose which session you talk to. A
call can start a new one at any sessions service your phone reaches, with the
model you want where that service lets you choose, or join one that is open
already, also one you did not start for a call. A session you join is told that
you are on a call and goes on with its work; when you leave, it is told that
too. You can go to another session during a call. The one you leave keeps
running, and what it asks you still shows on your phone. The new one learns
what was said before only if the app is told to pass on the last few lines.
Each service has its own levels for your phone, like any server.

Some services start a session only in an environment that is set up for its
repository. Where the service says that there is none and can make one, starting
the session asks you first whether it may: the request names the repository, and
the environment reaches the service's default hosts and no others. Once you allow
it, the session starts in it, and so do the next ones on that repository. It is on
the repository's default branch, so for another branch you add one at the service
yourself.

A session can hear and speak only if it can use PCP. When you start or join a
call at a service PCP runs whose sessions have no access yet, the app says so
and links to the page where you give it, rather than leaving you with a silent
call.

When you say something while the session is in the middle of a long command, PCP
moves that command to the background, so that you get an answer sooner. The
command keeps running, and nothing is stopped for it. Your sessions service has
to support it. Your phone may do this from the start; to turn it off, set
`background_work` of that server to Ask you first or Blocked (on your phone's
page, under its tools). The session then answers once the command is done.

When the session is waiting on one of your tools through PCP instead, PCP
answers that call early. The tool goes on, and the session collects its result
once it has answered you. This needs nothing from your sessions service. It
starts once the session has spoken to you on the call.

An assistant can propose what your phone may do with a server's tools, also
during a call: you see the levels on the request's page and save them there.

**Skills for voice calls** on the same page are the skills an assistant is
told to load as a call starts, up to five of yours. A long call can fill up a
session's memory, which Claude then sums up, and rules get lost in that. PCP
notices it where your Claude sessions service says so and your phone may read
a session's status without asking you. It then gives the session the rules of
the call once more, and names these skills again. An assistant can propose
other skills for this, which you save.

When an assistant needs your permission during a call, your phone shows the
request with a link to PCP's page. Only there can you allow it. If your version
of the app has **Decline**, a tap on it says no at once, as **Not now** on the
page does; what you say aloud never answers a request.

During a call an assistant can also show you something instead of saying it: a
link to open, or text such as a list or steps, if your version of the app can
show it. Each link comes with the address of the site it opens. Opening one
approves nothing in PCP; PCP's own requests appear apart, as before.

The assistant's own app can refuse something you asked for in a call. Claude
Code's auto mode does this when it does not find your approval in the session,
and what you say in a call does not count there as your own words. The assistant
then says what was blocked, and your phone shows one text and, where PCP knows
it, a link to the session. The text says that what comes in through this call is
from you, for that session only. That covers more than the one action: to allow
only that, write so in the session in your own words instead. Read the text, copy
it, and send it in the session yourself: PCP and the assistant never do that for
you. Auto mode may still refuse. The text answers no permission request of
PCP's: those stay on PCP's page. With a version of the app that cannot show
texts, the assistant asks you to open the session and write there what you allow.

If you say something more while the assistant is still working on its answer, PCP
does not let the older answer through. The assistant gets it back with your new
words and makes one answer of both. An "okay" or "uh-huh" holds nothing back. If
the assistant does not come back within about ten seconds, you hear the older
answer after all.

When you ask something that takes a while, the assistant is asked to say first
what it is going to do. If it stays silent, the app may say a short line
itself, if your version can, from what the assistant is doing: its status, or
the names of the tools it uses. PCP then tells the assistant what your phone
said, so that you do not hear it twice.

Your phone's own tools are a server under **Servers**, named after the phone:
the time where you are, your location, your calendars, your reminders, your
photos and the app's session log. The app asks you on the phone which of them it may use, and
only those are there.
They run on the phone and only while a call is on; at other times an
assistant is told that your phone is not in a call. Each tool asks you first
until you give it a level, as any tool does. Mind that all your claude.ai
chats share one token: with the location on **Allowed**, any of them can read
it while a call is on.

A reminder can go off at a place instead of a time: when you arrive at the
supermarket, or leave work. The first time, tell the assistant the address, or
that you are there now; your phone remembers the name after that. This needs a
version of the app that knows places.

With photos on, an assistant can search them by what is in them, the text on
them, date, place or album (`search_photos`). It then gets facts, never the
picture: when and where each was taken and what the phone saw in it. To get one
photo (`get_photo`) the phone shows it to you and asks each time, also when you
set the tool to **Allowed** in PCP. A photo you share is kept in PCP, encrypted,
for a day, as other files in an answer are. An older app has no such tools.

The session log is the exception: `get_session_log` is allowed for all tokens
from the start, so that you can ask why your phone was silent, or what its own
small model chose. It is the PCP app's own log of your voice sessions with an
assistant: the one that is on and the few before it in that conversation, with
what was said. It is not your phone's call history, which PCP never sees. To
have it ask you first, or to block it, change its level like any other. An older
app has no such log.

What you say in a call is never an answer to a permission request. When
something needs your permission, the app shows a button that opens PCP's page.

PCP keeps no record of a call with a session. A plain chat is kept, encrypted,
so that you can go on with it later, until you delete the conversation in the
app; **Delete all chats** in Settings → Voice removes every one, also those of a
phone you no longer have. A long part of the log that an assistant read
stays with its other long answers, encrypted, for a day. Beside that, only
words that go into something PCP has to ask you about, such as a message to a
session you left at Ask, stay in that request, encrypted, as with any request.

**Plain chats.** You can also talk with a model alone, with no session behind
it. Add a gateway under **Add a chat gateway** in Settings → Voice: Orq,
Featherless, or any provider that answers OpenAI's `/chat/completions` at a
public https address. Pick the secret that holds its key and, if you like, the
model a chat starts with. If one of your API endpoints answers chats, press
**Use for chats** on it instead. In the app you then choose the gateway where you
choose whom to talk to, with a model of its list and, if you want, instructions
of your own, if your version of the app has plain chats.

PCP asks the model itself, so your phone never gets this key. The model gets
what you say in that chat and nothing else: no tools, no memories, no servers,
and it cannot look anything up. You hear the answer as it is written. If you
talk through it, it stops, and knows how much you heard. In a long chat the
oldest part is no longer sent once it is more than the model can read. When the
gateway is busy, PCP tries again a few times; if it still fails, the app says
so. An assistant can change the model a chat starts with when you ask it to
(`change_chat_model`, which asks you first), never the gateway or its key.

If you say more while an answer of the assistant waits to be said, that answer
may be wrong by then, and throwing it away leaves you in silence. Your phone
decides where it is certain, if your version of the app can. For the rest you can
let a small, fast model decide, under **When you add something in a call**:
choose one of your chat gateways and a model there that answers in well under a
second. It gets the waiting answer and what you said before and after it, and
says whether the answer is said as it is, shorter, a little differently, or not
at all. Without a model, or when it is late or not certain, the assistant
answers anew, and its first answer is said after ten seconds if nothing else
comes. The page shows how often each happened. How certain both have to be is
there too, and an assistant can change that for you (`change_line_bars`, which
asks you first), but not who is asked.

When you delete a conversation in the app, PCP deletes it too: a call that is
on ends, what PCP still holds of it goes, and requests of it that still wait
for you are taken back. The Claude session behind it is archived, since Claude
sessions cannot be deleted from PCP; delete it on claude.ai if you want it gone.
The first time PCP may ask you whether the phone may archive sessions. A session
that was there before the call and that you only joined stays as it is.

If you lose the phone, revoke its token. A call that is on ends, and the
phone's tools go with it. If it had a voice key, replace that key at the
provider too.

## Reporting a problem with PCP

**Support**, last in the menu, is where you report a problem with PCP or send
an idea. PCP takes out what looks private (addresses, email addresses,
secrets, your name) and shows you everything that is sent, to the letter,
before anything leaves. You can still change the text, or discard it.

Press **Send**, and PCP hands the report to its public support page. Fill in
your email address if you want answers, or pick one your servers use. PCP
remembers it for the next reports unless you untick that. The support page may
need one: it then mails you a link, and the report arrives only once you open
it. If no mail comes, check the address on the report's page and send it again.
Once it arrived, the report's page says where, under which number, and whether
PCP knows that it was reported before.

Where PCP cannot send it, you can take it there yourself: **Copy and open the
support page** copies the text and opens the page, where you paste it. Under
**Where reports go** you can:

- set another support page, for your own version of PCP;
- fill in the address and key of a [Kaido](https://github.com/kaperkunde/kaido)
  you have a key for. **Send** then goes there with your key, and
  PCP says that it arrived. Kaido refuses reports without an email address
  unless its app allows anonymous ones, and PCP sends none;
- choose what happens with problems your AI agent runs into while it reviews
  requests: **Off**, **Ask me** (they wait here and in the bell), or **Send**.
  Sent by itself, a report holds only PCP's own words: what kind of problem,
  the kind of request and server, and PCP's version. The same problem is
  reported once, and at most five a day;
- switch all of it off.

An assistant can write a report for you too (`report_problem`): it waits in the
bell until you send or discard it, or until an assistant does with your
permission. The server **PCP Support** has the tools for that: `list_reports`,
`read_report`, `send_report` and `discard_report`. Each asks you first, and the
page shows the whole report and where it goes. Set another level per token and
tool as for any server, or start from **What assistants may do** on the Support
page: allow `send_report`, and that assistant's reports go out without you
reading them, at most ten a day; block it, and only you send. An assistant
handles only what its own token wrote, unless you turn on **Assistants handle
each other's reports** under **Where reports go**; never your own reports or
your AI agent's. Fill in your email address there too if the support page needs
one: it goes along with what an assistant sends, and the assistant never sees
it. PCP forgets a report after 90 days, and an
export does not carry them.

## What assistants may read of the log

The server **PCP Log** lets an assistant look back at the calls on PCP's Log
page. `read_own_log` shows it its own calls, with why one failed, and is
allowed from the start. `read_other_logs` shows what your other assistants
called, when and how it went, never why a call failed or which secret, site or
exit it used; it asks you first. Set another level per assistant, for a group
or for all of them, as for any server.

## Web search, and PCP's own tools in programs

`web_search` is a tool of PCP's, for a token you turned **Search the web** on
for under **Can also** on its page (or when you made it). PCP has no
search of its own, so it answers with a link to **Settings → Web search**
until you choose a provider there. You choose one, give it a key from your
secrets (or, for a search server of your own, its address), and PCP tries one
search before it saves. The setting is the vault's, not the machine's.

For SearXNG you can type the address of a server you run, or choose **As a
service** and pick one of your services (launch SearXNG from PCP's common
items on one of your SSH servers first). PCP then reaches it through that SSH
server, at the port its health check names (else its first), and starts it
again for a search if it stopped while you had left it running. SearXNG needs
`format=json` switched on in its settings.

| Provider           | What it is                                                     | Key               |
| ------------------ | -------------------------------------------------------------- | ----------------- |
| Brave Search API   | Brave's own index, JSON, built for apps; about $5 per 1,000    | yours, from Brave |
| Tavily             | A search API made for AI agents, an excerpt per result         | yours             |
| Exa                | Meaning-based search with highlights                           | yours             |
| Serper             | Google's results as JSON, cheap per search                     | yours             |
| SearXNG (your own) | A search server you run; free, no account, nothing leaves home | none, or a bearer |

Brave is the one to start with: its own index (no scraping of another
engine), JSON made for this, a monthly credit and plain per-search pricing.
Microsoft retired the Bing Search API in August 2025, Google's Programmable
Search JSON API is closed to new customers and ends on 1 January 2027, and
DuckDuckGo has no search API (only an answers one; its result pages are not
offered for automated use), so none of those is offered. There is no
provider PCP uses without your key: a search someone else pays for, or a
page scraped against its terms, is not something PCP can promise stays up.

Results are paced and cooled down like any site, by the provider's host; the
same search made again within five minutes is answered from memory; and the
query is never written to the request log. A result's address is only text:
opening it is `web_fetch`'s job, with its own rules per site.

**PCP's own tools in programs.** A token's programs call PCP's own tools that
the token can call itself, at the same levels: a wrapper's program and a
`run_<tier>` program call one as `pcp.call("pcp", "get_file", { … })`, and a
wrapper lists it in its `calls` as `pcp/get_file`. There is nothing extra to
tick: web_search comes with **Search the web**, web_fetch with **Read web
pages**, and the rest work through the servers the token reaches (the store
tools in the stores it reaches, read_image, describe_image, convert_document, edit_pdf and
generate_image through the servers that do the work). **PCP's own tools** on
a token's page lists them, each with whether it can call it and, where it
cannot, what is missing. Only these tools: web_search, web_fetch, read_image,
convert_document, describe_image, edit_pdf, generate_image, list_folder, find_files,
get_file, save_file, make_folder and move. Never one of the tools that propose or administer
(register_server, the secret tools, memory, update_pcp, permissions). A call
follows the token's levels and its tier (a program of `run_read` cannot call
a Write tool), the arguments are checked first, a repeat of a Write call is
held back, and every call has its line in the request log. A wrapper's tool
that calls one the token cannot call is blocked for that token, and a call
of it is refused naming the switch. A token with **Search the web** on may
reach no server at all: it is a token that only searches.

A token made with **Let an assistant with this token run code that calls its
tools** gets the `run` tools, one per tier (`run_read`,
`run_write`, `run_destructive`), whose programs call tools of that
tier and below. The assistant sends a JavaScript program, the
body of an async function, which PCP runs in a sandbox of its own: QuickJS,
compiled to WebAssembly, with nothing of the machine it runs on. The program
calls the token's tools with `await pcp.call(server, tool, args)` and gets
each answer whole, as a value, so it can pick the ten rows the assistant needs
out of ten thousand, join two tools' answers, or hand a file from one tool to
another, and only what it prints and returns goes back to the assistant.
Files move as handles, as they do between calls (above); `pcp.keep` keeps a
text it made (a CSV, a report), or bytes, as a handle to pass on, and
`pcp.read(handle, { as: "base64" })` reads a file's bytes when the program
has to build something from them (a MIME message with an attachment);
`{ offset, length }` reads only a part (bytes of a file, characters of a
text), so a large file is read a piece at a time. With
`keep`, a value one tool makes, such as a password a server generates, goes
into another tool's arguments as a handle, never read by the program or the
assistant. `pcp.tools()` lists the token's servers and tools, as `list_tools`
does, and `pcp.describe(server, tool)` gives one tool's arguments and what
it returns, as `search` with its ref does. The program also has `atob`, `btoa`, `TextEncoder`, `TextDecoder` and
`crypto.getRandomValues`, so it can make a strong secret itself. It has no
timers of its own: `await pcp.sleep(ms)` waits (a minute at most at once),
and `pcp.withTimeout(ms, fn)` gives up on a slow part with an error coded
`timeout`, both on PCP's clock and within the run's three minutes. What it
gave up on is not taken back, so a call it was waiting for may still have
gone through.

A large picture costs an assistant far more to look at than a small one, so
`pcp.image.compress(handle, { maxWidth, maxHeight, crop, grayscale, format,
quality })` makes a smaller copy of a kept PNG, JPEG, WebP or GIF (a
screenshot, an attachment) and hands back its handle with its size; the
original stays as it was, for a tool that needs it whole. PCP decodes the
image itself, as WebAssembly, the same in the container, a checkout and the
desktop app, one image at a time and up to 50 million pixels; the copy
carries no metadata (no camera details or place). The `run` tools' guide
(which `search` gives for `run_read`) tells the assistant when to crop, when grey is enough, and when to send the
original instead. `pcp.video.frames(handle, { at, every, count })` takes
frames from a kept video as JPEGs, with ffmpeg in the sandbox (below); without
the sandbox it says so.

Each call is decided as if the assistant had made it with `execute_<tier>`: a
tool above the program's tier is an error the program sees, an
allowed tool runs, a blocked one is an error the program sees, and one that
asks you first stops the program at that call (the calls before it have run),
with the usual request for you to answer; for the program to make that call
itself next time, choose **Always allow**, or **Allow for** while that lasts. Every call is in the request log
under the `run` entry it came through, and on the **Log** page. A program has no network, no files, no timers and none of
your secrets, and stops after 3 minutes, 15 seconds of computing, its memory
(**Settings → Resources**, above) or 100 calls (five of them at a time).

**One yes for a run.** A program that makes several calls you have not
allowed yet would stop at each of them in turn. Instead the assistant can
name them up front in `requires`, beside the code: for each, the server and
tool, the arguments it fixes (any it leaves out may be anything) and how many
times (`times`, 1 if left out), at most 20 entries and 50 calls in all. PCP
checks the list before anything of the program runs: a tool you blocked (or
blocked for such arguments, by a group), one above the entry's tier or one
the server does not have refuses the whole run. Calls your levels allow
already ask nothing; the rest go on one page, **Allow these calls for one
run of a program?**, which shows each one with its tier, its count, the
values it fixes and what it leaves free, flags a Destructive one, and shows
the program whole. **Allow this run** covers one run of that very program
with that very list, started by the assistant within 30 minutes: inside it,
each listed call runs without asking, up to its count. It writes no level,
answers no other request, and nothing else is covered: a call outside the
list, or past its count, asks you as before, a blocked tool or group stays
blocked, a Write call repeated within the run is still held back, and every
call still has its own line in the log. When the run fails and certainly did
nothing (the server turned the call down, say), your yes is not used up: the
assistant may try the very same run again within those 30 minutes. If anything
happened, or PCP cannot tell, it asks you again. A program that sends no `requires` runs exactly as
above.

**Shell and Python programs.** Where PCP runs in Docker or Podman from a
checkout, add the sandbox and an assistant can also send a bash or Python
program, which runs in a container of its own beside PCP, with `jq`, the
usual command-line tools, ffmpeg and Python 3, and calls tools with a `pcp`
command (`pcp call github list_issues '{"repo": "pcp"}' | jq …`, `pcp image`,
`pcp frames`) or `import pcp`. The sandbox is also where JavaScript's
`pcp.video.frames` takes its frames:

```bash
docker compose -f docker-compose.yaml -f docker-compose.sandbox.yaml up -d
```

(Add `-f docker-compose.https.yaml` too when PCP serves HTTPS itself.) The
`language` argument of the `run` tools then offers `bash` and `python` beside
JavaScript.

The sandbox has no network at all, a read-only file system, 1 GB of memory and
one CPU, and runs one program at a time; it reaches PCP only through a socket on
a volume they share, which PCP listens on (PCP never touches the Docker socket),
and each program runs as a user of its own that cannot reach that socket, with
everything it started or wrote removed when it ends. Its calls follow the
token's levels exactly as a JavaScript program's do. The installer and the
desktop apps do not add it; JavaScript works everywhere.

**The browser.** On the **Browser** page, **Add the browser**: it becomes a
server like any other, with tools to open a page (`navigate`, `back`, `tabs`),
read it (`snapshot`, which names each element with a ref; `read_page`; `find`;
`screenshot`, of the viewport or the whole page; `print_pdf`, the page as a
PDF kept as a file; `console_log` and `network_log`, the tab's console and requests
without credentials), act on it (`click`, `drag`, `type`, `select_option`,
`press_key`, `scroll`, `wait_for`, `handle_dialog`; `click`, `scroll` and
`drag` also at a point of the page, for a canvas app), move files
(`upload_file`, `download`), run a script in it (`evaluate`, below), `hand_over`
a tab to you and ask you for a secret to type (`request_secret`). It is Chromium on PCP's machine, kept out of sight (on a
virtual display in the Docker image, in a window off the screen in the desktop
app), with up to eight tabs, started with the first page and closed after an
hour idle (**Settings → Resources** sets
how long; a tab you watch or one handed over to you keeps it open). The Docker
image includes it; elsewhere (the desktop app, a checkout), **Install
Chromium** on the Browser page downloads it, about 200 MB, into PCP's data folder; outside the app,
`PCP_BROWSER_EXECUTABLE` can point at a Chromium or Chrome already installed.
Which sites a token opens follows the same lines as web fetch, on the token's
page (as **Browser sites** for a token without web fetch): a site it has not
opened before asks you, **Allow once** lets that tab open the site's pages
while it is open, and **Allow this site for** lets every tab of the token open
them for that long. When you allow a `navigate` call itself, you have seen the
address, so it is not asked about again. Private addresses and PCP's own address
work as for web fetch. Each token sees and drives only its own tabs (the ones
it opened and the ones you hand it), not another token's or yours, and leaves
a page alone once its lines no longer let it open the site.

The browser acts at a person's pace by default (a few tenths of a second
between actions in a page, a little longer before a page opens; **Settings →
Pacing** moves it, per site too), and an action it was held on for more than a
second says what held it and for how long. A browser flow may run for up to ten
minutes.

The browser keeps its cookies, local storage and IndexedDB, encrypted in your
vault (saved every half minute while it works, and when it closes), so a sign-in lasts between conversations; an assistant acts as you
where you signed in, but no tool hands back a cookie or local storage. The
one way an assistant's JavaScript runs in a page is `evaluate`, and it asks you
per site, showing the whole script: **Run it once**, or **Allow scripts at this
site** for the token (the token's page lists those, and takes them back). It
is refused in a page PCP typed a secret into, also once the field is empty,
and while the page shows one. What a script leaves in a page (a timer, a
listener) goes on until the page is loaded anew, so PCP types no secret into a
page a script ran in, nor into a window that shares it: the assistant resets
the tab (or opens the page in a new one) and types it there. While it runs the tab
reaches its own site's domain only (any host under the same registrable domain,
like `api.example.com` from `www.example.com`, never an IP address or a host
under a public suffix such as `github.io`) and the other hosts you allowed for
that site. An assistant that needs another domain names its hosts in `reach`:
you see them on the request, tick the ones to allow, and **Run it once** lets
this run reach them while **Allow scripts at this site** keeps them for that
site's scripts (the token's page lists them). Anything else is refused, and the
answer names it.
Files go in and out as results PCP keeps for the token for a day, encrypted,
never as files on the machine: `download` keeps the file a page offers (a
download nobody asked for is refused) and `upload_file` puts kept ones, a
download or a mail attachment, into a page's file field, so a `run`
program can take an invoice from an email and upload it without its bytes
passing through the assistant. A token you let **Move files by link** can
also fetch such a file to the assistant's own computer (a sandbox or a
terminal it runs commands in) or send one from there, with curl and a link
that works for an hour, for that one file: still without the bytes passing
through the assistant.
**Forget all sites** signs it out of everything. The Browser page lists
every open tab in one place, as a browser's tab strip would: the page's icon
(the one Chromium loaded for the page, or the site's first letter), its
title and site, who opened it and whose it is now, and whether it is idle,
in use or with you; **Close** on any tab closes it. Every answer names the
tab and a link into that list, where you watch it live and **Take over**:
your mouse and keyboard go to the page, with the timing you made them, and
the assistant's tools leave the tab alone until you **Hand back** to the
token you choose (the one whose tab it was, unless you pick another; a tab
you opened is no token's until you hand it to one). On a phone, a swipe on the
picture scrolls the site in it, a tap clicks, and a finger held still for a
moment drags like a mouse. `hand_over` asks you the
same way any request does, and its link, the bell and Home all lead to the
tab, where the assistant's message waits on it: **Done** gives it back, and
**Not now** gives it back undone.

**Secrets in pages.** An assistant types a password or a one-time code with
`type` and `{"$secret": "<name>"}` as the text: PCP types your secret into
the field itself, and the assistant never sees it. A secret is typed only at
a site (an origin, like `https://shop.example`) where you allowed it for that
token: the first use there asks you, with the secret's name, the site and the
tab live, and you answer **Allow once**, **Allow for 1 hour** or **Always
allow** (which also adds the site to the secret's sites). Only a field of the
page's own site takes it, not one in a frame from another site. Afterwards the
field reads as `[secret: name]` in every answer, any password field's value is
hidden, and screenshots of the tab are refused until the field changes or the
page moves on. Wherever a page of that tab repeats the secret later, even
written its own way (an IBAN in groups of four, in capitals, on the next
page), it reads as `[secret: name]` too, for as long as the tab is open. A secret an API endpoint uses is not allowed in the browser by
that. Under **Secrets**, add one as **One-time codes (TOTP)** with the seed or
`otpauth://` link a site shows when you set up its codes: PCP types the code
of the moment, and **Code** shows it to you. **Browser** on a secret's row
lists its sites and the tokens allowed there, each with a way to end it, as
does the token's page. `request_secret` asks you for a secret PCP does not
hold yet: you type it on PCP's page, check its sites and choose how its uses
go, and the assistant gets its name. The request log names the secret and the
site of each use, never the value. A secret with no site, used anywhere or
not, is typed only after asking you: for one you have not let be used
anywhere, you answer **Once** (this time only) or **Always at this site**
(which adds the site to it). A browser flow you approved types the secrets
it has a place for at its sites as before.

**Where a secret may be used.** Each secret has a scope, under **Scope** on
its row: the servers, API endpoints, mail and calendar accounts, services
and wrappers that may use it, its sites, or **Anywhere**. Whatever uses it
now is in its scope while it does; you add others, take away one that does
not use it, or tick Anywhere there. Picking a secret on a server's own page
is enough to let that server use it. A secret you add with no site starts as
Anywhere; one made for something (a new server's, a service's, a wrapper's,
or one an assistant asked for) starts with only that. Secrets from before
scopes got what used them as their scope, and the ones nothing used are
Anywhere, so nothing changed for them. When an assistant proposes something
that uses one of your secrets outside its scope, its request shows **Also
allow "<secret>" for <what>**, ticked: agreeing adds it to the scope, and
the request cannot be agreed to with it unticked. A change to a wrapper lists each other wrapper of the same definition too, since they get the same places, and an item from a linked repository asks the same on its review.

**Changes an assistant proposes to a secret.** `edit_secret`,
`rotate_secret`, `change_secret_scope` and `delete_secret` always ask you,
whatever the token may do, on a page that shows the secret before and after
and what uses it, and change only what it shows, and only if the secret has
not changed since the assistant asked. A new value is typed on that page or
made by PCP there, never seen by the assistant; everything that uses the
secret sends the new one, its "rejected the credentials" alerts are cleared,
and a service that takes it is made again with it. A new name lists the
wrappers and browser flows that name the secret by its old one. A secret is
deleted only once nothing uses it: change those on their own pages first.
PCP's own secrets (an OAuth sign-in, an SSH key, a VPN's proxy password, a
value PCP made for a service) are not an assistant's to change.

**A server's sign-in.** On an MCP server's or API endpoint's page, the
Sign-in row names the secret it sends, and **Change** opens its sign-in
under Advanced: pick another stored secret or type a new one, change the
header or its format, or switch to a user name and password, OAuth or
none. An assistant proposes the same with `change_sign_in`, naming
secrets by name only: you see the sign-in now and after, a new secret's
box to type it in (or have PCP make it), and **Also allow** for a stored
secret outside its scope. It is changed only as shown, and only if the
sign-in has not changed since. The address stays, and so do its tools,
their levels and tiers, its groups and its note. A mail or calendar
account, signed requests and the Google sign-in are changed on their own
pages only.
