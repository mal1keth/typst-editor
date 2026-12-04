import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import app from "../src/app.js";
import { db, schema } from "../src/db/index.js";
import * as jwt from "../src/lib/jwt.js";
import { createUser, tokenFor } from "./helpers.js";

type FetchMock = ReturnType<typeof vi.fn>;
let fetchMock: FetchMock;
let nextGithubId = 1000;

function stubGithub(user: { id: number; login: string }) {
  fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://github.com/login/oauth/access_token")) {
      return Response.json({ access_token: "gho_fake_token" });
    }
    if (url.startsWith("https://api.github.com/user")) {
      return Response.json({
        id: user.id,
        login: user.login,
        name: null,
        avatar_url: "https://example.invalid/a.png",
        email: null,
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
}

beforeEach(() => {
  stubGithub({ id: nextGithubId, login: `gh-user-${nextGithubId}` });
  nextGithubId++;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function callback(state: string, cookies: Record<string, string>) {
  const cookie = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  return app.request(`/api/auth/github/callback?code=abc&state=${state}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
}

/** Parse Set-Cookie headers into name -> value (empty value = cleared). */
function setCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const idx = pair.indexOf("=");
    out[pair.slice(0, idx)] = pair.slice(idx + 1);
  }
  return out;
}

async function getUser(id: string) {
  return db.query.users.findFirst({ where: eq(schema.users.id, id) });
}

describe("GitHub callback state check", () => {
  it("rejects a callback with no oauth_state cookie, without contacting GitHub", async () => {
    const res = await callback("s1", {});
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a mismatched state, without contacting GitHub", async () => {
    const res = await callback("attacker-state", { oauth_state: "real-state" });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a state that is a prefix of the cookie (different length)", async () => {
    const res = await callback("real", { oauth_state: "real-state" });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a matching state, logs in, and clears oauth_state", async () => {
    const res = await callback("good-state", { oauth_state: "good-state" });
    expect(res.status).toBe(302);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const cookies = setCookies(res);
    expect(cookies.oauth_state).toBe("");
    expect(cookies.token).toBeTruthy();
    const session = await jwt.verifyToken(cookies.token);
    expect(session?.userId).toBeTruthy();
    const user = await getUser(session!.userId);
    expect(user?.authProvider).toBe("github");
    expect(user?.githubAccessToken).toBe("gho_fake_token");
  });
});

describe("connect-GitHub flow", () => {
  it("rejects a forged plain user-ID connect cookie and leaves the victim untouched", async () => {
    const victim = await createUser("Victim");
    const before = await getUser(victim);

    for (const name of ["connect_github", "connect_github_user_id"]) {
      const res = await callback("st", { oauth_state: "st", [name]: victim });
      expect(res.status).toBe(400);
    }

    expect(fetchMock).not.toHaveBeenCalled();
    const after = await getUser(victim);
    expect(after).toEqual(before);
    expect(after?.githubAccessToken).toBeNull();
  });

  it("rejects a session JWT placed in the connect cookie", async () => {
    const victim = await createUser("Victim2");
    const sessionJwt = await tokenFor(victim);
    const res = await callback("st", { oauth_state: "st", connect_github: sessionJwt });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await getUser(victim))?.githubAccessToken).toBeNull();
  });

  it("rejects a connect token bound to a different state", async () => {
    const victim = await createUser("Victim3");
    const token = await jwt.signConnectToken(victim, "other-state");
    const res = await callback("st", { oauth_state: "st", connect_github: token });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await getUser(victim))?.githubAccessToken).toBeNull();
  });

  it("links GitHub to the user with a genuine signed cookie from /connect-github", async () => {
    const userId = await createUser("Linker");
    const start = await app.request("/api/auth/connect-github", {
      headers: { Cookie: `token=${await tokenFor(userId)}` },
    });
    expect(start.status).toBe(302);
    const issued = setCookies(start);
    expect(issued.connect_github).toBeTruthy();
    expect(issued.connect_github).not.toBe(userId);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    expect(issued.oauth_state).toBe(state);

    const res = await callback(state, {
      oauth_state: issued.oauth_state,
      connect_github: issued.connect_github,
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?github_connected=true");
    const cleared = setCookies(res);
    expect(cleared.connect_github).toBe("");
    expect(cleared.oauth_state).toBe("");

    const user = await getUser(userId);
    expect(user?.githubAccessToken).toBe("gho_fake_token");
    expect(user?.githubLogin).toMatch(/^gh-user-/);
  });

  it("/github clears any stale connect cookie", async () => {
    const res = await app.request("/api/auth/github");
    expect(res.status).toBe(302);
    expect(setCookies(res).connect_github).toBe("");
  });
});

describe("token purposes are not interchangeable", () => {
  it("requireAuth rejects a connect token as a session", async () => {
    const userId = await createUser("U");
    const connectToken = await jwt.signConnectToken(userId, "st");
    const res = await app.request("/api/auth/me", {
      headers: { Cookie: `token=${connectToken}` },
    });
    expect(res.status).toBe(401);
    expect(await jwt.verifyToken(connectToken)).toBeNull();
  });

  it("verifyConnectToken rejects a session token and accepts its own", async () => {
    const userId = await createUser("U2");
    expect(await jwt.verifyConnectToken(await tokenFor(userId))).toBeNull();
    expect(await jwt.verifyConnectToken(await jwt.signConnectToken(userId, "st"))).toEqual({
      userId,
      state: "st",
    });
  });
});
