import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient } from "../src";
import { signAccess } from "../src/auth/tokens";
import { parseRest } from "../src/rest";
import { created } from "./create";
import type { Database } from "./durabase.gen";

// The REST routes of /db, in the style of PostgREST. The policies come from
// test/durabase/policies.yaml: a user reads and writes only the orders with
// the email of the user.

const ORIGIN = "https://test";

function parse(method: string, path: string[], query = "", body?: unknown, prefer?: string) {
  return parseRest({ method, path, query: new URLSearchParams(query), body, prefer: prefer ?? null });
}

describe("parseRest", () => {
  it("turns a GET into a select", () => {
    const r = parse("GET", ["orders"], "select=id,state,order_items(title,quantity)&state=eq.paid&amount_paise=gte.100&amount_paise=lt.500&order=created_at.desc,id&limit=20&offset=40");
    expect(r).toEqual({
      ok: true,
      kind: "select",
      calls: [
        {
          method: "select",
          params: {
            table: "orders",
            columns: ["id", "state", { order_items: ["title", "quantity"] }],
            where: { state: { eq: "paid" }, amount_paise: { gte: "100", lt: "500" } },
            order: [
              ["created_at", "desc"],
              ["id", "asc"],
            ],
            limit: 20,
            offset: 40,
          },
        },
      ],
    });
  });

  it("reads in, is and like", () => {
    const r = parse("GET", ["orders"], 'state=in.(paid,"a,b")&notes=is.null&customer=like.*asha*&id=neq.LP-1');
    expect(r.ok && r.calls[0].params).toEqual({
      table: "orders",
      where: {
        state: { in: ["paid", "a,b"] },
        notes: { is: null },
        customer: { like: "%asha%" },
        id: { neq: "LP-1" },
      },
    });
  });

  it("turns POST, PATCH and DELETE into writes", () => {
    expect(parse("POST", ["orders"], "", { id: "o" }).ok && parse("POST", ["orders"], "", { id: "o" })).toMatchObject({
      kind: "insert",
      calls: [{ method: "insert", params: { table: "orders", rows: [{ id: "o" }] } }],
    });
    expect(parse("POST", ["tags"], "select=name", [{ name: "a" }], "return=representation, resolution=ignore-duplicates")).toMatchObject({
      kind: "insert",
      calls: [{ method: "insert", params: { table: "tags", rows: [{ name: "a" }], onConflict: "ignore", returning: ["name"] } }],
    });
    expect(parse("PATCH", ["orders"], "id=eq.o", { state: "paid" }, "return=representation")).toMatchObject({
      kind: "update",
      calls: [{ method: "update", params: { table: "orders", set: { state: "paid" }, where: { id: { eq: "o" } }, returning: ["*"] } }],
    });
    expect(parse("DELETE", ["orders"], "id=eq.o")).toMatchObject({
      kind: "delete",
      calls: [{ method: "delete", params: { table: "orders", where: { id: { eq: "o" } } } }],
    });
  });

  it("turns /rpc/<fn> into a function call and /batch into a batch", () => {
    expect(parse("POST", ["rpc", "whoami"], "", { a: 1 })).toMatchObject({ kind: "fn", calls: [{ method: "fn.whoami", params: { a: 1 } }] });
    expect(parse("POST", ["rpc", "whoami"])).toMatchObject({ kind: "fn", calls: [{ method: "fn.whoami", params: {} }] });
    const batch = [
      { method: "select", params: { table: "orders" } },
      { method: "fn.whoami" },
    ];
    expect(parse("POST", ["batch"], "", batch)).toMatchObject({ kind: "batch", calls: batch });
  });

  it.each([
    { name: "an unknown operator", method: "GET", path: ["orders"], query: "id=near.1", status: 400, message: "unknown operator near in id=near.1" },
    { name: "a filter with no operator", method: "GET", path: ["orders"], query: "id=LP-1", status: 400, message: "a filter needs an operator, such as id=eq.LP-1" },
    { name: "a bad limit", method: "GET", path: ["orders"], query: "limit=-1", status: 400, message: "limit needs a number of 0 or more" },
    { name: "a bad order", method: "GET", path: ["orders"], query: "order=id.up", status: 400, message: "order needs <column>.asc or <column>.desc: id.up" },
    { name: "a bad is", method: "GET", path: ["orders"], query: "notes=is.empty", status: 400, message: "is needs null, true or false: notes" },
    { name: "a bad in", method: "GET", path: ["orders"], query: "id=in.LP-1", status: 400, message: "in needs a list, such as id=in.(a,b)" },
    { name: "a limit on a write", method: "PATCH", path: ["orders"], query: "id=eq.o&limit=1", body: { state: "paid" }, status: 400, message: "limit applies only to GET" },
    { name: "an insert of no object", method: "POST", path: ["orders"], body: "x", status: 400, message: "the body must be a row or a list of rows" },
    { name: "an update of no object", method: "PATCH", path: ["orders"], query: "id=eq.o", body: [], status: 400, message: "the body must be one object of columns" },
    { name: "a batch that is not a list", method: "POST", path: ["batch"], body: {}, status: 400, message: "the body must be a list of calls" },
    { name: "a large batch", method: "POST", path: ["batch"], body: Array.from({ length: 101 }, () => ({ method: "fn.whoami" })), status: 400, message: "a batch has 100 calls at most" },
    { name: "a GET of a function", method: "GET", path: ["rpc", "whoami"], status: 405, message: "use POST for /rpc/whoami" },
    { name: "a PUT", method: "PUT", path: ["orders"], status: 405, message: "use GET, POST, PATCH or DELETE" },
    { name: "a deep path", method: "GET", path: ["orders", "LP-1"], status: 404, message: "no route /orders/LP-1" },
  ])("refuses $name", ({ method, path, query, body, status, message }) => {
    const r = parse(method, path, query, body);
    expect(r).toMatchObject({ ok: false, status, error: { code: status === 400 ? -32602 : -32600, message } });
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

  it("selects the rows of the policy, with filters, order and a range", async () => {
    const { call } = await shop();
    const res = await call("/orders?select=id,amount_paise&amount_paise=gte.100&order=amount_paise.desc&limit=1&offset=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-range")).toBe("1-1/*");
    expect(await res.json()).toEqual([{ id: "LP-1", amount_paise: 100 }]);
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
