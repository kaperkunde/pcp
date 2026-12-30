#!/usr/bin/env bash
# Prepares a Claude Code cloud container for this checkout: the Node .nvmrc
# names, the pnpm package.json names, the dependencies and the Prisma client.
# The image brings an older Node, which engineStrict refuses.
#
# For the cloud container only, as root: it puts its Node first on the PATH
# (~/.local/bin). The environment's setup script runs it (CONTRIBUTING.md,
# "Cloud sessions"); run again it only does what is missing, so a session
# that finds the wrong Node or no node_modules runs it itself.
set -eo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [ "$(id -u)" != 0 ]; then
  echo "cloud-setup.sh is for a cloud container, as root. Elsewhere: nvm use, pnpm install, pnpm db:generate." >&2
  exit 1
fi

# nvm checks the download against nodejs.org's checksums.
export NVM_DIR="${NVM_DIR:-/opt/nvm}"
# shellcheck disable=SC1091
. "$NVM_DIR/nvm.sh" --no-use
nvm install --no-progress
node_bin="$(dirname "$(nvm which --silent)")"
export PATH="$node_bin:$PATH"

pnpm_spec="$(node -p 'require("./package.json").packageManager')"
if [ "pnpm@$("$node_bin/pnpm" --version 2>/dev/null || true)" != "$pnpm_spec" ]; then
  npm install -g --no-update-notifier "$pnpm_spec"
fi

# A session's shell does not load nvm, but has ~/.local/bin on its PATH ahead
# of the image's own Node.
mkdir -p "$HOME/.local/bin"
for tool in node npm npx pnpm; do
  ln -sfn "$node_bin/$tool" "$HOME/.local/bin/$tool"
done

pnpm install --frozen-lockfile
pnpm db:generate
echo "Ready: Node $(node --version), pnpm $(pnpm --version)"
