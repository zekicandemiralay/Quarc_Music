const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const youtubeAccess = require('./youtubeAccess');
const { v4: uuidv4 } = require('uuid');

const PROXY_ARGS = process.env.YTDLP_PROXY ? ['--proxy', process.env.YTDLP_PROXY] : [];
const RATE_ARGS = process.env.YTDLP_RATE_LIMIT ? ['--limit-rate', process.env.YTDLP_RATE_LIMIT] : [];
const JS_ARGS = ['--js-runtimes', 'node'];
const FRAG_ARGS = ['--concurrent-fragments', process.env.YTDLP_CONCURRENT_FRAGMENTS || '4'];
// Makes yt-dlp itself give up on a stalled connection instead of blocking
// forever — a dead VPN tunnel (proxy port still open, but no traffic actually
// gets through) doesn't error, it just hangs. This is belt-and-suspenders
// with the stall-kill watchdog below, which catches it regardless even if
// yt-dlp's own socket-timeout doesn't apply to the stage that's stuck.
const SOCKET_TIMEOUT_ARGS = ['--socket-timeout', '30'];

// Points yt-dlp at the bgutil-ytdlp-pot-provider sidecar so it can fetch the
// proof-of-origin token YouTube now requires — without it, requests from a
// flagged IP (routine for shared/commercial VPN exits) get "Sign in to
// confirm you're not a bot" instead of video data.
const POT_ARGS = process.env.YTDLP_POT_PROVIDER_URL
  ? ['--extractor-args', `youtubepot-bgutilhttp:base_url=${process.env.YTDLP_POT_PROVIDER_URL}`]
  : [];

// Kept at max quality (VBR 0, ~250-280kbps) per user preference — see
// playerStore.js's quick-start chunk logic for how playback-start latency is
// addressed instead, without trading off audio quality.
const AUDIO_QUALITY_ARGS = ['--audio-quality', '0'];

// Embedded cover art sits in the MP3's ID3v2 header, which downloaders (and this
// app's <audio> element) must fetch in full before reaching any playable audio
// frame. yt-dlp's default embed pulls YouTube's full-res thumbnail and converts
// it to lossless PNG — measured at 525 KB per file. Resizing to 300px and using
// JPEG instead cuts that to ~18 KB (~97% smaller) with no visible quality loss
// for an in-app album art thumbnail.
const THUMB_ARGS = ['--convert-thumbnails', 'jpg', '--postprocessor-args', 'ThumbnailsConvertor:-vf scale=300:-1'];

// yt-dlp prints non-fatal WARNINGs (e.g. the JS-runtime notice) before the actual
// fatal ERROR line, which comes last. Slicing from the start of stderr surfaces the
// warning noise instead of the real reason a download failed, so pull out the last
// "ERROR:" line if one exists and fall back to the tail of the output otherwise.
function summarizeError(errorOut) {
  const lines = errorOut.split('\n').map((l) => l.trim()).filter(Boolean);
  const errorLines = lines.filter((l) => l.startsWith('ERROR:'));
  if (errorLines.length) return errorLines[errorLines.length - 1].slice(0, 300);
  return errorOut.slice(-300);
}

// Search used to run direct, off the VPN: it's light (no extraction, no
// bandwidth), it doesn't need the VPN's protection, and skipping the tunnel
// kept the latency down on the thing that most needs to feel fast. That
// reasoning assumed the server's own IP could still reach YouTube.
//
// It can't. YouTube now refuses yt-dlp's search from this IP outright while
// downloads through the VPN keep working — check.sh caught it as "YouTube
// search failed" with every download test passing beside it, which meant
// nobody could add new music even though the app looked healthy. The
// latency argument was also written against a free VPN tier that no longer
// applies.
//
// Set YTDLP_SEARCH_DIRECT=1 to go back to a direct search — worth trying if
// the VPN exit itself ever gets blocklisted for search, since then the two
// paths fail independently and you want whichever still works.
const SEARCH_PROXY_ARGS = process.env.YTDLP_SEARCH_DIRECT === '1' ? [] : PROXY_ARGS;

function searchYoutube(query, limit = 10) {
  return new Promise((resolve, reject) => {
    const proc = spawn('yt-dlp', [
      `ytsearch${limit}:${query}`,
      '--dump-json',
      '--flat-playlist',
      '--no-warnings',
      '--socket-timeout', '10',
      ...SEARCH_PROXY_ARGS,
      ...JS_ARGS,
      ...POT_ARGS,
    ]);

    const results = [];
    let buffer = '';
    let errorOut = '';
    let settled = false;

    function finish(fn) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    }

    // Kill yt-dlp if it stalls (rate-limited, VPN reconnecting, etc.). A normal
    // search resolves in a few seconds — 45s just meant the UI sat spinning
    // silently for way too long before ever finding out something was wrong.
    // Return partial results if any arrived; otherwise reject so the UI shows an error.
    const timer = setTimeout(() => {
      proc.kill();
      finish(() => results.length > 0 ? resolve(results) : reject(new Error('Search timed out — yt-dlp took too long')));
    }, 18000);

    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const d = JSON.parse(line);
          results.push({
            id: d.id,
            title: d.title,
            thumbnail: d.thumbnail || `https://i.ytimg.com/vi/${d.id}/hqdefault.jpg`,
            duration: d.duration || null,
            channel: d.channel || d.uploader || null,
            viewCount: d.view_count || null,
          });
        } catch {}
      }
    });

    proc.stderr.on('data', (c) => { errorOut += c.toString(); });

    proc.on('close', (code) => {
      finish(() => {
        if (code !== 0 && results.length === 0) {
          reject(new Error(`yt-dlp search failed: ${summarizeError(errorOut)}`));
        } else {
          resolve(results);
        }
      });
    });

    proc.on('error', (err) => finish(() => reject(err)));
  });
}

// How long downloadAudio/downloadBySearch tolerate complete silence from the
// yt-dlp process (no stdout, no stderr) before concluding it's stalled and
// killing it. Confirmed in production: a gluetun tunnel that dies AFTER the
// proxy port is already accepting connections doesn't make yt-dlp error out —
// it just hangs indefinitely with zero output, leaving the job stuck at 0%
// forever and the process itself running as an orphan (the old code's outer
// Promise.race timeout gave up on the *promise* but never killed the actual
// child process). Reset on every chunk of output, so a real download that's
// just slow (large file, throttled connection) is never penalized — only
// true silence trips this.
const STALL_MS = 45_000;

// A hard wall-clock ceiling, independent of activity. The stall timer above
// only catches silence — a download that's genuinely progressing (an
// accidentally-queued day-long video, say) resets it forever and never
// trips it. This fires regardless, after HARD_TIMEOUT_MS no matter how
// busy the process looks.
const HARD_TIMEOUT_MS = 5 * 60 * 1000;

// Every download writes into its own disposable folder under outputDir,
// never directly into the library, and only gets moved to its real
// location once yt-dlp (and ffmpeg's audio extraction, thumbnail embed,
// etc.) has fully finished. That's what makes "stop this and delete
// whatever it already wrote" exact and complete: one recursive removal of
// the temp folder, regardless of which stage — fragment download, muxing,
// extraction — was in progress at the moment, with no need to guess at
// yt-dlp/ffmpeg's partial-file naming (.part, .ytdl, a pre-extraction
// intermediate format, etc.). A subfolder of outputDir rather than the
// system temp dir, so the final move is an instant same-volume rename, not
// a cross-filesystem copy.
//
// signal (optional AbortSignal) is what makes a user-initiated cancel
// actually stop THIS download instead of merely telling the import loop not
// to start the next one — previously the only way out of a long download was
// to wait for it to finish, time out, or for the whole server to restart,
// and even a timeout only abandoned the js-side Promise while the real
// yt-dlp process kept running untracked, writing to disk indefinitely.
// One attempt, one way of asking (wayArgs — see downloadAudio below).
function downloadOnce(videoId, outputDir, onProgress, signal, wayArgs = []) {
  return new Promise((resolve, reject) => {
    const tmpDir = path.join(outputDir, '.importing', uuidv4());
    fs.mkdirSync(tmpDir, { recursive: true });

    const proc = spawn('yt-dlp', [
      ...wayArgs,
      `https://www.youtube.com/watch?v=${videoId}`,
      '-x',
      '--audio-format', 'mp3',
      ...AUDIO_QUALITY_ARGS,
      '--embed-metadata',
      '--embed-thumbnail',
      ...THUMB_ARGS,
      '--parse-metadata', 'title:%(artist)s - %(title)s',
      '--newline',
      '-o', `${tmpDir}/%(uploader)s/%(title)s.%(ext)s`,
      '--no-playlist',
      ...PROXY_ARGS,
      ...RATE_ARGS,
      ...JS_ARGS,
      ...POT_ARGS,
      ...FRAG_ARGS,
      ...SOCKET_TIMEOUT_ARGS,
    ]);

    let lastFile = '';
    let errorOut = '';
    let settled = false;

    function cleanupTemp() {
      fs.rm(tmpDir, { recursive: true, force: true }, () => {});
    }

    function finish(fn) {
      if (settled) return;
      settled = true;
      clearTimeout(stallTimer);
      clearTimeout(hardTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn();
    }

    function killAndReject(err) {
      finish(() => {
        proc.kill('SIGKILL');
        cleanupTemp();
        reject(err);
      });
    }

    function onStall() {
      killAndReject(new Error(`Download stalled — no response for ${STALL_MS / 1000}s (VPN/proxy likely down)`));
    }
    let stallTimer = setTimeout(onStall, STALL_MS);
    // Silence past 100% isn't a dead connection — it's ffmpeg quietly
    // transcoding/embedding, which produces no stdout for long stretches on
    // a long file. Stop treating silence as a stall once that phase starts;
    // the hard timer below still protects against a truly hung process.
    let postProcessing = false;
    const bumpStallTimer = () => {
      if (postProcessing) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(onStall, STALL_MS);
    };
    const enterPostProcessing = () => {
      if (postProcessing) return;
      postProcessing = true;
      clearTimeout(stallTimer);
    };

    let hardTimer = setTimeout(() => {
      killAndReject(new Error(`Download exceeded the ${HARD_TIMEOUT_MS / 60000}-minute limit`));
    }, HARD_TIMEOUT_MS);

    function onAbort() {
      const err = new Error('Cancelled');
      err.cancelled = true;
      killAndReject(err);
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort);
    }

    proc.stdout.on('data', (chunk) => {
      bumpStallTimer();
      for (const line of chunk.toString().split('\n')) {
        const pct = line.match(/\[download\]\s+([\d.]+)%/);
        if (pct) {
          onProgress(parseFloat(pct[1]));
          if (parseFloat(pct[1]) >= 100) enterPostProcessing();
        }

        const dest = line.match(/\[(?:ExtractAudio|download|Merger)\] Destination: (.+)/);
        if (dest) lastFile = dest[1].trim();
        // Only ExtractAudio/Merger mark the post-download phase — a plain
        // "[download] Destination:" line fires at the START of the
        // download itself, so treating it as post-processing would disable
        // the stall watchdog before any data has even flowed.
        if (dest && /^\[(?:ExtractAudio|Merger)\]/.test(line)) enterPostProcessing();

        const moved = line.match(/\[MoveFiles\] Moving file "(.+)" to "(.+)"/);
        if (moved) lastFile = moved[2].trim();

        const already = line.match(/\[download\] (.+) has already been downloaded/);
        if (already) { lastFile = already[1].trim().replace(/\.\w+$/, '.mp3'); onProgress(100); enterPostProcessing(); }
      }
    });

    proc.stderr.on('data', (c) => { bumpStallTimer(); errorOut += c.toString(); });

    proc.on('close', (code) => {
      finish(() => {
        if (code !== 0) {
          cleanupTemp();
          return reject(new Error(`Download failed: ${summarizeError(errorOut)}`));
        }
        if (!lastFile) {
          cleanupTemp();
          return reject(new Error('Download finished with no output file'));
        }
        // Move out of the temp folder into the real library location, THEN
        // clean up whatever's left behind (stray thumbnail temp files etc.)
        // — only ever this one rename, never a partial file, lands in
        // outputDir.
        try {
          const finalPath = path.join(outputDir, path.relative(tmpDir, lastFile));
          fs.mkdirSync(path.dirname(finalPath), { recursive: true });
          fs.renameSync(lastFile, finalPath);
          cleanupTemp();
          resolve(finalPath);
        } catch (err) {
          cleanupTemp();
          reject(err);
        }
      });
    });

    proc.on('error', (err) => finish(() => { cleanupTemp(); reject(err); }));
  });
}

// ── Ways of asking YouTube for a video ──────────────────────────────────────
// Tried in order when YouTube answers with the bot check or its rate limit
// (isYoutubeBlock below), each a fallback for the one before:
//  1. 'default' — yt-dlp's own choice of YouTube clients, which "do not
//     currently require a PO Token" (yt-dlp wiki).
//  2. 'mweb' — the mobile-web client WITH a PO token from the bgutil sidecar:
//     what yt-dlp's PO-Token guide recommends "if you are having issues with
//     the default clients". (With only the default clients, the sidecar is
//     barely used at all.)
//  3. 'account' — a logged-in account's cookies, if a cookie file is present
//     (YTDLP_COOKIES_FILE, see .env.example — use a throwaway account: yt-dlp's
//     wiki warns an account used this way can be banned). A separate, higher
//     limit (~2000 videos/hour vs ~300), and the literal answer to "Sign in
//     to confirm …". YTDLP_COOKIES_MODE: 'fallback' (default) = only after the
//     two above were refused; 'always' = first, for everything; 'off' = never.
// Whichever way last worked goes first for the next 15 minutes, so a block
// doesn't cost an extra refused request on every single download; after that
// the normal order is tried again.
const COOKIES_FILE = () => process.env.YTDLP_COOKIES_FILE || '/app/cookies/youtube-cookies.txt';
function cookiesMode() {
  const m = String(process.env.YTDLP_COOKIES_MODE || 'fallback').toLowerCase();
  return ['off', 'fallback', 'always'].includes(m) ? m : 'fallback';
}
let warnedBadCookies = false;
function cookieFileStatus() {
  const file = COOKIES_FILE();
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, 64, 0);
    fs.closeSync(fd);
    // yt-dlp's FAQ: the first line "must be either `# HTTP Cookie File` or `# Netscape HTTP Cookie File`".
    const valid = /^# (Netscape )?HTTP Cookie File/.test(buf.slice(0, n).toString('utf8').replace(/^\uFEFF/, ''));
    if (!valid && !warnedBadCookies) {
      warnedBadCookies = true;
      console.warn(`[yt] ${file} is not a Netscape cookie file (first line must be "# Netscape HTTP Cookie File") — not using it`);
    }
    return { present: true, valid, modified: st.mtime.toISOString(), file };
  } catch {
    return { present: false, valid: false, modified: null, file };
  }
}
const accountUsable = () => cookiesMode() !== 'off' && cookieFileStatus().valid;
const usingAccountForEverything = () => cookiesMode() === 'always' && accountUsable();

const WAYS = {
  default: () => ({ args: [] }),
  mweb: () => ({ args: ['--extractor-args', 'youtube:player_client=mweb'] }),
  // A private copy per run: yt-dlp writes cookies back into the file it was
  // given, and several downloads at once would overwrite each other's — the
  // original stays exactly as exported (mounted read-only).
  account: () => {
    const tmp = path.join(os.tmpdir(), `yt-cookies-${uuidv4()}.txt`);
    fs.copyFileSync(COOKIES_FILE(), tmp);
    return { args: ['--cookies', tmp], cleanup: () => fs.rm(tmp, { force: true }, () => {}) };
  },
};
const PREFER_MS = 15 * 60 * 1000;
let preferred = null; // { way, until }
function prefer(way) { preferred = { way, until: Date.now() + PREFER_MS }; }
function waysToTry() {
  const account = accountUsable();
  let guest = ['default', 'mweb'];
  const p = preferred && preferred.until > Date.now() ? preferred.way : null;
  if (p && guest.includes(p)) guest = [p, ...guest.filter((w) => w !== p)];
  if (!account) return guest;
  if (cookiesMode() === 'always') return ['account', ...guest];
  return p === 'account' ? ['account', ...guest] : [...guest, 'account'];
}

// Downloads one video's audio, trying each way in turn while YouTube refuses
// with the bot check / rate limit; any other failure is thrown at once.
// bulk: true for imports — paced so they stay under YouTube's limit (see
// services/youtubeAccess.js); a download someone is waiting for isn't.
async function downloadAudio(videoId, outputDir, onProgress, signal, { bulk = false } = {}) {
  await youtubeAccess.pace('download', { bulk, signal, usingAccount: usingAccountForEverything() });
  let lastErr;
  for (const way of waysToTry()) {
    let w;
    try {
      w = WAYS[way]();
    } catch (err) {
      lastErr = err; // e.g. the cookie file disappeared
      continue;
    }
    try {
      const file = await downloadOnce(videoId, outputDir, onProgress, signal, w.args);
      youtubeAccess.record({ ok: true, way });
      prefer(way);
      return file;
    } catch (err) {
      lastErr = err;
      if (err.cancelled || !isYoutubeBlock(err)) throw err;
      youtubeAccess.record({ ok: false, way, blocked: true });
      console.log(`[yt] ${videoId}: YouTube refused the "${way}" way — trying the next one`);
    } finally {
      w.cleanup?.();
    }
  }
  throw lastErr;
}

function downloadBySearch(query, outputDir, onProgress) {
  return new Promise((resolve, reject) => {
    const proc = spawn('yt-dlp', [
      `ytsearch1:${query}`,
      '-x',
      '--audio-format', 'mp3',
      ...AUDIO_QUALITY_ARGS,
      '--embed-metadata',
      '--embed-thumbnail',
      ...THUMB_ARGS,
      '--parse-metadata', 'title:%(artist)s - %(title)s',
      '--newline',
      '-o', `${outputDir}/%(uploader)s/%(title)s.%(ext)s`,
      '--no-playlist',
      ...PROXY_ARGS,
      ...RATE_ARGS,
      ...JS_ARGS,
      ...POT_ARGS,
      ...FRAG_ARGS,
      ...SOCKET_TIMEOUT_ARGS,
    ]);

    let lastFile = '';
    let errorOut = '';
    let settled = false;

    function finish(fn) {
      if (settled) return;
      settled = true;
      clearTimeout(stallTimer);
      fn();
    }

    function onStall() {
      finish(() => {
        proc.kill('SIGKILL');
        reject(new Error(`Download stalled — no response for ${STALL_MS / 1000}s (VPN/proxy likely down)`));
      });
    }
    let stallTimer = setTimeout(onStall, STALL_MS);
    const bumpStallTimer = () => { clearTimeout(stallTimer); stallTimer = setTimeout(onStall, STALL_MS); };

    proc.stdout.on('data', (chunk) => {
      bumpStallTimer();
      for (const line of chunk.toString().split('\n')) {
        const pct = line.match(/\[download\]\s+([\d.]+)%/);
        if (pct) onProgress(parseFloat(pct[1]));

        const dest = line.match(/\[(?:ExtractAudio|download|Merger)\] Destination: (.+)/);
        if (dest) lastFile = dest[1].trim();

        const moved = line.match(/\[MoveFiles\] Moving file "(.+)" to "(.+)"/);
        if (moved) lastFile = moved[2].trim();

        const already = line.match(/\[download\] (.+) has already been downloaded/);
        if (already) { lastFile = already[1].trim().replace(/\.\w+$/, '.mp3'); onProgress(100); }
      }
    });

    proc.stderr.on('data', (c) => { bumpStallTimer(); errorOut += c.toString(); });

    proc.on('close', (code) => {
      finish(() => {
        if (code !== 0) reject(new Error(`Download failed: ${summarizeError(errorOut)}`));
        else resolve(lastFile || null);
      });
    });

    proc.on('error', (err) => finish(() => reject(err)));
  });
}

// Classical scores are sometimes titled with British note-duration names instead of
// the American ones Spotify tends to use (e.g. movement tempo markings like "Quarter
// Note = 108" vs "Crotchet = 108") — fold to one form so they're recognised as the
// same word rather than scoring as a partial/missing match.
const NOTE_DURATION_SYNONYMS = [
  [/whole[\s-]+notes?/gi, 'semibreve'],
  [/half[\s-]+notes?/gi, 'minim'],
  [/quarter[\s-]+notes?/gi, 'crotchet'],
  [/eighth[\s-]+notes?/gi, 'quaver'],
  [/sixteenth[\s-]+notes?/gi, 'semiquaver'],
  [/thirty[\s-]*second[\s-]+notes?/gi, 'demisemiquaver'],
];

function normalizeWords(s) {
  let str = s || '';
  for (const [pattern, replacement] of NOTE_DURATION_SYNONYMS) str = str.replace(pattern, replacement);
  return str
    // Turkish İ/ı fold to plain 'i' — JS's locale-independent toLowerCase() turns
    // 'İ' into 'i' + a combining dot-above (U+0307), which the \w filter below
    // would then strip as punctuation, splitting one word into two ("i", "stanbul").
    // Handling it before case-folding avoids that split entirely.
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // fold remaining diacritics (ç, ş, ğ, ö, ü…)
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

// Words that identify a specific version — if the query has one, the result must too.
// Matched by stem (startsWith), not exact string, so plurals/inflections like
// "instrumentals" or "covers" are recognised without listing every form.
const VERSION_KEYWORDS = [
  'acoustic', 'acustic', 'akustik',
  'live', 'concert', 'unplugged',
  'remix', 'edit',
  'instrumental', 'karaoke',
  'cover',
  'extended', 'radio',
  'demo', 'stripped', 'piano',
  'remaster',
  'slowed', 'sped', 'nightcore',
];

// Returns the canonical keyword stem a word matches ("instrumentals" -> "instrumental"), or null.
function versionStem(word) {
  return VERSION_KEYWORDS.find(kw => word === kw || word.startsWith(kw)) || null;
}

function scoreCandidate(candidate, artistWords, titleWords, versionWords, expectedSecs) {
  // Song-title match: fraction of the actual song's words found in the candidate
  // (recall), computed on the SONG NAME only (artist is scored separately below) —
  // NOT a symmetric Jaccard overlap. A candidate with extra, legitimate words
  // (channel prefix, "(acoustic cover)", "(Official Audio)"…) shouldn't be
  // penalised for saying more than the bare title; a same-titled upload from an
  // unrelated channel shouldn't win over the real artist's own upload just for
  // omitting extra (accurate) words.
  const candWords = normalizeWords(candidate.title);
  const candSet = new Set(candWords);
  const matches = titleWords.filter(w => candSet.has(w)).length;
  let titleScore = titleWords.length > 0 ? matches / titleWords.length : 0;

  // Short/generic titles (e.g. "Logos", "Run", "Gravity" — common for
  // classical/soundtrack cues) matching all their words looks like 100% recall,
  // but a single common word matching in a totally unrelated video (a logo
  // design tutorial, a same-named pop song) happens easily by chance. Dampen
  // confidence by how many words actually matched, not just the ratio, so a
  // 1-word "full match" counts for much less than a 3+-word one — verified
  // against real mismatches: "Logos"->logo tutorial and "Run"->Leona Lewis
  // both had matches=1 and would otherwise score as confidently as a real match.
  titleScore *= Math.min(matches, 3) / 3;

  // If this track is a specific version (acoustic, live, remix… — drawn from
  // both the title AND the album name, since compilation exports often store
  // this in the album field instead) but the candidate is missing that word,
  // heavily penalise — prevents the official MV from beating an acoustic/live
  // version just because it's more popular.
  if (versionWords.length > 0) {
    const missing = versionWords.filter(stem => !candWords.some(w => w === stem || w.startsWith(stem))).length;
    if (missing > 0) titleScore *= 0.25;
  }

  // Artist presence: does the candidate title mention the artist at all?
  let artistScore = 0.5; // neutral when artist unknown
  if (artistWords.length > 0) {
    artistScore = artistWords.filter(w => candSet.has(w)).length / artistWords.length;
  }

  // Duration proximity: penalises results that are way off the expected length.
  // >40% difference from expected → score approaches 0.
  let durationScore = 0.5; // neutral when no duration info available
  if (expectedSecs && candidate.duration) {
    const pct = Math.abs(candidate.duration - expectedSecs) / expectedSecs;
    durationScore = Math.max(0, 1 - pct * 2.5);
  }

  // Song title match is the primary signal — duration and artist presence support
  // it but must not be able to outweigh a wrong song title on their own.
  const dWeight = expectedSecs ? 0.35 : 0;
  const aWeight = 0.15;
  const tWeight = 1 - dWeight - aWeight;
  let total = titleScore * tWeight + durationScore * dWeight + artistScore * aWeight;

  // If the candidate shares literally no words with the actual song title, it's
  // almost certainly the wrong song — an artist-name or duration coincidence
  // (e.g. a different track by a same-named artist) must not be enough to win.
  if (matches === 0) total *= 0.15;

  // Hard gate: content more than ~60% longer/shorter than expected is very
  // unlikely to be the same single track (more likely a medley, compilation, or
  // a different recording entirely) regardless of how well the title text
  // matches — verified against a real mismatch: an 11-minute orchestral medley
  // scored a full 4/4-word title match against a 4:52 single track (129% off).
  if (expectedSecs && candidate.duration) {
    const pct = Math.abs(candidate.duration - expectedSecs) / expectedSecs;
    if (pct > 0.6) total = Math.min(total, 0.3);
  }

  return { score: total, titleScore, durationScore, artistScore };
}

// Search queries should skip version-descriptor words ("Instrumental", "Live"...) —
// the real YouTube upload rarely repeats them literally, so keeping them in the
// query text just drags in unrelated results. They're still used for scoring below.
function stripVersionWordsForSearch(title) {
  const kept = (title || '').split(/\s+/).filter(w => {
    const bare = w.toLowerCase().replace(/[^\w]/g, '');
    if (!bare) return false; // drop bare punctuation/separator tokens ("-", "(", ")")
    return !versionStem(bare);
  });
  return kept.join(' ').trim();
}

// Search for candidates, score them, download the best match.
// expectedSecs is the track duration from the source (Spotify CSV etc.) — null if unknown.
// album is an optional fallback artist hint — Spotify's "Artist Name(s)" field is
// sometimes wrong or a compilation/session credit (common for classical/soundtrack
// tracks), which can send YouTube search completely off-track; the real composer
// often ends up in the album name instead, so it's tried as an extra search angle.
async function searchAndDownload(artist, title, album, expectedSecs, outputDir, onProgress) {
  const attempts = await findCandidates(artist, title, album, expectedSecs);
  let lastErr;
  for (const candidate of attempts) {
    try {
      return await downloadAudio(candidate.id, outputDir, onProgress);
    } catch (err) {
      lastErr = err;
      console.log(`[import] candidate "${candidate.title}" (${candidate.id}) failed: ${err.message}`);
    }
  }
  throw lastErr;
}

// The search half of searchAndDownload: the YouTube videos worth trying for
// this song, best first. Split out so an import can check each one against the
// library before downloading it (see routes/import.js).
async function findCandidates(artist, title, album, expectedSecs, { bulk = false, signal } = {}) {
  const searchTitle = stripVersionWordsForSearch(title) || title;

  // Title alone is the most reliable search — prepending a wrong/generic artist
  // credit can bury the correct video entirely (verified: it can push YouTube's
  // search to return completely unrelated results). Try it first, then widen.
  //
  // Album before artist: across every real mismatch diagnosed so far, Spotify's
  // "Artist Name(s)" field was the unreliable one (a compilation credit, an
  // unrelated phrase, or outright wrong), while the real artist/composer had
  // ended up in the Album field instead. Album+title had a perfect track record
  // recovering the correct video; artist+title only helped when that field
  // happened to already contain something real, and actively hurt when it
  // didn't — so it's kept only as a further fallback, tried last.
  const queries = [searchTitle];
  const albumDiffersFromArtist = album && album.trim().toLowerCase() !== (artist || '').trim().toLowerCase();
  if (albumDiffersFromArtist) queries.push(`${album} - ${searchTitle}`);
  if (artist) queries.push(`${artist} - ${searchTitle}`);

  const artistWords = normalizeWords(artist);
  const titleWords = normalizeWords(title);
  // Version descriptors can end up in the title, artist, OR album field — Spotify's
  // own metadata for compilations/soundtracks isn't consistent about which field
  // gets the "(Akustik Versiyon)"-style annotation, so all three are checked.
  const versionWords = [...new Set([...titleWords, ...artistWords, ...normalizeWords(album)].map(versionStem).filter(Boolean))];

  // Each extra query is a full yt-dlp subprocess call (re-solving YouTube's bot-
  // check JS challenge every time), which dominates import time — so only widen
  // past the title-only search when it didn't already turn up a confident match.
  const CONFIDENT_ENOUGH = 0.4;
  const seen = new Map(); // dedupe candidates across queries by video id
  const scored = [];
  let best = null;
  for (const query of queries) {
    let candidates;
    try {
      await youtubeAccess.pace('lookup', { bulk, signal });
      candidates = await searchYoutube(query, 10);
    } catch {
      continue;
    }
    for (const c of candidates) {
      if (seen.has(c.id)) continue;
      seen.set(c.id, true);
      const entry = { ...c, ...scoreCandidate(c, artistWords, titleWords, versionWords, expectedSecs) };
      scored.push(entry);
      if (!best || entry.score > best.score) best = entry;
    }
    // A high score from title-recall alone isn't trustworthy corroboration when
    // the title is short/generic — e.g. "Cleaning Apartment" also gets a perfect
    // title-only match against unrelated cleaning vlogs. Require the duration or
    // artist signal to be at least plausible too before treating a title-only hit
    // as confident enough to skip the wider (costlier) queries.
    // Also require titleScore itself to clear a bar — a short/generic title
    // (e.g. "Run") can have its recall dampened to ~0.33 yet still coincidentally
    // pair with a plausible duration (a wrong pop song of the same runtime range),
    // which durationScore alone wouldn't catch. Titles matching 3+ words aren't
    // affected (dampening caps out at 1.0 there); shorter ones always widen for
    // extra corroboration rather than risk a coincidental duration match.
    // A duration merely "in the right ballpark" isn't real corroboration when the
    // title is a common phrase — verified against a real mismatch: "La vita è
    // bella" (a world-famous film title) matched 3 of its 4 words in an unrelated
    // remix channel's upload ("BONGAWAN REMIXER - La Vita Bella", 22% off on
    // duration), and a merely-plausible duration was enough to call that
    // "confident enough" and skip the composer-name query entirely — which would
    // have found a real recording. Raise the duration bar to a tight ~12% match
    // (durationScore>0.7) so a loose duration can no longer stand in for genuine
    // artist corroboration.
    const corroborated = best && best.titleScore > 0.4 && (best.artistScore > 0.3 || best.durationScore > 0.7);
    if (best && best.score >= CONFIDENT_ENOUGH && corroborated) break;
  }
  if (!best) throw new Error('No search results');

  // Log the pick + runner-ups so a mismatch can be diagnosed from server logs
  // directly (`docker logs`) instead of re-guessing against a different region's
  // YouTube search results — the backend's VPN egress may see different results
  // than a local/unproxied search would.
  const ranked = scored.sort((a, b) => b.score - a.score);
  const top3 = ranked.slice(0, 3)
    .map(c => `${c.score.toFixed(3)} "${c.title}" (${c.id}, ${c.duration}s)`).join(' | ');
  console.log(`[import] "${artist ? artist + ' - ' : ''}${title}" expected=${expectedSecs ?? '?'}s -> ${top3}`);

  // The top-scored candidate is occasionally a dead video (removed/region-locked)
  // rather than a bad match — confirmed in production logs (yt-dlp: "This video
  // is not available"). Retrying the same candidate can never succeed, so fall
  // through to the next-best scored candidates instead of failing outright.
  // Bounded to a handful of runner-ups that were still decent matches, so a dead
  // top pick doesn't end up settling for a wildly wrong candidate lower down.
  const attempts = ranked.filter(c => c.score >= 0.3).slice(0, 5);
  if (!attempts.length) attempts.push(best);
  return attempts;
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message || `Timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Retries a known-video download up to maxAttempts times with backoff, each
// attempt capped at HARD_TIMEOUT_MS INSIDE downloadAudio itself now (which
// can actually reach and kill the process) rather than via an outer
// Promise.race here, which could only abandon the promise — the real
// yt-dlp process kept running as an untracked orphan, continuing to write
// to disk, for as long as it took to finish on its own. A shared commercial
// VPN exit IP occasionally hits transient rate-limits/hiccups (confirmed
// happening in production), which is what the retries are for.
//
// signal, when given, is checked before every attempt and passed into
// downloadAudio so an abort reaches the in-flight process immediately
// rather than waiting for the current attempt to time out on its own.
async function downloadAudioWithRetry(videoId, outputDir, onProgress, maxAttempts = 3, signal, opts = {}) {
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      const err = new Error('Cancelled');
      err.cancelled = true;
      throw err;
    }
    try {
      return await downloadAudio(videoId, outputDir, onProgress, signal, opts);
    } catch (err) {
      lastErr = err;
      // A cancellation is a deliberate stop, not a transient hiccup worth
      // retrying — retrying it would mean immediately starting right back
      // up on the very download the user just asked to stop. And a block has
      // already been tried every way there is (downloadAudio); asking again
      // 4 and 8 seconds later only spends more of the limit it's about.
      if (err.cancelled || isYoutubeBlock(err)) throw err;
      if (attempt < maxAttempts - 1) {
        await new Promise(r => setTimeout(r, 4000 * (attempt + 1))); // 4s, 8s backoff
      }
    }
  }
  throw lastErr;
}

// YouTube refusing this server's (VPN exit's) address, as opposed to one video
// being unavailable: the bot check, or rate limiting. Deliberately NOT every
// "Sign in to confirm …": "Sign in to confirm your age" is about the video
// (age-restricted), and waiting would never fix it. "This content isn't
// available, try again later" is YouTube's rate limit (yt-dlp wiki: "caused
// by your YouTube guest session or account exceeding the YouTube video request
// rate limit") — not to be confused with a plain "Video unavailable".
const YOUTUBE_BLOCK = /not a bot|HTTP Error 429|Too Many Requests|isn.t available, try again later/i;
const isYoutubeBlock = (err) => YOUTUBE_BLOCK.test(err?.message || '');

// Can this server get videos from YouTube right now? Asks for an ordinary
// video's details exactly as a download does (same VPN, PO token and JS
// runtime) but downloads nothing — the bot check happens at that step. Same
// video as check.sh and autoheal.sh test with (not a viral one: those are
// served from caches that skip the bot check). Resolves 'ok', 'blocked' (the
// bot check / rate limit), or 'error' (anything else — e.g. the VPN is
// reconnecting). Never rejects.
// Tries each way (see downloadAudio) like a download would: 'ok' as soon as one
// works (and that way goes first for the next downloads).
const CANARY_VIDEO = 'zMaNfqfsMtE';
async function checkYoutubeAccess(timeoutMs = 60000) {
  let sawBlock = false;
  for (const way of waysToTry()) {
    let w;
    try { w = WAYS[way](); } catch { continue; }
    try {
      const result = await canaryOnce(w.args, timeoutMs);
      if (result === 'ok') { prefer(way); return 'ok'; }
      if (result === 'blocked') sawBlock = true;
    } finally {
      w.cleanup?.();
    }
  }
  return sawBlock ? 'blocked' : 'error';
}

function canaryOnce(wayArgs, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    let proc;
    try {
      proc = spawn('yt-dlp', [
        `https://www.youtube.com/watch?v=${CANARY_VIDEO}`,
        '--simulate', '-f', 'ba/b', '--no-playlist', '--no-warnings',
        ...wayArgs,
        ...PROXY_ARGS, ...JS_ARGS, ...POT_ARGS, ...SOCKET_TIMEOUT_ARGS,
      ]);
    } catch {
      return resolve('error');
    }
    const timer = setTimeout(() => { proc.kill('SIGKILL'); done('error'); }, timeoutMs);
    proc.stdout.on('data', (c) => { out += c.toString(); });
    proc.stderr.on('data', (c) => { out += c.toString(); });
    proc.on('error', () => done('error'));
    proc.on('close', (code) => done(code === 0 ? 'ok' : YOUTUBE_BLOCK.test(out) ? 'blocked' : 'error'));
  });
}

// For /api/admin/youtube: how downloads are being asked for right now.
function accessWays() {
  return {
    order: waysToTry(),
    preferred: preferred && preferred.until > Date.now() ? preferred.way : null,
    cookies: { mode: cookiesMode(), ...cookieFileStatus() },
  };
}

module.exports = {
  searchYoutube, downloadAudio, downloadBySearch, searchAndDownload, findCandidates, withTimeout, downloadAudioWithRetry,
  isYoutubeBlock, checkYoutubeAccess, versionStem, accessWays,
  _resetWays: () => { preferred = null; warnedBadCookies = false; }, // tests only
};
