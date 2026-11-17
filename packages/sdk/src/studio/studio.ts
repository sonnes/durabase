// The studio: a management UI for the durabase Durable Objects of one
// Worker. It serves two routes:
//
//   GET  /_durabase        the UI, one HTML page
//   POST /_durabase/rpc    the admin calls of the UI: { method, params }
//
//   const answer = (await studio(request, env)) ?? (await serve(request, env));
//
// Only an admin gets an answer from /_durabase/rpc. An admin is a user of the
// Auth DO in the group "admin", or a user with an address in the secret
// DURABASE_ADMINS. The studio adds the group "admin" to such a user. Each
// admin call is the service role, so the policies do not apply. Each change
// writes an audit row into the DO that it changed.
//
// Cloudflare cannot list the names of Durable Objects. The options name the
// databases, the realms and the mailboxes of the app, and an admin can type
// each other name.

import type { AuthDO } from "../auth/auth";
import { authenticate } from "../auth/session";
import { MAX_BODY, readJson } from "../body";
import { SERVICE } from "../caller";
import type { DatabaseRpc, Described } from "../database";
import { filesEnv, list as listFiles, remove as removeFiles, type FilesBindings } from "../files/ops";
import { create, createListed, remove } from "../create";
import type { FilesDO } from "../files/files";
import { DEFAULT_REALM, DEFAULT_SECRET } from "../names";
import { ErrorCode, type RpcError, type RpcResponse } from "../protocol";
import { BINDINGS, parseUri, type Address, type Scheme } from "../uri";
import { page } from "./page";

export interface StudioOptions {
  // The path of the studio. The default is /_durabase.
  path?: string;
  // The realm of the admins: the name of the Auth DO. The default is "main".
  realm?: string;
  // The binding of the secret that signs the sessions. The default is
  // DURABASE_AUTH_SECRET.
  secret?: string;
  // The binding of the list of admin addresses, divided by commas. The
  // default is DURABASE_ADMINS.
  admins?: string;
  // The names of the databases, such as ["shop"]. The studio lists them.
  databases?: string[];
  // The realms. The default is [realm].
  realms?: string[];
  // The addresses of the mailboxes.
  mailboxes?: string[];
  // The names of the bindings. The defaults are DB, MAILBOX, AUTH, FILES and
  // FILES_BUCKET.
  bindings?: Partial<Record<Scheme, string>> & FilesBindings;
  // The databases, realms and mailboxes that studio() creates on the first
  // request of each isolate, such as ["db://shop", "auth://main"].
  create?: readonly string[];
}

const ADMIN_GROUP = "admin";
const DEFAULT_ADMINS = "DURABASE_ADMINS";

type Env = Record<string, unknown>;
type Answer = { result: unknown } | { error: RpcError };
type Params = Record<string, unknown>;

export async function studio(request: Request, env: unknown, options: StudioOptions = {}): Promise<Response | undefined> {
  await createListed(env as object, options.create, { bindings: options.bindings });
  const base = (options.path ?? "/_durabase").replace(/\/$/, "");
  const url = new URL(request.url);
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return undefined;

  const rest = url.pathname.slice(base.length);
  const realm = options.realm ?? DEFAULT_REALM;
  if (rest === "" || rest === "/") {
    if (request.method !== "GET") return new Response("use GET", { status: 405 });
    return new Response(page({ realm, base }), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  }
  if (rest !== "/rpc") return new Response("not found", { status: 404 });
  if (request.method !== "POST") return failed({ code: ErrorCode.InvalidRequest, message: "use POST" }, 405);

  const e = env as Env;
  const secretName = options.secret ?? DEFAULT_SECRET;
  const secret = typeof e[secretName] === "string" ? (e[secretName] as string) : undefined;
  if (!secret) return failed({ code: ErrorCode.InternalError, message: `the Worker needs the secret ${secretName}` }, 500);

  const authBinding = options.bindings?.auth ?? BINDINGS.auth;
  const authNs = e[authBinding] as DurableObjectNamespace<AuthDO> | undefined;
  if (!authNs) return failed({ code: ErrorCode.InternalError, message: `the Worker has no binding ${authBinding}` }, 500);
  const authDO = () => authNs.get(authNs.idFromName(realm));

  const session = await authenticate(request, secret, authDO);
  const withCookies = (res: Response) => {
    for (const c of session.cookies) res.headers.append("set-cookie", c);
    return res;
  };
  if (session.auth.role !== "authenticated") {
    return withCookies(failed({ code: ErrorCode.Forbidden, message: "sign in first" }, 401));
  }
  const user = session.auth;
  const email = user.email.toLowerCase();
  const listed = String(e[options.admins ?? DEFAULT_ADMINS] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(email);
  const inGroup = user.groups.includes(ADMIN_GROUP);
  if (!listed && !inGroup) {
    return withCookies(failed({ code: ErrorCode.Forbidden, message: `${email} is not an admin` }, 403));
  }

  const body = await readJson(request, MAX_BODY);
  if (!body.ok) return withCookies(failed(body.error, body.status));
  const call = body.value as { method?: unknown; params?: unknown };
  if (typeof call !== "object" || call === null || typeof call.method !== "string") {
    return withCookies(failed({ code: ErrorCode.InvalidRequest, message: "the body needs a method" }, 400));
  }
  const params = (typeof call.params === "object" && call.params !== null ? call.params : {}) as Params;

  // The first call of the page adds the group to an admin of the list, so
  // the next access token of the user carries it.
  if (call.method === "me" && listed && !inGroup) {
    await rpc(authDO() as unknown as DatabaseRpc, "fn.set_groups", { id: user.sub, groups: [...user.groups, ADMIN_GROUP] });
  }

  const admin = new Admin(e, options, email);
  let answer: Answer;
  try {
    answer = await admin.call(call.method, params);
  } catch (error) {
    console.error("durabase studio:", error);
    answer = { error: { code: ErrorCode.InternalError, message: error instanceof Error ? error.message : String(error) } };
  }
  return withCookies(Response.json(answer, { headers: { "cache-control": "no-store" } }));
}

function failed(error: RpcError, status: number): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}

function invalid(message: string): Answer {
  return { error: { code: ErrorCode.InvalidParams, message } };
}

function str(p: Params, key: string): string | undefined {
  return typeof p[key] === "string" ? (p[key] as string) : undefined;
}

function num(p: Params, key: string): number | undefined {
  return typeof p[key] === "number" ? (p[key] as number) : undefined;
}

function obj(p: Params, key: string): Record<string, unknown> | undefined {
  const v = p[key];
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

// One JSON-RPC call to a database, a realm or a mailbox, as the service role.
async function rpc(stub: DatabaseRpc, method: string, params: unknown): Promise<Answer> {
  const out = (await stub.rpc({ jsonrpc: "2.0", id: 1, method, params })) as RpcResponse | undefined;
  if (!out) return { result: null };
  return "error" in out ? { error: out.error } : { result: out.result };
}

// A where clause with an eq filter for each column of the key.
function keyWhere(key: Record<string, unknown> | undefined): Record<string, { eq: unknown }> | undefined {
  if (!key || Object.keys(key).length === 0) return undefined;
  return Object.fromEntries(Object.entries(key).map(([k, v]) => [k, { eq: v }]));
}

class Admin {
  constructor(
    private env: Env,
    private options: StudioOptions,
    private email: string,
  ) {}

  async call(method: string, p: Params): Promise<Answer> {
    switch (method) {
      case "me":
        return {
          result: {
            email: this.email,
            databases: this.options.databases ?? [],
            realms: this.options.realms ?? [this.options.realm ?? DEFAULT_REALM],
            mailboxes: this.options.mailboxes ?? [],
          },
        };

      case "create": {
        const out = await create(this.env, str(p, "uri") ?? "", { actor: this.email, bindings: this.options.bindings });
        return out.error ? { error: out.error } : { result: out };
      }
      case "remove": {
        const out = await remove(this.env, str(p, "uri") ?? "", { bindings: this.options.bindings });
        return out.error ? { error: out.error } : { result: out };
      }

      case "db.describe": {
        const ns = this.#stub(p);
        if ("error" in ns) return ns;
        const out = (await ns.stub.describe()) as Described;
        return out.error !== undefined ? { error: { code: ErrorCode.NotFound, message: out.error } } : { result: out };
      }
      case "db.rows": {
        const ns = this.#stub(p);
        if ("error" in ns) return ns;
        const table = str(p, "table");
        if (!table) return invalid("db.rows needs a table");
        const order = Array.isArray(p.order) ? p.order : undefined;
        const out = await rpc(ns.stub, "select", {
          table,
          where: obj(p, "where"),
          order,
          limit: Math.min(Math.max(num(p, "limit") ?? 50, 1), 500),
          offset: Math.max(num(p, "offset") ?? 0, 0),
        });
        return "error" in out ? out : { result: (out.result as { rows: unknown[] }).rows };
      }
      case "db.insert":
      case "db.update":
      case "db.delete":
        return this.#write(method, p);

      case "auth.revoke": {
        const sid = str(p, "sid");
        if (!sid) return invalid("auth.revoke needs a sid");
        return this.#fn(p, "auth", "fn.sign_out", { sid }, "revoke", `sessions/${sid}`);
      }
      case "auth.groups": {
        const id = str(p, "id");
        if (!id || !Array.isArray(p.groups)) return invalid("auth.groups needs an id and groups");
        return this.#fn(p, "auth", "fn.set_groups", { id, groups: p.groups }, "groups", `users/${id}`, { groups: p.groups });
      }

      case "mail.retry": {
        const id = str(p, "id");
        if (!id) return invalid("mail.retry needs an id");
        return this.#fn(p, "mail", "fn.retry", { id }, "retry", `messages/${id}`);
      }

      case "files.buckets":
        return { result: await this.#files().files.buckets() };
      case "files.list": {
        const bucket = str(p, "bucket");
        if (!bucket) return invalid("files.list needs a bucket");
        const out = await listFiles(this.#files(), SERVICE, { bucket, prefix: str(p, "prefix"), limit: num(p, "limit"), offset: num(p, "offset") });
        return out.ok ? { result: out.value } : { error: out.error };
      }
      case "files.remove": {
        const bucket = str(p, "bucket");
        const names = Array.isArray(p.names) ? p.names.filter((n): n is string => typeof n === "string") : [];
        if (!bucket || names.length === 0) return invalid("files.remove needs a bucket and names");
        const fe = this.#files();
        const out = await removeFiles(fe, SERVICE, { bucket, names });
        if (!out.ok) return { error: out.error };
        for (const name of out.value) await (fe.files as unknown as FilesDO).record(this.email, "delete", `${bucket}/${name}`);
        return { result: out.value };
      }

      case "audit.list": {
        const options = { path: str(p, "path"), before: num(p, "before"), limit: num(p, "limit") };
        if (str(p, "uri") === "files") return { result: await (this.#files().files as unknown as FilesDO).auditLog(options) };
        const ns = this.#stub(p);
        if ("error" in ns) return ns;
        return { result: await ns.stub.auditLog(options) };
      }
    }
    return { error: { code: ErrorCode.MethodNotFound, message: `unknown method: ${method}` } };
  }

  async #write(method: "db.insert" | "db.update" | "db.delete", p: Params): Promise<Answer> {
    const ns = this.#stub(p);
    if ("error" in ns) return ns;
    const table = str(p, "table");
    if (!table) return invalid(`${method} needs a table`);
    const key = obj(p, "key");
    let out: Answer;
    let detail: unknown;
    if (method === "db.insert") {
      const row = obj(p, "row");
      if (!row) return invalid("db.insert needs a row");
      out = await rpc(ns.stub, "insert", { table, rows: [row] });
      detail = { row };
    } else {
      const where = keyWhere(key);
      if (!where) return invalid(`${method} needs the key of the row`);
      if (method === "db.update") {
        const set = obj(p, "set");
        if (!set) return invalid("db.update needs set");
        out = await rpc(ns.stub, "update", { table, set, where });
        detail = { key, set };
      } else {
        out = await rpc(ns.stub, "delete", { table, where });
        detail = { key };
      }
    }
    if ("error" in out) return out;
    const count = (out.result as { count: number }).count;
    await ns.stub.record(this.email, method.slice(3), table, JSON.stringify(detail));
    return { result: { count } };
  }

  // Calls a function of an Auth DO or a Mailbox DO, and writes an audit row.
  async #fn(p: Params, scheme: Scheme, fn: string, args: unknown, action: string, path: string, detail?: unknown): Promise<Answer> {
    const ns = this.#stub(p);
    if ("error" in ns) return ns;
    if (ns.address.scheme !== scheme) return invalid(`${fn} needs a ${scheme}:// URI`);
    const out = await rpc(ns.stub, fn, args);
    if ("error" in out) return out;
    await ns.stub.record(this.email, action, path, detail === undefined ? undefined : JSON.stringify(detail));
    return { result: out.result };
  }

  #stub(p: Params): { stub: DatabaseRpc; address: Address; uri: string } | { error: RpcError } {
    const uri = str(p, "uri") ?? "";
    let address: Address;
    try {
      address = parseUri(uri);
    } catch (error) {
      return { error: { code: ErrorCode.InvalidParams, message: (error as Error).message } };
    }
    if (address.scheme === "files" || address.path.length > 0) {
      return { error: { code: ErrorCode.InvalidParams, message: `not the URI of a database, a realm or a mailbox: ${uri}` } };
    }
    const binding = this.options.bindings?.[address.scheme] ?? BINDINGS[address.scheme];
    const ns = this.env[binding] as DurableObjectNamespace | undefined;
    if (!ns) return { error: { code: ErrorCode.InternalError, message: `the Worker has no binding ${binding}` } };
    return { stub: ns.get(ns.idFromName(address.authority)) as unknown as DatabaseRpc, address, uri: `${address.scheme}://${address.authority}` };
  }

  #files() {
    return filesEnv(this.env, this.options.bindings ?? {});
  }
}
