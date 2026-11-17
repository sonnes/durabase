import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { create, createClient, ErrorCode, remove, type DatabaseRpc } from "../src";
import type { Database } from "./durabase.gen";

function stubOf(name: string) {
  return env.DB.get(env.DB.idFromName(name)) as unknown as DurableObjectStub & DatabaseRpc;
}

function tables(name: string) {
  return runInDurableObject(stubOf(name), (_i, state) =>
    state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")
      .toArray()
      .map((r) => r.name),
  );
}

describe("a database that nobody created", () => {
  it("refuses each call and writes nothing", async () => {
    const name = crypto.randomUUID();
    const { error } = await createClient<Database>(env.DB, { name }).from("orders").select("id");
    expect(error?.code).toBe(ErrorCode.NotFound);
    expect(error?.message).toBe(`no database: db://${name}. Create it first.`);
    expect(await tables(name)).toEqual([]);
  });

  it("gets a 404 over HTTP", async () => {
    const res = await SELF.fetch(`https://shop.example/db/${crypto.randomUUID()}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "select", params: { from: "orders", columns: ["id"] } }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(ErrorCode.NotFound);
  });
});

describe("create", () => {
  it("writes the flag, runs the migrations and writes the audit row", async () => {
    const name = crypto.randomUUID();
    expect(await create(env, `db://${name}`, { actor: "ravi@example.com" })).toEqual({ created: true });
    expect(await tables(name)).toEqual(expect.arrayContaining(["_durabase_created", "_durabase_audit", "orders"]));
    const { error } = await createClient<Database>(env.DB, { name }).from("orders").select("id");
    expect(error).toBeNull();
    expect(await stubOf(name).auditLog()).toMatchObject([{ actor: "ravi@example.com", action: "create", path: "" }]);
  });

  it("keeps the rows of a database that exists", async () => {
    const name = crypto.randomUUID();
    await create(env, `db://${name}`);
    const db = createClient<Database>(env.DB, { name });
    await db.from("counters").insert({ name: "keep", value: 1 });
    expect(await create(env, `db://${name}`)).toEqual({ created: false });
    const { data } = await db.from("counters").select("name");
    expect(data).toEqual([{ name: "keep" }]);
  });

  it("erases the data of a DO that has no flag", async () => {
    const name = crypto.randomUUID();
    await runInDurableObject(stubOf(name), (_i, state) => {
      state.storage.sql.exec("CREATE TABLE old (id INTEGER)");
    });
    await create(env, `db://${name}`);
    expect(await tables(name)).not.toContain("old");
  });

  it("makes a mailbox and a realm", async () => {
    expect(await create(env, `mail://${crypto.randomUUID().slice(0, 8)}@example.com`)).toEqual({ created: true });
    expect(await create(env, `auth://${crypto.randomUUID()}`)).toEqual({ created: true });
  });

  it("refuses a URI with a path, a bucket, and a URI of another name", async () => {
    for (const uri of ["db://shop/orders", "files://media", "nope"]) {
      expect((await create(env, uri)).error?.code).toBe(ErrorCode.InvalidParams);
    }
    const name = crypto.randomUUID();
    const out = await stubOf(name).init("db://other");
    expect(out.error).toMatchObject({ code: ErrorCode.InvalidParams, message: `the URI db://other is not the name of this DO: ${name}` });
    expect(await tables(name)).toEqual([]);
  });
});

describe("remove", () => {
  it("erases the data and the audit log, and the database refuses calls", async () => {
    const name = crypto.randomUUID();
    await create(env, `db://${name}`);
    const db = createClient<Database>(env.DB, { name });
    await db.from("counters").insert({ name: "gone", value: 1 });
    expect(await remove(env, `db://${name}`)).toEqual({ removed: true });
    expect((await db.from("counters").select("name")).error?.code).toBe(ErrorCode.NotFound);
    expect(await tables(name)).toEqual([]);
  });

  it("refuses a name that nobody created", async () => {
    expect((await remove(env, `db://${crypto.randomUUID()}`)).error?.code).toBe(ErrorCode.NotFound);
  });

  it("lets create() make the name again, empty", async () => {
    const name = crypto.randomUUID();
    await create(env, `db://${name}`);
    const db = createClient<Database>(env.DB, { name });
    await db.from("counters").insert({ name: "old", value: 1 });
    await remove(env, `db://${name}`);
    await create(env, `db://${name}`);
    expect((await db.from("counters").select("name")).data).toEqual([]);
  });
});

describe("a mailbox that nobody created", () => {
  it("refuses a send, and sets no alarm", async () => {
    const address = `${crypto.randomUUID().slice(0, 8)}@example.com`;
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(address));
    const out = (await stub.rpc({ jsonrpc: "2.0", id: 1, method: "fn.send", params: { to: "a@example.com", subject: "Hi", text: "Hi" } })) as unknown as {
      error: { message: string };
    };
    expect(out.error.message).toBe(`no mailbox: mail://${address}. Create it first.`);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("refuses inbound mail", async () => {
    const address = `${crypto.randomUUID().slice(0, 8)}@example.com`;
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(address));
    const raw = new Response("From: a@example.com\r\nSubject: Hi\r\n\r\nHi").body!;
    const out = (await stub.receive(raw, { from: "a@example.com", to: address, size: 40 })) as unknown as { error?: unknown };
    expect(out.error).toBe(`no mailbox: mail://${address}. Create it first.`);
  });
});
