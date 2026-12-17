// Three-way merge of the per-user data lists, for edits that haven't reached the
// server yet: `base` is what the server had when the editing here started,
// `mine` is the local copy with those edits, `theirs` is what the server has
// now. It may have gained things meanwhile (an import writes there, so does
// another device), and pushing `mine` as it stands would erase them.

const SEARCH_HISTORY_LIMIT = 25;

// theirs, minus what was removed here, plus what was added here.
function mergeList(base, mine, theirs, keyOf) {
  const baseKeys = new Set(base.map(keyOf));
  const mineKeys = new Set(mine.map(keyOf));
  const theirKeys = new Set(theirs.map(keyOf));
  const kept = theirs.filter((x) => mineKeys.has(keyOf(x)) || !baseKeys.has(keyOf(x)));
  const added = mine.filter((x) => !baseKeys.has(keyOf(x)) && !theirKeys.has(keyOf(x)));
  return [...kept, ...added];
}

function mergePlaylists(base, mine, theirs) {
  const baseById = new Map(base.map((p) => [p.id, p]));
  const mineById = new Map(mine.map((p) => [p.id, p]));
  return mergeList(base, mine, theirs, (p) => p.id).map((p) => {
    const local = mineById.get(p.id);
    if (!local || local === p) return p;
    const before = baseById.get(p.id) || { songs: [] };
    const merged = { ...p, songs: mergeList(before.songs, local.songs, p.songs, (id) => id) };
    if (local.name !== before.name) merged.name = local.name;
    if (local.offline !== before.offline) merged.offline = local.offline;
    return merged;
  });
}

// Most recent first, so what was searched here since goes on top.
function mergeHistory(base, mine, theirs) {
  const baseSet = new Set(base);
  const mineSet = new Set(mine);
  const added = mine.filter((q) => !baseSet.has(q));
  const removed = new Set(base.filter((q) => !mineSet.has(q)));
  const seen = new Set();
  return [...added, ...theirs.filter((q) => !removed.has(q))]
    .filter((q) => {
      const lower = q.toLowerCase();
      if (seen.has(lower)) return false;
      seen.add(lower);
      return true;
    })
    .slice(0, SEARCH_HISTORY_LIMIT);
}

export { SEARCH_HISTORY_LIMIT };

export function mergeUserData(dataKey, base, mine, theirs) {
  if (dataKey === 'playlists') return mergePlaylists(base, mine, theirs);
  if (dataKey.endsWith('_search_history')) return mergeHistory(base, mine, theirs);
  const keyOf = dataKey === 'radio_favorites' ? (f) => f.stationuuid : (id) => id;
  return mergeList(base, mine, theirs, keyOf);
}
