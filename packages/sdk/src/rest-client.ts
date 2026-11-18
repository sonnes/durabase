// The HTTP transport of the client. It turns each call into one REST request
// of /db/<name> (src/rest.ts), and each REST response back into a JSON-RPC
// response, so the client keeps one format for each transport.
//
//   select       GET    /db/shop/orders?select=id&state=eq.paid
//   insert       POST   /db/shop/orders
//   update       PATCH  /db/shop/orders?id=eq.o_1
//   delete       DELETE /db/shop/orders?id=eq.o_1
//   fn.<name>    POST   /db/shop/rpc/<name>
//   a batch      POST   /db/shop/batch
//
// The browser imports this file. It must not import cloudflare:workers.

import { ErrorCode, FUNCTION_PREFIX, type Call, type Column, type Id, type RpcBody, type RpcError, type RpcRequest, type RpcResponse } from "./protocol";

type FetchFn = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

export type Transport = (body: RpcBody) => Promise<RpcResponse | RpcResponse[] | undefined>;

export interface RestCall {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  // The path after /db/<name>, with the query string.
  path: string;
  body?: unknown;
  prefer?: string;
}

interface RowParams {
  table: string;
  columns?: Column[];
  where?: Record<string, Record<string, unknown>>;
  order?: [string, "asc" | "desc"][];
  limit?: number;
  offset?: number;
  rows?: object[];
  set?: object;
  onConflict?: "ignore";
  returning?: string[];
}

// base is the URL of the database, such as https://shop.example/db/shop.
export function restTransport(fetchFn: FetchFn, base: string, headers: Record<string, string> = {}): Transport {
  const send = async (call: RestCall) => {
    const h: Record<string, string> = { ...headers };
    if (call.body !== undefined) h["content-type"] = "application/json";
    if (call.prefer) h.prefer = call.prefer;
    const init: RequestInit = { method: call.method, headers: h };
    if (call.body !== undefined) init.body = JSON.stringify(call.body);
    return fetchFn(`${base}${call.path}`, init);
  };

  return async (body) => {
    if (Array.isArray(body)) {
      const calls = body.map((r) => ({ method: r.method, params: r.params }) as Call);
      const res = await send({ method: "POST", path: "/batch", body: calls });
      return fromBatch(body, res);
    }
    const res = await send(toRequest({ method: body.method, params: body.params } as Call));
    return fromResponse(body, res);
  };
}

export function toRequest(call: Call): RestCall {
  if (call.method.startsWith(FUNCTION_PREFIX)) {
    const name = encodeURIComponent(call.method.slice(FUNCTION_PREFIX.length));
    return { method: "POST", path: `/rpc/${name}`, body: call.params ?? {} };
  }
  const p = call.params as RowParams;
  const query = new URLSearchParams();
  const table = `/${encodeURIComponent(p.table)}`;
  const withQuery = () => {
    const q = query.toString();
    return q ? `${table}?${q}` : table;
  };
  addFilters(query, p.where);

  switch (call.method) {
    case "select": {
      if (p.columns?.length) query.set("select", p.columns.map(selectPart).join(","));
      if (p.order?.length) query.set("order", p.order.map(([c, d]) => `${c}.${d}`).join(","));
      if (p.limit !== undefined) query.set("limit", String(p.limit));
      if (p.offset !== undefined) query.set("offset", String(p.offset));
      return { method: "GET", path: withQuery() };
    }
    case "insert":
    case "update":
    case "delete": {
      const prefer: string[] = [];
      if (p.returning) {
        prefer.push("return=representation");
        query.set("select", p.returning.join(","));
      }
      if (p.onConflict === "ignore") prefer.push("resolution=ignore-duplicates");
      const method = call.method === "insert" ? "POST" : call.method === "update" ? "PATCH" : "DELETE";
      const body = call.method === "insert" ? p.rows : call.method === "update" ? p.set : undefined;
      const out: RestCall = { method, path: withQuery(), body };
      if (prefer.length) out.prefer = prefer.join(", ");
      return out;
    }
  }
  throw new TypeError(`unknown method: ${call.method}`);
}

function selectPart(c: Column): string {
  if (typeof c === "string") return c;
  return Object.entries(c)
    .map(([name, cols]) => `${name}(${cols.join(",")})`)
    .join(",");
}

function addFilters(query: URLSearchParams, where: RowParams["where"]): void {
  for (const [column, ops] of Object.entries(where ?? {})) {
    for (const [op, value] of Object.entries(ops)) {
      query.append(column, filterValue(column, op, value));
    }
  }
}

function filterValue(column: string, op: string, value: unknown): string {
  // eq null is IS NULL in the DO. REST has is.null for it.
  if (op === "eq" && value === null) return "is.null";
  if (op === "neq" && value === null) throw new TypeError(`neq(${column}, null) has no REST form. Use not null in a function.`);
  if (op === "is") return `is.${String(value)}`;
  if (op === "in") {
    const values = Array.isArray(value) ? value : [];
    return `in.(${values.map((v) => quoteListValue(text(v))).join(",")})`;
  }
  return `${op}.${text(value)}`;
}

// The text of a value in a URL. SQLite converts it to the type of the column.
function text(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (v instanceof Date) return String(v.getTime());
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function quoteListValue(v: string): string {
  const needsQuotes = /[,()"\\]/.test(v);
  return needsQuotes ? `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : v;
}

async function readError(res: Response): Promise<RpcError & { failed?: number }> {
  try {
    const body = (await res.json()) as RpcError & { failed?: number };
    if (typeof body.code === "number") return body;
  } catch {
    // The body is not JSON. The error below gives the status.
  }
  return { code: ErrorCode.InternalError, message: `the server answered ${res.status}` };
}

async function fromResponse(request: RpcRequest, res: Response): Promise<RpcResponse | undefined> {
  const id: Id = request.id ?? null;
  if (!res.ok) {
    const { failed: _, ...error } = await readError(res);
    return { jsonrpc: "2.0", id, error };
  }
  if (request.method.startsWith(FUNCTION_PREFIX)) return { jsonrpc: "2.0", id, result: await res.json() };

  if (request.method === "select") {
    const rows = (await res.json()) as Record<string, unknown>[];
    return { jsonrpc: "2.0", id, result: { rows, count: rows.length } };
  }
  const range = res.headers.get("content-range") ?? "";
  const count = Number(range.split("/")[1] ?? 0) || 0;
  const hasRows = res.status !== 204 && res.headers.get("content-type")?.includes("json");
  if (!hasRows) return { jsonrpc: "2.0", id, result: { count } };
  const rows = (await res.json()) as Record<string, unknown>[];
  return { jsonrpc: "2.0", id, result: { rows, count } };
}

async function fromBatch(requests: RpcRequest[], res: Response): Promise<RpcResponse[]> {
  const ids = requests.map((r) => r.id ?? null);
  if (!res.ok) {
    const { failed, ...error } = await readError(res);
    const at = failed ?? 0;
    return ids.map((id, i) => {
      if (i === at) return { jsonrpc: "2.0", id, error };
      const rolledBack: RpcError = {
        code: ErrorCode.BatchRolledBack,
        message: `rolled back, because call ${at} of the batch failed`,
        data: { failed: at },
      };
      return { jsonrpc: "2.0", id, error: rolledBack };
    });
  }
  const results = (await res.json()) as unknown[];
  return ids.map((id, i) => ({ jsonrpc: "2.0", id, result: results[i] ?? null }));
}
