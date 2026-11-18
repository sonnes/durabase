import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { create, createClient, ErrorCode, studio, type Mailbox } from "../src";
import { signAccess } from "../src/auth/tokens";
import type { Database } from "./durabase.gen";
import { cookieHeader, lastCode } from "./helpers";

// The test Worker serves the studio at https://test/_durabase. The secret
// DURABASE_ADMINS of the test Worker is "boss@shop.example".

const ORIGIN = "https://test";
const SECRET = env.DURABASE_AUTH_SECRET;

async function cookieOf(email: string, groups: string[] = []): Promise<string> {
  const token = await signAccess(SECRET, { id: crypto.randomUUID(), email, groups }, crypto.randomUUID());
  return `__Host-durabase-access=${token}`;
}

async function call<T = any>(cookie: string | undefined, method: string, params: object = {}) {
  const headers: Record<string, string> = { origin: ORIGIN, "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  const res = await SELF.fetch(`${ORIGIN}/_durabase/rpc`, { method: "POST", headers, body: JSON.stringify({ method, params }) });
  const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
  return { status: res.status, ...body };
}

const admin = () => cookieOf("ops@shop.example", ["admin"]);

describe("the studio page", () => {
  it("serves the app at /_durabase", async () => {
    const res = await SELF.fetch(`${ORIGIN}/_durabase`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("<title>Durabase Studio</title>");
  });

  it("sends the method of each route in Allow with a 405", async () => {
    const page = await SELF.fetch(`${ORIGIN}/_durabase`, { method: "POST" });
    expect(page.status).toBe(405);
    expect(page.headers.get("allow")).toBe("GET");
    const rpc = await SELF.fetch(`${ORIGIN}/_durabase/rpc`);
    expect(rpc.status).toBe(405);
    expect(rpc.headers.get("allow")).toBe("POST");
    expect(await rpc.json()).toEqual({ error: { code: -32600, message: "use POST" } });
  });

  it("answers only its own path, and throws for a short secret on it", async () => {
    const short = { ...env, DURABASE_AUTH_SECRET: "x".repeat(31) };
    expect(await studio(new Request(`${ORIGIN}/db/x/t`), short)).toBeUndefined();
    await expect(studio(new Request(`${ORIGIN}/_durabase`), short)).rejects.toThrow("the secret DURABASE_AUTH_SECRET must have 32 characters or more");
  });

  it("signs an admin in and out through the auth routes of its config", async () => {
    const html = await (await SELF.fetch(`${ORIGIN}/_durabase`)).text();
    const json = /<script id="config" type="application\/json">(.*?)<\/script>/s.exec(html)?.[1] ?? "{}";
    const config = JSON.parse(json) as { base: string; auth: Record<string, { method: string; url: string }> };
    const send = (route: string, body?: object, cookie?: string) =>
      SELF.fetch(`${ORIGIN}${config.auth[route].url}`, {
        method: config.auth[route].method,
        headers: { origin: ORIGIN, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });

    const email = "boss@shop.example";
    expect((await send("otp", { email, next: config.base })).status).toBe(204);
    const verified = await send("verify", { email, code: await lastCode(email) });
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ user: { email } });
    const cookie = cookieHeader(verified);
    expect((await call(cookie, "me")).result).toMatchObject({ email });

    expect((await send("logout", undefined, cookie)).status).toBe(204);
  });
});

describe("the admin check", () => {
  it("refuses a call with no session", async () => {
    const out = await call(undefined, "me");
    expect(out.status).toBe(401);
  });

  it("refuses a user who is not an admin", async () => {
    const out = await call(await cookieOf("someone@example.com"), "me");
    expect(out.status).toBe(403);
    expect(out.error?.code).toBe(ErrorCode.Forbidden);
  });

  it("accepts an address of DURABASE_ADMINS, adds the group admin and writes an audit row", async () => {
    const stub = env.AUTH.get(env.AUTH.idFromName("main"));
    // Another test can sign this address in. The user starts with no group.
    const id = await runInDurableObject(stub, (_i, state) => {
      const sql = "INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET groups = '[]' RETURNING id";
      return state.storage.sql.exec<{ id: string }>(sql, crypto.randomUUID(), "boss@shop.example", Date.now()).one().id;
    });
    const token = await signAccess(SECRET, { id, email: "Boss@Shop.example", groups: [] }, crypto.randomUUID());
    const out = await call(`__Host-durabase-access=${token}`, "me");
    expect(out.result).toMatchObject({ email: "boss@shop.example" });
    const row = await runInDurableObject(stub, (_i, state) => ({
      groups: state.storage.sql.exec<{ g: string }>("SELECT groups AS g FROM users WHERE id = ?", id).one().g,
    }));
    expect(JSON.parse(row.groups)).toEqual(["admin"]);
    const audit = await call<{ actor: string; action: string }[]>(await admin(), "audit.list", { uri: "auth://main", path: `users/${id}`, limit: 1 });
    expect(audit.result?.map((a) => [a.actor, a.action])).toEqual([["boss@shop.example", "groups"]]);
  });

  it("gives the error of the grant of the group admin", async () => {
    const out = await call(await cookieOf("boss@shop.example"), "me");
    expect(out.error?.message).toMatch(/^no user: /);
  });

  it("refuses a call from another site", async () => {
    const res = await SELF.fetch(`${ORIGIN}/_durabase/rpc`, {
      method: "POST",
      headers: { origin: "https://evil.example", cookie: await admin() },
      body: JSON.stringify({ method: "me" }),
    });
    expect(res.status).toBe(401);
  });
});

describe("create and remove", () => {
  it("creates and removes a database, and the audit log names the admin", async () => {
    const cookie = await admin();
    const database = crypto.randomUUID();
    const uri = `db://${database}`;
    expect((await call(cookie, "databases.create", { database })).result).toEqual({ created: true });
    const audit = await call<{ actor: string; action: string }[]>(cookie, "audit.list", { uri });
    expect(audit.result?.map((a) => [a.actor, a.action])).toEqual([["ops@shop.example", "create"]]);
    expect((await call(cookie, "databases.remove", { database })).result).toEqual({ removed: true });
    expect((await call(cookie, "databases.describe", { database })).error?.code).toBe(ErrorCode.NotFound);
  });

  it("gives the error of a bad name, and of a missing argument", async () => {
    const bad = await call(await admin(), "databases.create", { database: "Not a name!" });
    expect(bad.error?.code).toBe(ErrorCode.InvalidParams);
    const missing = await call(await admin(), "databases.create", {});
    expect(missing.error?.code).toBe(ErrorCode.InvalidParams);
    expect(missing.error?.message).toMatch(/^database: /);
  });

  it("gives the error of an unknown action", async () => {
    const out = await call(await admin(), "db.rows", {});
    expect(out.error).toEqual({ code: ErrorCode.MethodNotFound, message: "unknown action: db.rows" });
  });

  it("gives 400 for a body that is not JSON", async () => {
    const headers = { origin: ORIGIN, "content-type": "application/json", cookie: await admin() };
    const res = await SELF.fetch(`${ORIGIN}/_durabase/rpc`, { method: "POST", headers, body: "{" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: ErrorCode.ParseError, message: "the body is not JSON" } });
  });
});

describe("me", () => {
  it("gives the databases, the realms and the mailboxes of the options", async () => {
    const out = await call(await admin(), "me");
    expect(out.result).toEqual({ email: "ops@shop.example", databases: ["http", "session"], realms: ["main"], mailboxes: ["orders@shop.example"] });
  });
});

describe("the database section", () => {
  async function fresh() {
    const name = crypto.randomUUID();
    await create(env, `db://${name}`);
    return { uri: `db://${name}`, db: createClient<Database>(env.DB, { name }) };
  }

  it("describes the tables, with their columns, keys and row counts", async () => {
    const { uri, db } = await fresh();
    await db.from("counters").insert({ name: "a", value: 1 });
    const out = await call(await admin(), "databases.describe", { database: uri });
    const counters = out.result.tables.find((t: { name: string }) => t.name === "counters");
    expect(counters).toMatchObject({ rows: 1, key: ["name"] });
    expect(counters.columns.map((c: { name: string }) => c.name)).toEqual(["name", "value"]);
    expect(out.result.tables.map((t: { name: string }) => t.name)).not.toContain("_durabase_created");
    expect(out.result).toMatchObject({ writable: true, version: 3 });
    expect(out.result.size).toBeGreaterThan(0);
  });

  it("reads a page of rows", async () => {
    const { uri, db } = await fresh();
    await db.from("counters").insert([
      { name: "a", value: 1 },
      { name: "b", value: 2 },
      { name: "c", value: 3 },
    ]);
    const out = await call(await admin(), "rows.select", { database: uri, table: "counters", limit: 2, offset: 1 });
    expect(out.result).toEqual([
      { name: "b", value: 2 },
      { name: "c", value: 3 },
    ]);
  });

  it("inserts, updates and deletes a row, with an audit row for each", async () => {
    const { uri, db } = await fresh();
    const cookie = await admin();
    const where = { name: { eq: "a" } };
    expect((await call(cookie, "rows.insert", { database: uri, table: "counters", rows: [{ name: "a", value: 1 }] })).result).toEqual({
      rows: [{ name: "a", value: 1 }],
      count: 1,
    });
    expect((await call(cookie, "rows.update", { database: uri, table: "counters", where, set: { value: 5 } })).result).toEqual({
      rows: [{ name: "a", value: 5 }],
      count: 1,
    });
    expect((await db.from("counters").select("value")).data).toEqual([{ value: 5 }]);
    expect((await call(cookie, "rows.delete", { database: uri, table: "counters", where })).result).toMatchObject({ count: 1 });
    expect((await db.from("counters").select("value")).data).toEqual([]);
    const audit = await call<{ action: string; path: string; detail: string }[]>(cookie, "audit.list", { uri, path: "counters" });
    expect(audit.result?.map((a) => a.action)).toEqual(["delete", "update", "insert"]);
    expect(JSON.parse(audit.result![1].detail)).toEqual({ where, set: { value: 5 } });
  });

  it("refuses an update with no where", async () => {
    const { uri } = await fresh();
    const out = await call(await admin(), "rows.update", { database: uri, table: "counters", where: {}, set: { value: 5 } });
    expect(out.error?.code).toBe(ErrorCode.InvalidParams);
  });

  it("refuses a row write to a mailbox, which accepts select only", async () => {
    const out = await call(await admin(), "rows.insert", { database: "mail://orders@shop.example", table: "messages", rows: [{ id: "x" }] });
    expect(out.error).toEqual({ code: ErrorCode.MethodNotFound, message: "insert is not a method of this database. Use a function." });
  });
});

describe("the auth section", () => {
  it("revokes a session and sets the groups of a user", async () => {
    const stub = env.AUTH.get(env.AUTH.idFromName("main"));
    const id = crypto.randomUUID();
    const sid = crypto.randomUUID();
    await runInDurableObject(stub, (_i, state) => {
      const now = Date.now();
      state.storage.sql.exec("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)", id, `${id.slice(0, 8)}@example.com`, now);
      state.storage.sql.exec("INSERT INTO sessions (id, user_id, refreshed_at, not_after, created_at) VALUES (?, ?, ?, ?, ?)", sid, id, now, now + 1e9, now);
    });
    const cookie = await admin();
    expect((await call(cookie, "sessions.revoke", { sid })).error).toBeUndefined();
    expect((await call(cookie, "users.set_groups", { realm: "main", id, groups: ["staff"] })).error).toBeUndefined();
    const row = await runInDurableObject(stub, (_i, state) => ({
      revoked: state.storage.sql.exec<{ r: number | null }>("SELECT revoked_at AS r FROM sessions WHERE id = ?", sid).one().r,
      groups: state.storage.sql.exec<{ g: string }>("SELECT groups AS g FROM users WHERE id = ?", id).one().g,
    }));
    expect(row.revoked).not.toBeNull();
    expect(JSON.parse(row.groups)).toEqual(["staff"]);
  });
});

describe("the mail section", () => {
  it("sends a failed message again", async () => {
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName("orders@shop.example"));
    const id = crypto.randomUUID();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO messages (id, folder, thread_id, from_address, to_addresses, subject, attempts, error, created_at) VALUES (?, 'failed', ?, 'orders@shop.example', '[\"a@example.com\"]', 'Hi', 5, 'bounced', ?)",
        id, id, Date.now(),
      );
    });
    const out = await call(await admin(), "messages.retry", { mailbox: "orders@shop.example", id });
    expect(out.error).toBeUndefined();
    const mail = createClient<Mailbox>("mail://orders@shop.example", { env });
    const { data } = await mail.from("messages").select("folder", "attempts", "error").eq("id", id);
    expect(data).toEqual([{ folder: "outbox", attempts: 0, error: null }]);
  });

  it("reads the same mailbox for an address in upper case", async () => {
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName("orders@shop.example"));
    const id = crypto.randomUUID();
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO messages (id, folder, thread_id, from_address, to_addresses, subject, created_at) VALUES (?, 'trash', ?, 'orders@shop.example', '[\"a@example.com\"]', 'Hi', ?)",
        id, id, Date.now(),
      );
    });
    const out = await call<{ id: string }[]>(await admin(), "messages.list", { mailbox: "Orders@Shop.Example", folder: "trash", limit: 500 });
    expect(out.result?.map((m) => m.id)).toContain(id);
  });
});

describe("the files section", () => {
  it("lists the buckets and the files, and removes a file", async () => {
    const cookie = await admin();
    const name = `${crypto.randomUUID()}.txt`;
    const media = createClient("files://media", { env });
    expect((await media.upload(name, "hi", { contentType: "text/plain" })).error).toBeNull();
    const buckets = await call(cookie, "buckets.list");
    expect(buckets.result.map((b: { name: string }) => b.name)).toEqual(["media", "printables"]);
    const list = await call<{ name: string }[]>(cookie, "files.list", { bucket: "media", prefix: name });
    expect(list.result?.map((f) => f.name)).toEqual([name]);
    expect((await call(cookie, "files.remove", { bucket: "media", names: [name] })).result).toEqual([name]);
    const audit = await call<{ action: string; path: string }[]>(cookie, "audit.list", { uri: "files", path: `media/${name}` });
    expect(audit.result?.map((a) => [a.action, a.path])).toEqual([["delete", `media/${name}`]]);
    expect((await call<unknown[]>(cookie, "files.list", { bucket: "media", prefix: name })).result).toEqual([]);
  });
});
