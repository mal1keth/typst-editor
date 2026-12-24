import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/collaboration/yjs-setup", () => ({ clearCollabNotices: vi.fn(), discardCollaborations: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { auth: { me: vi.fn() } } }));

import { api, type User } from "@/lib/api";
import { useAuthStore } from "./authStore";

const user = (id: string) => ({ id }) as User;
const store = () => useAuthStore.getState();
const initial = store();

beforeEach(() => {
  vi.mocked(api.auth.me).mockReset();
  useAuthStore.setState(initial, true);
});

describe("refreshUser", () => {
  it("wins over a slower check that started before it", async () => {
    let answerCheck!: (u: User) => void;
    vi.mocked(api.auth.me)
      .mockReturnValueOnce(new Promise((resolve) => (answerCheck = resolve)))
      .mockResolvedValueOnce(user("new"));
    const check = store().checkAuth();
    await store().refreshUser();
    expect(store()).toMatchObject({ user: user("new"), loading: false });
    answerCheck(user("stale"));
    await check;
    expect(store().user).toEqual(user("new"));
  });

  it("asks again in the background when it fails, with loading set meanwhile", async () => {
    let answer!: (u: User) => void;
    vi.mocked(api.auth.me)
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await store().refreshUser();
    expect(store().loading).toBe(true);
    answer(user("late"));
    await vi.waitFor(() => expect(store()).toMatchObject({ user: user("late"), loading: false }));
  });
});
