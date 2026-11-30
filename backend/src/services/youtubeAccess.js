// How much this server asks YouTube for, and what to do when YouTube says no.
//
// YouTube limits each address: yt-dlp's wiki puts it at "~300 videos/hour
// (~1000 webpage/player requests per hour)" for a guest session and "~2000
// videos/hour" with an account, and recommends "a delay of around 5-10 seconds
// between downloads". Going faster than that is what produces "Sign in to
// confirm you're not a bot" / "This content isn't available, try again later",
// and a shared VPN exit starts with part of that allowance already used by
// strangers. So:
//
//  - pace(): BULK work (imports) is spaced out and capped per hour; something a
//    person is waiting for (a download they clicked, radio's next song) goes
//    straight through, but still counts toward the hour, so bulk work makes
//    room for it.
//  - record(): every download's outcome, so /api/admin/youtube (and check.sh)
//    can show what's actually happening instead of guessing.
//  - reconnectVpn(): asks gluetun (through its control server) to drop and
//    re-establish the VPN, to get off a blocked exit in seconds instead of
//    waiting for autoheal.sh. Opt-in: only when GLUETUN_API_KEY is set (see
//    docker-compose.gluetun-control.example.yml). gluetun's docs don't say
//    whether a reconnect picks a different server, so it's best-effort — it
//    reports whether the public address actually changed, and autoheal's
//    country rotation stays as the backstop.

const HOUR_MS = () => Number(process.env.YOUTUBE_RATE_WINDOW_MS) || 60 * 60 * 1000; // overridable for tests only

function numberEnv(name, fallback, { min = 0 } = {}) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min && process.env[name] !== '' && process.env[name] !== undefined ? v : fallback;
}

// Bulk downloads allowed per hour (all downloads in that hour count toward it).
// Default well under the guest limit, since a VPN exit is shared; higher when a
// logged-in account is used for every request (YTDLP_COOKIES_MODE=always).
function bulkPerHour(usingAccount = false) {
  return numberEnv('YOUTUBE_BULK_PER_HOUR', usingAccount ? 600 : 240, { min: 1 });
}
// Seconds between bulk downloads, plus up to 3s of jitter (a fixed beat looks
// more like a bot than an uneven one).
const bulkGapMs = () => {
  const s = numberEnv('YOUTUBE_BULK_GAP_SECONDS', 6);
  return s > 0 ? s * 1000 + Math.random() * 3000 : 0;
};
// Seconds between bulk lookups (searches) — lighter than a download, but they
// count too: a few hundred rapid lookups once got this server blocked for hours.
const bulkLookupGapMs = () => numberEnv('YOUTUBE_BULK_LOOKUP_GAP_SECONDS', 2) * 1000;

function cancelled() {
  const err = new Error('Cancelled');
  err.cancelled = true;
  return err;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(cancelled()); }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ── Pacing ──────────────────────────────────────────────────────────────────
const downloads = []; // start times of every download in the last hour
const lane = { download: { next: 0, chain: Promise.resolve(), waiting: 0 }, lookup: { next: 0, chain: Promise.resolve(), waiting: 0 } };

function prune(now = Date.now()) {
  while (downloads.length && downloads[0] <= now - HOUR_MS()) downloads.shift();
}

// Waits until this request may go to YouTube. kind: 'download' | 'lookup'.
// Bulk requests queue up behind each other in order; others never wait.
function pace(kind, { bulk = false, signal, usingAccount = false } = {}) {
  if (!bulk) {
    if (kind === 'download') { prune(); downloads.push(Date.now()); }
    return Promise.resolve();
  }
  const l = lane[kind];
  l.waiting++;
  const turn = l.chain.then(async () => {
    for (;;) {
      if (signal?.aborted) throw cancelled();
      const now = Date.now();
      prune(now);
      let wait = l.next - now;
      if (kind === 'download' && downloads.length >= bulkPerHour(usingAccount)) {
        wait = Math.max(wait, downloads[0] + HOUR_MS() - now);
      }
      if (wait <= 0) break;
      await sleep(Math.min(wait, 60 * 1000), signal); // re-evaluate at least every minute
    }
    const now = Date.now();
    if (kind === 'download') downloads.push(now);
    l.next = now + (kind === 'download' ? bulkGapMs() : bulkLookupGapMs());
  });
  const settle = () => { l.waiting--; };
  turn.then(settle, settle);
  l.chain = turn.catch(() => {}); // one cancelled waiter must not stall the rest
  return turn;
}

// ── Outcomes ────────────────────────────────────────────────────────────────
const outcomes = []; // { at, ok, way, blocked }
let lastRefusal = null;
function record({ ok, way = null, blocked = false }) {
  const at = Date.now();
  outcomes.push({ at, ok, way, blocked });
  if (blocked) lastRefusal = { at: new Date(at).toISOString(), way };
  while (outcomes.length && outcomes[0].at <= at - HOUR_MS()) outcomes.shift();
}

// ── VPN reconnect (gluetun control server) ──────────────────────────────────
const controlUrl = () => (process.env.GLUETUN_CONTROL_URL || 'http://gluetun:8000').replace(/\/+$/, '');
const apiKey = () => process.env.GLUETUN_API_KEY || '';
const reconnectCooldownMs = () => numberEnv('VPN_RECONNECT_COOLDOWN_MINUTES', 10) * 60 * 1000;
const reconnectSettleMs = () => numberEnv('VPN_RECONNECT_SETTLE_MS', 3000);
let lastReconnect = null; // { at, before, after, changed, error }
let reconnecting = null;

async function gluetun(method, path, body) {
  const res = await fetch(controlUrl() + path, {
    method,
    headers: { 'X-API-Key': apiKey(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`gluetun ${method} ${path} → HTTP ${res.status}`);
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function publicIp() {
  try { return (await gluetun('GET', '/v1/publicip/ip'))?.public_ip || null; } catch { return null; }
}

// true once the VPN came back after a reconnect (whether or not the address
// changed — that's logged); false when not configured, cooling down, or it failed.
function reconnectVpn(reason = 'YouTube is blocking this address') {
  if (!apiKey()) return Promise.resolve(false);
  if (reconnecting) return reconnecting;
  if (lastReconnect && Date.now() - lastReconnect.atMs < reconnectCooldownMs()) return Promise.resolve(false);
  reconnecting = (async () => {
    const attempt = { atMs: Date.now(), at: new Date().toISOString(), reason, before: null, after: null, changed: false, error: null };
    lastReconnect = attempt;
    try {
      attempt.before = await publicIp();
      console.log(`[vpn] ${reason} — reconnecting the VPN (exit ${attempt.before || 'unknown'})`);
      await gluetun('PUT', '/v1/vpn/status', { status: 'stopped' });
      await sleep(reconnectSettleMs());
      await gluetun('PUT', '/v1/vpn/status', { status: 'running' });
      // Up to ~90s for the tunnel to come back and report an address.
      for (let i = 0; i < 30 && !attempt.after; i++) {
        await sleep(reconnectSettleMs());
        attempt.after = await publicIp();
      }
      attempt.changed = !!(attempt.after && attempt.after !== attempt.before);
      console.log(`[vpn] reconnected: ${attempt.before || '?'} → ${attempt.after || '?'}${attempt.changed ? '' : ' (same address — autoheal.sh can still rotate the country)'}`);
      return !!attempt.after;
    } catch (err) {
      attempt.error = err.message;
      console.error(`[vpn] reconnect failed: ${err.message}`);
      return false;
    } finally {
      reconnecting = null;
    }
  })();
  return reconnecting;
}

function stats() {
  const now = Date.now();
  prune(now);
  const recent = outcomes.filter((o) => o.at > now - HOUR_MS());
  const byWay = {};
  for (const o of recent) {
    if (!o.way) continue;
    byWay[o.way] = byWay[o.way] || { ok: 0, refused: 0 };
    if (o.ok) byWay[o.way].ok++; else if (o.blocked) byWay[o.way].refused++;
  }
  return {
    lastHour: {
      downloadsStarted: downloads.length,
      ok: recent.filter((o) => o.ok).length,
      refused: recent.filter((o) => o.blocked).length,
      byWay,
    },
    lastRefusal,
    pacing: {
      bulkPerHour: bulkPerHour(false),
      bulkPerHourWithAccount: bulkPerHour(true),
      bulkGapSeconds: numberEnv('YOUTUBE_BULK_GAP_SECONDS', 6),
      waiting: lane.download.waiting + lane.lookup.waiting,
    },
    vpnReconnect: {
      configured: !!apiKey(),
      cooldownMinutes: reconnectCooldownMs() / 60000,
      last: lastReconnect && { at: lastReconnect.at, reason: lastReconnect.reason, before: lastReconnect.before, after: lastReconnect.after, changed: lastReconnect.changed, error: lastReconnect.error },
    },
  };
}

// Tests only: forget everything.
function _reset() {
  downloads.length = 0; outcomes.length = 0; lastRefusal = null; lastReconnect = null; reconnecting = null;
  for (const l of Object.values(lane)) { l.next = 0; l.chain = Promise.resolve(); l.waiting = 0; }
}

module.exports = { pace, record, reconnectVpn, publicIp, stats, _reset };
