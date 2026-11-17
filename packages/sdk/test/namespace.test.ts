import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient, ErrorCode, type DatabaseRpc } from "../src";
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

describe("a namespace that nobody created", () => {
  it("refuses each call and writes nothing", async () => {
    const name = crypto.randomUUID();
    const { error } = await createClient<Database>(env.DB, { name }).from("orders").select("id");
    expect(error?.code).toBe(ErrorCode.NotFound);
    expect(error?.message).toBe(`no namespace: drb://${name}. Create it first.`);
    expect(await tables(name)).toEqual([]);
  });

  it("gets a 404 over HTTP", async () => {
    const res = await SELF.fetch(`https://shop.example/drb/${crypto.randomUUID()}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "select", params: { from: "orders", columns: ["id"] } }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(ErrorCode.NotFound);
  });
});

describe("init", () => {
  it("writes the flag and runs the migrations", async () => {
    const name = crypto.randomUUID();
    expect(await stubOf(name).init(`drb://${name}`)).toEqual({ created: true });
    expect(await tables(name)).toContain("_durabase_namespace");
    const { error } = await createClient<Database>(env.DB, { name }).from("orders").select("id");
    expect(error).toBeNull();
  });

  it("keeps the rows of a namespace that exists", async () => {
    const name = crypto.randomUUID();
    await stubOf(name).init(`drb://${name}`);
    const db = createClient<Database>(env.DB, { name });
    await db.from("counters").insert({ name: "keep", value: 1 });
    expect(await stubOf(name).init(`drb://${name}`)).toEqual({ created: false });
    const { data } = await db.from("counters").select("name");
    expect(data).toEqual([{ name: "keep" }]);
  });

  it("erases the data of a DO that has no flag", async () => {
    const name = crypto.randomUUID();
    await runInDurableObject(stubOf(name), (_i, state) => {
      state.storage.sql.exec("CREATE TABLE old (id INTEGER)");
    });
    await stubOf(name).init(`drb://${name}`);
    expect(await tables(name)).not.toContain("old");
  });

  it("refuses a URI of another name", async () => {
    const name = crypto.randomUUID();
    const out = await stubOf(name).init("drb://other");
    expect(out.error).toMatchObject({ code: ErrorCode.InvalidParams, message: `the URI drb://other is not the name of this DO: ${name}` });
    expect(await tables(name)).toEqual([]);
  });
});

describe("a mailbox that nobody created", () => {
  it("refuses a send, and sets no alarm", async () => {
    const address = `${crypto.randomUUID().slice(0, 8)}@example.com`;
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(address));
    const out = (await stub.rpc({ jsonrpc: "2.0", id: 1, method: "fn.send", params: { to: "a@example.com", subject: "Hi", text: "Hi" } })) as unknown as {
      error: { message: string };
    };
    expect(out.error.message).toBe(`no namespace: mail://${address}. Create it first.`);
    const alarm = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it("refuses inbound mail", async () => {
    const address = `${crypto.randomUUID().slice(0, 8)}@example.com`;
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(address));
    const raw = new Response("From: a@example.com\r\nSubject: Hi\r\n\r\nHi").body!;
    const out = (await stub.receive(raw, { from: "a@example.com", to: address, size: 40 })) as unknown as { error?: unknown };
    expect(out.error).toBe(`no namespace: mail://${address}. Create it first.`);
  });
});
