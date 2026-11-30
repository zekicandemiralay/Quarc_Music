// The library's copy of this exact YouTube video, if any. songs.video_id is
// recorded on every download (and backfilled for older songs); the download
// history covers anything that predates that column. Full row — server-side
// use only (it has the file path). Shared by the YouTube page (shows songs you
// already have) and imports (never download a video the library already has).
function findSongForVideo(db, videoId) {
  if (!videoId) return null;
  const direct = db.prepare('SELECT * FROM songs WHERE video_id = ? ORDER BY added_at LIMIT 1').get(videoId);
  if (direct) return direct;
  const prev = db.prepare(
    "SELECT song_id FROM downloads WHERE video_id = ? AND status = 'done' AND song_id IS NOT NULL ORDER BY created_at DESC LIMIT 1"
  ).get(videoId);
  return prev ? db.prepare('SELECT * FROM songs WHERE id = ?').get(prev.song_id) || null : null;
}

module.exports = { findSongForVideo };
