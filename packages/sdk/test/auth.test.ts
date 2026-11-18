import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createClient } from "../src";
import { AUTH_ROUTES, authPath, type AuthRoute } from "../src/auth/routes";
import { signAccess, signRefresh } from "../src/auth/tokens";
import { cookieHeader, lastEmail } from "./helpers";

// The test Worker serves https://test. The Auth DO sends the sign-in email
// from the mailbox orders@shop.example, and the links go to
// https://shop.example.

const ORIGIN = "https://test";
const SECRET = env.DURABASE_AUTH_SECRET;

function freshEmail(): string {
  return `${crypto.randomUUID().slice(0, 8)}@example.com`;
}

// A call of a REST route of /auth/main. A 2xx answer is the result, and
// each other answer is the error.
async function authCall(route: AuthRoute, params: object = {}, headers: Record<string, string> = {}) {
  const method = AUTH_ROUTES[route];
  const res = await SELF.fetch(`${ORIGIN}${authPath("main", route)}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body: method === "POST" ? JSON.stringify(params) : undefined,
  });
  const json = res.status === 204 ? null : await res.json();
  const body = (res.ok ? { result: json } : { error: json }) as { result?: any; error?: { code: number; message: string; data?: any } };
  return { res, body };
}

async function signIn(email: string): Promise<string> {
  await authCall("otp", { email });
  const { code } = await lastEmail(email);
  const { res } = await authCall("verify", { email, code });
  return cookieHeader(res);
}

async function whoami(cookie: string, origin = ORIGIN) {
  const res = await SELF.fetch(`${ORIGIN}/db/session/rpc/whoami`, {
    method: "POST",
    headers: { cookie, origin },
  });
  return { res, auth: (await res.json()) as unknown };
}

describe("sign-in with a code", () => {
  it("sends one email with a link and a code, and signs in with the code", async () => {
    const email = freshEmail();
    const start = await authCall("otp", { email: email.toUpperCase() });
    expect(start.res.status).toBe(204);

    const { link, code } = await lastEmail(email);
    expect(link).toMatch(/^https:\/\/shop\.example\/auth\/main\/callback\?token=[\w-]{43}$/);
    expect(code).toMatch(/^\d{6}$/);

    const { res, body } = await authCall("verify", { email, code });
    expect(body.result.user).toMatchObject({ email, groups: [] });
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(3);
    for (const c of cookies.slice(0, 2)) expect(c).toMatch(/^__Host-durabase-(access|refresh)=.+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
    expect(cookies[2]).toMatch(/^__Host-durabase-signin=; .*Max-Age=0$/);

    const { auth } = await whoami(cookieHeader(res));
    expect(auth).toEqual({ role: "authenticated", sub: body.result.user.id, email, groups: [] });
  });

  it("refuses a wrong code, and stops the code after 5 wrong tries", async () => {
    const email = freshEmail();
    await authCall("otp", { email });
    const { code } = await lastEmail(email);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      const { body } = await authCall("verify", { email, code: wrong });
      expect(body.error).toMatchObject({ code: -32005, data: { reason: "invalid" } });
    }
    const { body } = await authCall("verify", { email, code });
    expect(body.error).toMatchObject({ code: -32005, data: { reason: "tries" } });
  });

  it("uses a code one time only", async () => {
    const email = freshEmail();
    await authCall("otp", { email });
    const { code } = await lastEmail(email);
    await authCall("verify", { email, code });
    const again = await authCall("verify", { email, code });
    expect(again.body.error).toMatchObject({ data: { reason: "expired" } });
  });

  it("sends 5 emails for one address in one hour, then refuses", async () => {
    const email = freshEmail();
    for (let i = 0; i < 5; i++) expect((await authCall("otp", { email })).body.error).toBeUndefined();
    const sixth = await authCall("otp", { email });
    expect(sixth.body.error).toMatchObject({ code: -32005, data: { reason: "rate-limit" } });
  });

  it("still accepts a sent code after the address has its 5 emails", async () => {
    const email = freshEmail();
    for (let i = 0; i < 5; i++) await authCall("otp", { email });
    const { code } = await lastEmail(email);
    expect((await authCall("otp", { email })).body.error).toMatchObject({ data: { reason: "rate-limit" } });
    expect((await authCall("verify", { email, code })).body.result.user).toMatchObject({ email });
  });

  it("locks the codes of an address after 20 wrong codes in one day", async () => {
    const email = freshEmail();
    for (let round = 0; round < 4; round++) {
      await authCall("otp", { email });
      const { code } = await lastEmail(email);
      const wrong = code === "000000" ? "111111" : "000000";
      for (let i = 0; i < 5; i++) {
        const { body } = await authCall("verify", { email, code: wrong });
        expect(body.error).toMatchObject({ data: { reason: "invalid" } });
      }
    }
    const start = await authCall("otp", { email });
    const { link, code } = await lastEmail(email);
    const { body } = await authCall("verify", { email, code });
    expect(body.error).toMatchObject({ code: -32005, data: { reason: "locked" } });

    // The link of the email still signs in.
    const url = new URL(link);
    const res = await SELF.fetch(`${ORIGIN}${url.pathname}${url.search}`, { redirect: "manual", headers: { cookie: cookieHeader(start.res) } });
    expect((await whoami(cookieHeader(res))).auth).toMatchObject({ role: "authenticated", email });
  });

  it("refuses a sign-in from a page of another site", async () => {
    const { res } = await authCall("otp", { email: freshEmail() }, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });

  it("sends the method of the route in Allow with a 405", async () => {
    const res = await SELF.fetch(`${ORIGIN}${authPath("main", "otp")}`, { headers: { origin: ORIGIN } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(await res.json()).toEqual({ code: -32600, message: "use POST for /auth/main/otp" });
  });

  it("answers an unknown route with 404 and the list of the routes", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/main/nope`, { headers: { origin: ORIGIN } });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: number; message: string };
    expect(body.code).toBe(-32601);
    expect(body.message).toMatch(/^no route \/auth\/main\/nope\. Use /);
    for (const route of Object.keys(AUTH_ROUTES)) expect(body.message).toContain(route);
  });
});

describe("sign-in with the link", () => {
  it("sets the cookies and goes to the next path", async () => {
    const email = freshEmail();
    const start = await authCall("otp", { email, next: "/orders" });
    const browser = { cookie: cookieHeader(start.res) };
    const { link } = await lastEmail(email);
    const url = new URL(link);
    expect(url.searchParams.get("next")).toBe("/orders");
    const res = await SELF.fetch(`${ORIGIN}${url.pathname}${url.search}`, { redirect: "manual", headers: browser });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/orders");
    expect((await whoami(cookieHeader(res))).auth).toMatchObject({ role: "authenticated", email });

    const again = await SELF.fetch(`${ORIGIN}${url.pathname}${url.search}`, { redirect: "manual", headers: browser });
    expect(again.headers.get("location")).toBe("/orders?auth_error=invalid");
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it("leaves a next path of another site out of the link", async () => {
    const email = freshEmail();
    await authCall("otp", { email, next: "//evil.example" });
    const { link } = await lastEmail(email);
    expect(new URL(link).searchParams.has("next")).toBe(false);
  });

  it("leaves a next path with a control character out of the link", async () => {
    const email = freshEmail();
    await authCall("otp", { email, next: "/\t/evil.example" });
    const { link } = await lastEmail(email);
    expect(new URL(link).searchParams.has("next")).toBe(false);
  });

  it("goes only to a path on this site", async () => {
    for (const next of ["//evil.example", "/%09/evil.example", "/%0A/evil.example", "/%5Cevil.example", "https://evil.example/"]) {
      const res = await SELF.fetch(`${ORIGIN}/auth/main/callback?token=x&next=${next}`, { redirect: "manual" });
      expect(res.headers.get("location")).toBe("/?auth_error=browser");
    }
  });

  it("keeps the query and the hash of the next path", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/main/callback?token=x&next=${encodeURIComponent("/orders?tab=open#top")}`, { redirect: "manual" });
    expect(res.headers.get("location")).toBe("/orders?tab=open&auth_error=browser#top");
  });

  it("signs in only the browser that asked for the link", async () => {
    const email = freshEmail();
    const start = await authCall("otp", { email });
    const signIn = start.res.headers.getSetCookie();
    expect(signIn).toHaveLength(1);
    expect(signIn[0]).toMatch(/^__Host-durabase-signin=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
    const { link } = await lastEmail(email);
    const url = new URL(link);
    const open = (cookie?: string) =>
      SELF.fetch(`${ORIGIN}${url.pathname}${url.search}`, { redirect: "manual", headers: cookie ? { cookie } : {} });

    // The browser of an attacker's victim has no cookie, or the cookie of another sign-in.
    const none = await open();
    expect(none.headers.get("location")).toBe("/?auth_error=browser");
    expect(none.headers.getSetCookie()).toEqual([]);
    const other = await authCall("otp", { email: freshEmail() });
    const wrong = await open(cookieHeader(other.res));
    expect(wrong.headers.get("location")).toBe("/?auth_error=invalid");
    expect(wrong.headers.getSetCookie()).toEqual([]);

    const res = await open(cookieHeader(start.res));
    expect(res.headers.get("location")).toBe("/");
    expect((await whoami(cookieHeader(res))).auth).toMatchObject({ role: "authenticated", email });
  });

  it("keeps the cookie of the browser for a second email", async () => {
    const email = freshEmail();
    const first = await authCall("otp", { email });
    const cookie = cookieHeader(first.res);
    const { link } = await lastEmail(email);
    const second = await authCall("otp", { email }, { cookie });
    expect(cookieHeader(second.res)).toBe(cookie);
    const url = new URL(link);
    const res = await SELF.fetch(`${ORIGIN}${url.pathname}${url.search}`, { redirect: "manual", headers: { cookie } });
    expect(res.headers.get("location")).toBe("/");
  });
});

describe("the session", () => {
  it("is anon for a POST from another site, and with no cookie", async () => {
    const cookie = await signIn(freshEmail());
    expect((await whoami(cookie, "https://evil.example")).auth).toEqual({ role: "anon" });
    expect((await whoami("")).auth).toEqual({ role: "anon" });
  });

  it("accepts the access token in a Bearer header", async () => {
    const token = await signAccess(SECRET, { id: "u1", email: "a@example.com", groups: ["staff"] }, "s1");
    const res = await SELF.fetch(`${ORIGIN}/db/session/rpc/whoami`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await res.json()).toEqual({ role: "authenticated", sub: "u1", email: "a@example.com", groups: ["staff"] });
  });

  it("refreshes an expired access token with the refresh token", async () => {
    const email = freshEmail();
    const cookie = await signIn(email);
    const refreshOnly = cookie.split("; ").filter((c) => c.startsWith("__Host-durabase-refresh="))[0];

    const first = await whoami(refreshOnly);
    expect(first.auth).toMatchObject({ role: "authenticated", email });
    expect(first.res.headers.getSetCookie()).toHaveLength(2);

    // The same token again, at once: two tabs that refresh together.
    const second = await whoami(refreshOnly);
    expect(second.auth).toMatchObject({ role: "authenticated", email });

    // The next token works, and then the first token is too old.
    const next = cookieHeader(first.res)
      .split("; ")
      .filter((c) => c.startsWith("__Host-durabase-refresh="))[0];
    expect((await whoami(next)).auth).toMatchObject({ role: "authenticated" });
    const old = await whoami(refreshOnly);
    expect(old.auth).toEqual({ role: "anon" });
    expect(old.res.headers.getSetCookie().every((c) => c.includes("Max-Age=0"))).toBe(true);
  });

  it("ends the session when an old refresh token comes back", async () => {
    const cookie = await signIn(freshEmail());
    const stolen = cookie.split("; ").filter((c) => c.startsWith("__Host-durabase-refresh="))[0];
    const first = await whoami(stolen);
    const current = cookieHeader(first.res)
      .split("; ")
      .filter((c) => c.startsWith("__Host-durabase-refresh="))[0];
    const second = await whoami(current);
    const latest = cookieHeader(second.res)
      .split("; ")
      .filter((c) => c.startsWith("__Host-durabase-refresh="))[0];

    // Two steps old: a copy of the token. The session ends for each token.
    expect((await whoami(stolen)).auth).toEqual({ role: "anon" });
    expect((await whoami(latest)).auth).toEqual({ role: "anon" });
  });

  it("keeps the access token for 5 minutes", async () => {
    const token = await signAccess(SECRET, { id: "u1", email: "a@example.com", groups: [] }, "s1");
    const claims = JSON.parse(atob(token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/"))) as { iat: number; exp: number };
    expect(claims.exp - claims.iat).toBe(300);

    const email = freshEmail();
    await authCall("otp", { email });
    const { code } = await lastEmail(email);
    const { res } = await authCall("verify", { email, code });
    expect(res.headers.getSetCookie().find((c) => c.startsWith("__Host-durabase-access="))).toMatch(/Max-Age=300$/);
  });

  it("sends no cookie with a response that a shared cache can keep", async () => {
    const cookie = await signIn(freshEmail());
    const refreshOnly = cookie.split("; ").filter((c) => c.startsWith("__Host-durabase-refresh="))[0];
    const name = `avatars/${crypto.randomUUID().slice(0, 8)}.txt`;
    await createClient("files://media", { env }).upload(name, "public", { contentType: "text/plain" });

    const res = await SELF.fetch(`${ORIGIN}/files/media/${name}`, { headers: { cookie: refreshOnly } });
    expect(await res.text()).toBe("public");
    expect(res.headers.getSetCookie()).toHaveLength(2);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("signs a standard HS256 JWT", async () => {
    const token = await signAccess(SECRET, { id: "u1", email: "a@example.com", groups: [] }, "s1");
    const [header, payload, sig] = token.split(".");
    expect(JSON.parse(atob(header))).toEqual({ alg: "HS256", typ: "JWT" });
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${payload}`)));
    const expected = btoa(String.fromCharCode(...mac)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    expect(sig).toBe(expected);
  });

  it("refuses a refresh token that the server did not sign", async () => {
    const forged = await signRefresh("another-secret-of-32-characters-xx", "s1", 0);
    expect((await whoami(`__Host-durabase-refresh=${forged}`)).auth).toEqual({ role: "anon" });
  });

  it("gets the user, and signs out", async () => {
    const email = freshEmail();
    const cookie = await signIn(email);
    const user = await authCall("user", {}, { cookie });
    expect(user.body.result).toMatchObject({ email, role: "authenticated" });

    const out = await authCall("logout", {}, { cookie });
    expect(out.res.headers.getSetCookie().every((c) => c.includes("Max-Age=0"))).toBe(true);
    const refreshOnly = cookie.split("; ").filter((c) => c.startsWith("__Host-durabase-refresh="))[0];
    expect((await whoami(refreshOnly)).auth).toEqual({ role: "anon" });
  });

  it("carries the groups that the service role sets, after the next refresh", async () => {
    const email = freshEmail();
    const cookie = await signIn(email);
    const { auth } = await whoami(cookie);
    const stub = env.AUTH.get(env.AUTH.idFromName("main"));
    await stub.setGroups((auth as { sub: string }).sub, ["staff"]);
    const refreshOnly = cookie.split("; ").filter((c) => c.startsWith("__Host-durabase-refresh="))[0];
    expect((await whoami(refreshOnly)).auth).toMatchObject({ groups: ["staff"] });
  });
});

describe("the Auth DO", () => {
  it("keeps only hashes of the link and the code", async () => {
    const email = freshEmail();
    await authCall("otp", { email });
    const { link, code } = await lastEmail(email);
    const token = new URL(link).searchParams.get("token")!;
    const rows = await runInDurableObject(env.AUTH.get(env.AUTH.idFromName("main")), (_i, state) =>
      state.storage.sql.exec("SELECT * FROM codes WHERE email = ?", email).toArray(),
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(rows)).not.toContain(code);
  });
});

describe("the client", () => {
  it("signs in and reads rows over HTTP", async () => {
    const jar: string[] = [];
    const fetchWithJar = async (input: RequestInfo, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", ORIGIN);
      if (jar.length) headers.set("cookie", jar.join("; "));
      const res = await SELF.fetch(input, { ...init, headers });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        const name = pair.split("=")[0];
        const i = jar.findIndex((j) => j.startsWith(`${name}=`));
        if (i >= 0) jar.splice(i, 1);
        if (!c.includes("Max-Age=0")) jar.push(pair);
      }
      return res;
    };
    const db = createClient("db://client-test", { origin: ORIGIN, fetch: fetchWithJar });
    const email = freshEmail();
    expect((await db.auth.signInWithOtp({ email })).error).toBeNull();
    const { code } = await lastEmail(email);
    const { data: user } = await db.auth.verifyOtp({ email, code });
    expect(user).toMatchObject({ email, role: "authenticated" });
    expect((await db.auth.getUser()).data).toMatchObject({ email });
    expect((await db.rpc("whoami")).data).toMatchObject({ email });
    await db.auth.signOut();
    expect((await db.auth.getUser()).data).toBeNull();
  });

  it("needs an env for a Mailbox, which has no route", () => {
    expect(() => createClient("mail://orders@shop.example")).toThrow("mail://orders@shop.example needs { env }");
  });

  it("has no session with a binding", async () => {
    const db = createClient("db://shop", { env });
    expect((await db.auth.getUser()).error).toMatchObject({ code: -32600 });
  });
});

describe("sign-in on a local site", () => {
  async function signInAt(origin: string, email: string) {
    const res = await SELF.fetch(`${origin}/auth/main/otp`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    if (res.ok) return {};
    return { error: (await res.json()) as { code: number; message: string } };
  }

  it("logs the code on localhost", async () => {
    const log = vi.spyOn(console, "log");
    const email = freshEmail();
    expect((await signInAt("http://localhost:8787", email)).error).toBeUndefined();
    const { code } = await lastEmail(email);
    expect(log).toHaveBeenCalledWith(`durabase: the sign-in code for ${email} is ${code}`);
    log.mockRestore();
  });

  it("does not log the code on another site", async () => {
    const log = vi.spyOn(console, "log");
    const email = freshEmail();
    expect((await signInAt(ORIGIN, email)).error).toBeUndefined();
    expect(log.mock.calls.flat().join(" ")).not.toContain(email);
    log.mockRestore();
  });

  it("refuses plain http on a site that is not local", async () => {
    const { error } = await signInAt("http://shop.example", freshEmail());
    expect(error?.message).toBe("the session cookies need https. For wrangler dev, add --local-protocol https, or open localhost.");
  });
});
