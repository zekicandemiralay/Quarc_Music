#!/usr/bin/env bash
# ============================================================
#  Quarc Music — Data Restore
#  Run on the NEW server from the Quarc_Music directory:
#    bash restore.sh ./backup_20240101_120000
#
#  Restores music.db into a fresh deployment. Put your saved .env
#  in this directory first: backups don't contain it. (Older ones
#  did, and theirs is restored too.)
# ============================================================
set -euo pipefail

BACKUP_DIR="${1:-}"

if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR" ]; then
  echo "Usage: bash restore.sh <backup-dir>"
  echo "  e.g. bash restore.sh ./backup_20240101_120000"
  exit 1
fi

if [ ! -f "$BACKUP_DIR/music.db" ]; then
  echo "ERROR: backup directory must contain music.db"
  exit 1
fi

if [ ! -f "$BACKUP_DIR/.env" ] && [ ! -f .env ]; then
  echo "ERROR: no .env here. Copy your saved one into this directory (or create"
  echo "one from .env.example) and run this again."
  exit 1
fi

echo "Restoring from $BACKUP_DIR ..."

# 1. An old backup's .env (keeps JWT_SECRET, all secrets intact)
if [ -f "$BACKUP_DIR/.env" ]; then
  echo "  · Restoring .env ..."
  cp "$BACKUP_DIR/.env" .env
fi

# 2. Create the backend container and its volume, without the app running
echo "  · Initializing Docker volume ..."
docker compose up --no-start backend
docker compose stop backend

# 3. Restore the database
echo "  · Restoring music.db ..."
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PROJECT=${COMPOSE_PROJECT_NAME:-$(basename "$SCRIPT_DIR" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9_-]//g')}
BACKEND=$(docker ps -aq \
  --filter "label=com.docker.compose.project=${PROJECT}" \
  --filter "label=com.docker.compose.service=backend" | head -1)
if [ -z "$BACKEND" ]; then
  echo "ERROR: backend container not found. Run 'docker compose up -d backend' first."
  exit 1
fi
# A write-ahead log left over from the database being replaced would be
# replayed into the restored file and corrupt it.
docker run --rm --network none --volumes-from "$BACKEND" --entrypoint rm \
  "$(docker inspect --format '{{.Image}}' "$BACKEND")" \
  -f /app/data/music.db-wal /app/data/music.db-shm
docker cp "$BACKUP_DIR/music.db" "$BACKEND:/app/data/music.db"

# 4. Start everything
echo "  · Starting all services ..."
bash deploy.sh

echo ""
echo "Restore complete. Check status: bash check.sh"
echo ""
echo "If your music files are at a different path on this server,"
echo "update MUSIC_DIR in .env and run: bash deploy.sh backend"
