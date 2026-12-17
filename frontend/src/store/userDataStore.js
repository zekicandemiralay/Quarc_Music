import { create } from 'zustand';
import useOfflineStore from './useOfflineStore';
import { mergeUserData, SEARCH_HISTORY_LIMIT } from '../lib/mergeUserData';

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function lsGet(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function lsSet(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}
function lsRemove(key) {
  try { localStorage.removeItem(key); } catch {}
}

// Server key -> where it lives in this store. Each is also cached on the device
// as quarc_<key>.
const STATE_KEYS = {
  liked_songs: 'likedSongs',
  playlists: 'playlists',
  radio_favorites: 'radioFavorites',
  youtube_search_history: 'youtubeSearchHistory',
  library_search_history: 'librarySearchHistory',
};
const DATA_KEYS = Object.keys(STATE_KEYS);
const UNSYNCED_KEY = 'quarc_unsynced'; // edits the server hasn't confirmed
const OWNER_KEY = 'quarc_userdata_owner'; // whose data the cache holds
const RETRY_DELAY_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(dataKey, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`/api/me/data/${dataKey}`, { ...options, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return options.method === 'PUT' ? null : await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const fetchData = (dataKey) => request(dataKey, {}, 5000);
const putData = (dataKey, data) => request(dataKey, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ data }),
}, 15000);

// Loads and saves run one at a time, so a refresh can't read the server in the
// middle of a save and saves can't overtake each other.
let queue = Promise.resolve();
function enqueue(job) {
  const result = queue.then(job);
  queue = result.catch(() => {});
  return result;
}

// { [dataKey]: { base, failed } } for every list with edits still to be saved.
// `base` is what the server had before them (see lib/mergeUserData.js).
let unsynced = {};
let loadedFor = null; // user id the store currently holds
let generation = 0; // bumped on user change; queued work for the old one is dropped

const persistUnsynced = () => lsSet(UNSYNCED_KEY, unsynced);

function clearCache() {
  DATA_KEYS.forEach((key) => lsRemove(`quarc_${key}`));
  lsRemove(UNSYNCED_KEY);
  lsRemove(OWNER_KEY);
  lsRemove('quarc_playlist_recents');
}

// Returns the cached songs list from localStorage (used for auto-download lookups)
function getCachedSongs() {
  try { return JSON.parse(localStorage.getItem('quarc_songs') || '[]'); } catch { return []; }
}

const useUserDataStore = create((set, get) => {
  // Takes in what the server has: a straight replacement, unless there are
  // edits here it hasn't received, which are then carried over onto it.
  function apply(dataKey, server) {
    if (!Array.isArray(server)) return; // unreachable, or never saved: keep what's here
    const stateKey = STATE_KEYS[dataKey];
    const entry = unsynced[dataKey];
    const next = entry ? mergeUserData(dataKey, entry.base, get()[stateKey], server) : server;
    if (entry) Object.assign(entry, { base: server, failed: false });
    set({ [stateKey]: next });
    lsSet(`quarc_${dataKey}`, next);
  }

  // Sends one list to the server, trying twice. Never rejects: resolves false
  // and raises saveError if the edits are still only on this device.
  function save(dataKey) {
    const gen = generation;
    return enqueue(async () => {
      const stateKey = STATE_KEYS[dataKey];
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const entry = unsynced[dataKey];
        if (gen !== generation) return false;
        if (!entry) return true; // an earlier save in the queue already sent it
        try {
          // After a failed save the server may have moved on, so look before
          // writing over it.
          if (entry.failed) {
            const server = await fetchData(dataKey);
            if (gen !== generation) return false;
            apply(dataKey, server);
          }
          const sent = get()[stateKey];
          await putData(dataKey, sent);
          if (gen !== generation) return false;
          if (get()[stateKey] === sent) delete unsynced[dataKey];
          else unsynced[dataKey] = { base: sent, failed: false }; // edited again meanwhile
          persistUnsynced();
          if (!Object.values(unsynced).some((e) => e.failed)) set({ saveError: false });
          return true;
        } catch (err) {
          if (attempt === 1) await sleep(RETRY_DELAY_MS);
          else console.warn(`Saving ${dataKey} failed:`, err.message);
        }
      }
      if (gen !== generation || !unsynced[dataKey]) return false;
      unsynced[dataKey].failed = true;
      persistUnsynced();
      set({ saveError: true });
      return false;
    });
  }

  // Every edit goes through here: shown and cached at once, then saved.
  function commit(dataKey, next) {
    const stateKey = STATE_KEYS[dataKey];
    if (!unsynced[dataKey]) unsynced[dataKey] = { base: get()[stateKey], failed: false };
    persistUnsynced();
    set({ [stateKey]: next });
    lsSet(`quarc_${dataKey}`, next);
    return save(dataKey);
  }

  const saveAll = () => Promise.all(Object.keys(unsynced).map(save));

  const empty = () => ({
    likedSongs: [], playlists: [], radioFavorites: [],
    youtubeSearchHistory: [], librarySearchHistory: [],
    loaded: false, saveError: false,
  });

  return {
    ...empty(),
    // likedSongs:           string[] of song IDs
    // playlists:            { id, name, songs: string[] }[]
    // radioFavorites:       { stationuuid, name, url_resolved, favicon, tags, country, bitrate }[]
    // youtubeSearchHistory: string[] of past YouTube queries, most recent first
    // librarySearchHistory: string[] of past library queries, most recent first
    // saveError:            true while some edit couldn't be saved

    load: () => {
      const userId = lsGet('quarc_user')?.id ?? null;
      if (!get().loaded || userId !== loadedFor) {
        generation += 1;
        const owner = lsGet(OWNER_KEY);
        if (userId && owner && owner !== userId) clearCache(); // someone else's
        if (userId) lsSet(OWNER_KEY, userId);
        loadedFor = userId;
        unsynced = lsGet(UNSYNCED_KEY) || {};
        // Left over from an earlier run, so of unknown age: merge before writing.
        Object.values(unsynced).forEach((entry) => { entry.failed = true; });
        // Show cached data immediately — synchronous, no waiting
        const cached = {};
        DATA_KEYS.forEach((key) => { cached[STATE_KEYS[key]] = lsGet(`quarc_${key}`) || []; });
        set({ ...cached, loaded: true, saveError: false });
      }
      get().refresh();
    },

    // Re-reads everything from the server, and sends whatever it is still missing.
    refresh: () => {
      const gen = generation;
      return enqueue(async () => {
        if (gen !== generation) return;
        const results = await Promise.all(DATA_KEYS.map((key) => fetchData(key).catch(() => undefined)));
        if (gen !== generation) return;
        DATA_KEYS.forEach((key, i) => apply(key, results[i]));
        persistUnsynced();
        saveAll(); // queued behind this job, so not awaited here
      });
    },

    reset: () => {
      generation += 1;
      loadedFor = null;
      unsynced = {};
      set(empty());
    },

    // Logout: one more try at anything unsaved (bounded, so logout never hangs),
    // while the session still works.
    flush: (timeoutMs) => Promise.race([saveAll(), sleep(timeoutMs)]),

    // Logout: nothing of this account stays behind on the device.
    clearLocal: () => {
      clearCache();
      get().reset();
    },

    retrySaves: () => {
      set({ saveError: false });
      return saveAll();
    },

    dismissSaveError: () => set({ saveError: false }),

    // ── Search history ───────────────────────────────────────────────────────
    // type is 'youtube' or 'library' — kept as two separate lists per the two
    // distinct search surfaces (YouTube search page vs. the library search bar).

    addSearchHistory: async (type, query) => {
      const q = (query || '').trim();
      if (!q) return;
      const stateKey = type === 'youtube' ? 'youtubeSearchHistory' : 'librarySearchHistory';
      const dataKey = type === 'youtube' ? 'youtube_search_history' : 'library_search_history';
      const prev = get()[stateKey];
      // Move to front, dedupe case-insensitively, cap the list
      const next = [q, ...prev.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, SEARCH_HISTORY_LIMIT);
      await commit(dataKey, next);
    },

    removeSearchHistoryItem: async (type, query) => {
      const stateKey = type === 'youtube' ? 'youtubeSearchHistory' : 'librarySearchHistory';
      const dataKey = type === 'youtube' ? 'youtube_search_history' : 'library_search_history';
      const next = get()[stateKey].filter((x) => x !== query);
      await commit(dataKey, next);
    },

    clearSearchHistory: async (type) => {
      const dataKey = type === 'youtube' ? 'youtube_search_history' : 'library_search_history';
      await commit(dataKey, []);
    },

    // ── Liked songs ──────────────────────────────────────────────────────────

    toggleLike: async (songId) => {
      const prev = get().likedSongs;
      const next = prev.includes(songId) ? prev.filter((id) => id !== songId) : [...prev, songId];
      await commit('liked_songs', next);
    },

    isLiked: (songId) => get().likedSongs.includes(songId),

    // ── Playlists ─────────────────────────────────────────────────────────────

    createPlaylist: async (name) => {
      const playlist = { id: uuid(), name, songs: [] };
      const next = [...get().playlists, playlist];
      await commit('playlists', next);
      return playlist;
    },

    renamePlaylist: async (playlistId, name) => {
      const next = get().playlists.map((p) => (p.id === playlistId ? { ...p, name } : p));
      await commit('playlists', next);
    },

    deletePlaylist: async (playlistId) => {
      const playlist = get().playlists.find((p) => p.id === playlistId);
      const next = get().playlists.filter((p) => p.id !== playlistId);
      await commit('playlists', next);

      // Remove cached audio for songs that are no longer in any other offline playlist
      if (playlist?.offline && playlist.songs.length > 0) {
        const { cachedIds, removeSongs } = useOfflineStore.getState();
        const toRemove = playlist.songs.filter(
          (id) => cachedIds.has(id) && !next.some((p) => p.offline && p.songs.includes(id))
        );
        if (toRemove.length > 0) removeSongs(toRemove);
      }
    },

    // `songObj` (optional) is the full song record, for callers that have just
    // created the song: the offline auto-download below otherwise looks the song up
    // in the cached library list, which a brand-new download isn't in yet (the
    // downloads store clears that cache the moment a download finishes), so adding
    // a fresh download to an offline playlist silently wouldn't save it offline.
    addToPlaylist: async (playlistId, songId, songObj = null) => {
      const playlist = get().playlists.find((p) => p.id === playlistId);
      const next = get().playlists.map((p) =>
        p.id === playlistId && !p.songs.includes(songId)
          ? { ...p, songs: [...p.songs, songId] }
          : p
      );
      await commit('playlists', next);

      // Auto-download if the playlist is marked as offline
      if (playlist?.offline) {
        const { cachedIds, cacheSong } = useOfflineStore.getState();
        if (!cachedIds.has(songId)) {
          const song = songObj || getCachedSongs().find((s) => s.id === songId);
          if (song) cacheSong(song);
        }
      }
    },

    setPlaylistOffline: async (playlistId, offline) => {
      const next = get().playlists.map((p) =>
        p.id === playlistId ? { ...p, offline } : p
      );
      await commit('playlists', next);
    },

    // ── Radio favourites ─────────────────────────────────────────────────────────

    toggleRadioFavorite: async (station) => {
      const { radioFavorites } = get();
      // Store only the fields we need (avoid storing stale API fields)
      const slim = {
        stationuuid: station.stationuuid,
        name: station.name,
        url_resolved: station.url_resolved || station.url,
        favicon: station.favicon || '',
        tags: station.tags || '',
        country: station.country || '',
        bitrate: station.bitrate || 0,
      };
      const next = radioFavorites.some((f) => f.stationuuid === station.stationuuid)
        ? radioFavorites.filter((f) => f.stationuuid !== station.stationuuid)
        : [...radioFavorites, slim];
      await commit('radio_favorites', next);
    },

    removeFromPlaylist: async (playlistId, songId) => {
      const playlist = get().playlists.find((p) => p.id === playlistId);
      const next = get().playlists.map((p) =>
        p.id === playlistId ? { ...p, songs: p.songs.filter((id) => id !== songId) } : p
      );
      await commit('playlists', next);

      // Remove cached audio if playlist was offline and no other offline playlist needs this song
      if (playlist?.offline) {
        const stillNeeded = next.some((p) => p.offline && p.songs.includes(songId));
        if (!stillNeeded) {
          const { cachedIds, removeSong } = useOfflineStore.getState();
          if (cachedIds.has(songId)) removeSong(songId);
        }
      }
    },
  };
});

export default useUserDataStore;
