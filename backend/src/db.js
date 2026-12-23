const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'music.db');

let db;

function getDb() {
  if (!db) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
  }
  return db;
}

function initDb() {
  const database = getDb();

  database.exec(`
    CREATE TABLE IF NOT EXISTS songs (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      filepath TEXT NOT NULL UNIQUE,
      title TEXT,
      artist TEXT,
      album TEXT,
      duration REAL,
      track INTEGER,
      year INTEGER,
      has_cover INTEGER DEFAULT 0,
      added_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS downloads (
      id TEXT PRIMARY KEY,
      video_id TEXT NOT NULL,
      title TEXT,
      status TEXT DEFAULT 'pending',
      progress REAL DEFAULT 0,
      error TEXT,
      song_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Migrate user_data if it was created with the old encrypted schema
  const cols = database.pragma('table_info(user_data)').map((c) => c.name);
  if (cols.includes('encrypted_blob')) {
    database.exec('DROP TABLE user_data');
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS user_data (
      user_id TEXT NOT NULL,
      data_key TEXT NOT NULL,
      data_json TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, data_key),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Add user_id to downloads if missing (migration)
  const dlCols = database.pragma('table_info(downloads)').map((c) => c.name);
  if (!dlCols.includes('user_id')) {
    database.exec('ALTER TABLE downloads ADD COLUMN user_id TEXT');
  }

  // Add genre to songs if missing (migration)
  const songCols = database.pragma('table_info(songs)').map((c) => c.name);
  if (!songCols.includes('genre')) {
    database.exec('ALTER TABLE songs ADD COLUMN genre TEXT');
  }

  // Add lyrics cache columns if missing (migration). lyrics_status is NULL
  // for songs never checked yet; 'found' | 'not_found' | 'instrumental' once
  // checked — the route/backfill script use that to avoid re-querying lrclib
  // on every request.
  if (!songCols.includes('lyrics_status')) {
    database.exec(`
      ALTER TABLE songs ADD COLUMN lyrics_status TEXT;
      ALTER TABLE songs ADD COLUMN lyrics_plain TEXT;
      ALTER TABLE songs ADD COLUMN lyrics_synced TEXT;
    `);
  }

  // Every song here came from a YouTube video, so the one identifier that
  // names it exactly is the video id — no spelling, no tags, no ambiguity.
  // It was being thrown away after the download, leaving radio to re-search
  // YouTube Music by artist+title every time it needed a seed. That search is
  // where "sometimes perfect, sometimes half-random" came from: a wrong-but-
  // similar hit (a cover, a live cut, a different song sharing a title) seeds
  // a radio queue that looks valid and isn't.
  // Add loudness normalization columns if missing (migration). Spotify/
  // YouTube/etc. all play songs back at a fixed target loudness instead of
  // whatever volume the original master happens to be — see
  // services/loudness.js. gain_db is what playback actually applies; lufs
  // is kept alongside it only so the gain could be recomputed later
  // without re-running ffmpeg if the target ever changes.
  if (!songCols.includes('loudness_gain_db')) {
    database.exec(`
      ALTER TABLE songs ADD COLUMN loudness_lufs REAL;
      ALTER TABLE songs ADD COLUMN loudness_gain_db REAL;
    `);
  }

  if (!songCols.includes('video_id')) {
    database.exec('ALTER TABLE songs ADD COLUMN video_id TEXT');
    // The downloads table already knows the answer for everything fetched
    // through the app — carry it across rather than making the user re-earn
    // it. 'radio:<uuid>' rows are placeholders from before radio recorded the
    // real id, so they're skipped.
    const filled = database.prepare(`
      UPDATE songs SET video_id = (
        SELECT d.video_id FROM downloads d
        WHERE d.song_id = songs.id
          AND d.status = 'done'
          AND d.video_id IS NOT NULL
          AND d.video_id NOT LIKE 'radio:%'
        ORDER BY d.created_at DESC LIMIT 1
      )
      WHERE video_id IS NULL
    `).run();
    console.log(`[db] added songs.video_id — backfilled ${filled.changes} row(s) from download history`);
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS featured_playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      color TEXT DEFAULT '#7c3aed',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS featured_playlist_songs (
      playlist_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      position INTEGER DEFAULT 0,
      PRIMARY KEY (playlist_id, song_id),
      FOREIGN KEY (playlist_id) REFERENCES featured_playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS listening_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      played_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_lh_user_date ON listening_history(user_id, played_at);
    CREATE INDEX IF NOT EXISTS idx_lh_user_song  ON listening_history(user_id, song_id);
    -- Radio checks "have we already downloaded this exact video?" before every
    -- suggestion download, and the downloads table only ever grows (radio adds
    -- a row per track it fetches). songs.filepath needs no index of its own:
    -- it is UNIQUE, so SQLite already maintains one.
    CREATE INDEX IF NOT EXISTS idx_downloads_video ON downloads(video_id, status);
    CREATE INDEX IF NOT EXISTS idx_downloads_user  ON downloads(user_id);
    -- "Is this video already in the library?" is asked before downloading.
    CREATE INDEX IF NOT EXISTS idx_songs_video ON songs(video_id);
  `);

  // Which library song a Spotify track (artist + title + album, as Spotify
  // names it) turned into. Spotify exports carry no YouTube id, so without
  // this every re-import — the same export again, a newer one, the same song
  // in another playlist — has to search YouTube for every track just to find
  // out it's already here. A row whose song has since been deleted is simply
  // ignored (see routes/import.js).
  database.exec(`
    CREATE TABLE IF NOT EXISTS import_matches (
      source_key TEXT PRIMARY KEY,
      song_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // One row per unordered pair: 'pending' while only from_user_id has asked,
  // flipped to 'accepted' in place once to_user_id agrees — never a second
  // row for the same pair. A decline or an unfriend is just deleting the row;
  // either side can ask again afterward since nothing remembers a decline.
  database.exec(`
    CREATE TABLE IF NOT EXISTS friend_requests (
      id TEXT PRIMARY KEY,
      from_user_id TEXT NOT NULL,
      to_user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (from_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (to_user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE (from_user_id, to_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_fr_to   ON friend_requests(to_user_id, status);
    CREATE INDEX IF NOT EXISTS idx_fr_from ON friend_requests(from_user_id, status);
  `);

  // One row per user, upserted on every playback heartbeat (~every 15-20s
  // from the frontend) and deleted outright on pause/stop/song-end for a
  // snappy "stopped listening" signal — heartbeat_at going stale (no explicit
  // delete) is only the fallback for a closed tab or a crashed client.
  database.exec(`
    CREATE TABLE IF NOT EXISTS now_playing (
      user_id TEXT PRIMARY KEY,
      song_id TEXT NOT NULL,
      heartbeat_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Watches paired for remote control (routes/remote.js). Only a hash of each
  // watch's token is kept.
  database.exec(`
    CREATE TABLE IF NOT EXISTS remote_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT (datetime('now')),
      last_used_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Collaborative playlists — deliberately a separate, real relational
  // model from the per-user JSON blob personal playlists live in (user_data,
  // data_key='playlists'), which has no owner field at all and can't
  // represent "visible/editable by more than one account." Mirrors the
  // featured_playlists/featured_playlist_songs shape already used for
  // admin-curated collections, plus a members table since membership here is
  // per-playlist and admin-curated collections have no such concept. Any
  // member may add/remove songs; only created_by may add/remove members or
  // delete the playlist (enforced in routes, not here).
  database.exec(`
    CREATE TABLE IF NOT EXISTS shared_playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS shared_playlist_members (
      playlist_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      added_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (playlist_id, user_id),
      FOREIGN KEY (playlist_id) REFERENCES shared_playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS shared_playlist_songs (
      playlist_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      position INTEGER DEFAULT 0,
      added_by TEXT,
      added_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (playlist_id, song_id),
      FOREIGN KEY (playlist_id) REFERENCES shared_playlists(id) ON DELETE CASCADE,
      FOREIGN KEY (song_id) REFERENCES songs(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_spm_user ON shared_playlist_members(user_id);
  `);

  // One row per browser/device that's granted notification permission — a
  // user can have several (phone + desktop both subscribed), so this is
  // keyed by the push service's own endpoint URL (globally unique per
  // registration), not by user_id alone.
  database.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
  `);

  ensureAdmin(database);
}

function ensureAdmin(database) {
  const existing = database.prepare("SELECT COUNT(*) as c FROM users WHERE role = 'admin'").get();
  if (existing.c > 0) return;

  const username = process.env.ADMIN_USERNAME || 'admin';
  let password = process.env.ADMIN_PASSWORD;

  if (!password) {
    password = crypto.randomBytes(12).toString('hex');
    console.log('\n╔══════════════════════════════════════════╗');
    console.log('║    Admin account created automatically    ║');
    console.log(`║    Username : ${username.padEnd(26)}║`);
    console.log(`║    Password : ${password.padEnd(26)}║`);
    console.log('║    Save this — it will not show again     ║');
    console.log('╚══════════════════════════════════════════╝\n');
  }

  const salt = crypto.randomBytes(32).toString('hex');
  const hash = bcrypt.hashSync(password, 12);

  database.prepare(
    'INSERT INTO users (id, username, password_hash, salt, role) VALUES (?, ?, ?, ?, ?)'
  ).run(uuidv4(), username, hash, salt, 'admin');
}

// Remember which YouTube video a song came from, so radio can seed its
// suggestions on the exact track instead of searching for it by name again.
// Only ever fills a blank — a song's origin doesn't change, and overwriting
// a known-good id with a guess from some later code path would be a
// regression, not an update.
function setSongVideoId(songId, videoId) {
  if (!songId || !videoId) return;
  getDb().prepare('UPDATE songs SET video_id = ? WHERE id = ? AND video_id IS NULL').run(videoId, songId);
}

// Download jobs live in this process's memory; the rows are only their status.
// Anything still unfinished when the server starts has nothing running behind
// it, and left alone the app polls it forever. Kept out of initDb(), which the
// maintenance scripts also call while the server is running.
function failStaleDownloads() {
  const result = getDb()
    .prepare("UPDATE downloads SET status = 'error', error = ? WHERE status IN ('pending', 'downloading')")
    .run('Interrupted by a server restart — please try again');
  if (result.changes) console.log(`[db] marked ${result.changes} interrupted download(s) as failed`);
}

// Folds the write-ahead log back into the database file on the way out.
function closeDb() {
  if (!db) return;
  db.close();
  db = undefined;
}

module.exports = { getDb, initDb, setSongVideoId, failStaleDownloads, closeDb };
