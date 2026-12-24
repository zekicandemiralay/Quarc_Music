// Shared by the two routers a Garmin watch talks to: remote.js (control the
// player) and watch.js (download music onto the watch).
const crypto = require('crypto');
const { getDb } = require('../db');

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// The watch has little memory and a small screen. Cuts by code point, so a
// character is never split in half.
const clip = (text, max) => Array.from(String(text || '')).slice(0, max).join('');

// Lets through only a paired watch, identified by the token it got at pairing.
// That token is not a login: it opens only the routes that ask for it here.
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

module.exports = { hashToken, clip, requireWatch };
