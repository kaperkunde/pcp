#!/bin/sh
# Installs PCP on Linux with Docker or Podman, from the published image.
#
#   curl -fsSL https://raw.githubusercontent.com/kaperkunde/pcp/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/kaperkunde/pcp/main/install.sh | sh -s -- uninstall
#
# Finds Docker (a daemon you may talk to) or Podman, pulls
# ghcr.io/kaperkunde/pcp, and keeps PCP running on port 3000 with its data in
# the pcp-data volume: as a container Docker restarts, or as a Quadlet
# systemd unit under Podman (a plain `podman run` on Podman older than 4.4).
# Running it again updates PCP and keeps the settings below; `uninstall`
# removes the container and the unit and keeps the volume. With
# PCP_AUTO_UPDATE=1 PCP is updated once a day by itself, by a timer that runs
# a copy of this installer with `update`, which fetches the image and starts
# PCP again only when there is a new one.
#
# Every image it pulls is checked before anything runs it: its signature
# (cosign, keyless, made by PCP's image workflow on GitHub Actions from main
# or develop, logged in Sigstore's public log) has to check out for the
# digest the registry gave it, and PCP then runs that digest, not the tag.
# The check runs cosign's own image, pinned by its digest below. An image
# that fails it is not started, and PCP goes on running as it was.
# PCP_INSECURE_SKIP_VERIFY=1 skips the check for one run, with a warning:
# for an image from before images were signed, or one you built yourself.
# It is never remembered, so the daily update checks again. Behind a proxy,
# cosign's container gets HTTPS_PROXY, HTTP_PROXY and NO_PROXY (either case)
# as this run has them; the daily timer runs with systemd's environment, so
# set them there too (systemctl [--user] set-environment, or a drop-in).
#
# The PCP that was running is kept until the new one answers. One that does
# not start or does not answer is taken away again and the previous one
# started, unless the new one already changed PCP's database, which an older
# PCP may not be able to use: then the new one stays, and the run says so.
#
#   install.sh verify-image <repository>@sha256:<digest>
#
# runs that check alone, on an image by its digest, and changes nothing: the
# image workflow checks what it has just signed with it, and you can too.
#
# "Install and restart" on PCP's Settings page works through the same copy:
# a timer runs it with `watch` every 30 seconds, which looks for the request
# PCP leaves in its data folder (through `docker exec`) and then runs
# `update`. PCP itself still pulls and restarts nothing. PCP_UPDATE_BUTTON=0
# turns it off; a pinned PCP_VERSION has no use for it.
#
# PCP_CHANNEL=develop follows develop's builds, ahead of the releases: the
# image's `develop` tag rather than `latest`, for the install, the daily
# update and the button alike. A request from PCP that names the other
# channel (the owner chose it under Settings) moves the install to it.
#
# Settings, by environment variable. The first eight are remembered in
# ~/.config/pcp/install.conf, so a later run without them keeps them (run as
# root, in /etc/pcp/install.conf instead):
#
#   PCP_PORT=3000                     the port PCP answers on
#   PCP_HTTPS=1                       also publish 80 and 443 for PCP's own HTTPS
#                                     (and then the port above on this computer only)
#   PCP_RUNTIME=docker|podman         skip the discovery
#   PCP_DATA_VOLUME=pcp-data          the volume that holds the vault
#   PCP_AUTO_UPDATE=1                 update PCP by itself, once a day
#   PCP_UPDATE_BUTTON=0               no "Install and restart" in PCP's Settings
#   PCP_CHANNEL=stable|develop        releases (the image's latest tag), or
#                                     develop's builds (its develop tag)
#   PCP_GPU=0                         keep the graphics card out of the
#                                     container (see below)
#   PCP_VERSION=                    an image tag instead of the channel's: a
#                                     version (0.4.2) stays put, with no daily
#                                     update, until a run without it; not
#                                     remembered
#   PCP_IMAGE=ghcr.io/kaperkunde/pcp  the image
#   PCP_INSECURE_SKIP_VERIFY=1        run an image whose signature does not
#                                     check out (above); not remembered
#
# PCP's browser shows sites the time zone and language of the container, so
# the container is started with this computer's: TZ from the environment,
# else from timedatectl, /etc/timezone or /etc/localtime, and LANG from the
# environment. Neither is remembered; each run looks again. One that is not
# there, or is not a plain name, is left out.
#
# PCP's browser draws with this computer's graphics card when the container
# has its render node, so where the host has one (/dev/dri/renderD*) the
# container gets /dev/dri, and the node's group when PCP's user needs it to
# open it; each run looks again. PCP_GPU=0 leaves the card out: Chromium
# runs without its own sandbox in the container, and the card's kernel
# driver is then one more thing a page that broke out of it could reach.
#
# Under Podman, root and each user have containers and volumes of their own.
# Run as root next to a user's PCP (a Quadlet unit of this installer's in
# their home), it updates that one as that user, through runuser and
# systemd-run in the user's manager, rather than start a second PCP with an
# empty vault on the same port; run as a user next to root's, it stops.
#
# It never runs sudo and never installs Docker or Podman itself: when neither
# is usable, it prints what to run. POSIX sh, so it runs under dash too.
#
# The copy of this installer for the timers is kept in
# ~/.local/share/pcp/install.sh, or, when run as root, in
# /usr/local/lib/pcp/install.sh: root runs that file every day, so it and the
# settings it reads (/etc/pcp/install.conf) sit where only root writes,
# whatever HOME is. (An install run as root that finds only the older file in
# HOME carries its settings over once; the daily update never reads it.) The
# watcher notes the last request it answered in ~/.local/state/pcp, or as
# root in /var/lib/pcp. PCP_ROOT_PREFIX puts all of root's paths under another
# directory; it exists for the tests and nothing else.
#
# The image carries this installer too, at /app/install.sh. `update` reads it
# out of the image it has just pulled (never out of the running PCP), and
# when it differs from the copy, makes it the copy and runs it instead, so
# the unit is written as the installer of the version being installed
# writes it, not as the one saved at install time did. The line below marks
# a file as this installer, in a shape that copy knows how to run.

# pcp-installer-format: 1

set -eu

SCRIPT_URL="https://raw.githubusercontent.com/kaperkunde/pcp/main/install.sh"
GUIDE_URL="https://github.com/kaperkunde/pcp/blob/main/docs/self-hosting.md"
README_URL="https://github.com/kaperkunde/pcp#run-it"
DEFAULT_IMAGE="ghcr.io/kaperkunde/pcp"
# Where the Dockerfile puts this installer in the image, and the line that
# marks a file as one (above). A copy that finds a different format there
# keeps running itself.
IMAGE_INSTALLER="/app/install.sh"
INSTALLER_MARK="# pcp-installer-format: 1"
INSTALLER_MAX_BYTES=262144
# The signature's check (above): cosign's image, by its digest, and who may
# have signed PCP's: the image workflow, run from main (a release) or
# develop (a build of develop), with GitHub Actions' OIDC tokens.
COSIGN_IMAGE="ghcr.io/sigstore/cosign/cosign:v3.1.4@sha256:0f06154836d2de34f887a5c273506d52ca43edaa1d9e53e6510fa78a48f69c2d"
IMAGE_SIGNER='^https://github\.com/kaperkunde/pcp/\.github/workflows/build-images\.yml@refs/heads/(main|develop)$'
IMAGE_ISSUER="https://token.actions.githubusercontent.com"
CONTAINER="pcp"
# The container that ran before this run, until the new one answers.
PREVIOUS_CONTAINER="pcp-previous"
PORT_FILE="/proc/sys/net/ipv4/ip_unprivileged_port_start"

# Each argument is a line.
say() { printf '%s\n' "$@"; }
warn() { printf '%s\n' "$@" >&2; }
die() {
  warn "$@"
  exit 1
}

usage() {
  warn "Usage: install.sh [uninstall|update|watch]" \
    "       install.sh verify-image <repository>@sha256:<digest>" "" \
    "Settings go in the environment: PCP_PORT, PCP_HTTPS, PCP_RUNTIME," \
    "PCP_DATA_VOLUME, PCP_AUTO_UPDATE, PCP_UPDATE_BUTTON, PCP_CHANNEL, PCP_VERSION," \
    "PCP_IMAGE, PCP_INSECURE_SKIP_VERIFY. The top of the script explains them."
  exit 2
}

require_linux() {
  case "$(uname -s)" in
    Linux) ;;
    *) die "This installer is for Linux. On a Mac or a Windows PC, use the PCP app: $README_URL" ;;
  esac
}

# --- Settings ---------------------------------------------------------------

# Reads the remembered settings from the file it is given. An allow-list, not
# `. file`, so the file cannot run anything.
load_conf() {
  while IFS='=' read -r key value || [ -n "$key" ]; do
    case "$key" in
      PCP_PORT) conf_port=$value ;;
      PCP_HTTPS) conf_https=$value ;;
      PCP_RUNTIME) conf_runtime=$value ;;
      PCP_DATA_VOLUME) conf_volume=$value ;;
      PCP_AUTO_UPDATE) conf_auto=$value ;;
      PCP_UPDATE_BUTTON) conf_button=$value ;;
      PCP_CHANNEL) conf_channel=$value ;;
      PCP_GPU) conf_gpu=$value ;;
    esac
  done <"$1"
}

# Where a root install before root had a place of its own kept its settings:
# in the user's config directory, which may be an ordinary user's.
legacy_conf() {
  if [ -n "${XDG_CONFIG_HOME:-}" ]; then
    printf '%s\n' "$XDG_CONFIG_HOME/pcp/install.conf"
  elif [ -n "${HOME:-}" ]; then
    printf '%s\n' "$HOME/.config/pcp/install.conf"
  else
    return 1
  fi
}

# Root reads /etc/pcp/install.conf. Only when that is missing, and only in an
# install run (somebody typing the command, never the unattended update),
# the older file in HOME is read once through the same allow-list; the values
# are checked like any others, and save_conf then writes /etc/pcp/install.conf,
# so the file in HOME is not read again.
read_conf() {
  if [ -f "$CONF" ]; then
    load_conf "$CONF"
  elif [ "$ROOT" = 1 ] && [ "$MIGRATE" = 1 ] && old=$(legacy_conf) && [ -f "$old" ]; then
    warn "Note: carrying the settings in $old over to $CONF, which is where this installer keeps them as root from now on. $old is not read again."
    load_conf "$old"
  fi
}

# The environment wins over the file, the file over the default.
resolve_settings() {
  conf_port=
  conf_https=
  conf_runtime=
  conf_volume=
  conf_auto=
  conf_button=
  conf_channel=
  conf_gpu=
  read_conf
  PCP_PORT=${PCP_PORT:-${conf_port:-3000}}
  PCP_HTTPS=${PCP_HTTPS:-${conf_https:-0}}
  PCP_RUNTIME=${PCP_RUNTIME:-${conf_runtime:-}}
  PCP_DATA_VOLUME=${PCP_DATA_VOLUME:-${conf_volume:-pcp-data}}
  PCP_AUTO_UPDATE=${PCP_AUTO_UPDATE:-${conf_auto:-0}}
  PCP_UPDATE_BUTTON=${PCP_UPDATE_BUTTON:-${conf_button:-1}}
  PCP_CHANNEL=${PCP_CHANNEL:-${conf_channel:-stable}}
  PCP_GPU=${PCP_GPU:-${conf_gpu:-1}}
  PINNED_VERSION=${PCP_VERSION:-}
  PCP_IMAGE=${PCP_IMAGE:-$DEFAULT_IMAGE}
  SKIP_VERIFY=${PCP_INSECURE_SKIP_VERIFY:-0}

  case "$PCP_PORT" in
    '' | *[!0-9]*) usage_error "PCP_PORT must be a port number, not '$PCP_PORT'." ;;
  esac
  case "$PCP_HTTPS" in
    0 | 1) ;;
    *) usage_error "PCP_HTTPS must be 0 or 1, not '$PCP_HTTPS'." ;;
  esac
  case "$PCP_AUTO_UPDATE" in
    0 | 1) ;;
    *) usage_error "PCP_AUTO_UPDATE must be 0 or 1, not '$PCP_AUTO_UPDATE'." ;;
  esac
  case "$PCP_UPDATE_BUTTON" in
    0 | 1) ;;
    *) usage_error "PCP_UPDATE_BUTTON must be 0 or 1, not '$PCP_UPDATE_BUTTON'." ;;
  esac
  case "$PCP_CHANNEL" in
    stable | develop) ;;
    *) usage_error "PCP_CHANNEL must be stable or develop, not '$PCP_CHANNEL'." ;;
  esac
  case "$PCP_GPU" in
    0 | 1) ;;
    *) usage_error "PCP_GPU must be 0 or 1, not '$PCP_GPU'." ;;
  esac
  case "$SKIP_VERIFY" in
    0 | 1) ;;
    *) usage_error "PCP_INSECURE_SKIP_VERIFY must be 0 or 1, not '$SKIP_VERIFY'." ;;
  esac
  case "$PCP_RUNTIME" in
    '' | docker | podman) ;;
    *) usage_error "PCP_RUNTIME must be docker or podman, not '$PCP_RUNTIME'." ;;
  esac
  case "$PCP_DATA_VOLUME" in
    '' | *[!A-Za-z0-9_.-]*) usage_error "PCP_DATA_VOLUME must be a volume name (letters, digits, '_', '.', '-'), not '$PCP_DATA_VOLUME'." ;;
  esac
  pick_image
}

# The image tag: the one PCP_VERSION pins, else the channel's. A pinned
# version never changes, so there is nothing to install from PCP, and no daily
# update, which would run without the pin and undo it; a channel's tag (or
# latest or develop named outright) moves, and both follow it. DAILY is for
# this run: PCP_AUTO_UPDATE is remembered as it is, so the next run without a
# pin sets the daily update up again.
pick_image() {
  if [ -n "$PINNED_VERSION" ]; then
    PCP_VERSION=${PINNED_VERSION#v}
  elif [ "$PCP_CHANNEL" = develop ]; then
    PCP_VERSION=develop
  else
    PCP_VERSION=latest
  fi
  IMAGE="$PCP_IMAGE:$PCP_VERSION"
  case "$PCP_VERSION" in
    latest | develop) moving=1 ;;
    *) moving=0 ;;
  esac
  if [ "$PCP_UPDATE_BUTTON" = 1 ] && [ "$moving" = 1 ]; then
    WATCH=1
  else
    WATCH=0
  fi
  if [ "$PCP_AUTO_UPDATE" = 1 ] && [ "$moving" = 1 ]; then
    DAILY=1
  else
    DAILY=0
  fi
}

usage_error() {
  warn "$@"
  exit 2
}

# A directory root reads or runs from is 0755 whatever root's umask, so an
# unusual umask leaves nothing group- or world-writable, or unreadable.
make_dir() {
  mkdir -p "$1"
  if [ "$ROOT" = 1 ]; then
    chmod 0755 "$1"
  fi
}

save_conf() {
  make_dir "$(dirname "$CONF")"
  printf 'PCP_PORT=%s\nPCP_HTTPS=%s\nPCP_RUNTIME=%s\nPCP_DATA_VOLUME=%s\nPCP_AUTO_UPDATE=%s\nPCP_UPDATE_BUTTON=%s\nPCP_CHANNEL=%s\nPCP_GPU=%s\n' \
    "$PCP_PORT" "$PCP_HTTPS" "$RUNTIME" "$PCP_DATA_VOLUME" "$PCP_AUTO_UPDATE" "$PCP_UPDATE_BUTTON" "$PCP_CHANNEL" "$PCP_GPU" >"$CONF"
  if [ "$ROOT" = 1 ]; then
    chmod 0644 "$CONF"
  fi
}

# --- Which runtime ----------------------------------------------------------

has() { command -v "$1" >/dev/null 2>&1; }

# The podman-docker package puts a `docker` that is Podman on the path.
docker_is_podman() {
  case "$(docker --version 2>/dev/null)" in
    *[Pp]odman*) return 0 ;;
  esac
  return 1
}

# A Docker daemon this user may talk to wins; otherwise Podman; otherwise
# the exact fix. The choice is remembered, so a later run stays with it.
pick_runtime() {
  if [ -n "$PCP_RUNTIME" ]; then
    has "$PCP_RUNTIME" || die "PCP_RUNTIME=$PCP_RUNTIME, but $PCP_RUNTIME is not installed."
    RUNTIME=$PCP_RUNTIME
    return 0
  fi
  if has docker; then
    if docker_is_podman; then
      if has podman; then
        RUNTIME=podman
        return 0
      fi
    elif docker info >/dev/null 2>&1; then
      RUNTIME=docker
      return 0
    fi
  fi
  if has podman; then
    RUNTIME=podman
    return 0
  fi
  if has docker; then
    docker_unusable
  fi
  no_runtime
}

docker_unusable() {
  error=$({ docker info >/dev/null; } 2>&1 || true)
  case "$error" in
    *"ermission denied"*)
      die "Docker is installed, but your user may not use it. Allow it:" "" \
        "  sudo usermod -aG docker $(id -un)" "" \
        "then log out and back in, and run this installer again."
      ;;
    *)
      die "Docker is installed, but its service is not running. Start it:" "" \
        "  sudo systemctl enable --now docker" "" \
        "If it then says your user may not use Docker:" \
        "  sudo usermod -aG docker $(id -un)" \
        "and log out and back in. Then run this installer again."
      ;;
  esac
}

no_runtime() {
  if [ -e /run/ostree-booted ]; then
    die "Neither Docker nor Podman is installed. This system (Fedora Atomic, Bazzite or similar) normally comes with Podman; install it with the system's own tooling, then run this installer again."
  fi
  die "Neither Docker nor Podman is installed. Install one, then run this installer again." "" \
    "Docker:" \
    "  curl -fsSL https://get.docker.com | sh && sudo usermod -aG docker $(id -un)" \
    "  (then log out and back in)" "" \
    "Podman: your distribution's package, for example apt install podman or dnf install podman."
}

# --- Podman: Quadlet or plain -----------------------------------------------

podman_version() {
  podman --version 2>/dev/null | awk '{print $NF}'
}

# Whether Podman is at least version $1.$2.
podman_at_least() {
  version=$(podman_version)
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  case "$major$minor" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$major" -gt "$1" ] || { [ "$major" -eq "$1" ] && [ "$minor" -ge "$2" ]; }
}

# Quadlet (a .container file systemd turns into a service) exists since 4.4.
podman_has_quadlet() {
  podman_at_least 4 4
}

# systemctl for PCP's unit: the user's manager, or the system's for root.
unit_ctl() {
  if [ "$ROOT" = 1 ]; then
    systemctl "$@"
  else
    systemctl --user "$@"
  fi
}

# False under `su` or `sudo sh`, where there is no manager for the user.
systemd_ok() {
  has systemctl || return 1
  unit_ctl show-environment >/dev/null 2>&1
}

# Where the installer keeps its own files. As root they are in system places
# that only root writes, never under HOME or XDG_*: root runs the updater
# every day, and `sudo -E` or a sudo that keeps HOME would otherwise point
# them into a directory an ordinary user owns.
set_conf_path() {
  if [ "$ROOT" = 1 ]; then
    CONF="${PCP_ROOT_PREFIX:-}/etc/pcp/install.conf"
  else
    CONF="${XDG_CONFIG_HOME:-${HOME:?}/.config}/pcp/install.conf"
  fi
}

set_paths() {
  if [ "$ROOT" = 1 ]; then
    UNIT_DIR="${PCP_ROOT_PREFIX:-}/etc/containers/systemd"
    WANTED_BY=multi-user.target
    JOURNAL="journalctl -u $CONTAINER -f"
  else
    UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/containers/systemd"
    WANTED_BY=default.target
    JOURNAL="journalctl --user -u $CONTAINER -f"
  fi
  UNIT="$UNIT_DIR/$CONTAINER.container"
  LOGS="$RUNTIME logs -f $CONTAINER"
  if [ "$ROOT" = 1 ]; then
    TIMER_DIR="${PCP_ROOT_PREFIX:-}/etc/systemd/system"
    UPDATER="${PCP_ROOT_PREFIX:-}/usr/local/lib/pcp/install.sh"
    STATE_DIR="${PCP_ROOT_PREFIX:-}/var/lib/pcp"
  else
    TIMER_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    UPDATER="${XDG_DATA_HOME:-$HOME/.local/share}/pcp/install.sh"
    STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/pcp"
  fi
}

# --- Checks before anything changes -----------------------------------------

# A compose checkout (docker-compose.yaml) runs PCP as pcp-pcp-1 on the
# same port; two copies would fight over it and over the data.
check_compose_install() {
  running=$("$RUNTIME" ps -q --filter "name=pcp[-_]pcp[-_]" 2>/dev/null || true)
  [ -z "$running" ] || die "PCP is already running from a checkout (docker compose). Stop it there first:" "" \
    "  $RUNTIME compose down" "" \
    "then run this installer again, with PCP_DATA_VOLUME=pcp_pcp-data to keep that vault."
}

# Accounts, as passwd lines. getent also sees the ones a directory service
# keeps; the file is the fallback.
passwd_lines() {
  if has getent; then
    getent passwd
  else
    cat "${PCP_ROOT_PREFIX:-}/etc/passwd"
  fi
}

# The ordinary users with PCP under rootless Podman (a Quadlet unit of this
# installer's in their home), as "name uid" lines.
user_installs() {
  passwd_lines 2>/dev/null | while IFS=: read -r name _ uid _ _ home _; do
    case "$uid" in
      '' | *[!0-9]*) continue ;;
    esac
    if [ "$uid" -lt 1000 ] || [ -z "$home" ]; then
      continue
    fi
    if [ -f "$home/.config/containers/systemd/$CONTAINER.container" ]; then
      printf '%s %s\n' "$name" "$uid"
    fi
  done
}

# Runs a command as USER_NAME, in reach of that user's systemd manager.
as_user() {
  runuser -u "$USER_NAME" -- env XDG_RUNTIME_DIR="/run/user/$USER_UID" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$USER_UID/bus" "$@"
}

# A PCP already installed for an ordinary user holds the vault in that
# user's volume and the port, so root's run updates that install instead of
# starting a second PCP, with an empty vault, that cannot get the port. The
# run is the user's own: this installer, fetched again, in the user's systemd
# manager, with the settings given here. It goes on there when this session
# ends, so the PCP being replaced may carry the session itself (an SSH
# server of PCP's).
check_user_installs() {
  found=$(user_installs)
  [ -n "$found" ] || return 0
  # shellcheck disable=SC2086 # "name uid" pairs, split on purpose
  set -- $found
  if [ "$#" -gt 2 ]; then
    names=
    while [ "$#" -gt 0 ]; do
      names="$names $1"
      shift 2
    done
    die "PCP is installed for more than one user here:$names. Run this installer as the user whose PCP it should update, not as root:" "" \
      "  curl -fsSL $SCRIPT_URL | sh"
  fi
  USER_NAME=$1
  USER_UID=$2
  if [ -f "${PCP_ROOT_PREFIX:-}/etc/containers/systemd/$CONTAINER.container" ]; then
    die "PCP is installed twice here: for the user $USER_NAME (rootless Podman) and for root. Both want the same port, and each has a vault of its own. Remove the one you do not use; as root:" "" \
      "  curl -fsSL $SCRIPT_URL | sh -s -- uninstall" "" \
      "or, as $USER_NAME, the same. Its volume, with its vault, is kept."
  fi
  if ! has runuser || ! has systemd-run || ! as_user systemctl --user show-environment >/dev/null 2>&1; then
    die "PCP is installed for the user $USER_NAME, under rootless Podman, with its vault in their own volume. Update it as $USER_NAME (logged in as them, not through su or sudo):" "" \
      "  curl -fsSL $SCRIPT_URL | sh" "" \
      "As root, this installer would start a second PCP with an empty vault, on the same port."
  fi
  unit="pcp-install-$(date +%s)"
  say "PCP is installed for the user $USER_NAME, under rootless Podman. Updating that install, as $USER_NAME; it takes a minute or two. To follow it:" "" \
    "  journalctl _SYSTEMD_USER_UNIT=$unit.service -f" ""
  set --
  given=
  for setting in PCP_PORT PCP_HTTPS PCP_RUNTIME PCP_DATA_VOLUME PCP_AUTO_UPDATE \
    PCP_UPDATE_BUTTON PCP_CHANNEL PCP_GPU PCP_VERSION PCP_IMAGE \
    PCP_INSECURE_SKIP_VERIFY TZ LANG; do
    eval "given=\${$setting+set}"
    if [ "$given" = set ]; then
      eval "value=\$$setting"
      set -- "$@" "--setenv=$setting=$value"
    fi
  done
  # Its output goes to the journal, not to this terminal: a session that ends
  # with the old PCP would otherwise end the run halfway, on its next line.
  if as_user systemd-run --user --quiet --collect --wait --unit="$unit" "$@" \
    sh -c "curl -fsSL '$SCRIPT_URL' | sh" </dev/null >/dev/null 2>&1; then
    status=0
  else
    status=$?
  fi
  if has journalctl; then
    journalctl _SYSTEMD_USER_UNIT="$unit.service" -o cat --no-pager 2>/dev/null || true
  fi
  exit "$status"
}

# The other way round: a user's run while root has PCP under Podman would
# start a second PCP next to root's.
check_root_install() {
  [ -f "${PCP_ROOT_PREFIX:-}/etc/containers/systemd/$CONTAINER.container" ] || return 0
  die "PCP is installed for the whole computer here (as root, under Podman), with its vault in root's pcp-data volume. Update it as root:" "" \
    "  curl -fsSL $SCRIPT_URL | sudo sh" "" \
    "Run as you, this installer would start a second PCP with an empty vault, on the same port. To move PCP to your user, export the vault under Settings, remove root's install (the same command with 'sh -s -- uninstall'), install it here and restore the export."
}

# The first port a user without root may open. sysctl is not on every
# user's path (Debian keeps it in /usr/sbin), so /proc is the fallback.
unprivileged_port_start() {
  if has sysctl; then
    sysctl -n net.ipv4.ip_unprivileged_port_start 2>/dev/null || true
  elif [ -r "$PORT_FILE" ]; then
    cat "$PORT_FILE"
  fi
}

# Podman without root may not open ports below 1024 unless the system allows
# it; better to say so now than to let the unit fail on the bind.
check_privileged_ports() {
  [ "$PCP_HTTPS" = 1 ] || return 0
  [ "$RUNTIME" = podman ] || return 0
  [ "$ROOT" = 0 ] || return 0
  start=$(unprivileged_port_start)
  case "$start" in
    '' | *[!0-9]*) return 0 ;;
  esac
  [ "$start" -gt 80 ] || return 0
  die "PCP_HTTPS=1 publishes ports 80 and 443, which Podman without root may not open on this system (ports below $start are reserved). Allow it once:" "" \
    "  echo net.ipv4.ip_unprivileged_port_start=80 | sudo tee /etc/sysctl.d/90-pcp.conf && sudo sysctl --system" "" \
    "then run this installer again."
}

# --- The host's time zone and language --------------------------------------

# The browser PCP runs takes its time zone and language from the container's
# TZ and LANG, so a container that has neither shows a site UTC and en-US
# behind a home address, which bot checks read as a mismatch. The values end
# up on a command line and in a unit file, so they are checked first: nothing
# but the characters of a zone name or a locale name gets through.

# True for something that looks like an IANA zone name (Europe/Berlin, UTC,
# Etc/GMT+1): it starts with a letter and holds only letters, digits and
# _ + . / -, and "n/a" is what timedatectl says when it does not know.
zone_ok() {
  case "$1" in
    '' | n/a | [!A-Za-z]* | *[!A-Za-z0-9_+./-]* | *..*) return 1 ;;
  esac
  return 0
}

# The host's zone, or nothing: $TZ, then timedatectl, then /etc/timezone,
# then where /etc/localtime points. A candidate that is not a zone name is
# passed over for the next one.
host_timezone() {
  zone=${TZ:-}
  if ! zone_ok "$zone" && has timedatectl; then
    zone=$(timedatectl show -p Timezone --value 2>/dev/null || true)
  fi
  if ! zone_ok "$zone" && [ -r "${PCP_ROOT_PREFIX:-}/etc/timezone" ]; then
    zone=$(cat "${PCP_ROOT_PREFIX:-}/etc/timezone" 2>/dev/null || true)
  fi
  if ! zone_ok "$zone" && has readlink; then
    link=$(readlink "${PCP_ROOT_PREFIX:-}/etc/localtime" 2>/dev/null || true)
    case "$link" in
      *zoneinfo/*) zone=${link#*zoneinfo/} ;;
      *) zone= ;;
    esac
  fi
  if zone_ok "$zone"; then
    printf '%s\n' "$zone"
  fi
}

# The host's language ($LANG, as en_US.UTF-8), or nothing.
host_lang() {
  case "${LANG:-}" in
    '' | *[!A-Za-z0-9_.@-]*) ;;
    *) printf '%s\n' "$LANG" ;;
  esac
}

# --- The host's graphics card -----------------------------------------------

# PCP's browser draws with this computer's graphics card when the container
# has its render node (/dev/dri/renderD128 and on), and in software
# otherwise, which bot checks read as a sign of automation. So /dev/dri goes
# in where the host has a render node. PCP runs as a user of its own in the
# container, which may open the node only when it is open to everyone
# (crw-rw-rw-, as on Fedora) or when it has the node's group (crw-rw----
# for render, as elsewhere):
#   Docker, or Podman as root    the group, by its number
#   Podman without root          keep-groups, which hands the container
#                                your own groups (crun only): it helps when
#                                you are in the node's group
#   Docker without root          no group can be added
# A card Mesa has no driver for (NVIDIA's) is passed in all the same, and
# the browser then draws in software, as without one. Each run looks again.
host_gpu() {
  GPU_DEVICE=0
  GPU_GROUP=
  GPU_NOTE=
  [ "$PCP_GPU" = 1 ] || return 0
  node=
  for candidate in "${PCP_ROOT_PREFIX:-}"/dev/dri/renderD*; do
    if [ -e "$candidate" ]; then
      node=$candidate
      break
    fi
  done
  [ -n "$node" ] || return 0
  GPU_DEVICE=1
  line=$(ls -ln "$node" 2>/dev/null) || return 0
  case "$line" in
    # Others may read and write it: no group needed.
    ???????rw*) return 0 ;;
  esac
  gid=$(printf '%s\n' "$line" | awk '{print $4}')
  # Never root's group: that would reach more than the card.
  case "$gid" in
    '' | 0 | *[!0-9]*) return 0 ;;
  esac
  named=$(ls -l "$node" 2>/dev/null) || named=
  group=$(printf '%s\n' "$named" | awk '{print $4}')
  name=${node#"${PCP_ROOT_PREFIX:-}"}
  if [ "$RUNTIME" = podman ] && [ "$ROOT" = 0 ]; then
    case " $(id -G 2>/dev/null) " in
      *" $gid "*) ;;
      *)
        GPU_NOTE="$name is open only to the group $group, which you are not in. To give it the card, run: sudo usermod -aG $group $(id -un), restart the computer, and run this installer again."
        return 0
        ;;
    esac
    runtime=$(podman info --format '{{.Host.OCIRuntime.Name}}' 2>/dev/null || true)
    if [ "$runtime" != crun ]; then
      GPU_NOTE="$name is open only to the group $group, and Podman hands your groups to a container only with the crun runtime, not ${runtime:-this one}."
      return 0
    fi
    GPU_GROUP=keep-groups
  elif [ "$RUNTIME" = docker ] && docker_rootless; then
    GPU_NOTE="$name is open only to the group $group, which Docker without root cannot hand to a container."
  else
    GPU_GROUP=$gid
  fi
}

docker_rootless() {
  case "$(docker info --format '{{.SecurityOptions}}' 2>/dev/null)" in
    *rootless*) return 0 ;;
  esac
  return 1
}

gpu_note() {
  if [ -n "$GPU_NOTE" ]; then
    warn "" "Note: PCP's browser draws in software rather than with this computer's graphics card: $GPU_NOTE"
  fi
}

# --- Install ----------------------------------------------------------------

# The image pulled from the registry, as repository@sha256:…: the first of
# its repository digests that names PCP_IMAGE. Nothing for an image that was
# built here, or that the registry gave no digest.
image_digest_ref() {
  "$RUNTIME" image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE" 2>/dev/null |
    while read -r ref; do
      case "$ref" in
        "$PCP_IMAGE"@sha256:*)
          hex=${ref#"$PCP_IMAGE"@sha256:}
          case "$hex" in
            *[!0-9a-f]*) ;;
            *)
              if [ "${#hex}" -eq 64 ]; then
                printf '%s\n' "$ref"
                break
              fi
              ;;
          esac
          ;;
      esac
    done
}

# cosign's check of one image by its digest ($1, repository@sha256:…), in
# cosign's own pinned image: quiet when it passes, cosign's words on
# standard output when it does not. The proxy settings this run was given go
# into its container by name (a proxy's address can hold a login, so never
# its value on a command line), since cosign reaches ghcr.io and Sigstore
# itself. The image workflow runs the same check (`verify-image`) on what it
# has just signed, so the two cannot drift apart.
cosign_verify() {
  set -- "$1"
  for name in HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy; do
    eval "value=\${$name:-}"
    if [ -n "$value" ]; then
      set -- "$@" -e "$name"
    fi
  done
  ref=$1
  shift
  # cosign's words (its standard error) become this function's output, and
  # its standard output is dropped.
  {
    "$RUNTIME" run --rm "$@" "$COSIGN_IMAGE" verify \
      --certificate-identity-regexp "$IMAGE_SIGNER" \
      --certificate-oidc-issuer "$IMAGE_ISSUER" "$ref" >/dev/null
  } 2>&1
}

# `verify-image <repository>@sha256:<digest>`: that check alone, for the
# image workflow (build-images.yml) and for anyone checking by hand.
verify_image_only() {
  ref=$1
  case "$ref" in
    [!a-z0-9]* | *[!a-z0-9./_:@-]* | *@*@*) usage_error "verify-image takes an image by its digest, repository@sha256:<64 hex>, not '$ref'." ;;
  esac
  hex=${ref#*@sha256:}
  case "$ref" in
    *@sha256:*) ;;
    *) usage_error "verify-image takes an image by its digest, repository@sha256:<64 hex>, not '$ref'." ;;
  esac
  case "$hex" in
    *[!0-9a-f]*) usage_error "verify-image takes an image by its digest, repository@sha256:<64 hex>, not '$ref'." ;;
  esac
  [ "${#hex}" -eq 64 ] || usage_error "verify-image takes an image by its digest, repository@sha256:<64 hex>, not '$ref'."
  if ! problem=$(cosign_verify "$ref"); then
    warn "$problem"
    die "The signature of $ref does not check out."
  fi
  say "The signature of $ref checks out."
}

# Checks the image just pulled (see the top) and sets IMAGE_REF, what PCP
# runs and the installer is read from: the digest whose signature checked
# out. With PCP_INSECURE_SKIP_VERIFY=1 the digest, or the tag when there is
# none, unchecked. Anything else stops here, before PCP is touched.
verify_image() {
  ref=$(image_digest_ref)
  if [ "$SKIP_VERIFY" = 1 ]; then
    IMAGE_REF=${ref:-$IMAGE}
    warn "WARNING: PCP_INSECURE_SKIP_VERIFY=1, so $IMAGE_REF runs without its signature checked. Leave it out of the next run."
    return 0
  fi
  [ -n "$ref" ] || die "The image $IMAGE has no digest from its registry, so its signature cannot be checked, and PCP does not run it." \
    "If it is an image you built yourself, run this installer with PCP_INSECURE_SKIP_VERIFY=1 to run it unchecked."
  say "Checking the signature of $ref"
  if ! problem=$(cosign_verify "$ref"); then
    warn "$problem"
    die "" "The image $IMAGE (${ref#"$PCP_IMAGE"@}) is not one PCP's release workflow signed, or its signature could not be checked (the message above says which), so PCP does not run it and goes on as it was." \
      "If cosign could not reach ghcr.io or Sigstore, run this installer again later. If the image is one of PCP's from before images were signed, or your own, PCP_INSECURE_SKIP_VERIFY=1 runs it unchecked, for that run only. Otherwise do not: report it at https://github.com/kaperkunde/pcp/security."
  fi
  IMAGE_REF=$ref
}

# Pulls the image and checks it, once a run: an update has done both before
# it installs.
pull_image() {
  [ -z "$IMAGE_REF" ] || return 0
  say "Pulling $IMAGE"
  "$RUNTIME" pull "$IMAGE" || die "Could not pull $IMAGE. Check the message above, and that this computer reaches ghcr.io."
  verify_image
}

start_failed() {
  PROBLEM="PCP did not start. If the message above names a port, another program on this computer uses it: choose another port with PCP_PORT=…, or leave PCP_HTTPS off and let a proxy of your own handle HTTPS."
  give_up
}

# Stops the running PCP to make room for the new one ($1: the container or
# quadlet it runs as), and keeps what brings it back: the container under
# another name, or the unit's text, since systemd removes a unit's container
# as it stops. A PCP that was not running is nothing to go back to.
set_previous_aside() {
  NEW=$1
  "$RUNTIME" rm -f "$PREVIOUS_CONTAINER" >/dev/null 2>&1 || true
  if container_running; then
    PREVIOUS_IMAGE=$(running_image_id)
    PREVIOUS_VOLUME=$("$RUNTIME" inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}' "$CONTAINER" 2>/dev/null) || true
    if [ "$NEW" = quadlet ] && [ -f "$UNIT" ]; then
      PREVIOUS_UNIT=$(cat "$UNIT")
      PREVIOUS=quadlet
    elif "$RUNTIME" stop "$CONTAINER" >/dev/null 2>&1 &&
      "$RUNTIME" rename "$CONTAINER" "$PREVIOUS_CONTAINER" >/dev/null 2>&1; then
      PREVIOUS=container
    fi
  fi
  if [ "$NEW" = quadlet ]; then
    unit_ctl stop "$CONTAINER.service" >/dev/null 2>&1 || true
  fi
  "$RUNTIME" rm -f "$CONTAINER" >/dev/null 2>&1 || true
}

drop_previous() {
  case "$PREVIOUS" in
    container) "$RUNTIME" rm -f "$PREVIOUS_CONTAINER" >/dev/null 2>&1 || true ;;
    # The name an earlier run may have given it (restore_previous), which
    # would keep it from `podman image prune`.
    quadlet) podman untag "$PCP_IMAGE:previous" "$PCP_IMAGE:previous" >/dev/null 2>&1 || true ;;
  esac
}

# Whether the previous PCP can use the database as it is now. PCP applies its
# migrations as it starts (lib/core/migrate.ts), and they are not undone; one
# cut short leaves a line that no PCP starts on. So this asks the previous
# image, which is known to run here: "same" when every migration in the
# database finished and is one it carries, "changed" when not, and nothing
# when that could not be found out.
MIGRATION_CHECK='
const { existsSync } = require("node:fs")
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("/data/pcp.db", { readOnly: true })
const rows = db
  .prepare("SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations")
  .all()
const known = (row) =>
  row.finished_at && existsSync("/app/prisma/migrations/" + row.migration_name)
console.log(rows.every((row) => row.rolled_back_at || known(row)) ? "same" : "changed")
'
database_state() {
  [ -n "$PREVIOUS_IMAGE" ] && [ -n "$PREVIOUS_VOLUME" ] || return 0
  "$RUNTIME" run --rm --network none --no-healthcheck -v "$PREVIOUS_VOLUME:/data" \
    --entrypoint node "$PREVIOUS_IMAGE" -e "$MIGRATION_CHECK" 2>/dev/null || true
}

stop_new() {
  if [ "$NEW" = quadlet ]; then
    unit_ctl stop "$CONTAINER.service"
  else
    "$RUNTIME" stop "$CONTAINER"
  fi >/dev/null 2>&1 || true
}

start_new() {
  if [ "$NEW" = quadlet ]; then
    unit_ctl start "$CONTAINER.service"
  else
    "$RUNTIME" start "$CONTAINER"
  fi >/dev/null 2>&1 || true
}

# Puts back what set_previous_aside kept, on the port it had.
restore_previous() {
  stop_new
  "$RUNTIME" rm -f "$CONTAINER" >/dev/null 2>&1 || true
  PCP_PORT=${conf_port:-3000}
  if [ "$PREVIOUS" = quadlet ]; then
    # The pull took the tag from the previous image, and Podman finds an
    # image by its digest only under a name of its repository: without one
    # it would download the image again.
    podman tag "$PREVIOUS_IMAGE" "$PCP_IMAGE:previous" >/dev/null 2>&1 || true
    printf '%s\n' "$PREVIOUS_UNIT" >"$UNIT" &&
      unit_ctl daemon-reload &&
      unit_ctl restart "$CONTAINER.service"
    return
  fi
  if [ "$NEW" = quadlet ]; then
    rm -f "$UNIT"
    unit_ctl daemon-reload || true
  fi
  LOGS="$RUNTIME logs -f $CONTAINER"
  "$RUNTIME" rename "$PREVIOUS_CONTAINER" "$CONTAINER" >/dev/null &&
    "$RUNTIME" start "$CONTAINER" >/dev/null
}

# The new PCP failed (PROBLEM says how): goes back to the previous one where
# there is one and the database is still as it knows it, and ends the run.
# The database is looked at before the new PCP is stopped, so one that is
# only slow is not stopped in the middle of a migration, and again after,
# for what it did in between. A container that was never started (RAN=0)
# changed nothing.
give_up() {
  if [ -z "$PREVIOUS" ]; then
    # Started, so its settings are the ones the next run goes on from.
    [ -z "$MODE" ] || save_conf
    die "$PROBLEM See why with:" "" "  $LOGS"
  fi
  warn "$PROBLEM"
  if [ "$RAN" = 1 ]; then
    state=$(database_state)
    if [ "$state" = same ]; then
      stop_new
      state=$(database_state)
      [ "$state" = same ] || start_new
    fi
    if [ "$state" != same ]; then
      save_conf
      drop_previous
      if [ "$state" = changed ]; then
        reason="The new version has already changed PCP's database, and the previous version may not be able to use it, so this installer did not go back to it."
      else
        reason="This installer could not find out whether the new version has already changed PCP's database, so it did not go back to the previous version."
      fi
      die "" "$reason PCP stays on the new version, which goes on trying to start; your vault is still in its volume. See what it is doing with:" "" \
        "  $LOGS" "" \
        "If it does not come up, run this installer again once there is a newer version."
    fi
    # Its log goes with its container; under Quadlet the journal keeps it.
    if [ "$NEW" = container ]; then
      warn "" "The last lines it wrote:" ""
      "$RUNTIME" logs --tail 20 "$CONTAINER" >&2 2>&1 || true
    fi
  fi
  if restore_previous && wait_for_health; then
    die "" "The update did not work, so the previous version of PCP is running again, with its settings and your vault as they were."
  fi
  die "" "The update did not work, and the previous version of PCP was put back but does not answer either. See why with:" "" \
    "  $LOGS"
}

# Where PCP's plain-HTTP port is published. With PCP's own HTTPS on, people
# come in over 443, so the port stays on this computer: a published port
# skips the host's firewall (Docker's rules come before ufw's), and the
# session cookie is not Secure over plain HTTP. Without it, every interface,
# for the home network.
http_bind() {
  if [ "$PCP_HTTPS" = 1 ]; then
    printf '127.0.0.1:'
  fi
}

# The container's /tmp is a tmpfs, so what PCP's browser keeps there while it
# runs (a download a call waits for, Chromium's own folders, its shared
# memory) is in memory only and gone with the container, never in a snapshot
# or a backup of the disk. Its size caps it, and it takes memory only as it
# fills: the largest file PCP picks by itself is at most 256 MB, Chromium's
# shared memory for a few tabs a few hundred more, and 1 GB leaves room.
TMPFS="/tmp:rw,nosuid,nodev,noexec,mode=1777,size=1g"

# PCP runs as an ordinary user in its container, on ports above 1024: it
# needs none of root's capabilities, nor a program that would give it more
# rights. The unit says the same (write_unit), and docker-compose.yaml.
# Docker from the snap store starts no container with no-new-privileges (its
# AppArmor profile cannot change to the container's then), so it goes without.
docker_is_snap() {
  case "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)" in
    /var/snap/*) return 0 ;;
  esac
  return 1
}

# Docker, or Podman without Quadlet: one container the runtime restarts.
install_container() {
  pull_image
  set_previous_aside container
  set -- -d --name "$CONTAINER" --restart unless-stopped --tmpfs "$TMPFS" \
    --cap-drop ALL
  if [ "$RUNTIME" != docker ] || ! docker_is_snap; then
    set -- "$@" --security-opt no-new-privileges
  fi
  set -- "$@" -p "$(http_bind)$PCP_PORT:3000"
  if [ "$PCP_HTTPS" = 1 ]; then
    set -- "$@" -p 80:8080 -p 443:8443
  fi
  # Tells PCP that it is restarted when it ends: it ends itself to get a
  # fresh network when pcp.gg stays out of reach.
  set -- "$@" -e PCP_INSTALLER=1
  # Tells PCP's Settings page that it is updated by itself.
  if [ "$DAILY" = 1 ]; then
    set -- "$@" -e PCP_AUTO_UPDATE=1
  fi
  # Tells it that "Install and restart" on its Settings page is watched for,
  # from either channel (1 was an installer that knew only the releases).
  if [ "$WATCH" = 1 ]; then
    set -- "$@" -e PCP_HOST_UPDATER=2
  fi
  # The browser's time zone and language follow the container's.
  if [ -n "$HOST_TZ" ]; then
    set -- "$@" -e "TZ=$HOST_TZ"
  fi
  if [ -n "$HOST_LANG" ]; then
    set -- "$@" -e "LANG=$HOST_LANG"
  fi
  # The browser draws with the graphics card (host_gpu).
  if [ "$GPU_DEVICE" = 1 ]; then
    set -- "$@" --device /dev/dri
  fi
  if [ -n "$GPU_GROUP" ]; then
    set -- "$@" --group-add "$GPU_GROUP"
  fi
  "$RUNTIME" run "$@" -v "$PCP_DATA_VOLUME:/data" "$IMAGE_REF" >/dev/null || start_failed
  RAN=1
  MODE=container
}

write_unit() {
  mkdir -p "$UNIT_DIR"
  # Quadlet takes GroupAdd= since Podman 5.1, and refuses a unit with a key
  # it does not know.
  if [ -n "$GPU_GROUP" ] && ! podman_at_least 5 1; then
    GPU_NOTE="the render node is open only to its group, which Podman $(podman_version) cannot add to the unit PCP runs in (5.1 can)."
    GPU_GROUP=
  fi
  {
    printf '# PCP. Written by install.sh; running the installer again rewrites it.\n'
    printf '# Logs: %s\n' "$JOURNAL"
    printf '[Unit]\nDescription=PCP\n'
    # Never give up restarting: a few quick failures at boot (the network
    # not up yet, so rootless Podman's pasta fails) would otherwise trip the
    # start limit and leave PCP down for good. A user unit cannot wait for
    # network-online.target (it is a system unit), so it retries instead.
    printf 'StartLimitIntervalSec=0\n\n'
    printf '[Container]\nImage=%s\nContainerName=%s\n' "$IMAGE_REF" "$CONTAINER"
    printf 'PublishPort=%s%s:3000\n' "$(http_bind)" "$PCP_PORT"
    if [ "$PCP_HTTPS" = 1 ]; then
      printf 'PublishPort=80:8080\nPublishPort=443:8443\n'
    fi
    printf 'Volume=%s:/data\n' "$PCP_DATA_VOLUME"
    # Quadlet takes Tmpfs= since Podman 4.5; 4.4 has VolatileTmp=, a tmpfs
    # of its own size (512 MB) on /tmp.
    if podman_at_least 4 5; then
      printf 'Tmpfs=%s\n' "$TMPFS"
    else
      printf 'VolatileTmp=yes\n'
    fi
    printf 'DropCapability=all\nNoNewPrivileges=true\n'
    # No io.containers.autoupdate label: podman-auto-update.timer would
    # pull and start whatever the tag names, with no signature checked, and
    # it cannot follow an image pinned by its digest. The daily update is
    # this installer's own timer, as without Quadlet.
    # PCP ends itself to get a fresh network when pcp.gg stays out of reach,
    # and Restart=always below brings it back.
    printf 'Environment=PCP_INSTALLER=1\n'
    if [ "$DAILY" = 1 ]; then
      printf 'Environment=PCP_AUTO_UPDATE=1\n'
    fi
    if [ "$WATCH" = 1 ]; then
      printf 'Environment=PCP_HOST_UPDATER=2\n'
    fi
    if [ -n "$HOST_TZ" ]; then
      printf 'Environment=TZ=%s\n' "$HOST_TZ"
    fi
    if [ -n "$HOST_LANG" ]; then
      printf 'Environment=LANG=%s\n' "$HOST_LANG"
    fi
    if [ "$GPU_DEVICE" = 1 ]; then
      printf 'AddDevice=/dev/dri\n'
    fi
    if [ -n "$GPU_GROUP" ]; then
      printf 'GroupAdd=%s\n' "$GPU_GROUP"
    fi
    printf '\n'
    printf '[Service]\nRestart=always\nRestartSec=10s\n\n'
    printf '[Install]\nWantedBy=%s\n' "$WANTED_BY"
  } >"$UNIT"
}

# Drop-ins next to the unit (pcp.container.d/) change what this installer
# writes. They are the owner's, so they stay; the note names them, since one
# may do what the unit now does itself (a hand-added AddDevice=/dev/dri).
dropin_note() {
  [ -d "$UNIT.d" ] || return 0
  dropins=
  for dropin in "$UNIT.d"/*; do
    if [ -e "$dropin" ]; then
      dropins="$dropins ${dropin##*/}"
    fi
  done
  [ -n "$dropins" ] || return 0
  warn "" "Note: $UNIT.d holds drop-ins that change PCP's unit:$dropins. This installer leaves them as they are; check that each is still needed, since the unit may now do the same itself (the graphics card, say)."
}

# Podman 4.4 or newer with systemd: a Quadlet unit, started now and at boot.
install_quadlet() {
  pull_image
  set_previous_aside quadlet
  LOGS=$JOURNAL
  # systemd may have run the container, and more than once, before it says no.
  RAN=1
  { write_unit && unit_ctl daemon-reload && unit_ctl restart "$CONTAINER.service"; } || start_failed
  MODE=quadlet
  if [ "$ROOT" = 0 ]; then
    ensure_linger ||
      warn "Note: PCP stops when you log out until you run: loginctl enable-linger"
  fi
}

# Succeeds when the user's services keep running after logout: already on, or
# turned on now. Fails only when it is off and enabling it did not work.
ensure_linger() {
  [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] &&
    return 0
  loginctl enable-linger >/dev/null 2>&1
}

install_podman() {
  if ! podman_has_quadlet; then
    install_container
    warn "" "Note: Podman $(podman_version) is older than 4.4, so PCP does not come back after a reboot by itself. Run this installer again then, or update Podman and run it again."
  elif ! systemd_ok; then
    install_container
    warn "" "Note: there is no systemd session for this user, so PCP does not come back after a reboot by itself. Run this installer again then, from a normal login."
  else
    install_quadlet
  fi
}

# --- Updating by itself -----------------------------------------------------

fetch_to() {
  if has curl; then
    curl -fsSL "$1" -o "$2"
  else
    wget -q -O "$2" "$1"
  fi
}

# A copy of this installer for the timers to run: the file this run came
# from, or, through a pipe, the address it is published at. Once per run. An
# update keeps the copy there is: adopt_image_installer made it the image's.
save_updater() {
  if [ "$UPDATER_SAVED" = 1 ]; then
    return 0
  fi
  if [ "$UPDATING" = 1 ] && [ -f "$UPDATER" ]; then
    return 0
  fi
  make_dir "$(dirname "$UPDATER")"
  source_file=
  case "$0" in
    */* | *.sh)
      if [ -f "$0" ]; then
        source_file=$0
      fi
      ;;
  esac
  if [ -n "$source_file" ]; then
    cp "$source_file" "$UPDATER.new"
  else
    fetch_to "$SCRIPT_URL" "$UPDATER.new"
  fi || return 1
  if [ "$ROOT" = 1 ]; then
    chmod 0644 "$UPDATER.new"
  fi
  mv "$UPDATER.new" "$UPDATER"
  UPDATER_SAVED=1
}

# The copy goes when no timer of PCP's runs it any more.
drop_updater() {
  [ "$NEEDS_UPDATER" = 1 ] && return 0
  rm -f "$UPDATER"
  if [ "$ROOT" = 1 ]; then
    rmdir "$(dirname "$UPDATER")" >/dev/null 2>&1 || true
  fi
}

write_update_timer() {
  mkdir -p "$TIMER_DIR"
  {
    printf '# Updates PCP when there is a new release. Written by install.sh;\n'
    printf '# running it with PCP_AUTO_UPDATE=0 removes it.\n'
    printf '[Unit]\nDescription=Update PCP\n\n'
    printf '[Service]\nType=oneshot\nExecStart=/bin/sh "%s" update\n' "$UPDATER"
  } >"$TIMER_DIR/pcp-update.service"
  {
    printf '# Starts pcp-update.service once a day. Written by install.sh.\n'
    printf '[Unit]\nDescription=Update PCP once a day\n\n'
    printf '[Timer]\nOnCalendar=daily\nRandomizedDelaySec=1h\nPersistent=true\n\n'
    printf '[Install]\nWantedBy=timers.target\n'
  } >"$TIMER_DIR/pcp-update.timer"
}

# Removes the timer of PCP's own, if this installer set one up.
disable_auto_update() {
  [ -f "$TIMER_DIR/pcp-update.timer" ] || return 0
  unit_ctl disable --now pcp-update.timer >/dev/null 2>&1 || true
  rm -f "$TIMER_DIR/pcp-update.timer" "$TIMER_DIR/pcp-update.service"
  drop_updater
  unit_ctl daemon-reload >/dev/null 2>&1 || true
}

# PCP_AUTO_UPDATE=1: a daily timer runs `install.sh update`, which checks the
# image's signature, under Quadlet too (an older installer left that to
# Podman's podman-auto-update.timer, which checks none; it may serve other
# containers, so it stays as it is, and PCP's unit no longer carries its
# label). Without a systemd session the owner is given the cron line.
enable_auto_update() {
  if ! save_updater; then
    warn "" "Could not keep a copy of this installer for the daily update; run it again to update PCP."
    return 0
  fi
  if systemd_ok; then
    write_update_timer
    unit_ctl daemon-reload
    unit_ctl enable --now pcp-update.timer
    if [ "$ROOT" = 0 ]; then
      ensure_linger || true
    fi
    AUTO=timer
  else
    AUTO=cron
    warn "" "There is no systemd session for this user, so the daily update needs a line in your crontab (crontab -e):" "" \
      "  0 4 * * * /bin/sh \"$UPDATER\" update"
  fi
}

# PCP_AUTO_UPDATE=1 in a run that pins a version: no daily update until a run
# without the pin. A line in the owner's crontab is theirs to take out.
pause_auto_update() {
  disable_auto_update
  AUTO=paused
  if ! systemd_ok; then
    warn "" "If your crontab has the line for the daily update (/bin/sh \"$UPDATER\" update), take it out (crontab -e), or it replaces $PCP_VERSION with the newest version."
  fi
}

# --- Installing when PCP asks -----------------------------------------------

write_request_watch() {
  mkdir -p "$TIMER_DIR"
  {
    printf '# Installs an update when you ask on PCP'"'"'s Settings page. Written by\n'
    printf '# install.sh; running it with PCP_UPDATE_BUTTON=0 removes it.\n'
    printf '[Unit]\nDescription=Install a PCP update when PCP asks\n\n'
    printf '[Service]\nType=oneshot\nExecStart=/bin/sh "%s" watch\n' "$UPDATER"
  } >"$TIMER_DIR/pcp-update-request.service"
  {
    printf '# Starts pcp-update-request.service every 30 seconds. Written by install.sh.\n'
    printf '[Unit]\nDescription=Look for a PCP update request\n\n'
    printf '[Timer]\nOnBootSec=1min\nOnUnitActiveSec=30s\nAccuracySec=5s\n\n'
    printf '[Install]\nWantedBy=timers.target\n'
  } >"$TIMER_DIR/pcp-update-request.timer"
}

# Removes the request watcher, if this installer set one up.
disable_request_watch() {
  [ -f "$TIMER_DIR/pcp-update-request.timer" ] || return 0
  unit_ctl disable --now pcp-update-request.timer >/dev/null 2>&1 || true
  rm -f "$TIMER_DIR/pcp-update-request.timer" "$TIMER_DIR/pcp-update-request.service"
  rm -f "$STATE_DIR/install-request"
  rmdir "$STATE_DIR" >/dev/null 2>&1 || true
  drop_updater
  unit_ctl daemon-reload >/dev/null 2>&1 || true
}

# PCP_UPDATE_BUTTON=1 (the default): a timer runs `install.sh watch` every
# 30 seconds; without a systemd session the owner is given the cron line.
enable_request_watch() {
  if ! save_updater; then
    warn "" "Could not keep a copy of this installer, so \"Install and restart\" in PCP will not work; run the installer again to update PCP."
    return 0
  fi
  if systemd_ok; then
    write_request_watch
    unit_ctl daemon-reload
    unit_ctl enable --now pcp-update-request.timer
    if [ "$ROOT" = 0 ]; then
      ensure_linger || true
    fi
    BUTTON=timer
  else
    BUTTON=cron
    warn "" "There is no systemd session for this user, so \"Install and restart\" in PCP needs a line in your crontab (crontab -e):" "" \
      "  * * * * * /bin/sh \"$UPDATER\" watch"
  fi
}

# What the watcher runs: when the owner asked for an update on PCP's Settings
# page, PCP has left `<id> <seconds since 1970>` in /data/install-request,
# followed by ` stable` or ` develop` for the channel it was asked from
# (lib/core/updates/host-signal.ts). PCP wrote it, so it is checked like any
# input: a request that is not exactly that, is older than 15 minutes, was
# already answered, or comes within 5 minutes of the last one does nothing.
# The id is noted before `update` runs, so a failed one is not retried. A
# channel other than the remembered one moves the install to it, unless
# PCP_VERSION pins the tag.
watch() {
  [ "$WATCH" = 1 ] || return 0
  container_running || return 0
  signal=$("$RUNTIME" exec "$CONTAINER" cat /data/install-request 2>/dev/null) || return 0
  id=${signal%% *}
  rest=${signal#* }
  at=${rest%% *}
  channel=
  if [ "$at" != "$rest" ]; then
    channel=${rest#* }
  fi
  case "$id" in
    '' | *[!0-9a-f-]*) return 0 ;;
  esac
  case "$at" in
    '' | *[!0-9]*) return 0 ;;
  esac
  case "$channel" in
    '' | stable | develop) ;;
    *) return 0 ;;
  esac
  [ "${#id}" -eq 36 ] && [ "${#at}" -le 12 ] || return 0
  now=$(date +%s)
  [ "$at" -le $((now + 60)) ] && [ $((now - at)) -le 900 ] || return 0

  handled="$STATE_DIR/install-request"
  last_id=
  last_at=0
  if [ -f "$handled" ]; then
    read -r last_id last_at <"$handled" || true
  fi
  case "$last_at" in
    '' | *[!0-9]*) last_at=0 ;;
  esac
  [ "$id" != "$last_id" ] && [ $((now - last_at)) -ge 300 ] || return 0

  make_dir "$STATE_DIR"
  printf '%s %s\n' "$id" "$now" >"$handled"
  if [ -n "$channel" ] && [ "$channel" != "$PCP_CHANNEL" ] && [ -z "$PINNED_VERSION" ]; then
    PCP_CHANNEL=$channel
    pick_image
    say "PCP asked for an update from its $channel channel."
  else
    say "PCP asked for an update."
  fi
  update
}

# An image's id (Docker writes sha256: before it, Podman does not).
image_id() {
  id=$("$RUNTIME" image inspect -f '{{.Id}}' "$1" 2>/dev/null) || true
  printf '%s\n' "${id#sha256:}"
}

# The id of the image PCP's container was started from.
running_image_id() {
  id=$("$RUNTIME" inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null) || true
  printf '%s\n' "${id#sha256:}"
}

# Whether a file read out of the image is this installer: not empty and not
# overly large, a POSIX sh script with the format line this copy knows, and
# one sh can parse.
installer_ok() {
  size=$(wc -c <"$1" 2>/dev/null) || return 1
  size=${size##* }
  case "$size" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$size" -gt 0 ] && [ "$size" -le "$INSTALLER_MAX_BYTES" ] || return 1
  [ "$(head -n 1 "$1")" = "#!/bin/sh" ] || return 1
  grep -qx "$INSTALLER_MARK" "$1" || return 1
  /bin/sh -n "$1" 2>/dev/null
}

# The installer in the image just pulled ($1, the digest whose signature
# checked out, so it is that image and not whatever the tag names by now),
# read in a container of its own with no
# network and nothing mounted. Never out of the running PCP: a PCP that was
# taken over could change its own files, not an image. When it differs from
# the copy the timers run, it becomes that copy and runs this update in this
# copy's place, with the settings this run settled on (a channel the request
# named among them), so the unit is written as the installer of the version
# being installed writes it. It runs `update`, never `watch`, whose request
# was noted as answered already, and PCP_UPDATER_REEXEC=1 keeps it from
# reading the image again. Without a copy (no timer of PCP's) there is
# nothing to keep current. Whatever goes wrong leaves the update to this
# copy, with a note: an image without the file, or one this copy does not
# take, never stops an update.
adopt_image_installer() {
  [ -f "$UPDATER" ] || return 0
  fresh="$UPDATER.image"
  if ! "$RUNTIME" run --rm --network none --no-healthcheck --entrypoint cat \
    "${1:-$IMAGE_REF}" "$IMAGE_INSTALLER" >"$fresh" 2>/dev/null; then
    rm -f "$fresh"
    warn "Note: could not read the installer in $IMAGE; updating with the copy in $UPDATER."
    return 0
  fi
  if ! installer_ok "$fresh"; then
    rm -f "$fresh"
    warn "Note: $IMAGE_INSTALLER in $IMAGE is not an installer this copy takes; updating with the copy in $UPDATER."
    return 0
  fi
  if cmp -s "$fresh" "$UPDATER"; then
    rm -f "$fresh"
    return 0
  fi
  if [ "$ROOT" = 1 ]; then
    chmod 0644 "$fresh"
  fi
  if ! mv "$fresh" "$UPDATER"; then
    rm -f "$fresh"
    warn "Note: could not replace $UPDATER with the installer in $IMAGE; updating with the copy."
    return 0
  fi
  say "The installer in $IMAGE differs from the copy in $UPDATER; it is the copy now, and goes on with the update."
  PCP_RUNTIME=$RUNTIME
  if [ -n "$PINNED_VERSION" ]; then
    PCP_VERSION=$PINNED_VERSION
    export PCP_VERSION
  else
    unset PCP_VERSION
  fi
  PCP_UPDATER_REEXEC=1
  export PCP_UPDATER_REEXEC PCP_PORT PCP_HTTPS PCP_RUNTIME PCP_DATA_VOLUME \
    PCP_AUTO_UPDATE PCP_UPDATE_BUTTON PCP_CHANNEL PCP_GPU PCP_IMAGE
  exec /bin/sh "$UPDATER" update
}

# What the daily timer runs: fetch the image, check its signature, and start
# PCP again only when there is a new one (or PCP is not running). An image
# whose signature does not check out stops the update before anything is
# read out of it. A copy run in another's place (PCP_UPDATER_REEXEC=1) finds
# the image pulled already, checks it again itself, and installs: it runs
# because the installer changed, and its unit may differ.
update() {
  UPDATING=1
  "$RUNTIME" pull -q "$IMAGE" >/dev/null || die "Could not pull $IMAGE. Check that this computer reaches ghcr.io."
  verify_image
  if [ "${PCP_UPDATER_REEXEC:-}" = 1 ]; then
    install
    return 0
  fi
  adopt_image_installer "$IMAGE_REF"
  # Up to date when the container runs the image just checked. Not the tag
  # before and after the pull: the pull moves the tag before the check, so
  # a check that failed once would leave the new image looking current.
  checked=$(image_id "$IMAGE_REF")
  if [ -n "$checked" ] && [ "$checked" = "$(running_image_id)" ] && container_running; then
    say "PCP is up to date: $IMAGE has not changed."
    return 0
  fi
  install
}

# --- After starting ---------------------------------------------------------

fetch_ok() {
  if has curl; then
    curl -fs -o /dev/null --max-time 3 "$1"
  else
    wget -q -O /dev/null -T 3 -t 1 "$1"
  fi
}

container_running() {
  [ "$("$RUNTIME" inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)" = running ]
}

# Whether PCP answers within 90 seconds; PROBLEM says what went wrong.
wait_for_health() {
  url="http://127.0.0.1:$PCP_PORT/api/health"
  if ! has curl && ! has wget; then
    warn "Neither curl nor wget is installed, so this installer cannot check that PCP answers. $LOGS shows what it is doing."
    return 0
  fi
  i=0
  while [ "$i" -lt 90 ]; do
    if fetch_ok "$url" 2>/dev/null; then
      return 0
    fi
    if ! container_running; then
      PROBLEM="PCP stopped right after starting."
      return 1
    fi
    sleep 1
    i=$((i + 1))
  done
  PROBLEM="PCP did not answer at $url within 90 seconds."
  return 1
}

lan_address() {
  address=$(hostname -I 2>/dev/null | awk '{print $1}')
  if [ -z "$address" ]; then
    address=$(ip -4 route get 1.1.1.1 2>/dev/null |
      awk '{ for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit } }')
  fi
  printf '%s\n' "$address"
}

summary() {
  lan=$(lan_address)
  headline="PCP is running."
  if [ "$EXISTING" = 1 ]; then
    headline="PCP is updated and running: $IMAGE."
  fi
  say "" "$headline" "" \
    "  On this computer:     http://localhost:$PCP_PORT"
  if [ "$PCP_HTTPS" = 1 ]; then
    say "  From another device:  not on port $PCP_PORT, which answers on this computer only" \
      "                        while PCP's HTTPS is on: $GUIDE_URL"
  elif [ -n "$lan" ]; then
    say "  From another device:  http://$lan:$PCP_PORT"
  fi
  case "$AUTO" in
    timer) updates="  Update PCP   by itself, once a day (PCP_AUTO_UPDATE=0 turns it off)" ;;
    paused) updates="  Update PCP   run this installer again without PCP_VERSION. PCP stays at
               $PCP_VERSION until then, and the daily update is off" ;;
    cron) updates="  Update PCP   with the crontab line above, or run this installer again" ;;
    *) updates="  Update PCP   run this installer again (PCP_AUTO_UPDATE=1 does it daily)" ;;
  esac
  case "$BUTTON" in
    timer) updates="$updates
               or \"Install and restart\" under Settings in PCP" ;;
    cron) updates="$updates
               or \"Install and restart\" in PCP, with its crontab line above" ;;
  esac
  if [ "$PCP_CHANNEL" = develop ]; then
    updates="$updates
  Channel      develop's builds, ahead of the releases (PCP_CHANNEL=stable
               goes back to the releases from the next one on)"
  fi
  if [ "$EXISTING" = 1 ]; then
    say "" "Your vault in the $PCP_DATA_VOLUME volume is as it was."
  else
    say "" \
      "Open it now and set up your vault: the first person to open it becomes" \
      "its owner."
  fi
  say "" \
    "$updates" \
    "  Logs         $LOGS" \
    "  Your data    the $PCP_DATA_VOLUME volume; nothing else holds state" \
    "  Remove PCP   curl -fsSL $SCRIPT_URL | sh -s -- uninstall"
  if [ "$PCP_HTTPS" = 0 ]; then
    say "" \
      "To reach PCP from outside your home with its own HTTPS, run the installer" \
      "again with PCP_HTTPS=1 (it publishes ports 80 and 443) and follow" \
      "$GUIDE_URL"
  fi
}

# PCP's timers as the settings have them, the same after an install and an
# update. Safe from a run one of the timers started: enabling a timer that
# is on, or turning one off, leaves the service it started alone.
set_up_timers() {
  # The copy of this installer stays while a timer of PCP's runs it.
  NEEDS_UPDATER=$WATCH
  if [ "$DAILY" = 1 ]; then
    NEEDS_UPDATER=1
    enable_auto_update
  elif [ "$PCP_AUTO_UPDATE" = 1 ]; then
    pause_auto_update
  else
    disable_auto_update
  fi
  if [ "$WATCH" = 1 ]; then
    enable_request_watch
  else
    disable_request_watch
  fi
}

install() {
  # Settings or a unit from an earlier run: this one updates that PCP.
  if [ -f "$CONF" ] || [ -f "$UNIT" ]; then
    EXISTING=1
  else
    EXISTING=0
  fi
  check_compose_install
  check_privileged_ports
  HOST_TZ=$(host_timezone)
  HOST_LANG=$(host_lang)
  host_gpu
  if [ "$RUNTIME" = docker ]; then
    install_container
  else
    install_podman
  fi
  wait_for_health || give_up
  drop_previous
  save_conf
  gpu_note
  if [ "$MODE" = quadlet ]; then
    dropin_note
  fi
  if [ "$UPDATING" = 1 ]; then
    say "PCP is updated: $IMAGE."
    # An older installer may have left the daily update to Podman's timer,
    # whose label the unit just lost, or have known no request watcher.
    # Without a systemd session there are no timers, only the crontab lines
    # the install run gave: no need to repeat them in every update.
    if systemd_ok; then
      set_up_timers
    fi
    return 0
  fi
  set_up_timers
  summary
}

uninstall() {
  if [ "$RUNTIME" = podman ] && [ -f "$UNIT" ]; then
    unit_ctl stop "$CONTAINER.service" >/dev/null 2>&1 || true
    rm -f "$UNIT"
    unit_ctl daemon-reload >/dev/null 2>&1 || true
  fi
  "$RUNTIME" rm -f "$CONTAINER" >/dev/null 2>&1 || true
  # Left by a run that was cut off.
  "$RUNTIME" rm -f "$PREVIOUS_CONTAINER" >/dev/null 2>&1 || true
  disable_auto_update
  disable_request_watch
  rm -f "$CONF"
  if [ "$ROOT" = 1 ]; then
    rmdir "$(dirname "$CONF")" >/dev/null 2>&1 || true
  fi
  say "PCP is removed. The $PCP_DATA_VOLUME volume, with your vault, is kept. To delete it too:" "" \
    "  $RUNTIME volume rm $PCP_DATA_VOLUME"
}

main() {
  case "${1:-}" in
    '' | uninstall | update | watch) ;;
    verify-image)
      [ "$#" -eq 2 ] || usage
      require_linux
      PCP_RUNTIME=${PCP_RUNTIME:-}
      case "$PCP_RUNTIME" in
        '' | docker | podman) ;;
        *) usage_error "PCP_RUNTIME must be docker or podman, not '$PCP_RUNTIME'." ;;
      esac
      pick_runtime
      verify_image_only "$2"
      return 0
      ;;
    *) usage ;;
  esac
  require_linux
  if [ "$(id -u)" = 0 ]; then
    ROOT=1
  else
    ROOT=0
  fi
  # An install run first makes sure it is not about to start a second PCP
  # next to one root or another user already runs.
  if [ -z "${1:-}" ]; then
    if [ "$ROOT" = 1 ]; then
      check_user_installs
    else
      check_root_install
    fi
  fi
  set_conf_path
  # Only an install run may carry settings over from HOME.
  case "${1:-}" in
    '') MIGRATE=1 ;;
    *) MIGRATE=0 ;;
  esac
  resolve_settings
  pick_runtime
  set_paths
  MODE=
  AUTO=
  BUTTON=
  IMAGE_REF=
  NEW=
  RAN=0
  PROBLEM=
  PREVIOUS=
  PREVIOUS_IMAGE=
  PREVIOUS_VOLUME=
  PREVIOUS_UNIT=
  UPDATING=0
  UPDATER_SAVED=0
  NEEDS_UPDATER=0
  case "${1:-}" in
    uninstall) uninstall ;;
    update) update ;;
    watch) watch ;;
    *) install ;;
  esac
}

main "$@"
