import { create } from "zustand";
import { clearCollabNotices, discardCollaborations } from "@/lib/collaboration/yjs-setup";
import { api, type User } from "@/lib/api";

interface AuthState {
  user: User | null;
  loading: boolean;
  checkAuth: () => Promise<void>;
  /** checkAuth with `loading` set meanwhile, so pages wait for the answer. */
  recheckAuth: () => Promise<void>;
  /**
   * Loads the session a sign-in or a new guest document just started. If that
   * fails it asks again in the background, with `loading` set.
   */
  refreshUser: () => Promise<void>;
  logout: () => Promise<void>;
}

// Bumped by refreshUser. A /me answer that started before the latest refresh is
// stale (e.g. a slow first check landing after a new guest session) and is
// dropped.
let userVersion = 0;

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  loading: true,

  checkAuth: async () => {
    const startedAt = userVersion;
    let user: User | null;
    try {
      user = await api.auth.me();
    } catch {
      user = null;
    }
    if (userVersion !== startedAt) return;
    set({ user, loading: false });
  },

  recheckAuth: async () => {
    set({ loading: true });
    await get().checkAuth();
  },

  refreshUser: async () => {
    try {
      const user = await api.auth.me();
      userVersion++;
      set({ user, loading: false });
    } catch {
      void get().recheckAuth();
    }
  },

  logout: async () => {
    // A failing request throws before anything is discarded; once it
    // succeeds, nothing keeps a socket or a notice open as the old user.
    await api.auth.logout();
    discardCollaborations();
    clearCollabNotices();
    set({ user: null });
  },
}));
