// Cleaning song tags before handing them to an outside music service
// (lrclib for lyrics, Last.fm for similar-track suggestions).
//
// Tags on downloaded songs come from the YouTube video they were pulled
// from, so they carry things no music database has: "(Official Video)",
// "[Lyrics]", "(Remastered 2011)", channel names like "QueenVEVO" or
// "Radiohead - Topic", and artist fields listing every credited writer
// rather than the performer. Left as-is those lookups simply miss.
//
// Everything here is for MATCHING ONLY — the song's stored tags are never
// modified, so the library keeps showing exactly what it always showed.

const NOISE_WORD = /^(official|officiel|video|videoclip|audio|music|lyric|lyrics|visualizer|visualiser|mv|hd|hq|4k|8k|remaster|remastered|clip|explicit|sub|subtitulado|legendado|\d{4})$/i;

// Drops (...) / [...] groups whose contents are ENTIRELY noise, so
// "(Official Video)" goes but "(feat. Dre)" or "(Acoustic)" stay.
function stripNoiseGroups(text) {
  return text.replace(/[([{][^)\]}]*[)\]}]/g, (group) => {
    const inner = group.slice(1, -1).split(/[\s,\-|/]+/).filter(Boolean);
    if (!inner.length) return '';
    return inner.every((w) => NOISE_WORD.test(w.replace(/[^\w]/g, ''))) ? '' : group;
  });
}

function cleanTitle(title) {
  const cleaned = stripNoiseGroups(title || '')
    // trailing "| Official Video" / "- Lyrics" style tails
    .replace(/\s*[|·–—-]\s*(official\s*)?(music\s*)?(video|audio|lyrics?|visualizer|mv)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    // trailing bare noise not inside brackets: "Song HD", "Song Official"
    .replace(/(\s+(official|video|audio|lyrics?|hd|hq|4k|8k|mv|remastered))+$/i, '')
    .trim();
  return cleaned || (title || ''); // never clean a title away entirely
}

// A harsher normalization used ONLY for deciding whether two titles refer to
// the same song — never for a lookup that cares about which recording it is.
//
// cleanTitle is careful: it drops "(Official Video)" but keeps "(Acoustic)"
// and "(feat. Dre)", because for lyrics those can matter. For matching a song
// against YouTube Music's catalogue that caution backfires. Their titles are
// clean ("A Dangerous Thing"); ours are whatever the uploader typed
// ("A Dangerous Thing (Visualiser)", "I Went Too Far [All My Demons Greeting
// Me As A Friend] (2016)"), and every surviving word counts against the
// match — that is why obviously-correct songs were scoring 0.63-0.81 and
// being left behind.
//
// So for matching: every bracketed aside goes, whatever is in it, and so does
// a trailing feature credit. What's left is the song's actual name.
function matchTitle(title) {
  const stripped = (title || '')
    .replace(/\.(wmv|mp4|mp3|m4a|avi|flv|mkv|webm|wav|flac|ogg)$/i, '') // a filename crept into the tag
    // A leading track number, but only with a separator after it: "10. Emma",
    // "2 - Altalena", "01 - ...". Never a bare number, because "212",
    // "50 Ways to Leave Your Lover" and "7 Rings" start that way legitimately
    // and losing the first word would be worse than keeping a stray digit.
    .replace(/^\s*\d{1,3}\s*[.\-–—)]\s+/, '')
    .replace(/[([{（【][^)\]}）】]*[)\]}）】]/g, ' ')   // any aside, incl. full-width brackets
    .replace(/\s*\b(feat|ft|featuring|with)\b\.?\s+.*$/i, '') // trailing feature credit
    // Everything after a pipe. YouTube titles use it for whatever the
    // uploader felt like appending — the channel, the session, the album, a
    // language tag: "Little Things | Immaterial", "SOFT UNIVERSE |
    // LEGENDADO", "Vanishing Point | Mahogany Session". None of it is the
    // song's name.
    .replace(/\s*\|.*$/, '')
    .replace(/\s*[·–—-]\s*(official\s*)?(music\s*)?(video|audio|lyrics?|visualiser|visualizer|mv)\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || cleanTitle(title);
}

function cleanArtist(artist) {
  const cleaned = (artist || '')
    .replace(/(official|vevo)\s*$/i, '') // glued-on channel suffix: "QueenVEVO"
    .replace(/\b(official|vevo)\b/ig, '') // separate word: "Queen Official"
    .replace(/\s*-\s*topic\s*$/i, '') // YouTube's auto-generated artist channels
    .replace(/\s*[-–|]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || (artist || '');
}

// The first credited name only. Artist tags routinely list several people —
// performer plus composer/lyricist ("Zeki Müren, M. Seyran"), or featured
// guests — but a similar-track lookup wants ONE artist. Given the whole
// joined string, Last.fm matches no artist at all and returns nothing.
function primaryArtist(artist) {
  return cleanArtist(
    (artist || '')
      .split(/\s*(?:,|;|\/|&|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)[0]
      .trim()
  );
}

// Word-overlap scoring, shared by every "did this outside service actually
// find the song we asked for?" check. Deliberately crude — it compares words,
// not order or spelling — because the failure it guards against is not a near
// miss, it's a service confidently returning something unrelated.
function normalizeWords(s) {
  return (s || '')
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function wordOverlap(wordsA, wordsB) {
  if (!wordsA.length) return 0;
  const setB = new Set(wordsB);
  return wordsA.filter((w) => setB.has(w)).length / wordsA.length;
}

// "Is this the same song as one already in the library?" — compared the way a
// listener would, not the way a string comparison does: case, diacritics,
// punctuation and spacing all differ freely between a suggestion's name and the
// tags on a file ("Elbet Birgün" / "Elbet Bir Gün"). One artist (the first
// credited) and the title with only its noise asides dropped, so "(Live)" or
// "(Acoustic)" still make it a different key.
//
// Unicode-aware on purpose. This used to be built from normalizeWords, which
// drops every non-ASCII letter — so ANY Cyrillic, Greek, Arabic or CJK title
// and artist reduced to the same empty key "::", and radio's "do we already
// have this?" check could hand back an unrelated song in that script. A key with
// an empty artist or title part is no key at all: returns null, which callers
// treat as "can't tell", never as a match.
function matchKeyPart(s) {
  return (s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[İIı]/g, 'i')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}
function songMatchKey(artist, title) {
  const a = matchKeyPart(primaryArtist(artist));
  const t = matchKeyPart(cleanTitle(title));
  return a && t ? `${a}::${t}` : null;
}

module.exports = { cleanTitle, matchTitle, cleanArtist, primaryArtist, normalizeWords, wordOverlap, songMatchKey };
