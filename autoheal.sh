#!/usr/bin/env bash
# ============================================================
#  Quarc Music — YouTube/VPN Auto-Heal (unified)
#
#  Single self-healing loop. Used to be split across this script (rotates
#  VPN_COUNTRY on a failed real-download test) and a separate
#  gluetun-watchdog.sh (rotates on gluetun's own unhealthy status) running
#  on different cron cadences with different cooldowns — two independent
#  loops mutating the same VPN_COUNTRY value with no shared state let them
#  race each other, which is itself a source of instability rather than a
#  fix. Merged into one script, one state file, one cooldown.
#
#  Two failure signals, checked in order:
#   1. FAST: gluetun's own Docker healthcheck reports unhealthy — the
#      tunnel itself is down. Caught almost instantly (one docker inspect),
#      without waiting for a full download test.
#   2. DEEP: gluetun reports healthy, but a real download+extraction still
#      fails — catches "tunnel is up but YouTube is blocking us anyway"
#      (bot-check, region block, etc.), which the healthcheck can't see
#      since it only pings 1.1.1.1, not YouTube. This is the check that
#      caught the Aug 2026 outage the healthcheck alone stayed green
#      through for hours.
#
#  A YouTube bot-check error rotates VPN_COUNTRY (a same-region restart
#  doesn't fix it — confirmed in production: Netherlands got broadly
#  blocked while Germany worked immediately with nothing else changed). An
#  unhealthy tunnel or a generic/transient download failure just restarts
#  gluetun on the same country.
#
#  The deep check itself is wrapped in `timeout` (inside the container, so
#  it reliably kills the actual yt-dlp process, not just this script's
#  local wait) — a stalled VPN proxy can hang a raw yt-dlp call forever
#  with no error, which used to mean autoheal could miss every cron cycle
#  indefinitely instead of ever detecting anything.
#
#  Run via cron every 5 minutes:
#    */5 * * * * cd /path/to/Quarc_Music && bash autoheal.sh >> autoheal.log 2>&1
#
#  gluetun-watchdog.sh is retired — do not also cron that one, it would
#  reintroduce the exact race this merge fixes.
# ============================================================

cd "$(dirname "$0")" || exit 1

COOLDOWN_SECONDS=1800   # YouTube blocking an exit: don't act more than once per 30 min
# The tunnel itself being down is a different thing: nothing works at all, and
# waiting the full 30 min after a rotation that led nowhere turned a wrong
# country name into a 35-minute outage. A tunnel that is down is retried much
# sooner (cron runs every 5 min, so in practice: 10 min).
TUNNEL_COOLDOWN_SECONDS=600
STATE_FILE=".autoheal_last_restart"
# A country the tunnel never came up on after a rotation (a name gluetun
# doesn't know, no servers for the plan, ...) is skipped for a week instead of
# being walked into again on every lap through the list. Lines: "<epoch> <country>".
BAD_COUNTRIES_FILE=".autoheal_bad_countries"
BAD_COUNTRY_SECONDS=604800
# "<epoch> <country>" of the last rotation — to tell, when the tunnel is down,
# whether it is down because of the country we just moved to.
LAST_ROTATION_FILE=".autoheal_last_rotation"
ENV_FILE=".env"
# Must be countries the current VPN plan can actually reach. On the FREE
# tier that was 10 countries total, of which only 4 were worth rotating
# through. A paid plan reaches all of Proton's, so the pool is wider now —
# which matters more than it sounds: rotation exists to escape a YouTube
# bot-check, and the more distinct exit pools available, the better the odds
# the next one isn't flagged.
#
# All European, because the server is: a nearer exit is a faster download,
# and there's no reason to route through another continent. US and UK are
# still deliberately absent — they're the most heavily VPN-abused exit
# pools and the likeliest to be blocklisted in the first place.
# Every name must be spelled exactly as gluetun lists it — check with:
#   docker run --rm qmcgaw/gluetun format-servers -protonvpn
# "Czechia" was in here once and is NOT a name gluetun has (its own table says
# "Czech Republic"): rotating into it left the tunnel down for 35 minutes
# (2026-12-09). A name that turns out wrong again can't repeat that: see
# BAD_COUNTRIES_FILE above.
COUNTRIES=(Switzerland Norway Poland Romania Germany Austria Sweden "Czech Republic" Spain Finland)
ts() { date '+%Y-%m-%d %H:%M:%S'; }

# One run at a time: a slow download test or VPN restart can outlast the
# 5-minute cron interval, and two runs would rotate on top of each other.
LOCK_FILE=".autoheal.lock"
if command -v flock >/dev/null 2>&1 && { : >> "$LOCK_FILE"; } 2>/dev/null; then
  exec 9>> "$LOCK_FILE"
  if ! flock -n 9; then
    echo "[$(ts)] The previous run is still going — skipping this one"
    exit 0
  fi
fi

# cron appends our output to autoheal.log for ever. Copying it aside and then
# emptying it (rather than renaming it) keeps the file cron already has open.
LOG_FILE="autoheal.log"
LOG_MAX_BYTES=1048576
if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt "$LOG_MAX_BYTES" ]; then
  cp "$LOG_FILE" "${LOG_FILE}.1" && : > "$LOG_FILE"
fi

PROJECT=$(basename "$(pwd)" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]/_/g')
BACKEND_CID=$(docker ps -q \
  --filter "label=com.docker.compose.project=${PROJECT}" \
  --filter "label=com.docker.compose.service=backend" | head -1)
GLUETUN_CID=$(docker ps -q \
  --filter "label=com.docker.compose.project=${PROJECT}" \
  --filter "label=com.docker.compose.service=gluetun" | head -1)

if [ -z "$BACKEND_CID" ] || [ -z "$GLUETUN_CID" ]; then
  echo "[$(ts)] backend/gluetun container not found — skipping check"
  exit 0
fi

# ── Once a day: the newest yt-dlp ──────────────────────────────────────────
# YouTube changes what it checks for all the time and yt-dlp ships fixes for it
# within days — waiting for the next deploy to pick them up meant running with
# a known-broken version in between. yt-dlp-ejs (the JS challenge-solver
# scripts) rides along in the same command — it must match the yt-dlp running
# it, same as yt-dlp itself tracks YouTube. The PO-token plugin and its server are
# NOT moved along: both stay on the version named in docker-compose.yml, since
# they have to match each other. Only something that actually changed gets
# restarted (pip and `up -d` are no-ops otherwise).
UPDATE_STATE_FILE=".autoheal_last_update"
UPDATE_LAST=0
[ -f "$UPDATE_STATE_FILE" ] && UPDATE_LAST=$(cat "$UPDATE_STATE_FILE" 2>/dev/null)
[ -z "$UPDATE_LAST" ] && UPDATE_LAST=0
if [ $(( $(date +%s) - UPDATE_LAST )) -ge 86400 ]; then
  date +%s > "$UPDATE_STATE_FILE"
  YTDLP_BEFORE=$(docker exec "$BACKEND_CID" yt-dlp --version 2>/dev/null | tr -d '\r\n')
  BGUTIL_VERSION=$(sed -n 's/.*image: brainicism\/bgutil-ytdlp-pot-provider:\([0-9][0-9.]*\).*/\1/p' docker-compose.yml | head -1)
  docker exec "$BACKEND_CID" pip3 install --quiet --break-system-packages --upgrade yt-dlp yt-dlp-ejs "bgutil-ytdlp-pot-provider${BGUTIL_VERSION:+==$BGUTIL_VERSION}" >/dev/null 2>&1
  YTDLP_AFTER=$(docker exec "$BACKEND_CID" yt-dlp --version 2>/dev/null | tr -d '\r\n')
  docker compose pull -q bgutil-provider >/dev/null 2>&1 && docker compose up -d --no-deps bgutil-provider >/dev/null 2>&1
  echo "[$(ts)] Daily update: yt-dlp ${YTDLP_BEFORE:-?} → ${YTDLP_AFTER:-?}, PO-token version ${BGUTIL_VERSION:-unpinned}"
fi

# $1: the cooldown to apply (default: the 30-minute one)
cooldown_ok() {
  local limit="${1:-$COOLDOWN_SECONDS}"
  local last=0
  [ -f "$STATE_FILE" ] && last=$(cat "$STATE_FILE" 2>/dev/null)
  [ -z "$last" ] && last=0
  local elapsed=$(( $(date +%s) - last ))
  if [ "$elapsed" -lt "$limit" ]; then
    echo "[$(ts)] Skipping recovery action — last one was ${elapsed}s ago (cooldown ${limit}s)"
    return 1
  fi
  return 0
}
mark_acted() { date +%s > "$STATE_FILE"; }

# The country in .env. Only the ends are trimmed: a name can contain a space
# ("Czech Republic"), and stripping every space made it unrecognisable here, so
# a rotation from it restarted the list from the top.
current_country() {
  grep '^VPN_COUNTRY=' "$ENV_FILE" 2>/dev/null | head -1 | cut -d= -f2- | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

is_bad_country() {
  [ -f "$BAD_COUNTRIES_FILE" ] || return 1
  awk -v now="$(date +%s)" -v ttl="$BAD_COUNTRY_SECONDS" -v c="$1" \
    '{ t = $1; $1 = ""; sub(/^ /, ""); if ($0 == c && now - t < ttl) found = 1 } END { exit found ? 0 : 1 }' "$BAD_COUNTRIES_FILE"
}

# The next country after $1 in the list that isn't marked bad. If every one is
# marked, that is a provider-wide problem rather than one country's: ignore the
# marks and just take the next.
next_country() {
  local current="$1" n=${#COUNTRIES[@]} start=0 i k cand
  for i in "${!COUNTRIES[@]}"; do
    [ "${COUNTRIES[$i]}" = "$current" ] && start=$(( i + 1 ))
  done
  for (( k = 0; k < n; k++ )); do
    cand="${COUNTRIES[$(( (start + k) % n ))]}"
    if [ "$cand" != "$current" ] && ! is_bad_country "$cand"; then
      echo "$cand"
      return
    fi
  done
  echo "${COUNTRIES[$(( start % n ))]}"
}

# Called when the tunnel is down. If it is down on the very country the last
# rotation moved to (within 20 min), that country is the problem — remember it.
note_failed_new_country() {
  [ -f "$LAST_ROTATION_FILE" ] || return 0
  local at country current
  read -r at country < "$LAST_ROTATION_FILE"
  current=$(current_country)
  if [ -n "$country" ] && [ "$country" = "$current" ] && [ $(( $(date +%s) - ${at:-0} )) -lt 1200 ] && ! is_bad_country "$current"; then
    echo "$(date +%s) ${current}" >> "$BAD_COUNTRIES_FILE"
    echo "[$(ts)] The tunnel never came up on ${current} after switching to it — skipping it for 7 days"
  fi
}

rotate_country() {
  local current next
  # Without the line there is nothing to rewrite, and gluetun would come back on
  # the same country however many "switches" were logged.
  if ! grep -q '^VPN_COUNTRY=' "$ENV_FILE" 2>/dev/null; then
    echo "[$(ts)] No VPN_COUNTRY line in ${ENV_FILE}, so there is no country to switch (add one to enable rotation)"
    restart_same_country
    return
  fi
  current=$(current_country)
  next=$(next_country "$current")
  echo "[$(ts)] Rotating VPN_COUNTRY ${current:-unknown} → ${next}..."
  sed -i "s/^VPN_COUNTRY=.*/VPN_COUNTRY=${next}/" "$ENV_FILE"
  docker compose up -d gluetun
  mark_acted
  echo "$(date +%s) ${next}" > "$LAST_ROTATION_FILE"
  echo "[$(ts)] gluetun restarted on ${next} — will re-verify next run"
}

restart_same_country() {
  echo "[$(ts)] Restarting gluetun (same region)..."
  docker compose restart gluetun
  mark_acted
  echo "[$(ts)] gluetun restarted — will re-verify next run"
}

# ── Fast path: gluetun's own healthcheck ────────────────────────────────
HEALTH=$(docker inspect --format '{{.State.Health.Status}}' "$GLUETUN_CID" 2>/dev/null || echo "none")
if [ "$HEALTH" = "unhealthy" ]; then
  # AUTH_FAILED means the VPN provider is rejecting the OpenVPN credentials
  # themselves — every server on the account shares the same credentials, so
  # rotating VPN_COUNTRY hits a different server but the exact same rejection
  # every time (confirmed in production, Aug 2026, with Surfshark — the same
  # logic applies to any provider). This is NOT the "blocked/unhealthy
  # tunnel" scenario rotation exists for. Nothing this script can do fixes a
  # wrong password or an expired subscription — just say so clearly and
  # stop, instead of burning cooldown cycles on a rotation that can't help.
  if docker logs "$GLUETUN_CID" --since 10m 2>&1 | grep -q 'AUTH_FAILED'; then
    echo "[$(ts)] FAIL — gluetun unhealthy: AUTH_FAILED (bad VPN credentials or expired subscription, not a blocked server)."
    echo "[$(ts)] Rotating VPN_COUNTRY will NOT fix this — update VPN_USER/VPN_PASSWORD in .env from your VPN provider's dashboard (and check the subscription is active), then: docker compose up -d gluetun"
    exit 1
  fi
  echo "[$(ts)] FAIL — gluetun reports unhealthy (tunnel down)"
  note_failed_new_country
  cooldown_ok "$TUNNEL_COOLDOWN_SECONDS" && rotate_country
  exit 0
fi

# The deep check below does a real download + ffmpeg mp3 extraction — real
# CPU/bandwidth, not free. Cadence was dropped to */5 in cron so the fast
# health check above (one cheap docker inspect) responds quicker, but that
# also meant the heavy deep check started running 3x more often than before
# (every 5 min instead of every 15), which is a plausible contributor to
# playback hiccups if it lands while someone's actively listening. Throttle
# it back to its original ~15 min spacing independently of the fast check's
# cadence, using its own state file so it doesn't share (and get starved by)
# the rotation cooldown above.
DEEP_STATE_FILE=".autoheal_last_deep_check"
DEEP_INTERVAL_SECONDS=900   # ~15 min
DEEP_LAST=0
[ -f "$DEEP_STATE_FILE" ] && DEEP_LAST=$(cat "$DEEP_STATE_FILE" 2>/dev/null)
[ -z "$DEEP_LAST" ] && DEEP_LAST=0
DEEP_ELAPSED=$(( $(date +%s) - DEEP_LAST ))
if [ "$DEEP_ELAPSED" -lt "$DEEP_INTERVAL_SECONDS" ]; then
  echo "[$(ts)] OK — gluetun healthy (deep download test skipped, last ran ${DEEP_ELAPSED}s ago)"
  exit 0
fi
date +%s > "$DEEP_STATE_FILE"

# ── Deep path: does a real download actually work? ──────────────────────
# Same real download+extraction the app performs in production — flat-playlist
# search doesn't need YouTube's JS challenge, so it can look healthy while
# actual downloads are silently blocked; this catches that specifically.
#
# Deliberately NOT a viral video (Rick Astley's dQw4w9WgXcQ used to be here) —
# it's served from YouTube's edge caches and skips most of the bot-check/
# PO-token gauntlet, so this canary stayed green through hours of real
# production failures on ordinary videos. Matches the video check.sh uses.
#
# `timeout 75` runs INSIDE the container so it kills the actual yt-dlp
# process on a stall — a dead-but-still-accepting-connections proxy can hang
# yt-dlp forever with no error otherwise, which used to mean this whole
# script (and every cron cycle after it) could hang along with it.
#
# Extra yt-dlp arguments (the way to ask) are passed through as "$@". Sets DL_OK,
# and appends what yt-dlp said to ERR_LOG.
ERR_LOG=""
run_download_test() {
  docker exec "$BACKEND_CID" sh -c '
    rm -f /tmp/autoheal_test.mp3 /tmp/autoheal_err.log
    timeout 75 yt-dlp --proxy http://gluetun:8888 --js-runtimes node \
      --extractor-args "youtubepot-bgutilhttp:base_url=http://bgutil-provider:4416" \
      "$@" \
      --socket-timeout 30 \
      -x --audio-format mp3 --no-warnings \
      -o "/tmp/autoheal_test.%(ext)s" \
      "https://www.youtube.com/watch?v=zMaNfqfsMtE" \
      > /tmp/autoheal_err.log 2>&1
  ' sh "$@"
  DL_OK=$(docker exec "$BACKEND_CID" sh -c 'test -s /tmp/autoheal_test.mp3 && echo yes || echo no' 2>/dev/null || echo no)
  ERR_LOG="${ERR_LOG}$(docker exec "$BACKEND_CID" cat /tmp/autoheal_err.log 2>/dev/null)
"
  docker exec "$BACKEND_CID" rm -f /tmp/autoheal_test.mp3 2>/dev/null
}

run_download_test
if [ "$DL_OK" != "yes" ] && echo "$ERR_LOG" | grep -qiE "not a bot|429 Too Many Requests|try again later"; then
  # The normal way was refused — but the backend then asks again as the
  # mobile-web client with a PO token (services/ytdlp.js), so downloads may be
  # working fine. Test that way too before declaring the exit unusable: a
  # rotation costs a tunnel restart and a new exit that may be just as flagged.
  echo "[$(ts)] Normal way refused by YouTube — trying the mobile-web (mweb) way the app falls back to..."
  run_download_test --extractor-args "youtube:player_client=mweb"
  if [ "$DL_OK" = "yes" ]; then
    echo "[$(ts)] OK — mweb way works (normal way refused); no country switch needed"
    exit 0
  fi
fi

if [ "$DL_OK" = "yes" ]; then
  echo "[$(ts)] OK — download test passed"
  exit 0
fi

echo "[$(ts)] FAIL — download test failed:"
echo "$ERR_LOG" | grep -v '^$' | tail -5

cooldown_ok || exit 1

# "Sign in to confirm"/429/LOGIN_REQUIRED = YouTube's bot-check/auth gate
# rejecting the exit IP. "HTTP Error 403" on the actual video-data request
# (googlevideo.com, after search/player-API/PO-token all succeeded) is a
# DIFFERENT rejection — the CDN itself blocking the IP, seen in production
# on ProtonVPN's free tier (its small, heavily-shared-by-other-free-users
# server pool makes an already-flagged exit IP more likely than on a paid
# plan with more/less-congested IPs). Both need the same fix — a different
# exit IP — so both trigger rotation; only a truly generic/transient error
# (timeout, connection reset) falls back to a same-country restart.
if echo "$ERR_LOG" | grep -qiE "sign in to confirm|429 Too Many Requests|try again later|LOGIN_REQUIRED|HTTP Error 403|unable to download video data"; then
  rotate_country
else
  restart_same_country
fi
