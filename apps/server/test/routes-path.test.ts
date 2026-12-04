import { describe, it, expect, beforeAll } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import app from "../src/app.js";
import {
  authCookie,
  createProject,
  createShareLink,
  createUser,
} from "./helpers.js";

let projectId: string;
let cookie: string;
let shareToken: string;
const secretPath = () => join(process.env.DATA_DIR!, "secret.txt");

beforeAll(async () => {
  const owner = await createUser("Owner");
  projectId = await createProject(owner);
  cookie = await authCookie(owner);
  shareToken = await createShareLink(projectId, owner, { permission: "read" });
  writeFileSync(secretPath(), "TOP SECRET");
});

function req(method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: {
      Cookie: cookie,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function expect400(res: Response) {
  expect(res.status).toBe(400);
  expect(res.headers.get("content-type")).toMatch(/application\/json/);
  const json = (await res.json()) as { error?: string };
  expect(typeof json.error).toBe("string");
  const text = JSON.stringify(json);
  expect(text).not.toContain("TOP SECRET");
}

const traversals = [
  "..%2F..%2Fsecret.txt",
  "..%2F..%2Fdb.sqlite",
  "a%2F..%2F..%2F..%2Fsecret.txt",
  "..%5C..%5Csecret.txt",
  "%2Fetc%2Fpasswd",
  "a%00b.typ",
];

describe("file routes reject malformed percent-encoding with 400", () => {
  for (const bad of ["bad%E0%A4%A.typ", "%zz.typ", "50%.typ"]) {
    it(`GET shared/:token/files/${bad}`, async () => {
      const res = await app.request(`/api/shared/${shareToken}/files/${bad}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid path" });
    });
  }
});

describe("file routes reject traversal with 400", () => {
  for (const t of traversals) {
    it(`GET files/${t}`, async () => {
      await expect400(await req("GET", `/api/projects/${projectId}/files/${t}`));
    });

    it(`GET download/${t}`, async () => {
      await expect400(await req("GET", `/api/projects/${projectId}/download/${t}`));
    });

    it(`GET shared/:token/files/${t}`, async () => {
      await expect400(await app.request(`/api/shared/${shareToken}/files/${t}`));
    });

    it(`PUT files/${t} does not write outside the project`, async () => {
      await expect400(
        await req("PUT", `/api/projects/${projectId}/files/${t}`, { content: "pwned" })
      );
      expect(readFileSync(secretPath(), "utf-8")).toBe("TOP SECRET");
    });

    it(`DELETE files/${t} does not delete outside the project`, async () => {
      await expect400(await req("DELETE", `/api/projects/${projectId}/files/${t}`));
      expect(existsSync(secretPath())).toBe(true);
    });
  }

  it("POST files with a traversal path (file) is 400 and writes nothing", async () => {
    await expect400(
      await req("POST", `/api/projects/${projectId}/files`, {
        path: "../../created.typ",
        content: "x",
      })
    );
    expect(existsSync(join(process.env.DATA_DIR!, "created.typ"))).toBe(false);
  });

  it("POST files with a traversal path (directory) is 400 and creates nothing", async () => {
    await expect400(
      await req("POST", `/api/projects/${projectId}/files`, {
        path: "../../createddir",
        isDirectory: true,
      })
    );
    expect(existsSync(join(process.env.DATA_DIR!, "createddir"))).toBe(false);
  });

  it("POST files with an absolute path is 400", async () => {
    await expect400(
      await req("POST", `/api/projects/${projectId}/files`, {
        path: "/tmp/abs.typ",
        content: "x",
      })
    );
  });
});

describe("legitimate names keep working", () => {
  it("PUT then GET notes..old.typ round-trips with the name intact", async () => {
    const put = await req("PUT", `/api/projects/${projectId}/files/notes..old.typ`, {
      content: "hello dots",
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ ok: true, path: "notes..old.typ" });

    const get = await req("GET", `/api/projects/${projectId}/files/notes..old.typ`);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ path: "notes..old.typ", content: "hello dots" });

    const proj = await req("GET", `/api/projects/${projectId}`);
    const body = (await proj.json()) as { files: Array<{ path: string }> };
    expect(body.files.map((f) => f.path)).toContain("notes..old.typ");
    expect(body.files.map((f) => f.path)).not.toContain("notesold.typ");
  });

  it("POST creates a directory inside the project", async () => {
    const res = await req("POST", `/api/projects/${projectId}/files`, {
      path: "chapters",
      isDirectory: true,
    });
    expect(res.status).toBe(201);
    expect(existsSync(join(process.env.DATA_DIR!, "projects", projectId, "chapters"))).toBe(true);
  });
});
