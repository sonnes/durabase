// The MCP server of the app: the admin catalog (admin/catalog.ts) as MCP
// tools, at POST /mcp. It speaks MCP 2026-07-28 over Streamable HTTP, with no
// session: each POST is one JSON-RPC request, and each answer is one JSON
// object.
//
//   const answer = (await mcp(request, env, options)) ?? (await serve(request, env));
//
// Only an admin can call it. An admin is a user of the group "admin", or a
// user with an address in DURABASE_ADMINS (admin/admins.ts). The client gets
// a token from the OAuth server of auth/oauth.ts, which mcp() also serves.
//
//   server/discover            the server, its versions and its capabilities
//   tools/list, tools/call     one tool for each action, such as rows.select
//   resources/list             db://, auth://, mail:// and files:// URIs of the app
//   resources/templates/list   db://{database}/{table}
//   resources/read             a URI as JSON

import { adminOf } from "./admin/admins";
import { ACTIONS, findAction, inputSchema, runAction, type Action, type AdminContext, type AdminOptions, type Answer } from "./admin/catalog";
import type { AuthDO } from "./auth/auth";
import { oauth, resourceMetadataUrl, type FetchFn } from "./auth/oauth";
import { DEFAULT_OIDC_KEY } from "./auth/oidc";
import { verifyAccess } from "./auth/tokens";
import { MAX_BODY, readJson } from "./body";
import { filesEnv } from "./files/ops";
import { DEFAULT_REALM, DEFAULT_SECRET } from "./names";
import { ErrorCode, type Id, type RpcError } from "./protocol";
import { BINDINGS, parseUri } from "./uri";

export const MCP_VERSION = "2026-07-28";

// The JSON-RPC codes of MCP.
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;
const RESOURCE_NOT_FOUND = -32002;

export interface McpOptions extends AdminOptions {
  // The path of the MCP endpoint. The default is /mcp.
  path?: string;
  // The binding of the secret that signs the tokens. The default is
  // DURABASE_AUTH_SECRET.
  secret?: string;
  // The binding of the list of admin addresses. The default is
  // DURABASE_ADMINS.
  admins?: string;
  // The fetch of the OAuth client documents. The default is the global fetch.
  fetch?: FetchFn;
  // The binding of the private JWK that signs the OIDC ID tokens. The
  // default is OIDC_SIGNING_KEY. With no secret, the server gives no ID token.
  oidcKey?: string;
}

const SERVER_INFO = { name: "durabase", title: "durabase admin", version: "0.0.4" };

const INSTRUCTIONS = [
  "The tools manage one durabase app: its databases, users, mailboxes and files.",
  "Each tool is the service role, so the row policies do not apply.",
  "Start with databases.list and databases.describe, then read rows with rows.select.",
  "Each change writes an audit row, which audit.list gives.",
].join(" ");

type Env = Record<string, unknown>;

interface Request_ {
  id?: Id;
  method: string;
  params: Record<string, unknown>;
}

export async function mcp(request: Request, env: unknown, options: McpOptions = {}): Promise<Response | undefined> {
  const url = new URL(request.url);
  const path = (options.path ?? "/mcp").replace(/\/$/, "");
  const e = env as Env;
  const secret = e[options.secret ?? DEFAULT_SECRET] as string | undefined;
  const realm = options.realm ?? DEFAULT_REALM;
  const authNs = e[options.bindings?.auth ?? BINDINGS.auth] as DurableObjectNamespace<AuthDO>;
  if (secret) {
    const answer = await oauth(request, env, {
      path,
      realm,
      secret,
      admins: options.admins,
      authDO: () => authNs.get(authNs.idFromName(realm)),
      fetch: options.fetch,
      oidcKey: typeof e[options.oidcKey ?? DEFAULT_OIDC_KEY] === "string" ? (e[options.oidcKey ?? DEFAULT_OIDC_KEY] as string) : undefined,
    });
    if (answer) return answer;
  }
  if (url.pathname !== path) return undefined;
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) {
    return rpcError(null, { code: ErrorCode.InvalidRequest, message: "the Origin header is not the origin of this server" }, 403);
  }

  const caller = await authorize(request, e, secret, `${url.origin}${path}`, options);
  if (caller instanceof Response) return caller;

  const read = await readJson(request, MAX_BODY);
  if (!read.ok) {
    const status = read.status === 413 ? 413 : 400;
    return rpcError(null, read.error, status);
  }
  const parsed = parseRequest(read.value);
  if ("error" in parsed) return rpcError(null, parsed.error, 400);
  const req = parsed.request;
  // A notification gets 202 and no body. This version has none for the
  // server, so the server only accepts it.
  if (req.id === undefined) return new Response(null, { status: 202 });

  const mismatch = checkHeaders(request, req);
  if (mismatch) return rpcError(req.id, mismatch.error, 400);

  const clientInfo = (req.params._meta as Record<string, { name?: string }> | undefined)?.["io.modelcontextprotocol/clientInfo"];
  const ctx: AdminContext = {
    env: e,
    options: { ...options, realm },
    actor: caller.email,
    via: caller.client ?? (typeof clientInfo?.name === "string" ? clientInfo.name.slice(0, 100) : "MCP"),
    origin: url.origin,
    secret,
  };
  return dispatch(ctx, req);
}

// The admin of the Bearer token, or the answer that refuses the request. The
// token must have the audience of this endpoint, so a token of the browser
// or of the REST routes does not work here.
async function authorize(
  request: Request,
  e: Env,
  secret: string | undefined,
  resource: string,
  options: McpOptions,
): Promise<{ email: string; client?: string } | Response> {
  const origin = new URL(resource).origin;
  const path = new URL(resource).pathname;
  const challenge = { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(origin, path)}"` };
  if (!secret) return rpcError(null, { code: ErrorCode.InternalError, message: `the Worker needs the secret ${DEFAULT_SECRET}` }, 500);
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) {
    return rpcError(null, { code: ErrorCode.Forbidden, message: "the request needs an access token" }, 401, challenge);
  }
  const caller = await verifyAccess(secret, header.slice(7).trim(), Date.now(), resource);
  if (!caller) {
    const invalid = { "www-authenticate": `${challenge["www-authenticate"]}, error="invalid_token"` };
    return rpcError(null, { code: ErrorCode.Forbidden, message: "the access token is not valid" }, 401, invalid);
  }
  const admin = adminOf(e, caller, options.admins);
  if (!admin) return rpcError(null, { code: ErrorCode.Forbidden, message: `${caller.email.toLowerCase()} is not an admin` }, 403);
  return { email: admin.email, client: caller.client };
}

function parseRequest(body: unknown): { request: Request_ } | { error: RpcError } {
  const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
  const b = (isObject ? body : {}) as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const isRequest = isObject && b.jsonrpc === "2.0" && typeof b.method === "string";
  if (!isRequest) return { error: { code: ErrorCode.InvalidRequest, message: "the body must be one JSON-RPC 2.0 request" } };
  const params = typeof b.params === "object" && b.params !== null && !Array.isArray(b.params) ? (b.params as Record<string, unknown>) : {};
  const id = b.id as Id | undefined;
  return { request: { id, method: b.method as string, params } };
}

// The checks of the request headers. The protocol version comes first, so an
// older client sees the supported versions.
function checkHeaders(request: Request, req: Request_): { error: RpcError } | undefined {
  const version = request.headers.get("mcp-protocol-version");
  if (!version) return mismatch("the MCP-Protocol-Version header is missing");
  if (version !== MCP_VERSION) {
    return { error: { code: UNSUPPORTED_VERSION, message: "Unsupported protocol version", data: { supported: [MCP_VERSION], requested: version } } };
  }
  const metaVersion = (req.params._meta as Record<string, unknown> | undefined)?.["io.modelcontextprotocol/protocolVersion"];
  if (metaVersion !== undefined && metaVersion !== version) {
    return mismatch(`MCP-Protocol-Version header value '${version}' does not match body value '${String(metaVersion)}'`);
  }
  const method = request.headers.get("mcp-method");
  if (method === null) return mismatch("the Mcp-Method header is missing");
  if (method !== req.method) return mismatch(`Mcp-Method header value '${method}' does not match body value '${req.method}'`);

  const needsName = req.method === "tools/call" || req.method === "resources/read" || req.method === "prompts/get";
  if (!needsName) return undefined;
  const raw = request.headers.get("mcp-name");
  if (raw === null) return mismatch("the Mcp-Name header is missing");
  const name = decodeHeader(raw);
  const bodyName = req.method === "resources/read" ? req.params.uri : req.params.name;
  if (name !== bodyName) return mismatch(`Mcp-Name header value '${name}' does not match body value '${String(bodyName)}'`);
  return undefined;
}

function mismatch(detail: string): { error: RpcError } {
  return { error: { code: HEADER_MISMATCH, message: `Header mismatch: ${detail}` } };
}

// A header value in the form =?base64?…?= holds the UTF-8 bytes in base64.
function decodeHeader(value: string): string | undefined {
  const m = /^=\?base64\?(.*)\?=$/.exec(value);
  if (!m) return value;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

async function dispatch(ctx: AdminContext, req: Request_): Promise<Response> {
  const id = req.id ?? null;
  switch (req.method) {
    case "ping":
      return result(id, {});
    case "server/discover":
      return result(id, {
        supportedVersions: [MCP_VERSION],
        capabilities: { tools: {}, resources: {} },
        instructions: INSTRUCTIONS,
        ttlMs: 3_600_000,
        cacheScope: "private",
      });
    case "tools/list":
      return result(id, { tools: ACTIONS.map(toolOf), ttlMs: 300_000, cacheScope: "public" });
    case "tools/call": {
      const name = req.params.name;
      const action = typeof name === "string" ? findAction(name) : undefined;
      if (!action) return rpcError(id, { code: ErrorCode.InvalidParams, message: `unknown tool: ${String(name)}` });
      const answer = await runAction(ctx, action.name, req.params.arguments ?? {});
      return result(id, callResult(answer));
    }
    case "resources/list":
      return result(id, { resources: await resourcesOf(ctx), ttlMs: 60_000, cacheScope: "private" });
    case "resources/templates/list":
      return result(id, {
        resourceTemplates: [
          {
            uriTemplate: "db://{database}/{table}",
            name: "table",
            title: "The rows of a table",
            description: "The first 50 rows of one table, as JSON.",
            mimeType: "application/json",
          },
        ],
        ttlMs: 3_600_000,
        cacheScope: "public",
      });
    case "resources/read": {
      const uri = String(req.params.uri ?? "");
      const answer = await readResource(ctx, uri);
      if ("error" in answer) return rpcError(id, answer.error);
      const contents = [{ uri, mimeType: "application/json", text: JSON.stringify(answer.result, null, 2) }];
      return result(id, { contents, ttlMs: 0, cacheScope: "private" });
    }
  }
  return rpcError(id, { code: ErrorCode.MethodNotFound, message: `unknown method: ${req.method}` }, 404);
}

function toolOf(a: Action) {
  const annotations: Record<string, boolean> = { readOnlyHint: a.hints.readOnly === true };
  if (!a.hints.readOnly) {
    if (a.hints.destructive !== undefined) annotations.destructiveHint = a.hints.destructive;
    if (a.hints.idempotent) annotations.idempotentHint = true;
  }
  annotations.openWorldHint = false;
  return { name: a.name, description: a.description, inputSchema: inputSchema(a), annotations };
}

// The result of tools/call. A failed action is a result with isError, so the
// model can correct the call.
function callResult(answer: Answer) {
  if ("error" in answer) {
    return { content: [{ type: "text", text: answer.error.message }], structuredContent: { error: answer.error }, isError: true };
  }
  const value = answer.result ?? null;
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  const structured = isObject ? value : { result: value };
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: structured };
}

async function resourcesOf(ctx: AdminContext) {
  const o = ctx.options;
  const out: { uri: string; name: string; description: string; mimeType: string }[] = [];
  for (const name of o.databases ?? []) out.push({ uri: `db://${name}`, name, description: "A database: its tables and schema", mimeType: "application/json" });
  for (const name of o.realms ?? [o.realm ?? DEFAULT_REALM]) {
    out.push({ uri: `auth://${name}`, name, description: "A realm: its newest users", mimeType: "application/json" });
  }
  for (const name of o.mailboxes ?? []) out.push({ uri: `mail://${name}`, name, description: "A mailbox: its newest messages", mimeType: "application/json" });
  const fe = filesEnv(ctx.env, o.bindings ?? {});
  try {
    for (const b of await fe.files.buckets()) out.push({ uri: `files://${b.name}`, name: b.name, description: "A bucket: its files", mimeType: "application/json" });
  } catch {
    // The Worker has no Files DO.
  }
  return out;
}

async function readResource(ctx: AdminContext, uri: string): Promise<Answer> {
  let address;
  try {
    address = parseUri(uri);
  } catch {
    return { error: { code: RESOURCE_NOT_FOUND, message: `not a resource of this server: ${uri}` } };
  }
  const { scheme, authority, path } = address;
  if (scheme === "db" && path.length === 0) return runAction(ctx, "databases.describe", { database: authority });
  if (scheme === "db" && path.length === 1) return runAction(ctx, "rows.select", { database: authority, table: path[0] });
  if (scheme === "auth" && path.length === 0) return runAction(ctx, "users.list", { realm: authority });
  if (scheme === "mail" && path.length === 0) return runAction(ctx, "messages.list", { mailbox: authority });
  if (scheme === "files" && path.length === 0) return runAction(ctx, "files.list", { bucket: authority });
  return { error: { code: RESOURCE_NOT_FOUND, message: `not a resource of this server: ${uri}` } };
}

function result(id: Id, value: Record<string, unknown>): Response {
  const body = {
    jsonrpc: "2.0",
    id,
    result: { resultType: "complete", ...value, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } },
  };
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}

function rpcError(id: Id, error: RpcError, status = 200, headers: Record<string, string> = {}): Response {
  const body = id === null ? { jsonrpc: "2.0", error } : { jsonrpc: "2.0", id, error };
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}
