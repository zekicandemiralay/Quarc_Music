import { create } from 'zustand';
import { syncFromStore, watchStoreSession } from '../lib/storeSso';
import useUserDataStore from './userDataStore';

const LS_KEY = 'quarc_user';

function saveUser(user) {
  try { localStorage.setItem(LS_KEY, JSON.stringify(user)); } catch {}
}
function clearUser() {
  try { localStorage.removeItem(LS_KEY); } catch {}
}
function loadUser() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)); } catch { return null; }
}

const useAuthStore = create((set) => ({
  user: null,
  loading: true,

  login: async (username, password) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let res;
    try {
      res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Login failed');
    }
    const data = await res.json();
    const user = { id: data.id, username: data.username, role: data.role };
    saveUser(user);
    set({ user });
  },

  logout: async () => {
    // Anything not yet saved gets one last try while the cookie still works;
    // then this account's likes and playlists leave the device with it.
    await useUserDataStore.getState().flush(4000);
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    useUserDataStore.getState().clearLocal();
    clearUser();
    set({ user: null });
  },

  checkSession: async () => {
    // On Android, Quarc Store (if installed) is the primary login source:
    // this applies its sign-in/sign-out to this app's cookie, if it changed.
    await syncFromStore();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch('/api/auth/me', { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const user = { id: data.id, username: data.username, role: data.role };
        saveUser(user);
        set({ user, loading: false });
      } else {
        clearUser();
        set({ user: null, loading: false });
      }
    } catch {
      // Offline or timeout — restore the last known user so the app doesn't force a login
      set({ user: loadUser(), loading: false });
    }
  },
}));

// Signing in/out in Quarc Store applies as soon as the user switches back here.
watchStoreSession(() => useAuthStore.getState().checkSession());

export default useAuthStore;
