# Running PCP yourself: a step-by-step guide

This guide is for running PCP at home or on a small rented server without
already knowing Docker, DNS or HTTPS. It takes about half an hour, most of it
waiting for things to download. If you already run a reverse proxy (Caddy,
Traefik, nginx, Coolify, …), [skip to the end](#i-already-have-a-proxy).

What you end up with:

- PCP running on a computer that stays on,
- a name like `yourname.duckdns.org` that keeps working when your home
  internet address changes (optional),
- HTTPS with a free certificate from Let's Encrypt, so assistants and sign-ins
  with other services work from anywhere (optional).

## 1. What you need

- **A computer that stays on.** A Raspberry Pi 4 or 5 (64-bit OS), an old
  laptop or mini PC running Linux, a NAS that runs Docker, or a small cloud
  server (a few euros or dollars a month). PCP is light: 1 GB of memory is
  plenty. If you add the browser, it runs Chromium while it is in use: give
  it another 1 GB. The image comes with Chromium.
- **Docker or Podman.** Fedora Atomic systems such as Bazzite come with
  Podman. On other Linux systems, this installs Docker:

  ```bash
  curl -fsSL https://get.docker.com | sh
  sudo usermod -aG docker $USER   # then log out and back in
  ```

  On a Mac or Windows PC, the PCP app needs no Docker at all: download it
  from the [install guide](install.md#on-your-own-computer), set up your vault
  (step 3) and carry on with step 4, which works the same for it. If you
  would rather run the container there, install
  [Docker Desktop](https://www.docker.com/products/docker-desktop/) and start
  PCP from a checkout (step 2). Check that it works with
  `docker compose version`.

- **git**, only for a checkout: `sudo apt install git` on Debian, Ubuntu and
  Raspberry Pi OS.

## 2. Start PCP

One line does it on Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/kaperkunde/pcp/main/install.sh | PCP_HTTPS=1 sh
```

It finds Docker or Podman, downloads PCP (a minute or two), starts it so that
it comes back after a reboot, and prints the address to open. `PCP_HTTPS=1`
opens ports 80 and 443 for PCP's own HTTPS. Nothing answers on them until you
turn HTTPS on. It also keeps port 3000, which is plain HTTP, on this computer
only (`127.0.0.1`): Docker's published ports skip the firewall (ufw
included), so on a server that would put PCP's sign-in on the internet
unencrypted. If you only want PCP on your own network, or something else on
this computer already uses those ports, leave it out. The installer remembers
the choice, so the same line later updates PCP without changing it. Podman
without root may not open ports 80 and 443 until the system allows it; the
installer prints the one command that does, if so.

The installer never runs `sudo` and never installs Docker or Podman itself.
A few more settings go before `sh` the same way. All but the last are
remembered like `PCP_HTTPS` (in `~/.config/pcp/install.conf`, or in
`/etc/pcp/install.conf` when you run it as root; an older root install's
file in `~/.config/pcp` is carried over the first time you run the
installer again):

- `PCP_PORT=3000`: the port PCP answers on, if another program has 3000.
- `PCP_RUNTIME=docker` or `PCP_RUNTIME=podman`: when both are installed and
  it picks the wrong one.
- `PCP_DATA_VOLUME=pcp-data`: the volume that holds your vault.
- `PCP_AUTO_UPDATE=1`: update PCP once a day by itself (see
  [Keeping it running](#6-keeping-it-running)).
- `PCP_CHANNEL=develop`: follow develop's builds, every change as soon as it
  is built and ahead of the releases (they may break); `PCP_CHANNEL=stable`
  goes back to the releases from the next one on.
- `PCP_VERSION=1.2.3`: a release other than the latest. PCP stays at it, with
  no daily update, until you run the installer again without it.
- `PCP_INSECURE_SKIP_VERIFY=1`: start an image whose signature does not
  check out, for this run only (see [Signed images](#6-keeping-it-running)).

Use either the installer or a checkout, not both: the installer stops if a
checkout's PCP is running, and says how to take its vault over.

Run it as the same user each time. Under Podman, root and each user have
containers and volumes of their own, so a run as root next to a user's PCP
would start a second PCP, with an empty vault, on the same port. The
installer sees that: run as root, it updates that user's PCP as that user
(in the user's own systemd, so it carries on if the session it was started
from ends with the old PCP), and run as a user next to root's PCP, it says to
run it as root.

**From a checkout** (a Mac or Windows PC with Docker Desktop, or when you want
to change the compose file):

```bash
git clone https://github.com/kaperkunde/pcp.git
cd pcp
docker compose -f docker-compose.yaml -f docker-compose.https.yaml up -d
```

The first start builds PCP, which takes a few minutes (longer on a Raspberry
Pi); `docker compose pull` first fetches the published image instead. The
second file opens ports 80 and 443, and keeps port 3000 on this computer
only, like `PCP_HTTPS=1` above; leave it out for `docker compose up -d`, which
publishes port 3000 on every interface. (The second file needs Docker Compose
2.24 or newer.)

**Shell and Python programs (optional).** An assistant whose token you let
run code (**Let an assistant with this token run code that calls its
tools**) runs JavaScript programs inside PCP. From a checkout, a third file
adds a sandbox container where it can also run bash and Python programs; it
has no network and reaches PCP only through a shared volume. It carries
ffmpeg (Debian's package), which takes frames from videos: without the
sandbox, a program's `pcp.video.frames` and `view_image` on a video say
that video needs it. (Images need nothing: PCP makes them smaller itself.) The installer does not add it.
From the `pcp` folder:

```bash
docker compose -f docker-compose.yaml -f docker-compose.https.yaml -f docker-compose.sandbox.yaml up -d
```

Name the same files whenever you run `docker compose` for PCP afterwards.

## 3. Set up your vault

Open `http://<this computer's address>:3000` in a browser, for example
`http://192.168.1.20:3000` (`hostname -I` prints the address on Linux). On
that computer itself, `http://localhost:3000` works.

If you started PCP with `PCP_HTTPS=1` (or the HTTPS compose file), port 3000
answers on that computer only. On a server, reach it with an SSH tunnel from
your own computer, and open `http://localhost:3000` there:

```bash
ssh -L 3000:127.0.0.1:3000 you@your-server
```

1. Choose your name and a password. The password encrypts everything PCP
   stores, so make it a good one.
2. PCP shows a **recovery key** once. Save it in your password manager. It is
   the only way back in if you forget the password; nobody, including PCP,
   can reset it for you.
3. The next page, **Reach PCP from anywhere**, is optional. If PCP is only for
   your home network, choose **Skip for now**. Otherwise, read on. Everything
   on it is also under **Settings** later, including **New releases**: PCP
   asks GitHub once a day whether there is a newer PCP, and you can turn
   that off there.

Moving from another PCP? Choose **Restore an export instead** on the first
page; see [Backing up](#6-keeping-it-running).

## 4. Reach PCP from outside your home (optional)

The easiest way is **pcp.gg**: sign in at [pcp.gg](https://pcp.gg), choose a
name, and paste the connection key from your pcp.gg dashboard under
**Settings → pcp.gg**. PCP connects to pcp.gg itself, comes online at your
name and gets its own HTTPS certificate for it. Nothing changes on your
router, and the rest of this section does not apply.

Where the Linux installer runs PCP, and PCP cannot reach pcp.gg for ten
minutes in a row, it restarts its container to get a fresh network (a
container started before the computer's network was up can stay cut off).
While your internet is down it does this about every ten minutes. An install
made before this learns it with its next update, or when you run the
installer again. A refused connection key never restarts it.

To do it with your own name and router instead, three things to line up: a **name** that points at your home
connection, your **router** sending the traffic to the computer running PCP,
and **HTTPS**. Do them in this order.

### 4a. Get a free name with DuckDNS

Home internet connections usually get a new address now and then. A dynamic
DNS service gives you a name that follows it.

1. Go to [duckdns.org](https://www.duckdns.org) and sign in (with GitHub,
   Google or another account).
2. Type a name under **sub domain** and choose **add domain**. Pick one that
   says nothing about PCP (not `pcp-something`): a name that gives away what
   runs behind it helps people who look for such servers to attack.
3. Copy the **token** shown at the top of the page. If copying exactly the
   token is fiddly, copy the whole update line from DuckDNS's **install**
   page instead: PCP picks the token and the name out of it.
4. In PCP, under **Dynamic DNS**, keep **DuckDNS** selected, enter
   your name and paste the token. Choose **Turn on dynamic DNS**.

PCP says something like "yourname.duckdns.org now points at
203.0.113.7". From now on it checks your address every five minutes and tells
DuckDNS when it changes.

Other services work too: **No-IP, Dynu and others** (any service that uses the
common "dyndns2" update protocol), **Cloudflare** or **Porkbun** (if you own a domain there),
or **Another service** with an update URL. No-IP's free names have to be
confirmed by email once a month, or No-IP removes them.

> The DuckDNS token (or the password of another service) is stored on your
> server **unencrypted**, unlike everything in your vault. PCP has to use it
> while you are signed out. All it allows is changing where your name
> points.

### 4b. Forward ports 80 and 443 on your router

Your router has to send traffic from the internet to the computer running PCP.

1. Open your router's settings page. It is usually at `http://192.168.1.1` or
   `http://192.168.0.1`, or printed on a sticker on the router, and often
   called "Port forwarding", "Virtual servers", "NAT" or "Applications".
   [portforward.com](https://portforward.com/router.htm) has guides for most
   models.
2. Add two rules, both TCP, both to the address of the computer running PCP:
   - external port **80** → internal port **80**
   - external port **443** → internal port **443**
3. Give that computer a fixed address on your network (often called "DHCP
   reservation" or "static lease" in the same settings), so the rules keep
   pointing at it.

Do **not** forward port 3000. It is plain HTTP and only meant for your own
network (with `PCP_HTTPS=1` it answers on the computer running PCP only).

### 4c. Turn on HTTPS

In PCP, under **HTTPS**:

1. Keep **Use my dynamic DNS name** ticked (or type your own name, if you have
   one).
2. Optionally enter your email address. Let's Encrypt only writes about
   problems with your account.
3. Accept the Let's Encrypt Subscriber Agreement and choose **Turn on HTTPS**.

Within a minute the card shows **Working** and the date the certificate lasts
until. PCP renews it on its own, well before it runs out. Choose **Use
https://yourname.duckdns.org as PCP's public address** when PCP offers it,
so sign-ins with other services send you back to the right place.

### 4d. Check it from outside

Turn Wi-Fi off on your phone and open `https://yourname.duckdns.org`. You
should see PCP's sign-in page with the padlock in the address bar.

Some routers do not let a computer at home reach the home's own name. If the
name works from your phone but not from your laptop on Wi-Fi, that is why.
Use `http://localhost:3000` on the computer running PCP, or an SSH tunnel to
its port 3000 from another computer at home (step 3): with HTTPS on, port
3000 answers on that computer only.

## 5. Connect an assistant

In PCP, create an API token under **API tokens** (PCP asks for your password
again, and shows the token once). Then, for Claude Code:

```bash
claude mcp add --transport http pcp https://yourname.duckdns.org/mcp \
  --header "Authorization: Bearer pcp_…"
```

[Using PCP](using-pcp.md#in-pcp) explains servers, secrets, tokens and
permissions.

## 6. Keeping it running

**Updating.** PCP tells you when a new release is out: a note in its header,
and **Settings → Updates** with the release notes and the command for your
install. (It asks GitHub once a day, which sees your address and PCP's
version; you can turn that off there.) If you used the install line, choose
**Install and restart** there: within half a minute the installer on this
computer fetches the new release and starts PCP again with the settings it
remembered, and the page is back a minute or two later. Running the install
line again does the same. (An install from before this button existed gets it
after one more run of the install line.) From a checkout, in the `pcp`
folder, with the same `-f` files you started it with:

```bash
git pull
docker compose -f docker-compose.yaml -f docker-compose.https.yaml pull
docker compose -f docker-compose.yaml -f docker-compose.https.yaml up -d
```

(`up -d --build` instead builds PCP from the checkout.) PCP never updates
itself in a container; if a tool such as Coolify or Portainer runs it,
redeploy it there.

To have it done for you, run the install line once with `PCP_AUTO_UPDATE=1`;
it remembers that, and PCP is then updated once a day, starting again only
when there is a new release:

```bash
curl -fsSL https://raw.githubusercontent.com/kaperkunde/pcp/main/install.sh | PCP_AUTO_UPDATE=1 sh
```

That adds a daily `pcp-update.timer` to systemd (your user's, or the
system's when you run it as root), or, without a systemd session, prints the
line for your crontab. The timer runs a copy of the installer, kept in
`~/.local/share/pcp/install.sh`; as root, in `/usr/local/lib/pcp/install.sh`,
whatever `HOME` is, so that only root can change what root runs.
`PCP_AUTO_UPDATE=0` takes it away again: `pcp-update.timer` and the copy.
A run with a pinned `PCP_VERSION` takes the timer away too, so the daily update
does not undo the pin, but keeps the setting: the next run without
`PCP_VERSION` brings it back. If the daily update is a line in your crontab,
take that line out yourself while PCP is pinned.
Under Podman too: an installer from before images were signed left the
daily update to Podman's own `podman-auto-update.timer`, which starts
whatever the tag names with nothing checked. That goes on until the
installer runs again: run the install line once more, or use **Install and
restart**, and it takes PCP's unit off that timer (the timer itself stays
on, since other containers may use it) and sets up its own instead.

**Install and restart** works through a second timer, `pcp-update-request.timer`,
which runs a copy of the installer every 30 seconds. It looks into the
container for a request PCP leaves in its data folder when you press the
button, and if there is a fresh one, it updates PCP as the line above would.
PCP itself never talks to Docker or Podman. Without a systemd session the
installer prints its crontab line too. `PCP_UPDATE_BUTTON=0` takes the timer
and the button away; a pinned `PCP_VERSION` has no button.

Both timers run the installer that comes with the new image: after pulling
it, the copy reads `install.sh` out of that image (never out of the running
PCP) and, when it differs, takes it as the copy and lets it finish the
update, so what a newer installer sets up (the graphics card, or a change to
the timers themselves) reaches an existing install without running the line
again. If you added drop-ins of your own in
`~/.config/containers/systemd/pcp.container.d/`, the installer keeps them and
lists them when it writes the unit, so you can check they are still needed.

**When a new version does not start.** The installer keeps the PCP that was
running until the new one answers. If the new one cannot be started, or does
not answer within 90 seconds, it puts the previous one back with its
settings and says so (for the timers, in the journal: `journalctl --user -u
pcp-update` or `-u pcp-update-request`, without `--user` as root); the next
update tries again. The exception is a new version that has already changed
PCP's database: an older PCP may not be able to use it, so the installer
leaves the new one trying to start and says that instead. Your vault stays in
its volume either way, and a later version, installed with the install line,
takes over from there.

**Signed images.** Every image PCP publishes, `ghcr.io/kaperkunde/pcp` and
`ghcr.io/kaperkunde/pcp-sandbox`, releases and develop's builds alike, is
signed by the workflow that built it (cosign, keyless: the signature names
`build-images.yml` on `main` or `develop` and is in Sigstore's public log),
and each release's notes list both images by digest. The installer checks
the signature of every image it pulls, before it starts it or reads the
installer out of it, and then runs that digest rather than the tag, so a
tag moved in between changes nothing. An image whose signature does not
check out is not started, and PCP goes on running as it was; the message
says why, and the next update tries again: it compares the image the
container runs with the one it just checked, not the tag. Behind a proxy,
the check gets `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` as the installer
has them; for the daily timer, set them in systemd's environment
(`systemctl --user set-environment HTTPS_PROXY=…`, or without `--user` as
root). `install.sh verify-image ghcr.io/kaperkunde/pcp@sha256:…` runs the
check alone and changes nothing. `PCP_INSECURE_SKIP_VERIFY=1` runs one
unchecked, for that run only (an image from before images were signed, or one you built): do not
use it to get past a refusal you cannot explain, which is what the check
is there to stop.

To check an image yourself, with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/)
(or the image the installer uses, `ghcr.io/sigstore/cosign/cosign`), take
the digest from the release notes:

```bash
cosign verify \
  --certificate-identity-regexp '^https://github\.com/kaperkunde/pcp/\.github/workflows/build-images\.yml@refs/heads/(main|develop)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/kaperkunde/pcp@sha256:…
```

GitHub's own record of the build is beside it:
`gh attestation verify oci://ghcr.io/kaperkunde/pcp@sha256:… --repo kaperkunde/pcp`.
With compose, pin both images to the digests you checked, so `pull` takes
exactly those (a tag can be moved; a digest cannot):

```bash
PCP_TAG=0.5.0@sha256:… PCP_SANDBOX_TAG=0.5.0@sha256:… docker compose pull
PCP_TAG=0.5.0@sha256:… PCP_SANDBOX_TAG=0.5.0@sha256:… docker compose up -d
```

(or put both lines in a `.env` file next to the compose files). Compose
checks no signature by itself; Coolify, Portainer and the like neither, so
pin a digest there too.

**Develop's builds.** Every change to the `develop` branch is built once its
checks pass and published as a pre-release, `vX.Y.Z-dev.N`, ahead of the
release it leads to. To follow them, pick **Develop** under **Settings →
Updates**: PCP then tells you of each build, and **Install and restart** (with
an installer from this version or later) moves the container to the image's
`develop` tag. Or say so to the installer (`PCP_CHANNEL=develop`), or to
compose (`PCP_TAG=develop docker compose pull`, then `up -d` with the same
`PCP_TAG`). Picking **Stable** again offers the next release when it is out;
it is always later than the builds before it. These builds are container
images only: the Mac and Windows apps come with releases.

**Backing up.** **Settings → Export** writes everything PCP holds to one
file, locked with an export password you choose. **Settings → Restore** (or
**Restore an export instead** on a fresh PCP's setup page) puts it back, on
this machine or another, and your password, recovery key and API tokens
keep working. Restoring replaces everything on the PCP it is done on, so
export that one first if you may want it back. It also offers to restore
the machine's settings (dynamic DNS, HTTPS, the update check): leave that
ticked when you move PCP, so your name follows it, and untick it for a copy
that should not take the name over. Keep the file with your other backups:
it holds the vault as encrypted as it is here, but the dynamic DNS token
behind the export password alone.

Everything PCP keeps is also in one volume: the vault, the request log, the
settings and the certificate. Copying it is the other way to back up. Stop
PCP first, so the database is copied whole (`docker stop pcp`, and
`docker start pcp` after; `systemctl --user stop pcp` and `start` under
Podman; `docker compose stop` and `start` from a checkout):

```bash
docker run --rm -v pcp-data:/data -v "$PWD":/backup busybox \
  tar czf /backup/pcp-backup.tgz -C /data .
```

(The volume is `pcp-data` from the installer and `pcp_pcp-data` from a
checkout; `docker volume ls` shows it. With Podman:
`podman volume export pcp-data --output pcp-backup.tar`.) The backup is as
safe as your password: the vault in it is encrypted, but the dynamic DNS
token and the certificate's key are not.

**Restarting.** PCP starts again by itself after a reboot; the installer
says so when it cannot (Podman older than 4.4, or no systemd session).
The installer's last lines name the command that shows what PCP is doing:
`docker logs -f pcp` under Docker, `journalctl --user -u pcp -f` under
Podman, `docker compose logs -f` from a checkout.

**Removing PCP.** This removes the container, its unit and the daily
update, and keeps the volume with your vault:

```bash
curl -fsSL https://raw.githubusercontent.com/kaperkunde/pcp/main/install.sh | sh -s -- uninstall
```

It prints the command that deletes the volume too
(`docker volume rm pcp-data`); after that, the vault is gone. The image stays
until you remove it (`docker image rm ghcr.io/kaperkunde/pcp`), and a crontab
line the installer gave you for daily updates stays until you take it out
(`crontab -e`). From a checkout, `docker compose down` stops PCP and keeps
the volume; `docker compose down -v` deletes it as well.

**Starting over.** To keep PCP but not what is in it, **Settings → Delete
vault** deletes the vault (servers, secrets, API tokens, memories, the
request log, your password and recovery key) after you confirm with your
password, and PCP opens on its setup page again. The machine's settings
(Dynamic DNS with its token, HTTPS and its certificate, updates, cleanup)
stay; turn them off first if you want them gone. Until you set it up again,
the first person to open PCP becomes its owner, so do that soon on a PCP
that is reachable from outside.

## When something does not work

**"Let's Encrypt did not issue a certificate … Timeout during connect" or
"Connection refused".** Let's Encrypt could not reach PCP at your name: it
asks on port 80 first, and when that fails once more on port 443. Check, in
order:

- The name points at your connection: the Dynamic DNS card says "Working",
  and the address it shows matches what [ipify.org](https://api.ipify.org)
  shows from your home network.
- Ports 80 and 443 are forwarded to the right computer (4b), and PCP was
  started with `PCP_HTTPS=1` (or `docker-compose.https.yaml`).
- Your internet provider does not block both. Some block port 80, mostly on
  residential plans; PCP then manages with port 443 alone. Ask them, or see
  "Neither works" below.

If this happens on the first try, PCP turns HTTPS off again and the card
says why: these problems do not go away by themselves, and Let's Encrypt is
a shared service that should not be asked over and over. Fix what it says,
then turn HTTPS on again. Once PCP has had a certificate, a renewal that fails
is tried again by itself, waiting longer each time, and the bell at the top of
every page says so until it works.

**The address PCP shows is not your router's.** Compare the "WAN" or
"Internet" address on your router's status page with what
[ipify.org](https://api.ipify.org) shows. If they differ, or the router's
starts with `100.64`–`100.127`, your provider shares one address between many
customers (this is called CGNAT) and port forwarding cannot work. Ask your
provider for a public IPv4 address (some give one for free on request), or
see below.

**"Port 80 is already in use", or the installer says "PCP did not start"
and the message above it names port 80 or 443.** Another program on that
computer (often another web server) uses the port. Stop it, or let that
program handle HTTPS for PCP: turn PCP's HTTPS off and run the installer
again with `PCP_HTTPS=0`. If it names port 3000, choose another with
`PCP_PORT=3001`.

**Cloudflare: the name works but HTTPS does not.** Set the record to "DNS
only" (the grey cloud) in Cloudflare, so Let's Encrypt reaches PCP directly.

**Neither works (CGNAT, or ports 80 and 443 blocked).** A tunnel avoids port forwarding
entirely:
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
or [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) can publish
`http://localhost:3000` on an HTTPS address of theirs. Leave PCP's dynamic DNS
and HTTPS off in that case, and set PCP's public address under Settings to the
tunnel's address.

## I already have a proxy

Leave **Dynamic DNS** and **HTTPS** off, which is how PCP starts, and start it
with the install line without `PCP_HTTPS=1` (with `PCP_HTTPS=0` if you ran
it with 1 before), or with plain
`docker compose up -d` from a checkout (or your platform's equivalent, such
as Coolify building the Dockerfile). Point your proxy at port 3000 and have it
set `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-For` (the limit
on password tries counts per address it reports). Keep port 3000 itself
off the internet: PCP believes those headers from whoever sends them. If PCP
guesses its public address wrong, pin it under **Settings → Public
address**.

PCP limits password tries per address, and it knows the address that connected
to it. `X-Forwarded-For` counts only when that address is your proxy's, so a
client cannot pick its own limit by writing the header. **Set
`PCP_TRUSTED_PROXIES` to your proxy's own address, or the subnet of the
Docker network you share with it** (IP addresses and CIDR ranges,
comma-separated; nothing wider, since whatever can connect from a trusted
range may name any client). Without it, every client behind the proxy
counts as the proxy, shares one limit, and PCP says so once in its log. A
proxy on the same machine that connects over loopback is always trusted. Under
Docker the proxy connects from the network it shares with PCP: `docker network
inspect` shows its subnet.

With it set, PCP reads the header from the right, past your addresses and
loopback, and counts the first one that is not yours: the client a proxy that
appends to the header (nginx's `$proxy_add_x_forwarded_for`, Caddy, Traefik)
saw, or the one before yours when something such as a CDN sits in front. Keep
port 3000 reachable from your proxies alone.

PCP needs no environment variables. The optional ones (`PCP_DATA_DIR`,
`PORT`, `PCP_HTTP_PORT`, `PCP_HTTPS_PORT`, `PCP_ACME_DIRECTORY`,
`PCP_PUBLIC_IP_URL`, `PCP_PCPGG_RELAY_URL`, `PCP_TRUSTED_PROXIES`, `TZ`,
`LANG`) are listed in [`.env.example`](../.env.example), for a checkout or a
deployment of your own. The installer passes on only two of them, `TZ` and
`LANG`, described next.

**Time zone and language.** The time zone and language the browser reports to
a site are the container's. A container with neither shows UTC and `en-US`,
which a site can read as a bot when your address is in Germany. The installer
therefore starts PCP with this computer's: `TZ` from the environment of the
command, else from `timedatectl`, `/etc/timezone` or where `/etc/localtime`
points, and `LANG` from the environment. It remembers neither and looks again on every run, so a
changed zone follows the next time it runs. An update that a timer starts
(the daily one, or "Install and restart") has the timer's environment, not
your shell's: it still finds the zone from the computer, but may find no
`LANG`, and run by hand with `LANG` set the installer puts it back. A value
that is not a plain name is left out. To set them yourself, put them before
`sh` like the other settings (`TZ=Europe/Berlin LANG=de_DE.UTF-8`). With
Docker Compose or a platform of your own, set `TZ` and `LANG` there; the
commented `environment:` block in `docker-compose.yaml` shows how.

## The browser and the graphics card

PCP's browser draws pages with this computer's graphics card when the
container has the card's render node, and in software otherwise. Software
drawing is one of the things sites' bot checks look at: the WebGL renderer a
page reads then names SwiftShader, which few people's browsers do. The image
has Mesa's drivers for AMD and Intel cards; PCP uses the card when
`/dev/dri/renderD128` (or another `renderD` node) is there in the container
and its user may open it, and says in its log which way the browser draws
("draws with the GPU" or "draws in software").

The installer passes `/dev/dri` in by itself where the host has a render
node, and looks again on every run; `PCP_GPU=0` leaves it out (remembered
like the other settings), since Chromium runs without its own sandbox in the
container and the card's kernel driver is then within reach of a page that
broke out of it (SECURITY.md). PCP runs as a user of its own in the
container, so it also needs the node's group when the node is not open to
everyone. Many systems open it to everyone (`crw-rw-rw-` in `ls -l
/dev/dri`, as Fedora does); others only to the `render` group
(`crw-rw----`):

- With Docker, or Podman as root, the installer adds the group by its number.
- With Podman without root, it adds `keep-groups`, which hands the container
  your own groups. That helps when you are in the node's group (`id -nG`
  lists `render`) and Podman runs containers with crun (the default on
  Fedora and Debian). When you are not in it, the installer says what to run
  (`sudo usermod -aG render` and your user name), after which you restart
  the computer and run the installer again. Its Quadlet unit takes the group
  from Podman 5.1 on.
- Docker without root cannot hand a container that group; the installer says
  so, and the browser draws in software unless the node is open to everyone.

With Docker Compose, uncomment `devices:` (and `group_add:` with the number
`stat -c %g /dev/dri/renderD128` prints, when the node is not open to
everyone) in `docker-compose.yaml`. To check: `ls -l /dev/dri` on the
computer, and `docker inspect pcp` (or `podman inspect pcp`) lists
`/dev/dri` under its devices. NVIDIA cards are not supported yet: Mesa has no
driver for them in the image, and the browser draws in software as before.
