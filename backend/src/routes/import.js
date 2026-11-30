const express = require('express');
const router = express.Router();
const multer = require('multer');
const AdmZip = require('adm-zip');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { requireAuth } = require('../middleware/auth');
const { searchAndDownload, downloadAudioWithRetry, withTimeout } = require('../services/ytdlp');
const { scanFile } = require('../services/scanner');
const { analyzeLoudness, applyGain } = require('../services/loudness');
const { startLyricsLookup, attachLyrics } = require('../services/lyrics');
const { getDb, setSongVideoId } = require('../db');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const MUSIC_DIR = () => process.env.MUSIC_DIR || '/music';

// In-memory job status per user
const importJobs = new Map();

// The AbortController for whichever download is currently in flight for a
// user's import, keyed the same way as importJobs. Separate from the job
// object itself rather than a field on it — job is serialized wholesale as
// the /status response, and an AbortController has nothing worth sending a
// client anyway. Each track gets its own fresh controller that overwrites
// the previous one, so /cancel always reaches whatever is actually running
// at the moment it's clicked.
const jobAbortControllers = new Map();

// Parsed-but-not-yet-started YouTube imports, keyed by a one-time id. A
// Takeout export is often dozens of playlists — workout routines, tutorials,
// recipe videos — mixed in with actual music, and there was no way to leave
// any of them out short of editing the ZIP by hand before upload. Parsing
// now returns a playlist list with track counts for the user to choose from
// instead of starting the download immediately; POST /youtube/confirm below
// is what actually starts it, for whichever subset was picked.
//
// Holds only the already-parsed { playlistName, isLiked, tracks } objects,
// not the uploaded file bytes — for even a very large export that's a few
// hundred KB at most. Swept on every new preview rather than on a timer, so
// an abandoned one (uploaded, then never confirmed) doesn't sit forever.
const importPreviews = new Map();
const PREVIEW_TTL_MS = 30 * 60 * 1000;

function sweepStalePreviews() {
  const cutoff = Date.now() - PREVIEW_TTL_MS;
  for (const [id, p] of importPreviews) {
    if (p.createdAt < cutoff) importPreviews.delete(id);
  }
}

function parseCsv(text) {
  // Strip UTF-8 BOM — present when exported from Windows or some Android email clients
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];

  function parseRow(line) {
    const fields = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (inQuotes && line[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = !inQuotes;
      } else if (c === ',' && !inQuotes) {
        fields.push(field); field = '';
      } else {
        field += c;
      }
    }
    fields.push(field);
    return fields;
  }

  const headers = parseRow(lines[0]).map(h => h.trim().toLowerCase());
  return lines.slice(1).map(line => {
    const values = parseRow(line);
    return Object.fromEntries(headers.map((h, i) => [h, (values[i] || '').trim()]));
  });
}

function playlistNameFromFilename(filename) {
  return path.basename(filename, path.extname(filename)).trim() || 'Imported Playlist';
}

function isLikedSongsName(name) {
  const n = name.toLowerCase().replace(/[_\-]/g, ' ').trim();
  return n === 'liked songs' || n === 'liked videos' || n === 'liked from radio';
}

function firstArtist(raw) {
  // Exportify separates multiple artists with ";" — use only the first
  return (raw || '').split(';')[0].trim();
}

function csvToPlaylist(filename, buffer) {
  const rows = parseCsv(buffer.toString('utf8'));
  const tracks = rows
    .map(r => {
      const durationMs = parseInt(r['duration (ms)'] || r['duration_ms'] || '0', 10);
      return {
        name: r['track name'] || r['name'] || '',
        artist: firstArtist(r['artist name(s)'] || r['artist'] || ''),
        album: r['album name'] || r['album'] || '',
        durationSecs: durationMs > 0 ? Math.round(durationMs / 1000) : null,
      };
    })
    .filter(t => t.name);
  const playlistName = playlistNameFromFilename(filename);
  const isLiked = isLikedSongsName(playlistName);
  return { playlistName, isLiked, newestFirst: isLiked, tracks }; // Exportify lists Liked Songs newest-first
}

// Spotify's own data export (Spotify account → Privacy → "Download your data"
// → Account data), as opposed to Exportify's CSVs. Its playlists come as
// Playlist1.json — a big library is split into Playlist1.json, Playlist2.json,
// … — each holding every playlist in that part:
//   { "playlists": [ { "name", "lastModifiedDate", "description", "numberOfFollowers",
//       "items": [ { "track": { "trackName", "artistName", "albumName", "trackUri" } | null,
//                    "episode", "audiobook", "localTrack", "addedDate" } ] } ] }
// An item is a song only when it has a `track`; podcast episodes and audiobook
// chapters are skipped. A `localTrack` (a file from the listener's own
// computer) is still a song with a name, but all it carries is a
// "spotify:local:<artist>:<album>:<title>:<seconds>" uri, so it's read from that.
// The export ZIP holds plenty of other JSON (streaming history, account data,
// …); anything without a `playlists` list isn't this format and is ignored.
// There's no track length in this format, unlike Exportify's.
function spotifyLocalTrack(localTrack) {
  const m = /^spotify:local:([^:]*):([^:]*):([^:]*):(\d*)$/.exec(localTrack?.uri || '');
  if (!m) return null;
  const dec = (s) => { const v = s.replace(/\+/g, ' '); try { return decodeURIComponent(v).trim(); } catch { return v.trim(); } };
  const secs = Number(m[4]);
  return { name: dec(m[3]), artist: dec(m[1]), album: dec(m[2]), durationSecs: secs > 0 ? secs : null };
}

function spotifyAccountJsonToPlaylists(buffer) {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  if (!data || !Array.isArray(data.playlists)) return [];
  return data.playlists.map((pl) => {
    const tracks = [];
    const seen = new Set(); // the same song twice in one playlist is added once anyway
    for (const item of Array.isArray(pl?.items) ? pl.items : []) {
      const t = item?.track
        ? { name: (item.track.trackName || '').trim(), artist: firstArtist(item.track.artistName), album: (item.track.albumName || '').trim(), durationSecs: null }
        : item?.localTrack ? spotifyLocalTrack(item.localTrack) : null;
      if (!t || !t.name) continue;
      const key = item?.track?.trackUri || `${t.artist}\u0000${t.name}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tracks.push(t);
    }
    const playlistName = (typeof pl?.name === 'string' && pl.name.trim()) || 'Imported Playlist';
    return { playlistName, isLiked: isLikedSongsName(playlistName), tracks };
  });
}

// The same export puts Liked Songs in a separate file, YourLibrary.json:
//   { "tracks": [ { "artist", "album", "track", "uri" } ],
//     "shows", "episodes", "bannedTracks", "artists", "bannedArtists", "other" }
// Recognised by that file name (case aside): a file named YourLibrary.json IS
// the Liked Songs, whether uploaded on its own or inside the export ZIP. Only
// `tracks` is music — saved podcast shows and episodes are left out.
//
// Order: assumed newest-liked first, the way Spotify lists Liked Songs (and
// Exportify's Liked Songs file is) — newestFirst makes the route flip it, since
// the liked store keeps the oldest at index 0.
const SPOTIFY_LIBRARY_FILE = 'yourlibrary.json';

function spotifyLibraryJsonToLiked(buffer) {
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || !Array.isArray(data.tracks)) return null;
  const tracks = [];
  const seen = new Set();
  for (const t of data.tracks) {
    const name = (t?.track || '').trim();
    if (!name) continue;
    const key = t.uri || `${t.artist}\u0000${name}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tracks.push({ name, artist: firstArtist(t.artist), album: (t.album || '').trim(), durationSecs: null });
  }
  return { playlistName: 'Liked Songs', isLiked: true, newestFirst: true, tracks };
}

// Spotify lets two playlists share a name. The import finds a user's playlists
// by name, so they'd be merged into one, and the "choose playlists" list
// couldn't tell them apart — give the later ones " (2)", " (3)", ….
function uniquePlaylistNames(playlists) {
  const used = new Set();
  for (const p of playlists) {
    let name = p.playlistName;
    for (let k = 2; used.has(name); k++) name = `${p.playlistName} (${k})`;
    p.playlistName = name;
    used.add(name);
  }
  return playlists;
}

// Accepts: Exportify CSVs (one, several, or a ZIP of them) and Spotify's own
// account-data export (Playlist1.json, Playlist2.json, … and YourLibrary.json
// for Liked Songs, or the whole ZIP).
function parseUploadedFiles(files) {
  const playlists = [];
  const addFile = (name, getData) => {
    const lower = name.toLowerCase();
    if (path.basename(lower) === SPOTIFY_LIBRARY_FILE) {
      const liked = spotifyLibraryJsonToLiked(getData());
      if (liked) playlists.push(liked);
    } else if (lower.endsWith('.csv')) playlists.push(csvToPlaylist(name, getData()));
    else if (lower.endsWith('.json')) playlists.push(...spotifyAccountJsonToPlaylists(getData()));
  };
  for (const file of files) {
    const name = file.originalname;
    if (name.toLowerCase().endsWith('.zip')) {
      const zip = new AdmZip(file.buffer);
      for (const entry of zip.getEntries()) {
        if (!entry.isDirectory) addFile(entry.name, () => entry.getData());
      }
    } else {
      addFile(name, () => file.buffer);
    }
  }
  return uniquePlaylistNames(playlists.filter(p => p.tracks.length > 0));
}

const UPSERT_SQL = `
  INSERT INTO user_data (user_id, data_key, data_json, updated_at)
  VALUES (?, ?, ?, datetime('now'))
  ON CONFLICT(user_id, data_key)
  DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
`;

// Persist job state + remaining playlists to DB so restarts can offer resume
function persistImportState(userId, job, playlists, pli, ti) {
  try {
    const db = getDb();
    const state = {
      status: job.status,
      done: job.done,
      total: job.total,
      errors: job.errors,
      playlistNames: job.playlists,
      currentPlaylist: job.currentPlaylist,
      playlists,   // remaining (unfinished) track lists
      playlistIndex: pli,
      trackIndex: ti,
    };
    db.prepare(UPSERT_SQL).run(userId, 'import_job', JSON.stringify(state));
  } catch {}
}

async function downloadWithRetry(track, maxAttempts = 3, signal) {
  // Cancellation is only wired up for the known-video path (Takeout imports
  // always carry a videoId, which is the case this was reported against).
  // The search-based path below — used only for Spotify tracks, which have
  // no video id to download by — doesn't check signal, so a cancel won't
  // interrupt one already in flight; it's a smaller, riskier function
  // (several scored candidates tried in turn) that this didn't touch.
  if (track.videoId) return downloadAudioWithRetry(track.videoId, MUSIC_DIR(), () => {}, maxAttempts, signal);

  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await withTimeout(searchAndDownload(track.artist, track.name, track.album, track.durationSecs || null, MUSIC_DIR(), () => {}), 5 * 60 * 1000, 'Download timed out after 5 minutes');
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts - 1) {
        await new Promise(r => setTimeout(r, 4000 * (attempt + 1))); // 4s, 8s backoff
      }
    }
  }
  throw lastErr;
}

// Normalize for case-insensitive comparison including Turkish and other diacritics
function normalizeStr(s) {
  return (s || '').replace(/ı/g, 'i').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

function buildSongLookup(db) {
  const map = new Map();
  for (const s of db.prepare('SELECT id, title, artist, filepath FROM songs').all()) {
    const t = normalizeStr(s.title);
    const a = normalizeStr(s.artist || '');
    if (!map.has(`${t}||${a}`)) map.set(`${t}||${a}`, s);
    if (!map.has(`t:${t}`)) map.set(`t:${t}`, s);
  }
  return map;
}

// Exact match only — deliberately NOT fuzzy. This is only used for YouTube Takeout
// tracks, where track.name IS the video's own title, so an exact match is
// unambiguous. Spotify tracks never call this: their title comes from a different
// source than the library's (YouTube-derived) titles, so pre-matching against the
// library before searching risked silently treating an unrelated, already-
// downloaded song as "this one." They always search first and let the scored
// YouTube result decide — yt-dlp and scanFile already dedupe by video/file, so nothing
// is lost by not pre-checking.
function lookupSong(map, title, artist) {
  const t = normalizeStr(title);
  const a = normalizeStr(artist || '');
  return map.get(`${t}||${a}`) || map.get(`t:${t}`) || null;
}

async function runImport(userId, playlists, startPli = 0, startTi = 0) {
  const job = importJobs.get(userId);
  const db = getDb();

  // On fresh start compute total; on resume keep existing total/done
  if (startPli === 0 && startTi === 0) {
    job.total = playlists.reduce((s, p) => s + p.tracks.length, 0);
    job.done = 0;
    job.errors = [];
  }
  job.control = 'running';

  // JS-side song lookup: avoids per-track SQL queries and handles non-ASCII case folding
  const songLookup = buildSongLookup(db);

  // Create regular playlists up front (liked songs go to a separate store)
  const playlistIds = {};
  {
    const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'playlists');
    const userPlaylists = row ? JSON.parse(row.data_json) : [];
    for (const pl of playlists) {
      if (pl.isLiked) continue;
      let existing = userPlaylists.find(p => p.name === pl.playlistName);
      if (!existing) {
        existing = { id: uuidv4(), name: pl.playlistName, songs: [] };
        userPlaylists.push(existing);
      }
      playlistIds[pl.playlistName] = existing.id;
    }
    db.prepare(UPSERT_SQL).run(userId, 'playlists', JSON.stringify(userPlaylists));
  }

  persistImportState(userId, job, playlists, startPli, startTi);

  outer: for (let pli = startPli; pli < playlists.length; pli++) {
    const playlist = playlists[pli];
    job.currentPlaylist = playlist.playlistName;
    const playlistId = playlistIds[playlist.playlistName];
    const trackStart = pli === startPli ? startTi : 0;

    for (let ti = trackStart; ti < playlist.tracks.length; ti++) {
      const track = playlist.tracks[ti];

      // Pause: wait until resumed or cancelled
      if (job.control === 'paused') {
        job.status = 'paused';
        job.currentTrack = null;
        persistImportState(userId, job, playlists, pli, ti);
        while (job.control === 'paused') {
          await new Promise(r => setTimeout(r, 300));
        }
        if (job.control === 'cancel_requested') break outer;
        job.status = 'running';
      }
      if (job.control === 'cancel_requested') break outer;

      const label = track.videoId
        ? track.name
        : (track.artist ? `${track.artist} - ${track.name}` : track.name);
      job.currentTrack = label;

      // Fresh per track — this is what /cancel actually reaches. Overwriting
      // the previous entry is deliberate: by the time a new one is created
      // the last one has already settled, so there's never a question of
      // which download a cancel click is meant to stop.
      const controller = new AbortController();
      jobAbortControllers.set(userId, controller);

      try {
        // Only pre-check the library for known-video (YouTube Takeout) tracks —
        // see lookupSong for why Spotify tracks always search first instead.
        let song = (track.videoId && track.name) ? lookupSong(songLookup, track.name, track.artist) : null;

        if (!song) {
          const filepath = await downloadWithRetry(track, 3, controller.signal);
          if (filepath) {
            // Already a per-track background wait (the download itself), so
            // folding this in doesn't add a new kind of delay to the import,
            // just extends one it already has. See services/loudness.js.
            // Applied before scanFile so duration/cover get read from the
            // final, gain-adjusted file rather than the pre-gain one. Lyrics are
            // fetched in parallel with that (see services/lyrics.js), so every
            // imported song has them too. Bounded and non-fatal; the service paces
            // its requests, so a big import can't trip lrclib's rate limit.
            const lyricsLookup = startLyricsLookup(filepath);
            let loudness = null;
            try {
              loudness = await analyzeLoudness(filepath);
              if (loudness && loudness.gainDb > 0) await applyGain(filepath, loudness.gainDb);
            } catch (err) {
              console.error(`Loudness analysis failed for ${filepath}:`, err.message);
            }
            song = await scanFile(filepath);
            setSongVideoId(song?.id, track.videoId); // no-op for CSV imports, which have none
            if (song?.id && loudness) {
              db.prepare('UPDATE songs SET loudness_lufs = ?, loudness_gain_db = 0 WHERE id = ?')
                .run(loudness.lufs, song.id);
            }
            await attachLyrics(db, song?.id, lyricsLookup);
            // Keep lookup current so later tracks in the same import don't re-download
            if (song) {
              const t = normalizeStr(song.title);
              const a = normalizeStr(song.artist || '');
              songLookup.set(`${t}||${a}`, song);
              if (!songLookup.has(`t:${t}`)) songLookup.set(`t:${t}`, song);
            } else {
              // Download succeeded but metadata scanning failed (scanFile logs the
              // parse error to stderr, not here) — without this, the track just
              // vanishes with zero trace in [import]-filtered logs or job.errors.
              console.log(`[import] FAILED "${label}": Downloaded file at "${filepath}" could not be scanned`);
              job.errors.push({ track: label, error: `Downloaded file could not be scanned: ${filepath}` });
            }
          } else {
            console.log(`[import] FAILED "${label}": Download returned no file path`);
            job.errors.push({ track: label, error: 'Download returned no file path' });
          }
        }

        if (song) {
          if (playlist.isLiked) {
            const likedRow = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'liked_songs');
            const liked = likedRow ? JSON.parse(likedRow.data_json) : [];
            if (!liked.includes(song.id)) {
              liked.push(song.id);
              db.prepare(UPSERT_SQL).run(userId, 'liked_songs', JSON.stringify(liked));
            }
          } else {
            const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'playlists');
            const userPlaylists = row ? JSON.parse(row.data_json) : [];
            const pl = userPlaylists.find(p => p.id === playlistId);
            if (pl && !pl.songs.includes(song.id)) {
              pl.songs.push(song.id);
              db.prepare(UPSERT_SQL).run(userId, 'playlists', JSON.stringify(userPlaylists));
            }
          }
        }
      } catch (err) {
        if (err.cancelled) {
          // Deliberately stopped, not failed — doesn't count toward done,
          // doesn't show up in the failed-tracks list. job.control was set
          // to 'cancel_requested' by /cancel before it aborted this, so the
          // status line below already resolves to 'cancelled'.
          break outer;
        }
        console.log(`[import] FAILED "${label}": ${err.message}`);
        job.errors.push({ track: label, error: err.message });
      }

      job.done++;
      if (job.done % 5 === 0) persistImportState(userId, job, playlists, pli, ti + 1);
    }
  }

  jobAbortControllers.delete(userId);
  job.status = job.control === 'cancel_requested' ? 'cancelled' : 'done';
  job.currentTrack = null;
  job.currentPlaylist = null;
  job.control = 'idle';
  persistImportState(userId, job, [], 0, 0);
}

// Parse a single Google Takeout playlist JSON buffer.
//
// Kept for any older or hand-built export that happens to use this shape,
// but it is NOT what a real Takeout export actually contains — a real one
// is takeoutCsvToPlaylist below. This JSON shape looks like a guess at the
// YouTube Data API's playlistItems.list response rather than something
// Takeout has ever produced, which is why every real export hit "No tracks
// found": the parser was only ever looking for a file type that doesn't
// exist in the ZIP.
function takeoutJsonToPlaylist(entryName, buffer) {
  try {
    const data = JSON.parse(buffer.toString('utf8'));
    if (!data.playlistItems || !Array.isArray(data.playlistItems)) return null;
    const name = data.snippet?.title || playlistNameFromFilename(entryName);
    const tracks = data.playlistItems
      .filter(item => item.contentDetails?.videoId)
      .map(item => ({
        name: item.snippet?.title || item.contentDetails.videoId,
        videoId: item.contentDetails.videoId,
      }));
    return tracks.length > 0 ? { playlistName: name, isLiked: isLikedSongsName(name), tracks } : null;
  } catch {
    return null;
  }
}

// Parse a single Google Takeout "<playlist title> videos.csv" file — the
// actual real export format (confirmed against a real Takeout download):
// header "Video ID,Playlist video creation timestamp", one row per video,
// no title/artist/anything else. That's fine: track.videoId goes straight
// to a by-id download (see downloadWithRetry), so no title is ever needed
// to fetch the right file — the real title comes from yt-dlp once it's
// actually downloaded.
//
// The same ZIP also contains "playlists.csv", one row per playlist with
// columns like "Playlist ID", "Playlist title (original)", etc. — a totally
// different shape, not a list of videos at all. Checking for a "video id"
// column (rather than hardcoding "not named playlists.csv") is what skips
// it, which also means a file that happens to be empty or malformed is
// skipped the same way rather than crashing the whole import.
function takeoutCsvToPlaylist(filename, buffer) {
  const rows = parseCsv(buffer.toString('utf8'));
  if (!rows.length || !('video id' in rows[0])) return null;

  const tracks = rows
    .map(r => (r['video id'] || '').trim())
    .filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)) // a real YouTube video id is always exactly 11 chars
    .map(videoId => ({ name: videoId, videoId }));
  if (!tracks.length) return null;

  // Takeout always names the file "<title> videos.csv" — strip that suffix
  // so the playlist lands with the name it actually has in YouTube, not
  // "<name> videos".
  const playlistName = playlistNameFromFilename(filename).replace(/ videos$/i, '').trim() || 'Imported Playlist';
  return { playlistName, isLiked: isLikedSongsName(playlistName), tracks };
}

// Accepts: a Google Takeout ZIP, or individual playlist CSV/JSON files
function parseYouTubeTakeout(files) {
  const playlists = [];
  for (const file of files) {
    const name = file.originalname;
    if (name.toLowerCase().endsWith('.zip')) {
      const zip = new AdmZip(file.buffer);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const lower = entry.name.toLowerCase();
        const pl = lower.endsWith('.csv') ? takeoutCsvToPlaylist(entry.name, entry.getData())
          : lower.endsWith('.json') ? takeoutJsonToPlaylist(entry.name, entry.getData())
          : null;
        if (pl) playlists.push(pl);
      }
    } else if (name.toLowerCase().endsWith('.csv')) {
      const pl = takeoutCsvToPlaylist(name, file.buffer);
      if (pl) playlists.push(pl);
    } else if (name.toLowerCase().endsWith('.json')) {
      const pl = takeoutJsonToPlaylist(name, file.buffer);
      if (pl) playlists.push(pl);
    }
  }
  return playlists;
}

router.use(requireAuth);

// Shared by /spotify (starts immediately — Exportify exports are small
// enough that a selection step wouldn't earn its keep) and
// /youtube/confirm (starts only the playlists that were actually picked).
// Caller has already checked for an existing running job.
function startImportJob(userId, playlists) {
  const job = {
    status: 'running',
    done: 0,
    total: 0,
    currentTrack: null,
    currentPlaylist: null,
    playlists: playlists.map(p => p.playlistName),
    errors: [],
  };
  importJobs.set(userId, job);

  runImport(userId, playlists).catch(err => {
    const j = importJobs.get(userId);
    if (j) { j.status = 'error'; j.errorMessage = err.message; }
  });

  return { ok: true, playlists: playlists.map(p => ({ name: p.playlistName, tracks: p.tracks.length })) };
}

router.post('/spotify', upload.array('files', 50), async (req, res) => {
  const files = req.files;
  if (!files || files.length === 0) return res.status(400).json({ error: 'No files uploaded' });

  const invalid = files.find(f => !f.originalname.toLowerCase().match(/\.(zip|csv|json)$/));
  if (invalid) return res.status(400).json({ error: 'Only .zip, .csv and .json files are accepted' });

  const existing = importJobs.get(req.user.id);
  if (existing && existing.status === 'running') {
    return res.status(409).json({ error: 'An import is already running' });
  }

  let playlists;
  try {
    playlists = parseUploadedFiles(files);
  } catch (err) {
    return res.status(400).json({ error: `Failed to parse files: ${err.message}` });
  }

  // Liked Songs lists that come newest-first (Exportify's CSV, Spotify's
  // YourLibrary.json) are flipped: our liked store is oldest-first (the UI
  // reverses for display), so the oldest ends up at index 0. A playlist that
  // merely happens to be NAMED "Liked Songs" keeps its playlist order.
  for (const pl of playlists) {
    if (pl.isLiked && pl.newestFirst) pl.tracks.reverse();
  }

  if (!playlists.length) {
    return res.status(400).json({ error: 'No tracks found in the uploaded files' });
  }

  // One playlist (a single Exportify CSV, say): nothing to choose, start right
  // away, as before. Several — an Exportify ZIP, or Spotify's own export, which
  // holds every playlist the account has — go through the same "choose
  // playlists" step as a YouTube Takeout.
  if (playlists.length > 1) return res.json(createPreview(req.user.id, playlists));
  res.json(startImportJob(req.user.id, playlists));
});

// Parsed playlists waiting for the user to choose (see importPreviews).
function createPreview(userId, playlists) {
  sweepStalePreviews();
  const previewId = uuidv4();
  importPreviews.set(previewId, { userId, playlists, createdAt: Date.now() });
  return {
    ok: true,
    previewId,
    playlists: playlists.map(p => ({ name: p.playlistName, tracks: p.tracks.length, isLiked: p.isLiked })),
  };
}

// Parse only — does NOT start downloading. A Takeout export is commonly
// dozens of playlists with no relation to music (workout routines,
// tutorials, recipe videos), so starting every single one immediately,
// with no way to leave anything out, downloaded a lot nobody actually
// wanted. The frontend shows this list with per-playlist track counts and
// lets the user pick before anything is fetched; POST /youtube/confirm
// is what actually starts it.
router.post('/youtube', upload.array('files', 50), async (req, res) => {
  const files = req.files;
  if (!files || files.length === 0) return res.status(400).json({ error: 'No files uploaded' });

  const invalid = files.find(f => !f.originalname.toLowerCase().match(/\.(zip|csv|json)$/));
  if (invalid) return res.status(400).json({ error: 'Only .zip, .csv and .json files are accepted' });

  const existing = importJobs.get(req.user.id);
  if (existing && existing.status === 'running') {
    return res.status(409).json({ error: 'An import is already running' });
  }

  let playlists;
  try {
    playlists = parseYouTubeTakeout(files);
  } catch (err) {
    return res.status(400).json({ error: `Failed to parse files: ${err.message}` });
  }

  if (!playlists.length) {
    return res.status(400).json({ error: 'No tracks found — make sure this is a Google Takeout YouTube export' });
  }

  res.json(createPreview(req.user.id, playlists));
});

// Starts the job for whichever playlists were selected out of a prior
// preview. One-time: the preview is consumed whether this succeeds or not,
// since re-confirming the same preview twice would otherwise double-queue
// a user's own selection if, say, a slow network made them press the button
// again.
// For a preview from either source (YouTube Takeout, or a multi-playlist
// Spotify upload). /youtube/confirm is the same thing under its old name, for
// app versions from before Spotify had a choose step.
function confirmPreview(req, res) {
  const { previewId, selected } = req.body;
  const preview = importPreviews.get(previewId);
  importPreviews.delete(previewId);

  // Same response either way (expired vs. never existed vs. someone else's)
  // — nothing about why it's unavailable is any of the caller's business.
  if (!preview || preview.userId !== req.user.id) {
    return res.status(400).json({ error: 'This selection has expired — please upload the export again' });
  }

  const existing = importJobs.get(req.user.id);
  if (existing && existing.status === 'running') {
    return res.status(409).json({ error: 'An import is already running' });
  }

  const chosen = new Set(Array.isArray(selected) ? selected : []);
  const playlists = preview.playlists.filter(p => chosen.has(p.playlistName));
  if (!playlists.length) {
    return res.status(400).json({ error: 'No playlists selected' });
  }

  res.json(startImportJob(req.user.id, playlists));
}
router.post('/confirm', confirmPreview);
router.post('/youtube/confirm', confirmPreview);

router.post('/pause', (req, res) => {
  const job = importJobs.get(req.user.id);
  if (!job || job.status !== 'running') return res.status(400).json({ error: 'No running import' });
  job.control = 'paused';
  res.json({ ok: true });
});

router.post('/resume', (req, res) => {
  const job = importJobs.get(req.user.id);
  if (job && job.status === 'paused') {
    job.control = 'running';
    job.status = 'running';
    return res.json({ ok: true });
  }

  // No in-memory job — try to restore from DB and resume
  const db = getDb();
  const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(req.user.id, 'import_job');
  if (!row) return res.status(400).json({ error: 'No import to resume' });

  let state;
  try { state = JSON.parse(row.data_json); } catch { return res.status(400).json({ error: 'Corrupt import state' }); }

  if (!state.playlists?.length || state.status === 'done' || state.status === 'cancelled') {
    return res.status(400).json({ error: 'Nothing left to resume' });
  }

  const restoredJob = {
    status: 'running',
    done: state.done || 0,
    total: state.total || 0,
    currentTrack: null,
    currentPlaylist: state.currentPlaylist || null,
    playlists: state.playlistNames || [],
    errors: state.errors || [],
  };
  importJobs.set(req.user.id, restoredJob);

  runImport(req.user.id, state.playlists, state.playlistIndex || 0, state.trackIndex || 0).catch(err => {
    const j = importJobs.get(req.user.id);
    if (j) { j.status = 'error'; j.errorMessage = err.message; }
  });

  res.json({ ok: true });
});

router.post('/cancel', (req, res) => {
  const job = importJobs.get(req.user.id);
  if (!job || (job.status !== 'running' && job.status !== 'paused')) {
    return res.status(400).json({ error: 'No active import to cancel' });
  }
  job.control = 'cancel_requested';
  // Setting job.control alone only stops the NEXT track from starting — the
  // loop only checks it between tracks, so whatever is downloading right now
  // (an accidentally-queued hours-long video, say) would otherwise keep
  // running untouched until it finished, timed out, or failed entirely on
  // its own. This reaches it directly: downloadAudio kills the yt-dlp
  // process immediately and deletes everything it had written so far for
  // that one track (see services/ytdlp.js — every download writes to its own
  // disposable folder for exactly this). A no-op if nothing is actually
  // downloading right now (e.g. cancelling from a paused state).
  jobAbortControllers.get(req.user.id)?.abort();
  res.json({ ok: true });
});

router.get('/status', (req, res) => {
  const job = importJobs.get(req.user.id);
  if (job) return res.json(job);

  // No in-memory job — check DB for an interrupted one
  const db = getDb();
  const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(req.user.id, 'import_job');
  if (!row) return res.json(null);
  try {
    const state = JSON.parse(row.data_json);
    // state.playlists contains full playlist objects (for resume); UI expects name strings
    const names = state.playlistNames || [];
    if (state.status === 'running' || state.status === 'paused') {
      return res.json({ ...state, playlists: names, status: 'paused', currentTrack: null });
    }
    return res.json({ ...state, playlists: names });
  } catch {
    return res.json(null);
  }
});

router.delete('/status', (req, res) => {
  importJobs.delete(req.user.id);
  try {
    getDb().prepare('DELETE FROM user_data WHERE user_id = ? AND data_key = ?').run(req.user.id, 'import_job');
  } catch {}
  res.json({ ok: true });
});

module.exports = router;
