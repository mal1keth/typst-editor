import { describe, it, expect, beforeAll } from "vitest";
import app from "../src/app.js";
import { writeProjectFile } from "../src/lib/storage.js";
import { contentDisposition } from "../src/lib/content-disposition.js";
import { authCookie, createProject, createUser } from "./helpers.js";

let projectId: string;
let cookie: string;

beforeAll(async () => {
  const owner = await createUser();
  projectId = await createProject(owner);
  cookie = await authCookie(owner);
});

function download(name: string) {
  return app.request(
    `/api/projects/${projectId}/download/${encodeURIComponent(name)}`,
    { headers: { Cookie: cookie } }
  );
}

/** Extract filename="..." (quoted-string) and filename*=UTF-8''... */
function parse(header: string) {
  const ascii = /(?:^|;\s*)filename="([^"]*)"/.exec(header)?.[1];
  const ext = /(?:^|;\s*)filename\*=UTF-8''([^;\s]+)/.exec(header)?.[1];
  return { ascii, ext };
}

describe("contentDisposition()", () => {
  it("strips quotes, backslashes and control chars from the ASCII fallback", () => {
    const h = contentDisposition('a"b\\c\r\nd\te\x00f\x7fg.typ');
    // eslint-disable-next-line no-control-regex -- asserting no control characters remain
    expect(h).not.toMatch(/[\r\n\x00-\x1f\x7f]/);
    const { ascii } = parse(h);
    expect(ascii).toBe("abcdefg.typ");
  });

  it("adds an RFC 5987 filename* parameter that round-trips non-ASCII", () => {
    const name = "naïve \"résumé\" (v2)*'.typ";
    const h = contentDisposition(name);
    const { ascii, ext } = parse(h);
    expect(ascii).toBeDefined();
    expect(ascii).toMatch(/^[\x20-\x7e]*$/);
    expect(ascii).not.toContain('"');
    expect(ext).toBeDefined();
    // attr-char only (RFC 5987): no quotes, parens, asterisks or apostrophes left raw
    expect(ext).toMatch(/^[A-Za-z0-9!#$&+\-.^_`|~%]+$/);
    expect(decodeURIComponent(ext!)).toBe(name);
  });

  it("falls back to a placeholder when nothing printable is left", () => {
    const { ascii } = parse(contentDisposition('""\r\n'));
    expect(ascii).toBe("download");
  });
});

describe("GET /download Content-Disposition", () => {
  it("handles a name with a double quote and non-ASCII characters", async () => {
    const name = 'my "quoted" ü.typ';
    writeProjectFile(projectId, name, "content");
    const res = await download(name);
    expect(res.status).toBe(200);
    const header = res.headers.get("content-disposition")!;
    expect(header.startsWith("attachment;")).toBe(true);
    const { ascii, ext } = parse(header);
    expect(ascii).not.toContain('"');
    expect(ascii).toMatch(/^[\x20-\x7e]*$/);
    expect(decodeURIComponent(ext!)).toBe(name);
    expect(await res.text()).toBe("content");
  });

  it("does not let CR/LF in a file name reach the response headers", async () => {
    // Hono's `*` wildcard does not match a decoded CR/LF, so today this
    // request 404s before the header is built. Either way: no 500, no
    // injected headers, and no raw CR/LF in Content-Disposition.
    const name = "evil\r\nSet-Cookie: pwned=1\r\nX-Injected: yes.typ";
    writeProjectFile(projectId, name, "content");
    const res = await download(name);
    expect([200, 404]).toContain(res.status);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-injected")).toBeNull();
    const header = res.headers.get("content-disposition");
    if (header !== null) {
      expect(header).not.toMatch(/[\r\n]/);
      expect(decodeURIComponent(parse(header).ext!)).toBe(name);
    }
  });

  it("strips other control characters (tab, ESC) that do reach the route", async () => {
    const name = "tab\there\x1besc.typ";
    writeProjectFile(projectId, name, "content");
    const res = await download(name);
    expect(res.status).toBe(200);
    const header = res.headers.get("content-disposition")!;
    // eslint-disable-next-line no-control-regex -- asserting no control characters remain
    expect(header).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(parse(header).ascii).toBe("tabhereesc.typ");
    expect(decodeURIComponent(parse(header).ext!)).toBe(name);
  });

  it("uses only the last path segment as the file name", async () => {
    writeProjectFile(projectId, "dir/sub.typ", "x");
    const res = await download("dir/sub.typ");
    expect(parse(res.headers.get("content-disposition")!).ascii).toBe("sub.typ");
  });
});
