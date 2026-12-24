const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { initDb, failStaleDownloads, closeDb } = require('./db');
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const musicRoutes = require('./routes/music');
const youtubeRoutes = require('./routes/youtube');
const userDataRoutes = require('./routes/userData');
const statsRoutes = require('./routes/stats');
const mixesRoutes = require('./routes/mixes');
const homeRoutes = require('./routes/home');
const featuredRoutes = require('./routes/featured');
const importRoutes = require('./routes/import');
const radioRoutes = require('./routes/radio');
const exportRoutes = require('./routes/export');
const friendsRoutes = require('./routes/friends');
const sharedPlaylistsRoutes = require('./routes/sharedPlaylists');
const remoteRoutes = require('./routes/remote');
const watchRoutes = require('./routes/watch');
const remoteHub = require('./services/remoteHub');

const app = express();
const PORT = process.env.PORT || 3001;

// `origin: true` reflects whatever Origin the caller sends and pairs it with
// Allow-Credentials, which is the same as having no cross-origin protection
// at all: any page you visit while Tailscale is up could read your whole
// library, stats and playlists, or delete them. The server's hostname is in
// the public README, so that isn't even a secret worth relying on.
//
// It can't simply be switched off, though — the Android APK bundles its
// frontend locally and calls the server cross-origin with cookies (see
// VITE_API_URL in desktop-release.yml), so credentialed CORS is load-bearing
// for the app most people use. Hence an allowlist wide enough to cover every
// real client rather than an exact string:
//   * no Origin at all — same-origin (the web app through nginx), Tauri
//     desktop, curl, check.sh. Browsers do send Origin on same-origin writes,
//     so an origin naming the host the request came in on is accepted too.
//   * localhost on any scheme/port — Capacitor's WebView origin differs by
//     platform and version (https://localhost on Android 6, capacitor://
//     on iOS), and Vite dev runs on :5173
//   * hosts on your own tailnet, named by TAILNET_DOMAIN — sibling Quarc apps.
//     Never all of *.ts.net: anybody can get a name under it. Unset means no
//     other ts.net host is accepted.
//
// A rejected origin is logged with what it was, so if some client turns up
// speaking an origin not listed here, the fix is obvious rather than a
// mystery. CORS_ALLOW_ALL=1 restores the old behaviour without a code change.
const ALLOW_ALL_ORIGINS = process.env.CORS_ALLOW_ALL === '1';
const EXTRA_ORIGINS = (process.env.CORS_EXTRA_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
const configuredTailnet = (process.env.TAILNET_DOMAIN || '').trim().toLowerCase().replace(/^\*?\./, '').replace(/\.$/, '');
// "ts.net" itself would be the wildcard again.
const TAILNET_DOMAIN = configuredTailnet === 'ts.net' ? '' : configuredTailnet;

function originAllowed(origin, requestHost) {
  if (!origin || ALLOW_ALL_ORIGINS) return true;
  if (EXTRA_ORIGINS.includes(origin)) return true;
  let url;
  try { url = new URL(origin); } catch { return false; }
  const host = url.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return true;
  // Compared without the port: nginx passes Host on without it.
  if (requestHost && host === requestHost.split(':')[0].toLowerCase()) return true;
  if (TAILNET_DOMAIN && (host === TAILNET_DOMAIN || host.endsWith(`.${TAILNET_DOMAIN}`))) return true;
  return false;
}

app.use(cors((req, cb) => {
  const { origin, host } = req.headers;
  const allowed = originAllowed(origin, host);
  if (!allowed) {
    console.warn(`CORS: refused origin ${origin} — set TAILNET_DOMAIN or add it to CORS_EXTRA_ORIGINS in .env if this is a real client`);
  }
  cb(null, { credentials: true, origin: allowed });
}));
// The default limit is 100kb, which a few hundred liked songs or a couple of
// big playlists (stored as whole song objects) is enough to pass — every save
// after that was refused with a 413.
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());

// Minimal request log — method, path, status, response time
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    // A paired watch asks for the current song every few seconds.
    if (req.path !== '/api/health' && !req.originalUrl.startsWith('/api/remote/now')) {
      console.log(`${req.method} ${req.path} ${res.statusCode} ${ms}ms`);
    }
  });
  next();
});

// Not fatal — this is a self-hosted app and refusing to boot would be worse
// than running — but it must never be quiet. With the default in place anyone
// who knows it (it's in the repo) can mint a valid admin token, and the
// symptom of that is nothing at all.
if (!process.env.JWT_SECRET) {
  console.error('WARNING: JWT_SECRET is not set — using the well-known default from the repo.');
  console.error('         Anyone can forge a login. Set JWT_SECRET in .env (and match it in quarc-auth).');
}

initDb();
failStaleDownloads();

// Public
app.use('/api/auth', authRoutes);
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// Protected
app.use('/api/music', musicRoutes);
app.use('/api/youtube', youtubeRoutes);
app.use('/api/me/data', userDataRoutes);
app.use('/api/me/stats', statsRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/mixes', mixesRoutes);
app.use('/api/home', homeRoutes);
app.use('/api/featured', featuredRoutes);
app.use('/api/import', importRoutes);
app.use('/api/radio', radioRoutes);
app.use('/api/export', exportRoutes);
app.use('/api/friends', friendsRoutes);
app.use('/api/shared-playlists', sharedPlaylistsRoutes);
app.use('/api/remote', remoteRoutes); // does its own auth: see the file
app.use('/api/watch', watchRoutes);   // paired watches only; also public, see the file

// Anything a route throws, or hands to next(err), lands here instead of
// Express's default HTML error page (which leaks a stack trace to the
// client). Must be declared after the routes and take four arguments —
// that arity is how Express recognises it as an error handler.
app.use((err, req, res, _next) => {
  console.error(`Unhandled error on ${req.method} ${req.path}:`, err);
  if (res.headersSent) return; // mid-stream: nothing useful left to say
  res.status(err.status || 500).json({ error: 'Internal server error' });
});

// Last line of defence. asyncRoute() covers the handlers we know are async,
// but a future one added without it would otherwise take the whole server
// down for every user over a single bad request. A logged, hung request is a
// far better failure than a dead process, so this deliberately does NOT
// exit — the loud log is what gets it noticed and fixed properly.
process.on('unhandledRejection', (reason) => {
  console.error('UNHANDLED REJECTION — a request likely hung. This is a bug; wrap the handler in asyncRoute():', reason);
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend running on port ${PORT}`);
  console.log(`Music directory: ${process.env.MUSIC_DIR || '/music'}`);
  // An import cut off by this restart (a deploy, say) carries on by itself.
  // A few seconds' grace so the server is fully up first.
  setTimeout(() => importRoutes.resumeInterruptedImports(), 3000);
});

// Docker stops the container with SIGTERM. Node running as PID 1 ignores it
// unless there is a handler, so every deploy sat out the grace period and then
// killed the process outright.
let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received — shutting down`);
  const exit = () => {
    try { closeDb(); } catch (err) { console.error('Closing the database failed:', err.message); }
    process.exit(0);
  };
  remoteHub.closeAll();
  server.close(exit);
  server.closeIdleConnections?.();
  // A song still streaming would hold the server open; don't wait for it.
  setTimeout(exit, 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
