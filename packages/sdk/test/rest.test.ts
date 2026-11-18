import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient } from "../src";
import { signAccess } from "../src/auth/tokens";
import type { Call } from "../src/protocol";
import { batchRequest, toRequest } from "../src/rest/client";
import { parseRest } from "../src/rest/server";
import { created } from "./create";
import type { Database } from "./durabase.gen";

// The REST routes of /db, in the style of PostgREST. The policies come from
// test/durabase/policies.yaml: a user reads and writes only the orders with
// the email of the user.

const ORIGIN = "https://test";

function parse(method: string, path: string[], query = "", body?: unknown, prefer?: string) {
  return parseRest({ method, path, query: new URLSearchParams(query), body, prefer: prefer ?? null });
}

const BASE = "https://test/db/shop";

// Parses a REST request as serve() does.
async function parseRequest(req: Request) {
  const url = new URL(req.url);
  const path = url.pathname.split("/").filter(Boolean).slice(2).map(decodeURIComponent);
  const text = await req.text();
  return parseRest({ method: req.method, path, query: url.searchParams, body: text ? JSON.parse(text) : undefined, prefer: req.headers.get("prefer") });
}

async function roundTrip(call: Call) {
  const { url, init } = toRequest(call, BASE);
  return parseRequest(new Request(url, init));
}

describe("the REST codec", () => {
  const where = (filter: Record<string, unknown>) => ({ method: "select", params: { table: "orders", where: { c: filter } } }) as Call;

  it.each([
    { name: "eq", call: where({ eq: "paid" }) },
    { name: "neq", call: where({ neq: "LP-1" }) },
    { name: "gt, gte, lt and lte", call: where({ gt: "1", gte: "2", lt: "9", lte: "8" }) },
    { name: "like with %", call: where({ like: "%asha%" }) },
    { name: "like with literal text", call: where({ like: "a_b.c" }) },
    { name: "in with commas, quotes and parentheses", call: where({ in: ["x", "y,z", 'q"r', "(p)", "a\\b", "dot.ted"] }) },
    { name: "is null", call: where({ is: null }) },
    { name: "is true", call: where({ is: true }) },
    { name: "is false", call: where({ is: false }) },
    {
      name: "a select with an embed, order, limit and offset",
      call: {
        method: "select",
        params: {
          table: "orders",
          columns: ["id", { order_items: ["title", "quantity"] }],
          where: { state: { eq: "paid" }, amount_paise: { gte: "100", lt: "500" } },
          order: [
            ["created_at", "desc"],
            ["id", "asc"],
          ],
          limit: 20,
          offset: 0,
        },
      },
    },
    { name: "an insert of one row", call: { method: "insert", params: { table: "orders", rows: [{ id: "o" }] } } },
    {
      name: "an insert of many rows, with return and resolution",
      call: { method: "insert", params: { table: "tags", rows: [{ name: "a" }, { name: "b" }], onConflict: "ignore", returning: ["name"] } },
    },
    { name: "an update", call: { method: "update", params: { table: "orders", set: { state: "paid" }, where: { id: { eq: "o" } } } } },
    {
      name: "an update with return",
      call: { method: "update", params: { table: "orders", set: { state: "paid" }, where: { id: { in: ["o", "p"] } }, returning: ["*"] } },
    },
    { name: "a delete", call: { method: "delete", params: { table: "orders", where: { id: { eq: "o" } } } } },
    { name: "a delete with return", call: { method: "delete", params: { table: "orders", where: { id: { eq: "o" } }, returning: ["id", "state"] } } },
    { name: "a function", call: { method: "fn.place_order", params: { lines: [{ id: 1 }] } } },
  ] as { name: string; call: Call }[])("gives back $name", async ({ call }) => {
    const r = await roundTrip(call);
    expect(r.ok && r.calls).toEqual([call]);
  });

  it("gives back a batch", async () => {
    const calls: Call[] = [
      { method: "select", params: { table: "orders", where: { id: { eq: "LP-1" } } } },
      { method: "fn.whoami", params: {} },
    ];
    const { url, init } = batchRequest(calls, BASE);
    const r = await parseRequest(new Request(url, init));
    expect(r).toEqual({ ok: true, kind: "batch", calls });
  });

  it.each([
    { name: "eq null as is null", filter: { eq: null }, want: { is: null } },
    { name: "a number as its text", filter: { gte: 100 }, want: { gte: "100" } },
    { name: "a boolean as 1 or 0", filter: { eq: true, neq: false }, want: { eq: "1", neq: "0" } },
    { name: "a number in a list as its text", filter: { in: [1, "a"] }, want: { in: ["1", "a"] } },
  ])("sends $name", async ({ filter, want }) => {
    const r = await roundTrip(where(filter));
    expect(r.ok && r.calls).toEqual([where(want)]);
  });

  it("refuses a filter that has no REST form", () => {
    expect(() => toRequest(where({ neq: null }), BASE)).toThrow("neq(c, null) has no REST form");
    expect(() => toRequest({ method: "select", params: { table: "t", where: { order: { eq: "1" } } } }, BASE)).toThrow("order is a query key");
  });
});

describe("parseRest", () => {
  it.each([
    { name: "an unknown operator", method: "GET", path: ["orders"], query: "id=near.1", status: 400, code: -32602, message: "unknown operator near in id=near.1" },
    { name: "a filter with no operator", method: "GET", path: ["orders"], query: "id=LP-1", status: 400, code: -32602, message: "a filter needs an operator, such as id=eq.LP-1" },
    { name: "a bad limit", method: "GET", path: ["orders"], query: "limit=-1", status: 400, code: -32602, message: "limit needs a number of 0 or more" },
    { name: "a bad order", method: "GET", path: ["orders"], query: "order=id.up", status: 400, code: -32602, message: "order needs <column>.asc or <column>.desc: id.up" },
    { name: "a bad is", method: "GET", path: ["orders"], query: "notes=is.empty", status: 400, code: -32602, message: "is needs null, true or false: notes" },
    { name: "a bad in", method: "GET", path: ["orders"], query: "id=in.LP-1", status: 400, code: -32602, message: "in needs a list, such as id=in.(a,b)" },
    { name: "a limit on a write", method: "PATCH", path: ["orders"], query: "id=eq.o&limit=1", body: { state: "paid" }, status: 400, code: -32602, message: "limit applies only to GET" },
    { name: "an insert of no object", method: "POST", path: ["orders"], body: "x", status: 400, code: -32602, message: "the body must be a row or a list of rows" },
    { name: "an update of no object", method: "PATCH", path: ["orders"], query: "id=eq.o", body: [], status: 400, code: -32602, message: "the body must be one object of columns" },
    { name: "a batch that is not a list", method: "POST", path: ["batch"], body: {}, status: 400, code: -32602, message: "the body must be a list of calls" },
    { name: "a GET of a function", method: "GET", path: ["rpc", "whoami"], status: 405, code: -32600, message: "use POST for /rpc/whoami", allow: "POST" },
    { name: "a GET of a batch", method: "GET", path: ["batch"], status: 405, code: -32600, message: "use POST for /batch", allow: "POST" },
    { name: "a PUT", method: "PUT", path: ["orders"], status: 405, code: -32600, message: "use GET, POST, PATCH or DELETE", allow: "GET, HEAD, POST, PATCH, DELETE" },
    { name: "a deep path", method: "GET", path: ["orders", "LP-1"], status: 404, code: -32600, message: "no route /orders/LP-1" },
  ])("refuses $name", ({ method, path, query, body, status, code, message, allow }) => {
    const r = parse(method, path, query, body);
    expect(r).toMatchObject({ ok: false, status, error: { code, message } });
    expect(!r.ok && r.allow).toBe(allow ?? undefined);
  });
});

describe("REST over HTTP", () => {
  const asha = { id: "u-asha", email: "asha@example.com", groups: [] };

  async function shop() {
    const name = await created(env.DB, "db", crypto.randomUUID());
    await createClient<Database>(`db://${name}`, { env }).from("orders").insert([
      { id: "LP-1", amount_paise: 100, customer: "{}", customer_email: "asha@example.com", created_at: 1 },
      { id: "LP-2", amount_paise: 300, customer: "{}", customer_email: "asha@example.com", created_at: 2 },
      { id: "LP-3", amount_paise: 200, customer: "{}", customer_email: "ravi@example.com", created_at: 3 },
    ]);
    const token = await signAccess(env.DURABASE_AUTH_SECRET, asha, "sid-asha");
    const call = (path: string, init: RequestInit = {}) =>
      SELF.fetch(`${ORIGIN}/db/${name}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
      });
    return { name, call };
  }

  it("sends the methods of the route in Allow with a 405", async () => {
    const { call } = await shop();
    const res = await call("/orders", { method: "PUT" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD, POST, PATCH, DELETE");
    expect(await res.json()).toEqual({ code: -32600, message: "use GET, POST, PATCH or DELETE" });
  });

  it("selects the rows of the policy, with filters, order and a range", async () => {
    const { call } = await shop();
    const res = await call("/orders?select=id,amount_paise&amount_paise=gte.100&order=amount_paise.desc&limit=1&offset=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-range")).toBe("1-1/*");
    expect(await res.json()).toEqual([{ id: "LP-1", amount_paise: 100 }]);
  });

  it("matches like with * and in with a quoted value", async () => {
    const { name, call } = await shop();
    await createClient<Database>(`db://${name}`, { env }).from("orders").insert([
      { id: "XX-9", amount_paise: 100, customer: "{}", customer_email: "asha@example.com", notes: "a,b" },
      { id: "XX-8", amount_paise: 100, customer: "{}", customer_email: "asha@example.com", notes: "c" },
      { id: "XX-7", amount_paise: 100, customer: "{}", customer_email: "asha@example.com", notes: "a" },
    ]);
    const like = await call("/orders?select=id&id=like.LP*&order=id");
    expect(await like.json()).toEqual([{ id: "LP-1" }, { id: "LP-2" }]);
    const list = await call('/orders?select=id&notes=in.("a,b",c)&order=id');
    expect(await list.json()).toEqual([{ id: "XX-8" }, { id: "XX-9" }]);
  });

  it("gives */* for no rows", async () => {
    const { call } = await shop();
    const res = await call("/orders?id=eq.none");
    expect(res.headers.get("content-range")).toBe("*/*");
    expect(await res.json()).toEqual([]);
  });

  it("inserts, updates and deletes, with and without representation", async () => {
    const { name } = await shop();
    const kiran = { id: "u-kiran", email: "kiran@staff.example", groups: [] };
    const token = await signAccess(env.DURABASE_AUTH_SECRET, kiran, "sid-kiran");
    const call = (path: string, init: RequestInit = {}) =>
      SELF.fetch(`${ORIGIN}/db/${name}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });

    const inserted = await call("/tags", { method: "POST", body: JSON.stringify({ name: "red", owner: kiran.email }) });
    expect(inserted.status).toBe(201);
    expect(inserted.headers.get("content-range")).toBe("*/1");
    expect(await inserted.text()).toBe("");

    const again = await call("/tags?select=name", {
      method: "POST",
      headers: { prefer: "return=representation, resolution=ignore-duplicates" },
      body: JSON.stringify([{ name: "red", owner: kiran.email }, { name: "blue", owner: kiran.email }]),
    });
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual([{ name: "blue" }]);

    const updated = await call("/tags?name=eq.blue&select=name,owner", {
      method: "PATCH",
      headers: { prefer: "return=representation" },
      body: JSON.stringify({ name: "green" }),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual([{ name: "green", owner: kiran.email }]);

    const deleted = await call("/tags?name=in.(red,green)", { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(deleted.headers.get("content-range")).toBe("*/2");
  });

  it("refuses a write that the policy does not allow", async () => {
    const { call } = await shop();
    const res = await call("/orders?id=eq.LP-1", { method: "DELETE" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: -32005 });
  });

  it("calls a public function", async () => {
    const { call } = await shop();
    const res = await call("/rpc/whoami", { method: "POST" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ role: "authenticated", sub: "u-asha", email: "asha@example.com", groups: [] });
  });

  it("runs a batch in one transaction", async () => {
    const { call } = await shop();
    const ok = await call("/batch", {
      method: "POST",
      body: JSON.stringify([
        { method: "select", params: { table: "orders", columns: ["id"], where: { id: { eq: "LP-1" } } } },
        { method: "fn.whoami" },
      ]),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual([{ rows: [{ id: "LP-1" }], count: 1 }, { role: "authenticated", sub: "u-asha", email: "asha@example.com", groups: [] }]);

    const bad = await call("/batch", {
      method: "POST",
      body: JSON.stringify([
        { method: "update", params: { table: "orders", set: { state: "paid" }, where: { id: { eq: "LP-1" } } } },
        { method: "select", params: { table: "nope" } },
      ]),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: -32602, failed: 1 });
    expect(await (await call("/orders?id=eq.LP-1&select=state")).json()).toEqual([{ state: "pending" }]);
  });

  it.each([
    { name: "an unknown column", path: "/orders?colour=eq.red", status: 400, code: -32602 },
    { name: "a closed column", path: "/orders?select=customer", status: 403, code: -32005 },
    { name: "a private function", path: "/rpc/create_order", init: { method: "POST", body: "{}" }, status: 404, code: -32601 },
    { name: "a bad body", path: "/orders", init: { method: "POST", body: "{" }, status: 400, code: -32700 },
  ])("answers $name with $status", async ({ path, init, status, code }) => {
    const { call } = await shop();
    const res = await call(path, init);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
  });

  it("answers 404 for a database that nobody created", async () => {
    const res = await SELF.fetch(`${ORIGIN}/db/${crypto.randomUUID()}/orders`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: -32007 });
  });
});
