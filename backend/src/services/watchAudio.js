// Makes the copy of a song that the watch downloads: a plain 128k MP3, so it is
// small and always a format the watch plays. No cover picture and no tags: the
// watch app gets title and artist from the list, and Garmin's simulator crashed
// on a tag with non-English letters. Copies are kept until the server restarts
// or the cache is full.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(os.tmpdir(), 'quarc-watch-audio');
const MAX_CACHE_BYTES = 1024 ** 3;
const TIMEOUT_MS = 2 * 60 * 1000;
const MAX_PARALLEL = 2; // the server has other work to do

const inFlight = new Map(); // output path -> promise
const queue = [];
let running = 0;

async function acquire() {
  if (running < MAX_PARALLEL) { running += 1; return; }
  await new Promise((resolve) => queue.push(resolve)); // handed a slot by release()
}

function release() {
  const next = queue.shift();
  if (next) next();
  else running -= 1;
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: TIMEOUT_MS }, (err, _out, stderr) => {
      if (err) reject(new Error(`ffmpeg: ${String(stderr).trim().slice(-500) || err.message}`));
      else resolve();
    });
  });
}

// Oldest first, until the cache fits again.
async function prune() {
  const files = [];
  for (const name of await fs.promises.readdir(DIR)) {
    const file = path.join(DIR, name);
    const stat = await fs.promises.stat(file).catch(() => null);
    if (stat) files.push({ file, size: stat.size, time: stat.mtimeMs });
  }
  files.sort((a, b) => a.time - b.time);
  let total = files.reduce((sum, f) => sum + f.size, 0);
  for (const f of files) {
    if (total <= MAX_CACHE_BYTES) break;
    await fs.promises.rm(f.file, { force: true });
    total -= f.size;
  }
}

async function convert(song, out) {
  await acquire();
  const part = `${out}.part`;
  try {
    await fs.promises.mkdir(DIR, { recursive: true });
    await ffmpeg([
      '-nostdin', '-y', '-v', 'error', '-i', song.filepath,
      '-vn', '-map_metadata', '-1',
      '-codec:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      '-id3v2_version', '0', '-f', 'mp3', part, // 0: no ID3 tag at all
    ]);
    await fs.promises.rename(part, out);
    await prune();
  } finally {
    await fs.promises.rm(part, { force: true });
    release();
  }
}

// Path of the watch copy of a songs-table row, made now if need be.
async function watchFile(song) {
  // The id names a file; ids are uuids, but make sure of it.
  if (!/^[A-Za-z0-9_-]+$/.test(song.id)) throw new Error(`Unusable song id: ${song.id}`);
  const out = path.join(DIR, `${song.id}.mp3`);
  const source = await fs.promises.stat(song.filepath);
  const cached = await fs.promises.stat(out).catch(() => null);
  if (cached && cached.mtimeMs >= source.mtimeMs) return out;

  if (!inFlight.has(out)) inFlight.set(out, convert(song, out).finally(() => inFlight.delete(out)));
  await inFlight.get(out);
  return out;
}

module.exports = { watchFile };
