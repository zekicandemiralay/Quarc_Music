// Remote control from a Garmin watch (the Quarc Remote app, in the GarminNet
// folder). Three kinds of caller:
//
//   watch, not yet paired  /pair/start, /pair/poll
//   the player (web app)   /pair/confirm, /devices, /events, /state, /ack
//                          — signed in with the usual cookie
//   watch, paired          /now, /sources, /command — with its own token
//
// A watch token opens only that last group. It is not a login.
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { getDb } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute } = require('../lib/asyncRoute');
const hub = require('../services/remoteHub');
const { generateMixesForUser } = require('../services/mixGenerator');

const PING_MS = 25000; // below nginx's proxy_read_timeout
const CONFIRM_WINDOW_MS = 10 * 60 * 1000;
const CONFIRM_LIMIT = 10;

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// The watch has little memory and a small screen. Cuts by code point, so a
// character is never split in half.
const clip = (text, max) => Array.from(String(text || '')).slice(0, max).join('');

function requireWatch(req, res, next) {
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  const device = match && getDb()
    .prepare('SELECT id, user_id FROM remote_devices WHERE token_hash = ?')
    .get(hashToken(match[1]));
  if (!device) return res.status(401).json({ error: 'Not paired' });
  // The watch polls every few seconds; once a minute is precise enough.
  getDb().prepare(`
    UPDATE remote_devices SET last_used_at = datetime('now')
    WHERE id = ? AND (last_used_at IS NULL OR last_used_at < datetime('now', '-1 minute'))
  `).run(device.id);
  req.watch = device;
  next();
}

// ── Pairing ──────────────────────────────────────────────────────────────────

router.post('/pair/start', (_req, res) => res.json(hub.startPairing()));

router.post('/pair/poll', (req, res) => {
  const pairing = hub.getPairing(req.body?.secret);
  if (!pairing) return res.status(404).json({ error: 'Pairing expired' });
  res.json(pairing.token ? { status: 'paired', token: pairing.token } : { status: 'pending' });
});

const confirmAttempts = new Map(); // userId -> { count, resetAt }

function tooManyAttempts(userId) {
  const now = Date.now();
  let entry = confirmAttempts.get(userId);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + CONFIRM_WINDOW_MS };
    confirmAttempts.set(userId, entry);
  }
  entry.count += 1;
  return entry.count > CONFIRM_LIMIT;
}

router.post('/pair/confirm', requireAuth, (req, res) => {
  if (tooManyAttempts(req.user.id)) return res.status(429).json({ error: 'Too many attempts' });
  const code = String(req.body?.code || '').replace(/\D/g, '');
  const pairing = hub.findPairing(code);
  if (!pairing || pairing.token) return res.status(404).json({ error: 'Unknown or expired code' });
  const token = crypto.randomBytes(32).toString('base64url');
  const id = crypto.randomUUID();
  getDb()
    .prepare('INSERT INTO remote_devices (id, user_id, name, token_hash) VALUES (?, ?, ?, ?)')
    .run(id, req.user.id, 'Garmin watch', hashToken(token));
  pairing.token = token; // the watch collects it on its next poll
  res.json({ id });
});

router.get('/devices', requireAuth, (req, res) => {
  res.json(getDb().prepare(`
    SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt
    FROM remote_devices WHERE user_id = ? ORDER BY created_at DESC
  `).all(req.user.id));
});

router.delete('/devices/:id', requireAuth, (req, res) => {
  getDb().prepare('DELETE FROM remote_devices WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  res.json({ ok: true });
});

// ── The player's side ────────────────────────────────────────────────────────

router.get('/events', requireAuth, (req, res) => {
  const playerId = clip(req.query.playerId, 64);
  if (!playerId) return res.status(400).json({ error: 'playerId required' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const remove = hub.addPlayer(req.user.id, playerId, res);
  const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
  res.on('close', () => { clearInterval(ping); remove(); });
});

router.post('/state', requireAuth, (req, res) => {
  const { playerId, title, artist, playing, liked, downloads } = req.body || {};
  const ok = hub.setState(req.user.id, clip(playerId, 64), {
    title: clip(title, 80),
    artist: clip(artist, 60),
    playing: !!playing,
    liked: !!liked,
    downloads: Number(downloads) || 0,
  });
  res.json({ ok });
});

router.post('/ack', requireAuth, (req, res) => {
  const { id, reason } = req.body || {};
  hub.acknowledge(req.user.id, String(id || ''), reason ? clip(reason, 32) : null);
  res.json({ ok: true });
});

// ── The watch's side ─────────────────────────────────────────────────────────

router.get('/now', requireWatch, (req, res) => {
  const player = hub.activePlayer(req.watch.user_id);
  if (!player) return res.json({ connected: false });
  const state = player.state || { title: '', artist: '', playing: false, liked: false };
  res.json({ connected: true, ...state });
});

// What the watch can start: Liked Songs, the songs downloaded on the player's
// device, the user's playlists, the daily mixes.
router.get('/sources', requireWatch, (req, res) => {
  const userId = req.watch.user_id;
  const items = [{ type: 'liked', id: 'liked', name: 'Liked Songs' }];
  if (hub.activePlayer(userId)?.state?.downloads > 0) {
    items.push({ type: 'downloads', id: 'downloads', name: 'Downloaded' });
  }

  const row = getDb()
    .prepare("SELECT data_json FROM user_data WHERE user_id = ? AND data_key = 'playlists'")
    .get(userId);
  let playlists = [];
  try { playlists = JSON.parse(row?.data_json || '[]'); } catch {}
  if (Array.isArray(playlists)) {
    for (const p of playlists.filter((p) => p?.songs?.length).slice(0, 20)) {
      items.push({ type: 'playlist', id: String(p.id), name: clip(p.name, 30) });
    }
  }

  try {
    for (const mix of generateMixesForUser(userId).slice(0, 8)) {
      items.push({ type: 'mix', id: String(mix.id), name: clip(mix.name, 30) });
    }
  } catch (err) {
    console.warn('Remote: could not list mixes:', err.message);
  }

  res.json({ items });
});

const ACTIONS = new Set(['toggle', 'next', 'prev', 'like', 'source']);

router.post('/command', requireWatch, asyncRoute(async (req, res) => {
  const { action, type, id } = req.body || {};
  if (!ACTIONS.has(action)) return res.status(400).json({ error: 'Unknown action' });
  // The list's id travels as `list`: `id` on the stream names the command.
  const command = action === 'source'
    ? { action, type: clip(type, 16), list: clip(id, 128) }
    : { action };
  // Always 200: the watch reads `reason` to say what went wrong.
  res.json(await hub.sendCommand(req.watch.user_id, command));
}));

module.exports = router;
