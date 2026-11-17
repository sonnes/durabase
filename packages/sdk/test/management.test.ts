import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { create, createClient, ErrorCode, remove } from "../src";
import type { Database } from "./durabase.gen";

function management() {
  return env.DURABASE.get(env.DURABASE.idFromName("main"));
}

function audit(uri: string) {
  return runInDurableObject(management(), (_i, state) =>
    state.storage.sql.exec<{ actor: string | null; action: string }>("SELECT actor, action FROM audit WHERE uri = ? ORDER BY id", uri).toArray(),
  );
}

describe("create", () => {
  it("makes a database that answers calls", async () => {
    const name = crypto.randomUUID();
    const out = await create(env, `drb://${name}`);
    expect(out).toMatchObject({ namespace: { uri: `drb://${name}`, scheme: "drb", state: "ready", error: null } });
    const { error } = await createClient<Database>(env.DB, { name }).from("orders").select("id");
    expect(error).toBeNull();
  });

  it("makes a mailbox and an auth realm", async () => {
    const address = `${crypto.randomUUID().slice(0, 8)}@example.com`;
    expect((await create(env, `mail://${address}`)).namespace?.state).toBe("ready");
    const realm = crypto.randomUUID();
    expect((await create(env, `auth://${realm}`)).namespace?.state).toBe("ready");
  });

  it("keeps the data of a namespace that exists", async () => {
    const name = crypto.randomUUID();
    await create(env, `drb://${name}`);
    const db = createClient<Database>(env.DB, { name });
    await db.from("counters").insert({ name: "keep", value: 1 });
    expect((await create(env, `drb://${name}`)).namespace?.state).toBe("ready");
    const { data } = await db.from("counters").select("name");
    expect(data).toEqual([{ name: "keep" }]);
  });

  it("writes an audit row with the admin", async () => {
    const uri = `drb://${crypto.randomUUID()}`;
    await create(env, uri, { actor: "ravi@example.com" });
    expect(await audit(uri)).toEqual([{ actor: "ravi@example.com", action: "create" }]);
  });

  it("refuses a URI with a path, and the files scheme", async () => {
    for (const uri of ["drb://shop/orders", "files://media", "nope"]) {
      const out = await create(env, uri);
      expect(out.error?.code).toBe(ErrorCode.InvalidParams);
    }
  });
});

describe("list", () => {
  it("gives the namespaces of a scheme in URI order, a page at a time", async () => {
    const realm = `list-${crypto.randomUUID()}`;
    const uris = [`auth://${realm}-a`, `auth://${realm}-b`, `auth://${realm}-c`];
    for (const uri of uris) await create(env, uri);
    const first = await management().list({ scheme: "auth", after: `auth://${realm}`, limit: 2 });
    expect(first.map((n) => n.uri)).toEqual(uris.slice(0, 2));
    const next = await management().list({ scheme: "auth", after: first[1].uri, limit: 2 });
    expect(next[0].uri).toBe(uris[2]);
  });
});

describe("remove", () => {
  it("erases the data, and the namespace refuses calls", async () => {
    const name = crypto.randomUUID();
    await create(env, `drb://${name}`);
    const db = createClient<Database>(env.DB, { name });
    await db.from("counters").insert({ name: "gone", value: 1 });
    expect(await remove(env, `drb://${name}`, { actor: "ravi@example.com" })).toEqual({ removed: true });
    const { error } = await db.from("counters").select("name");
    expect(error?.code).toBe(ErrorCode.NotFound);
    expect(await management().list({ scheme: "drb", after: `drb://${name}`.slice(0, -1), limit: 1 })).not.toContainEqual(
      expect.objectContaining({ uri: `drb://${name}` }),
    );
    expect((await audit(`drb://${name}`)).map((r) => r.action)).toEqual(["create", "delete"]);
  });

  it("refuses a URI that create() did not make", async () => {
    const out = await remove(env, `drb://${crypto.randomUUID()}`);
    expect(out.error?.code).toBe(ErrorCode.NotFound);
  });

  it("can create the name again, empty", async () => {
    const name = crypto.randomUUID();
    await create(env, `drb://${name}`);
    const db = createClient<Database>(env.DB, { name });
    await db.from("counters").insert({ name: "old", value: 1 });
    await remove(env, `drb://${name}`);
    await create(env, `drb://${name}`);
    const { data } = await db.from("counters").select("name");
    expect(data).toEqual([]);
  });
});
