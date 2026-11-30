const express = require('express');
const router = express.Router();
const multer = require('multer');
const AdmZip = require('adm-zip');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { requireAuth } = require('../middleware/auth');
const { findCandidates, downloadAudio, downloadAudioWithRetry, isYoutubeBlock, checkYoutubeAccess } = require('../services/ytdlp');
const { scanFile } = require('../services/scanner');
const { analyzeLoudness, applyGain } = require('../services/loudness');
const { startLyricsLookup, attachLyrics } = require('../services/lyrics');
const { songMatchKey } = require('../services/textClean');
const { findSongForVideo } = require('../lib/librarySong');
const { getDb, setSongVideoId } = require('../db');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const MUSIC_DIR = () => process.env.MUSIC_DIR || '/music';

// In-memory job status per user
const importJobs = new Map();

// The AbortController of a user's running import, keyed the same way as
// importJobs. Separate from the job object itself rather than a field on it —
// job is serialized wholesale as the /status response, and an AbortController
// has nothing worth sending a client anyway. One per run, shared by every
// download the run has in flight, so /cancel stops all of them at once.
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
      // A pause asked for but not reached yet still counts as paused: a
      // restart must not carry on an import the user paused.
      status: job.control === 'paused' ? 'paused' : job.status,
      done: job.done,
      total: job.total,
      errors: job.errors,
      retrying: job.retrying || false,
      autoRetryRound: job.autoRetryRound || 0,
      lastSongId: job.lastSongId ?? null,
      playlistNames: job.playlists,
      currentPlaylist: job.currentPlaylist,
      playlists,   // remaining (unfinished) track lists
      playlistIndex: pli,
      trackIndex: ti,
    };
    db.prepare(UPSERT_SQL).run(userId, 'import_job', JSON.stringify(state));
  } catch {}
}

function cancelledError() {
  const err = new Error('Cancelled');
  err.cancelled = true;
  return err;
}

// ── Getting a track's song (several tracks at a time) ──────────────────────
// How many tracks an import works on at once. Each is its own search, download
// and loudness/lyrics step, so while one waits on YouTube another downloads and
// a third is being processed. The songs still go into the playlist strictly in
// export order (see runImport). IMPORT_CONCURRENCY=1 is one at a time, as before.
function importConcurrency() {
  const v = Number(process.env.IMPORT_CONCURRENCY);
  return Number.isInteger(v) && v >= 1 ? Math.min(v, 6) : 3;
}

// A freshly downloaded file -> its library song: loudness, tags, lyrics.
// Lyrics are fetched in parallel with the loudness step (see services/lyrics.js),
// so every imported song has them too; bounded and non-fatal, and the service
// paces its requests so a big import can't trip lrclib's rate limit. Loudness
// is applied before scanFile so duration/cover are read from the final,
// gain-adjusted file (see services/loudness.js).
async function processDownload(db, filepath, videoId) {
  if (!filepath) throw new Error('Download returned no file path');
  const lyricsLookup = startLyricsLookup(filepath);
  let loudness = null;
  try {
    loudness = await analyzeLoudness(filepath);
    if (loudness && loudness.gainDb > 0) await applyGain(filepath, loudness.gainDb);
  } catch (err) {
    console.error(`Loudness analysis failed for ${filepath}:`, err.message);
  }
  const song = await scanFile(filepath);
  setSongVideoId(song?.id, videoId); // the video it came from — Spotify tracks too, now that it's known
  if (song?.id && loudness) {
    db.prepare('UPDATE songs SET loudness_lufs = ?, loudness_gain_db = 0 WHERE id = ?').run(loudness.lufs, song.id);
  }
  await attachLyrics(db, song?.id, lyricsLookup);
  // Download succeeded but metadata scanning failed (scanFile logs the parse
  // error to stderr, not here) — reported like any other failure, so the
  // track doesn't vanish without a trace.
  if (!song) throw new Error(`Downloaded file could not be scanned: ${filepath}`);
  return song;
}

// ── When YouTube blocks the server ─────────────────────────────────────────
// "Sign in to confirm you're not a bot" usually means YouTube is refusing the
// VPN's exit address, not that one video is broken. Treating it like a broken
// video used to mark song after song as failed for as long as the block
// lasted — and to try other, worse-matching videos for each, so a request that
// slipped through could put a wrong song in the playlist.
//
// Now a refusal is checked against a known-good video (checkYoutubeAccess):
//  - refused too: the address is blocked. The gate closes — no download starts,
//    nothing is marked failed, no other video is tried — and the check runs
//    again every couple of minutes. Once it passes (autoheal.sh moved the VPN,
//    or the block lifted), the gate opens and every waiting download retries
//    the SAME video. The page shows that it's waiting (job.blockedSince).
//  - passes: it really is just that video, so the import moves on to the
//    next one at once, as before.
// Pause and Cancel work while waiting.
const blockRetryMs = () => Number(process.env.IMPORT_BLOCK_RETRY_MS) || 2 * 60 * 1000;

function createBlockGate(job) {
  let closed = false;
  let waiters = [];   // resolve() of every download waiting for the gate to open
  let checking = null; // the access check in progress, shared by every refusal that arrives meanwhile
  let timer = null;
  let stopped = false;

  const check = () => {
    if (!checking) checking = checkYoutubeAccess().finally(() => { checking = null; });
    return checking;
  };
  const open = () => {
    closed = false;
    job.blockedSince = null;
    const w = waiters; waiters = [];
    w.forEach((resolve) => resolve());
  };
  const scheduleCheck = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      if (stopped) return;
      if ((await check()) === 'ok') {
        console.log('[import] YouTube is letting downloads through again — carrying on');
        open();
      } else {
        scheduleCheck();
      }
    }, blockRetryMs());
  };

  return {
    // Resolves at once while open; otherwise when it opens. Rejects if the
    // import is cancelled meanwhile.
    whenOpen(signal) {
      if (!closed) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(cancelledError());
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        waiters.push(() => { signal?.removeEventListener('abort', onAbort); resolve(); });
      });
    },
    // A download got the bot check / rate limit. true = the address is blocked
    // (wait and retry the same video); false = only this video is refused.
    async refused() {
      if (closed) return true;
      const access = await check();
      if (access === 'ok') return false;
      if (!closed) {
        closed = true;
        job.blockedSince = new Date().toISOString();
        console.log(`[import] YouTube is blocking downloads (${access}) — waiting, checking again every ${Math.round(blockRetryMs() / 1000)}s`);
        scheduleCheck();
      }
      return true;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      job.blockedSince = null;
    },
  };
}

// One download attempt, retried for as long as YouTube is blocking the server
// (see createBlockGate). Any other failure is thrown straight back.
async function throughBlocks(ctx, attempt) {
  for (;;) {
    await ctx.gate.whenOpen(ctx.signal);
    try {
      return await attempt();
    } catch (err) {
      if (err.cancelled || !isYoutubeBlock(err)) throw err;
      if (!(await ctx.gate.refused())) throw err;
    }
  }
}

// Downloads and processes one video — once, however many tracks of the import
// want it at the same moment (the same song in a playlist and in Liked Songs,
// or two Spotify tracks whose searches land on the same video). Two parallel
// downloads of one video would race each other into the same file.
function fetchVideo(ctx, videoId, download) {
  if (ctx.byVideo.has(videoId)) return ctx.byVideo.get(videoId);
  const p = (async () => processDownload(ctx.db, await download(), videoId))();
  ctx.byVideo.set(videoId, p);
  const forget = () => ctx.byVideo.delete(videoId); // done: the library has it now (or it failed and may be tried again)
  p.then(forget, forget);
  return p;
}

// A Spotify track has no YouTube id, so: search, then take the best-scoring
// video — unless that exact video is already in the library, in which case that
// song IS this track and nothing is downloaded. The runner-ups are only tried
// when the top pick turns out to be a dead video (see findCandidates).
async function searchAndFetch(ctx, track) {
  const candidates = await findCandidates(track.artist, track.name, track.album, track.durationSecs || null);
  if (ctx.signal.aborted) throw cancelledError();
  let lastErr;
  for (const candidate of candidates) {
    const have = findSongForVideo(ctx.db, candidate.id);
    if (have) return have;
    try {
      return await fetchVideo(ctx, candidate.id, () => throughBlocks(ctx, () => downloadAudio(candidate.id, MUSIC_DIR(), () => {}, ctx.signal)));
    } catch (err) {
      if (err.cancelled) throw err;
      lastErr = err;
      console.log(`[import] candidate "${candidate.title}" (${candidate.id}) failed: ${err.message}`);
    }
  }
  throw lastErr;
}

// The song for a track that isn't in the library yet. ctx.signal (the job's
// AbortController, which /cancel reaches) stops every download in flight, on
// both paths, and a cancel is never retried. No overall time limit: waiting out
// a YouTube block can rightly take a while, and every step is bounded on its
// own (a search gives up after 18s, a download on a stall or its hard limit —
// see services/ytdlp.js).
async function downloadWithRetry(ctx, track, maxAttempts = 3) {
  if (track.videoId) {
    return fetchVideo(ctx, track.videoId, () => throughBlocks(ctx, () => downloadAudioWithRetry(track.videoId, MUSIC_DIR(), () => {}, maxAttempts, ctx.signal)));
  }

  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (ctx.signal.aborted) throw cancelledError();
    try {
      return await searchAndFetch(ctx, track);
    } catch (err) {
      if (err.cancelled) throw err;
      lastErr = err;
      if (attempt < maxAttempts - 1) {
        await new Promise(r => setTimeout(r, 4000 * (attempt + 1))); // 4s, 8s backoff
      }
    }
  }
  throw lastErr;
}

// Finds or fetches the song for one track. Touches no playlist — placing the
// song is runImport's job, done in export order. The same Spotify track twice in
// flight (a playlist and Liked Songs) shares one search and download.
function resolveTrack(ctx, track) {
  const have = findInLibrary(ctx.db, track, ctx.lib);
  if (have) {
    rememberMatch(ctx.db, track, have, ctx.lib);
    return Promise.resolve(have);
  }
  const key = track.videoId ? `video:${track.videoId}` : spotifySourceKey(track);
  if (ctx.byTrack.has(key)) return ctx.byTrack.get(key);
  const p = downloadWithRetry(ctx, track).then((song) => {
    rememberMatch(ctx.db, track, song, ctx.lib);
    return song;
  });
  ctx.byTrack.set(key, p);
  const forget = () => ctx.byTrack.delete(key);
  p.then(forget, forget);
  return p;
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
// unambiguous. Spotify tracks are matched by matchKey below instead: their title
// comes from a different source than the library's (YouTube-derived) titles.
function lookupSong(map, title, artist) {
  const t = normalizeStr(title);
  const a = normalizeStr(artist || '');
  return map.get(`${t}||${a}`) || map.get(`t:${t}`) || null;
}

// ── Already in the library? ────────────────────────────────────────────────
// Checked for every track before anything is searched or downloaded, so a song
// the library already has (from an earlier import, the YouTube page, radio, or
// another playlist in this same import) is simply added to the playlist.
//
// A Spotify track is matched the way radio's "do we have this?" check is
// (textClean.songMatchKey): first credited artist + the title with only noise
// asides dropped. Both must agree, so a title alone never matches, and "(Live)"
// or "(Acoustic)" still make it a different song. A compilation credit names
// nobody, so it's no key at all. When this misses, the YouTube search still
// runs — and if the video it picks is one the library has, that song is used
// (searchAndFetch), so a miss here costs a search, never a duplicate.
const NO_ARTIST = new Set(['variousartists', 'unknownartist', 'various', 'unknown']);
function matchKey(artist, title) {
  const key = songMatchKey(artist, title);
  return key && !NO_ARTIST.has(key.split('::')[0]) ? key : null;
}

// A library song under its tags' key — and, when its title is itself "Artist -
// Title" (a video title the download couldn't split), under that split too.
function libraryKeys(artist, title) {
  const keys = [matchKey(artist, title)];
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(title || '');
  if (m) keys.push(matchKey(m[1], m[2]));
  return keys.filter(Boolean);
}

function buildLibraryIndex(db) {
  const index = new Map();
  for (const s of db.prepare('SELECT id, artist, title FROM songs ORDER BY added_at').all()) {
    for (const k of libraryKeys(s.artist, s.title)) if (!index.has(k)) index.set(k, s.id);
  }
  return index;
}

// A Spotify track exactly as Spotify names it — the import_matches key.
function spotifySourceKey(track) {
  return `spotify:${normalizeStr(track.artist)}|${normalizeStr(track.name)}|${normalizeStr(track.album)}`;
}

const songById = (db, id) => (id ? db.prepare('SELECT * FROM songs WHERE id = ?').get(id) || null : null);

function findInLibrary(db, track, lib) {
  if (track.videoId) {
    // The exact video first; the exact title is for songs from before video
    // ids were recorded.
    return findSongForVideo(db, track.videoId)
      || (track.name ? lookupSong(lib.byTitle, track.name, track.artist) : null);
  }
  const remembered = db.prepare('SELECT song_id FROM import_matches WHERE source_key = ?').get(spotifySourceKey(track));
  const known = songById(db, remembered?.song_id); // null if that song has since been deleted
  if (known) return known;
  const key = matchKey(track.artist, track.name);
  return key ? songById(db, lib.byKey.get(key)) : null;
}

// Keeps the lookups current, so the same song later in this import (or in a
// later import) is found without a search.
function rememberMatch(db, track, song, lib) {
  for (const k of libraryKeys(song.artist, song.title)) if (!lib.byKey.has(k)) lib.byKey.set(k, song.id);
  const t = normalizeStr(song.title);
  const a = normalizeStr(song.artist || '');
  if (!lib.byTitle.has(`${t}||${a}`)) lib.byTitle.set(`${t}||${a}`, song);
  if (!lib.byTitle.has(`t:${t}`)) lib.byTitle.set(`t:${t}`, song);
  if (track.videoId) return;
  const key = matchKey(track.artist, track.name);
  if (key && !lib.byKey.has(key)) lib.byKey.set(key, song.id);
  try {
    db.prepare('INSERT OR REPLACE INTO import_matches (source_key, song_id) VALUES (?, ?)').run(spotifySourceKey(track), song.id);
  } catch (err) {
    console.error('[import] could not remember match:', err.message);
  }
}

// ── Failed tracks, and putting them back where they belong ─────────────────
// Every failure keeps what "try again" needs: the track itself, which list it
// was for, its position in the export (index), and its neighbours — the song
// the track before it became (prev) and the one after it (next, filled in when
// the next track succeeds; still unknown at the end of a list). A retried track
// that downloads goes right after prev, or right before next if prev is gone
// from the list (the user removed it), or at the end if neither is there.
const sameList = (a, b) => a.playlist === b.playlist && !!a.isLiked === !!b.isLiked;
const trackId = (r) => r.track?.videoId || r.track?.name || '';
const sameSlot = (a, b) => sameList(a, b) && a.index === b.index && trackId(a) === trackId(b);

function findFailure(job, place) {
  return job.errors.find(e => e.retry && sameSlot(e.retry, place)) || null;
}

function recordFailure(job, label, message, place) {
  const existing = findFailure(job, place);
  if (existing) {
    existing.track = label;
    existing.error = message;
  } else {
    job.errors.push({ track: label, error: message, retry: place });
  }
}

// The track before a run of failures succeeded long ago; this one closes the
// run — it's the "next" of every failure still waiting for one.
function fillNext(job, playlist, songId) {
  for (let k = job.errors.length - 1; k >= 0; k--) {
    const r = job.errors[k].retry;
    if (!r || r.playlist !== playlist.playlistName || !!r.isLiked !== !!playlist.isLiked || r.next !== undefined) break;
    r.next = songId;
  }
}

// A retried track came back: the failures that were in the same gap now have
// it as a neighbour — the ones after it in the export follow it, the ones
// before it precede it. Without this, two neighbours retried in one go would
// both land right after the old prev, in reverse order.
function closeGap(job, place, songId) {
  const prev = place.prev ?? null;
  const next = place.next ?? null;
  for (const e of job.errors) {
    const r = e.retry;
    if (!r || r === place || !sameList(r, place)) continue;
    if ((r.prev ?? null) !== prev || (r.next ?? null) !== next) continue;
    if (r.index > place.index) r.prev = songId;
    else if (r.index < place.index) r.next = songId;
  }
}

// Adds songId to list (a playlist's songs, or the liked list) — at the end for
// a normal import, which goes in export order, or at a retried track's place.
// false if it's already there.
function insertSong(list, songId, place) {
  if (list.includes(songId)) return false;
  let at = -1;
  if (place?.prev) {
    const i = list.indexOf(place.prev);
    if (i >= 0) at = i + 1;
  }
  if (at < 0 && place?.next) at = list.indexOf(place.next);
  if (at < 0) list.push(songId);
  else list.splice(at, 0, songId);
  return true;
}

// ── Failed songs get another go by themselves ──────────────────────────────
// Before, a song that failed (a search that came back empty during a hiccup, a
// stalled download) was simply passed over, and trying it again was left to the
// person to do by hand once the whole import was over. Now, when an import (or
// one of these tries) finishes with failures, it waits a little and tries those
// again itself — 5 minutes after the import, then once more 30 minutes after
// that — and each one that comes back goes into its place in the playlist (the
// same machinery as "Try failed ones again"). Skipped: failures another try
// can't fix (a private or removed video). Whatever still fails after that
// stays listed for the button, as before. Pause and Cancel work while waiting.
// IMPORT_AUTO_RETRY_MINUTES overrides the waits ("5,30"; "" turns it off).
function autoRetryWaitsMs() {
  const raw = process.env.IMPORT_AUTO_RETRY_MINUTES ?? '5,30';
  return raw.split(',').map((m) => m.trim()).filter(Boolean).map(Number).filter((m) => Number.isFinite(m) && m >= 0).map((m) => m * 60000);
}
const PERMANENT_FAILURE = /private video|video unavailable|this video is not available|been removed|terminated|no longer available|copyright/i;
const worthAnotherTry = (e) => !!e.retry?.track && !PERMANENT_FAILURE.test(e.error || '');

// true = it ran another try (which finished the job); false = nothing to try,
// tries used up, or cancelled while waiting — the caller finishes the job.
async function tryFailedAgainLater(userId, job) {
  const waits = autoRetryWaitsMs();
  const round = job.autoRetryRound || 0;
  if (round >= waits.length) return false;
  const lists = retryLists(job.errors || [], worthAnotherTry);
  const count = lists.reduce((n, p) => n + p.tracks.length, 0);
  if (!count) return false;

  job.autoRetryRound = round + 1;
  job.retrying = true;
  job.status = 'running';
  job.done = 0;
  job.total = count;
  job.playlists = lists.map((p) => p.playlistName);
  job.currentTrack = null;
  job.currentPlaylist = null;
  job.autoRetryAt = new Date(Date.now() + waits[round]).toISOString();
  // Saved as running: a restart in the meantime goes straight to the try.
  persistImportState(userId, job, lists, 0, 0);
  console.log(`[import] ${count} failed song(s) will be tried again automatically at ${job.autoRetryAt}`);

  const until = Date.now() + waits[round];
  while (Date.now() < until || job.control === 'paused') {
    if (job.control === 'cancel_requested') break;
    const paused = job.control === 'paused';
    job.status = paused ? 'paused' : 'running';
    await new Promise((r) => setTimeout(r, paused ? 300 : Math.min(1000, Math.max(10, until - Date.now()))));
  }
  job.autoRetryAt = null;
  if (job.control === 'cancel_requested') return false;
  job.status = 'running';
  await runImport(userId, lists, 0, 0);
  return true;
}

async function runImport(userId, playlists, startPli = 0, startTi = 0) {
  const job = importJobs.get(userId);
  const db = getDb();

  // On fresh start compute total; on resume keep existing total/done.
  // job.errors is set by whoever created the job: empty for a new import, the
  // earlier failures for a retry (see /retry), the saved ones for a resume.
  if (startPli === 0 && startTi === 0) {
    job.total = playlists.reduce((s, p) => s + p.tracks.length, 0);
    job.done = 0;
  }
  job.control = 'running';

  // JS-side song lookups: avoid per-track SQL queries and handle non-ASCII case folding
  const lib = { byTitle: buildSongLookup(db), byKey: buildLibraryIndex(db) };

  // Create regular playlists up front (liked songs go to a separate store).
  // A retry knows the exact playlist (by id), so a rename since doesn't make
  // it start a new one.
  const playlistIds = {};
  {
    const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'playlists');
    const userPlaylists = row ? JSON.parse(row.data_json) : [];
    for (const pl of playlists) {
      if (pl.isLiked) continue;
      let existing = (pl.playlistId && userPlaylists.find(p => p.id === pl.playlistId))
        || userPlaylists.find(p => p.name === pl.playlistName);
      if (!existing) {
        existing = { id: uuidv4(), name: pl.playlistName, songs: [] };
        userPlaylists.push(existing);
      }
      playlistIds[pl.playlistName] = existing.id;
    }
    db.prepare(UPSERT_SQL).run(userId, 'playlists', JSON.stringify(userPlaylists));
  }

  persistImportState(userId, job, playlists, startPli, startTi);

  // Every track still to do, in export order.
  const queue = [];
  for (let pli = startPli; pli < playlists.length; pli++) {
    for (let ti = pli === startPli ? startTi : 0; ti < playlists[pli].tracks.length; ti++) queue.push({ pli, ti });
  }

  // Up to importConcurrency() tracks are being found/downloaded at any moment
  // (resolveTrack), but each one is put into its playlist only here, in queue
  // order, after the one before it — so downloads overlap while the playlist
  // still comes out in export order, and everything that depends on order (a
  // failure's neighbours, lastSongId, the saved resume point, the done count)
  // works exactly as when tracks went one at a time.
  // One AbortController for the whole run: /cancel stops every download in
  // flight at once.
  const controller = new AbortController();
  jobAbortControllers.set(userId, controller);
  const ctx = { db, lib, signal: controller.signal, byTrack: new Map(), byVideo: new Map(), gate: createBlockGate(job) };
  const width = importConcurrency();
  const outcomes = new Map(); // queue index -> Promise<{ song } | { error }> (never rejects)
  let started = 0;
  // Called only past the pause/cancel checks below, so nothing new starts while
  // paused or cancelling; whatever is already running finishes (or is aborted).
  const startMore = (upTo) => {
    while (started < Math.min(queue.length, upTo)) {
      const { pli, ti } = queue[started];
      outcomes.set(started, resolveTrack(ctx, playlists[pli].tracks[ti]).then((song) => ({ song }), (error) => ({ error })));
      started++;
    }
  };

  let playlist = null;
  let playlistId = null;
  for (let qi = 0; qi < queue.length; qi++) {
    const { pli, ti } = queue[qi];
    if (playlist !== playlists[pli]) {
      playlist = playlists[pli];
      playlistId = playlistIds[playlist.playlistName];
      job.currentPlaylist = playlist.playlistName;
      // The song the previous track of this list became — a failure's "prev".
      // Kept (and saved) across a resume partway through a list.
      if (ti === 0) job.lastSongId = null;
    }
    const track = playlist.tracks[ti];

    // Pause: wait until resumed or cancelled
    if (job.control === 'paused') {
      job.status = 'paused';
      job.currentTrack = null;
      persistImportState(userId, job, playlists, pli, ti);
      while (job.control === 'paused') {
        await new Promise(r => setTimeout(r, 300));
      }
      if (job.control === 'cancel_requested') break;
      job.status = 'running';
    }
    if (job.control === 'cancel_requested') break;

    startMore(qi + width);
    const label = track.videoId
      ? track.name
      : (track.artist ? `${track.artist} - ${track.name}` : track.name);
    job.currentTrack = label;
    const outcome = await outcomes.get(qi);
    outcomes.delete(qi);

    // A retried track carries the place it failed at. Its entry in job.errors
    // is the live copy — closeGap keeps it current as its neighbours come back.
    const failed = track._retry ? findFailure(job, track._retry) : null;
    const place = failed?.retry || track._retry || null;

    try {
      if (outcome.error) throw outcome.error;
      const song = outcome.song;

      if (playlist.isLiked) {
        const likedRow = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'liked_songs');
        const liked = likedRow ? JSON.parse(likedRow.data_json) : [];
        if (insertSong(liked, song.id, place)) {
          db.prepare(UPSERT_SQL).run(userId, 'liked_songs', JSON.stringify(liked));
        }
      } else {
        const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'playlists');
        const userPlaylists = row ? JSON.parse(row.data_json) : [];
        const pl = userPlaylists.find(p => p.id === playlistId);
        if (pl && insertSong(pl.songs, song.id, place)) {
          db.prepare(UPSERT_SQL).run(userId, 'playlists', JSON.stringify(userPlaylists));
        }
      }

      if (failed) {
        job.errors.splice(job.errors.indexOf(failed), 1);
        closeGap(job, place, song.id);
      } else if (!track._retry) {
        fillNext(job, playlist, song.id);
        job.lastSongId = song.id;
      }
    } catch (err) {
      if (err.cancelled) {
        // Deliberately stopped, not failed — doesn't count toward done,
        // doesn't show up in the failed-tracks list. job.control was set
        // to 'cancel_requested' by /cancel before it aborted this, so the
        // status line below already resolves to 'cancelled'.
        break;
      }
      console.log(`[import] FAILED "${label}": ${err.message}`);
      const { _retry, ...plain } = track;
      recordFailure(job, label, err.message, place || {
        track: plain,
        playlist: playlist.playlistName,
        playlistId: playlistId || null,
        isLiked: !!playlist.isLiked,
        index: ti,
        prev: job.lastSongId ?? null,
      });
    }

    job.done++;
    if (job.done % 5 === 0) persistImportState(userId, job, playlists, pli, ti + 1);
  }

  if (job.control === 'cancel_requested') controller.abort(); // anything still running (or waiting out a block) from the window
  ctx.gate.stop();
  jobAbortControllers.delete(userId);
  // Failed songs get another go by themselves (see tryFailedAgainLater) — that
  // run finishes the job, so nothing more to do here.
  if (job.control !== 'cancel_requested' && (await tryFailedAgainLater(userId, job))) return;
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
// A retry (see /retry) starts with the earlier failures still listed — each
// one disappears as its track comes back.
function startImportJob(userId, playlists, { errors = [], retrying = false } = {}) {
  const job = {
    status: 'running',
    done: 0,
    total: 0,
    currentTrack: null,
    currentPlaylist: null,
    playlists: playlists.map(p => p.playlistName),
    errors,
    retrying,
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

// Changes just the saved status, straight away — the full state is only saved
// every few tracks, and whether a restart carries an import on by itself
// depends on this (see resumeInterruptedImports).
function setSavedStatus(userId, status) {
  try {
    const db = getDb();
    const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'import_job');
    if (!row) return;
    db.prepare(UPSERT_SQL).run(userId, 'import_job', JSON.stringify({ ...JSON.parse(row.data_json), status }));
  } catch {}
}

router.post('/pause', (req, res) => {
  const job = importJobs.get(req.user.id);
  if (!job || job.status !== 'running') return res.status(400).json({ error: 'No running import' });
  job.control = 'paused';
  setSavedStatus(req.user.id, 'paused'); // a restart now must not carry it on
  res.json({ ok: true });
});

router.post('/resume', (req, res) => {
  const job = importJobs.get(req.user.id);
  if (job && (job.status === 'paused' || job.control === 'paused')) {
    job.control = 'running';
    job.status = 'running';
    setSavedStatus(req.user.id, 'running');
    return res.json({ ok: true });
  }
  // Already going — restoring the saved copy would run the same import twice.
  if (job && job.status === 'running') return res.status(400).json({ error: 'The import is already running' });

  // No in-memory job — try to restore from DB and resume
  const db = getDb();
  const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(req.user.id, 'import_job');
  if (!row) return res.status(400).json({ error: 'No import to resume' });

  let state;
  try { state = JSON.parse(row.data_json); } catch { return res.status(400).json({ error: 'Corrupt import state' }); }

  if (!state.playlists?.length || state.status === 'done' || state.status === 'cancelled') {
    return res.status(400).json({ error: 'Nothing left to resume' });
  }

  restoreImport(req.user.id, state);
  res.json({ ok: true });
});

// Puts a saved import back to work: the job as it was, carried on from the
// saved point (tracks done since then are found in the library straight away).
function restoreImport(userId, state) {
  const restoredJob = {
    status: 'running',
    done: state.done || 0,
    total: state.total || 0,
    currentTrack: null,
    currentPlaylist: state.currentPlaylist || null,
    playlists: state.playlistNames || [],
    errors: state.errors || [],
    retrying: !!state.retrying,
    autoRetryRound: state.autoRetryRound || 0,
    lastSongId: state.lastSongId ?? null,
  };
  importJobs.set(userId, restoredJob);

  runImport(userId, state.playlists, state.playlistIndex || 0, state.trackIndex || 0).catch(err => {
    const j = importJobs.get(userId);
    if (j) { j.status = 'error'; j.errorMessage = err.message; }
  });
}

// An import that was still running when the server stopped (a deploy, a
// restart) carries on by itself once the server is back — the person importing
// shouldn't have to notice, let alone press Resume. One they paused stays
// paused: its saved status is 'paused' (see setSavedStatus).
function resumeInterruptedImports() {
  let rows;
  try {
    rows = getDb().prepare("SELECT user_id, data_json FROM user_data WHERE data_key = 'import_job'").all();
  } catch (err) {
    console.error('[import] could not check for interrupted imports:', err.message);
    return 0;
  }
  let resumed = 0;
  for (const row of rows) {
    if (importJobs.has(row.user_id)) continue; // already resumed by hand
    let state;
    try { state = JSON.parse(row.data_json); } catch { continue; }
    if (state.status !== 'running' || !state.playlists?.length) continue;
    console.log(`[import] carrying on an import interrupted by a restart (${state.done || 0}/${state.total || 0} done)`);
    restoreImport(row.user_id, state);
    resumed++;
  }
  return resumed;
}
router.resumeInterruptedImports = resumeInterruptedImports;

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

// The failures of the last import that "try again" can retry — from the job in
// memory, or the saved one after a server restart. null while an import is
// still running or waiting to be resumed.
function finishedImportErrors(userId) {
  const job = importJobs.get(userId);
  if (job) return (job.status === 'running' || job.status === 'paused') ? null : job.errors || [];
  const row = getDb().prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(userId, 'import_job');
  if (!row) return [];
  try {
    const state = JSON.parse(row.data_json);
    return (state.status === 'running' || state.status === 'paused') ? null : state.errors || [];
  } catch {
    return [];
  }
}

// The failed tracks as lists to run again — one per playlist, in the order they
// failed (= export order). keep picks which failures.
function retryLists(errors, keep = (e) => e.retry?.track) {
  const lists = new Map();
  for (const e of errors) {
    if (!keep(e)) continue;
    const r = e.retry;
    const key = `${r.isLiked ? 'liked' : 'playlist'}:${r.playlist}`;
    if (!lists.has(key)) lists.set(key, { playlistName: r.playlist, playlistId: r.playlistId || null, isLiked: !!r.isLiked, tracks: [] });
    lists.get(key).tracks.push({ ...r.track, _retry: r });
  }
  const playlists = [...lists.values()];
  for (const p of playlists) p.tracks.sort((a, b) => a._retry.index - b._retry.index);
  return playlists;
}

// Tries the failed tracks of the last import again, as a new run of the same
// job. A track that downloads this time goes back to its place in the playlist
// (see insertSong); one that fails again stays listed, ready for another try.
router.post('/retry', (req, res) => {
  const errors = finishedImportErrors(req.user.id);
  if (errors === null) return res.status(409).json({ error: 'An import is already running' });

  const playlists = retryLists(errors);
  const count = playlists.reduce((n, p) => n + p.tracks.length, 0);
  if (!count) return res.status(400).json({ error: 'Nothing to try again' });

  const started = startImportJob(req.user.id, playlists, { errors, retrying: true });
  res.json({ ...started, retrying: true, tracks: count });
});

// What the page gets: each failure as just its label and reason (the retry
// details stay server-side), plus how many of them can be tried again.
function publicJob(job) {
  const { lastSongId, control, ...rest } = job;
  const errors = job.errors || [];
  return {
    ...rest,
    errors: errors.map(e => ({ track: e.track, error: e.error })),
    retryable: errors.filter(e => e.retry?.track).length,
  };
}

router.get('/status', (req, res) => {
  const job = importJobs.get(req.user.id);
  if (job) return res.json(publicJob(job));

  // No in-memory job — check DB for an interrupted one
  const db = getDb();
  const row = db.prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?').get(req.user.id, 'import_job');
  if (!row) return res.json(null);
  try {
    const state = JSON.parse(row.data_json);
    // state.playlists contains full playlist objects (for resume); UI expects name strings
    const names = state.playlistNames || [];
    if (state.status === 'running' || state.status === 'paused') {
      return res.json(publicJob({ ...state, playlists: names, status: 'paused', currentTrack: null }));
    }
    return res.json(publicJob({ ...state, playlists: names }));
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
