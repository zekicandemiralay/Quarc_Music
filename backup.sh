#!/usr/bin/env bash
# ============================================================
#  Quarc Music — Data Backup
#  Run on the OLD server from the project directory:
#    bash backup.sh
#
#  Creates: ./backup_YYYYMMDD_HHMMSS/
#    music.db     — full SQLite database (users, playlists,
#                   listening history, song metadata)
#
#  NOT included: .env (it holds your secrets — keep your own copy
#  somewhere safe, restoring needs it) and the music files (too
#  large — copy your MUSIC_DIR separately, e.g. with rsync).
# ============================================================
set -euo pipefail

# This project's name as compose derives it, so that a sibling Quarc app's
# "backend" on the same host is never picked up instead.
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PROJECT=${COMPOSE_PROJECT_NAME:-$(basename "$SCRIPT_DIR" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g')}

BACKEND=$(docker ps -q \
  --filter "label=com.docker.compose.project=${PROJECT}" \
  --filter "label=com.docker.compose.service=backend" | head -1)
if [ -z "$BACKEND" ]; then
  echo "ERROR: backend container not running. Start it first: docker compose up -d backend"
  exit 1
fi

BACKUP_DIR="./backup_$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"

echo "Backing up to $BACKUP_DIR ..."

# The database runs in WAL mode: copying music.db alone can miss recent writes
# or catch a half-written page. SQLite's online backup API takes a consistent
# snapshot while the app keeps running.
SNAPSHOT="/tmp/music-backup-$$.db"
trap 'docker exec "$BACKEND" rm -f "$SNAPSHOT" >/dev/null 2>&1 || true' EXIT

echo "  · Snapshotting music.db ..."
docker exec "$BACKEND" node -e "
const Database = require('better-sqlite3');
const db = new Database(process.env.DB_PATH || '/app/data/music.db', { fileMustExist: true });
db.backup('$SNAPSHOT')
  .then(() => db.close())
  .catch((err) => { console.error(err.message); process.exit(1); });
"
docker cp "$BACKEND:$SNAPSHOT" "$BACKUP_DIR/music.db"

# Summary
DB_SIZE=$(du -sh "$BACKUP_DIR/music.db" | awk '{print $1}')
echo ""
echo "Backup complete: $BACKUP_DIR"
echo "  music.db : $DB_SIZE"
echo ""
echo ".env is NOT in the backup. Keep a copy of it somewhere safe (a password"
echo "manager, say): restoring needs it."
echo ""
echo "Next: copy this folder to the new server."
echo "  scp -r $BACKUP_DIR user@new-server:~/Quarc_Music/"
echo ""
echo "Music files: rsync your MUSIC_DIR separately."
