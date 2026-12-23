// Lets a paired Garmin watch control this player. The server passes the watch's
// commands on over an event stream and keeps what this player last reported,
// which is what the watch shows (backend/src/routes/remote.js).
//
// Connects only when the account has a paired watch, so nobody else holds an
// idle connection.
import i18n from '../i18n';
import usePlayerStore from '../store/playerStore';
import useUserDataStore from '../store/userDataStore';
import useMixStore from '../store/useMixStore';
import useOfflineStore from '../store/useOfflineStore';
import { apiUrl } from './apiUrl';

const playerId = Math.random().toString(36).slice(2) + Date.now().toString(36);

let source = null;
let unsubscribe = [];
let lastSent = '';
let generation = 0; // bumped by stop(), so a start still in flight gives up

function post(path, body) {
  fetch(`/api/remote/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {});
}

// Called on every store change, several times a second while playing, so it
// only sends when what the watch shows has changed.
function report() {
  const { currentSong, isPlaying } = usePlayerStore.getState();
  const state = {
    title: currentSong?.title || '',
    artist: currentSong?.artist || '',
    playing: !!currentSong && isPlaying,
    liked: !!currentSong && useUserDataStore.getState().likedSongs.includes(currentSong.id),
    // Downloads live on this device only, so the watch can offer them only if
    // the player says it has some.
    downloads: useOfflineStore.getState().cachedSongs.length,
  };
  const key = JSON.stringify(state);
  if (key === lastSent) return;
  lastSent = key;
  post('state', { playerId, ...state });
}

function cachedSongs() {
  try { return JSON.parse(localStorage.getItem('quarc_songs') || '[]'); } catch { return []; }
}

async function songsById(ids) {
  let byId = new Map(cachedSongs().map((s) => [s.id, s]));
  if (ids.some((id) => !byId.has(id))) {
    try {
      const res = await fetch('/api/music');
      if (res.ok) byId = new Map((await res.json()).map((s) => [s.id, s]));
    } catch {}
  }
  return ids.map((id) => byId.get(id)).filter(Boolean);
}

// Shuffles a list, like the Shuffle button on its page. Returns why it could
// not, or null.
async function playSource(type, id) {
  let songs = [];
  let label = '';
  if (type === 'mix') {
    if (!useMixStore.getState().getMix(id)) await useMixStore.getState().loadMixes();
    const mix = useMixStore.getState().getMix(id);
    songs = mix?.songs || [];
    label = mix?.name || '';
  } else if (type === 'liked') {
    songs = await songsById(useUserDataStore.getState().likedSongs);
    label = i18n.t('library.likedSongs');
  } else if (type === 'downloads') {
    await useOfflineStore.getState().hydrateMeta();
    songs = useOfflineStore.getState().cachedSongs;
    label = i18n.t('nav.downloaded');
  } else {
    const find = () => useUserDataStore.getState().playlists.find((p) => p.id === id);
    if (!find()) await useUserDataStore.getState().refresh(); // made on another device
    songs = await songsById(find()?.songs || []);
    label = find()?.name || '';
  }
  if (!songs.length) return 'empty';
  usePlayerStore.getState().shufflePlay(songs, 'playlist', label);
  return null;
}

// iOS refuses to start audio until something in the app has been tapped, and
// the player only learns that a moment after asking. Wait before answering.
async function started() {
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (usePlayerStore.getState().isPlaying) return null;
  return navigator.userActivation?.hasBeenActive ? 'failed' : 'blocked';
}

async function run({ action, type, list }) {
  if (action === 'source') return (await playSource(type, list)) || started();
  const player = usePlayerStore.getState();
  if (!player.currentSong) return 'nothing';
  if (action === 'toggle') {
    if (!player.isPlaying) {
      player.resume();
      return started();
    }
    player.pause();
  } else if (action === 'next') {
    player.next();
  } else if (action === 'prev') {
    player.prev();
  } else if (action === 'like') {
    useUserDataStore.getState().toggleLike(player.currentSong.id);
  }
  return null;
}

async function onCommand(event) {
  const command = JSON.parse(event.data);
  let reason;
  try { reason = await run(command); } catch { reason = 'failed'; }
  post('ack', { id: command.id, reason });
}

export function stopRemoteControl() {
  generation += 1;
  source?.close();
  source = null;
  unsubscribe.forEach((off) => off());
  unsubscribe = [];
  lastSent = '';
}

// Safe to call again: it replaces the old connection, which a phone may have
// dropped without saying so while the app was in the background.
export async function startRemoteControl() {
  stopRemoteControl();
  if (typeof EventSource === 'undefined') return;
  const mine = generation;
  try {
    const res = await fetch('/api/remote/devices');
    if (!res.ok || !(await res.json()).length) return;
  } catch {
    return;
  }
  if (mine !== generation) return;
  source = new EventSource(apiUrl(`/api/remote/events?playerId=${playerId}`), { withCredentials: true });
  source.addEventListener('open', () => { lastSent = ''; report(); });
  source.addEventListener('command', onCommand);
  unsubscribe = [usePlayerStore, useUserDataStore, useOfflineStore].map((store) => store.subscribe(report));
}
