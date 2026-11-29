import usePlayerStore from '../store/playerStore';

// The YouTube page previews a video in an embedded YouTube player, and the
// song downloaded from that same video is the same recording on the same
// timeline. So when the song starts while you were watching the preview —
// "Download & play" finishing, or "Play now" — it continues from the second the
// video was at instead of making you hear the beginning twice.
//
// The preview (the video modal in pages/YouTube) registers itself here for its
// video, with a way to read its position and to pause it. Nothing registered
// (modal closed, or YouTube never reported a position) simply means: play from
// the start, exactly as before.

const previews = new Map(); // videoId -> { position(): number|null, pause(): void }

export function registerPreview(videoId, api) {
  previews.set(videoId, api);
  return () => { if (previews.get(videoId) === api) previews.delete(videoId); };
}

// A few seconds in, continuing isn't worth a jump; right at the end there's
// nothing left to hear — both start from the beginning instead.
const MIN_START_S = 3;
const END_MARGIN_S = 5;

// Pauses this video's preview if it's open, and returns the second the song
// should continue from (0 = from the start).
export function takePreviewStart(videoId, song) {
  const preview = videoId ? previews.get(videoId) : null;
  if (!preview) return 0;
  let pos = null;
  try { pos = preview.position(); } catch {}
  try { preview.pause(); } catch {}
  if (!(pos > MIN_START_S)) return 0;
  const duration = Number(song?.duration) || 0;
  if (duration && pos > duration - END_MARGIN_S) return 0;
  return pos;
}

// Plays a song that was made from a YouTube video, continuing from its
// preview's position when the preview is open. A free library play, like
// "Play now" has always been.
export function playFromYouTube(song, videoId) {
  const startAt = takePreviewStart(videoId, song);
  return usePlayerStore.getState().playSong(song, null, 0, 'single', 'Your Library', false, startAt);
}

// Keeps track of where an embedded YouTube player is, from the messages it
// posts to the page (its iframe API: "infoDelivery" / "initialDelivery", each
// carrying some of { currentTime, playerState }). Updates arrive only every so
// often, so while it is playing the position is the last reported time plus
// the time since. playerState: -1 unstarted, 0 ended, 1 playing, 2 paused,
// 3 buffering, 5 cued.
export function createPreviewTracker(now = () => Date.now()) {
  let time = null;
  let state = null;
  let at = 0;
  const live = () => (state === 1 && time != null ? time + (now() - at) / 1000 : time);
  return {
    onMessage(data) {
      const info = data && typeof data === 'object' ? data.info : null;
      if (!info || typeof info !== 'object') return;
      const hasTime = typeof info.currentTime === 'number';
      if (typeof info.playerState === 'number' && info.playerState !== state) {
        // Leaving "playing" without a fresh time: freeze where it had got to.
        if (state === 1 && !hasTime && time != null) { time = live(); at = now(); }
        state = info.playerState;
        if (state === 1 && !hasTime) at = now(); // starts moving from here
      }
      if (hasTime) { time = info.currentTime; at = now(); }
    },
    position() {
      if (time == null || state === 0) return null; // nothing known, or it played to the end
      return live();
    },
  };
}
