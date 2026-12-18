import { create } from "zustand";
import { clearCollabNotices, discardCollaborations } from "@/lib/collaboration/yjs-setup";
import { api, type User } from "@/lib/api";

interface AuthState {
  user: User | null;
  loading: boolean;
  error: string | null;
  checkAuth: () => Promise<void>;
  /** checkAuth with `loading` set meanwhile, so pages wait for the answer. */
  recheckAuth: () => Promise<void>;
  /** Replace the signed-in user, e.g. with a freshly fetched /me body. */
  setUser: (user: User | null) => void;
  logout: () => Promise<void>;
}

// Bumped by setUser. A /me answer that started before the latest setUser is
// stale (e.g. a slow first check landing after a new guest session) and is
// dropped.
let userVersion = 0;

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  loading: true,
  error: null,

  checkAuth: async () => {
    const startedAt = userVersion;
    let user: User | null;
    try {
      user = await api.auth.me();
    } catch {
      user = null;
    }
    if (userVersion !== startedAt) return;
    set({ user, loading: false, error: null });
  },

  recheckAuth: async () => {
    set({ loading: true });
    await get().checkAuth();
  },

  setUser: (user) => {
    userVersion++;
    set({ user, loading: false, error: null });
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
