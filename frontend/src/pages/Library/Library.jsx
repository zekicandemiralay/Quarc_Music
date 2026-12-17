import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Play, Search, RefreshCw, Music, Youtube, Heart, ListPlus, X, Shuffle, Download, WifiOff, Sparkles, Clock, Mic2, ListOrdered, MoreHorizontal, ListMusic, Share2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import usePlayerStore from '../../store/playerStore';
import useUserDataStore from '../../store/userDataStore';
import useOfflineStore from '../../store/useOfflineStore';
import useMixStore from '../../store/useMixStore';
import useFeaturedStore from '../../store/useFeaturedStore';
import useRadioStore from '../../store/useRadioStore';
import { coverUrl } from '../../lib/apiUrl';
import useBackableOverlay from '../../hooks/useBackableOverlay';
import useContextMenu from '../../hooks/useContextMenu';
import { shareSong } from '../../lib/share';
import SongContextMenu from '../../components/ContextMenu/SongContextMenu';
import ArtistLink from '../../components/ArtistLink/ArtistLink';
import { loadCachedSongs, saveCachedSongs } from '../../lib/songCache';

// Whether this device has a real pointer that can hover.
//
// The row's action buttons (add to queue, add to playlist, find on YouTube,
// share) are revealed by hover from md up, and the mobile "more" button that
// opens the action sheet is hidden at that same breakpoint. With a mouse
// that's fine. On a TOUCH device wide enough to count as md — a tablet, a
// touchscreen laptop — it's a dead end: the only way to make those buttons
// appear is to tap the row, and tapping the row plays the song. So reaching
// "add to playlist" from the list meant starting playback of whatever you
// tapped, every time.
//
// Tailwind 3's hover: variants aren't gated behind (hover: hover) unless
// hoverOnlyWhenSupported is enabled, which would change every hover in the
// app — so this decides it explicitly for the one place it actually breaks.
// Read once: a device growing a mouse mid-session isn't worth a listener.
const CAN_HOVER = typeof window !== 'undefined'
  && typeof window.matchMedia === 'function'
  && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

// Normalize for search: strips diacritics (ş→s, ü→u, é→e, etc.) and lowercases.
// ı (Turkish dotless-i, U+0131) has no NFD decomposition so we replace it explicitly.
function norm(s) {
  return (s || '').replace(/ı/g, 'i').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function OfflineButton({ songs, playlistId }) {
  const { t } = useTranslation();
  const cachedIds = useOfflineStore((s) => s.cachedIds);
  const downloading = useOfflineStore((s) => s.downloading);
  const cacheSongs = useOfflineStore((s) => s.cacheSongs);
  const removeSongs = useOfflineStore((s) => s.removeSongs);
  const setPlaylistOffline = useUserDataStore((s) => s.setPlaylistOffline);
  // The playlist's own "keep this offline" flag, set by "Save offline". It is
  // what makes a song you ADD to the playlist download automatically — and it is
  // not the same thing as "every song happens to be saved right now": a song that
  // failed to download, or was removed one by one, leaves the flag on with the
  // playlist only partly saved. This button used to look only at how many songs
  // were saved, so that state was indistinguishable from a playlist that was
  // never made offline — and the flag could only be cleared through the green
  // "Offline" button, which needs every song saved first.
  const flagged = useUserDataStore((s) => !!(playlistId && s.playlists.find((p) => p.id === playlistId)?.offline));
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showPartial, setShowPartial] = useState(false);
  if (!songs.length) return null;

  const ids = songs.map((s) => s.id);
  const cachedCount = ids.filter((id) => cachedIds.has(id)).length;
  const activeDownloads = ids.filter((id) => typeof downloading[id] === 'number');
  const isDownloading = activeDownloads.length > 0;
  const allCached = cachedCount === songs.length;

  function handleSaveOffline() {
    if (playlistId) setPlaylistOffline(playlistId, true);
    cacheSongs(songs);
  }

  function handleRemoveOffline() {
    if (playlistId) setPlaylistOffline(playlistId, false);
    removeSongs(ids);
    setConfirmRemove(false);
  }

  if (isDownloading) {
    const overallProgress = Math.round(
      activeDownloads.reduce((sum, id) => sum + downloading[id], 0) / activeDownloads.length
    );
    return (
      <div className="flex items-center gap-2 px-3 py-2 bg-zinc-700/50 rounded-full text-sm text-zinc-400 shrink-0">
        <Download size={15} className="animate-pulse" />
        <span className="hidden sm:inline">{cachedCount + activeDownloads.length}/{songs.length} · {overallProgress}%</span>
      </div>
    );
  }

  if (allCached) {
    return (
      <>
        {confirmRemove && (
          <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
            <div className="bg-zinc-800 rounded-2xl p-6 w-full max-w-sm space-y-4">
              <p className="text-white">{t('library.removeOfflineTitle')}</p>
              <div className="flex gap-3 justify-end">
                <button onClick={() => setConfirmRemove(false)} className="px-4 py-2 text-sm text-zinc-400 hover:text-white transition-colors">
                  {t('common.cancel')}
                </button>
                <button
                  onClick={handleRemoveOffline}
                  className="px-4 py-2 text-sm bg-red-600 hover:bg-red-500 text-white rounded-lg transition-colors"
                >
                  {t('library.remove')}
                </button>
              </div>
            </div>
          </div>
        )}
        <button
          onClick={() => setConfirmRemove(true)}
          className="flex items-center gap-2 px-3 py-2 bg-green-900/30 hover:bg-red-900/30 text-green-400 hover:text-red-400 border border-green-800/40 hover:border-red-800/40 rounded-full text-sm font-medium transition-colors shrink-0"
          title={t('library.offline')}
        >
          <WifiOff size={15} />
          <span className="hidden sm:inline">{t('library.offline')}</span>
        </button>
      </>
    );
  }

  // Flag on, but not every song is saved: say so, and offer both ways out —
  // finish saving the missing ones, or stop keeping the playlist offline (which
  // leaves the songs that ARE saved alone; only the green "Offline" button's
  // "Remove" deletes copies).
  if (flagged) {
    const missing = songs.filter((s) => !cachedIds.has(s.id));
    return (
      <>
        {showPartial && (
          <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setShowPartial(false)}>
            <div className="bg-zinc-800 rounded-2xl p-6 w-full max-w-sm space-y-4" onClick={(e) => e.stopPropagation()}>
              <p className="text-white">{t('library.offlinePartialTitle', { n: missing.length })}</p>
              <div className="flex flex-wrap gap-2 justify-end">
                <button onClick={() => setShowPartial(false)} className="px-4 py-2 text-sm text-zinc-400 hover:text-white transition-colors">
                  {t('common.cancel')}
                </button>
                <button
                  onClick={() => { setPlaylistOffline(playlistId, false); setShowPartial(false); }}
                  className="px-4 py-2 text-sm bg-zinc-700 hover:bg-zinc-600 text-white rounded-lg transition-colors"
                >
                  {t('library.stopKeepingOffline')}
                </button>
                <button
                  onClick={() => { cacheSongs(missing); setShowPartial(false); }}
                  className="px-4 py-2 text-sm bg-green-600 hover:bg-green-500 text-white rounded-lg transition-colors"
                >
                  {t('library.downloadRemaining')}
                </button>
              </div>
            </div>
          </div>
        )}
        <button
          onClick={() => setShowPartial(true)}
          className="flex items-center gap-2 px-3 py-2 bg-amber-900/30 hover:bg-amber-900/50 text-amber-400 border border-amber-800/40 rounded-full text-sm font-medium transition-colors shrink-0"
          title={t('library.offlinePartial', { n: missing.length })}
        >
          <WifiOff size={15} />
          <span className="hidden sm:inline">{t('library.offlinePartial', { n: missing.length })}</span>
        </button>
      </>
    );
  }

  return (
    <button
      onClick={handleSaveOffline}
      className="flex items-center gap-2 px-3 py-2 bg-zinc-700 hover:bg-zinc-600 text-white rounded-full text-sm font-medium transition-colors shrink-0"
      title={t('library.saveOffline')}
    >
      <Download size={15} />
      <span className="hidden sm:inline">
        {cachedCount > 0 ? t('library.saveOfflineLeft', { n: songs.length - cachedCount }) : t('library.saveOffline')}
      </span>
    </button>
  );
}

function fmt(s) {
  if (!s) return '--:--';
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function AddToPlaylistMenu({ songId, song, onClose, onQueueAdded, position }) {
  const { t } = useTranslation();
  const playlists = useUserDataStore((s) => s.playlists);
  const addToPlaylist = useUserDataStore((s) => s.addToPlaylist);
  const createPlaylist = useUserDataStore((s) => s.createPlaylist);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const [newName, setNewName] = useState('');

  function handleAddToQueue() {
    if (song) { addToQueue(song); onClose(); if (onQueueAdded) onQueueAdded(song.title); }
  }

  async function handleAdd(playlistId) {
    await addToPlaylist(playlistId, songId);
    onClose();
  }

  async function handleCreate() {
    const name = newName.trim();
    if (!name) return;
    const p = await createPlaylist(name);
    if (p) await addToPlaylist(p.id, songId);
    onClose();
  }

  return createPortal(
    <>
      {/* Invisible click-away layer */}
      <div className="fixed inset-0 z-[195]" onClick={onClose} />
      <div
        className="fixed z-[196] bg-zinc-800 border border-zinc-700 rounded-xl shadow-xl w-52 py-1"
        style={{ top: position.top, right: position.right }}
        onClick={(e) => e.stopPropagation()}
      >
        {song && (
          <>
            <button
              onClick={handleAddToQueue}
              className="w-full text-left flex items-center gap-2 text-zinc-300 hover:text-white hover:bg-zinc-700 text-sm px-3 py-2 transition-colors"
            >
              <ListOrdered size={13} className="text-zinc-400 shrink-0" />
              {t('library.addToQueue')}
            </button>
            <div className="border-t border-zinc-700/60 my-1" />
          </>
        )}
        <p className="text-zinc-500 text-xs px-3 py-1.5 font-semibold uppercase tracking-wider">{t('library.addToPlaylist')}</p>
        {playlists.length === 0 && (
          <p className="text-zinc-600 text-xs px-3 py-1.5">{t('library.noPlaylistsYet')}</p>
        )}
        {playlists.map((p) => (
          <button
            key={p.id}
            onClick={() => handleAdd(p.id)}
            className="w-full text-left text-zinc-300 hover:text-white hover:bg-zinc-700 text-sm px-3 py-2 transition-colors truncate"
          >
            {p.name}
          </button>
        ))}
        <div className="border-t border-zinc-700 mt-1 pt-1">
          <div className="flex items-center gap-1 px-2 py-1">
            <input
              autoFocus={playlists.length === 0}
              type="text"
              placeholder={t('library.newPlaylistPlaceholder')}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleCreate(); }}
              className="flex-1 bg-zinc-700 text-white text-xs rounded px-2 py-1.5 focus:outline-none placeholder-zinc-500 min-w-0"
            />
            <button onClick={handleCreate} className="text-zinc-400 hover:text-white text-xs px-1.5 py-1.5">+</button>
          </div>
        </div>
      </div>
    </>,
    document.body
  );
}

// Exported (not just used locally) so the Downloaded page — which has its
// own song list from IndexedDB rather than the server library — can give
// its rows the same action surface without duplicating this.
export function MobileSongActionSheet({ song, onClose, onQueueAdded, onShare, currentPlaylistId, onRemoveFromPlaylist }) {
  const { t } = useTranslation();
  const liked = useUserDataStore((s) => s.likedSongs.includes(song.id));
  const toggleLike = useUserDataStore((s) => s.toggleLike);
  const playlists = useUserDataStore((s) => s.playlists);
  const addToPlaylist = useUserDataStore((s) => s.addToPlaylist);
  const createPlaylist = useUserDataStore((s) => s.createPlaylist);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const cached = useOfflineStore((s) => s.cachedIds.has(song.id));
  const progress = useOfflineStore((s) => s.downloading[song.id]);
  const cacheSong = useOfflineStore((s) => s.cacheSong);
  const removeSong = useOfflineStore((s) => s.removeSong);
  const navigate = useNavigate();
  const isDownloading = typeof progress === 'number';
  const [newName, setNewName] = useState('');

  // Swipe-down to dismiss
  const sheetRef = useRef(null);
  const dragStartY = useRef(0);
  const dragging = useRef(false);
  const dragYRef = useRef(0);
  const [dragY, setDragY] = useState(0);
  const [snapping, setSnapping] = useState(false);
  const entered = useRef(false);

  // Deliberately only on the handle+header (see JSX below), not the whole
  // sheet — the actions/playlist list is scrollable, and "scroll back up"
  // is, gesture-wise, indistinguishable from "swipe down to dismiss".
  const onDragStart = (e) => {
    if (e.target.closest('button') || e.target.tagName === 'INPUT') return;
    dragStartY.current = e.touches[0].clientY;
    dragging.current = true;
    setSnapping(false);
  };
  const onDragEnd = useCallback(() => {
    if (!dragging.current) return;
    dragging.current = false;
    if (dragYRef.current > 80) {
      onClose();
    } else if (dragYRef.current > 0) {
      setSnapping(true);
      setDragY(0);
      dragYRef.current = 0;
      setTimeout(() => setSnapping(false), 280);
    }
  }, [onClose]);

  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const handler = (e) => {
      if (!dragging.current) return;
      const delta = e.touches[0].clientY - dragStartY.current;
      if (delta > 0) {
        e.preventDefault();
        dragYRef.current = delta;
        setDragY(delta);
      }
    };
    el.addEventListener('touchmove', handler, { passive: false });
    return () => el.removeEventListener('touchmove', handler);
  }, []);

  const sheetStyle = (() => {
    if (dragY > 0) return { transform: `translateY(${dragY}px)` };
    if (snapping) return { transform: 'translateY(0)', transition: 'transform 0.25s ease-out' };
    if (!entered.current) return { animation: 'slideUp 0.25s ease-out forwards' };
    return {};
  })();

  async function handleAddToPlaylist(playlistId) {
    await addToPlaylist(playlistId, song.id);
    onClose();
  }

  async function handleCreate() {
    const name = newName.trim();
    if (!name) return;
    const p = await createPlaylist(name);
    if (p) await addToPlaylist(p.id, song.id);
    onClose();
  }

  return createPortal(
    <div className="fixed inset-0 z-[200] flex flex-col justify-end bg-black/60" onClick={onClose}>
      <div
        ref={sheetRef}
        className="bg-zinc-900 rounded-t-2xl border-t border-zinc-800 max-h-[85vh] flex flex-col"
        style={sheetStyle}
        onAnimationEnd={() => { entered.current = true; }}
        onClick={(e) => e.stopPropagation()}
        onTouchEnd={onDragEnd}
      >
        {/* Drag handle + song info header — only zone a dismiss-drag can START from */}
        <div onTouchStart={onDragStart}>
          <div className="flex justify-center pt-3 pb-1 shrink-0">
            <div className="w-10 h-1 rounded-full bg-zinc-700" />
          </div>

          <div className="flex items-center gap-3 px-4 pt-3 pb-4 border-b border-zinc-800 shrink-0">
            <div className="w-11 h-11 rounded bg-zinc-800 overflow-hidden shrink-0">
              {song.has_cover
                ? <img src={coverUrl(song.id)} alt="" loading="lazy" className="w-full h-full object-cover" />
                : <div className="w-full h-full flex items-center justify-center text-zinc-600"><Music size={14} /></div>}
            </div>
            <div className="min-w-0">
              <p className="text-white font-semibold text-sm truncate">{song.title}</p>
              <ArtistLink artist={song.artist} fallback="Unknown" onNavigate={onClose} className="text-zinc-400 text-xs truncate inline-block max-w-full" />
            </div>
          </div>
        </div>

        {/* Scrollable actions */}
        <div className="overflow-y-auto flex-1">
          {/* Like / Unlike */}
          <button
            onClick={() => { toggleLike(song.id); onClose(); }}
            className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
          >
            <Heart size={20} className={liked ? 'text-red-400 fill-current' : 'text-zinc-400'} />
            <span className="text-white text-sm">{liked ? t('library.unlike') : t('library.like')}</span>
          </button>

          {/* Add to queue */}
          <button
            onClick={() => { addToQueue(song); if (onQueueAdded) onQueueAdded(song.title); onClose(); }}
            className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
          >
            <ListOrdered size={20} className="text-zinc-400" />
            <span className="text-white text-sm">{t('library.addToQueue')}</span>
          </button>

          {/* Remove from playlist (if in a playlist view) */}
          {currentPlaylistId && onRemoveFromPlaylist && (
            <button
              onClick={() => { onRemoveFromPlaylist(); onClose(); }}
              className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
            >
              <X size={20} className="text-red-400" />
              <span className="text-red-400 text-sm">{t('library.removeFromPlaylist')}</span>
            </button>
          )}

          {/* Download / remove download */}
          {isDownloading ? (
            <button disabled className="w-full flex items-center gap-4 px-5 py-3.5 opacity-60">
              <Download size={20} className="text-zinc-400" />
              <span className="text-white text-sm">{t('contextMenu.download')}… {progress}%</span>
            </button>
          ) : cached ? (
            <button
              onClick={() => { removeSong(song.id); onClose(); }}
              className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
            >
              <WifiOff size={20} className="text-zinc-400" />
              <span className="text-white text-sm">{t('contextMenu.removeDownload')}</span>
            </button>
          ) : (
            <button
              onClick={() => { cacheSong(song); onClose(); }}
              className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
            >
              <Download size={20} className="text-zinc-400" />
              <span className="text-white text-sm">{t('contextMenu.download')}</span>
            </button>
          )}

          {/* Find on YouTube */}
          <button
            onClick={() => { navigate(`/youtube?q=${encodeURIComponent(`${song.artist} ${song.title}`)}`); onClose(); }}
            className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
          >
            <Youtube size={20} className="text-zinc-400" />
            <span className="text-white text-sm">{t('library.findOnYoutubeAction')}</span>
          </button>

          {/* Share */}
          <button
            onClick={() => onShare && onShare()}
            className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
          >
            <Share2 size={20} className="text-zinc-400" />
            <span className="text-white text-sm">{t('library.shareSong')}</span>
          </button>

          {/* Add to playlist */}
          <div className="border-t border-zinc-800 mt-1 pt-1">
            <p className="text-zinc-500 text-xs font-semibold uppercase tracking-wider px-5 py-2">{t('library.addToPlaylist')}</p>
            {playlists.map((p) => (
              <button
                key={p.id}
                onClick={() => handleAddToPlaylist(p.id)}
                className="w-full flex items-center gap-4 px-5 py-3.5 hover:bg-zinc-800 transition-colors active:bg-zinc-800"
              >
                <ListMusic size={20} className="text-zinc-400" />
                <span className="text-white text-sm truncate">{p.name}</span>
              </button>
            ))}
            {/* New playlist */}
            <div className="flex items-center gap-2 px-5 py-3">
              <input
                type="text"
                placeholder={t('library.newPlaylistPlaceholder')}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleCreate(); }}
                className="flex-1 bg-zinc-800 text-white text-sm rounded-lg px-3 py-2.5 focus:outline-none placeholder-zinc-500"
              />
              <button
                onClick={handleCreate}
                className="px-3 py-2.5 bg-zinc-700 hover:bg-zinc-600 text-white text-sm rounded-lg transition-colors"
              >
                +
              </button>
            </div>
          </div>
        </div>

        {/* Cancel */}
        <button
          onClick={onClose}
          className="w-full py-4 text-zinc-400 text-sm font-medium border-t border-zinc-800 shrink-0 active:bg-zinc-800"
        >
          {t('library.cancel')}
        </button>
      </div>
    </div>,
    document.body
  );
}

const MIX_ICONS = {
  your_mix: <Sparkles size={32} className="text-purple-400" />,
  rediscovery: <Clock size={32} className="text-amber-400" />,
  artist_focus: <Mic2 size={32} className="text-blue-400" />,
  genre: <Music size={32} className="text-green-400" />,
};

export default function Library({ view = 'all' }) {
  const { t } = useTranslation();
  const { playlistId, mixId, featuredId, artistName } = useParams();
  const decodedArtist = view === 'artist' ? decodeURIComponent(artistName || '') : null;
  const mixData = useMixStore((s) => view === 'mix' ? s.getMix(mixId) : null);
  const featuredData = useFeaturedStore((s) => view === 'featured' ? s.getPlaylist(featuredId) : null);
  const [songs, setSongs] = useState(loadCachedSongs);
  // Only show loading spinner if we have no cached songs to display
  const [loading, setLoading] = useState(() => view !== 'mix' && view !== 'featured' && !localStorage.getItem('quarc_songs'));
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState(null); // brief feedback after scan
  const [search, setSearch] = useState('');
  // Filtering runs norm() (regex + unicode normalize) across every song's
  // title/artist/album — real work at library-size scale, so debounce it
  // slightly rather than recomputing on every single keystroke. The input
  // itself still uses `search` directly so typing feels instant either way.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [hovered, setHovered] = useState(null);
  const [menuOpen, setMenuOpen] = useState(null); // song ID with open playlist menu
  const [menuPosition, setMenuPosition] = useState({ top: 0, right: 0 });
  const [queueToast, setQueueToast] = useState(null); // brief "Added to queue" feedback
  const [actionSheet, setActionSheet] = useState(null); // song object for mobile action sheet
  const [visibleCount, setVisibleCount] = useState(50);
  const [searchParams, setSearchParams] = useSearchParams();
  const [highlightId, setHighlightId] = useState(null); // "Show in library" from the download page
  const queueToastTimer = useRef(null);
  const swipeRef = useRef({ startX: 0, startY: 0, song: null, el: null, isH: false, lastDx: 0 });
  const songListRef = useRef(null);
  // One selector per value: the player store's currentTime changes several times
  // a second, and subscribing to the whole store re-rendered every row with it.
  const playSong = usePlayerStore((s) => s.playSong);
  const shufflePlay = usePlayerStore((s) => s.shufflePlay);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const currentSongId = usePlayerStore((s) => s.currentSong?.id);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const cachedIds = useOfflineStore((s) => s.cachedIds);
  const downloading = useOfflineStore((s) => s.downloading);
  const likedSongs = useUserDataStore((s) => s.likedSongs);
  const playlists = useUserDataStore((s) => s.playlists);
  const toggleLike = useUserDataStore((s) => s.toggleLike);
  const removeFromPlaylist = useUserDataStore((s) => s.removeFromPlaylist);
  // Looked up once per song below, so built once rather than searched each time.
  const songsById = useMemo(() => new Map(songs.map((s) => [s.id, s])), [songs]);
  const likedSet = useMemo(() => new Set(likedSongs), [likedSongs]);
  const radioMode = useRadioStore((s) => s.radioMode);
  // Artist pages play like a playlist too — queue every song by this artist
  // in order and start at the one clicked, rather than library browsing's
  // "move clicked song to front" behaviour.
  const isPlaylist = view === 'playlist' || view === 'liked' || view === 'artist';
  // Which group's remembered Shuffle/Radio settings this view plays under.
  // Mixes and Collections are curated lists too, so they share the playlist
  // group — only free library browsing counts as 'library'. Kept separate
  // from isPlaylist above, which controls queue ORDER and must not change.
  const listContext = (isPlaylist || view === 'mix' || view === 'featured') ? 'playlist' : 'single';
  const loadMixes = useMixStore((s) => s.loadMixes);
  const navigate = useNavigate();
  const { menu: ctxMenu, open: openCtxMenu, close: closeCtxMenu } = useContextMenu();

  function showToast(msg) {
    clearTimeout(queueToastTimer.current);
    setQueueToast(msg);
    queueToastTimer.current = setTimeout(() => setQueueToast(null), 2000);
  }
  function showQueueToast() { showToast(t('common.addedToQueue')); }
  function showShareToast(result) { showToast(t(result === 'copied' ? 'common.linkCopied' : 'common.copyFailed')); }

  useEffect(() => {
    const el = songListRef.current;
    if (!el) return;
    const handler = (e) => {
      const sr = swipeRef.current;
      if (!sr.song || !e.touches[0]) return;
      const dx = e.touches[0].clientX - sr.startX;
      const dy = e.touches[0].clientY - sr.startY;
      if (!sr.isH) {
        if (Math.abs(dy) > 8) { sr.song = null; return; }
        if (Math.abs(dx) > 8) {
          if (dx > 0) sr.isH = true;
          else { sr.song = null; return; }
        }
        return;
      }
      if (dx > 0) {
        e.preventDefault();
        sr.lastDx = dx;
        const inner = sr.el;
        const reveal = inner?.previousElementSibling;
        if (inner) inner.style.transform = `translateX(${Math.min(dx, 110)}px)`;
        if (reveal) reveal.style.opacity = String(Math.min(dx / 80, 1));
      }
    };
    el.addEventListener('touchmove', handler, { passive: false });
    return () => el.removeEventListener('touchmove', handler);
  }, []);

  useEffect(() => { if (view !== 'mix' && view !== 'featured') load(); }, []);
  useEffect(() => { setVisibleCount(50); }, [search]);

  // Without this, Android's back gesture/button navigates away from the
  // library page entirely instead of just closing the sheet — it's a
  // fixed inset-0 overlay covering the whole screen, not a route, so the
  // browser/WebView has no idea it's open.
  useBackableOverlay([{ isOpen: !!actionSheet, onClose: () => setActionSheet(null) }]);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 150);
    return () => clearTimeout(t);
  }, [search]);

  // "Show in library" from the download page — jump to and briefly highlight
  // a specific song. Only meaningful on the main (unfiltered, sorted) view;
  // a fresh download is never inside a specific playlist/mix/collection.
  useEffect(() => {
    if (view !== 'all') return;
    const hl = searchParams.get('highlight');
    if (!hl || !songs.length) return;
    const idx = songs.findIndex((s) => s.id === hl);
    if (idx === -1) return;
    setVisibleCount((v) => Math.max(v, idx + 10)); // make sure it's actually rendered, past the 50-item cap
    setHighlightId(hl);
    setSearchParams({}, { replace: true }); // don't repeat this on refresh/back-nav
    requestAnimationFrame(() => {
      setTimeout(() => {
        songListRef.current?.querySelector(`[data-song-id="${hl}"]`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 50);
    });
    const clearTimer = setTimeout(() => setHighlightId(null), 2500);
    return () => clearTimeout(clearTimer);
  }, [songs, view]);

  // Track recently accessed playlists for home page quick access
  useEffect(() => {
    if (view === 'playlist' && playlistId) {
      try {
        const recents = JSON.parse(localStorage.getItem('quarc_playlist_recents') || '{}');
        recents[playlistId] = Date.now();
        localStorage.setItem('quarc_playlist_recents', JSON.stringify(recents));
      } catch {}
    }
  }, [view, playlistId]);

  async function load() {
    // Only block the UI with a spinner when there are no cached songs to show yet.
    // If we already have something rendered, refresh silently in the background.
    if (!localStorage.getItem('quarc_songs')) setLoading(true);
    try {
      const controller = new AbortController();
      // 30s — enough for large libraries on a slow mobile connection
      const timer = setTimeout(() => controller.abort(), 30000);
      const res = await fetch('/api/music', { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return;
      const data = await res.json();
      if (!Array.isArray(data)) return;
      setSongs(data);
      saveCachedSongs(data);
      // A fresh library is also the chance to name any downloads that are
      // still missing their details.
      useOfflineStore.getState().hydrateMeta();
    } catch {
      // Offline or timeout — keep cached songs
    } finally {
      setLoading(false);
    }
  }

  async function scan() {
    setScanning(true);
    setScanMsg(null);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60000);
      const res = await fetch('/api/music/scan', { method: 'POST', signal: controller.signal });
      clearTimeout(timer);
      const data = await res.json();
      await load();
      setScanMsg(data.count != null ? `${data.count} songs` : 'Done');
    } catch {
      setScanMsg('Failed');
    } finally {
      setScanning(false);
      setTimeout(() => setScanMsg(null), 3000);
    }
  }

  // Resolve which songs to show based on view
  const currentPlaylist = view === 'playlist' ? playlists.find((p) => p.id === playlistId) : null;

  let visibleSongs = songs;
  if (view === 'liked') {
    // likedSongs is oldest-first (appended); reverse so newest liked appears at top
    visibleSongs = [...likedSongs].reverse().map((id) => songsById.get(id)).filter(Boolean);
  }
  if (view === 'playlist' && currentPlaylist) {
    // Oldest-first: matches Spotify playlist order (songs added later appear at the bottom)
    visibleSongs = currentPlaylist.songs.map((id) => songsById.get(id)).filter(Boolean);
  }
  if (view === 'mix') visibleSongs = mixData ? mixData.songs : [];
  if (view === 'featured') visibleSongs = featuredData ? featuredData.songs : [];
  if (view === 'artist') visibleSongs = decodedArtist ? songs.filter((s) => s.artist === decodedArtist) : [];

  const normSearch = norm(debouncedSearch);
  const filtered = visibleSongs.filter(
    (s) => !debouncedSearch || [s.title, s.artist, s.album].some((f) => norm(f).includes(normSearch))
  );

  // Paginate only on the main library view; search results and other views show all
  const PAGE = 50;
  const paginated = view === 'all' && !debouncedSearch ? filtered.slice(0, visibleCount) : filtered;

  const heading =
    view === 'liked' ? t('library.likedSongs') :
    view === 'playlist' ? (currentPlaylist?.name || t('library.playlist')) :
    view === 'mix' ? (mixData?.name || t('library.mix')) :
    view === 'featured' ? (featuredData?.name || t('library.collection')) :
    view === 'artist' ? decodedArtist :
    t('library.title');

  const subheading =
    view === 'liked' ? t('home.songs', { n: filtered.length }) :
    view === 'playlist' ? t('home.songs', { n: filtered.length }) :
    view === 'mix' ? (mixData?.description || t('home.songs', { n: filtered.length })) :
    view === 'featured' ? (featuredData?.description || t('home.songs', { n: filtered.length })) :
    view === 'artist' ? t('home.songs', { n: filtered.length }) :
    t('home.songs', { n: songs.length });

  return (
    <div className="p-4 md:p-6" ref={songListRef}>
      <div className="flex items-start justify-between mb-5 md:mb-6">
        <div className="flex items-center gap-3">
          {view === 'liked' && <Heart size={32} className="text-red-400 fill-current md:text-4xl" />}
          {view === 'mix' && mixData && MIX_ICONS[mixData.type]}
          {view === 'featured' && featuredData && (
            <div className="w-10 h-10 rounded-lg shrink-0" style={{ backgroundColor: featuredData.color + '33' }}>
              <div className="w-full h-full rounded-lg flex items-center justify-center" style={{ color: featuredData.color }}>
                <Music size={20} />
              </div>
            </div>
          )}
          {view === 'artist' && (
            <div className="w-10 h-10 md:w-14 md:h-14 rounded-full bg-violet-500/20 flex items-center justify-center shrink-0 text-violet-400">
              <Mic2 size={22} />
            </div>
          )}
          <div>
            <h1 className="text-2xl md:text-3xl font-bold text-white">{heading}</h1>
            <p className="text-zinc-400 text-sm mt-1">{subheading}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {filtered.length > 0 && (
            <>
              <button
                onClick={() => shufflePlay(filtered, listContext)}
                className="flex items-center gap-2 px-3 md:px-4 py-2 bg-white text-black rounded-full text-sm font-semibold hover:bg-zinc-200 transition-colors"
              >
                <Shuffle size={15} />
                <span className="hidden sm:inline">{t('library.shuffle')}</span>
              </button>
              <OfflineButton songs={filtered} playlistId={view === 'playlist' ? playlistId : undefined} />
            </>
          )}
          {view === 'all' && (
            <button
              onClick={scan}
              disabled={scanning}
              className={`flex items-center gap-2 px-3 md:px-4 py-2 rounded-full text-sm font-medium transition-colors disabled:opacity-50 ${
                scanMsg === 'Failed' ? 'bg-red-700 text-white' : 'bg-zinc-700 hover:bg-zinc-600 text-white'
              }`}
            >
              <RefreshCw size={15} className={scanning ? 'animate-spin' : ''} />
              <span className="hidden sm:inline">
                {scanning ? t('library.scanning') : scanMsg ?? t('library.scanLibrary')}
              </span>
              {/* Mobile: show result message as tooltip-style badge */}
              {scanMsg && <span className="sm:hidden text-xs">{scanMsg}</span>}
            </button>
          )}
          {view === 'mix' && (
            <button
              onClick={loadMixes}
              className="flex items-center gap-2 px-3 md:px-4 py-2 bg-zinc-700 hover:bg-zinc-600 text-white rounded-full text-sm font-medium transition-colors"
            >
              <RefreshCw size={15} />
              <span className="hidden sm:inline">{t('library.refreshMix')}</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3 mb-5 md:mb-6 flex-wrap">
        <div className="relative">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
          <input
            type="text"
            placeholder={t('library.search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full max-w-sm bg-zinc-800 text-white placeholder-zinc-500 rounded-full pl-9 pr-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-white/20"
          />
        </div>
        {search.trim() && (
          <button
            onClick={() => navigate(`/youtube?q=${encodeURIComponent(search.trim())}`)}
            className="flex items-center gap-1.5 text-sm text-zinc-400 hover:text-red-400 transition-colors shrink-0"
          >
            <Youtube size={15} />
            {t('library.searchInYoutube')}
          </button>
        )}
      </div>

      {loading ? (
        <p className="text-zinc-500 text-sm">{t('library.loading')}</p>
      ) : filtered.length === 0 ? (
        <div className="text-center py-24">
          <Music size={48} className="mx-auto text-zinc-700 mb-4" />
          <p className="text-zinc-400 text-lg mb-2">
            {view === 'liked' ? t('library.noLikedSongs') :
             view === 'playlist' ? t('library.emptyPlaylist') :
             view === 'mix' ? t('library.emptyMix') :
             view === 'featured' ? t('library.emptyCollection') :
             songs.length === 0 ? t('library.noMusic') : t('library.noResults')}
          </p>
          {view === 'all' && songs.length === 0 && view !== 'mix' && (
            <button
              onClick={() => navigate('/youtube')}
              className="mt-3 inline-flex items-center gap-2 px-5 py-2 bg-red-600 hover:bg-red-500 text-white rounded-full text-sm font-medium transition-colors"
            >
              <Youtube size={16} />
              {t('library.findOnYoutube')}
            </button>
          )}
        </div>
      ) : (
        <div>
          {/* Desktop-only header row */}
          <div className="hidden md:grid md:grid-cols-[2rem_2fr_1fr_1fr_4rem_3rem] gap-3 px-4 py-2 text-zinc-500 text-xs uppercase tracking-wider border-b border-zinc-800 mb-1">
            <span>#</span>
            <span>{t('library.title_col')}</span>
            <span>{t('library.artist_col')}</span>
            <span>{t('library.album_col')}</span>
            <span className="text-right">{t('library.time_col')}</span>
            <span />
          </div>

          {paginated.map((song, i) => {
            const active = currentSongId === song.id;
            const liked = likedSet.has(song.id);
            const isHov = hovered === song.id;
            const justHighlighted = highlightId === song.id;
            return (
              <div
                key={song.id}
                data-song-id={song.id}
                className="relative overflow-hidden md:overflow-visible border-b border-zinc-800/50 md:border-0 last:border-0 rounded-md md:rounded-none"
              >
                {/* Swipe-right reveal layer — mobile only */}
                <div
                  className="md:hidden absolute inset-0 flex items-center gap-2 px-5 pointer-events-none rounded-md"
                  style={{ background: '#0d2818', opacity: 0 }}
                >
                  <ListOrdered size={20} className="text-green-400" />
                  <span className="text-sm font-medium text-green-400">Add to queue</span>
                </div>
              <div
                className={`relative grid grid-cols-[1fr_3rem_3.5rem] md:grid-cols-[2rem_2fr_1fr_1fr_4rem_3rem] gap-2 md:gap-3 px-3 md:px-4 py-3 md:py-2 rounded-md cursor-pointer transition-colors items-center group ${
                  active ? 'bg-zinc-700/40' : 'bg-[#121212] md:bg-transparent hover:bg-zinc-700/20'
                } ${justHighlighted ? 'ring-2 ring-green-400/70' : ''}`}
                onClick={() => {
                  // Built lazily, only for the row actually clicked — was previously
                  // built eagerly for every rendered row on every render (a full
                  // library-sized filter() per row), which turned typing in the
                  // search box into real O(n²) main-thread work as results re-rendered
                  // on each keystroke, causing brief freezes.
                  const queue = isPlaylist ? visibleSongs : [song, ...visibleSongs.filter((s) => s.id !== song.id)];
                  playSong(song, queue, isPlaylist ? visibleSongs.indexOf(song) : 0, listContext, heading);
                }}
                onMouseEnter={() => setHovered(song.id)}
                onMouseLeave={() => setHovered(null)}
                onContextMenu={(e) => openCtxMenu(e, song)}
                onTouchStart={(e) => {
                  if (e.touches.length !== 1 || e.target.closest('button')) return;
                  swipeRef.current = { startX: e.touches[0].clientX, startY: e.touches[0].clientY, song, el: e.currentTarget, isH: false, lastDx: 0 };
                }}
                onTouchEnd={() => {
                  const { song: sw, el, isH, lastDx } = swipeRef.current;
                  swipeRef.current = { startX: 0, startY: 0, song: null, el: null, isH: false, lastDx: 0 };
                  if (!el) return;
                  const reveal = el.previousElementSibling;
                  el.style.transition = 'transform 0.2s ease-out';
                  el.style.transform = '';
                  if (reveal) { reveal.style.transition = 'opacity 0.2s ease-out'; reveal.style.opacity = '0'; }
                  setTimeout(() => { el.style.transition = ''; if (reveal) reveal.style.transition = ''; }, 250);
                  if (isH && lastDx >= 80 && sw) { addToQueue(sw); showQueueToast(); }
                }}
              >
                {/* Index / play indicator — desktop only */}
                <div className="hidden md:flex items-center justify-center">
                  {active && !isHov ? (
                    <div className={`flex items-end gap-[2px] h-4 ${isPlaying ? '' : 'eq-paused'}`}>
                      <span className="eq-bar" />
                      <span className="eq-bar" />
                      <span className="eq-bar" />
                    </div>
                  ) : isHov ? (
                    <Play size={13} className={`fill-current ${active ? 'text-green-400' : 'text-white'}`} />
                  ) : (
                    <span className="text-sm text-zinc-500">{i + 1}</span>
                  )}
                </div>

                {/* Title + cover (artist shown below on mobile) */}
                <div className="flex items-center gap-3 min-w-0">
                  <div className="relative w-10 h-10 bg-zinc-800 rounded shrink-0 overflow-hidden">
                    {song.has_cover
                      ? <img src={coverUrl(song.id)} alt="" loading="lazy" className="w-full h-full object-cover" />
                      : <div className="w-full h-full flex items-center justify-center text-zinc-600"><Music size={14} /></div>}
                    {/* Offline cached indicator */}
                    {cachedIds.has(song.id) && (
                      <div className="absolute bottom-0.5 right-0.5 w-2 h-2 bg-green-400 rounded-full" title="Available offline" />
                    )}
                    {/* Download progress overlay */}
                    {typeof downloading[song.id] === 'number' && (
                      <div className="absolute inset-0 bg-black/60 flex items-center justify-center">
                        <span className="text-white text-[9px] font-bold">{downloading[song.id]}%</span>
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className={`text-sm truncate font-medium ${active ? 'text-green-400' : 'text-white'}`}>{song.title}</p>
                    <ArtistLink artist={song.artist} className={`text-xs truncate md:hidden inline-block max-w-full ${active ? 'text-green-400/70' : 'text-zinc-400'}`} />
                  </div>
                </div>

                {/* Artist — desktop only */}
                <ArtistLink artist={song.artist} className="hidden md:inline-block max-w-full text-zinc-400 text-sm truncate" />

                {/* Album — desktop only */}
                <span className="hidden md:block text-zinc-400 text-sm truncate">{song.album}</span>

                {/* Time */}
                <span className="text-zinc-500 text-xs md:text-sm text-right self-center">{fmt(song.duration)}</span>

                {/* Last grid column — mobile ⋮ + desktop liked indicator (non-interactive placeholder) */}
                <div className="flex items-center justify-end" onClick={(e) => e.stopPropagation()}>
                  <button
                    onClick={() => setActionSheet(song)}
                    className={`${CAN_HOVER ? 'md:hidden' : ''} p-2 text-zinc-500 hover:text-white transition-colors`}
                    title="More options"
                  >
                    <MoreHorizontal size={18} />
                  </button>
                  {/* Liked indicator — visible when liked and not hovering; covered
                      by overlay on hover. Only where hover exists: on a touch
                      device the ⋮ button above stays visible at every width, and
                      this column is a fixed 3rem on desktop — both together
                      overflow it. The like state is in the action sheet anyway. */}
                  {CAN_HOVER && (
                    <Heart
                      size={15}
                      className={`hidden md:block mr-1.5 ${liked ? 'text-red-400 fill-current' : 'invisible'}`}
                    />
                  )}
                </div>

                {/* Desktop hover overlay — absolute, covers right side of row */}
                <div
                  className={`absolute inset-y-0 right-0 hidden items-center gap-1 px-3 bg-gradient-to-l from-zinc-900 from-70% to-transparent ${menuOpen === song.id ? '!flex' : CAN_HOVER ? 'md:group-hover:flex' : ''}`}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    onClick={() => toggleLike(song.id)}
                    className={`p-1.5 transition-colors ${liked ? 'text-red-400' : 'text-zinc-500 hover:text-white'}`}
                    title={liked ? t('library.unlike') : t('library.like')}
                  >
                    <Heart size={14} className={liked ? 'fill-current' : ''} />
                  </button>
                  {view === 'playlist' && currentPlaylist && (
                    <button
                      onClick={() => removeFromPlaylist(currentPlaylist.id, song.id)}
                      className="p-1.5 text-zinc-500 hover:text-red-400 transition-colors"
                      title="Remove from playlist"
                    >
                      <X size={14} />
                    </button>
                  )}
                  <button
                    onClick={() => { addToQueue(song); showQueueToast(); }}
                    className="p-1.5 text-zinc-500 hover:text-white transition-colors"
                    title={t('library.addToQueue')}
                  >
                    <ListOrdered size={14} />
                  </button>
                  <button
                    onClick={(e) => {
                      if (menuOpen === song.id) { setMenuOpen(null); return; }
                      const rect = e.currentTarget.getBoundingClientRect();
                      setMenuPosition({ top: rect.bottom + 4, right: window.innerWidth - rect.right });
                      setMenuOpen(song.id);
                    }}
                    className="p-1.5 text-zinc-500 hover:text-white transition-colors"
                    title="Add to playlist"
                  >
                    <ListPlus size={14} />
                  </button>
                  {menuOpen === song.id && (
                    <AddToPlaylistMenu songId={song.id} song={song} onClose={() => setMenuOpen(null)} onQueueAdded={showQueueToast} position={menuPosition} />
                  )}
                  <button
                    onClick={() => navigate(`/youtube?q=${encodeURIComponent(`${song.artist} ${song.title}`)}`)}
                    className="p-1.5 text-zinc-500 hover:text-red-400 transition-colors"
                    title="Find on YouTube"
                  >
                    <Youtube size={14} />
                  </button>
                  <button
                    onClick={async () => {
                      const result = await shareSong(song);
                      if (result !== 'shared') showShareToast(result);
                    }}
                    className="p-1.5 text-zinc-500 hover:text-white transition-colors"
                    title="Share song"
                  >
                    <Share2 size={14} />
                  </button>
                </div>
              </div>
              </div>
            );
          })}

          {/* Show more / Show all — library view only, when there are hidden songs */}
          {view === 'all' && !search && visibleCount < filtered.length && (
            <div className="flex items-center justify-center gap-3 pt-6 pb-2">
              <button
                onClick={() => setVisibleCount((c) => c + PAGE)}
                className="px-5 py-2 bg-zinc-800 hover:bg-zinc-700 text-white text-sm font-medium rounded-full transition-colors"
              >
                {t('library.showMore', { n: Math.min(PAGE, filtered.length - visibleCount) })}
              </button>
              <button
                onClick={() => setVisibleCount(filtered.length)}
                className="px-5 py-2 bg-zinc-700 hover:bg-zinc-600 text-zinc-300 text-sm font-medium rounded-full transition-colors"
              >
                {t('library.showAll', { n: filtered.length })}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Toast — feedback for queue add, share, etc. */}
      {queueToast && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 bg-white text-black text-sm font-medium px-4 py-2 rounded-full shadow-xl z-50 pointer-events-none queue-toast">
          {queueToast}
        </div>
      )}

      {/* Mobile action sheet */}
      {actionSheet && (
        <MobileSongActionSheet
          song={actionSheet}
          onClose={() => setActionSheet(null)}
          onQueueAdded={showQueueToast}
          onShare={async () => {
            const result = await shareSong(actionSheet);
            setActionSheet(null);
            if (result !== 'shared') showShareToast(result);
          }}
          currentPlaylistId={view === 'playlist' ? playlistId : null}
          onRemoveFromPlaylist={currentPlaylist ? () => removeFromPlaylist(currentPlaylist.id, actionSheet.id) : null}
        />
      )}

      {/* Desktop right-click menu — the computer equivalent of the mobile swipe/action sheet above */}
      {ctxMenu && (
        <SongContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          song={ctxMenu.data}
          onClose={closeCtxMenu}
          onPlay={() => {
            const song = ctxMenu.data;
            const queue = isPlaylist ? visibleSongs : [song, ...visibleSongs.filter((s) => s.id !== song.id)];
            playSong(song, queue, isPlaylist ? visibleSongs.indexOf(song) : 0, listContext, heading);
          }}
          onAddToQueue={() => { addToQueue(ctxMenu.data); showQueueToast(); }}
          onRemoveFromPlaylist={currentPlaylist ? () => removeFromPlaylist(currentPlaylist.id, ctxMenu.data.id) : null}
          onToast={showToast}
        />
      )}
    </div>
  );
}
