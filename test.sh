#!/usr/bin/env bash
# ============================================================
#  Quarc Music — Feature Regression Tests
#  Tests every API endpoint and feature end-to-end.
#  Run from the project root: bash test.sh
#  Requires ADMIN_PASSWORD set in .env (or env).
#  UPDATE THIS FILE whenever a new API route or feature is added.
# ============================================================

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; DIM='\033[2m'; NC='\033[0m'

PASS=0; WARN=0; FAIL=0; FAILURES=()

pass() { printf "  ${GREEN}✓${NC} %s\n" "$1"; PASS=$((PASS+1)); }
warn() { printf "  ${YELLOW}⚠${NC} %s\n" "$1"; WARN=$((WARN+1)); }
fail() { printf "  ${RED}✗${NC} %s\n" "$1"; FAIL=$((FAIL+1)); FAILURES+=("$1"); }
info() { printf "  ${DIM}·${NC} %s\n" "$1"; }
hdr()  { printf "\n${BOLD}${CYAN}── %s ${NC}\n" "$*"; }

# ── Load .env ────────────────────────────────────────────────
if [ -f .env ]; then
  set -a; source .env 2>/dev/null || true; set +a
fi

HTTPS_PORT=${HTTPS_PORT:-4000}
ADMIN_USERNAME=${ADMIN_USERNAME:-admin}
BASE="https://localhost:${HTTPS_PORT}"
COOKIE=$(mktemp); trap 'rm -f "$COOKIE"' EXIT

# Use a function so quoting is always correct
api() { curl -sk --max-time "${CURL_TIMEOUT:-10}" "$@"; }

# This project's containers only — a sibling Quarc app has a "backend" too.
PROJECT=${COMPOSE_PROJECT_NAME:-$(basename "$(pwd)" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g')}
cid() { docker ps -q \
  --filter "label=com.docker.compose.project=${PROJECT}" \
  --filter "label=com.docker.compose.service=$1" 2>/dev/null | head -1; }

printf "\n${BOLD}Quarc Music — Feature Regression Tests${NC}  $(date '+%Y-%m-%d %H:%M:%S')\n"
info "Target: ${BASE}"

if [ -z "${ADMIN_PASSWORD:-}" ]; then
  printf "\n  ${RED}✗ ADMIN_PASSWORD not set — cannot run tests. Add it to .env.${NC}\n\n"
  exit 1
fi

# Quick connectivity check before attempting auth
CONN_ERR=$(curl -sk --max-time 5 -o /dev/null -w "%{http_code}" "${BASE}/api/health" 2>&1)
if [ "$CONN_ERR" = "000" ]; then
  printf "\n  ${RED}✗ Cannot reach ${BASE} — is the app running? (bash deploy.sh)${NC}\n\n"
  exit 1
fi
info "Connectivity OK (health check → HTTP ${CONN_ERR})"

# ════════════════════════════════════════════════════════════
hdr "Auth"
# ════════════════════════════════════════════════════════════

# Built via python3's json.dumps, not raw string interpolation — a password
# containing a `"` or `\` would otherwise produce malformed JSON that the
# server correctly rejects, indistinguishable from "wrong password" from here.
LOGIN_BODY=$(python3 -c "import json,sys; print(json.dumps({'username': sys.argv[1], 'password': sys.argv[2]}))" "$ADMIN_USERNAME" "$ADMIN_PASSWORD" 2>/dev/null)
LOGIN=$(api -X POST "${BASE}/api/auth/login" \
  -H "Content-Type: application/json" \
  -d "$LOGIN_BODY" \
  -c "$COOKIE")
if echo "$LOGIN" | grep -qE '"username"|"token"'; then
  pass "POST /api/auth/login → authenticated"
else
  ERR=$(echo "$LOGIN" | grep -oP '"error":"\K[^"]+' 2>/dev/null || echo "${LOGIN:-no response}")
  fail "POST /api/auth/login → ${ERR}"
  printf "\n  ${RED}Cannot continue without auth.${NC}\n\n"; exit 1
fi

ME=$(api -b "$COOKIE" "${BASE}/api/auth/me")
if echo "$ME" | grep -q '"username"'; then
  pass "GET /api/auth/me → user info returned"
else
  fail "GET /api/auth/me → unexpected: ${ME}"
fi

# ════════════════════════════════════════════════════════════
hdr "Health"
# ════════════════════════════════════════════════════════════

HEALTH=$(api "${BASE}/api/health")
if echo "$HEALTH" | grep -q '"ok"'; then
  pass "GET /api/health → ok"
else
  fail "GET /api/health → ${HEALTH:-no response}"
fi

# ════════════════════════════════════════════════════════════
hdr "Music Library"
# ════════════════════════════════════════════════════════════

SONGS=$(api -b "$COOKIE" "${BASE}/api/music")
if echo "$SONGS" | grep -q '^\['; then
  SONG_COUNT=$(echo "$SONGS" | python3 -c "import sys,json; a=json.load(sys.stdin); print(len(a))" 2>/dev/null || echo "?")
  if [ "$SONG_COUNT" = "0" ]; then
    warn "GET /api/music → library empty (0 songs) — stream/cover tests will be skipped"
  else
    pass "GET /api/music → ${SONG_COUNT} songs"
  fi
else
  fail "GET /api/music → not a JSON array"
  SONG_COUNT="0"
fi

if [ "${SONG_COUNT:-0}" != "0" ] && [ "${SONG_COUNT:-0}" != "?" ]; then
  FIRST_ID=$(echo "$SONGS" | python3 -c "import sys,json; a=json.load(sys.stdin); print(a[0]['id'])" 2>/dev/null || echo "")
  HAS_COVER=$(echo "$SONGS" | python3 -c "import sys,json; a=json.load(sys.stdin); print(a[0].get('has_cover','false'))" 2>/dev/null || echo "false")

  if [ -n "$FIRST_ID" ]; then
    SONG_CODE=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" "${BASE}/api/music/${FIRST_ID}")
    if [ "$SONG_CODE" = "200" ]; then
      pass "GET /api/music/:id → HTTP 200"
    else
      fail "GET /api/music/:id → HTTP ${SONG_CODE}"
    fi

    STREAM_CODE=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" "${BASE}/api/music/${FIRST_ID}/stream")
    if [ "$STREAM_CODE" = "200" ] || [ "$STREAM_CODE" = "206" ]; then
      pass "GET /api/music/:id/stream → HTTP ${STREAM_CODE}"
    else
      fail "GET /api/music/:id/stream → HTTP ${STREAM_CODE}"
    fi

    # A suffix range ("the last N bytes") is valid per RFC 7233 and some
    # players use it to read trailing tags. The old parser read "-64" as a
    # start of NaN, sent a 206 with a nonsense Content-Length, and then broke
    # the connection when the read stream threw.
    SUFFIX_HDRS=$(api -b "$COOKIE" -o /dev/null -D - -H "Range: bytes=-64" "${BASE}/api/music/${FIRST_ID}/stream" 2>/dev/null | tr -d '\r')
    SUFFIX_CODE=$(echo "$SUFFIX_HDRS" | head -1 | awk '{print $2}')
    SUFFIX_LEN=$(echo "$SUFFIX_HDRS" | grep -i '^content-length:' | awk '{print $2}')
    if [ "$SUFFIX_CODE" = "206" ] && [ "$SUFFIX_LEN" = "64" ]; then
      pass "GET /api/music/:id/stream with a suffix range → 206, exactly 64 bytes"
    else
      fail "GET /api/music/:id/stream 'Range: bytes=-64' → HTTP ${SUFFIX_CODE:-?}, Content-Length ${SUFFIX_LEN:-?} (expected 206 / 64)"
    fi

    # Unsatisfiable ranges must say so rather than opening a stream that can't work.
    BADRANGE_CODE=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" -H "Range: bytes=99999999999-" "${BASE}/api/music/${FIRST_ID}/stream")
    if [ "$BADRANGE_CODE" = "416" ]; then
      pass "GET /api/music/:id/stream with an out-of-range request → HTTP 416"
    else
      fail "GET /api/music/:id/stream past EOF → HTTP ${BADRANGE_CODE} (expected 416)"
    fi

    # Skipping a song drops the connection mid-stream; the server must shrug it off.
    api --max-time 1 --limit-rate 2k -b "$COOKIE" -o /dev/null "${BASE}/api/music/${FIRST_ID}/stream"
    if api "${BASE}/api/health" | grep -q '"ok"'; then
      pass "Stream abandoned by the client → server still healthy"
    else
      fail "Server unhealthy after a client abandoned a stream (see routes/music.js sendFile)"
    fi

    if [ "$HAS_COVER" = "True" ] || [ "$HAS_COVER" = "true" ] || [ "$HAS_COVER" = "1" ]; then
      COVER_CODE=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" "${BASE}/api/music/${FIRST_ID}/cover")
      if [ "$COVER_CODE" = "200" ]; then
        pass "GET /api/music/:id/cover → HTTP 200"
      else
        fail "GET /api/music/:id/cover → HTTP ${COVER_CODE}"
      fi
    else
      info "GET /api/music/:id/cover → skipped (first song has no cover)"
    fi

    LYRICS_RESP=$(api -b "$COOKIE" "${BASE}/api/music/${FIRST_ID}/lyrics")
    LYRICS_STATUS=$(echo "$LYRICS_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status',''))" 2>/dev/null || echo "")
    if [ "$LYRICS_STATUS" = "found" ] || [ "$LYRICS_STATUS" = "not_found" ] || [ "$LYRICS_STATUS" = "instrumental" ] || [ "$LYRICS_STATUS" = "approximate" ]; then
      pass "GET /api/music/:id/lyrics → status=${LYRICS_STATUS}"
    elif [ "$LYRICS_STATUS" = "unavailable" ]; then
      # lrclib couldn't be reached. The route answers 503 and stores NOTHING (a
      # failed lookup used to be saved as "not_found" forever), so this is the
      # correct response to an outage — but worth a flag, since nothing was verified.
      warn "GET /api/music/:id/lyrics → 503 unavailable (lyrics service unreachable; nothing was cached — correct, but the lookup itself wasn't exercised)"
    else
      fail "GET /api/music/:id/lyrics → unexpected response: ${LYRICS_RESP:0:120}"
    fi
  fi

  # Search
  FIRST_TITLE=$(echo "$SONGS" | python3 -c "import sys,json; a=json.load(sys.stdin); print((a[0].get('title','') or '')[:4])" 2>/dev/null || echo "")
  if [ -n "$FIRST_TITLE" ]; then
    SEARCH_RESP=$(api -b "$COOKIE" "${BASE}/api/music?search=$(python3 -c "import urllib.parse; print(urllib.parse.quote('${FIRST_TITLE}'))" 2>/dev/null || echo "$FIRST_TITLE")")
    if echo "$SEARCH_RESP" | grep -q '^\['; then
      pass "GET /api/music?search=… → returns results"
    else
      fail "GET /api/music?search=… → unexpected response"
    fi
  fi
fi

# Scan endpoint (just check it responds, don't trigger a full scan)
SCAN_CODE=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" -X POST "${BASE}/api/music/scan")
if [ "$SCAN_CODE" = "200" ] || [ "$SCAN_CODE" = "202" ]; then
  pass "POST /api/music/scan → HTTP ${SCAN_CODE}"
else
  fail "POST /api/music/scan → HTTP ${SCAN_CODE}"
fi

# ════════════════════════════════════════════════════════════
hdr "Home Feed & Collections"
# ════════════════════════════════════════════════════════════

# NOT $HOME — that's the shell's own home directory, and overwriting it with a
# JSON blob made every later `docker` command fail with
# "open {\"recentlyPlayed\":...}/.docker/config.json: file name too long".
HOME_FEED=$(api -b "$COOKIE" "${BASE}/api/home")
if [ -n "$HOME_FEED" ] && [ "$HOME_FEED" != "null" ]; then
  pass "GET /api/home → responding"
else
  fail "GET /api/home → empty/null"
fi

FEATURED=$(api -b "$COOKIE" "${BASE}/api/featured")
if echo "$FEATURED" | grep -q '^\['; then
  FEAT_COUNT=$(echo "$FEATURED" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))" 2>/dev/null || echo "?")
  pass "GET /api/featured → ${FEAT_COUNT} collection(s)"
else
  warn "GET /api/featured → unexpected response (may be empty)"
fi

MIXES=$(api -b "$COOKIE" "${BASE}/api/mixes")
if echo "$MIXES" | grep -q '^\['; then
  MIX_COUNT=$(echo "$MIXES" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))" 2>/dev/null || echo "?")
  pass "GET /api/mixes → ${MIX_COUNT} mix(es)"
else
  warn "GET /api/mixes → unexpected response (may be empty)"
fi

# Rediscovery is seeded by (user, date): it must not reshuffle between loads
# within a day. (It only exists once the user has plays that are 15+ days old.)
redisc_ids() { python3 -c "import sys,json; m=[x for x in json.load(sys.stdin) if x.get('id')=='rediscovery']; print(','.join(s['id'] for s in m[0]['songs']) if m else 'NONE')" 2>/dev/null; }
MIXES_AGAIN=$(api -b "$COOKIE" "${BASE}/api/mixes")
REDISC_1=$(echo "$MIXES" | redisc_ids)
REDISC_2=$(echo "$MIXES_AGAIN" | redisc_ids)
if [ -z "$REDISC_1" ] || [ -z "$REDISC_2" ]; then
  warn "GET /api/mixes → couldn't read Rediscovery (python3 missing or bad response)"
elif [ "$REDISC_1" = "NONE" ] && [ "$REDISC_2" = "NONE" ]; then
  pass "GET /api/mixes → no Rediscovery for this account (needs plays 15+ days old) — consistent"
elif [ "$REDISC_1" = "$REDISC_2" ]; then
  pass "GET /api/mixes → Rediscovery stable across loads ($(echo "$REDISC_1" | tr ',' '\n' | wc -l | tr -d ' ') songs)"
else
  fail "GET /api/mixes → Rediscovery changed between two loads (should be stable all day)"
fi

# ════════════════════════════════════════════════════════════
hdr "User Data (Likes & Playlists)"
# ════════════════════════════════════════════════════════════

# The keys the app actually uses (frontend/src/store/userDataStore.js). GET
# returns the stored list itself, or null — not {"data": …} like the PUT body —
# so what gets written back afterwards is exactly what was read.
is_list() { python3 -c "import sys,json; v=json.load(sys.stdin); sys.exit(0 if v is None or isinstance(v,list) else 1)" 2>/dev/null; }
# $1: key; the list arrives on stdin (a long one is too big for a command line).
put_userdata() {
  { printf '{"data":'; cat; printf '}'; } | api -b "$COOKIE" -o /dev/null -w "%{http_code}" \
    -X PUT "${BASE}/api/me/data/$1" -H "Content-Type: application/json" --data-binary @-
}

LIKES=$(api -b "$COOKIE" "${BASE}/api/me/data/liked_songs")
if echo "$LIKES" | is_list; then
  pass "GET /api/me/data/liked_songs → accessible"
else
  fail "GET /api/me/data/liked_songs → unexpected: ${LIKES:0:120}"
fi

PLAYLISTS_RESP=$(api -b "$COOKIE" "${BASE}/api/me/data/playlists")
if echo "$PLAYLISTS_RESP" | grep -qE '^\{|^\[|null'; then
  pass "GET /api/me/data/playlists → accessible"
else
  fail "GET /api/me/data/playlists → unexpected: ${PLAYLISTS_RESP}"
fi

# Search history (YouTube + library) — round-trip on the generic user-data
# endpoint under the keys the frontend actually uses (userDataStore.js)
CURRENT_YT_HISTORY=$(api -b "$COOKIE" "${BASE}/api/me/data/youtube_search_history")
YT_HISTORY_CODE=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" -X PUT "${BASE}/api/me/data/youtube_search_history" \
  -H "Content-Type: application/json" -d '{"data":["test.sh search history check"]}')
if [ "$YT_HISTORY_CODE" = "200" ]; then
  pass "PUT /api/me/data/youtube_search_history → saved (HTTP 200)"
  # Restore original
  api -b "$COOKIE" -X PUT "${BASE}/api/me/data/youtube_search_history" \
    -H "Content-Type: application/json" -d "{\"data\":${CURRENT_YT_HISTORY}}" >/dev/null
else
  fail "PUT /api/me/data/youtube_search_history → HTTP ${YT_HISTORY_CODE}"
fi

# Like a song and put the list back (round-trip test). Nothing is written unless
# the current likes were read properly: they are what gets restored.
if [ -n "${FIRST_ID:-}" ] && echo "$LIKES" | is_list; then
  [ "$LIKES" = "null" ] && ORIGINAL_LIKES='[]' || ORIGINAL_LIKES="$LIKES"
  NEW_LIKES=$(echo "$ORIGINAL_LIKES" | python3 -c "import sys,json; l=json.load(sys.stdin); print(json.dumps(l if sys.argv[1] in l else l+[sys.argv[1]]))" "$FIRST_ID")
  LIKE_CODE=$(echo "$NEW_LIKES" | put_userdata liked_songs)
  SAVED=$(api -b "$COOKIE" "${BASE}/api/me/data/liked_songs")
  if [ "$LIKE_CODE" = "200" ] && echo "$SAVED" | grep -q "\"${FIRST_ID}\""; then
    pass "PUT /api/me/data/liked_songs → like saved and read back"
  else
    fail "PUT /api/me/data/liked_songs → HTTP ${LIKE_CODE}, or the like didn't read back"
  fi
  RESTORE_CODE=$(echo "$ORIGINAL_LIKES" | put_userdata liked_songs)
  [ "$RESTORE_CODE" = "200" ] || fail "Restoring the liked songs failed (HTTP ${RESTORE_CODE}) — they may hold one extra song"
fi

# Likes and playlists are saved as whole lists, and Express's default 100kb body
# limit made every save fail once they outgrew it. ~200kb, under a scratch key.
BIG_CODE=$(python3 -c "import json; print(json.dumps(['x' * 36] * 5000))" | put_userdata test_sh_payload)
if [ "$BIG_CODE" = "200" ]; then
  pass "PUT /api/me/data/:key with a 200kb list → HTTP 200"
else
  fail "PUT /api/me/data/:key with a 200kb list → HTTP ${BIG_CODE} (express.json limit too low?)"
fi
echo '[]' | put_userdata test_sh_payload >/dev/null

# ════════════════════════════════════════════════════════════
hdr "Cross-origin access"
# ════════════════════════════════════════════════════════════

# Prints the Access-Control-Allow-Origin the server answers an origin with.
cors_answer() {
  api -D - -o /dev/null -H "Origin: $1" "${BASE}/api/health" | tr -d '\r' \
    | sed -n 's/^[Aa]ccess-[Cc]ontrol-[Aa]llow-[Oo]rigin: //p'
}
if [ "${CORS_ALLOW_ALL:-0}" = "1" ]; then
  warn "CORS_ALLOW_ALL=1 — every website is accepted; allowlist checks skipped"
else
  if [ -z "$(cors_answer https://test-sh.someone-else.ts.net)" ]; then
    pass "CORS → a host on somebody else's tailnet is refused"
  else
    fail "CORS → any *.ts.net site can call the API with the user's cookie"
  fi
  if [ "$(cors_answer https://localhost)" = "https://localhost" ]; then
    pass "CORS → https://localhost (the Android app) is accepted"
  else
    fail "CORS → https://localhost is refused: the Android app cannot connect"
  fi
  if [ -n "${TAILNET_DOMAIN:-}" ]; then
    if [ "$(cors_answer "https://test-sh.${TAILNET_DOMAIN}")" = "https://test-sh.${TAILNET_DOMAIN}" ]; then
      pass "CORS → hosts on ${TAILNET_DOMAIN} are accepted"
    else
      fail "CORS → TAILNET_DOMAIN=${TAILNET_DOMAIN} is set but its hosts are refused — re-run bash deploy.sh"
    fi
  fi
fi

# ════════════════════════════════════════════════════════════
hdr "Deployment & maintenance"
# ════════════════════════════════════════════════════════════

# Two uploads with the same title must not share a file name.
if grep -q '\[%(id)s\]' backend/src/services/ytdlp.js 2>/dev/null; then
  pass "Downloads carry the video id in their file name"
else
  fail "Download file names lost the video id — same-title videos overwrite each other"
fi
if grep -q "'.loudness-'" backend/src/services/scanner.js 2>/dev/null; then
  pass "Library scan skips the loudness pass's temporary files"
else
  fail "Library scan would index .loudness-* temporary files as songs"
fi

# The PO-token plugin and server have to be the same version.
IMG_VERSION=$(sed -n 's/.*image: brainicism\/bgutil-ytdlp-pot-provider:\([0-9][0-9.]*\).*/\1/p' docker-compose.yml 2>/dev/null | head -1)
PIP_VERSION=$(sed -n 's/^ARG BGUTIL_VERSION=//p' backend/Dockerfile 2>/dev/null | tr -d '\r')
if [ -n "$IMG_VERSION" ] && [ "$IMG_VERSION" = "$PIP_VERSION" ]; then
  pass "PO-token server and plugin pinned to the same version (${IMG_VERSION})"
else
  fail "PO-token versions differ: image '${IMG_VERSION}', backend/Dockerfile '${PIP_VERSION}'"
fi

BACKEND_CID=$(cid backend)
if [ -z "$BACKEND_CID" ]; then
  warn "Backend container not visible to this user — container checks skipped (try sudo)"
else
  # compose must refuse to start without a JWT secret rather than use a public one
  JWT_OUT=$(JWT_SECRET= docker compose config -q 2>&1) && JWT_RC=0 || JWT_RC=$?
  if [ "$JWT_RC" != "0" ] && echo "$JWT_OUT" | grep -q 'JWT_SECRET'; then
    pass "docker compose refuses to start without JWT_SECRET"
  elif [ "$JWT_RC" = "0" ]; then
    fail "docker compose accepts an empty JWT_SECRET"
  else
    warn "Could not check JWT_SECRET handling: ${JWT_OUT:0:120}"
  fi

  HAS_INDEX=$(docker exec "$BACKEND_CID" node -e "console.log(require('./src/db').getDb().prepare(\"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_songs_video'\").get() ? 'yes' : 'no')" 2>/dev/null | tr -d '\r\n')
  if [ "$HAS_INDEX" = "yes" ]; then
    pass "Database has the songs.video_id index"
  else
    fail "Database is missing idx_songs_video — re-run bash deploy.sh"
  fi

  # Reads only; used to crash while listing what it had found.
  DEDUPE_OUT=$(bash dedupe.sh --dry-run 2>&1) && DEDUPE_RC=0 || DEDUPE_RC=$?
  if [ "$DEDUPE_RC" = "0" ] && ! echo "$DEDUPE_OUT" | grep -q 'Traceback'; then
    pass "bash dedupe.sh --dry-run → runs cleanly"
  else
    fail "bash dedupe.sh --dry-run failed: $(echo "$DEDUPE_OUT" | tail -2)"
  fi
fi

# ════════════════════════════════════════════════════════════
hdr "Stats"
# ════════════════════════════════════════════════════════════

STATS=$(api -b "$COOKIE" "${BASE}/api/me/stats")
if echo "$STATS" | grep -q '"totals"'; then
  PLAYS=$(echo "$STATS" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('totals',{}).get('total_plays',0))" 2>/dev/null || echo "?")
  pass "GET /api/me/stats → ${PLAYS} total plays"
else
  fail "GET /api/me/stats → unexpected: ${STATS}"
fi

LIB_STATS=$(api -b "$COOKIE" "${BASE}/api/me/stats/library")
if [ -n "$LIB_STATS" ] && [ "$LIB_STATS" != "null" ]; then
  pass "GET /api/me/stats/library → responding"
else
  fail "GET /api/me/stats/library → empty/null"
fi

if [ -n "${FIRST_ID:-}" ]; then
  PLAY_CODE=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" -X POST "${BASE}/api/me/stats/play" \
    -H "Content-Type: application/json" -d "{\"songId\":\"${FIRST_ID}\",\"durationSeconds\":30}")
  if [ "$PLAY_CODE" = "200" ] || [ "$PLAY_CODE" = "204" ]; then
    pass "POST /api/me/stats/play → HTTP ${PLAY_CODE}"
  else
    fail "POST /api/me/stats/play → HTTP ${PLAY_CODE}"
  fi
fi

# ════════════════════════════════════════════════════════════
hdr "YouTube Search & Download"
# ════════════════════════════════════════════════════════════

info "YouTube search may take ~20s (goes through VPN)…"
YT=$(api --max-time 30 -b "$COOKIE" "${BASE}/api/youtube/search?q=test&limit=1")
if echo "$YT" | grep -qE '^\[|\{\}'; then
  YT_COUNT=$(echo "$YT" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))" 2>/dev/null || echo "?")
  pass "GET /api/youtube/search → ${YT_COUNT} result(s)"
  # Every result says what the library already has, so the app can show a video
  # that's already downloaded as such instead of offering to download it twice.
  YT_MARKED=$(echo "$YT" | python3 -c "import sys,json; r=json.load(sys.stdin); print('yes' if r and all('inLibrary' in v and 'similar' in v for v in r) else ('none' if not r else 'no'))" 2>/dev/null || echo "?")
  if [ "$YT_MARKED" = "yes" ]; then
    pass "GET /api/youtube/search → results are marked inLibrary / similar"
  elif [ "$YT_MARKED" = "none" ]; then
    info "GET /api/youtube/search → no results to check the library markers on"
  else
    fail "GET /api/youtube/search → results lack the inLibrary / similar markers (duplicate downloads possible again)"
  fi
else
  warn "GET /api/youtube/search → unexpected (VPN may be slow): ${YT:0:80}"
fi

# A video that's already in the library must never be downloaded a second time:
# the server answers with a job that's already done, pointing at the existing
# song (so even an old app shows it as finished). Uses a library song that came
# from YouTube; nothing is downloaded. (It does add one "done" row to the
# download history each run.)
DUP_VIDEO=$(api -b "$COOKIE" "${BASE}/api/music" | python3 -c "import sys,json; s=[x for x in json.load(sys.stdin) if x.get('video_id')]; print(s[0]['video_id'] if s else '')" 2>/dev/null || echo "")
if [ -n "$DUP_VIDEO" ]; then
  DUP_DL=$(api -b "$COOKIE" -X POST "${BASE}/api/youtube/download" -H "Content-Type: application/json" -d "{\"videoId\":\"${DUP_VIDEO}\",\"title\":\"test.sh duplicate check\"}")
  DUP_OK=$(echo "$DUP_DL" | python3 -c "import sys,json; d=json.load(sys.stdin); s=d.get('song') or {}; print('yes' if d.get('existing') is True and d.get('jobId') and s.get('id') and 'filepath' not in s else 'no')" 2>/dev/null || echo "no")
  if [ "$DUP_OK" = "yes" ]; then
    pass "POST /api/youtube/download for a video already in the library → existing song, no second download"
  else
    fail "POST /api/youtube/download re-downloads a video already in the library: ${DUP_DL:0:160}"
  fi
else
  info "Duplicate-download check skipped — no library song has a YouTube video id yet"
fi

YT_STATUS=$(api -b "$COOKIE" "${BASE}/api/youtube/download/status/nonexistent-id")
if [ "$YT_STATUS" = "404" ] || echo "$YT_STATUS" | grep -q '"error"'; then
  pass "GET /api/youtube/download/status/:id → 404 for unknown job"
else
  warn "GET /api/youtube/download/status/:id → unexpected: ${YT_STATUS}"
fi

# Lyrics are a standard step of EVERY download: looked up alongside the loudness
# analysis and stored before the job is marked done, so a new song already has
# its lyrics. There are three download pipelines (manual download, radio, CSV
# import) and nothing but this check would notice one of them quietly losing the
# step, so verify each still starts the lookup before the loudness analysis and
# attaches it after the scan. (Source-level: a real download is too slow and
# outbound-dependent to run here.)
for ROUTE in youtube radio import; do
  SRC="backend/src/routes/${ROUTE}.js"
  if [ ! -f "$SRC" ]; then
    warn "Lyrics step check skipped for ${ROUTE} — ${SRC} not found (run from the project root)"
    continue
  fi
  ORDER_OK=$(python3 - "$SRC" <<'PY' 2>/dev/null
import sys
s = open(sys.argv[1], encoding='utf-8').read()
i = [s.find(t) for t in ('startLyricsLookup(filepath)', 'analyzeLoudness(filepath)', 'scanFile(filepath)', 'attachLyrics(db, song?.id, lyricsLookup)')]
print('yes' if all(x >= 0 for x in i) and i == sorted(i) else 'no')
PY
)
  if [ "$ORDER_OK" = "yes" ]; then
    pass "Download pipeline '${ROUTE}' fetches lyrics (starts alongside loudness, attached after the scan)"
  else
    fail "Download pipeline '${ROUTE}' lost its lyrics step — new downloads would have no lyrics until first opened (see services/lyrics.js startLyricsLookup/attachLyrics)"
  fi
done

# Song records that go to the client (the radio download endpoints and
# GET /api/music/:id, which feed the player's persisted queue) must not carry the
# lyrics text or the server's file path — now that lyrics exist from download time
# a fresh song's row would otherwise ship them.
if [ -n "${FIRST_ID:-}" ]; then
  ONE_SONG=$(api -b "$COOKIE" "${BASE}/api/music/${FIRST_ID}")
  if echo "$ONE_SONG" | grep -qE '"(lyrics_plain|lyrics_synced|filepath)"'; then
    fail "GET /api/music/:id includes lyrics text or filepath — it goes into the player's persisted queue (use SONG_LIST_COLUMNS)"
  elif echo "$ONE_SONG" | grep -q '"title"'; then
    pass "GET /api/music/:id → song record without lyrics text or file path"
  else
    warn "GET /api/music/:id → unexpected response: ${ONE_SONG:0:100}"
  fi
fi

# ════════════════════════════════════════════════════════════
hdr "Radio / Last.fm"
# ════════════════════════════════════════════════════════════

# Internet radio station directory (proxies Radio Browser — see
# backend/src/routes/radio.js for why this goes through the backend rather
# than the frontend calling Radio Browser directly)
STATIONS=$(api --max-time 15 -b "$COOKIE" "${BASE}/api/radio/stations?tag=rock&limit=5")
if echo "$STATIONS" | grep -q '^\['; then
  STATION_COUNT=$(echo "$STATIONS" | python3 -c "import sys,json; print(len(json.load(sys.stdin)))" 2>/dev/null || echo "?")
  pass "GET /api/radio/stations → ${STATION_COUNT} station(s)"
else
  fail "GET /api/radio/stations → unexpected (all Radio Browser mirrors may be down): ${STATIONS:0:150}"
fi

# Suggestions come from YouTube Music first and fall back to Last.fm, so this
# works with no LASTFM_API_KEY at all — a videoId on the results is the proof
# it came from YouTube Music rather than the fallback. While the fallback is
# silenced (RADIO_LASTFM_FALLBACK=off) YouTube Music is the ONLY source, so a
# result without videoIds isn't a soft warning any more, it's a failure.
LASTFM_MODE="${RADIO_LASTFM_FALLBACK:-on}"
SUGG=$(api --max-time 20 -b "$COOKIE" "${BASE}/api/radio/suggestions?artist=Radiohead&title=Creep")
SUGG_COUNT=$(echo "$SUGG" | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d) if isinstance(d,list) else 0)" 2>/dev/null || echo 0)
if [ "$SUGG_COUNT" -gt 0 ] 2>/dev/null; then
  WITH_ID=$(echo "$SUGG" | python3 -c "import sys,json; print(sum(1 for t in json.load(sys.stdin) if t.get('videoId')))" 2>/dev/null || echo 0)
  if [ "$WITH_ID" -gt 0 ] 2>/dev/null; then
    pass "GET /api/radio/suggestions → ${SUGG_COUNT} suggestion(s), ${WITH_ID} with videoId (YouTube Music)"
  elif [ "$LASTFM_MODE" = "off" ]; then
    fail "GET /api/radio/suggestions → ${SUGG_COUNT} suggestion(s) with no videoId, but the Last.fm fallback is off — where did these come from?"
  else
    warn "GET /api/radio/suggestions → ${SUGG_COUNT} suggestion(s) but no videoId — YouTube Music path down, served by the Last.fm fallback"
  fi
elif [ "$LASTFM_MODE" = "off" ]; then
  fail "GET /api/radio/suggestions → nothing, and there is no fallback (RADIO_LASTFM_FALLBACK=off): the YouTube Music lookup is failing"
else
  fail "GET /api/radio/suggestions → no suggestions: ${SUGG:0:120}"
fi

if [ "$LASTFM_MODE" = "off" ]; then
  warn "Last.fm fallback is SILENCED (RADIO_LASTFM_FALLBACK=off) — YouTube Music is the only source"
fi

# Regression: tags straight off a YouTube download are messy — the artist field
# often lists every credited name ("Zeki Muren, M. Seyran") and the title
# carries upload noise. Both lookups need the tags cleaned first: Last.fm
# matches an exact artist+track pair, and YouTube Music will confidently return
# something unrelated rather than nothing. Untreated, radio silently degrades
# to random library picks.
MESSY=$(api --max-time 20 -b "$COOKIE" "${BASE}/api/radio/suggestions?artist=Radiohead%2C%20Thom%20Yorke&title=Creep%20(Official%20Video)%20%5BHD%5D")
MESSY_COUNT=$(echo "$MESSY" | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d) if isinstance(d,list) else 0)" 2>/dev/null || echo 0)
if [ "$MESSY_COUNT" -gt 0 ] 2>/dev/null; then
  pass "GET /api/radio/suggestions with messy tags → ${MESSY_COUNT} suggestion(s) (cleaning works)"
else
  fail "GET /api/radio/suggestions with messy tags → 0 suggestions; tag cleaning broken: ${MESSY:0:120}"
fi

# A song already in the library must never be downloaded again — the route
# should hand back the existing row instead of opening a job.
SONG_JSON=$(api -b "$COOKIE" "${BASE}/api/music" | python3 -c "
import sys, json
songs = json.load(sys.stdin)
if songs: print(json.dumps(songs[0]))
" 2>/dev/null || echo "")
FIRST_SONG=$(echo "$SONG_JSON" | python3 -c "
import sys, json
s = json.load(sys.stdin)
print(json.dumps({'artist': s.get('artist') or '', 'title': s.get('title') or ''}))
" 2>/dev/null || echo "")

# The library list is cached in localStorage so the app works offline, and
# localStorage caps out around 5MB. Shipping every song's full lyrics in this
# response blew past that, every cache write threw QuotaExceededError into a
# silent catch, and offline mode quietly had nothing to show. Lyrics are
# fetched per-song from /api/music/:id/lyrics, so they have no business here.
LIB_BYTES=$(api -b "$COOKIE" "${BASE}/api/music" | wc -c)
LIB_LYRICS=$(api -b "$COOKIE" "${BASE}/api/music" | grep -c 'lyrics_plain' || true)
LIB_MB=$(python3 -c "print(f'{$LIB_BYTES/1048576:.1f}')" 2>/dev/null || echo "?")
if [ "$LIB_LYRICS" -gt 0 ] 2>/dev/null; then
  fail "GET /api/music includes lyrics text — payload is ${LIB_MB}MB and will overflow the offline cache"
elif [ "$LIB_BYTES" -gt 4194304 ] 2>/dev/null; then
  warn "GET /api/music is ${LIB_MB}MB — approaching localStorage's ~5MB ceiling, offline caching will start failing"
else
  pass "GET /api/music → ${LIB_MB}MB, no lyrics text (fits the offline cache)"
fi

# Seeding on the song's own YouTube id is what makes suggestions reliable
# rather than a name-search guess. The column is populated at download time,
# by the db migration from download history, and by backfillVideoIds.js.
if echo "$SONG_JSON" | grep -q '"video_id"'; then
  pass "GET /api/music → songs carry video_id (radio can seed exactly)"
else
  warn "GET /api/music → no video_id field; migration may not have run — check deploy"
fi

SID=$(echo "$SONG_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin).get('id',''))" 2>/dev/null || echo "")
if [ -n "$SID" ]; then
  SEEDED=$(api --max-time 20 -b "$COOKIE" -G "${BASE}/api/radio/suggestions" --data-urlencode "songId=$SID"     --data-urlencode "artist=$(echo "$FIRST_SONG" | python3 -c "import sys,json; print(json.load(sys.stdin)['artist'])" 2>/dev/null)"     --data-urlencode "title=$(echo "$FIRST_SONG" | python3 -c "import sys,json; print(json.load(sys.stdin)['title'])" 2>/dev/null)")
  SEEDED_N=$(echo "$SEEDED" | python3 -c "import sys,json; d=json.load(sys.stdin); print(len(d) if isinstance(d,list) else 0)" 2>/dev/null || echo 0)
  if [ "$SEEDED_N" -gt 0 ] 2>/dev/null; then
    pass "GET /api/radio/suggestions?songId=… → ${SEEDED_N} suggestion(s) for a real library song"
  else
    fail "GET /api/radio/suggestions?songId=… → nothing for a real library song: ${SEEDED:0:120}"
  fi
fi
if [ -n "$FIRST_SONG" ]; then
  DUP=$(api -b "$COOKIE" -X POST "${BASE}/api/radio/download" -H "Content-Type: application/json" -d "$FIRST_SONG")
  if echo "$DUP" | grep -q '"source"[[:space:]]*:[[:space:]]*"library"'; then
    pass "POST /api/radio/download for a song already in the library → served from library, no download"
  else
    fail "POST /api/radio/download re-downloaded a song already in the library: ${DUP:0:160}"
  fi
else
  warn "No songs in library — library-hit check skipped"
fi

if [ -n "${LASTFM_API_KEY:-}" ]; then
  # Verify key is inside the container
  BACKEND_KEY=$(docker exec -i "$(cid backend)" \
    sh -c 'echo "$LASTFM_API_KEY"' 2>/dev/null | tr -d '\r\n')
  if [ "$BACKEND_KEY" = "$LASTFM_API_KEY" ]; then
    pass "LASTFM_API_KEY present inside backend container"
  else
    fail "LASTFM_API_KEY mismatch or missing in container — re-run bash deploy.sh"
  fi

  # Start a radio download and verify jobId returned
  DL_RESP=$(api -b "$COOKIE" -X POST "${BASE}/api/radio/download" \
    -H "Content-Type: application/json" \
    -d '{"artist":"Radiohead","title":"Creep"}')
  JOB_ID=$(echo "$DL_RESP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('jobId',''))" 2>/dev/null || echo "")
  if echo "$DL_RESP" | grep -q '"source"[[:space:]]*:[[:space:]]*"library"'; then
    pass "POST /api/radio/download → already in library, served without downloading"
  elif [ -n "$JOB_ID" ]; then
    pass "POST /api/radio/download → jobId: ${JOB_ID:0:16}…"

    STATUS=$(api -b "$COOKIE" "${BASE}/api/radio/status/${JOB_ID}")
    if echo "$STATUS" | grep -q '"status"'; then
      JOB_STATUS=$(echo "$STATUS" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','?'))" 2>/dev/null || echo "?")
      pass "GET /api/radio/status/:id → status=${JOB_STATUS}"
    else
      fail "GET /api/radio/status/:id → unexpected: ${STATUS}"
    fi
  else
    fail "POST /api/radio/download → neither jobId nor library hit: ${DL_RESP}"
  fi
else
  warn "LASTFM_API_KEY not set — Last.fm fallback tests skipped (YouTube Music path tested above)"
fi

# ════════════════════════════════════════════════════════════
hdr "Import"
# ════════════════════════════════════════════════════════════

IMP=$(api -b "$COOKIE" "${BASE}/api/import/status")
if [ "$IMP" = "null" ]; then
  pass "GET /api/import/status → no active job (null)"
elif echo "$IMP" | grep -q '"status"'; then
  IMP_S=$(echo "$IMP" | python3 -c "import sys,json; print(json.load(sys.stdin).get('status','?'))" 2>/dev/null || echo "?")
  # The endpoint keeps returning the LAST job after it finishes, so 'done' and
  # 'error' are just leftover state, not something running now.
  if [ "$IMP_S" = "done" ] || [ "$IMP_S" = "error" ]; then
    pass "GET /api/import/status → no job running (last one: ${IMP_S})"
  else
    warn "GET /api/import/status → active job detected (status: ${IMP_S})"
  fi
else
  fail "GET /api/import/status → unexpected: ${IMP}"
fi

# Spotify's own data export (Playlist1.json from "Download your data"). With more
# than one playlist the upload only returns the "choose playlists" list — nothing
# is downloaded until /confirm, and an unconfirmed preview just expires — so this
# is safe to run against a live server.
SPOTIFY_JSON=$(mktemp)  # the upload is named Playlist1.json by curl below
cat > "$SPOTIFY_JSON" <<'JSON'
{"playlists":[
 {"name":"test.sh one","items":[{"track":{"trackName":"Song A","artistName":"Artist","albumName":"Album","trackUri":"spotify:track:a"},"episode":null,"audiobook":null,"localTrack":null},
                               {"track":null,"episode":{"episodeName":"A podcast"},"audiobook":null,"localTrack":null}]},
 {"name":"test.sh two","items":[{"track":{"trackName":"Song B","artistName":"Artist","albumName":"Album","trackUri":"spotify:track:b"}},
                               {"track":{"trackName":"Song C","artistName":"Artist","albumName":"Album","trackUri":"spotify:track:c"}}]}
]}
JSON
# …plus the export's YourLibrary.json, which by its name is the Liked Songs
# (its saved podcast is not music and is left out).
LIBRARY_JSON=$(mktemp)
echo '{"tracks":[{"artist":"Artist","album":"Album","track":"Song L","uri":"spotify:track:l"}],"shows":[{"name":"A show"}],"episodes":[]}' > "$LIBRARY_JSON"
SP_RESP=$(api -b "$COOKIE" -X POST -F "files=@${SPOTIFY_JSON};filename=Playlist1.json;type=application/json" -F "files=@${LIBRARY_JSON};filename=YourLibrary.json;type=application/json" "${BASE}/api/import/spotify")
rm -f "$SPOTIFY_JSON" "$LIBRARY_JSON"
SP_OK=$(echo "$SP_RESP" | python3 -c "import sys,json; d=json.load(sys.stdin); p=[(x['name'],x['tracks'],bool(x.get('isLiked'))) for x in d.get('playlists',[])]; print('yes' if d.get('previewId') and p==[('test.sh one',1,False),('test.sh two',2,False),('Liked Songs',1,True)] else 'no')" 2>/dev/null || echo "no")
if [ "$SP_OK" = "yes" ]; then
  pass "POST /api/import/spotify (Spotify Playlist1.json + YourLibrary.json) → playlists and Liked Songs offered to choose from, podcasts skipped, nothing downloaded"
elif echo "$SP_RESP" | grep -q "already running"; then
  warn "POST /api/import/spotify → skipped, an import is running right now"
else
  fail "POST /api/import/spotify with a Spotify account-export JSON → unexpected: ${SP_RESP:0:160}"
fi

CONF_BAD=$(api -b "$COOKIE" -X POST -H "Content-Type: application/json" -d '{"previewId":"no-such-preview","selected":["x"]}' "${BASE}/api/import/confirm")
if echo "$CONF_BAD" | grep -q "expired"; then
  pass "POST /api/import/confirm → refuses an unknown selection"
else
  fail "POST /api/import/confirm → unexpected: ${CONF_BAD:0:120}"
fi

# "Try failed ones again". The status says how many failures can be retried and
# lists each failure as just name + reason (the retry details stay server-side).
# /retry itself is only probed when it can't start anything: nothing to retry →
# 400, an import running → 409. If the last import left retryable failures,
# calling it would really download them, so that case is skipped.
IMP=$(api -b "$COOKIE" "${BASE}/api/import/status")
IMP_RT=$(echo "$IMP" | python3 -c "
import sys,json
d=json.load(sys.stdin)
if not d: print('none 0 ok')
else:
  clean=all(set(e.keys())<={'track','error'} for e in d.get('errors',[]))
  print(d.get('status','?'), d.get('retryable','missing'), 'ok' if clean else 'leak')
" 2>/dev/null || echo "? ? ?")
read -r RT_STATUS RT_COUNT RT_CLEAN <<< "$IMP_RT"
if [ "$RT_COUNT" = "missing" ]; then
  fail "GET /api/import/status → no 'retryable' count (backend not updated?)"
elif [ "$RT_CLEAN" = "leak" ]; then
  fail "GET /api/import/status → failures carry internal retry details"
elif [ "$RT_STATUS" = "running" ] || [ "$RT_STATUS" = "paused" ]; then
  RETRY=$(api -b "$COOKIE" -X POST "${BASE}/api/import/retry")
  if echo "$RETRY" | grep -q "already running"; then pass "POST /api/import/retry → refused while an import is running"; else fail "POST /api/import/retry while running → unexpected: ${RETRY:0:120}"; fi
elif [ "$RT_COUNT" = "0" ]; then
  RETRY=$(api -b "$COOKIE" -X POST "${BASE}/api/import/retry")
  if echo "$RETRY" | grep -q "Nothing to try again"; then pass "POST /api/import/retry → nothing to retry (status reports 0 retryable)"; else fail "POST /api/import/retry → unexpected: ${RETRY:0:120}"; fi
else
  warn "POST /api/import/retry → skipped: the last import has ${RT_COUNT} failed track(s) a retry would really download"
fi

# ════════════════════════════════════════════════════════════
hdr "Queue & Player (API layer)"
# ════════════════════════════════════════════════════════════

# These are client-side features; verify the data they depend on is healthy
if [ "${SONG_COUNT:-0}" != "0" ] && [ "${SONG_COUNT:-0}" != "?" ]; then
  pass "Library has ${SONG_COUNT} songs — queue, shuffle, radio all have data to work with"
  # Verify all songs have valid IDs (queue pipeline depends on this)
  BAD=$(echo "$SONGS" | python3 -c "
import sys,json
a=json.load(sys.stdin)
bad=[s for s in a if not s.get('id')]
print(len(bad))
" 2>/dev/null || echo "?")
  if [ "$BAD" = "0" ]; then
    pass "All songs have valid IDs (queue/radio pipeline OK)"
  else
    fail "${BAD} songs missing IDs — queue pipeline will break"
  fi
else
  warn "No songs in library — queue, shuffle, radio cannot be tested"
fi

# ════════════════════════════════════════════════════════════
hdr "Auth Cleanup"
# ════════════════════════════════════════════════════════════

LOGOUT_CODE=$(api -b "$COOKIE" -c "$COOKIE" -o /dev/null -w "%{http_code}" -X POST "${BASE}/api/auth/logout")
if [ "$LOGOUT_CODE" = "200" ] || [ "$LOGOUT_CODE" = "204" ]; then
  pass "POST /api/auth/logout → HTTP ${LOGOUT_CODE}"
else
  warn "POST /api/auth/logout → HTTP ${LOGOUT_CODE}"
fi

# Confirm session is gone
AUTHED_AFTER=$(api -b "$COOKIE" -o /dev/null -w "%{http_code}" "${BASE}/api/music")
if [ "$AUTHED_AFTER" = "401" ]; then
  pass "Session invalidated after logout (401)"
else
  warn "Session still active after logout? Got HTTP ${AUTHED_AFTER}"
fi

# ════════════════════════════════════════════════════════════
hdr "Summary"
# ════════════════════════════════════════════════════════════

TOTAL=$((PASS + WARN + FAIL))
printf "\n  ${GREEN}✓ %d passed${NC}  ${YELLOW}⚠ %d warnings${NC}  ${RED}✗ %d failed${NC}  (%d total)\n\n" \
  "$PASS" "$WARN" "$FAIL" "$TOTAL"

if [ "${#FAILURES[@]}" -gt 0 ]; then
  printf "${RED}${BOLD}Failed:${NC}\n"
  for f in "${FAILURES[@]}"; do printf "  ${RED}✗${NC} %s\n" "$f"; done
  printf "\n"; exit 1
fi

if [ "$FAIL" -eq 0 ] && [ "$WARN" -eq 0 ]; then
  printf "${GREEN}${BOLD}All feature tests passed.${NC}\n\n"
elif [ "$FAIL" -eq 0 ]; then
  printf "${YELLOW}${BOLD}Tests passed with ${WARN} warning(s).${NC}\n\n"
fi
