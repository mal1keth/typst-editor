import { describe, it, expect } from "vitest";
import { existsSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { nanoid } from "nanoid";
import {
  InvalidPathError,
  resolveProjectPath,
  isValidProjectId,
  writeProjectFile,
  readProjectFile,
  listProjectFiles,
  ensureProjectDir,
  createProjectDirectory,
  copyProjectDir,
  readProjectFileBinary,
} from "../src/lib/storage.js";

const projectsDir = () => join(process.env.DATA_DIR!, "projects");

describe("resolveProjectPath: project IDs", () => {
  const bad = ["../x", "a/b", "", "..", "abc%2F", ".", "a\\b", "a b", "a\0b", "x".repeat(200)];
  for (const id of bad) {
    it(`rejects project id ${JSON.stringify(id.length > 20 ? id.slice(0, 20) + "…" : id)}`, () => {
      expect(() => resolveProjectPath(id)).toThrow(InvalidPathError);
      expect(() => resolveProjectPath(id, "main.typ")).toThrow(InvalidPathError);
      expect(isValidProjectId(id)).toBe(false);
    });
  }

  it("accepts a valid nanoid", () => {
    const id = nanoid();
    expect(isValidProjectId(id)).toBe(true);
    expect(resolveProjectPath(id)).toBe(join(projectsDir(), id));
  });

  it("accepts nanoid alphabet characters _ and -", () => {
    expect(resolveProjectPath("a_b-C9")).toBe(join(projectsDir(), "a_b-C9"));
  });
});

describe("resolveProjectPath: file paths", () => {
  const id = nanoid();
  const bad = [
    "../x",
    "a/../../x",
    "a/../b", // ".." segment, even if it would stay inside
    "/etc/passwd",
    "\\etc\\passwd",
    "C:\\Windows\\win.ini",
    "c:/x",
    "a\0b",
    "..\\x",
    "a\\..\\..\\x",
    "..",
    "",
    ".", // resolves to the project dir itself, not a file
  ];
  for (const p of bad) {
    it(`rejects file path ${JSON.stringify(p)}`, () => {
      expect(() => resolveProjectPath(id, p)).toThrow(InvalidPathError);
    });
  }

  const good = ["notes..old.typ", "dir/file.typ", "a/b..c/d.typ", "...typ", "main.typ"];
  for (const p of good) {
    it(`accepts file path ${JSON.stringify(p)} unchanged`, () => {
      const full = resolveProjectPath(id, p);
      expect(full).toBe(join(projectsDir(), id, p));
      expect(full.startsWith(join(projectsDir(), id) + sep)).toBe(true);
    });
  }
});

describe("storage functions use the helper", () => {
  it("round-trips notes..old.typ with its name intact", () => {
    const id = nanoid();
    ensureProjectDir(id);
    writeProjectFile(id, "notes..old.typ", "dots inside a name");
    expect(readProjectFile(id, "notes..old.typ")).toBe("dots inside a name");
    expect(existsSync(join(projectsDir(), id, "notes..old.typ"))).toBe(true);
    expect(existsSync(join(projectsDir(), id, "notesold.typ"))).toBe(false);
    expect(listProjectFiles(id).map((f) => f.path)).toContain("notes..old.typ");
  });

  it("round-trips a/b..c/d.typ", () => {
    const id = nanoid();
    writeProjectFile(id, "a/b..c/d.typ", "nested");
    expect(readProjectFile(id, "a/b..c/d.typ")).toBe("nested");
    expect(readdirSync(join(projectsDir(), id, "a"))).toEqual(["b..c"]);
  });

  it("refuses to write or read outside the project dir", () => {
    const id = nanoid();
    ensureProjectDir(id);
    expect(() => writeProjectFile(id, "../../escaped.txt", "x")).toThrow(InvalidPathError);
    expect(existsSync(join(process.env.DATA_DIR!, "escaped.txt"))).toBe(false);
    expect(() => readProjectFile(id, "../../db.sqlite")).toThrow(InvalidPathError);
    expect(() => readProjectFile("..", "db.sqlite")).toThrow(InvalidPathError);
    expect(() => ensureProjectDir("../escaped")).toThrow(InvalidPathError);
    expect(() => listProjectFiles("..")).toThrow(InvalidPathError);
  });

  it("createProjectDirectory creates a directory via the helper", () => {
    const id = nanoid();
    createProjectDirectory(id, "chapters/one");
    expect(existsSync(join(projectsDir(), id, "chapters", "one"))).toBe(true);
    expect(() => createProjectDirectory(id, "../../evil")).toThrow(InvalidPathError);
    expect(existsSync(join(process.env.DATA_DIR!, "evil"))).toBe(false);
  });
});

describe("copyProjectDir", () => {
  it("copies every file and directory byte-exact", () => {
    const from = nanoid();
    const to = nanoid();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x0a]);
    writeProjectFile(from, "main.typ", "= Hi");
    writeProjectFile(from, "img/logo.png", bytes);
    createProjectDirectory(from, "empty");

    copyProjectDir(from, to);

    expect(readProjectFile(to, "main.typ")).toBe("= Hi");
    expect(Buffer.compare(readProjectFileBinary(to, "img/logo.png")!, bytes)).toBe(0);
    expect(listProjectFiles(to).map((f) => [f.path, f.isDirectory]).sort()).toEqual(
      listProjectFiles(from).map((f) => [f.path, f.isDirectory]).sort(),
    );
    // The copy is independent of the source.
    writeProjectFile(to, "main.typ", "= Changed");
    expect(readProjectFile(from, "main.typ")).toBe("= Hi");
  });

  it("refuses an existing target and leaves it untouched", () => {
    const from = nanoid();
    const to = nanoid();
    writeProjectFile(from, "main.typ", "source");
    writeProjectFile(to, "main.typ", "target");
    expect(() => copyProjectDir(from, to)).toThrow();
    expect(readProjectFile(to, "main.typ")).toBe("target");
  });

  it("refuses a missing source and unsafe IDs", () => {
    const to = nanoid();
    expect(() => copyProjectDir(nanoid(), to)).toThrow();
    expect(existsSync(join(projectsDir(), to))).toBe(false);
    expect(() => copyProjectDir("..", nanoid())).toThrow(InvalidPathError);
    const from = nanoid();
    ensureProjectDir(from);
    expect(() => copyProjectDir(from, "../escaped")).toThrow(InvalidPathError);
  });
});
