// In-memory state behind the watch remote (routes/remote.js): pairings waiting
// to be confirmed, and the open players that can take commands. None of it has
// to survive a restart — players reconnect on their own, and a pairing that was
// cut off is simply started again.
const crypto = require('crypto');

const PAIR_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 20;
const ACK_TIMEOUT_MS = 6000;

const pairings = new Map(); // secret -> { code, client, expiresAt, token }
const players = new Map();  // userId -> Map<playerId, player>
const waiting = new Map();  // commandId -> { userId, resolve }

// ── Pairing ──────────────────────────────────────────────────────────────────

function prunePairings() {
  const now = Date.now();
  for (const [secret, pairing] of pairings) {
    if (pairing.expiresAt <= now) pairings.delete(secret);
  }
}

function findPairing(code) {
  prunePairings();
  for (const pairing of pairings.values()) {
    if (pairing.code === code) return pairing;
  }
  return null;
}

// The watch keeps `secret` and shows `code`; only the secret can collect the
// token, so seeing the code on someone's wrist is not enough to steal it.
function startPairing(client) {
  prunePairings();
  while (pairings.size >= MAX_PENDING_PAIRINGS) pairings.delete(pairings.keys().next().value);
  let code;
  do { code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'); } while (findPairing(code));
  const secret = crypto.randomBytes(24).toString('base64url');
  pairings.set(secret, { code, client, expiresAt: Date.now() + PAIR_TTL_MS, token: null });
  return { code, secret, expiresIn: PAIR_TTL_MS / 1000 };
}

function getPairing(secret) {
  prunePairings();
  return pairings.get(String(secret || '')) || null;
}

// ── Players ──────────────────────────────────────────────────────────────────

// `res` is the player's open event stream. Returns the function that removes it.
function addPlayer(userId, playerId, res) {
  let mine = players.get(userId);
  if (!mine) players.set(userId, (mine = new Map()));
  mine.get(playerId)?.res.end();
  const player = { res, state: null, connectedAt: Date.now(), updatedAt: 0, playedAt: 0 };
  mine.set(playerId, player);
  return () => {
    if (mine.get(playerId) === player) mine.delete(playerId);
    if (!mine.size && players.get(userId) === mine) players.delete(userId);
  };
}

function setState(userId, playerId, state) {
  const player = players.get(userId)?.get(playerId);
  if (!player) return false;
  player.state = state;
  player.updatedAt = Date.now();
  if (state.playing) player.playedAt = player.updatedAt;
  return true;
}

// The player the watch is looking at: one that is playing, else the one that
// played most recently, else the newest connection.
function activePlayer(userId) {
  const mine = [...(players.get(userId)?.values() || [])];
  mine.sort((a, b) =>
    Number(!!b.state?.playing) - Number(!!a.state?.playing)
    || b.playedAt - a.playedAt
    || b.updatedAt - a.updatedAt
    || b.connectedAt - a.connectedAt);
  return mine[0] || null;
}

// ── Commands ─────────────────────────────────────────────────────────────────

// Sends one command and waits for the player to say it did it. A player the
// phone has suspended still looks connected, so without the answer the watch
// would report success for a command nobody ran.
function sendCommand(userId, command) {
  const player = activePlayer(userId);
  if (!player) return Promise.resolve({ ok: false, reason: 'no_player' });
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ ok: false, reason: 'no_answer' });
    }, ACK_TIMEOUT_MS);
    waiting.set(id, {
      userId,
      resolve: (result) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(result);
      },
    });
    player.res.write(`event: command\ndata: ${JSON.stringify({ id, ...command })}\n\n`);
  });
}

function acknowledge(userId, commandId, reason) {
  const pending = waiting.get(commandId);
  if (!pending || pending.userId !== userId) return;
  pending.resolve(reason ? { ok: false, reason } : { ok: true });
}

// Open event streams would otherwise hold up a shutdown.
function closeAll() {
  for (const mine of players.values()) {
    for (const player of mine.values()) player.res.end();
  }
}

module.exports = {
  startPairing, findPairing, getPairing,
  addPlayer, setState, activePlayer,
  sendCommand, acknowledge, closeAll,
};
