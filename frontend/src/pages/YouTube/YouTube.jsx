import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { Search, X, Download, CheckCircle, AlertCircle, Play, ListPlus, Library, ListOrdered } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import useUserDataStore from '../../store/userDataStore';
import usePlayerStore from '../../store/playerStore';
import useDownloadsStore from '../../store/useDownloadsStore';
import { playFromYouTube, registerPreview, createPreviewTracker } from '../../lib/youtubePreview';

function fmtDur(s) {
  if (!s) return '';
  if (s >= 3600) return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function fmtViews(n) {
  if (!n) return '';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B views`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M views`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}K views`;
  return `${n} views`;
}

// A small list of the user's playlists. Two uses: adding an already-downloaded
// song to one, and choosing where a download that is about to start should go.
// `onSelect(playlist)` does whichever; `heading` is an optional label above the
// list.
function PlaylistPicker({ onSelect, onClose, anchorRef, heading }) {
  const { t } = useTranslation();
  const playlists = useUserDataStore((s) => s.playlists);
  const [added, setAdded] = useState(null);
  const [coords, setCoords] = useState(null);
  const pickerRef = useRef(null);

  useEffect(() => {
    if (anchorRef?.current) {
      const r = anchorRef.current.getBoundingClientRect();
      // prefer opening above; if not enough space, open below
      const spaceAbove = r.top;
      const maxH = 224; // max-h-56 = 14rem = 224px
      if (spaceAbove >= maxH + 8) {
        setCoords({ bottom: window.innerHeight - r.top + 8, left: r.left, top: 'auto' });
      } else {
        setCoords({ top: r.bottom + 8, left: r.left, bottom: 'auto' });
      }
    }
  }, [anchorRef]);

  useEffect(() => {
    function onDown(e) {
      if (
        pickerRef.current && !pickerRef.current.contains(e.target) &&
        anchorRef?.current && !anchorRef.current.contains(e.target)
      ) onClose();
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose, anchorRef]);

  async function handleSelect(playlist) {
    await onSelect(playlist);
    setAdded(playlist.id);
    setTimeout(onClose, 900);
  }

  if (!coords) return null;

  return createPortal(
    <div
      ref={pickerRef}
      style={{ top: coords.top, bottom: coords.bottom, left: coords.left }}
      className="fixed bg-zinc-800 border border-zinc-700 rounded-xl shadow-xl z-[300] min-w-44 max-h-56 overflow-y-auto"
    >
      {heading && playlists.length > 0 && (
        <p className="text-zinc-500 text-[11px] uppercase tracking-wider font-semibold px-3 pt-2.5 pb-1">{heading}</p>
      )}
      {playlists.length === 0 ? (
        <p className="text-zinc-500 text-xs px-3 py-3">{t('nav.noPlaylists')}</p>
      ) : playlists.map((p) => (
        <button
          key={p.id}
          onClick={() => handleSelect(p)}
          className="w-full text-left px-3 py-2 text-sm hover:bg-zinc-700 text-white flex items-center justify-between gap-2 first:rounded-t-xl last:rounded-b-xl"
        >
          <span className="truncate">{p.name}</span>
          {added === p.id && <CheckCircle size={13} className="text-green-400 shrink-0" />}
        </button>
      ))}
    </div>,
    document.body
  );
}

// existingSong: this exact video is already in the library (from the search
// result, see routes/youtube.js) — shown like a finished download, with no
// download buttons. similarSong: a song with the same artist and title is there,
// probably from another upload — just a hint; downloading stays possible.
function DownloadBtn({ videoId, title, existingSong = null, similarSong = null }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Lives in a global store, not local state — see useDownloadsStore.js for
  // why: a download is a real server-side job that already survives the
  // page closing, but tracking it in a page component's local state didn't,
  // so navigating away made it look like it had stopped. Looked up by
  // videoId rather than carrying a jobId prop, so this renders the right
  // thing immediately even for a video whose download was started earlier
  // and is still running when this card is re-opened.
  const job = useDownloadsStore((s) => s.jobs.find((j) => j.videoId === videoId));
  const { startJob, cancelJob, dismissJob } = useDownloadsStore();
  // A job for this video (running, or finished this session) takes precedence;
  // without one, a video the library already has is simply "done".
  const status = job?.status ?? (existingSong ? 'done' : null);
  const progress = job?.progress ?? 0;
  const songId = job?.songId ?? existingSong?.id ?? null;
  const alreadyHad = job ? !!job.existing : !!existingSong;
  const [confirmAgain, setConfirmAgain] = useState(false);
  const errorMsg = job?.error ?? null;
  const addToPlaylist = useUserDataStore((s) => s.addToPlaylist);
  const [showPicker, setShowPicker] = useState(false);       // after the download: add this song to a playlist
  const [showDlPicker, setShowDlPicker] = useState(false);   // before it: pick where the download should go
  const [playing, setPlaying] = useState(false);
  const [queued, setQueued] = useState(false);
  // Only for the POST itself failing before a job (and thus a store entry)
  // even exists — once there's a job, its own 'error' status covers this.
  const [startFailed, setStartFailed] = useState(false);

  async function playNow() {
    if (!songId || playing) return;
    setPlaying(true);
    try {
      const r = await fetch(`/api/music/${songId}`);
      // A free library play ('single' context), so it seeds radio and uses the
      // library group's remembered Shuffle/Radio — and, if you were watching
      // this video's preview, continues from where the video was.
      if (r.ok) await playFromYouTube(await r.json(), videoId);
    } finally {
      setPlaying(false);
    }
  }

  async function addToQueueNow() {
    if (!songId || queued) return;
    try {
      const r = await fetch(`/api/music/${songId}`);
      if (r.ok) {
        usePlayerStore.getState().addToQueue(await r.json());
        setQueued(true);
        setTimeout(() => setQueued(false), 1500);
      }
    } catch {}
  }

  // then: null (just download) | 'play' | 'queue' | 'playlist' — carried out by
  // the downloads store when the job finishes, so it works even if this modal
  // is closed or you leave the page in the meantime. For 'playlist', `extra`
  // is { playlistId, playlistName }.
  async function start(then = null, extra = {}) {
    setStartFailed(false);
    try {
      const r = await fetch('/api/youtube/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId, title, ...(extra.replace ? { replace: true } : {}) }),
      });
      if (!r.ok) return setStartFailed(true);
      const d = await r.json();
      if (!d.jobId) return setStartFailed(true);
      // d.existing: the library already had this video — the job comes back
      // already done (nothing was downloaded); `then` is still carried out.
      startJob(d.jobId, videoId, title, then, d.existing ? { ...extra, existing: true } : extra);
    } catch { setStartFailed(true); }
  }

  const pickerBtnRef = useRef(null);
  const dlPickerBtnRef = useRef(null);

  if (status === 'done')
    return (
      <div className="flex items-center gap-2 flex-wrap">
        <span className="flex items-center gap-1.5 text-green-400 text-sm">
          <CheckCircle size={15} />{alreadyHad ? t('youtube.inLibrary') : t('youtube.savedToLibrary')}
        </span>
        {songId && (
          <>
            <button
              onClick={playNow}
              disabled={playing}
              className="flex items-center gap-1.5 px-2.5 py-1 bg-zinc-700 hover:bg-zinc-600 text-zinc-300 hover:text-white rounded-full text-xs font-medium transition-colors disabled:opacity-50"
            >
              <Play size={12} className="fill-current" />
              {t('youtube.playNow')}
            </button>
            <button
              onClick={addToQueueNow}
              className="flex items-center gap-1.5 px-2.5 py-1 bg-zinc-700 hover:bg-zinc-600 text-zinc-300 hover:text-white rounded-full text-xs font-medium transition-colors"
            >
              {queued ? <CheckCircle size={12} className="text-green-400" /> : <ListOrdered size={13} />}
              {queued ? t('common.addedToQueue') : t('library.addToQueue')}
            </button>
            <button
              onClick={() => navigate(`/library?highlight=${songId}`)}
              className="flex items-center gap-1.5 px-2.5 py-1 bg-zinc-700 hover:bg-zinc-600 text-zinc-300 hover:text-white rounded-full text-xs font-medium transition-colors"
            >
              <Library size={13} />
              {t('youtube.showInLibrary')}
            </button>
            <button
              ref={pickerBtnRef}
              onClick={() => setShowPicker((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1 bg-zinc-700 hover:bg-zinc-600 text-zinc-300 hover:text-white rounded-full text-xs font-medium transition-colors"
            >
              <ListPlus size={13} />
              {t('library.addToPlaylist')}
            </button>
            {showPicker && (
              <PlaylistPicker
                anchorRef={pickerBtnRef}
                onSelect={(p) => addToPlaylist(p.id, String(songId))}
                onClose={() => setShowPicker(false)}
              />
            )}
            {/* Deliberately small and asked twice: for a file that won't play or
                sounds broken, not an everyday action. Replaces the file and keeps
                the song (playlists, likes, history, lyrics) — see routes/youtube.js. */}
            {!confirmAgain ? (
              <button
                onClick={() => setConfirmAgain(true)}
                className="basis-full text-left text-xs text-zinc-500 hover:text-zinc-300 underline underline-offset-2 transition-colors"
              >
                {t('youtube.downloadAgain')}
              </button>
            ) : (
              <div className="basis-full mt-1 p-3 rounded-lg bg-zinc-800 border border-zinc-700 text-xs text-zinc-300 space-y-2">
                <p>{t('youtube.downloadAgainConfirm')}</p>
                <div className="flex gap-2 justify-end">
                  <button onClick={() => setConfirmAgain(false)} className="px-3 py-1 text-zinc-400 hover:text-white transition-colors">
                    {t('common.cancel')}
                  </button>
                  <button
                    onClick={() => { setConfirmAgain(false); start(null, { replace: true }); }}
                    className="px-3 py-1 rounded-full bg-zinc-600 hover:bg-zinc-500 text-white font-medium transition-colors"
                  >
                    {t('youtube.replaceFile')}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    );
  if (status === 'error')
    return (
      <div className="flex items-center gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="flex items-center gap-1.5 text-red-400 text-sm"><AlertCircle size={15} />{t('youtube.failed')}</span>
          {errorMsg && <span className="text-xs text-zinc-500 max-w-xs truncate" title={errorMsg}>{errorMsg}</span>}
        </div>
        <button onClick={() => dismissJob(job.jobId)} className="text-zinc-500 hover:text-white transition-colors shrink-0" title={t('common.cancel')}>
          <X size={14} />
        </button>
      </div>
    );
  if (status === 'cancelled')
    return (
      <div className="flex items-center gap-2 text-zinc-500 text-sm">
        <span>{t('youtube.downloadCancelled')}</span>
        <button onClick={() => start()} className="text-zinc-400 hover:text-white text-xs underline">{t('youtube.downloadMp3')}</button>
      </div>
    );
  if (status === 'downloading' || status === 'pending') {
    // The download itself only accounts for part of the work — yt-dlp still
    // has to transcode to mp3, embed cover art + tags, then the backend
    // re-scans the finished file to record accurate metadata. None of that
    // moves the progress number, so without this it looked frozen/stuck at
    // 100% for several real seconds instead of looking like it's still going.
    const stillProcessing = progress >= 100;
    return (
      <div className="flex items-center gap-2 text-zinc-400 text-sm">
        <div className="w-28 h-1.5 bg-zinc-700 rounded-full overflow-hidden">
          <div
            className={`h-full bg-red-500 transition-all ${stillProcessing ? 'animate-pulse' : ''}`}
            style={{ width: `${progress}%` }}
          />
        </div>
        <span>{stillProcessing ? t('youtube.processing') : `${Math.round(progress)}%`}</span>
        {job?.replace && <span className="text-zinc-500 text-xs">· {t('youtube.redownloading')}</span>}
        {job?.then && (
          <span className="text-zinc-500 text-xs">
            · {job.then === 'play' ? t('youtube.willPlay')
              : job.then === 'playlist' ? t('youtube.willPlaylist', { name: job.playlistName })
              : t('youtube.willQueue')}
          </span>
        )}
        <button
          onClick={() => cancelJob(job.jobId)}
          className="text-zinc-500 hover:text-red-400 transition-colors"
          title={t('youtube.cancelDownload')}
        >
          <X size={14} />
        </button>
      </div>
    );
  }

  return (
    <>
    {startFailed && (
      <p className="text-red-400 text-xs mb-1 flex items-center gap-1"><AlertCircle size={12} />{t('youtube.failed')}</p>
    )}
    {similarSong && (
      <p className="text-amber-300/90 text-xs mb-2 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <Library size={12} className="shrink-0" />
        <span>{t('youtube.maybeHave', { title: similarSong.title, artist: similarSong.artist })}</span>
        <button onClick={() => navigate(`/library?highlight=${similarSong.id}`)} className="underline underline-offset-2 hover:text-amber-200">
          {t('youtube.showInLibrary')}
        </button>
      </p>
    )}
    {/* Pick what should happen when it's ready, up front — no waiting around
        for the Play button to appear. Same download either way. */}
    <div className="flex flex-wrap items-center gap-2">
      <button
        onClick={() => start('play')}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-full text-sm font-medium transition-colors"
      >
        <Play size={13} className="fill-current" />
        {t('youtube.downloadAndPlay')}
      </button>
      <button
        onClick={() => start('queue')}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-700 hover:bg-zinc-600 text-white rounded-full text-sm font-medium transition-colors"
      >
        <ListOrdered size={14} />
        {t('youtube.downloadAndQueue')}
      </button>
      {/* Choose a playlist now; the song is added to it automatically once the
          download finishes. */}
      <button
        ref={dlPickerBtnRef}
        onClick={() => setShowDlPicker((v) => !v)}
        className={`flex items-center gap-1.5 px-3 py-1.5 hover:bg-zinc-600 text-white rounded-full text-sm font-medium transition-colors ${showDlPicker ? 'bg-zinc-600' : 'bg-zinc-700'}`}
      >
        <ListPlus size={14} />
        {t('youtube.downloadAndPlaylist')}
      </button>
      {showDlPicker && (
        <PlaylistPicker
          anchorRef={dlPickerBtnRef}
          heading={t('youtube.pickPlaylist')}
          onSelect={(p) => start('playlist', { playlistId: p.id, playlistName: p.name })}
          onClose={() => setShowDlPicker(false)}
        />
      )}
      <button
        onClick={() => start()}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-700 hover:bg-zinc-600 text-white rounded-full text-sm font-medium transition-colors"
      >
        <Download size={14} />
        {t('youtube.downloadMp3')}
      </button>
    </div>
    </>
  );
}

function VideoCard({ video, onSelect }) {
  const { t } = useTranslation();
  // Already in the library: from the search itself, or downloaded since.
  const downloadedNow = useDownloadsStore((s) => s.jobs.some((j) => j.videoId === video.id && j.status === 'done'));
  return (
    <div className="cursor-pointer group" onClick={() => onSelect(video)}>
      <div className="relative aspect-video bg-zinc-800 rounded-xl overflow-hidden mb-3">
        {(video.inLibrary || downloadedNow) && (
          <span className="absolute top-2 left-2 z-[1] flex items-center gap-1 bg-green-600/90 text-white text-[11px] font-semibold px-2 py-0.5 rounded-full">
            <CheckCircle size={11} />{t('youtube.inLibraryBadge')}
          </span>
        )}
        <img
          src={video.thumbnail}
          alt={video.title}
          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
          loading="lazy"
        />
        {video.duration && (
          <span className="absolute bottom-2 right-2 bg-black/80 text-white text-xs px-1.5 py-0.5 rounded font-mono">
            {fmtDur(video.duration)}
          </span>
        )}
        <div className="absolute inset-0 bg-black/0 group-hover:bg-black/25 transition-colors flex items-center justify-center">
          <div className="w-12 h-12 bg-white/90 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
            <Play size={20} className="text-black fill-current ml-1" />
          </div>
        </div>
      </div>
      <h3 className="text-white text-sm font-medium leading-snug line-clamp-2 mb-1">{video.title}</h3>
      <p className="text-zinc-400 text-xs">{video.channel}</p>
      {video.viewCount && <p className="text-zinc-600 text-xs">{fmtViews(video.viewCount)}</p>}
    </div>
  );
}

async function openExternal(url) {
  if (window.__TAURI_INTERNALS__) {
    try {
      await window.__TAURI_INTERNALS__.invoke('plugin:shell|open', { path: url });
      return;
    } catch {}
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function Modal({ video, onClose }) {
  const { t } = useTranslation();
  const iframeRef = useRef(null);
  const notice = useDownloadsStore((s) => s.notice);
  const seenNoticeRef = useRef(notice?.id);
  // The preview video autoplays in this modal. When "Download & play" then
  // starts the song, pause the preview — otherwise the two play over each
  // other. Only reacts to a notice that appears while the modal is open.
  useEffect(() => {
    if (!notice || notice.id === seenNoticeRef.current) return;
    seenNoticeRef.current = notice.id;
    if (notice.kind === 'playing') {
      iframeRef.current?.contentWindow?.postMessage(
        JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), '*',
      );
    }
  }, [notice]);
  // Where the preview is, so a song started from this video can continue from
  // there (lib/youtubePreview.js). The embedded player reports its state by
  // postMessage once told someone is listening — the same handshake YouTube's
  // own iframe API library uses — repeated until it answers, since the player
  // may not be ready yet when this runs. If it never answers, nothing changes:
  // songs just start from the beginning, as before.
  useEffect(() => {
    if (!video?.id) return undefined;
    const tracker = createPreviewTracker();
    const post = (msg) => iframeRef.current?.contentWindow?.postMessage(JSON.stringify(msg), '*');
    let heard = false;
    let tries = 0;
    const onMessage = (e) => {
      if (!iframeRef.current || e.source !== iframeRef.current.contentWindow) return; // only our preview
      let data = e.data;
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
      heard = true;
      tracker.onMessage(data);
    };
    window.addEventListener('message', onMessage);
    const hello = () => post({ event: 'listening', id: 1, channel: 'widget' });
    hello();
    const timer = setInterval(() => {
      if (heard || ++tries > 30) { clearInterval(timer); return; }
      hello();
    }, 500);
    const unregister = registerPreview(video.id, {
      position: () => tracker.position(),
      pause: () => post({ event: 'command', func: 'pauseVideo', args: [] }),
    });
    return () => { window.removeEventListener('message', onMessage); clearInterval(timer); unregister(); };
  }, [video?.id]);

  if (!video) return null;
  // The iframe API asks for the page's origin when enablejsapi=1. Only for
  // http(s) pages — an app shell with a custom scheme gets the plain embed, as before.
  const embedOrigin = /^https?:/.test(window.location.origin) ? `&origin=${encodeURIComponent(window.location.origin)}` : '';
  return (
    // Full-screen on mobile, centred card on desktop
    <div className="fixed inset-0 z-50 flex flex-col md:items-center md:justify-center md:p-4 md:bg-black/80" onClick={onClose}>
      <div
        className="bg-zinc-900 flex flex-col w-full h-full md:h-auto md:rounded-2xl md:overflow-hidden md:max-w-4xl md:max-h-[90vh] md:overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Close bar — visible on mobile at top */}
        <div className="flex items-center justify-between px-4 py-3 md:hidden border-b border-zinc-800 shrink-0">
          <p className="text-white text-sm font-medium truncate pr-4">{video.title}</p>
          <button onClick={onClose} className="text-zinc-400 hover:text-white shrink-0">
            <X size={22} />
          </button>
        </div>

        <div className="aspect-video bg-black w-full shrink-0">
          <iframe
            ref={iframeRef}
            src={`https://www.youtube.com/embed/${video.id}?autoplay=1&enablejsapi=1${embedOrigin}`}
            title={video.title}
            className="w-full h-full"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
            allowFullScreen
          />
        </div>

        <div className="p-4 md:p-6 overflow-y-auto flex-1">
          <div className="hidden md:flex items-start justify-between gap-4 mb-4">
            <div className="flex-1">
              <h2 className="text-white text-xl font-bold mb-1">{video.title}</h2>
              <p className="text-zinc-400 text-sm">{video.channel}</p>
              {video.viewCount && <p className="text-zinc-600 text-sm">{fmtViews(video.viewCount)}</p>}
            </div>
            <button onClick={onClose} className="text-zinc-500 hover:text-white transition-colors shrink-0">
              <X size={22} />
            </button>
          </div>
          {/* Mobile: show channel below video */}
          <div className="md:hidden mb-3">
            <p className="text-zinc-400 text-sm">{video.channel}</p>
            {video.viewCount && <p className="text-zinc-600 text-xs">{fmtViews(video.viewCount)}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-3 pt-3 border-t border-zinc-800">
            <DownloadBtn videoId={video.id} title={video.title} existingSong={video.inLibrary || null} similarSong={video.similar || null} />
            <button
              onClick={() => openExternal(`https://www.youtube.com/watch?v=${video.id}`)}
              className="text-zinc-500 hover:text-white text-sm transition-colors"
            >
              {t('youtube.openInYoutube')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function YouTube() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') || '');
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyBoxRef = useRef(null);
  const { youtubeSearchHistory, addSearchHistory, removeSearchHistoryItem, clearSearchHistory } = useUserDataStore();

  useEffect(() => {
    // Single place a YouTube search actually executes, regardless of whether it
    // came from this page's own form, a handoff from the library search bar, or
    // a direct/bookmarked URL — recording history here (not in submit()) avoids
    // double-counting the same search.
    const q = searchParams.get('q');
    if (q) { setQuery(q); doSearch(q); addSearchHistory('youtube', q); }
  }, [searchParams.get('q')]);

  useEffect(() => {
    if (!historyOpen) return;
    function onDown(e) {
      if (historyBoxRef.current && !historyBoxRef.current.contains(e.target)) setHistoryOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [historyOpen]);

  function runSearch(q) {
    setQuery(q);
    setHistoryOpen(false);
    setSearchParams({ q });
  }

  async function doSearch(q) {
    if (!q?.trim()) return;
    setLoading(true);
    setError(null);
    // Don't let the UI spin forever if yt-dlp/VPN is having a bad moment —
    // fail clearly within 20s instead of hanging indefinitely.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const r = await fetch(`/api/youtube/search?q=${encodeURIComponent(q)}`, { signal: controller.signal });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || 'Search failed');
      setResults(await r.json());
    } catch (e) {
      setError(e.name === 'AbortError' ? t('youtube.searchTimedOut', 'Search timed out — try again in a moment') : e.message);
    } finally {
      clearTimeout(timeout);
      setLoading(false);
    }
  }

  function submit(e) {
    e.preventDefault();
    if (!query.trim()) return;
    setSearchParams({ q: query });
  }

  return (
    <div className="min-h-full">
      {/* Header */}
      <div className="sticky top-0 z-10 bg-zinc-900/95 backdrop-blur border-b border-zinc-800 px-6 py-4">
        <form onSubmit={submit} className="flex gap-3 max-w-2xl mx-auto">
          <div className="relative flex-1" ref={historyBoxRef}>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onFocus={() => setHistoryOpen(true)}
              placeholder={t('youtube.searchPlaceholder')}
              className="w-full bg-zinc-800 text-white placeholder-zinc-500 rounded-full px-5 py-2.5 pr-10 text-sm border border-zinc-700 focus:outline-none focus:border-red-500"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-white">
                <X size={15} />
              </button>
            )}

            {historyOpen && !query && youtubeSearchHistory.length > 0 && (
              <div className="absolute top-full mt-2 left-0 right-0 bg-zinc-800 border border-zinc-700 rounded-xl shadow-xl z-20 overflow-hidden">
                <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-700/60">
                  <span className="text-xs text-zinc-500 uppercase tracking-wider">{t('youtube.recentSearches')}</span>
                  <button type="button" onClick={() => clearSearchHistory('youtube')} className="text-xs text-zinc-500 hover:text-white">
                    {t('youtube.clearAll')}
                  </button>
                </div>
                <div className="max-h-64 overflow-y-auto">
                  {youtubeSearchHistory.slice(0, 8).map((q) => (
                    <div key={q} className="flex items-center justify-between px-3 py-2 hover:bg-zinc-700/60 group">
                      <button
                        type="button"
                        onClick={() => runSearch(q)}
                        className="flex items-center gap-2 text-sm text-zinc-200 truncate flex-1 text-left"
                      >
                        <Search size={13} className="text-zinc-500 shrink-0" />
                        <span className="truncate">{q}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeSearchHistoryItem('youtube', q)}
                        className="text-zinc-600 hover:text-white opacity-0 group-hover:opacity-100 transition-opacity shrink-0 pl-2"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          <button type="submit" className="px-5 py-2.5 bg-red-600 hover:bg-red-500 text-white rounded-full text-sm font-medium transition-colors flex items-center gap-2">
            <Search size={15} />
            {t('youtube.search')}
          </button>
        </form>
      </div>

      <div className="p-6">
        {loading && (
          <div className="text-center py-24">
            <div className="w-8 h-8 border-2 border-red-500 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
            <p className="text-zinc-500 text-sm">{t('youtube.searching')}</p>
          </div>
        )}

        {error && !loading && (
          <div className="text-center py-24">
            <AlertCircle size={44} className="mx-auto text-red-500 mb-4" />
            <p className="text-red-400 mb-1">{error}</p>
            <p className="text-zinc-600 text-sm">{t('youtube.backendError')}</p>
          </div>
        )}

        {!loading && !error && results.length === 0 && !searchParams.get('q') && (
          <div className="text-center py-12">
            <Search size={44} className="mx-auto text-zinc-700 mb-4" />
            <p className="text-zinc-400 text-lg">{t('youtube.emptyTitle')}</p>
            <p className="text-zinc-600 text-sm mt-2">{t('youtube.emptyHint')}</p>

            {youtubeSearchHistory.length > 0 && (
              <div className="max-w-xl mx-auto mt-10 text-left">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs text-zinc-500 uppercase tracking-wider">{t('youtube.recentSearches')}</span>
                  <button type="button" onClick={() => clearSearchHistory('youtube')} className="text-xs text-zinc-500 hover:text-white">
                    {t('youtube.clearAll')}
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {youtubeSearchHistory.map((q) => (
                    <div key={q} className="group flex items-center bg-zinc-800 hover:bg-zinc-700 rounded-full text-sm text-zinc-300 transition-colors overflow-hidden">
                      <button type="button" onClick={() => runSearch(q)} className="pl-3 pr-1 py-1.5 truncate max-w-[220px] hover:text-white">
                        {q}
                      </button>
                      <button
                        type="button"
                        onClick={() => removeSearchHistoryItem('youtube', q)}
                        className="pr-2.5 pl-1 py-1.5 text-zinc-600 group-hover:text-zinc-400 hover:!text-white transition-colors"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {!loading && !error && results.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 md:gap-5">
            {results.map((v) => <VideoCard key={v.id} video={v} onSelect={setSelected} />)}
          </div>
        )}
      </div>

      <Modal video={selected} onClose={() => setSelected(null)} />
    </div>
  );
}
