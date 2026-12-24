// Music stored on a Garmin watch (the Quarc Music watch app, in the GarminNet
// folder): which lists there are, what is in them, and the songs themselves.
// Every route needs a paired watch's token; pairing is in remote.js.
const express = require('express');
const fs = require('fs');
const router = express.Router();
const { getDb } = require('../db');
const { asyncRoute } = require('../lib/asyncRoute');
const { clip, requireWatch } = require('../lib/watch');
const { watchFile } = require('../services/watchAudio');
const { generateMixesForUser } = require('../services/mixGenerator');

const PAGE = 40; // songs per answer: the watch can't take a long one
const MAX_PLAYLISTS = 30;

router.use(requireWatch);

function userList(userId, key) {
  const row = getDb()
    .prepare('SELECT data_json FROM user_data WHERE user_id = ? AND data_key = ?')
    .get(userId, key);
  try {
    const value = JSON.parse(row?.data_json || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// Every list the user can put on the watch, with the ids of its songs.
function lists(userId) {
  const db = getDb();
  const found = [{
    type: 'liked', id: 'liked', name: 'Liked Songs',
    // Newest first: if the watch can't take them all, it takes the latest.
    songIds: userList(userId, 'liked_songs').slice().reverse(),
  }];

  for (const p of userList(userId, 'playlists').slice(0, MAX_PLAYLISTS)) {
    found.push({ type: 'playlist', id: String(p?.id), name: p?.name, songIds: p?.songs || [] });
  }

  const shared = db.prepare(`
    SELECT sp.id, sp.name FROM shared_playlists sp
    JOIN shared_playlist_members m ON m.playlist_id = sp.id
    WHERE m.user_id = ? ORDER BY sp.name LIMIT ?
  `).all(userId, MAX_PLAYLISTS);
  const sharedSongs = db.prepare(
    'SELECT song_id FROM shared_playlist_songs WHERE playlist_id = ? ORDER BY position');
  for (const p of shared) {
    found.push({ type: 'shared', id: p.id, name: p.name, songIds: sharedSongs.all(p.id).map((r) => r.song_id) });
  }

  try {
    for (const mix of generateMixesForUser(userId).slice(0, 8)) {
      found.push({ type: 'mix', id: String(mix.id), name: mix.name, songIds: (mix.songs || []).map((s) => s.id) });
    }
  } catch (err) {
    console.warn('Watch: could not list mixes:', err.message);
  }

  // The ready-made collections everyone sees (routes/featured.js).
  const featured = db.prepare(
    'SELECT id, name FROM featured_playlists ORDER BY sort_order, name LIMIT ?').all(MAX_PLAYLISTS);
  const featuredSongs = db.prepare(
    'SELECT song_id FROM featured_playlist_songs WHERE playlist_id = ? ORDER BY position');
  for (const p of featured) {
    found.push({ type: 'featured', id: p.id, name: p.name, songIds: featuredSongs.all(p.id).map((r) => r.song_id) });
  }
  return found;
}

// The songs behind a list of ids, in the same order, leaving out deleted ones.
function songsFor(ids) {
  const byId = new Map();
  const db = getDb();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const rows = db
      .prepare(`SELECT id, title, artist, filepath FROM songs WHERE id IN (${part.map(() => '?').join(',')})`)
      .all(...part);
    for (const row of rows) byId.set(row.id, row);
  }
  return [...new Set(ids)].map((id) => byId.get(id)).filter(Boolean);
}

router.get('/lists', (req, res) => {
  const out = [];
  for (const list of lists(req.watch.user_id)) {
    const count = songsFor(list.songIds).length;
    if (count) out.push({ type: list.type, id: list.id, name: clip(list.name, 30), count });
  }
  res.json({ lists: out });
});

router.get('/list', (req, res) => {
  const { type, id } = req.query;
  const list = lists(req.watch.user_id).find((l) => l.type === type && l.id === id);
  if (!list) return res.status(404).json({ error: 'No such list' });
  const songs = songsFor(list.songIds);
  const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
  res.json({
    total: songs.length,
    songs: songs.slice(offset, offset + PAGE)
      .map((s) => ({ i: s.id, t: clip(s.title, 40), a: clip(s.artist, 30) })),
  });
});

router.get('/song/:id', asyncRoute(async (req, res) => {
  const song = getDb().prepare('SELECT id, title, artist, filepath FROM songs WHERE id = ?').get(req.params.id);
  if (!song || !fs.existsSync(song.filepath)) return res.status(404).json({ error: 'File not found' });
  const file = await watchFile(song);
  res.sendFile(file, { headers: { 'Content-Type': 'audio/mpeg' } });
}));

module.exports = router;
