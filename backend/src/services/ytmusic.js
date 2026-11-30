// YouTube Music's own "radio" queue — the endless mix its player builds when
// you start a song. This is Google's recommender, trained on vastly more
// listening data than Last.fm's scrobble base, and its coverage of non-Anglo
// catalogues is in a different league: for "Elbet Birgün Buluşacağız" (Zeki
// Müren), where track.getSimilar returns literally nothing, this returns
// Nilüfer, Emel Sayın, Müzeyyen Senar, Ferdi Özbeğen — the actual Turkish
// sanat müziği canon. See routes/radio.js, which falls back to Last.fm when
// this comes up empty.
//
// It talks to InnerTube, the private API music.youtube.com's own web player
// uses. No API key, no OAuth, no account: the client identifies itself purely
// through the context block below. Being private, it can change without
// notice — which is why Last.fm is kept underneath rather than deleted, and
// why every parse here is defensive rather than assuming a shape.
//
// Routed through the VPN, same as downloads.
//
// This originally ran direct, reasoning that a metadata lookup needs no
// protection and that the server's own IP was the safer, less bot-flagged
// exit. That was wrong in the way that mattered: the IP is a shared resource
// across every feature, and when YouTube 403s it, everything using it dies at
// once with nothing to fall back on. The backfill script proved it — a few
// hundred rapid lookups got the server blocked, which took live radio down
// with it for hours.
//
// A VPN exit is the opposite: expendable and replaceable. If it gets blocked,
// autoheal rotates VPN_COUNTRY and we're on a fresh one, whereas the server's
// own address just has to sit out the cooldown. Bulk work in particular
// should never be spending the address the whole app depends on.
//
// YTMUSIC_DIRECT=1 goes back to direct — worth trying if the VPN exit itself
// is refused, since the two paths fail independently.
const { matchTitle, primaryArtist, normalizeWords, wordOverlap } = require('./textClean');

const BASE = 'https://music.youtube.com/youtubei/v1';

// Client version is what InnerTube checks; it's the web player's own build
// string. It doesn't need to be current to the day, but a wildly stale one
// can start getting rejected — if this file ever stops returning results,
// this is the first thing to bump.
const CLIENT = {
  clientName: 'WEB_REMIX',
  clientVersion: '1.20240101.01.00',
  hl: 'en',
  gl: 'US',
};

const HEADERS = {
  'Content-Type': 'application/json',
  Referer: 'https://music.youtube.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'X-Goog-Api-Format-Version': '1',
  'X-YouTube-Client-Name': '67', // WEB_REMIX
  'X-YouTube-Client-Version': CLIENT.clientVersion,
};

// Radio is filling a queue in the background — it must never be the thing
// that makes a request hang. Better to give up and let Last.fm answer.
const TIMEOUT_MS = 10000;

// Restricts search to actual songs, excluding albums, artists, playlists and
// user-uploaded videos. Opaque protobuf, taken as-is; it is sent in this
// percent-encoded form (which is what the web client itself sends).
const SONGS_FILTER = 'EgWKAQIIAWoKEAoQAxAEEAkQBQ%3D%3D';

// Node's global fetch has no proxy support, so a proxied request needs
// undici's ProxyAgent — and its own fetch alongside it, so the dispatcher and
// the client come from the same undici rather than the copy bundled inside
// Node. Falls back to a direct fetch if undici is somehow unavailable: losing
// the proxy is bad, but failing to start the backend is worse.
const PROXY = process.env.YTMUSIC_DIRECT === '1'
  ? ''
  : (process.env.YTMUSIC_PROXY || process.env.YTDLP_PROXY || '');

let httpFetch = (url, opts) => fetch(url, opts);
if (PROXY) {
  try {
    const { fetch: undiciFetch, ProxyAgent } = require('undici');
    const agent = new ProxyAgent(PROXY);
    httpFetch = (url, opts) => undiciFetch(url, { ...opts, dispatcher: agent });
    console.log(`[ytmusic] suggestions routed through ${PROXY}`);
  } catch (err) {
    console.warn(`[ytmusic] undici unavailable (${err.message}) — falling back to a DIRECT connection, which risks the server's own IP being blocked`);
  }
}

async function innertube(endpoint, body) {
  const res = await httpFetch(`${BASE}/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ context: { client: CLIENT }, ...body }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`InnerTube ${endpoint} ${res.status}`);
  return res.json();
}

// InnerTube responses are deeply nested renderer trees whose exact shape
// varies by result type and changes over time. Walking for the renderer we
// want is far more durable than indexing a fixed path.
function collect(node, key, out = []) {
  if (Array.isArray(node)) {
    for (const v of node) collect(v, key, out);
  } else if (node && typeof node === 'object') {
    if (node[key]) out.push(node[key]);
    for (const v of Object.values(node)) collect(v, key, out);
  }
  return out;
}

function runsText(container) {
  return (container?.runs || []).map((r) => r.text).join('');
}

// The byline is "Artist • Album • 3:45" flattened into runs; the first entry
// is the artist. Separator runs are literal " • " strings.
function bylineArtist(renderer) {
  const byline = renderer.longBylineText || renderer.shortBylineText;
  const parts = (byline?.runs || [])
    .map((r) => r.text)
    .filter((t) => t && t.trim() && t.trim() !== '•');
  return parts[0] || null;
}

// A search hit has to actually be the song we asked for. YouTube Music never
// returns "no results" — ask it for gibberish and it will hand back ocean-wave
// recordings with total confidence, and a radio built on that seed is 49
// unrelated tracks that look perfectly valid on the way out. Anything below
// the bar is treated as "not found" so the caller falls back to Last.fm
// instead of streaming nonsense.
const MIN_MATCH = 0.5;
// Good enough to stop looking. Below this it's worth spending another request
// to see if a wider search finds something better.
const STRONG_MATCH = 0.85;
const MIN_TITLE_MATCH = 0.5; // the title alone must be plausible — a shared
                             // artist can't carry an unrelated song

function matchScore(wantArtist, wantTitle, gotArtist, gotTitle) {
  const titleScore = wordOverlap(normalizeWords(wantTitle), normalizeWords(gotTitle));
  if (titleScore < MIN_TITLE_MATCH) return 0;
  const artistScore = wordOverlap(normalizeWords(wantArtist), normalizeWords(gotArtist));
  // The artist agreeing is the single strongest evidence that a candidate is
  // the same recording, so it carries real weight — titles alone are far too
  // easy to share. "La Nave Va" by Aleandro Baldi matches our Alessandro
  // Safina track's title perfectly and is a completely different song, while
  // Agar Agar's "I'm That Guy" is unmistakably our "I Am That Guy" despite
  // the contraction costing it a word.
  //
  // It can't dominate outright, though: our artist field is the one most
  // often wrong on a downloaded file (a channel name, every credited writer),
  // and the title still has to hold up on its own.
  return titleScore * 0.6 + artistScore * 0.4;
}

// Search results and radio-queue entries describe themselves differently:
// a queue entry carries longBylineText, while a search result has none at all
// and puts "Artist • Album • 3:45" in its second flex column. Reading only the
// byline meant every search result looked like it had no artist, so the artist
// contributed nothing to picking a seed — a song titled "Olsun" matched any
// other "Olsun" equally well, whoever recorded it, and the radio was built on
// whichever happened to rank first.
function flexText(item, i) {
  return runsText(item.flexColumns?.[i]?.musicResponsiveListItemFlexColumnRenderer?.text);
}

function itemTitle(item) {
  return flexText(item, 0);
}

function itemArtist(item) {
  const byline = bylineArtist(item);
  if (byline) return byline;
  return (flexText(item, 1).split('•')[0] || '').trim() || null;
}

// Find the videoId for a song we only know by name, with the confidence of
// the match. Callers pick their own bar: radio accepts MIN_MATCH because a
// mediocre seed for one queue is recoverable, while the backfill demands more
// before writing an id to the song permanently.
async function searchBest(artist, title, { songsOnly = true } = {}) {
  // Match on the harsher normalization: upload noise ("(Visualiser)", a
  // bracketed album name, a trailing feature credit) is absent from YouTube
  // Music's titles, and every word of it that survives counts against the
  // score. A comma-joined writer credit does the same to the artist.
  const wantTitle = matchTitle(title);
  const wantArtist = primaryArtist(artist);
  if (!wantTitle) return null;
  const query = wantArtist ? `${wantArtist} ${wantTitle}` : wantTitle;

  const data = await innertube('search', songsOnly ? { query, params: SONGS_FILTER } : { query });

  let best = null;
  for (const item of collect(data, 'musicResponsiveListItemRenderer').slice(0, 5)) {
    const [id] = collect(item, 'videoId');
    if (!id) continue;
    const gotTitle = itemTitle(item);
    const gotArtist = itemArtist(item);
    const score = matchScore(wantArtist, wantTitle, gotArtist, gotTitle);
    if (!best || score > best.score) best = { id, score, title: gotTitle, artist: gotArtist };
  }
  return best && best.score > 0 ? best : null;
}

async function resolveVideoId(artist, title) {
  let best = await searchBest(artist, title);
  if (best && best.score >= STRONG_MATCH) return best;

  // The songs filter only covers YouTube Music's official catalogue. Plenty of
  // what's in this library — live sets, indie uploads, classical performances
  // — exists on YouTube purely as a video, and for those the filtered search
  // can't return the right track at all: it returns some other artist's song
  // of the same name, which looks like a match and isn't. Widening the search
  // is the only way to reach them.
  const unfiltered = await searchBest(artist, title, { songsOnly: false });
  if (unfiltered && (!best || unfiltered.score > best.score)) best = unfiltered;
  if (best && best.score >= STRONG_MATCH) return best;

  // Some files have the two fields the wrong way round — yt-dlp's
  // "Artist - Title" parse misreads video titles that don't follow it, giving
  // rows like artist="16 Departure (Home)", title="Max Richter". Nothing can
  // match those as-is, so when the straight reading fails, try them swapped
  // and keep whichever the catalogue actually recognises.
  if (artist && title) {
    const swapped = await searchBest(title, artist);
    if (swapped && (!best || swapped.score > best.score)) best = swapped;
    if (best && best.score >= STRONG_MATCH) return best;
  }

  // The artist field is often just the uploading channel ("AisaNela",
  // "Akademia Filmu i Telewizji"), with the real credit sitting inside the
  // title: "Yann Tiersen ~ Slippery Stones", "Gabriel Fauré – Pavane, Op. 50".
  // Reading the title's own leading segment as the artist recovers those.
  const split = (title || '').match(/^\s*(.+?)\s+[~–—-]\s+(.+)$/);
  if (split) {
    const fromTitle = await searchBest(split[1], split[2]);
    if (fromTitle && (!best || fromTitle.score > best.score)) best = fromTitle;
  }
  return best;
}

// Radio needs a seed video, and our library songs carry tags, not YouTube ids.
async function findVideoId(artist, title) {
  const best = await resolveVideoId(artist, title);
  return best && best.score >= MIN_MATCH ? best.id : null;
}

// The radio queue for a seed video. RDAMVM<id> is YouTube Music's own naming
// for "radio based on this track".
async function radioQueue(videoId) {
  const data = await innertube('next', {
    videoId,
    playlistId: `RDAMVM${videoId}`,
    isAudioOnly: true,
  });

  const tracks = [];
  for (const r of collect(data, 'playlistPanelVideoRenderer')) {
    const title = runsText(r.title);
    const artist = bylineArtist(r);
    if (!r.videoId || !title) continue;
    tracks.push({ videoId: r.videoId, title, artist });
  }
  return tracks;
}

// Suggestions similar to one song. Returns [] rather than throwing so the
// caller can simply fall through to Last.fm.
//
// videoId, when the caller already has one, skips the search hop entirely —
// and every track returned carries its own, so downloading a suggestion never
// has to guess which YouTube upload was meant. That removes the whole class
// of artist/title matching problems from the download path.
// Why the last relatedTracks() call came back empty. Without this, "YouTube is
// refusing this IP" and "we couldn't identify this song" are the same empty
// array, and the first one — which takes radio down for everyone until it
// lifts — is invisible in the logs.
let lastFailure = null;
function lastFailureReason() { return lastFailure; }

async function relatedTracks(artist, title, videoId = null) {
  lastFailure = null;
  try {
    const seed = videoId || (await findVideoId(artist, title));
    if (!seed) return [];
    const tracks = await radioQueue(seed);
    // The queue always opens with the seed itself.
    return tracks.filter((t) => t.videoId !== seed);
  } catch (err) {
    lastFailure = err.message || String(err);
    return [];
  }
}

module.exports = { relatedTracks, findVideoId, resolveVideoId, searchBest, radioQueue, lastFailureReason, MIN_MATCH, STRONG_MATCH };
