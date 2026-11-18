import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient } from "../src";
import { signAccess } from "../src/auth/tokens";
import { created } from "./create";
import type { Database } from "./durabase.gen";

// The client over HTTP sends REST requests (src/rest/client.ts). Its API and
// its results stay the same as with the binding.

describe("the client over HTTP", () => {
  async function shop() {
    const name = await created(env.DB, "db", crypto.randomUUID());
    await createClient<Database>(`db://${name}`, { env }).from("orders").insert([
      { id: "LP-1", amount_paise: 100, customer: "{}", customer_email: "asha@example.com", created_at: 1 },
      { id: "LP-2", amount_paise: 300, customer: "{}", customer_email: "asha@example.com", created_at: 2, notes: "a,b" },
    ]);
    await createClient<Database>(`db://${name}`, { env }).from("order_items").insert([{ order_id: "LP-1", product_id: "kit", title: "Kit", quantity: 1 }]);
    const as = async (user: { id: string; email: string }) => {
      const token = await signAccess(env.DURABASE_AUTH_SECRET, { ...user, groups: [] }, "sid");
      const fetchFn = (input: RequestInfo, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${token}`);
        return SELF.fetch(input, { ...init, headers });
      };
      return createClient<Database>(`db://${name}`, { origin: "https://test", fetch: fetchFn });
    };
    return { name, as };
  }

  it("selects with filters, an embed, order and a range", async () => {
    const db = await (await shop()).as({ id: "u-asha", email: "asha@example.com" });
    const r = await db.from("orders").select("id", { order_items: ["title"] }).in("id", ["LP-1", "LP-2"]).order("created_at", { ascending: false }).range(1, 1);
    expect(r).toEqual({ data: [{ id: "LP-1", order_items: [{ title: "Kit" }] }], error: null, count: 1 });

    const one = await db.from("orders").select("notes").eq("notes", "a,b").single();
    expect(one.data).toEqual({ notes: "a,b" });
    const none = await db.from("orders").select("id").is("notes", null).gt("amount_paise", 100).maybeSingle();
    expect(none.data).toBeNull();
  });

  it("writes rows, with and without returning", async () => {
    const db = await (await shop()).as({ id: "u-kiran", email: "kiran@staff.example" });
    const inserted = await db.from("tags").insert({ name: "red", owner: "kiran@staff.example" });
    expect(inserted).toEqual({ data: null, error: null, count: 1 });
    const ignored = await db.from("tags").insert({ name: "red", owner: "kiran@staff.example" }, { onConflict: "ignore" }).select("name");
    expect(ignored).toEqual({ data: [], error: null, count: 0 });
    const updated = await db.from("tags").update({ name: "blue" }).eq("name", "red").select("name").single();
    expect(updated.data).toEqual({ name: "blue" });
    const deleted = await db.from("tags").delete().eq("name", "blue");
    expect(deleted.count).toBe(1);
  });

  it("calls a function and gives an error", async () => {
    const db = await (await shop()).as({ id: "u-asha", email: "asha@example.com" });
    expect((await db.rpc("whoami")).data).toMatchObject({ role: "authenticated", email: "asha@example.com" });
    const refused = await db.from("orders").delete().eq("id", "LP-1");
    expect(refused.error?.code).toBe(-32005);
  });

  it("runs a batch, and rolls it back", async () => {
    const db = await (await shop()).as({ id: "u-asha", email: "asha@example.com" });
    const [a, b] = await db.batch([db.from("orders").select("id").eq("id", "LP-1"), db.rpc("whoami")]);
    expect(a.data).toEqual([{ id: "LP-1" }]);
    expect(b.data).toMatchObject({ email: "asha@example.com" });

    const [x, y] = await db.batch([db.from("orders").update({ state: "paid" }).eq("id", "LP-1"), db.from("orders").delete().eq("id", "LP-2")]);
    expect(x.error).toMatchObject({ code: -32001, data: { failed: 1 } });
    expect(y.error?.code).toBe(-32005);
    expect((await db.from("orders").select("state").eq("id", "LP-1").single()).data).toEqual({ state: "pending" });
  });

  it("gives an error of the full batch to each call", async () => {
    const db = await (await shop()).as({ id: "u-asha", email: "asha@example.com" });
    const results = await db.batch(Array.from({ length: 101 }, () => db.rpc("whoami")));
    const error = { code: -32602, message: "a batch has 100 calls at most" };
    expect(results.map((r) => r.error)).toEqual(results.map(() => error));
  });

  it("matches like patterns with % as the binding does", async () => {
    const { name, as } = await shop();
    const db = await as({ id: "u-asha", email: "asha@example.com" });
    const service = createClient<Database>(`db://${name}`, { env });
    const overHttp = await db.from("orders").select("id").like("notes", "a%");
    const overBinding = await service.from("orders").select("id").like("notes", "a%");
    expect(overHttp.data).toEqual([{ id: "LP-2" }]);
    expect(overHttp.data).toEqual(overBinding.data);
  });
});
