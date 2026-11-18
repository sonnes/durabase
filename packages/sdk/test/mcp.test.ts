import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { create, createClient, mcp as mcpServer, type Mailbox } from "../src";
import { MCP_VERSION } from "../src/mcp";
import { signAccess } from "../src/auth/tokens";
import { created } from "./create";
import type { Database } from "./durabase.gen";

// The MCP server of the test Worker: POST https://test/mcp.
// ops@shop.example is an admin: test/wrangler.jsonc does not list it, so the
// token carries the group admin. The OAuth server (oauth.test.ts) signs each
// token of /mcp with the audience https://test/mcp.

const URL_ = "https://test/mcp";

async function token(email = "ops@shop.example", groups = ["admin"]) {
  return signAccess(env.DURABASE_AUTH_SECRET, { id: `u-${email}`, email, groups }, "sid", Date.now(), { aud: URL_, client: "Claude" });
}

function meta() {
  return {
    "io.modelcontextprotocol/protocolVersion": MCP_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "OtherClient", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

interface Options {
  headers?: Record<string, string>;
  bearer?: string | null;
  id?: number | null;
}

async function mcpRequest(method: string, params: Record<string, unknown> = {}, o: Options = {}): Promise<Request> {
  const bearer = o.bearer === undefined ? await token() : o.bearer;
  const name = (params.name ?? params.uri) as string | undefined;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MCP_VERSION,
    "mcp-method": method,
    ...(name ? { "mcp-name": name } : {}),
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    ...o.headers,
  };
  const body: Record<string, unknown> = { jsonrpc: "2.0", method, params: { ...params, _meta: meta() } };
  if (o.id !== null) body.id = o.id ?? 1;
  return new Request(URL_, { method: "POST", headers, body: JSON.stringify(body) });
}

async function answerOf(res: Response) {
  const text = await res.text();
  return { res, body: text ? (JSON.parse(text) as { result?: any; error?: { code: number; message: string; data?: any } }) : undefined };
}

async function mcp(method: string, params: Record<string, unknown> = {}, o: Options = {}) {
  return answerOf(await SELF.fetch(await mcpRequest(method, params, o)));
}

async function tool(name: string, args: Record<string, unknown>) {
  const { body } = await mcp("tools/call", { name, arguments: args });
  return body!.result as { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean };
}

describe("the transport", () => {
  it("accepts only POST", async () => {
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await SELF.fetch(URL_, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("refuses an Origin of another site", async () => {
    const { res, body } = await mcp("tools/list", {}, { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(body?.error?.code).toBe(-32600);
  });

  it("refuses another protocol version", async () => {
    const { res, body } = await mcp("tools/list", {}, { headers: { "mcp-protocol-version": "2025-11-25" } });
    expect(res.status).toBe(400);
    expect(body?.error).toEqual({ code: -32022, message: "Unsupported protocol version", data: { supported: [MCP_VERSION], requested: "2025-11-25" } });
  });

  it("refuses initialize, the handshake of older versions", async () => {
    const { res, body } = await mcp("initialize", {}, { headers: { "mcp-protocol-version": "2025-11-25" } });
    expect(res.status).toBe(400);
    expect(body?.error?.code).toBe(-32022);
  });

  it.each<{ name: string; headers: Record<string, string>; message: string }>([
    { name: "no version header", headers: { "mcp-protocol-version": "" }, message: "Header mismatch: the MCP-Protocol-Version header is missing" },
    { name: "a wrong method header", headers: { "mcp-method": "tools/call" }, message: "Header mismatch: Mcp-Method header value 'tools/call' does not match body value 'tools/list'" },
  ])("refuses $name", async ({ headers, message }) => {
    const { res, body } = await mcp("tools/list", {}, { headers });
    expect(res.status).toBe(400);
    expect(body?.error).toEqual({ code: -32020, message });
  });

  it("checks Mcp-Name, also in base64", async () => {
    const wrong = await mcp("tools/call", { name: "buckets.list", arguments: {} }, { headers: { "mcp-name": "files.list" } });
    expect(wrong.res.status).toBe(400);
    expect(wrong.body?.error?.code).toBe(-32020);
    const encoded = await mcp("tools/call", { name: "buckets.list", arguments: {} }, { headers: { "mcp-name": `=?base64?${btoa("buckets.list")}?=` } });
    expect(encoded.res.status).toBe(200);
  });

  it("answers an unknown method with 404", async () => {
    const { res, body } = await mcp("prompts/list");
    expect(res.status).toBe(404);
    expect(body?.error?.code).toBe(-32601);
  });

  it("answers a notification with 202 and no body", async () => {
    const { res, body } = await mcp("notifications/cancelled", {}, { id: null });
    expect(res.status).toBe(202);
    expect(body).toBeUndefined();
  });

  it("answers only its own paths, and throws for a short secret on them", async () => {
    const short = { ...env, DURABASE_AUTH_SECRET: "x".repeat(31) };
    expect(await mcpServer(new Request("https://test/db/x/t"), short)).toBeUndefined();
    await expect(mcpServer(await mcpRequest("tools/list"), short)).rejects.toThrow("the secret DURABASE_AUTH_SECRET must have 32 characters or more");
  });

  it("answers a body that is not JSON with a parse error", async () => {
    const res = await SELF.fetch(URL_, { method: "POST", headers: { authorization: `Bearer ${await token()}` }, body: "{" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32700 } });
  });
});

describe("the admin check", () => {
  it("answers 401 with no token", async () => {
    const { res } = await mcp("tools/list", {}, { bearer: null });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer /);
  });

  it("answers 403 for a user who is not an admin", async () => {
    const { res, body } = await mcp("tools/list", {}, { bearer: await token("asha@example.com", []) });
    expect(res.status).toBe(403);
    expect(body?.error?.message).toBe("asha@example.com is not an admin");
  });

  it("accepts an address of DURABASE_ADMINS", async () => {
    const { res } = await mcp("tools/list", {}, { bearer: await token("boss@shop.example", []) });
    expect(res.status).toBe(200);
  });
});

describe("discovery and tools", () => {
  it("describes the server", async () => {
    const { body } = await mcp("server/discover");
    expect(body?.result).toMatchObject({
      resultType: "complete",
      supportedVersions: [MCP_VERSION],
      capabilities: { tools: {}, resources: {} },
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "durabase" } },
    });
    expect(body?.result.instructions).toContain("rows.select");
  });

  it("lists each action as a tool, with a schema and hints", async () => {
    const { body } = await mcp("tools/list");
    const tools = body!.result.tools as { name: string; inputSchema: any; annotations: any }[];
    expect(body!.result).toMatchObject({ resultType: "complete", ttlMs: expect.any(Number), cacheScope: "public" });
    expect(tools.map((t) => t.name)).toContain("rows.select");
    expect(tools.map((t) => t.name)).toContain("sessions.revoke");
    const select = tools.find((t) => t.name === "rows.select")!;
    expect(select.inputSchema).toMatchObject({ type: "object", required: ["database", "table"] });
    expect(select.annotations).toMatchObject({ readOnlyHint: true });
    const remove = tools.find((t) => t.name === "databases.remove")!;
    expect(remove.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    for (const t of tools) expect(t.name).toMatch(/^[a-z_]+\.[a-z_]+$/);
  });

  it("calls a tool, and writes an audit row with the client", async () => {
    const database = crypto.randomUUID();
    await create(env, `db://${database}`);
    const inserted = await tool("rows.insert", { database, table: "counters", rows: [{ name: "a", value: 1 }] });
    expect(inserted.isError).toBeFalsy();
    expect(inserted.structuredContent).toEqual({ rows: [{ name: "a", value: 1 }], count: 1 });
    expect(JSON.parse(inserted.content[0].text)).toEqual(inserted.structuredContent);

    const selected = await tool("rows.select", { database, table: "counters", where: { value: { gte: 1 } } });
    expect(selected.structuredContent).toEqual({ result: [{ name: "a", value: 1 }] });

    const audit = await tool("audit.list", { uri: `db://${database}`, path: "counters" });
    const row = audit.structuredContent.result[0];
    expect(row).toMatchObject({ actor: "ops@shop.example", action: "insert", path: "counters" });
    expect(JSON.parse(row.detail)).toMatchObject({ via: "Claude" });
  });

  it("calls a private function", async () => {
    const database = crypto.randomUUID();
    await create(env, `db://${database}`);
    const out = await tool("functions.call", { database, name: "create_order", args: { amountPaise: 900, customer: {}, items: [{ productId: "kit", title: "Kit", quantity: 1 }] } });
    expect(out.structuredContent).toEqual({ id: "LP-1001" });
    const list = await tool("functions.list", { database });
    expect(list.structuredContent.result).toContainEqual({ name: "create_order", public: false });
  });

  it("gives a failed action as a result with isError", async () => {
    const out = await tool("rows.select", { database: crypto.randomUUID(), table: "orders" });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toMatch(/^no database: db:\/\//);
    const bad = await tool("rows.select", { database: "shop" });
    expect(bad).toMatchObject({ isError: true, structuredContent: { error: { code: -32602 } } });
    expect(bad.content[0].text).toMatch(/^table: /);
  });

  it("lists no buckets for a Worker with no Files binding", async () => {
    const { FILES: _, ...noFiles } = env;
    const request = await mcpRequest("tools/call", { name: "buckets.list", arguments: {} });
    const { body } = await answerOf((await mcpServer(request, noFiles))!);
    expect(body?.result.structuredContent).toEqual({ result: [] });
  });

  it("answers an unknown tool with a JSON-RPC error", async () => {
    const { body } = await mcp("tools/call", { name: "db.rows", arguments: {} });
    expect(body?.error).toEqual({ code: -32602, message: "unknown tool: db.rows" });
  });
});

describe("resources", () => {
  it("lists the URIs of the app and the template of a table", async () => {
    const { body } = await mcp("resources/list");
    const uris = (body!.result.resources as { uri: string }[]).map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining(["db://http", "db://session", "auth://main", "mail://orders@shop.example", "files://media"]));
    const templates = await mcp("resources/templates/list");
    expect(templates.body!.result.resourceTemplates).toContainEqual(expect.objectContaining({ uriTemplate: "db://{database}/{table}" }));
  });

  it("reads a database and the rows of a table", async () => {
    const database = crypto.randomUUID();
    await create(env, `db://${database}`);
    await createClient<Database>(env.DB, { name: database }).from("counters").insert({ name: "a", value: 1 });
    const db = await mcp("resources/read", { uri: `db://${database}` });
    expect(db.body!.result).toMatchObject({ resultType: "complete", cacheScope: "private", contents: [{ uri: `db://${database}`, mimeType: "application/json" }] });
    expect(JSON.parse(db.body!.result.contents[0].text).tables.map((t: { name: string }) => t.name)).toContain("counters");
    const table = await mcp("resources/read", { uri: `db://${database}/counters` });
    expect(JSON.parse(table.body!.result.contents[0].text)).toEqual([{ name: "a", value: 1 }]);
  });

  it("reads a realm as databases.describe reads it", async () => {
    const realm = await mcp("resources/read", { uri: "auth://main" });
    const tables = JSON.parse(realm.body!.result.contents[0].text).tables.map((t: { name: string }) => t.name);
    expect(tables).toEqual(expect.arrayContaining(["users", "sessions"]));
  });

  it("reads the messages of a mailbox", async () => {
    const mailbox = await created(env.MAILBOX, "mail", `${crypto.randomUUID().slice(0, 8)}@example.com`);
    const mail = createClient<Mailbox>(env.MAILBOX, { name: mailbox });
    const { data } = await mail.rpc("send", { to: "asha@example.com", subject: "Hi", text: "Hi" });
    const read = await mcp("resources/read", { uri: `mail://${mailbox}` });
    const messages = JSON.parse(read.body!.result.contents[0].text) as { id: string; subject: string }[];
    expect(messages.map((m) => [m.id, m.subject])).toEqual([[data!.id, "Hi"]]);
  });

  it("reads the files of a bucket", async () => {
    const name = `${crypto.randomUUID()}.txt`;
    const media = createClient("files://media", { env });
    expect((await media.upload(name, "hi", { contentType: "text/plain" })).error).toBeNull();
    const read = await mcp("resources/read", { uri: "files://media" });
    const files = JSON.parse(read.body!.result.contents[0].text) as { name: string }[];
    expect(files.map((f) => f.name)).toContain(name);
  });

  it.each(["https://example.com", "db://x/a/b", "files://media/x"])("answers the unknown resource %s with -32002", async (uri) => {
    const { body } = await mcp("resources/read", { uri });
    expect(body?.error?.code).toBe(-32002);
  });
});
