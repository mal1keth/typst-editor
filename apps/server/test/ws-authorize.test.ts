import { describe, it, expect, beforeAll } from "vitest";
import { authorizeWsConnection } from "../src/ws/authorize.js";
import {
  addCollaborator,
  createProject,
  createShareLink,
  createUser,
  tokenFor,
} from "./helpers.js";

let ownerId: string;
let projectId: string;
let otherProjectId: string;
let ownerToken: string;
let writeCollabId: string;
let writeCollabToken: string;
let readCollabId: string;
let readCollabToken: string;
let strangerId: string;
let strangerToken: string;
let readLink: string;
let writeLink: string;
let otherProjectLink: string;

const FILE = "main.typ";
const past = new Date(Date.now() - 60_000).toISOString();
const future = new Date(Date.now() + 3_600_000).toISOString();

beforeAll(async () => {
  ownerId = await createUser("Owner");
  projectId = await createProject(ownerId);
  otherProjectId = await createProject(ownerId);
  ownerToken = await tokenFor(ownerId);

  writeCollabId = await createUser("Writer");
  await addCollaborator(projectId, writeCollabId, "write");
  writeCollabToken = await tokenFor(writeCollabId);

  readCollabId = await createUser("Reader");
  await addCollaborator(projectId, readCollabId, "read");
  readCollabToken = await tokenFor(readCollabId);

  strangerId = await createUser("Stranger");
  strangerToken = await tokenFor(strangerId);

  readLink = await createShareLink(projectId, ownerId, { permission: "read" });
  writeLink = await createShareLink(projectId, ownerId, { permission: "write" });
  otherProjectLink = await createShareLink(otherProjectId, ownerId, { permission: "write" });
});

const auth = (o: { projectId?: string; filePath?: string; token?: string; shareToken?: string }) =>
  authorizeWsConnection({ projectId, filePath: FILE, ...o });

describe("authorizeWsConnection: JWT", () => {
  it("owner gets owner with user info", async () => {
    const r = await auth({ token: ownerToken });
    expect(r?.permission).toBe("owner");
    expect(r?.userInfo).toMatchObject({ userId: ownerId, displayName: "Owner" });
  });

  it("write collaborator gets write", async () => {
    const r = await auth({ token: writeCollabToken });
    expect(r?.permission).toBe("write");
    expect(r?.userInfo?.userId).toBe(writeCollabId);
  });

  it("read collaborator gets read", async () => {
    const r = await auth({ token: readCollabToken });
    expect(r?.permission).toBe("read");
    expect(r?.userInfo?.userId).toBe(readCollabId);
  });

  it("stranger with a valid JWT and no share token is denied", async () => {
    expect(await auth({ token: strangerToken })).toBeNull();
  });

  it("no credentials at all is denied", async () => {
    expect(await auth({})).toBeNull();
  });

  it("garbage JWT and no share token is denied", async () => {
    expect(await auth({ token: "not-a-jwt" })).toBeNull();
  });
});

describe("authorizeWsConnection: share tokens", () => {
  it("anonymous + read share token gets read, no user info", async () => {
    const r = await auth({ shareToken: readLink });
    expect(r).toEqual({ permission: "read", userInfo: null });
  });

  it("anonymous + write share token gets write", async () => {
    const r = await auth({ shareToken: writeLink });
    expect(r).toEqual({ permission: "write", userInfo: null });
  });

  it("share token for a different project is denied", async () => {
    expect(await auth({ shareToken: otherProjectLink })).toBeNull();
  });

  it("unknown share token is denied", async () => {
    expect(await auth({ shareToken: "nope" })).toBeNull();
  });

  it("inactive share token is denied", async () => {
    const t = await createShareLink(projectId, ownerId, { isActive: false });
    expect(await auth({ shareToken: t })).toBeNull();
  });

  it("expired share token is denied", async () => {
    const t = await createShareLink(projectId, ownerId, { expiresAt: past });
    expect(await auth({ shareToken: t })).toBeNull();
  });

  it("not-yet-expired share token is allowed", async () => {
    const t = await createShareLink(projectId, ownerId, { expiresAt: future });
    expect((await auth({ shareToken: t }))?.permission).toBe("read");
  });

  it("share token at maxUses is denied", async () => {
    const t = await createShareLink(projectId, ownerId, { maxUses: 2, useCount: 2 });
    expect(await auth({ shareToken: t })).toBeNull();
  });

  it("share token under maxUses is allowed", async () => {
    const t = await createShareLink(projectId, ownerId, { maxUses: 2, useCount: 1 });
    expect((await auth({ shareToken: t }))?.permission).toBe("read");
  });

  it("stranger with JWT + valid share token gets the link permission and keeps user info", async () => {
    const r = await auth({ token: strangerToken, shareToken: writeLink });
    expect(r?.permission).toBe("write");
    expect(r?.userInfo?.userId).toBe(strangerId);
  });

  it("stranger with JWT + share token for another project is denied", async () => {
    expect(await auth({ token: strangerToken, shareToken: otherProjectLink })).toBeNull();
  });

  it("read collaborator + write share token gets the higher (write)", async () => {
    const r = await auth({ token: readCollabToken, shareToken: writeLink });
    expect(r?.permission).toBe("write");
    expect(r?.userInfo?.userId).toBe(readCollabId);
  });

  it("write collaborator + read share token keeps write", async () => {
    expect((await auth({ token: writeCollabToken, shareToken: readLink }))?.permission).toBe("write");
  });

  it("owner + read share token stays owner", async () => {
    expect((await auth({ token: ownerToken, shareToken: readLink }))?.permission).toBe("owner");
  });

  it("invalid JWT + valid share token gets link permission with null user info", async () => {
    const r = await auth({ token: "expired.or.invalid", shareToken: readLink });
    expect(r).toEqual({ permission: "read", userInfo: null });
  });
});

describe("authorizeWsConnection: project and path validation", () => {
  it("nonexistent project is denied even for a valid user", async () => {
    expect(await auth({ projectId: "doesNotExist123", token: ownerToken })).toBeNull();
  });

  for (const bad of ["../", "..", "../x", "a/b", "", "abc%2F", "..\\x", "x".repeat(65)]) {
    it(`invalid project id ${JSON.stringify(bad.slice(0, 20))} is denied (owner JWT + share token)`, async () => {
      expect(
        await auth({ projectId: bad, token: ownerToken, shareToken: readLink })
      ).toBeNull();
    });
  }

  for (const bad of ["../../db.sqlite", "a/../../x", "/etc/passwd", "a\0b", "..\\x", "", ".."]) {
    it(`invalid file path ${JSON.stringify(bad)} is denied for the owner`, async () => {
      expect(await auth({ filePath: bad, token: ownerToken })).toBeNull();
    });
  }

  it("a dotted file name is fine", async () => {
    expect((await auth({ filePath: "notes..old.typ", token: ownerToken }))?.permission).toBe("owner");
  });
});
