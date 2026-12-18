import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  join: vi.fn(),
  auth: { loading: false, user: null as null | { isGuest: boolean } },
}));

vi.mock("@/lib/api", () => ({
  api: {
    shares: { resolve: mocks.resolve, join: mocks.join },
  },
  ApiError: class ApiError extends Error {
    status = 0;
    joinRequired = false;
    constructor(message?: string, status = 0) {
      super(message);
      this.status = status;
    }
  },
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (sel: (s: typeof mocks.auth) => unknown) => sel(mocks.auth),
}));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/components/Layout/EditorLayout", () => ({
  EditorLayout: () => <div>anonymous view</div>,
}));

import { ApiError } from "@/lib/api";
import { SharePage } from "./SharePage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

async function mount() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/s/tok"]}>
        <Routes>
          <Route path="/s/:token" element={<SharePage />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await act(async () => {});
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.auth.user = null;
  sessionStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("SharePage", () => {
  it("asks a signed-out visitor to sign in when the link is an invitation", async () => {
    mocks.resolve.mockResolvedValue({
      projectId: "p1",
      projectName: "P",
      permission: "read",
      joinRequired: true,
    });
    await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("This link is an invitation. Sign in to join the project.");
    expect(text).not.toContain("anonymous view");
    expect(container.querySelector("a")?.textContent).toBe("Sign in");
    expect(sessionStorage.getItem("typst-editor:return-to")).toBe("/s/tok");
  });

  it("opens the anonymous view for an ordinary link", async () => {
    mocks.resolve.mockResolvedValue({ projectId: "p1", projectName: "P", permission: "read" });
    await mount();
    expect(container.textContent).toContain("anonymous view");
  });

  it("joins when signed in", async () => {
    mocks.auth.user = { isGuest: false };
    mocks.join.mockResolvedValue({ projectId: "p1", permission: "read" });
    await mount();
    expect(mocks.join).toHaveBeenCalledWith("tok");
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("says the invitation is no longer valid when the join fails", async () => {
    mocks.auth.user = { isGuest: false };
    mocks.join.mockRejectedValue(new Error("boom"));
    await mount();
    expect(container.textContent).toContain("This invitation is no longer valid.");
    expect(container.querySelector("a")?.textContent).toBe("Go home");
  });

  it("shows the server's removal message on a 403", async () => {
    mocks.auth.user = { isGuest: false };
    const msg = "You were removed from this project. Ask for a new link.";
    mocks.join.mockRejectedValue(new ApiError(msg, 403));
    await mount();
    expect(container.textContent).toContain(msg);
    expect(container.textContent).not.toContain("no longer valid");
  });
});
