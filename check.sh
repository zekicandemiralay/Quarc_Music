#!/usr/bin/env bash
# ============================================================
#  Quarc Music — Full System Diagnostic
#  Run from the project root: bash check.sh
# ============================================================

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; DIM='\033[2m'; NC='\033[0m'

PASS=0; WARN=0; FAIL=0; FAILURES=()

ok()   { printf "  ${GREEN}✓${NC} %s\n" "$1"; PASS=$((PASS+1)); }
warn() { printf "  ${YELLOW}⚠${NC} %s\n" "$1"; WARN=$((WARN+1)); }
fail() { printf "  ${RED}✗${NC} %s\n" "$1"; FAIL=$((FAIL+1)); FAILURES+=("$1"); }
info() { printf "  ${DIM}·${NC} %s\n" "$1"; }
hdr()  { printf "\n${BOLD}${CYAN}── %s ${NC}\n" "$*"; }

# ── Load .env ────────────────────────────────────────────────────────────
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env 2>/dev/null || true
  set +a
else
  warn "No .env file found in current directory"
fi

HTTPS_PORT=${HTTPS_PORT:-4000}
ADMIN_USERNAME=${ADMIN_USERNAME:-admin}
BASE="https://localhost:${HTTPS_PORT}"
COOKIE=$(mktemp)
trap 'rm -f "$COOKIE"' EXIT

# Resolve container IDs scoped to THIS compose project (avoids matching other projects on the same host)
PROJECT=$(basename "$(pwd)" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]/_/g')
cid() { docker ps -q \
  --filter "label=com.docker.compose.project=${PROJECT}" \
  --filter "label=com.docker.compose.service=$1" | head -1; }
dexec() { local c; c=$(cid "$1"); shift; [ -n "$c" ] && docker exec -i "$c" "$@" || echo ""; }

printf "\n${BOLD}Quarc Music — System Diagnostic${NC}  $(date '+%Y-%m-%d %H:%M:%S')\n"
if ! docker info &>/dev/null 2>&1; then
  printf "  ${RED}✗ Docker not accessible — re-run as root: sudo bash check.sh${NC}\n\n"
  exit 1
fi

# ════════════════════════════════════════════════════════════════════════
hdr "System Resources"
# ════════════════════════════════════════════════════════════════════════

# CPU load
LOAD=$(awk '{print $1}' /proc/loadavg)
CORES=$(nproc)
LOAD_INT=$(echo "$LOAD" | cut -d. -f1)
if   [ "$LOAD_INT" -ge "$((CORES * 2))" ]; then fail "CPU load ${LOAD} is critical (${CORES} cores)"
elif [ "$LOAD_INT" -ge "$CORES"         ]; then warn "CPU load ${LOAD} elevated (${CORES} cores)"
else ok "CPU load ${LOAD} (${CORES} cores)"; fi

# RAM
MEM_TOTAL=$(awk '/MemTotal/{print $2}'     /proc/meminfo)
MEM_AVAIL=$(awk '/MemAvailable/{print $2}' /proc/meminfo)
MEM_PCT=$(( (MEM_TOTAL - MEM_AVAIL) * 100 / MEM_TOTAL ))
MEM_USED_MB=$(( (MEM_TOTAL - MEM_AVAIL) / 1024 ))
MEM_TOTAL_MB=$(( MEM_TOTAL / 1024 ))
if   [ "$MEM_PCT" -gt 90 ]; then fail "RAM ${MEM_PCT}% used (${MEM_USED_MB}/${MEM_TOTAL_MB} MB)"
elif [ "$MEM_PCT" -gt 75 ]; then warn "RAM ${MEM_PCT}% used (${MEM_USED_MB}/${MEM_TOTAL_MB} MB)"
else ok "RAM ${MEM_PCT}% used (${MEM_USED_MB}/${MEM_TOTAL_MB} MB)"; fi

# Disk (project dir)
DISK_PCT=$(df -h . | awk 'NR==2{gsub(/%/,""); print $5}')
DISK_FREE=$(df -h . | awk 'NR==2{print $4}')
if   [ "$DISK_PCT" -gt 95 ]; then fail "Disk ${DISK_PCT}% full — only ${DISK_FREE} free"
elif [ "$DISK_PCT" -gt 85 ]; then warn "Disk ${DISK_PCT}% full — ${DISK_FREE} free"
else ok "Disk ${DISK_PCT}% used, ${DISK_FREE} free"; fi

# ════════════════════════════════════════════════════════════════════════
hdr "Docker Containers"
# ════════════════════════════════════════════════════════════════════════

for svc in gluetun backend frontend; do
  # Use compose service label — works regardless of project name
  CID=$(docker ps -q --filter "label=com.docker.compose.service=${svc}" | head -1)
  if [ -z "$CID" ]; then
    # Also check stopped containers
    CID_ANY=$(docker ps -aq --filter "label=com.docker.compose.service=${svc}" | head -1)
    [ -n "$CID_ANY" ] && fail "$svc: exists but is stopped/exited" \
                      || fail "$svc: container not found (never started?)"
    continue
  fi
  STATE=$(docker inspect --format '{{.State.Status}}' "$CID" 2>/dev/null || echo "unknown")
  HEALTH=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$CID" 2>/dev/null || echo "none")
  if [ "$STATE" = "running" ]; then
    if [ "$HEALTH" = "unhealthy" ]; then
      # Don't just say "unhealthy" — gluetun going unhealthy has (at least)
      # two completely different causes needing completely different fixes:
      # a dead/blocked tunnel (autoheal.sh can fix this by rotating
      # VPN_COUNTRY) vs bad OpenVPN credentials (rotating countries is
      # pointless — every server on the account rejects the same wrong
      # credentials identically, so autoheal would just burn cycles).
      # Distinguish them from gluetun's own recent logs instead of leaving
      # that diagnosis to a manual `docker compose logs` dig every time.
      if [ "$svc" = "gluetun" ] && docker logs "$CID" --since 10m 2>&1 | grep -q 'AUTH_FAILED'; then
        fail "$svc: running but UNHEALTHY — AUTH_FAILED in logs. This is a credentials problem, NOT a blocked server — rotating VPN_COUNTRY will NOT fix it. Check VPN_USER/VPN_PASSWORD in .env against your VPN provider's dashboard (Manual/OpenVPN service credentials, not account login) and that the subscription is active."
      else
        fail "$svc: running but UNHEALTHY"
      fi
    elif [ "$HEALTH" = "starting"  ]; then warn "$svc: running — health check still starting"
    else ok "$svc: running [health: ${HEALTH}]"; fi
  else
    fail "$svc: state=${STATE}"
  fi
done

info "All running containers:"
docker ps --format "  · {{.Names}}\t{{.Status}}" 2>/dev/null | head -10

# ════════════════════════════════════════════════════════════════════════
hdr "VPN (Gluetun)"
# ════════════════════════════════════════════════════════════════════════

# Check TCP reachability of gluetun proxy from backend using node (no curl in container)
VPN_REACH=$(dexec backend node -e "
  const net = require('net');
  const s = net.connect(8888, 'gluetun');
  s.on('connect', () => { console.log('ok'); s.destroy(); process.exit(0); });
  s.on('error',   () => { console.log('fail'); process.exit(1); });
  setTimeout(() => { console.log('fail'); process.exit(1); }, 8000);
" 2>/dev/null || echo "fail")
if [ "$VPN_REACH" = "ok" ]; then
  ok "VPN proxy (gluetun:8888) reachable from backend — full test via yt-dlp below"
else
  fail "VPN proxy (gluetun:8888) unreachable from backend"
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Network & HTTPS"
# ════════════════════════════════════════════════════════════════════════

# HTTPS frontend
HTTPS_CODE=$(curl -sk -o /dev/null -w "%{http_code}" --max-time 5 \
  "${BASE}/" 2>/dev/null || echo 0)
if [ "$HTTPS_CODE" = "200" ]; then
  ok "HTTPS:${HTTPS_PORT} serving frontend (200)"
else
  fail "HTTPS:${HTTPS_PORT} not responding (got: ${HTTPS_CODE})"
fi

# SSL cert expiry
CERT_EXP=$(echo | openssl s_client -connect "localhost:${HTTPS_PORT}" \
  -servername localhost 2>/dev/null \
  | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || echo "")
if [ -n "$CERT_EXP" ]; then
  EXP_EPOCH=$(date -d "$CERT_EXP" +%s 2>/dev/null || echo 0)
  DAYS=$(( (EXP_EPOCH - $(date +%s)) / 86400 ))
  if   [ "$DAYS" -lt 7  ]; then fail "SSL cert expires in ${DAYS} days! Every client will fail to connect. Run: bash renew-cert.sh --force"
  elif [ "$DAYS" -lt 30 ]; then warn "SSL cert expires in ${DAYS} days (renew-cert.sh renews inside 30 — check it is in crontab below)"
  else ok "SSL cert valid for ${DAYS} more days"; fi

  # nginx loads the certificate once at startup and serves that copy until it
  # reloads, so a renewed file and a live-but-stale cert look identical unless
  # you compare them. This is what makes a successful renewal appear to have
  # done nothing: the file said 89 days while clients were still getting 16.
  CERT_FILE="/var/lib/tailscale/certs/${CERT_DOMAIN:-quarcnet0.tail84500c.ts.net}.crt"
  FILE_EXP=$(sudo -n cat "$CERT_FILE" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || echo "")
  if [ -n "$FILE_EXP" ]; then
    FILE_DAYS=$(( ($(date -d "$FILE_EXP" +%s 2>/dev/null || echo 0) - $(date +%s)) / 86400 ))
    if [ "$FILE_DAYS" -gt $(( DAYS + 1 )) ]; then
      warn "nginx is serving a STALE certificate — the file on disk has ${FILE_DAYS} days but clients get ${DAYS}. It was renewed and never reloaded. Run: docker compose restart frontend"
    fi
  fi
else
  warn "Could not read SSL certificate (self-signed or nginx not up)"
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Backend API"
# ════════════════════════════════════════════════════════════════════════

# Public health endpoint
HEALTH_RESP=$(curl -sk --max-time 5 "${BASE}/api/health" 2>/dev/null || echo "")
if echo "$HEALTH_RESP" | grep -q '"ok"'; then
  ok "GET /api/health → ok"
else
  fail "GET /api/health → ${HEALTH_RESP:-no response}"
fi

# Auth
AUTHED=false
if [ -n "${ADMIN_PASSWORD:-}" ]; then
  # Built via python3's json.dumps, not raw string interpolation — a password
  # containing a `"` or `\` (likely, for a strong one) would otherwise produce
  # malformed JSON that the server correctly rejects, which looked identical
  # to "wrong password" and was impossible to tell apart from the outside.
  LOGIN_BODY=$(python3 -c "import json,sys; print(json.dumps({'username': sys.argv[1], 'password': sys.argv[2]}))" "$ADMIN_USERNAME" "$ADMIN_PASSWORD" 2>/dev/null)
  LOGIN_RESP=$(curl -sk --max-time 10 \
    -X POST "${BASE}/api/auth/login" \
    -H "Content-Type: application/json" \
    -d "$LOGIN_BODY" \
    -c "$COOKIE" 2>/dev/null || echo "")
  # The actual response shape is {"id":...,"username":...,"role":...} — no
  # "user" or "token" field ever existed. '"user"' as a literal substring
  # never matches inside '"username"' (next char is 'n', not a closing
  # quote), so this reported false failures on every single run regardless
  # of whether login actually succeeded. Matches test.sh's (correct) pattern.
  if echo "$LOGIN_RESP" | grep -qE '"username"|"token"'; then
    ok "POST /api/auth/login → authenticated as '${ADMIN_USERNAME}'"
    AUTHED=true
  else
    ERR=$(echo "$LOGIN_RESP" | grep -oP '"error":"\K[^"]+' || echo "check password")
    warn "Login failed (${ERR}) — skipping authenticated checks"
  fi
else
  warn "ADMIN_PASSWORD not set in .env — skipping authenticated API checks"
fi

if $AUTHED; then
  # Music library
  SONGS_RESP=$(curl -sk --max-time 10 -b "$COOKIE" "${BASE}/api/music" 2>/dev/null || echo "ERR")
  if echo "$SONGS_RESP" | grep -q '^\['; then
    SONG_COUNT=$(echo "$SONGS_RESP" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))" 2>/dev/null || echo "?")
    if   [ "$SONG_COUNT" = "0" ]; then warn "GET /api/music → library is empty"
    elif [ "$SONG_COUNT" = "?" ]; then warn "GET /api/music → response parse error"
    else ok "GET /api/music → ${SONG_COUNT} songs in library"; fi
  else
    fail "GET /api/music → bad response"
  fi

  # Import status
  IMP_RESP=$(curl -sk --max-time 5 -b "$COOKIE" "${BASE}/api/import/status" 2>/dev/null || echo "ERR")
  if [ "$IMP_RESP" = "null" ]; then
    ok "GET /api/import/status → no active job"
  elif echo "$IMP_RESP" | grep -q '"status"'; then
    IMP_STATUS=$(echo "$IMP_RESP" | grep -oP '"status":"\K[^"]+' | head -1 || echo "?")
    IMP_DONE=$(echo "$IMP_RESP" | grep -oP '"done":\K\d+' | head -1 || echo "?")
    IMP_TOTAL=$(echo "$IMP_RESP" | grep -oP '"total":\K\d+' | head -1 || echo "?")
    # The endpoint keeps returning the last job after it finishes, so 'done'
    # and 'error' are leftover state, not something running now.
    if [ "$IMP_STATUS" = "done" ] || [ "$IMP_STATUS" = "error" ]; then
      ok "GET /api/import/status → no job running (last: ${IMP_STATUS}, ${IMP_DONE}/${IMP_TOTAL})"
    else
      warn "GET /api/import/status → active job (status: ${IMP_STATUS}, ${IMP_DONE}/${IMP_TOTAL} done)"
    fi
  else
    fail "GET /api/import/status → unexpected: ${IMP_RESP}"
  fi

  # User stats
  STATS_RESP=$(curl -sk --max-time 5 -b "$COOKIE" "${BASE}/api/me/stats" 2>/dev/null || echo "")
  if echo "$STATS_RESP" | grep -q '"totals"'; then
    PLAYS=$(echo "$STATS_RESP" | grep -oP '"total_plays":\K\d+' | head -1 || echo "?")
    ok "GET /api/me/stats → ${PLAYS} total plays recorded"
  else
    fail "GET /api/me/stats → bad response"
  fi

  # Home feed
  HOME_RESP=$(curl -sk --max-time 5 -b "$COOKIE" "${BASE}/api/home" 2>/dev/null || echo "")
  [ -n "$HOME_RESP" ] && ok "GET /api/home → responding" || fail "GET /api/home → no response"

  # YouTube search (direct, no VPN — tests the youtube route itself)
  YT_ROUTE=$(curl -sk --max-time 10 -b "$COOKIE" \
    "${BASE}/api/youtube/search?q=test&limit=1" 2>/dev/null || echo "")
  if echo "$YT_ROUTE" | grep -qE '^\[|\{\}'; then
    ok "GET /api/youtube/search → endpoint reachable"
  else
    warn "GET /api/youtube/search → unexpected response (yt-dlp may be slow)"
  fi
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Database"
# ════════════════════════════════════════════════════════════════════════

DB_RESULT=$(dexec backend node -e "
  try {
    const { getDb } = require('/app/src/db');
    const db = getDb();
    const songs     = db.prepare('SELECT COUNT(*) as c FROM songs').get().c;
    const users     = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
    const downloads = db.prepare('SELECT COUNT(*) as c FROM downloads').get().c;
    const pending   = db.prepare(\"SELECT COUNT(*) as c FROM downloads WHERE status='pending' OR status='downloading'\").get().c;
    const wal       = Object.values(db.prepare('PRAGMA journal_mode').get())[0];
    console.log(JSON.stringify({ songs, users, downloads, pending, wal }));
  } catch(e) {
    console.log(JSON.stringify({ error: e.message }));
  }
" 2>/dev/null || echo '{"error":"exec failed"}')

if echo "$DB_RESULT" | grep -q '"error"'; then
  ERR=$(echo "$DB_RESULT" | grep -oP '"error":"\K[^"]+' || echo "unknown")
  fail "Database check failed: ${ERR}"
else
  DB_SONGS=$(echo "$DB_RESULT" | grep -oP '"songs":\K\d+'     || echo "?")
  DB_USERS=$(echo "$DB_RESULT" | grep -oP '"users":\K\d+'     || echo "?")
  DB_DL=$(echo "$DB_RESULT"    | grep -oP '"downloads":\K\d+' || echo "?")
  DB_PEND=$(echo "$DB_RESULT"  | grep -oP '"pending":\K\d+'   || echo "0")
  DB_WAL=$(echo "$DB_RESULT"   | grep -oP '"wal":"\K[^"]+'    || echo "?")
  ok "DB accessible — ${DB_SONGS} songs, ${DB_USERS} users, ${DB_DL} downloads"
  DB_SIZE_HUMAN=$(dexec backend du -sh /app/data/music.db 2>/dev/null | awk '{print $1}' || echo "?")
  info "DB size: ${DB_SIZE_HUMAN}"
  [ "$DB_WAL" = "wal" ] && ok "SQLite WAL mode enabled" || warn "SQLite journal mode: ${DB_WAL} (expected wal)"
  [ "${DB_PEND:-0}" -gt 10 ] && warn "${DB_PEND} downloads stuck in pending/downloading state" || true
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Duplicate Songs"
# ════════════════════════════════════════════════════════════════════════

DUPE_RESULT=$(dexec backend node -e "
  try {
    const { getDb } = require('/app/src/db');
    const db = getDb();
    function norm(s) {
      return (s || '').replace(/ı/g, 'i')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase().trim();
    }
    const all = db.prepare('SELECT id, title, artist FROM songs').all();
    const groups = {};
    for (const s of all) {
      const key = norm(s.title) + '||' + norm(s.artist || '');
      (groups[key] = groups[key] || []).push(s);
    }
    const dupes = Object.values(groups).filter(g => g.length > 1);
    const extra = dupes.reduce((n, g) => n + g.length - 1, 0);
    console.log(JSON.stringify({ groups: dupes.length, extra }));
  } catch(e) {
    console.log(JSON.stringify({ error: e.message }));
  }
" 2>/dev/null || echo '{"error":"exec failed"}')

if echo "$DUPE_RESULT" | grep -q '"error"'; then
  warn "Could not check duplicates: $(echo "$DUPE_RESULT" | grep -oP '"error":"\K[^"]+' || echo "unknown")"
else
  DUPE_GROUPS=$(echo "$DUPE_RESULT" | grep -oP '"groups":\K\d+' || echo "0")
  DUPE_EXTRA=$(echo "$DUPE_RESULT"  | grep -oP '"extra":\K\d+'  || echo "0")
  if [ "${DUPE_GROUPS:-0}" -gt 0 ]; then
    warn "${DUPE_GROUPS} duplicate group(s) found — ${DUPE_EXTRA} extra song(s) to remove → run: bash dedupe.sh"
  else
    ok "No duplicate songs found"
  fi
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Music Library (Disk)"
# ════════════════════════════════════════════════════════════════════════

FILE_COUNT=$(dexec backend \
  find /music -type f \( -name "*.mp3" -o -name "*.flac" -o -name "*.wav" \
    -o -name "*.m4a" -o -name "*.ogg" -o -name "*.opus" -o -name "*.aac" \) \
  2>/dev/null | wc -l || echo "?")
if   [ "$FILE_COUNT" = "0" ]; then warn "No audio files found in /music"
elif [ "$FILE_COUNT" = "?" ]; then warn "Could not count files in /music"
else ok "${FILE_COUNT} audio files on disk"; fi

# Writable check
if dexec backend sh -c 'touch /music/.quarc_write_test && rm /music/.quarc_write_test' 2>/dev/null; then
  ok "Music directory is writable"
else
  fail "Music directory is NOT writable — downloads will fail"
fi

# Disk space for music
MDISK_PCT=$(dexec backend df /music 2>/dev/null | awk 'NR==2{gsub(/%/,"",$5); print $5}' || echo "")
MDISK_FREE=$(dexec backend df -h /music 2>/dev/null | awk 'NR==2{print $4}' || echo "?")
if [ -z "$MDISK_PCT" ]; then
  info "Music disk: could not read"
elif [ "$MDISK_PCT" -gt 95 ] 2>/dev/null; then fail "Music disk ${MDISK_PCT}% full — only ${MDISK_FREE} free"
elif [ "$MDISK_PCT" -gt 85 ] 2>/dev/null; then warn "Music disk ${MDISK_PCT}% used — ${MDISK_FREE} free"
else info "Music disk: ${MDISK_PCT}% used, ${MDISK_FREE} free"; fi

# ════════════════════════════════════════════════════════════════════════
hdr "yt-dlp"
# ════════════════════════════════════════════════════════════════════════

YTVER=$(dexec backend yt-dlp --version 2>/dev/null | tr -d '\r\n' || echo "")
if [ -n "$YTVER" ]; then
  ok "yt-dlp installed — version ${YTVER}"
else
  fail "yt-dlp not found in backend container"
fi

# Search now goes through the VPN, because YouTube started refusing yt-dlp's
# search from the server's own IP while VPN downloads kept working — the app
# looked healthy while nobody could add new music. Test the path the app
# actually uses, proxy included.
info "Testing YouTube search via VPN (may take ~10s)..."
YT_PROXY=$(dexec backend sh -c 'echo "$YTDLP_PROXY"' 2>/dev/null | tr -d '\r\n')
YT_RESULT=$(dexec backend yt-dlp \
  "ytsearch1:Rick Astley Never Gonna Give You Up" \
  --dump-json --flat-playlist --no-warnings \
  ${YT_PROXY:+--proxy "$YT_PROXY"} \
  --socket-timeout 15 2>/dev/null | head -1 || echo "")
YT_ID=$(echo "$YT_RESULT" | grep -oP '"id":\s*"\K[^"]+' | head -1 || echo "")
if [ -n "$YT_ID" ]; then
  ok "YouTube search OK (via VPN) — got video ID: ${YT_ID}"
else
  fail "YouTube search failed — nobody can add new music. If the download test below passes, the VPN exit is blocked for search specifically: rotate VPN_COUNTRY, or set YTDLP_SEARCH_DIRECT=1 to search off the VPN"
fi

# Search alone isn't enough to catch real problems: flat-playlist search doesn't
# need to solve YouTube's JS signature challenge, but an actual download does —
# so search can report healthy while every real download is silently failing
# (this is exactly what happened: a broken --js-runtimes value passed search
# checks for a long time before anyone noticed downloads were failing). Run the
# same -x --audio-format mp3 extraction the app actually performs.
#
# Deliberately NOT a viral video (Rick Astley's dQw4w9WgXcQ used to be here) —
# YouTube serves those from edge caches that skip most of the bot-check/PO-token
# gauntlet, so it stayed green through a real production outage that affected
# ordinary videos. This one is a normal official-audio upload, so it actually
# exercises the same path real downloads take.
info "Testing actual audio download+extraction via VPN (may take ~20-30s)..."
# `timeout` runs INSIDE the container so it kills the actual yt-dlp process on
# a stall, not just this script's local wait — a dead-but-still-accepting-
# connections VPN proxy can hang yt-dlp forever with no error otherwise,
# which used to mean check.sh itself would hang right along with it.
DL_ERR=$(dexec backend timeout 75 yt-dlp \
  --proxy http://gluetun:8888 \
  --js-runtimes node \
  --extractor-args "youtubepot-bgutilhttp:base_url=http://bgutil-provider:4416" \
  --socket-timeout 30 \
  -x --audio-format mp3 --no-warnings \
  -o "/tmp/checksh_test.%(ext)s" \
  "https://www.youtube.com/watch?v=zMaNfqfsMtE" 2>&1)
DL_OK=$(dexec backend sh -c 'test -s /tmp/checksh_test.mp3 && echo yes || echo no')
if [ "$DL_OK" = "yes" ]; then
  ok "YouTube download + mp3 extraction OK via VPN"
  dexec backend rm -f /tmp/checksh_test.mp3
else
  fail "YouTube download failed — search works but actual downloads are blocked or broken"
  info "$(echo "$DL_ERR" | tail -3)"
fi

# What the backend actually has — .env alone used to say "2M" while the value
# never reached the container.
BACKEND_RATE=$(dexec backend sh -c 'echo "$YTDLP_RATE_LIMIT"' 2>/dev/null | tr -d '\r\n')
info "YTDLP_RATE_LIMIT in backend: ${BACKEND_RATE:-unlimited (not set)}"

# The fallback the backend uses when YouTube refuses the normal way: the mweb
# client with a PO token from bgutil (yt-dlp's PO-Token guide: "Use a PO Token
# Provider plugin to provide the mweb client with a PO Token for GVS requests").
# mweb's formats need that token, so this passing means the token really is
# being made and used — not just that the provider's port answers.
info "Testing the fallback way (mweb client + PO token), details only..."
POT_OUT=$(dexec backend sh -c 'timeout 75 yt-dlp -v --simulate -f "ba/b" --no-playlist --proxy http://gluetun:8888 --js-runtimes node --extractor-args "youtubepot-bgutilhttp:base_url=http://bgutil-provider:4416" --extractor-args "youtube:player_client=mweb" "https://www.youtube.com/watch?v=zMaNfqfsMtE" 2>&1; echo "__EXIT:$?"')
POT_RC=$(echo "$POT_OUT" | grep -oP '__EXIT:\K[0-9]+' | tail -1)
if echo "$POT_OUT" | grep -qiE "not a bot|try again later"; then
  fail "mweb + PO token is refused too — YouTube is blocking this VPN exit (cookies or a new exit needed)"
elif echo "$POT_OUT" | grep -qiE "PO Token which was not provided|po token.*(not provided|missing)"; then
  fail "mweb needs a PO token and none was provided — the bgutil plugin/server isn't working (versions out of step? run: bash autoheal.sh after rm -f .autoheal_last_update)"
elif [ "$POT_RC" = "0" ]; then
  ok "mweb client + PO token works (the bot-check fallback is ready)"
else
  warn "mweb + PO token test inconclusive (exit ${POT_RC:-?}): $(echo "$POT_OUT" | grep -E '^ERROR' | tail -1 | cut -c1-160)"
fi

# How downloads have actually been going (backend's own numbers).
if [ "$AUTHED" = "true" ]; then
  YT_HEALTH=$(curl -sk --max-time 10 -b "$COOKIE" "${BASE}/api/admin/youtube" 2>/dev/null || echo "")
  YT_SUMMARY=$(echo "$YT_HEALTH" | python3 -c "
import sys, json
from datetime import datetime, timezone
d = json.load(sys.stdin)
h = d.get('lastHour', {}); w = d.get('ways', {}); c = w.get('cookies', {}); p = d.get('pacing', {}); v = d.get('vpnReconnect', {})
by = ', '.join(f\"{k}: {x['ok']} ok / {x['refused']} refused\" for k, x in (h.get('byWay') or {}).items()) or 'none yet'
print(f\"LAST|{h.get('downloadsStarted',0)} downloads in the last hour - {h.get('ok',0)} ok, {h.get('refused',0)} refused by YouTube ({by})\")
print(f\"REFUSED|{h.get('refused',0)}\")
print(f\"WAYS|order now: {' -> '.join(w.get('order') or [])}{'  (preferring ' + w['preferred'] + ')' if w.get('preferred') else ''}\")
if c.get('present'):
    age = ''
    if c.get('modified'):
        days = (datetime.now(timezone.utc) - datetime.fromisoformat(c['modified'].replace('Z','+00:00'))).days
        age = f', exported {days} day(s) ago'
    state = 'valid' if c.get('valid') else 'NOT a Netscape cookie file - ignored'
    print(f\"COOKIES|account cookies: {state}, mode {c.get('mode')}{age}\")
else:
    print(f\"COOKIES|no account cookies (optional - see youtube-cookies/README.md), mode {c.get('mode')}\")
print(f\"PACE|imports paced: {p.get('bulkPerHour')}/hour, {p.get('bulkGapSeconds')}s apart; {p.get('waiting',0)} waiting now\")
last = v.get('last') or {}
lr = f\" - last: {last.get('at','')[:16]} {last.get('before') or '?'} -> {last.get('after') or '?'}{' (error: ' + last['error'] + ')' if last.get('error') else ''}\" if last else ''
print(f\"VPN|automatic VPN reconnect: {'on' if v.get('configured') else 'off (optional - see docker-compose.gluetun-control.example.yml)'}{lr}\")
" 2>/dev/null)
  if [ -z "$YT_SUMMARY" ]; then
    warn "GET /api/admin/youtube → no data (backend not updated?)"
  else
    REFUSED_N=$(echo "$YT_SUMMARY" | grep '^REFUSED|' | cut -d'|' -f2)
    if [ "${REFUSED_N:-0}" -gt 0 ] 2>/dev/null; then warn "$(echo "$YT_SUMMARY" | grep '^LAST|' | cut -d'|' -f2-)"; else ok "$(echo "$YT_SUMMARY" | grep '^LAST|' | cut -d'|' -f2-)"; fi
    for k in WAYS COOKIES PACE VPN; do info "$(echo "$YT_SUMMARY" | grep "^$k|" | cut -d'|' -f2-)"; done
  fi
fi

# Verify YTDLP_PROXY is set inside the backend container
# (if missing, all yt-dlp calls bypass the VPN and hit YouTube directly)
BACKEND_PROXY=$(dexec backend sh -c 'echo "$YTDLP_PROXY"' 2>/dev/null | tr -d '\r\n')
if [ -z "$BACKEND_PROXY" ]; then
  fail "YTDLP_PROXY not set in backend container — yt-dlp bypasses VPN (add YTDLP_PROXY=http://gluetun:8888 to .env)"
else
  ok "YTDLP_PROXY set in backend container: ${BACKEND_PROXY}"
fi

# bgutil-provider generates the proof-of-origin token YouTube requires before
# serving video data — without it, downloads fail with "Sign in to confirm
# you're not a bot" regardless of yt-dlp version or VPN health. No documented
# health endpoint, so just confirm the port accepts a connection — wget exit
# code 4 means the network request itself failed (refused/timed out, i.e.
# actually down); any other code means something answered, which is enough
# to prove the process is up and reachable.
POT_CHECK=$(dexec backend sh -c 'wget -qO- --timeout=5 http://bgutil-provider:4416/ >/dev/null 2>&1; echo "EXIT_CODE:$?"')
POT_EXIT=$(echo "$POT_CHECK" | grep -oP 'EXIT_CODE:\K[0-9]+' || echo "")
if [ "$POT_EXIT" != "4" ] && [ -n "$POT_EXIT" ]; then
  ok "bgutil-provider (PO token server) reachable"
else
  fail "bgutil-provider unreachable from backend — downloads may hit 'Sign in to confirm you're not a bot'"
fi

# Confirm traffic actually exits through the VPN by comparing the host's real IP
# with the IP seen when making a request through gluetun:8888.
# HTTPS on purpose: over plain HTTP, gluetun's proxy adds an X-Forwarded-For
# header with the backend's own Docker address, and ipify reports THAT — so
# "VPN exit" showed 172.19.0.x and this check passed without saying anything
# about the real exit. Through HTTPS the proxy only tunnels, and ipify sees
# the VPN's actual public address. Anything that isn't a public address is
# treated as "couldn't tell", never as proof.
HOST_IP=$(curl -s --max-time 5 https://api.ipify.org 2>/dev/null | tr -d '\r\n' || echo "")
VPN_IP=$(dexec backend python3 -c "
import urllib.request
p = urllib.request.ProxyHandler({'http':'http://gluetun:8888','https':'http://gluetun:8888'})
o = urllib.request.build_opener(p)
try:
  print(o.open('https://api.ipify.org', timeout=8).read().decode().strip())
except:
  pass
" 2>/dev/null | tr -d '\r\n' || echo "")
case "$VPN_IP" in 10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*|127.*) VPN_IP="" ;; esac

if [ -z "$HOST_IP" ] || [ -z "$VPN_IP" ]; then
  warn "Could not verify VPN IP routing (IP check timed out or failed)"
elif [ "$HOST_IP" = "$VPN_IP" ]; then
  fail "VPN not routing traffic — host IP and VPN exit IP are both ${HOST_IP}"
else
  ok "VPN routing confirmed — host: ${HOST_IP}  VPN exit: ${VPN_IP}"
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Last.fm / Radio"
# ════════════════════════════════════════════════════════════════════════

if [ -n "${LASTFM_API_KEY:-}" ]; then
  # 1. Verify the key made it into the backend container
  BACKEND_FM_KEY=$(dexec backend sh -c 'echo "$LASTFM_API_KEY"' 2>/dev/null | tr -d '\r\n')
  if [ -z "$BACKEND_FM_KEY" ]; then
    fail "LASTFM_API_KEY is set in .env but NOT present inside the backend container — re-run: bash deploy.sh"
  elif [ "$BACKEND_FM_KEY" != "$LASTFM_API_KEY" ]; then
    fail "LASTFM_API_KEY mismatch: .env has '${LASTFM_API_KEY}' but backend has '${BACKEND_FM_KEY}'"
  else
    ok "LASTFM_API_KEY present inside backend container"
  fi

  # 2. Test the key against Last.fm directly from the host
  FM_RESP=$(curl -s --max-time 10 \
    "http://ws.audioscrobbler.com/2.0/?method=track.getSimilar&artist=Radiohead&track=Creep&api_key=${LASTFM_API_KEY}&format=json&limit=1" \
    2>/dev/null || echo "")
  if echo "$FM_RESP" | grep -q '"similartracks"'; then
    ok "Last.fm API key valid — similar tracks returned"
  else
    FM_ERR=$(echo "$FM_RESP" | grep -oP '"message":"\K[^"]+' || echo "unexpected response")
    fail "Last.fm API error: ${FM_ERR}"
  fi

  # 3. Test the /api/radio/suggestions endpoint through the app
  if $AUTHED; then
    RADIO_RESP=$(curl -sk --max-time 15 -b "$COOKIE" \
      "${BASE}/api/radio/suggestions?artist=Radiohead&title=Creep" 2>/dev/null || echo "")
    if echo "$RADIO_RESP" | grep -q '\['; then
      SUGG_COUNT=$(echo "$RADIO_RESP" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))" 2>/dev/null || echo "?")
      # An empty array is still valid JSON, so this used to tick green while
      # radio had nothing to play and was silently falling back to random
      # library songs — the failure it exists to catch, reported as health.
      if [ "$SUGG_COUNT" = "0" ]; then
        fail "GET /api/radio/suggestions → 0 suggestions for a song that normally returns 49. YouTube Music is refusing this IP (a running backfill can trigger that), and with RADIO_LASTFM_FALLBACK=off there is nothing underneath — radio is playing random library songs right now"
      else
        ok "GET /api/radio/suggestions → ${SUGG_COUNT} suggestion(s) returned"
      fi
    else
      fail "GET /api/radio/suggestions → unexpected: ${RADIO_RESP:-no response}"
    fi
  fi
else
  warn "LASTFM_API_KEY not set in .env — Radio will use library-only fallback"
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Lyrics (lrclib.net)"
# ════════════════════════════════════════════════════════════════════════

# No API key/proxy needed — lrclib is a free, keyless service reached directly
# (not through the VPN), so this just confirms basic outbound connectivity
# from the backend container plus the endpoint's own caching round-trip.
#
# node -e, not wget: curl isn't in this image (see the VPN check above), and
# busybox's wget bundles its own minimal TLS stack that has a real history of
# failing HTTPS handshakes against hosts that only speak modern/strict TLS —
# a gap this check hit once already (reported "unreachable" here while the
# app's own lyrics lookups, which go through Node's fetch, kept working fine).
# Testing with the exact client the app actually uses is what makes this
# check mean something — a failure here is now a failure the app would hit
# too, not an artifact of the diagnostic tool's own weaker TLS support.
LRCLIB_CHECK=$(dexec backend node -e "
  fetch('https://lrclib.net/api/get?track_name=Never+Gonna+Give+You+Up&artist_name=Rick+Astley', { signal: AbortSignal.timeout(8000) })
    .then(r => { console.log(r.ok ? 'ok' : 'fail:http' + r.status); process.exit(r.ok ? 0 : 1); })
    .catch(e => { console.log('fail:' + e.message); process.exit(1); });
" 2>/dev/null || echo "fail:dexec")
if [ "$LRCLIB_CHECK" = "ok" ]; then
  ok "lrclib.net reachable from backend container"
else
  fail "lrclib.net unreachable from backend — lyrics lookups will fail (${LRCLIB_CHECK:-no response})"
fi

LYRICS_TEST_ID=$(echo "${SONGS_RESP:-}" | python3 -c "import sys,json; a=json.load(sys.stdin); print(a[0]['id'] if a else '')" 2>/dev/null || echo "")
if $AUTHED && [ -n "$LYRICS_TEST_ID" ]; then
  LYRICS_RESP=$(curl -sk --max-time 15 -b "$COOKIE" "${BASE}/api/music/${LYRICS_TEST_ID}/lyrics" 2>/dev/null || echo "")
  LYRICS_STATUS=$(echo "$LYRICS_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status',''))" 2>/dev/null || echo "")
  if [ "$LYRICS_STATUS" = "found" ] || [ "$LYRICS_STATUS" = "not_found" ] || [ "$LYRICS_STATUS" = "instrumental" ] || [ "$LYRICS_STATUS" = "approximate" ]; then
    ok "GET /api/music/:id/lyrics → status=${LYRICS_STATUS}"
  else
    fail "GET /api/music/:id/lyrics → unexpected response: ${LYRICS_RESP:0:120}"
  fi
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Auto-Heal"
# ════════════════════════════════════════════════════════════════════════

# The whole point of autoheal.sh is that a bad VPN/download state fixes
# itself without anyone noticing — but that only works if it's actually
# scheduled. It living in the repo unused is indistinguishable from "working
# fine" until the exact moment it's needed, so check for real instead of
# assuming.
# Both crontabs: autoheal runs as the user, but renew-cert.sh needs root for
# `tailscale cert` and is documented as going in root's. Reading only the
# user's reported a correctly-scheduled renewal as missing.
CRON_LIST=$(crontab -l 2>/dev/null || echo "")
CRON_ROOT=$(sudo -n crontab -l 2>/dev/null || echo "")
CRON_ALL="${CRON_LIST}
${CRON_ROOT}"
if echo "$CRON_LIST" | grep -q 'autoheal\.sh'; then
  ok "autoheal.sh is scheduled in crontab"
else
  fail "autoheal.sh is NOT in crontab — VPN/download failures will NOT self-heal. Add: */5 * * * * cd $(pwd) && bash autoheal.sh >> autoheal.log 2>&1"
fi
# Same reasoning as autoheal: the cert renews itself only if something is
# actually running renew-cert.sh. An unscheduled renewal script is
# indistinguishable from a working one right up until the cert lapses and
# every client drops with a TLS error.
if echo "$CRON_ALL" | grep -q 'renew-cert\.sh'; then
  ok "renew-cert.sh is scheduled in crontab"
else
  if [ -z "$CRON_ROOT" ] && [ "$(id -u)" -ne 0 ]; then
    warn "renew-cert.sh not found in your crontab, and root's could not be read without a sudo password — if you added it there, this warning is wrong. Verify with: sudo crontab -l"
  else
    warn "renew-cert.sh is NOT scheduled — the HTTPS cert will eventually expire with no warning. Add to root: 17 4 * * * cd $(pwd) && bash renew-cert.sh >> renew-cert.log 2>&1"
  fi
fi

if echo "$CRON_LIST" | grep -q 'gluetun-watchdog\.sh'; then
  warn "gluetun-watchdog.sh is still in crontab — it's deprecated (merged into autoheal.sh). Remove its crontab line to avoid the two racing each other."
fi

if [ -f autoheal.log ]; then
  LAST_LINE=$(tail -1 autoheal.log 2>/dev/null)
  LAST_TS=$(echo "$LAST_LINE" | grep -oP '^\[\K[0-9-]+ [0-9:]+' || echo "")
  if [ -n "$LAST_TS" ]; then
    LAST_EPOCH=$(date -d "$LAST_TS" +%s 2>/dev/null || echo 0)
    NOW_EPOCH=$(date +%s)
    AGE=$(( (NOW_EPOCH - LAST_EPOCH) / 60 ))
    if [ "$LAST_EPOCH" -gt 0 ] && [ "$AGE" -lt 20 ]; then
      ok "autoheal.sh last ran ${AGE}m ago: ${LAST_LINE#*] }"
    else
      warn "autoheal.sh's last logged run was ${AGE}m ago (expected every ~5m if cron is active) — cron may not actually be firing"
    fi
  fi
else
  info "No autoheal.log yet — hasn't run, or logging to a different path"
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Tailscale"
# ════════════════════════════════════════════════════════════════════════

if command -v tailscale &>/dev/null; then
  TS_IP=$(tailscale ip 2>/dev/null | head -1 || echo "?")
  TS_STATE="unknown"
  if tailscale status &>/dev/null; then TS_STATE="Running"; fi
  if [ "$TS_STATE" = "Running" ]; then
    ok "Tailscale running — this node: ${TS_IP}"
  else
    warn "Tailscale state: ${TS_STATE}"
  fi
  # Show peer summary
  tailscale status 2>/dev/null | grep -vE '^#|^$' | \
    awk '{printf "  · %-18s  %-8s  %s\n", $2, $4, $5}' | head -8
else
  warn "Tailscale not installed on this host"
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Recent Errors in Logs (last 1h)"
# ════════════════════════════════════════════════════════════════════════

for svc in backend frontend gluetun; do
  C=$(cid "$svc")
  ERR_N=0
  if [ -n "$C" ]; then
    ERR_N=$(docker logs "$C" --since 1h 2>&1 \
      | grep -iE '\b(error|fatal|exception|crash|panic)\b' | wc -l)
    ERR_N=${ERR_N:-0}
  fi
  if   [ "$ERR_N" -gt 20 ]; then fail  "$svc: ${ERR_N} error lines in last hour"
  elif [ "$ERR_N" -gt 5  ]; then warn  "$svc: ${ERR_N} error lines in last hour"
  else ok "$svc: ${ERR_N} error lines in last hour"; fi
done

# Show last few actual errors from backend if any
BC=$(cid backend)
if [ -n "$BC" ]; then
  BACKEND_ERRS=$(docker logs "$BC" --since 1h 2>&1 \
    | grep -iE '\b(error|fatal)\b' | tail -5 || echo "")
  if [ -n "$BACKEND_ERRS" ]; then
    info "Last backend errors:"
    while IFS= read -r line; do info "  $line"; done <<< "$BACKEND_ERRS"
  fi
fi

# ════════════════════════════════════════════════════════════════════════
hdr "Summary"
# ════════════════════════════════════════════════════════════════════════

TOTAL=$((PASS + WARN + FAIL))
printf "\n  ${GREEN}✓ %d passed${NC}  ${YELLOW}⚠ %d warnings${NC}  ${RED}✗ %d failed${NC}  (%d total checks)\n\n" \
  "$PASS" "$WARN" "$FAIL" "$TOTAL"

if [ "${#FAILURES[@]}" -gt 0 ]; then
  printf "${RED}${BOLD}Failed checks:${NC}\n"
  for f in "${FAILURES[@]}"; do
    printf "  ${RED}✗${NC} %s\n" "$f"
  done
  printf "\n"
  exit 1
fi

if   [ "$FAIL" -eq 0 ] && [ "$WARN" -eq 0 ]; then
  printf "${GREEN}${BOLD}All systems healthy.${NC}\n\n"
elif [ "$FAIL" -eq 0 ]; then
  printf "${YELLOW}${BOLD}System OK with ${WARN} warning(s).${NC}\n\n"
fi
