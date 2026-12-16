import { describe, it, expect, beforeAll } from "vitest";
import app, { MAX_REQUEST_BODY_BYTES } from "../src/app.js";
import { authCookie, createProject, createUser } from "./helpers.js";

let projectId: string;
let cookie: string;

beforeAll(async () => {
  const owner = await createUser("Owner");
  projectId = await createProject(owner);
  cookie = await authCookie(owner);
});

const MiB = 1024 * 1024;

async function expect413(res: Response) {
  expect(res.status).toBe(413);
  expect(res.headers.get("content-type")).toMatch(/application\/json/);
  expect(typeof ((await res.json()) as { error?: unknown }).error).toBe("string");
}

describe("request body size limit", () => {
  it("is 10 MiB", () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(10 * MiB);
  });

  it("rejects an oversized PUT that declares Content-Length", async () => {
    const body = JSON.stringify({ content: "x".repeat(MAX_REQUEST_BODY_BYTES + 1) });
    const res = await app.request(`/api/projects/${projectId}/files/huge.typ`, {
      method: "PUT",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      },
      body,
    });
    await expect413(res);
    const get = await app.request(`/api/projects/${projectId}/files/huge.typ`, {
      headers: { Cookie: cookie },
    });
    expect(get.status).toBe(404);
  });

  it("rejects an oversized streamed POST without Content-Length", async () => {
    const chunk = new TextEncoder().encode("a".repeat(MiB));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 12) return controller.close();
        sent++;
        controller.enqueue(chunk);
      },
    });
    const res = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked" },
      body: stream,
      // @ts-expect-error -- Node's fetch requires duplex for stream bodies
      duplex: "half",
    });
    await expect413(res);
  });

  it("still accepts a 1 MiB file save", async () => {
    const content = "= Big\n" + "lorem ipsum ".repeat(MiB / 12);
    const res = await app.request(`/api/projects/${projectId}/files/big.typ`, {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    expect(res.status).toBe(200);
    const get = await app.request(`/api/projects/${projectId}/files/big.typ`, {
      headers: { Cookie: cookie },
    });
    expect(((await get.json()) as { content: string }).content).toBe(content);
  });
});
