#!/usr/bin/env bash
# Usage:
#   bash deploy.sh          — rebuild both frontend and backend
#   bash deploy.sh frontend — rebuild frontend only
#   bash deploy.sh backend  — rebuild backend only

set -e

TARGET=${1:-all}

# Problems that shouldn't stop the rest of a deploy, repeated at the end.
WARNINGS=()
warn() { WARNINGS+=("$1"); echo "WARNING: $1" >&2; }

pull_latest() {
  echo "Pulling latest code..."
  git pull
}

# The builds use --no-deps so that a deploy never restarts a connected VPN. That
# also meant nothing here ever *started* gluetun or the PO-token server, on a
# fresh server or after either had been removed.
start_download_services() {
  # Creates or starts gluetun if need be; an existing one is never recreated.
  docker compose up -d --no-recreate gluetun \
    || warn "gluetun could not be started — downloads will fail"
  # Cheap to recreate, and it has to match the plugin version in the backend.
  docker compose up -d --no-deps bgutil-provider \
    || warn "the PO-token server could not be started"
}

build() {
  local svc=$1
  echo "Building $svc..."
  docker compose up -d --build --no-deps "$svc"
  echo "$svc updated."
}

# yt-dlp is installed as an early Dockerfile layer that only depends on the
# base image, so a normal --build never invalidates it — it silently stays
# pinned to whatever version was baked in the very first time the image was
# built. YouTube's bot-detection changes constantly and yt-dlp ships fixes
# for it just as often ("Sign in to confirm you're not a bot" is the classic
# symptom of falling behind), so force a fresh upgrade inside the running
# container on every backend deploy instead of relying on a full rebuild.
upgrade_ytdlp() {
  echo "Upgrading yt-dlp in the running backend container..."
  # The plugin stays on the PO-token server's version (see docker-compose.yml).
  local plugin_version
  plugin_version=$(sed -n 's/.*image: brainicism\/bgutil-ytdlp-pot-provider:\([0-9][0-9.]*\).*/\1/p' docker-compose.yml | head -1)
  # Not fatal: the image already has a copy, and stopping here (set -e) left
  # the frontend un-rebuilt.
  docker compose exec -T backend pip3 install --break-system-packages --upgrade yt-dlp yt-dlp-ejs \
    "bgutil-ytdlp-pot-provider${plugin_version:+==$plugin_version}" \
    || warn "yt-dlp was not upgraded — the backend keeps the copy it has"
}

pull_latest

case "$TARGET" in
  frontend) build frontend ;;
  backend)  start_download_services; build backend; upgrade_ytdlp ;;
  all)      start_download_services; build backend; upgrade_ytdlp; build frontend ;;
  *)        echo "Usage: bash deploy.sh [frontend|backend|all]"; exit 1 ;;
esac

if [ ${#WARNINGS[@]} -gt 0 ]; then
  echo "Done, with warnings:" >&2
  printf '  - %s\n' "${WARNINGS[@]}" >&2
  exit 1
fi
echo "Done. A running gluetun was left untouched."
