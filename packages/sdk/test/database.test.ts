import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient, migrate, type DatabaseRpc } from "../src";
import type { Database } from "./durabase.gen";
import { migrations } from "./durabase.gen";
import { created } from "./create";

// Each test gets its own Database DO, so the tests do not share rows.
async function freshDb() {
  return createClient<Database>(env.DB, { name: await created(env.DB, "db", crypto.randomUUID()) });
}

const customer = { name: "Asha", phone: "99999 00000" };

async function order(db: Awaited<ReturnType<typeof freshDb>>, n = 1) {
  const { data, error } = await db.rpc("create_order", {
    amountPaise: 1000 * n,
    customer,
    items: [
      { productId: "bricks", title: "Bricks", quantity: n },
      { productId: "house", title: "Play House", quantity: 1 },
    ],
  });
  expect(error).toBeNull();
  return data!.id;
}

describe("migrations", () => {
  it("applies each migration one time, in order", async () => {
    const name = await created(env.DB, "db", crypto.randomUUID());
    await createClient<Database>(env.DB, { name }).from("orders").select("id");
    const stub = env.DB.get(env.DB.idFromName(name));
    const rows = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT version, name FROM _durabase_migrations ORDER BY version").toArray(),
    );
    expect(rows).toEqual([
      { version: 1, name: "init" },
      { version: 2, name: "notes" },
      { version: 3, name: "customer_email_and_tags" },
    ]);
  });

  it("answers each call with the error of a failed migration", async () => {
    const stub = env.DB.get(env.DB.idFromName(crypto.randomUUID()));
    const error = await runInDurableObject(stub, (_i, state) => {
      try {
        migrate(state.storage, [...migrations, { version: 3, name: "bad", statements: ["ALTER TABLE orders ADD COLUMN stat"] , }, { version: 4, name: "worse", statements: ["SELECT * FROM nope"] }]);
      } catch (e) {
        return (e as { code: number; data: unknown; message: string });
      }
    });
    expect(error?.code).toBe(-32000);
    expect(error?.message).toMatch(/^migration 4 failed: /);
    expect(error?.data).toMatchObject({ migration: 4, applied: 3 });
  });
});

describe("select", () => {
  it("reads the columns of each argument, with embedded rows", async () => {
    const db = await freshDb();
    const id = await order(db, 2);
    const { data, error, count } = await db
      .from("orders")
      .select("id", "state", { order_items: ["title", "quantity"] })
      .eq("id", id);
    expect(error).toBeNull();
    expect(count).toBe(1);
    expect(data).toEqual([
      {
        id,
        state: "pending",
        order_items: [
          { title: "Bricks", quantity: 2 },
          { title: "Play House", quantity: 1 },
        ],
      },
    ]);
  });

  it("embeds the parent row as one object", async () => {
    const db = await freshDb();
    const id = await order(db);
    const { data } = await db.from("order_items").select("title", { orders: ["state"] }).eq("product_id", "bricks").single();
    expect(data).toEqual({ title: "Bricks", orders: { state: "pending" } });
    expect(id).toMatch(/^LP-100\d$/);
  });

  it("filters, orders and limits", async () => {
    const db = await freshDb();
    for (let n = 1; n <= 4; n++) await order(db, n);
    const { data } = await db
      .from("orders")
      .select("amount_paise")
      .gte("amount_paise", 2000)
      .in("state", ["pending", "paid"])
      .order("amount_paise", { ascending: false })
      .range(0, 1);
    expect(data).toEqual([{ amount_paise: 4000 }, { amount_paise: 3000 }]);
  });

  it("refuses a name that is not in the schema", async () => {
    const db = await freshDb();
    const { data, error } = await db.from("orders").select("id", "stat" as "id");
    expect(data).toBeNull();
    expect(error).toMatchObject({ code: -32602, message: "unknown column: stat" });

    const t = await db.from("orders; drop table orders" as "orders").select();
    expect(t.error).toMatchObject({ code: -32602 });
  });

  it("gives an error from single() for zero rows, and null from maybeSingle()", async () => {
    const db = await freshDb();
    const one = await db.from("orders").select("id").eq("id", "LP-0").single();
    expect(one.error).toMatchObject({ code: -32004 });
    const maybe = await db.from("orders").select("id").eq("id", "LP-0").maybeSingle();
    expect(maybe).toMatchObject({ data: null, error: null });
  });
});

describe("insert, update and delete", () => {
  it("inserts rows and returns the selected columns", async () => {
    const db = await freshDb();
    const { data, error } = await db
      .from("orders")
      .insert([
        { id: "A", amount_paise: 1, customer: "{}" },
        { id: "B", amount_paise: 2, customer: "{}" },
      ])
      .select("id", "state");
    expect(error).toBeNull();
    expect(data).toEqual([
      { id: "A", state: "pending" },
      { id: "B", state: "pending" },
    ]);
  });

  it("inserts more rows than one statement can bind", async () => {
    const db = await freshDb();
    const rows = Array.from({ length: 120 }, (_, i) => ({ id: `R${i}`, amount_paise: i, customer: "{}" }));
    const { count, error } = await db.from("orders").insert(rows);
    expect(error).toBeNull();
    expect(count).toBe(120);
  });

  it("updates and deletes only the rows of the where", async () => {
    const db = await freshDb();
    const a = await order(db, 1);
    const b = await order(db, 2);
    const up = await db.from("orders").update({ state: "paid", notes: "ok" }).eq("id", a).select("id", "state", "notes");
    expect(up.data).toEqual([{ id: a, state: "paid", notes: "ok" }]);

    await db.from("order_items").delete().eq("order_id", b);
    const del = await db.from("orders").delete().eq("id", b);
    expect(del).toMatchObject({ data: null, error: null, count: 1 });

    const { data } = await db.from("orders").select("id");
    expect(data).toEqual([{ id: a }]);
  });

  it("refuses an update or a delete with no where", async () => {
    const db = await freshDb();
    await order(db);
    const up = await db.from("orders").update({ state: "paid" });
    expect(up.error).toMatchObject({ code: -32602, message: "where: an update needs a where" });
    const del = await db.from("orders").delete();
    expect(del.error).toMatchObject({ code: -32602 });
  });

  it("gives the SQLite error of a broken constraint", async () => {
    const db = await freshDb();
    const { error } = await db.from("orders").insert({ id: "X", amount_paise: 1, customer: "{}", state: "lost" as "paid" });
    expect(error?.code).toBe(-32002);
    expect(error?.message).toMatch(/CHECK constraint failed/);
  });
});

describe("functions", () => {
  it("runs a function in one transaction and returns its result", async () => {
    const db = await freshDb();
    const id = await order(db);
    const first = await db.rpc("pay_order", { eventId: "evt_1", orderId: id });
    const again = await db.rpc("pay_order", { eventId: "evt_1", orderId: id });
    expect(first.data).toEqual({ result: "applied", orderId: id });
    expect(again.data).toEqual({ result: "duplicate", orderId: id });
  });

  it("rolls back the writes of a function that throws", async () => {
    const db = await freshDb();
    const { error } = await db.rpc("fail_after_write", { id: "GONE" });
    expect(error).toMatchObject({ code: -32003, message: "stop", data: { function: "fail_after_write" } });
    const { data } = await db.from("orders").select("id").eq("id", "GONE");
    expect(data).toEqual([]);
  });

  it("refuses an async function and an unknown function", async () => {
    const db = await freshDb();
    expect((await db.rpc("async_fn")).error).toMatchObject({ code: -32003 });
    expect((await db.rpc("notAFunction" as "async_fn")).error).toMatchObject({ code: -32601 });
  });
});

describe("batches", () => {
  it("runs a batch in one transaction", async () => {
    const db = await freshDb();
    const [a, b] = await db.batch([
      db.from("orders").insert({ id: "A", amount_paise: 1, customer: "{}" }),
      db.from("orders").select("id"),
    ]);
    expect(a.error).toBeNull();
    expect(b.data).toEqual([{ id: "A" }]);
  });

  it("rolls back the full batch if one call fails", async () => {
    const db = await freshDb();
    const [a, b] = await db.batch([
      db.from("orders").insert({ id: "A", amount_paise: 1, customer: "{}" }),
      db.from("orders").insert({ id: "A", amount_paise: 1, customer: "{}" }),
    ]);
    expect(a.error).toMatchObject({ code: -32001, data: { failed: 1 } });
    expect(b.error?.code).toBe(-32002);
    const { data } = await db.from("orders").select("id");
    expect(data).toEqual([]);
  });
});

describe("the /db/<name> routes", () => {
  const call = (path: string, init: RequestInit = {}) => SELF.fetch(`https://test/db/http${path}`, init);

  it("gives anon no rows of a table with no policy", async () => {
    await createClient<Database>("db://http", { env }).from("counters").insert({ name: "secret", value: 1 });
    const res = await call("/counters");
    expect(await res.json()).toEqual([]);
  });

  it("refuses a write to a table with no policy", async () => {
    const res = await call("/counters", { method: "POST", body: JSON.stringify({ name: "x", value: 1 }) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: -32005, message: "no access to insert db://http/counters" });
  });

  it("answers a public function, and hides a private function", async () => {
    const pub = await call("/rpc/whoami", { method: "POST" });
    expect(await pub.json()).toEqual({ role: "anon" });
    const priv = await call("/rpc/noop", { method: "POST" });
    expect(priv.status).toBe(404);
    expect(await priv.json()).toEqual({ code: -32601, message: "unknown function: noop" });
  });

  it("answers a parse error, and has no JSON-RPC route", async () => {
    const bad = await call("/orders", { method: "POST", body: "{" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: -32700 });
    const rpc = await call("", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "fn.whoami" }) });
    expect(rpc.status).toBe(404);
  });

  it("answers 404 for a path that is not a durabase route", async () => {
    expect((await SELF.fetch("https://test/db/http/orders/LP-1", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await SELF.fetch("https://test/db/Not_A_Name!", { method: "POST", body: "{}" })).status).toBe(404);
    // serve() has no route for a Mailbox.
    expect((await SELF.fetch("https://test/mail/orders@shop.example", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await SELF.fetch("https://test/other", { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("works with the client and a URI", async () => {
    const db = createClient<Database>("db://http", { origin: "https://test", fetch: (i, init) => SELF.fetch(i, init) });
    const { data } = await db.rpc("whoami");
    expect(data).toEqual({ role: "anon" });
  });
});

describe("a function with a zod schema", () => {
  const db = () => created(env.DB, "db", crypto.randomUUID()).then((name) => createClient<Database>(`db://${name}`, { env }));

  it("gets the parsed arguments, with the defaults", async () => {
    const client = await db();
    expect((await client.rpc("add_counter", { name: "a" })).data).toEqual({ value: 1 });
    expect((await client.rpc("add_counter", { name: "a", by: 5 })).data).toEqual({ value: 6 });
  });

  it("refuses arguments that do not match", async () => {
    const client = await db();
    const { error } = await client.rpc("add_counter", { name: "" } as never);
    expect(error).toMatchObject({ code: -32602, message: "name: Too small: expected string to have >=1 characters" });
  });

  it("lists each function, with the JSON Schema of its arguments", async () => {
    const name = await created(env.DB, "db", crypto.randomUUID());
    const stub = env.DB.get(env.DB.idFromName(name)) as unknown as DatabaseRpc;
    const list = await stub.functions();
    expect(list.find((f) => f.name === "whoami")).toEqual({ name: "whoami", public: true });
    expect(list.find((f) => f.name === "noop")).toEqual({ name: "noop", public: false });
    expect(list.find((f) => f.name === "add_counter")).toEqual({
      name: "add_counter",
      public: true,
      args: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { name: { type: "string", minLength: 1 }, by: { type: "integer", default: 1, minimum: expect.any(Number), maximum: expect.any(Number) } },
        required: ["name"],
      },
    });
  });
});
