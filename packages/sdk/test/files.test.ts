import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient } from "../src";
import { signAccess } from "../src/auth/tokens";
import { browserUser } from "./helpers";

// The buckets and the policies come from test/worker.ts and
// test/durabase/policies.yaml:
//
//   media        public, images and text, 1000 bytes at most
//   printables   private, PDFs. A buyer can read them.

const ORIGIN = "https://test";
const media = createClient("files://media", { env });
const printables = createClient("files://printables", { env, origin: ORIGIN });

function freshName(dir = "avatars"): string {
  return `${dir}/${crypto.randomUUID().slice(0, 8)}.txt`;
}

async function bearer(sub: string, groups: string[] = []): Promise<string> {
  return `Bearer ${await signAccess(env.DURABASE_AUTH_SECRET, { id: sub, email: `${sub}@example.com`, groups }, "s1")}`;
}

async function put(name: string, body: string, headers: Record<string, string> = {}) {
  const res = await SELF.fetch(`${ORIGIN}/files/media/${name}`, {
    method: "PUT",
    headers: { "content-type": "text/plain", ...headers },
    body,
  });
  return { status: res.status, body: await outcome(res) };
}

// A 2xx answer is the result, and each other answer is the error.
async function outcome(res: Response): Promise<{ result?: any; error?: any }> {
  const json = await res.json();
  return res.ok ? { result: json } : { error: json };
}

async function list(bucket: string, query: Record<string, string | number>, headers: Record<string, string> = {}) {
  const q = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
  return outcome(await SELF.fetch(`${ORIGIN}/files/${bucket}?${q}`, { headers }));
}

async function removeFile(bucket: string, name: string, headers: Record<string, string> = {}) {
  return outcome(await SELF.fetch(`${ORIGIN}/files/${bucket}/${name}`, { method: "DELETE", headers }));
}

async function r2Keys(prefix: string): Promise<string[]> {
  return (await env.FILES_BUCKET.list({ prefix })).objects.map((o) => o.key);
}

describe("the service role", () => {
  it("uploads, lists and removes a file", async () => {
    const name = freshName();
    const up = await media.upload(name, "hello", { contentType: "text/plain" });
    expect(up.error).toBeNull();
    expect(up.data).toMatchObject({ name, size: 5 });

    const { data: rows } = await media.list(name);
    expect(rows).toEqual([expect.objectContaining({ bucket: "media", name, owner_id: null, size: 5, type: "text/plain" })]);
    expect(await r2Keys(`media/${name}/`)).toEqual([`media/${name}/${up.data!.version}`]);

    expect((await media.remove([name])).data).toEqual([name]);
    expect((await media.list(name)).data).toEqual([]);
    expect(await r2Keys(`media/${name}/`)).toEqual([]);
  });

  it("refuses a file over the size limit, and a type that the bucket does not take", async () => {
    expect((await media.upload(freshName(), "x".repeat(1001), { contentType: "text/plain" })).error).toMatchObject({ data: { reason: "size" } });
    expect((await media.upload(freshName(), "x", { contentType: "application/pdf" })).error).toMatchObject({ data: { reason: "type" } });
    expect((await media.upload("../x", "x", { contentType: "text/plain" })).error).toMatchObject({ message: "not a valid file name: ../x" });
  });

  it("makes a signed link to a private file, which a new upload stops", async () => {
    const name = `atlas/${crypto.randomUUID().slice(0, 8)}.pdf`;
    await printables.upload(name, "%PDF-1", { contentType: "application/pdf" });
    const { data: link } = await printables.createSignedUrl(name, { expiresIn: 60 });
    expect(link).toMatch(/^https:\/\/test\/files\/printables\/atlas\/.+\.pdf\?v=[\w-]+&exp=\d+&sig=[\w-]+$/);

    const ok = await SELF.fetch(link!);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("%PDF-1");

    const forged = await SELF.fetch(link!.replace(/sig=.+$/, "sig=AAAA"));
    expect(forged.status).toBe(403);
    expect(await forged.json()).toEqual({ code: -32005, message: "the link is not valid or expired" });

    await printables.upload(name, "%PDF-2", { contentType: "application/pdf", upsert: true });
    expect((await SELF.fetch(link!)).status).toBe(404);
  });

  it("needs the origin of the site for a signed link", async () => {
    const name = `atlas/${crypto.randomUUID().slice(0, 8)}.pdf`;
    await printables.upload(name, "%PDF", { contentType: "application/pdf" });
    const noOrigin = createClient("files://printables", { env });
    expect((await noOrigin.createSignedUrl(name, { expiresIn: 60 })).error).toMatchObject({ code: -32600 });
  });

  it("needs a secret of 32 characters or more", () => {
    const short = { ...env, DURABASE_AUTH_SECRET: "x".repeat(31) };
    expect(() => createClient("files://printables", { env: short })).toThrow("the secret DURABASE_AUTH_SECRET must have 32 characters or more");
  });
});

describe("uploads over HTTP", () => {
  it("refuses anon, and accepts a signed-in user as the owner", async () => {
    const name = freshName();
    const anon = await put(name, "hi");
    expect(anon.status).toBe(403);
    expect(anon.body).toEqual({ error: { code: -32005, message: `no access to insert files://media/${name}` } });
    expect(await r2Keys(`media/${name}/`)).toEqual([]);

    const ok = await put(name, "hi", { authorization: await bearer("asha") });
    expect(ok.status).toBe(200);
    expect((await media.list(name)).data?.[0]).toMatchObject({ owner_id: "asha" });
  });

  it("refuses a file that exists, and overwrites it with upsert for the owner only", async () => {
    const name = freshName();
    const asha = await bearer("asha");
    const first = await put(name, "one", { authorization: asha });
    const exists = await put(name, "two", { authorization: asha });
    expect(exists.status).toBe(409);
    expect(exists.body).toEqual({ error: { code: -32008, message: `the file exists: ${name}` } });
    expect((await put(name, "two", { authorization: await bearer("ravi"), "x-upsert": "true" })).status).toBe(403);

    const second = await put(name, "two", { authorization: asha, "x-upsert": "true" });
    expect(second.status).toBe(200);
    expect(second.body.result.version).not.toBe(first.body.result.version);
    expect(await r2Keys(`media/${name}/`)).toEqual([`media/${name}/${second.body.result.version}`]);
  });

  it("refuses a policy that does not cover the path", async () => {
    const r = await put("other/x.txt", "x", { authorization: await bearer("asha") });
    expect(r.status).toBe(403);
  });

  it("lets only the owner remove a file", async () => {
    const name = freshName();
    await put(name, "x", { authorization: await bearer("asha") });
    const ravi = await removeFile("media", name, { authorization: await bearer("ravi") });
    expect(ravi.error).toMatchObject({ code: -32005 });
    const asha = await removeFile("media", name, { authorization: await bearer("asha") });
    expect(asha.result).toEqual([name]);
  });
});

describe("downloads", () => {
  it("serves a public file, and a versioned URL with a long cache", async () => {
    const name = freshName();
    const { data } = await media.upload(name, "public", { contentType: "text/plain" });

    const current = await SELF.fetch(`${ORIGIN}${media.getPublicUrl(name)}`);
    expect(await current.text()).toBe("public");
    expect(current.headers.get("cache-control")).toBe("public, max-age=60");
    expect(current.headers.get("content-security-policy")).toContain("sandbox");
    expect(current.headers.get("x-content-type-options")).toBe("nosniff");

    const versioned = await SELF.fetch(`${ORIGIN}${media.getPublicUrl(name, { version: data!.version })}`);
    expect(await versioned.text()).toBe("public");
    expect(versioned.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("serves a private file only to a caller that the select rule accepts", async () => {
    const name = `atlas/${crypto.randomUUID().slice(0, 8)}.pdf`;
    await printables.upload(name, "%PDF", { contentType: "application/pdf" });
    const url = `${ORIGIN}/files/printables/${name}`;

    const anon = await SELF.fetch(url);
    expect(anon.status).toBe(404);
    expect(await anon.json()).toEqual({ code: -32007, message: `no file: files://printables/${name}` });
    expect((await SELF.fetch(url, { headers: { authorization: await bearer("asha") } })).status).toBe(404);
    const buyer = await SELF.fetch(url, { headers: { authorization: await bearer("asha", ["buyer"]) } });
    expect(buyer.status).toBe(200);
    expect(buyer.headers.get("cache-control")).toBe("private, no-store");

    const { data: version } = await printables.list(name);
    const guess = await SELF.fetch(`${url}?v=${version![0].version}`);
    expect(guess.status).toBe(404);
    expect(await guess.json()).toMatchObject({ code: -32007 });
  });

  it("lists only the files that the select rule accepts", async () => {
    const name = `atlas/${crypto.randomUUID().slice(0, 8)}.pdf`;
    await printables.upload(name, "%PDF", { contentType: "application/pdf" });
    expect((await list("printables", { prefix: name })).result).toEqual([]);
    const buyer = await list("printables", { prefix: name }, { authorization: await bearer("asha", ["buyer"]) });
    expect(buyer.result).toHaveLength(1);
  });
  it("keeps the new cookies of a refreshed session on an error", async () => {
    const { cookie } = await browserUser();
    const refreshOnly = cookie.split("; ").filter((c) => c.startsWith("__Host-durabase-refresh="))[0];
    const res = await SELF.fetch(`${ORIGIN}/files/nobucket/a.txt`, { headers: { cookie: refreshOnly } });
    expect(res.ok).toBe(false);
    expect(res.headers.getSetCookie()).toHaveLength(2);
  });
});

describe("a list over HTTP", () => {
  it("sends the methods of the route in Allow with a 405", async () => {
    const bucket = await SELF.fetch(`${ORIGIN}/files/media`, { method: "POST" });
    expect(bucket.status).toBe(405);
    expect(bucket.headers.get("allow")).toBe("GET");
    const file = await SELF.fetch(`${ORIGIN}/files/media/${freshName()}`, { method: "PATCH" });
    expect(file.status).toBe(405);
    expect(file.headers.get("allow")).toBe("GET, HEAD, PUT, DELETE");
    expect(await file.json()).toEqual({ code: -32600, message: "use GET, PUT or DELETE" });
  });

  it("gives 1 file at least and 1000 files at most", async () => {
    const dir = `avatars/${crypto.randomUUID().slice(0, 8)}`;
    await media.upload(`${dir}/a.txt`, "a", { contentType: "text/plain" });
    await media.upload(`${dir}/b.txt`, "b", { contentType: "text/plain" });
    expect((await list("media", { prefix: dir })).result).toHaveLength(2);
    expect((await list("media", { prefix: dir, limit: -1 })).result).toHaveLength(1);
    expect((await list("media", { prefix: dir, limit: 0.5 })).result).toHaveLength(1);
    expect((await list("media", { prefix: dir, limit: 1e9, offset: -5 })).result).toHaveLength(2);
  });
});

describe("a bucket that was public", () => {
  // The object in R2 has the mark of a public file, from the time that the
  // bucket was public. The bucket printables is private now.
  it("serves the old URL of a file only with the select rule", async () => {
    const name = `atlas/${crypto.randomUUID().slice(0, 8)}.pdf`;
    const { data } = await printables.upload(name, "%PDF", { contentType: "application/pdf" });
    await env.FILES_BUCKET.put(`printables/${name}/${data!.version}`, "%PDF", {
      httpMetadata: { contentType: "application/pdf" },
      customMetadata: { public: "1" },
    });
    const url = `${ORIGIN}/files/printables/${name}?v=${data!.version}`;

    const anon = await SELF.fetch(url);
    expect(anon.status).toBe(404);
    expect(await anon.json()).toMatchObject({ code: -32007 });
    const buyer = await SELF.fetch(url, { headers: { authorization: await bearer("asha", ["buyer"]) } });
    expect(buyer.status).toBe(200);
    expect(buyer.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("the files client over HTTP", () => {
  it("uploads and lists with the session of the page", async () => {
    const auth = await bearer("asha");
    const client = createClient("files://media", {
      origin: ORIGIN,
      fetch: (input, init) => SELF.fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), authorization: auth } }),
    });
    const name = freshName();
    const up = await client.upload(name, new Blob(["blob"], { type: "text/plain" }));
    expect(up.error).toBeNull();
    expect((await client.list(name)).data).toHaveLength(1);
    expect((await client.remove([name])).data).toEqual([name]);
    expect((await client.createSignedUrl(name, { expiresIn: 1 })).error).toMatchObject({ code: -32600 });
  });
});
