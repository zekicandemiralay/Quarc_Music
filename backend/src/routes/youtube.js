const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { searchYoutube, downloadAudioWithRetry, downloadBySearch } = require('../services/ytdlp');
const { getDb, setSongVideoId } = require('../db');
const { scanFile, refreshSongFile } = require('../services/scanner');
const { analyzeLoudness, applyGain } = require('../services/loudness');
const { startLyricsLookup, attachLyrics } = require('../services/lyrics');
const { cleanArtist, songMatchKey } = require('../services/textClean');
const { SONG_LIST_COLUMNS } = require('../lib/songColumns');
const { forgetCover } = require('../lib/coverCache');
const { requireAuth } = require('../middleware/auth');

const MUSIC_DIR = process.env.MUSIC_DIR || '/music';

// ── What the library already has ───────────────────────────────────────────
// The library's copy of this exact YouTube video, if any. songs.video_id is
// recorded on every download (and backfilled for older songs); the download
// history covers anything that predates that column. Full row — server-side
// use only (it has the file path); see forClient for what a client gets.
function findSongForVideo(db, videoId) {
  const direct = db.prepare('SELECT * FROM songs WHERE video_id = ? ORDER BY added_at LIMIT 1').get(videoId);
  if (direct) return direct;
  const prev = db.prepare(
    "SELECT song_id FROM downloads WHERE video_id = ? AND status = 'done' AND song_id IS NOT NULL ORDER BY created_at DESC LIMIT 1"
  ).get(videoId);
  return prev ? db.prepare('SELECT * FROM songs WHERE id = ?').get(prev.song_id) || null : null;
}

// What a client gets: the list columns, never the file path or lyrics text
// (see lib/songColumns.js).
const forClient = (db, id) => db.prepare(`SELECT ${SONG_LIST_COLUMNS} FROM songs s WHERE s.id = ?`).get(id) || null;

// A result's title split the way the download itself will split it into tags
// (yt-dlp --parse-metadata 'title:%(artist)s - %(title)s'), with the channel as
// the artist when there's no "Artist - Title" to split.
function videoArtistTitle(video) {
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(video.title || '');
  return m ? { artist: m[1], title: m[2] } : { artist: cleanArtist(video.channel || ''), title: video.title || '' };
}

// Marks every search result with what the library already holds:
//   inLibrary — this exact video is already downloaded: the app shows it like
//               a finished download (play / queue / playlist), no download
//               buttons. Certain, because it's the same video.
//   similar   — not this video, but a song with the same artist and title is
//               there (most likely another upload of it). Only a hint: a live
//               or acoustic version has a different title and won't match,
//               but two uploads can still differ, so downloading stays allowed.
function annotateWithLibrary(db, videos) {
  if (!Array.isArray(videos) || !videos.length) return videos;
  let byKey = null; // built once, and only if some result isn't an exact match
  const keyIndex = () => {
    const m = new Map();
    for (const r of db.prepare('SELECT id, artist, title FROM songs').all()) {
      const k = songMatchKey(r.artist, r.title);
      if (k && !m.has(k)) m.set(k, r.id);
    }
    return m;
  };
  return videos.map((v) => {
    const own = v.id ? findSongForVideo(db, v.id) : null;
    if (own) return { ...v, inLibrary: forClient(db, own.id), similar: null };
    byKey = byKey || keyIndex();
    const { artist, title } = videoArtistTitle(v);
    const k = songMatchKey(artist, title);
    const simId = k ? byKey.get(k) : null;
    return { ...v, inLibrary: null, similar: simId ? forClient(db, simId) : null };
  });
}

function addToFeatured(db, featuredPlaylistId, songId) {
  if (!featuredPlaylistId || !songId) return;
  const { maxPos } = db.prepare(
    'SELECT COALESCE(MAX(position), -1) as maxPos FROM featured_playlist_songs WHERE playlist_id = ?'
  ).get(featuredPlaylistId);
  db.prepare(
    'INSERT OR IGNORE INTO featured_playlist_songs (playlist_id, song_id, position) VALUES (?, ?, ?)'
  ).run(featuredPlaylistId, songId, maxPos + 1);
}

// "Download again": the fresh copy takes the old file's place, so the song
// keeps its identity — id, playlists, likes, play history, lyrics — and only
// the audio (and whatever is read from it: length, cover) is renewed. The new
// file arrives in a private folder (see the route) and is moved onto the old
// file's own path, never anywhere another song's file could be.
async function replaceSongFile(target, downloadedPath) {
  const oldExt = path.extname(target.filepath);
  const newExt = path.extname(downloadedPath);
  const finalPath = oldExt.toLowerCase() === newExt.toLowerCase()
    ? target.filepath
    : path.join(path.dirname(target.filepath), path.basename(target.filepath, oldExt) + newExt);
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  fs.renameSync(downloadedPath, finalPath); // replaces the old file when the path is the same
  if (finalPath !== target.filepath) { try { fs.unlinkSync(target.filepath); } catch {} }
  const song = await refreshSongFile(target.id, finalPath);
  forgetCover(target.id); // the server's cached cover is the old file's
  return song;
}

// One download per video at a time for a given user: a double tap, or a
// second device, joins the running job instead of fetching the same file again.
const inflightByVideo = new Map(); // videoId -> { jobId, userId }

// A "sign in to confirm you're not a bot" on one specific video/session isn't
// necessarily a fleet-wide problem (that's what autoheal.sh's VPN rotation is
// for) — YouTube can flag one upload/PO-token combo while a different upload
// of the exact same song is unaffected. searchAndDownload already falls
// through candidates for CSV imports; do the same here for a manual pick
// before surfacing a failure to the user.
const BOT_CHECK_PATTERN = /sign in to confirm|login_required/i;

router.use(requireAuth);

// jobId → AbortController, for exactly as long as that job is actually in
// flight. downloadAudioWithRetry already honours a signal all the way down
// to killing the real yt-dlp process (see services/ytdlp.js) — it just
// never had a route wired up to actually produce one for a single-song
// download (only the CSV/bulk import path did).
const activeDownloads = new Map();

router.get('/search', async (req, res) => {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: 'Query required' });
  try {
    const results = await searchYoutube(q);
    res.json(annotateWithLibrary(getDb(), results));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// replace: true is "Download again" — renew the file of the song already made
// from this video. Without it, a video that's already in the library is never
// downloaded a second time.
router.post('/download', (req, res) => {
  const { videoId, title, featuredPlaylistId, replace } = req.body;
  if (!videoId) return res.status(400).json({ error: 'videoId required' });

  const db = getDb();
  const existing = findSongForVideo(db, videoId);

  // Already there: no second copy. Answered with a job that is already done
  // (rather than a different kind of response) so every client — including
  // app versions from before this existed — handles it exactly like a finished
  // download: shows the song, and still carries out "& play" / "& add to queue".
  if (existing && !replace) {
    const jobId = uuidv4();
    db.prepare('INSERT INTO downloads (id, video_id, title, status, progress, song_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      jobId, videoId, title || existing.title || 'Unknown', 'done', 100, existing.id, req.user.id
    );
    addToFeatured(db, featuredPlaylistId, existing.id);
    return res.json({ jobId, existing: true, song: forClient(db, existing.id) });
  }

  const running = inflightByVideo.get(videoId);
  if (running && running.userId === req.user.id) return res.json({ jobId: running.jobId, joined: true });

  const replaceTarget = replace ? existing : null; // nothing to replace -> an ordinary download
  // A re-download lands in a folder of its own and is then moved onto the old
  // file (see replaceSongFile) — downloading straight into the library would
  // drop it at "<channel>/<title>.mp3", which may be ANOTHER song's file.
  const outputDir = replaceTarget ? path.join(MUSIC_DIR, '.redownload', uuidv4()) : MUSIC_DIR;

  const jobId = uuidv4();
  db.prepare('INSERT INTO downloads (id, video_id, title, status, user_id) VALUES (?, ?, ?, ?, ?)').run(
    jobId, videoId, title || 'Unknown', 'pending', req.user.id
  );
  inflightByVideo.set(videoId, { jobId, userId: req.user.id });

  const onProgress = (progress) => {
    db.prepare('UPDATE downloads SET progress = ?, status = ? WHERE id = ?').run(
      progress, 'downloading', jobId
    );
  };

  const finish = async (filepath) => {
    // Runs here (still inside the job, before it's marked 'done') rather than
    // lazily on first play — the frontend already shows a "processing"
    // state past 100% for the download's own post-processing, so folding
    // this in doesn't add a new wait, just extends one the user already sees.
    // Applied before scanFile so duration/cover get read from the final,
    // gain-adjusted file rather than the pre-gain one.
    //
    // Lyrics are part of the same processing: the lookup starts now, in parallel
    // with the loudness work below (which takes several seconds regardless), and
    // is attached once the song row exists — so a finished download already has
    // its lyrics. See services/lyrics.js; it can't fail the download. (Not for
    // a re-download: it's the same recording, and the song keeps its lyrics.)
    const lyricsLookup = filepath && !replaceTarget ? startLyricsLookup(filepath) : null;
    let loudness = null;
    if (filepath) {
      try {
        loudness = await analyzeLoudness(filepath);
        if (loudness && loudness.gainDb > 0) await applyGain(filepath, loudness.gainDb);
      } catch (err) {
        console.error(`Loudness analysis failed for ${filepath}:`, err.message);
      }
    }
    let song = null;
    if (filepath && replaceTarget) song = await replaceSongFile(replaceTarget, filepath);
    else if (filepath) song = await scanFile(filepath);
    setSongVideoId(song?.id, videoId); // so radio can seed on it exactly, not by name
    if (song?.id && loudness) {
      db.prepare('UPDATE songs SET loudness_lufs = ?, loudness_gain_db = 0 WHERE id = ?')
        .run(loudness.lufs, song.id);
    }
    await attachLyrics(db, song?.id, lyricsLookup);
    db.prepare('UPDATE downloads SET status = ?, progress = 100, song_id = ? WHERE id = ?').run(
      'done', song?.id || null, jobId
    );
    addToFeatured(db, featuredPlaylistId, song?.id); // auto-add to a featured playlist if requested
  };

  const controller = new AbortController();
  activeDownloads.set(jobId, controller);

  downloadAudioWithRetry(videoId, outputDir, onProgress, 3, controller.signal)
    .then(finish)
    .catch(async (err) => {
      if (err.cancelled) {
        db.prepare('UPDATE downloads SET status = ? WHERE id = ?').run('cancelled', jobId);
        return;
      }
      // Falling back to a title search fetches some OTHER upload — fine for a
      // first download, wrong for "Download again" of this exact video.
      if (title && !replaceTarget && BOT_CHECK_PATTERN.test(err.message)) {
        try {
          const filepath = await downloadBySearch(title, MUSIC_DIR, onProgress);
          if (filepath) return await finish(filepath);
        } catch {
          // fall through to recording the original error below
        }
      }
      db.prepare('UPDATE downloads SET status = ?, error = ? WHERE id = ?').run(
        'error', err.message, jobId
      );
    })
    .finally(() => {
      activeDownloads.delete(jobId);
      if (inflightByVideo.get(videoId)?.jobId === jobId) inflightByVideo.delete(videoId);
      if (replaceTarget) fs.rm(outputDir, { recursive: true, force: true }, () => {});
    });

  res.json({ jobId });
});

// Scoped to req.user.id on both of these — jobId alone used to be enough to
// read or cancel anyone's download (any authenticated user could poll or
// abort any job just by knowing/guessing its id), which matters more now
// that a job can be resumed across a login on a shared device (see
// useDownloadsStore.js's resume()).
router.get('/download/status/:jobId', (req, res) => {
  const job = getDb().prepare('SELECT * FROM downloads WHERE id = ? AND user_id = ?').get(req.params.jobId, req.user.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

router.post('/download/:jobId/cancel', (req, res) => {
  const job = getDb().prepare('SELECT id FROM downloads WHERE id = ? AND user_id = ?').get(req.params.jobId, req.user.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const controller = activeDownloads.get(req.params.jobId);
  if (!controller) return res.status(404).json({ error: 'No active download with that id' });
  controller.abort();
  res.json({ ok: true });
});

module.exports = router;
