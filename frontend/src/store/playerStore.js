import { create } from 'zustand';
import { getAudioBlob } from '../lib/offlineLib';
import useOfflineStore from './useOfflineStore';
import { coverUrl, streamUrl } from '../lib/apiUrl';
import {
  contextGroup, getVolume, setVolume as persistVolume,
  getRadio, getShuffle, setShuffle as persistShuffle,
} from '../lib/playbackPrefs';

function weightedShuffle(songs) {
  const arr = [...songs];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Artist interleaving: prevents the same artist from playing back-to-back
function interleaveArtists(songs) {
  if (songs.length <= 3) return songs;
  const groups = {};
  for (const s of songs) {
    const key = s.artist || '';
    (groups[key] = groups[key] || []).push(s);
  }
  const queues = Object.values(groups);
  const result = [];
  let lastArtist = null;
  while (result.length < songs.length) {
    const avail = queues.filter((q) => q.length > 0 && (q[0].artist || '') !== lastArtist);
    const pool = avail.length ? avail : queues.filter((q) => q.length > 0);
    if (!pool.length) break;
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    const song = chosen.shift();
    result.push(song);
    lastArtist = song.artist || '';
  }
  return result;
}

function smartShuffle(songs) {
  return interleaveArtists(weightedShuffle(songs));
}

const audio = new Audio();
audio.preload = 'metadata';
audio.volume = getVolume(); // remembered across sessions — see lib/playbackPrefs.js
// iOS requires the audio element to be attached to the document for the
// lock screen media session to activate (Apple's MediaSession API spec).
document.body.appendChild(audio);

// ── Loudness normalization ──────────────────────────────────────────────
// Spotify/YouTube/etc. play every track back at a fixed target loudness
// instead of however loud its original master happens to be (see backend's
// services/loudness.js, which measures each file once with ffmpeg and
// stores the gain needed to reach that target).
//
// This was originally a GainNode layered between the <audio> element and
// the speakers via the Web Audio API, kept deliberately separate from
// audio.volume. Reverted after a confirmed production regression: the
// instant an <audio> element is routed through an AudioContext at all —
// regardless of what the gain is actually set to — iOS Safari suspends
// that context the moment the page is backgrounded, silencing playback
// entirely until the app is reopened. That's specific to Web Audio; a
// bare <audio> element (which is all this app used before loudness
// normalization existed) keeps playing in the background normally, which
// is exactly why this only broke once that GainNode was introduced.
//
// Folded into audio.volume instead — combined multiplicatively with the
// user's own volume (see setVolume below), not a separate stage. The one
// real tradeoff: audio.volume only ever attenuates (0..1), so a positive
// loudness boost silently caps at "as loud as the user's current volume
// allows" rather than genuinely amplifying past it — accepted deliberately
// rather than reintroducing Web Audio for it.
let loudnessMultiplier = 1; // linear; 1 = no change

function effectiveVolume(userVolume) {
  return Math.min(1, Math.max(0, userVolume * loudnessMultiplier));
}

// loudness_gain_db is clamped and clipping-protected server-side already
// (see services/loudness.js); missing (not analyzed yet) is treated as
// neutral (0dB), not silence.
function applyLoudnessGain(song) {
  const db = song?.loudness_gain_db;
  loudnessMultiplier = typeof db === 'number' ? 10 ** (db / 20) : 1;
  audio.volume = effectiveVolume(usePlayerStore.getState().volume);
}

// Native foreground service — keeps CPU/network alive when screen locks on Android.
// window.Capacitor is injected by the native WebView; no-op in a regular browser.
function nativeService(method, data) {
  try { window?.Capacitor?.Plugins?.MusicService?.[method]?.(data ?? {}); } catch {}
}

// Fetch, resize to 512×512, and base64-encode cover art for the native service.
// Doing this in JS avoids SSL trust differences between WebView and native HTTP stack.
const coverB64Cache = new Map();
async function fetchCoverBase64(songId) {
  if (coverB64Cache.has(songId)) return coverB64Cache.get(songId);
  try {
    const res = await fetch(coverUrl(songId));
    if (!res.ok) return null;
    const blob = await res.blob();
    const img = document.createElement('img');
    const blobUrl = URL.createObjectURL(blob);
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = blobUrl; });
    URL.revokeObjectURL(blobUrl);
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    canvas.getContext('2d').drawImage(img, 0, 0, size, size);
    const jpegBlob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.8));
    const b64 = await new Promise(r => {
      const fr = new FileReader();
      fr.onloadend = () => r(fr.result?.split(',')[1] ?? null);
      fr.readAsDataURL(jpegBlob);
    });
    if (b64) {
      if (coverB64Cache.size >= 10) coverB64Cache.delete(coverB64Cache.keys().next().value);
      coverB64Cache.set(songId, b64);
    }
    return b64;
  } catch { return null; }
}

// Track the last song for which we called nativeService('start') so we can
// distinguish a new-song start from a resume (same song, same ID).
let lastNativeStartSongId = null;
// Track the last song for which we set MediaMetadata so we don't recreate it
// on every resume — iOS may reset the lock screen widget when metadata changes.
let lastMetadataSongId = null;

// Silent preloader — buffers the next song in the background so it starts instantly
const preloader = new Audio();
preloader.preload = 'auto';

function schedulePreload(queue, queueIndex) {
  const next = queue[queueIndex + 1];
  if (!next) return;
  const src = streamUrl(next.id);
  if (preloader.src !== src) preloader.src = src;
}

// Pre-buffer the next N songs as blobs while the current song streams.
// When a pre-buffered song starts, it plays entirely from memory — no network
// dependency, so the OS suspending connections on screen-lock can't stop it.
// The current song still streams (no mid-song swap = no stutter).
const PREBUFFER_COUNT = 3;
const blobCache = new Map(); // songId → objectURL
const blobFetching = new Map(); // songId → in-flight fetch Promise<url|null>

function pruneCache(keepIds) {
  for (const [id, url] of blobCache.entries()) {
    if (!keepIds.has(id)) { URL.revokeObjectURL(url); blobCache.delete(id); }
  }
  for (const id of blobFetching.keys()) {
    if (!keepIds.has(id)) blobFetching.delete(id);
  }
}

// Drops whatever audio of this song is held in memory, so the next play fetches
// it fresh. For "Download again": the song's file has just been replaced, and
// a copy cached before that would otherwise keep playing the old (broken) one.
function forgetSongAudio(songId) {
  const url = blobCache.get(songId);
  if (url) { URL.revokeObjectURL(url); blobCache.delete(songId); }
  blobFetching.delete(songId);
}

// Returns a Promise for the full song's blob URL, deduped — multiple callers
// (prebuffering + the quick-start handoff below) share the same in-flight
// fetch instead of downloading the file twice.
function prefetchBlob(songId) {
  if (blobCache.has(songId)) return Promise.resolve(blobCache.get(songId));
  if (blobFetching.has(songId)) return blobFetching.get(songId);
  const { cachedIds } = useOfflineStore.getState();
  if (cachedIds.has(songId)) return Promise.resolve(null); // offline cache already handles it
  const p = (async () => {
    try {
      const res = await fetch(streamUrl(songId));
      if (res.ok) {
        const blob = await res.blob();
        if (blobFetching.get(songId) === p) { // still relevant
          const url = URL.createObjectURL(blob);
          blobCache.set(songId, url);
          return url;
        }
      }
    } catch {}
    return null;
  })();
  blobFetching.set(songId, p);
  p.finally(() => { if (blobFetching.get(songId) === p) blobFetching.delete(songId); });
  return p;
}

// Decides where audio.src should point for `song`, then calls `onReady`
// with that URL. If a blob is already cached, or the tab is visible, this
// happens synchronously (same as before this existed) — but if the tab is
// hidden and no blob is ready yet, it waits for the prebuffer already in
// flight instead of immediately handing the audio element a brand-new
// network load.
//
// That distinction is the actual fix for a real report: music auto-advancing
// to the next song while the screen was locked would sometimes just stop,
// resuming the instant the app was reopened. Root cause, confirmed against
// WebKit's documented behaviour: Safari (especially iOS) only keeps a hidden
// page's network/JS execution alive while audio is *actively playing* —
// the brief gap between songs (old audio stopped at 'ended', new one hasn't
// started yet) can lose that grace period right as a fresh network request
// is kicked off, stalling it until the app is foregrounded. A blob fetch
// that was already in flight before the tab was hidden doesn't hit this —
// only a load *started* while hidden does — so waiting for it instead of
// racing straight to the network sidesteps the gap entirely in the common
// case (PREBUFFER_COUNT means it's usually long done by the time this runs).
function resolveNextSrc(song, networkSrc, onReady) {
  if (blobCache.has(song.id)) { onReady(blobCache.get(song.id)); return; }
  if (document.visibilityState === 'hidden') {
    prefetchBlob(song.id).then((url) => {
      if (usePlayerStore.getState().currentSong?.id !== song.id) return; // superseded while waiting
      onReady(url || networkSrc); // prefetch itself failed — nothing left to try but the stream
    });
    return;
  }
  onReady(networkSrc);
}

// Runs `fn` once real audible playback begins (the 'playing' event fires
// whether that's via quickStart's blob swap or the native stream buffering
// on its own), instead of immediately — kicking off startPrebuffering/
// schedulePreload's heavy full-file fetches in the same instant as
// quickStart's small "first few seconds" chunk request made them compete
// for the same bandwidth right when startup latency matters most. A longer
// current song makes this worse: its own full-file prefetch (deduped with
// quickStart's eventual full-blob fetch) stays open longer, extending
// exactly how long that contention lasts. A timeout fallback still runs it
// even if 'playing' never fires (autoplay blocked, playback failed, etc.),
// so prebuffering/gapless-next never silently stops working.
// Superseding token so a rapid string of skips (before any of them actually
// reaches 'playing') doesn't leave several stale calls all firing their
// prebuffering for songs that aren't current anymore — only the most recent
// deferUntilPlaying call's fn ever actually runs; earlier ones just clean up.
let deferToken = 0;
function deferUntilPlaying(fn) {
  const myToken = ++deferToken;
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    audio.removeEventListener('playing', run);
    clearTimeout(fallback);
  };
  const run = () => {
    cleanup();
    if (myToken === deferToken) fn();
  };
  audio.addEventListener('playing', run);
  const fallback = setTimeout(run, 4000);
}

function startPrebuffering(queue, currentIndex) {
  // Include current song so its blob is ready if Tailscale drops mid-stream.
  const upcoming = new Set(
    queue.slice(currentIndex, currentIndex + PREBUFFER_COUNT + 1).map((s) => s.id)
  );
  pruneCache(upcoming);
  for (const song of queue.slice(currentIndex, currentIndex + 1 + PREBUFFER_COUNT)) {
    prefetchBlob(song.id);
  }
}

// Cold-start latency fix: a network-streamed <audio> element waits for a large,
// duration-based amount of buffered audio (measured ~70-80s worth) before it
// will start playing, regardless of connection speed or bitrate — because it
// can't be sure more data won't stall it. A Blob has no such uncertainty (it's
// already fully "downloaded" from the browser's point of view), so fetching
// just a small leading chunk as a Blob and playing from that starts audible
// playback almost immediately. The full song is fetched in the background via
// the existing prebuffer/blob-cache mechanism (deduped — this never downloads
// the same bytes twice) and swapped in seamlessly, at the same playback
// position, once ready. Only used for "cold" plays not already pre-buffered —
// most songs during normal queue playback already have a full blob ready before
// they're ever clicked, via startPrebuffering, and skip this path entirely.
const QUICK_START_BYTES = 600 * 1024; // ~15-20s of audio at max quality — enough headroom for the full fetch to usually finish first
async function quickStart(songId) {
  const { cachedIds } = useOfflineStore.getState();
  if (cachedIds.has(songId)) return; // offline blob swap already handles this song
  let chunkUrl = null;
  try {
    const res = await fetch(streamUrl(songId), { headers: { Range: `bytes=0-${QUICK_START_BYTES - 1}` } });
    if (usePlayerStore.getState().currentSong?.id !== songId) return; // song changed while fetching
    if (!res.ok) return;
    if (audio.readyState >= 2) return; // network stream already buffering fine — don't disrupt it
    const chunkBlob = await res.blob();
    if (usePlayerStore.getState().currentSong?.id !== songId || audio.readyState >= 2) return;

    // Skip the chunk swap entirely if a deep seek is already in flight —
    // that means the user asked for a position this tiny chunk doesn't even
    // cover, so swapping to it here would just get immediately swapped away.
    if (pendingDeepSeek) return;
    chunkUrl = URL.createObjectURL(chunkBlob);
    const t = audio.currentTime;
    const wasPlaying = !audio.paused;
    audio.src = chunkUrl;
    if (t > 0) audio.currentTime = t;
    if (wasPlaying) audio.play().catch(() => {});

    // Safety net: if playback runs past the end of this partial chunk before
    // the full blob is ready, fall back to the live network stream rather
    // than stalling. Fires at most once — after that, either the fallback
    // stream or the full-blob handoff below is in control.
    const onRunDry = () => {
      if (usePlayerStore.getState().currentSong?.id !== songId || blobCache.has(songId) || pendingDeepSeek) return;
      const tt = audio.currentTime;
      audio.src = streamUrl(songId);
      if (tt > 0) audio.currentTime = tt;
      audio.play().catch(() => {});
    };
    audio.addEventListener('waiting', onRunDry, { once: true });

    const fullUrl = await prefetchBlob(songId); // shares the fetch startPrebuffering already kicked off
    audio.removeEventListener('waiting', onRunDry);
    if (!fullUrl || usePlayerStore.getState().currentSong?.id !== songId) return;

    // Don't reapply a captured currentTime if a deep seek is currently
    // waiting on its own source swap to reach 'canplay' — that seek's target
    // is the authoritative position the user actually asked for; this one
    // is just wherever playback happened to be a moment ago.
    if (pendingDeepSeek) { if (audio.src !== fullUrl) audio.src = fullUrl; return; }
    const t2 = audio.currentTime;
    const wasPlaying2 = !audio.paused;
    audio.src = fullUrl;
    if (t2 > 0) audio.currentTime = t2;
    if (wasPlaying2) audio.play().catch(() => {});
  } catch {
    // Quick-start is a pure optimization — any failure just leaves the
    // already-started network stream (from playSong) in control.
  } finally {
    if (chunkUrl) URL.revokeObjectURL(chunkUrl);
  }
}

// A deep seek past what's currently loaded (see seek() below) swaps audio.src
// and waits for 'canplay' before applying the target position. Tracked here
// (rather than just a local closure) so: (a) a rapid second seek before the
// first's 'canplay' fires cancels the stale one instead of both firing, and
// (b) starting a genuinely different song cancels it too — otherwise a
// pending listener could fire on the NEW song's audio element once ITS
// source reaches 'canplay', seeking it to the OLD song's target position.
let pendingDeepSeek = null;
function cancelPendingDeepSeek() {
  if (!pendingDeepSeek) return;
  audio.removeEventListener('canplay', pendingDeepSeek);
  pendingDeepSeek = null;
}

// The restore-on-page-load block at the bottom of this file arms a
// 'loadedmetadata' listener to resume the last session's playback position.
// Tracked here so it can be cancelled: it only ever removed ITSELF when it
// fired, but on mobile the browser defers media loading until a user gesture,
// so it typically does NOT fire at page load — it just sits armed. Then the
// first song the user actually taps triggers metadata loading, the stale
// listener fires against THAT song, and playback jumps to the previous
// session's timestamp. Confirmed reported in production: tapping a song
// started it partway through, at a position from the last session.
let pendingRestoreSeek = null;
function cancelPendingRestoreSeek() {
  if (!pendingRestoreSeek) return;
  audio.removeEventListener('loadedmetadata', pendingRestoreSeek);
  pendingRestoreSeek = null;
}

// A fresh play that should begin partway in rather than at 0:00 — continuing a
// song from the second its YouTube preview was paused at (see
// lib/youtubePreview.js). Applied once the new source knows its length
// ('loadedmetadata'), i.e. before anything is heard. Tracked like the two
// pending positions above so playing something else, or the user seeking,
// cancels it instead of it landing on the wrong song or overriding the user.
let pendingStartAt = null;
function cancelPendingStartAt() {
  if (!pendingStartAt) return;
  audio.removeEventListener('loadedmetadata', pendingStartAt);
  pendingStartAt = null;
}

// Seek buttons on iOS appear when seekforward/seekbackward handlers are registered,
// NOT from calling setPositionState — so we still skip those handlers below.
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);

// Tracks accumulated real-time seconds for the current song
let playTrack = { songId: null, accumulated: 0, resumeAt: null };

// The pre-shuffle (natural) order of the queue, remembered whenever shuffling
// actually happens (playSong's own shuffle-on-start branch, shufflePlay, or
// toggleShuffle turning on) — so turning shuffle back OFF mid-playback can
// restore the remaining songs to their real order instead of just flipping
// the flag and leaving the queue shuffled forever (the previous behavior).
let originalQueue = null;

// Play history for the back button — stores snapshots of previous songs
const playHistory = [];
// Forward stack: when the user presses Back, the current snapshot is pushed here
// so that pressing Next replays it with its original queue intact (browser-style redo).
const forwardStack = [];
let goingBack = false;
// When true, the current song was restored from localStorage and was never
// explicitly played — skip pushing it to history on the next playSong call.
let restoredFromStorage = false;

// Distinguish user-initiated pauses from iOS audio interruptions (phone calls, Siri).
// Only user-initiated pauses set isPlaying=false; interruptions keep it true so
// visibilitychange can auto-resume when the app returns to foreground.
let pausedByUser = false;

function flushPlay(songId) {
  const extra = playTrack.resumeAt ? (Date.now() - playTrack.resumeAt) / 1000 : 0;
  const total = playTrack.accumulated + extra;
  playTrack.accumulated = 0;
  playTrack.resumeAt = null;
  if (!songId || total < 10) return;
  fetch('/api/me/stats/play', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId, durationSeconds: Math.round(total) }),
  }).catch(() => {});
}

// ── Friends: "currently playing" heartbeat ──────────────────────────────────
// A lightweight presence signal for the friend activity feed (see
// routes/friends.js's now_playing table) — not remote control, just "tell
// the server what I'm playing so friends can see it." Runs only while audio
// is actually playing; an explicit clear on pause/end is snappier than
// waiting ~30s for the heartbeat to go stale server-side.
const NOW_PLAYING_HEARTBEAT_MS = 15000;
let nowPlayingTimer = null;

function reportNowPlaying(songId) {
  if (!songId) return;
  fetch('/api/friends/now-playing', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ songId }),
  }).catch(() => {});
}

function clearNowPlaying() {
  // keepalive lets this fire-and-forget request survive a tab close
  // (beforeunload) that would otherwise abort it mid-flight.
  fetch('/api/friends/now-playing', { method: 'DELETE', keepalive: true }).catch(() => {});
}

function startNowPlayingHeartbeat(songId) {
  if (nowPlayingTimer) clearInterval(nowPlayingTimer);
  reportNowPlaying(songId);
  nowPlayingTimer = setInterval(() => {
    reportNowPlaying(usePlayerStore.getState().currentSong?.id);
  }, NOW_PLAYING_HEARTBEAT_MS);
}

function stopNowPlayingHeartbeat() {
  if (nowPlayingTimer) { clearInterval(nowPlayingTimer); nowPlayingTimer = null; }
  clearNowPlaying();
}

function applyMediaSessionMeta(song) {
  if (!('mediaSession' in navigator) || !song) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title || 'Unknown',
    artist: song.artist || '',
    album: song.album || '',
    artwork: song.has_cover
      ? [{ src: coverUrl(song.id), sizes: '512x512', type: 'image/jpeg' }]
      : [],
  });
}

const usePlayerStore = create((set, get) => ({
  currentSong: null,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: getVolume(),
  queue: [],
  queueIndex: -1,
  shuffle: getShuffle('library'),
  playContext: 'single',
  playContextLabel: '',
  manualQueue: [],
  waitingForRadio: false,
  // The song a seed-anchored radio stream is based on — radio keeps
  // suggesting songs similar to THIS one rather than drifting song to song.
  // Set on every deliberate play; preserved while advancing through a queue.
  seedSong: null,

  // startAt (seconds, optional): begin partway in instead of at 0:00 — used to
  // continue a song from where its YouTube preview was (lib/youtubePreview.js).
  playSong: async (song, queue = null, queueIndex = 0, context, contextLabel, navigating = false, startAt = 0) => {
    const state = get();
    // Proactively, before anything else — see takeOverFromInternetRadio()'s
    // own comment for why this can't just wait for this audio element's
    // 'play' event to react to it instead.
    takeOverFromInternetRadio();
    // Before the same-song check: explicitly playing a song — even the one
    // restored from last session — means start it fresh, not at the restored
    // timestamp. Only resume() (below) should honour that saved position.
    cancelPendingRestoreSeek();
    cancelPendingStartAt();
    const start = startAt > 0 ? startAt : 0;
    if (state.currentSong?.id === song.id) {
      // Re-clicking the current song restarts it (from the start position, if one was given)
      audio.currentTime = start;
      audio.play().catch(() => {});
      set({ currentTime: start });
      return;
    }
    cancelPendingDeepSeek(); // starting a different song — don't let a stale seek target leak into it
    // Manual play clears the forward stack — user started a new context.
    if (!navigating && !goingBack) forwardStack.length = 0;

    // Save current song to history so back button can return to it.
    // Skip if it was only restored from localStorage (never played this session).
    if (!goingBack && state.currentSong && !restoredFromStorage) {
      playHistory.push({ song: state.currentSong, queue: state.queue, queueIndex: state.queueIndex, playContext: state.playContext, playContextLabel: state.playContextLabel });
      if (playHistory.length > 50) playHistory.shift();
    }
    restoredFromStorage = false;

    // Flush previous song's play time before switching
    if (playTrack.songId) flushPlay(playTrack.songId);
    playTrack = { songId: song.id, accumulated: 0, resumeAt: null };

    const newContext = context !== undefined ? context : get().playContext;
    const newContextLabel = contextLabel !== undefined ? contextLabel : get().playContextLabel;

    // Radio and shuffle are remembered separately for library browsing vs
    // curated lists, so adopt THIS context's remembered settings instead of
    // carrying the other group's over. Read radio from prefs rather than
    // useRadioStore: that store imports this one, so importing it back would
    // be a circular import. See lib/playbackPrefs.js.
    const group = contextGroup(newContext);
    const effectiveShuffle = navigating ? state.shuffle : getShuffle(group);

    // Seed-anchored radio: deliberately starting a free library / search /
    // play-after-download listen with radio on means "keep playing songs like
    // THIS one" — so the queue starts as just the seed and radio streams
    // suggestions in behind it, instead of queueing the rest of the library.
    // Shuffle is irrelevant in this mode: there's no fixed list to shuffle.
    const seedAnchored = !navigating && group === 'library' && getRadio(group);

    // Shuffle the queue only when the user explicitly starts a new play context.
    // When navigating prev/next the existing queue order must be preserved.
    let finalQueue = seedAnchored ? [song] : (queue || [song]);
    let finalIndex = seedAnchored ? 0 : queueIndex;
    if (!seedAnchored && effectiveShuffle && finalQueue.length > 1 && !navigating) {
      originalQueue = finalQueue; // natural order, before shuffling — see toggleShuffle
      const others = finalQueue.filter((s) => s.id !== song.id);
      finalQueue = [song, ...smartShuffle(others)];
      finalIndex = 0;
    }

    // Update state immediately so UI responds before the async cache check
    set({
      currentSong: song,
      isPlaying: true,
      currentTime: 0,
      queue: finalQueue,
      queueIndex: finalIndex,
      playContext: newContext,
      playContextLabel: newContextLabel,
      waitingForRadio: false,
      shuffle: effectiveShuffle,
      // A deliberate play (re)seeds radio; advancing through a queue keeps it.
      seedSong: navigating ? state.seedSong : song,
    });
    applyMediaSessionMeta(song);

    // If this song was pre-buffered as a blob, use it from the very first frame
    // (no stutter, no network needed). Otherwise stream normally as a guaranteed
    // fallback, and race a quick-start chunk in parallel — see quickStart().
    // resolveNextSrc only makes this async when hidden AND uncached (see its
    // own comment) — the common visible/cached cases behave exactly as before.
    const networkSrc = streamUrl(song.id);
    resolveNextSrc(song, networkSrc, (src) => {
      if (get().currentSong?.id !== song.id) return; // superseded while resolving
      audio.src = src;
      if (start > 0) {
        // Position the new source before it's heard. Setting currentTime this
        // early is honoured as the start position by most browsers; the
        // 'loadedmetadata' listener makes sure of it where it isn't.
        try { audio.currentTime = start; } catch {}
        pendingStartAt = () => {
          if (Math.abs(audio.currentTime - start) > 0.5) audio.currentTime = start;
          cancelPendingStartAt();
        };
        audio.addEventListener('loadedmetadata', pendingStartAt);
        set({ currentTime: start });
      }
      audio.play().catch(() => set({ isPlaying: false }));
      // quickStart plays the first ~15-20s from a small chunk while the full
      // file loads — no use when starting partway in: the chunk wouldn't cover
      // the position, and seeking past its end is exactly what clamps.
      if (src === networkSrc && start === 0 && document.visibilityState !== 'hidden') quickStart(song.id);
    });
    deferUntilPlaying(() => {
      schedulePreload(finalQueue, finalIndex);
      startPrebuffering(finalQueue, finalIndex);
    });

    // Background: if this song is cached, load the blob and swap in only when
    // offline (stream would fail anyway) or before audio has started buffering.
    const { cachedIds } = useOfflineStore.getState();
    if (cachedIds.has(song.id)) {
      getAudioBlob(song.id).then((blob) => {
        if (!blob || usePlayerStore.getState().currentSong?.id !== song.id) return;
        if (navigator.onLine && audio.readyState >= 2) return; // stream already buffering — don't disrupt
        if (pendingDeepSeek) return; // a deep seek's own source swap is already in flight — don't fight it
        if (pendingStartAt) return; // starting partway in: the swap would read back 0:00 before the position is applied
        const blobUrl = URL.createObjectURL(blob);
        const t = audio.currentTime;
        const wasPlaying = !audio.paused;
        audio.src = blobUrl;
        if (t > 0) audio.currentTime = t;
        if (wasPlaying) audio.play().catch(() => {});
      }).catch(() => {});
    }
  },

  pause: () => { pausedByUser = true; audio.pause(); set({ isPlaying: false }); },
  resume: () => {
    // Clears a stale "waiting for radio" flag — otherwise, if the queue had
    // run out and the user just resumes/replays the same (already-ended)
    // song instead of picking something new, a radio-fill download that was
    // silently kicked off in the background when the queue first ran out
    // can finish later and force-jump to that unrelated song, yanking
    // playback away mid-listen. Confirmed reported in production: user
    // rewound to replay the last song in a playlist, then got abruptly
    // switched to a song never in that playlist once the background
    // download completed. See seek() below for the same fix.
    takeOverFromInternetRadio();
    set({ isPlaying: true, waitingForRadio: false }); // optimistic — reverted below if play() rejects
    if (audio.error) audio.load(); // an earlier load failed (offline): try again
    audio.play().catch(() => set({ isPlaying: false }));
  },

  next: () => {
    const { queue, queueIndex, manualQueue, playContext, playContextLabel } = get();

    // Manual queue items always play before the auto-queue (Spotify behaviour)
    if (manualQueue.length > 0) {
      const [nextSong, ...rest] = manualQueue;
      set({ manualQueue: rest });
      // navigating=true — this is just advancing, not starting a new context, so
      // the shuffled auto-queue position/order must be preserved. Without it,
      // playSong's shuffle-on-fresh-start logic reshuffles the ENTIRE auto-queue
      // (including songs already played earlier this session) on every manual
      // queue item, which is how an already-played song can resurface a few
      // tracks later.
      get().playSong(nextSong, queue, queueIndex, playContext, playContextLabel, true);
      return;
    }

    // If the user went back, replay forward in the exact original order via the forward stack.
    if (forwardStack.length > 0) {
      const snap = forwardStack.pop();
      // playSong saves current song to history (goingBack=false) and preserves queue order (navigating=true)
      get().playSong(snap.song, snap.queue, snap.queueIndex, snap.playContext, snap.playContextLabel, true);
      return;
    }

    if (!queue.length) return;
    const idx = queueIndex + 1;
    if (idx >= queue.length) {
      // Queue exhausted — signal radio to resume playback when a new song arrives
      set({ waitingForRadio: true });
      return;
    }
    // If preloader already buffered this song, swap it in directly for instant start
    const nextSong = queue[idx];
    const nextSrc = streamUrl(nextSong.id);
    if (preloader.src === nextSrc && !preloader.error) {
      // This fast path bypasses playSong() entirely, so it needs its own
      // call — see takeOverFromInternetRadio()'s comment.
      takeOverFromInternetRadio();
      cancelPendingDeepSeek(); // starting a different song — don't let a stale seek target leak into it
      cancelPendingStartAt();
      cancelPendingRestoreSeek();
      // Save current song to history (playSong normally does this but is bypassed here)
      if (!goingBack) {
        const cur = get();
        if (cur.currentSong) {
          playHistory.push({ song: cur.currentSong, queue: cur.queue, queueIndex: cur.queueIndex, playContext: cur.playContext, playContextLabel: cur.playContextLabel });
          if (playHistory.length > 50) playHistory.shift();
        }
      }
      if (playTrack.songId) flushPlay(playTrack.songId);
      playTrack = { songId: nextSong.id, accumulated: 0, resumeAt: null };
      set({ currentSong: nextSong, isPlaying: true, currentTime: 0, queueIndex: idx, waitingForRadio: false });
      applyMediaSessionMeta(nextSong);
      // See resolveNextSrc's comment (same reasoning as playSong()'s own use
      // of it) — this is the auto-advance path 'ended' actually calls, so
      // it's the one that matters most for music stopping while locked.
      resolveNextSrc(nextSong, nextSrc, (src) => {
        if (get().currentSong?.id !== nextSong.id) return; // superseded while resolving
        audio.src = src;
        audio.play().catch(() => {});
      });
      deferUntilPlaying(() => {
        schedulePreload(queue, idx);
        startPrebuffering(queue, idx);
      });
    } else {
      get().playSong(queue[idx], queue, idx, playContext, playContextLabel, true);
    }
  },

  prev: () => {
    // The Previous button: restart the song if it's well underway, otherwise go back.
    if (audio.currentTime > 5 || playHistory.length === 0) { audio.currentTime = 0; return; }
    get().previousTrack();
  },

  // Go back to the song played before this one — always. Unlike prev() it never
  // just restarts the current song, which is what a swipe-right on the player
  // needs: the gesture slides a different song in, so quietly restarting this one
  // instead would be wrong. Returns false (and does nothing) when there is no
  // earlier song this session to go back to.
  previousTrack: () => {
    if (playHistory.length === 0) return false;
    const { currentSong, queue, queueIndex, playContext, playContextLabel } = get();
    // Push current position onto the forward stack so Next can redo it exactly.
    forwardStack.push({ song: currentSong, queue, queueIndex, playContext, playContextLabel });
    goingBack = true;
    const snap = playHistory.pop();
    get().playSong(snap.song, snap.queue, snap.queueIndex, snap.playContext, snap.playContextLabel, true);
    goingBack = false;
    return true;
  },

  // Jump to a song that is already in the queue — tapping a row in the Queue
  // screen's "Next from" list. This is advancing within the queue the user is
  // looking at, NOT starting a new play context, so it must go through
  // playSong as `navigating` like next() does: the order shown in the list is
  // the order that plays. It used to be a plain playSong() call, which with
  // shuffle on reshuffled the ENTIRE queue with the tapped song first — the
  // songs the list promised would follow were replaced by a new random order,
  // and everything already played this session went back in the pool. (With
  // radio on it also collapsed the queue to just the tapped song.)
  jumpToQueueIndex: (index) => {
    const { queue, playContext, playContextLabel } = get();
    const song = queue[index];
    if (!song) return;
    // A deliberate jump supersedes any "Next goes forward again" history left
    // over from pressing Previous — same as every other non-navigating play.
    forwardStack.length = 0;
    get().playSong(song, queue, index, playContext, playContextLabel, true);
  },

  shufflePlay: (songs, context = 'single', contextLabel = '') => {
    if (!songs.length) return;
    originalQueue = songs; // natural order, before shuffling — see toggleShuffle
    forwardStack.length = 0; // fresh play context, same as a normal (non-navigating) playSong call
    const shuffled = smartShuffle(songs);
    // Deliberately shuffling this context turns its remembered shuffle on, so
    // the toggle reflects reality and the choice survives the session.
    persistShuffle(contextGroup(context), true);
    // Re-seed radio too: this is a fresh deliberate play, but it reaches
    // playSong with navigating=true (so the already-shuffled queue isn't
    // reshuffled), which would otherwise leave the seed pointing at whatever
    // was played before — anchoring suggestions to a stale song.
    set({ shuffle: true, seedSong: shuffled[0] });
    // navigating=true so playSong treats `shuffled` as already-final and
    // doesn't reshuffle it again on top (it otherwise would, now that
    // shuffle is true — harmless before, but would also stomp the
    // originalQueue this just set with the already-shuffled array instead
    // of the real natural order).
    get().playSong(shuffled[0], shuffled, 0, context, contextLabel, true);
  },

  toggleShuffle: () => {
    const { shuffle, queue, queueIndex, currentSong, playContext } = get();
    const newShuffle = !shuffle;
    // Remembered per context group, so shuffling your library doesn't also
    // shuffle your playlists (and it survives to the next session).
    persistShuffle(contextGroup(playContext), newShuffle);
    if (newShuffle && queue.length > 1 && currentSong) {
      // Leave everything already played (indices 0..queueIndex) exactly where it
      // is and shuffle only the not-yet-played remainder — reshuffling the whole
      // queue would toss songs from earlier this session back into the pool,
      // letting one resurface just a few tracks after it already played.
      originalQueue = queue; // natural order, before shuffling — restored below if shuffle turns back off
      const played = queue.slice(0, queueIndex + 1);
      const upcoming = queue.slice(queueIndex + 1);
      set({ shuffle: true, queue: [...played, ...smartShuffle(upcoming)], queueIndex });
    } else if (!newShuffle && originalQueue && currentSong) {
      // Turning shuffle back OFF — continue forward from the CURRENT song's
      // position in natural order (5th song -> upcoming becomes 6th, 7th,
      // 8th...), not "whatever the shuffle hasn't happened to play yet".
      // That was the previous (still wrong) version of this fix: filtering
      // out only already-played songs incorrectly pulled earlier-in-
      // natural-order songs back into the upcoming queue just because the
      // shuffle hadn't reached them yet, instead of genuinely continuing on.
      const idx = originalQueue.findIndex((s) => s.id === currentSong.id);
      const upcomingNatural = idx >= 0
        ? originalQueue.slice(idx + 1)
        : originalQueue.filter((s) => s.id !== currentSong.id); // fallback: song not found in the remembered natural order
      set({ shuffle: false, queue: [currentSong, ...upcomingNatural], queueIndex: 0 });
      originalQueue = null;
    } else {
      set({ shuffle: newShuffle });
    }
  },

  seek: (time) => {
    const { currentSong } = get();
    // Cancel unconditionally, before the branch below — otherwise a second
    // seek arriving while audio.duration is momentarily unavailable (NaN,
    // right after a source swap, before 'canplay') would skip the branch
    // entirely and leave the FIRST seek's pending listener as the one that
    // ends up firing, applying the wrong (earlier) target position.
    cancelPendingDeepSeek();
    cancelPendingStartAt(); // the user's own seek wins over a pending start position
    // Clears a stale "waiting for radio" flag — see resume() above for why:
    // seeking on the current song (e.g. rewinding to replay it after it
    // ended) means the user is actively taking control back, not waiting
    // for the queue to be auto-filled.
    if (get().waitingForRadio) set({ waitingForRadio: false });
    // Early in playback, audio.src is often a truncated source — the
    // quick-start chunk (~15-20s) or a network stream that hasn't buffered
    // this far yet — so audio.duration only reflects what's actually
    // loaded. Seeking past it silently CLAMPS currentTime to the end of
    // that small range instead of reaching the target, with no error. Worse,
    // the background full-file handoff (quickStart) captures currentTime
    // *at swap time* and reapplies it to the new source — reapplying that
    // clamped value, which looks like the song randomly jumped back /
    // "restarted" right as the source swapped. Confirmed in production.
    if (currentSong && audio.duration && time > audio.duration + 0.5) {
      // Prefer the fully-cached blob if we already have it (instant, no
      // network); otherwise the plain network stream — the backend serves
      // it with Range support, so the browser can jump straight to roughly
      // the right byte offset instead of needing to download everything up
      // to that point first.
      const full = blobCache.has(currentSong.id) ? blobCache.get(currentSong.id) : streamUrl(currentSong.id);
      if (audio.src !== full) {
        const wasPlaying = !audio.paused;
        audio.src = full;
        pendingDeepSeek = () => {
          audio.currentTime = time;
          if (wasPlaying) audio.play().catch(() => {});
          pendingDeepSeek = null;
        };
        audio.addEventListener('canplay', pendingDeepSeek, { once: true });
        set({ currentTime: time });
        return;
      }
    }
    audio.currentTime = time;
    set({ currentTime: time });
  },
  setVolume: (v) => { audio.volume = effectiveVolume(v); persistVolume(v); set({ volume: v }); },

  // ── Manual queue management ──────────────────────────────────────────────
  addToQueue: (song) => set((s) => ({ manualQueue: [...s.manualQueue, song] })),

  removeFromManualQueue: (idx) =>
    set((s) => ({ manualQueue: s.manualQueue.filter((_, i) => i !== idx) })),

  reorderManualQueue: (from, to) =>
    set((s) => {
      const q = [...s.manualQueue];
      const [item] = q.splice(from, 1);
      q.splice(to, 0, item);
      return { manualQueue: q };
    }),

  clearManualQueue: () => set({ manualQueue: [] }),
}));

// Audio event → store sync
audio.addEventListener('timeupdate', () => {
  const t = audio.currentTime;
  usePlayerStore.setState({ currentTime: t });
  if ('mediaSession' in navigator && !isNaN(audio.duration) && audio.duration > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration: audio.duration,
        playbackRate: audio.playbackRate,
        position: t,
      });
    } catch {}
  }
});

audio.addEventListener('durationchange', () => usePlayerStore.setState({ duration: audio.duration || 0 }));
audio.addEventListener('error', () => usePlayerStore.setState({ isPlaying: false }));

audio.addEventListener('play', () => {
  window.dispatchEvent(new Event('quarc-music-started'));
  playTrack.resumeAt = Date.now();
  usePlayerStore.setState({ isPlaying: true });
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  const { currentSong } = usePlayerStore.getState();
  if (currentSong) startNowPlayingHeartbeat(currentSong.id);
  const title = currentSong?.title ?? 'Quarc Music';
  const artist = currentSong?.artist ?? '';
  // Set MediaMetadata once per song after audio is active (iOS ignores it before play).
  // Don't recreate on resumes — rebuilding MediaMetadata resets the lock screen widget.
  // Loudness gain is re-applied on the same "genuinely new song" condition.
  if (currentSong?.id !== lastMetadataSongId) {
    lastMetadataSongId = currentSong?.id ?? null;
    applyMediaSessionMeta(currentSong);
    applyLoudnessGain(currentSong);
  }
  const isNewSong = currentSong?.id !== lastNativeStartSongId;
  if (isNewSong) {
    lastNativeStartSongId = currentSong?.id ?? null;
    nativeService('start', { title, artist });
    if (currentSong?.has_cover && currentSong.id) {
      fetchCoverBase64(currentSong.id).then(coverBase64 => {
        if (!coverBase64) return;
        if (usePlayerStore.getState().currentSong?.id !== currentSong.id) return;
        nativeService('update', { title, artist, isPlaying: true, coverBase64 });
        // Replace URL-based artwork with data URL so iOS system can display it
        // without needing auth cookies (the system fetches artwork out-of-process)
        if ('mediaSession' in navigator && navigator.mediaSession.metadata) {
          navigator.mediaSession.metadata.artwork = [
            { src: `data:image/jpeg;base64,${coverBase64}`, sizes: '512x512', type: 'image/jpeg' }
          ];
        }
      });
    }
  } else {
    nativeService('update', { title, artist, isPlaying: true });
    // For resumes, push cached artwork as data URL if we have it
    if (currentSong?.has_cover && currentSong.id && coverB64Cache.has(currentSong.id)) {
      const b64 = coverB64Cache.get(currentSong.id);
      if ('mediaSession' in navigator && navigator.mediaSession.metadata) {
        navigator.mediaSession.metadata.artwork = [
          { src: `data:image/jpeg;base64,${b64}`, sizes: '512x512', type: 'image/jpeg' }
        ];
      }
    }
  }
});

audio.addEventListener('pause', () => {
  if (playTrack.resumeAt) {
    playTrack.accumulated += (Date.now() - playTrack.resumeAt) / 1000;
    playTrack.resumeAt = null;
  }
  if (pausedByUser) {
    // Intentional pause — update notification to paused state but keep service alive
    pausedByUser = false;
    stopNowPlayingHeartbeat();
    usePlayerStore.setState({ isPlaying: false });
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    const { currentSong } = usePlayerStore.getState();
    nativeService('update', {
      title: currentSong?.title ?? 'Quarc Music',
      artist: currentSong?.artist ?? '',
      isPlaying: false,
    });
  }
  // iOS interruption (phone call, Siri): keep isPlaying=true so visibilitychange resumes
});

audio.addEventListener('ended', () => {
  const sid = playTrack.songId;
  flushPlay(sid);
  playTrack = { songId: null, accumulated: 0, resumeAt: null };
  // Cleared unconditionally; if next() finds something to play, that song's
  // own 'play' event reports it again right away.
  stopNowPlayingHeartbeat();
  usePlayerStore.getState().next();
});

window.addEventListener('beforeunload', stopNowPlayingHeartbeat);

// When the stream stalls while the screen is locked, immediately switch to the
// pre-buffered blob so music keeps playing without waiting for screen unlock.
audio.addEventListener('waiting', () => {
  if (document.visibilityState !== 'hidden') return;
  const { currentSong, currentTime: storeTime } = usePlayerStore.getState();
  if (!currentSong || !blobCache.has(currentSong.id)) return;
  const blobUrl = blobCache.get(currentSong.id);
  if (audio.src === blobUrl) return;
  const t = audio.currentTime || storeTime;
  audio.src = blobUrl;
  audio.addEventListener('canplay', () => {
    if (t > 0) audio.currentTime = t;
    audio.play().catch(() => {});
  }, { once: true });
});

// Stop music when internet radio takes over. Flushes listening time the same
// way 'ended' does below — without this, a song interrupted by radio and
// never returned to that session had its partial listening time silently
// dropped (accumulated locally in playTrack, but nothing ever sent it to
// /api/me/stats/play, which only otherwise happens from the next song
// starting or this song actually ending).
window.addEventListener('quarc-internet-radio-started', () => {
  if (playTrack.songId) flushPlay(playTrack.songId);
  playTrack = { songId: null, accumulated: 0, resumeAt: null };
  pausedByUser = true;
  audio.pause();
  usePlayerStore.setState({ isPlaying: false });
});

// Native lock-screen buttons (Android notification prev/play-pause/next via MusicServicePlugin)
try {
  window?.Capacitor?.Plugins?.MusicService?.addListener?.('mediaControl', (event) => {
    const action = event?.action;
    const state = usePlayerStore.getState();
    if (action === 'play') {
      const { currentSong, currentTime: storeTime } = state;
      takeOverFromInternetRadio();
      usePlayerStore.setState({ isPlaying: true });
      if (currentSong && blobCache.has(currentSong.id)) {
        const blobUrl = blobCache.get(currentSong.id);
        const t = audio.currentTime || storeTime;
        if (audio.src !== blobUrl) {
          audio.src = blobUrl;
          audio.addEventListener('canplay', () => {
            if (t > 0) audio.currentTime = t;
            audio.play().catch(() => usePlayerStore.setState({ isPlaying: false }));
          }, { once: true });
        } else {
          audio.play().catch(() => usePlayerStore.setState({ isPlaying: false }));
        }
      } else {
        audio.play().catch(() => {
          if (currentSong) {
            audio.src = streamUrl(currentSong.id);
            audio.addEventListener('canplay', () => {
              audio.play().catch(() => usePlayerStore.setState({ isPlaying: false }));
            }, { once: true });
          } else {
            usePlayerStore.setState({ isPlaying: false });
          }
        });
      }
    } else if (action === 'pause') {
      pausedByUser = true;
      audio.pause();
    } else if (action === 'next') {
      state.next();
    } else if (action === 'previous') {
      state.prev();
    }
  });
} catch {}

// Lock screen / headphone controls. A function, not a one-time block: internet
// radio (useInternetRadioStore.js) overwrites these same global mediaSession
// handlers every time a station starts, including nulling 'seekto' out
// entirely (radio has no seeking) — nothing previously re-asserted this app's
// own handlers afterward, so once you'd played any station even once, the
// lock screen/headphone buttons stayed bound to radio forever, even back on
// normal library music. Re-called from takeOverFromInternetRadio() below
// every time normal playback actually starts, to reclaim them.
function registerMediaSessionHandlers() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.setActionHandler('play', () => {
    const { currentSong, currentTime: storeTime } = usePlayerStore.getState();
    if (!currentSong) return;
    usePlayerStore.setState({ isPlaying: true });
    audio.play().catch(() => {
      // Direct resume failed — try from blob cache or reload stream.
      // Don't touch audio.src while screen is locked (iOS blocks network then);
      // keep isPlaying=true so visibilitychange resumes on unlock.
      if (document.visibilityState === 'hidden') return;
      const t = audio.currentTime || storeTime;
      const src = blobCache.has(currentSong.id) ? blobCache.get(currentSong.id) : streamUrl(currentSong.id);
      audio.src = src;
      const onCanPlay = () => { clearTimeout(tmo); if (t > 0) audio.currentTime = t; audio.play().catch(() => usePlayerStore.setState({ isPlaying: false })); };
      const tmo = setTimeout(() => { audio.removeEventListener('canplay', onCanPlay); usePlayerStore.setState({ isPlaying: false }); }, 5000);
      audio.addEventListener('canplay', onCanPlay, { once: true });
    });
  });
  navigator.mediaSession.setActionHandler('pause', () => {
    pausedByUser = true;
    audio.pause();
    usePlayerStore.setState({ isPlaying: false });
  });
  navigator.mediaSession.setActionHandler('nexttrack', () => usePlayerStore.getState().next());
  navigator.mediaSession.setActionHandler('previoustrack', () => usePlayerStore.getState().prev());
  navigator.mediaSession.setActionHandler('seekto', (d) => {
    if (d.seekTime !== undefined) {
      audio.currentTime = d.seekTime;
      usePlayerStore.setState({ currentTime: d.seekTime });
    }
  });
}
registerMediaSessionHandlers();

// Internet radio plays through a completely separate <audio> element
// (useInternetRadioStore.js's radioAudio) with no coordination beyond two
// window events, and only one direction of that was ever proactive: starting
// a station dispatches 'quarc-internet-radio-started' BEFORE it starts
// playing, which pauses this audio element synchronously — correct. But
// starting a normal song only dispatched 'quarc-music-started' reactively,
// from this audio element's own native 'play' event, which doesn't fire
// until playback has actually begun (buffering, quick-start's chunk fetch,
// network latency). Internet radio kept streaming the whole time, so the two
// were audibly overlapping for however long that took — confirmed by tracing
// the two stores' only coupling (these window events), not by guessing.
// Called proactively now, from playSong()/next()/resume(), instead of
// waiting for 'play' to react to it after the fact.
function takeOverFromInternetRadio() {
  window.dispatchEvent(new Event('quarc-music-started'));
  registerMediaSessionHandlers();
}

// Sync state on unlock: if the store says playing but audio is paused after
// the screen was locked, resume from blob (no network) if available, else reload stream.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  const { isPlaying, currentSong, currentTime: storeTime } = usePlayerStore.getState();
  if (isPlaying && audio.paused) {
    const t = audio.currentTime || storeTime;
    // Blob is in memory — resume without needing Tailscale to reconnect
    if (currentSong && blobCache.has(currentSong.id)) {
      const blobUrl = blobCache.get(currentSong.id);
      if (audio.src !== blobUrl) {
        audio.src = blobUrl;
        audio.addEventListener('canplay', () => {
          if (t > 0) audio.currentTime = t;
          audio.play().catch(() => {
            usePlayerStore.setState({ isPlaying: false });
            if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
          });
        }, { once: true });
      } else {
        audio.play().catch(() => {
          usePlayerStore.setState({ isPlaying: false });
          if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
        });
      }
      return;
    }
    if (audio.readyState < 2 && currentSong) {
      audio.src = streamUrl(currentSong.id);
      audio.addEventListener('canplay', () => {
        if (t > 0) audio.currentTime = t;
        audio.play().catch(() => {
          usePlayerStore.setState({ isPlaying: false });
          if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
        });
      }, { once: true });
    } else {
      audio.play().catch(() => {
        usePlayerStore.setState({ isPlaying: false });
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
      });
    }
  }
});

// ── Persist / restore last-played song ───────────────────────────────────────

function saveState() {
  const { currentSong, currentTime, queue, queueIndex, playContext, playContextLabel, manualQueue } =
    usePlayerStore.getState();
  if (!currentSong) return;
  try {
    // Keep up to 500 songs from current position to stay within storage limits
    const savedQueue = queue.length <= 500 ? queue : queue.slice(queueIndex, queueIndex + 500);
    const savedIndex = queue.length <= 500 ? queueIndex : 0;
    localStorage.setItem('quarc_player_state', JSON.stringify({
      song: currentSong,
      time: Math.floor(currentTime),
      queue: savedQueue,
      queueIndex: savedIndex,
      // shuffle intentionally not saved here — it's remembered per context
      // group in playbackPrefs, which outlives any single queue snapshot.
      playContext,
      playContextLabel: playContextLabel || '',
      manualQueue: manualQueue.slice(0, 20), // cap at 20 manual items
    }));
  } catch {}
}

// Save on song change immediately; throttle time saves to every 5 s
let saveTimer = null;
let lastSavedTime = 0;
usePlayerStore.subscribe((state, prev) => {
  if (state.currentSong?.id !== prev.currentSong?.id) { saveState(); return; }
  if (Math.abs(state.currentTime - lastSavedTime) >= 5) {
    lastSavedTime = state.currentTime;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveState, 500);
  }
});

// Restore on page load — show last song in bar, don't auto-play
try {
  const saved = JSON.parse(localStorage.getItem('quarc_player_state') || 'null');
  if (saved?.song) {
    restoredFromStorage = true;
    usePlayerStore.setState({
      currentSong: saved.song,
      queue: saved.queue?.length ? saved.queue : [saved.song],
      queueIndex: saved.queueIndex ?? 0,
      shuffle: getShuffle(contextGroup(saved.playContext || 'single')),
      playContext: saved.playContext || 'single',
      playContextLabel: saved.playContextLabel || '',
      manualQueue: saved.manualQueue || [],
      currentTime: saved.time || 0,
      isPlaying: false,
    });
    audio.src = streamUrl(saved.song.id);
    if (saved.time > 0) {
      // Kept in pendingRestoreSeek so playing anything explicitly can cancel
      // it — see cancelPendingRestoreSeek above for why that matters.
      pendingRestoreSeek = () => {
        audio.currentTime = saved.time;
        cancelPendingRestoreSeek();
      };
      audio.addEventListener('loadedmetadata', pendingRestoreSeek);
    }
    applyMediaSessionMeta(saved.song);
  }
} catch {}

// ── First-tap unlock (iOS) ───────────────────────────────────────────────────
// iOS lets audio start only from a tap, until a tap has "unlocked" the element.
// load() during any tap does that without playing anything, so a paired watch
// (lib/remoteControl.js) can start music even if no song was started on the
// phone since the app was opened.
if (isIOS) {
  const unlock = () => {
    // A touch that only scrolled doesn't count as a tap.
    if (navigator.userActivation && !navigator.userActivation.isActive) return;
    document.removeEventListener('touchend', unlock, true);
    document.removeEventListener('click', unlock, true);
    if (!audio.paused) return; // already playing, so already unlocked
    const at = audio.currentTime;
    audio.load();
    if (at > 0) {
      // load() goes back to 0:00. Put the position back the same way the
      // restore above does, so that playing something else cancels it.
      cancelPendingRestoreSeek();
      pendingRestoreSeek = () => {
        audio.currentTime = at;
        cancelPendingRestoreSeek();
      };
      audio.addEventListener('loadedmetadata', pendingRestoreSeek);
    }
  };
  document.addEventListener('touchend', unlock, true);
  document.addEventListener('click', unlock, true);
}

export { schedulePreload, startPrebuffering, forgetSongAudio };
export default usePlayerStore;
