import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";

const fetchMock = vi.fn<typeof fetch>();
const zip = new Blob(["zip"]);

beforeEach(() => {
  fetchMock.mockImplementation(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

/** Calls and the one request each must send: method, path and JSON body. */
const requests: [() => Promise<unknown>, string, unknown?][] = [
  [() => api.auth.me(), "GET /auth/me"],
  [() => api.auth.guest(), "POST /auth/guest"],
  [() => api.auth.logout(), "POST /auth/logout"],
  [() => api.auth.register("a@b.c", "pw", "Ann"), "POST /auth/register", { email: "a@b.c", password: "pw", displayName: "Ann" }],
  [() => api.auth.login("a@b.c", "pw"), "POST /auth/login", { email: "a@b.c", password: "pw" }],
  [() => api.auth.setPassword("new"), "POST /auth/set-password", { password: "new" }],
  [() => api.auth.setPassword("new", "old"), "POST /auth/set-password", { password: "new", currentPassword: "old" }],
  [() => api.projects.list(), "GET /projects"],
  [() => api.projects.create("N"), "POST /projects", { name: "N" }],
  [() => api.projects.get("p"), "GET /projects/p"],
  [() => api.projects.update("p", { mainFile: "m.typ" }), "PATCH /projects/p", { mainFile: "m.typ" }],
  [() => api.projects.delete("p"), "DELETE /projects/p"],
  [() => api.files.get("p", "a b/ü.typ"), "GET /projects/p/files/a%20b/%C3%BC.typ"],
  [() => api.files.put("p", "a/b.typ", "x"), "PUT /projects/p/files/a/b.typ", { content: "x" }],
  [() => api.files.put("p", "b.typ", "x", "h"), "PUT /projects/p/files/b.typ", { content: "x", baseHash: "h" }],
  [() => api.files.create("p", "d", undefined, true), "POST /projects/p/files", { path: "d", isDirectory: true }],
  [() => api.files.delete("p", "a/b"), "DELETE /projects/p/files/a/b"],
  [() => api.files.move("p", "a", "b"), "POST /projects/p/move", { from: "a", to: "b" }],
  [() => api.files.duplicate("p", "a"), "POST /projects/p/duplicate", { from: "a" }],
  [() => api.github.repos(), "GET /github/repos"],
  [() => api.github.link("p", "o/r"), "POST /github/projects/p/github/link", { repoFullName: "o/r" }],
  [() => api.github.unlink("p"), "POST /github/projects/p/github/unlink"],
  [() => api.github.pullPreview("p"), "GET /github/projects/p/github/pull/preview"],
  [() => api.github.pull("p"), "POST /github/projects/p/github/pull"],
  [() => api.github.pull("p", {}), "POST /github/projects/p/github/pull"],
  [() => api.github.pull("p", { remoteSha: "s", local: "" }), "POST /github/projects/p/github/pull", { expectRemoteSha: "s", expectLocal: "" }],
  [() => api.github.pull("p", { remoteSha: "", local: "l" }), "POST /github/projects/p/github/pull", { expectLocal: "l" }],
  [() => api.github.push("p", "msg"), "POST /github/projects/p/github/push", { commitMessage: "msg" }],
  [
    () => api.github.push("p", "msg", { newBranch: "b", openPullRequest: true }),
    "POST /github/projects/p/github/push",
    { commitMessage: "msg", newBranch: "b", openPullRequest: true },
  ],
  [() => api.github.status("p"), "GET /github/projects/p/github/status"],
  [() => api.github.autoPull("p"), "POST /github/projects/p/github/auto-pull"],
  [() => api.github.checkRepo("o", "r"), "GET /github/repos/o/r/check"],
  [() => api.github.import("o/r", "main", "N"), "POST /github/import", { repoFullName: "o/r", branch: "main", projectName: "N" }],
  [() => api.shares.create("p", "read"), "POST /projects/p/shares", { permission: "read" }],
  [() => api.shares.list("p"), "GET /projects/p/shares"],
  [() => api.shares.revoke("p", "s"), "DELETE /projects/p/shares/s"],
  [() => api.shares.resolve("t"), "GET /shares/t"],
  [() => api.shares.join("t"), "POST /shares/t/join"],
  [() => api.collaborators.list("p"), "GET /projects/p/collaborators"],
  [() => api.collaborators.remove("p", "u 1"), "DELETE /projects/p/collaborators/u%201"],
  [() => api.history.list("p"), "GET /projects/p/history?limit=200"],
  [() => api.history.group("p", "g", "a b.typ"), "GET /projects/p/history/group/g?path=a%20b.typ"],
  [() => api.history.forFile("p", "a b.typ"), "GET /projects/p/history/file/a%20b.typ?limit=100"],
  [() => api.shared.project("t"), "GET /shared/t/project"],
  [() => api.shared.fileGet("t", "a/b"), "GET /shared/t/files/a/b"],
  [() => api.templates.list(), "GET /templates"],
  [() => api.templates.project("s/1"), "GET /templates/s%2F1/project"],
  [() => api.templates.fileGet("s", "a/b"), "GET /templates/s/files/a/b"],
  [() => api.templates.copy("s"), "POST /templates/s/copy"],
];

describe("api", () => {
  it.each(requests)("%s sends %s", async (call, line, body) => {
    await call();
    const [url, init] = fetchMock.mock.lastCall!;
    expect(`${init?.method ?? "GET"} ${String(url).replace(/^\/api/, "")}`).toBe(line);
    expect(init?.body === undefined ? undefined : JSON.parse(init.body as string)).toEqual(body);
    expect(init?.credentials).toBe("include");
    expect(init?.headers).toEqual({ "Content-Type": "application/json" });
  });

  it.each([
    [() => api.projects.importZip(zip, "My doc"), "POST", "/api/projects/import-zip?name=My%20doc", "application/zip"],
    [() => api.projects.importZip(zip), "POST", "/api/projects/import-zip", "application/zip"],
    [() => api.projects.importLatex(zip, "My doc"), "POST", "/api/projects/import-latex?name=My%20doc", "application/octet-stream"],
    [() => api.projects.importLatex(zip, undefined, "a/b.tex"), "POST", "/api/projects/import-latex?document=a%2Fb.tex", "application/octet-stream"],
    [() => api.files.upload("p", "a b.png", zip), "PUT", "/api/projects/p/upload/a%20b.png", "application/octet-stream"],
    [
      () => api.files.upload("p", "a.png", zip, { overwrite: true }),
      "PUT",
      "/api/projects/p/upload/a.png?overwrite=1",
      "application/octet-stream",
    ],
  ])("%s sends the raw bytes", async (call, method, path, type) => {
    await call();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(path, {
      method,
      credentials: "include",
      headers: { "Content-Type": type },
      body: zip,
    });
  });

  it.each([
    ["request", () => api.projects.get("p")],
    ["upload", () => api.files.upload("p", "a.png", zip)],
  ])("%s throws an ApiError with the server's message, or a plain one", async (_name, call) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "Taken", code: "exists" }), { status: 409 }));
    await expect(call()).rejects.toMatchObject({ name: "ApiError", message: "Taken", status: 409, code: "exists" });
    fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 502, statusText: "Bad Gateway" }));
    await expect(call()).rejects.toMatchObject({ message: "Bad Gateway", status: 502, code: undefined });
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    await expect(call()).rejects.toEqual(new ApiError("Request failed: 500", 500));
  });
});
