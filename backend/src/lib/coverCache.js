// In-process cover art cache — avoids re-parsing the full audio file on every
// request.
//
// Bounded by BYTES, not entry count, because cover sizes vary by more than an
// order of magnitude: files downloaded since the thumbnail change carry a
// ~18KB JPEG, but anything older (or imported from elsewhere) can hold a
// 500KB+ PNG. An unbounded Map warmed with every cover in the library —
// which is what this used to be — therefore has no predictable ceiling at
// all; it is however large the library's artwork happens to add up to, held
// resident forever. Least-recently-used entries are dropped once the budget
// is reached, which for a music player is a good proxy for what nobody is
// looking at.
//
// Its own module (it used to live inside routes/music.js) so that replacing a
// song's file — "Download again" in routes/youtube.js — can drop the old
// cover instead of serving it until the server restarts.
const COVER_CACHE_BUDGET = Number(process.env.COVER_CACHE_MB || 192) * 1024 * 1024;

const coverCache = new Map(); // insertion order == LRU order; re-set on read
let coverCacheBytes = 0;

function cacheCover(id, entry) {
  if (coverCache.has(id)) coverCacheBytes -= coverCache.get(id).data.length;
  coverCache.set(id, entry);
  coverCacheBytes += entry.data.length;
  // Map iterates in insertion order, so the first key is the coldest.
  while (coverCacheBytes > COVER_CACHE_BUDGET && coverCache.size > 1) {
    const oldest = coverCache.keys().next().value;
    coverCacheBytes -= coverCache.get(oldest).data.length;
    coverCache.delete(oldest);
  }
}

function readCover(id) {
  const entry = coverCache.get(id);
  if (!entry) return null;
  coverCache.delete(id); // re-insert so it counts as recently used
  coverCache.set(id, entry);
  return entry;
}

function forgetCover(id) {
  const entry = coverCache.get(id);
  if (!entry) return;
  coverCacheBytes -= entry.data.length;
  coverCache.delete(id);
}

const hasCover = (id) => coverCache.has(id);
const coverCacheStats = () => ({ count: coverCache.size, bytes: coverCacheBytes, budget: COVER_CACHE_BUDGET });

module.exports = { cacheCover, readCover, forgetCover, hasCover, coverCacheStats };
