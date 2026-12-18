import "@/test/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: { loading: false, user: null as null | { isGuest: boolean } },
}));

vi.mock("@/stores/authStore", () => ({
  useAuthStore: Object.assign((sel: (s: typeof mocks.auth) => unknown) => sel(mocks.auth), {}),
}));
vi.mock("@/components/Auth/LoginPage", () => ({ LoginPage: () => <div>login</div> }));
vi.mock("@/components/Layout/ProjectList", () => ({ ProjectList: () => <div>projects</div> }));
vi.mock("@/hooks/useDocumentTitle", () => ({ useDocumentTitle: () => {} }));
vi.mock("@/pages/GalleryPage", () => ({ GalleryPage: () => <div>gallery</div> }));
vi.mock("@/pages/TemplatePage", () => ({ TemplatePage: () => <div>template</div> }));
vi.mock("@/pages/EditorPage", () => ({ EditorPage: () => <div>editor</div> }));
vi.mock("@/pages/SharePage", () => ({
  SharePage: () => <div>share page</div>,
  RETURN_TO_KEY: "typst-editor:return-to",
}));
vi.mock("@/pages/PageLoading", () => ({ PageLoading: () => <div>loading</div> }));

import { HomeRoute } from "./App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

async function mount() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<HomeRoute />} />
          <Route path="/s/:token" element={<div>back at invitation</div>} />
        </Routes>
      </MemoryRouter>,
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  sessionStorage.clear();
  mocks.auth.user = null;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("HomeRoute return path", () => {
  it("returns a signed-in user to the invitation once", async () => {
    mocks.auth.user = { isGuest: false };
    sessionStorage.setItem("typst-editor:return-to", "/s/tok");
    await mount();
    expect(container.textContent).toContain("back at invitation");
    expect(sessionStorage.getItem("typst-editor:return-to")).toBeNull();
  });

  it("does nothing for a signed-out visitor or a guest", async () => {
    sessionStorage.setItem("typst-editor:return-to", "/s/tok");
    await mount();
    expect(container.textContent).toContain("gallery");
    expect(sessionStorage.getItem("typst-editor:return-to")).toBe("/s/tok");
  });

  it("ignores an unsafe path", async () => {
    mocks.auth.user = { isGuest: false };
    sessionStorage.setItem("typst-editor:return-to", "//evil.example");
    await mount();
    expect(container.textContent).toContain("projects");
  });
});
