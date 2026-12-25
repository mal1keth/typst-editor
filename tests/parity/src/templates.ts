import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { createProject, type Db } from "./db.js";
import { request, sessionCookie, type Res } from "./http.js";
import type { TestServer } from "./server.js";
import { newIp } from "./util.js";

export interface Made {
  id: string;
  slug: string;
  name: string;
}

let n = 0;
/** A project that is (or was) a template, with its files' rows. */
export function makeTemplate(
  server: TestServer,
  db: Db,
  owner: string,
  files: Record<string, string | Buffer> = { "main.typ": '#import "lib.typ": *\n= Invoice', "lib.typ": "#let x = 1" },
  isTemplate = true,
): Made {
  n++;
  const slug = `tpl-${n}`;
  const name = `Template ${n}`;
  const id = createProject(server, db, owner, files, {
    name,
    isTemplate,
    templateSlug: slug,
    templateCategory: "legal",
    templateDescription: `Description ${n}`,
    templateOrder: n,
    templateUpdated: "2026-12",
  });
  for (const [path, content] of Object.entries(files)) {
    db.prepare(
      "INSERT INTO project_files (id, project_id, path, is_directory, size_bytes) VALUES (?, ?, ?, 0, ?)",
    ).run(randomUUID(), id, path, Buffer.byteLength(content));
  }
  return { id, slug, name };
}

export function copy(server: TestServer, slug: string, opts: { cookie?: string; ip?: string } = {}): Promise<Res> {
  return request(server, "POST", `/api/templates/${slug}/copy`, {
    cookie: opts.cookie,
    headers: { "x-real-ip": opts.ip ?? newIp() },
  });
}

export async function copyAsNewGuest(
  server: TestServer,
  db: Db,
  slug: string,
): Promise<{ cookie: string; projectId: string; userId: string }> {
  const res = await copy(server, slug);
  expect(res.status).toBe(201);
  const { projectId } = res.json<{ projectId: string }>();
  const { owner_id } = db.prepare("SELECT owner_id FROM projects WHERE id = ?").get(projectId) as { owner_id: string };
  return { cookie: sessionCookie(res)!, projectId, userId: owner_id };
}
