// The client side of the REST grammar of wire.ts. It turns each call into
// one REST request, and each REST response back into a JSON-RPC response, so
// the client keeps one format for each transport.
//
// The browser imports this file. It must not import cloudflare:workers.

import {
  ErrorCode,
  FUNCTION_PREFIX,
  rolledBack,
  type Call,
  type DeleteParams,
  type Id,
  type InsertParams,
  type RpcError,
  type RpcRequest,
  type RpcResponse,
  type SelectParams,
  type Transport,
  type UpdateParams,
} from "../protocol";
import type { Result } from "../types";
import { BATCH, encodeOrder, encodePrefer, encodeSelect, encodeWhere, KEYS, rangeCount, RPC, splitBatchError, type BatchError } from "./wire";

type FetchFn = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

export function failed(error: RpcError): Result<never> {
  return { data: null, error, count: null };
}

// The JSON answer of a durabase route. An error has a status that is not 2xx
// and the body { code, message, data? }. An empty body is null.
export async function readAnswer<T>(res: Response): Promise<Result<T>> {
  const unknownAnswer = { code: ErrorCode.InternalError, message: `the server answered ${res.status}` };
  let body: unknown = null;
  try {
    const text = await res.text();
    if (text) body = JSON.parse(text);
  } catch {
    return failed(unknownAnswer);
  }
  if (res.ok) return { data: body as T, error: null, count: null };
  const isError = typeof body === "object" && body !== null && typeof (body as RpcError).code === "number";
  return failed(isError ? (body as RpcError) : unknownAnswer);
}

// base is the URL of the database, such as https://shop.example/db/shop.
export function restTransport(fetchFn: FetchFn, base: string, headers: Record<string, string> = {}): Transport {
  return async (body) => {
    if (Array.isArray(body)) {
      const calls = body.map((r) => ({ method: r.method, params: r.params }) as Call);
      const request = batchRequest(calls, base, headers);
      return fromBatch(body, await fetchFn(request.url, request.init));
    }
    const request = toRequest({ method: body.method, params: body.params } as Call, base, headers);
    return fromResponse(body, await fetchFn(request.url, request.init));
  };
}

interface RestCall {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  prefer?: string;
}

function init(call: RestCall, headers: Record<string, string>): RequestInit {
  const h: Record<string, string> = { ...headers };
  if (call.body !== undefined) h["content-type"] = "application/json";
  if (call.prefer) h.prefer = call.prefer;
  const out: RequestInit = { method: call.method, headers: h };
  if (call.body !== undefined) out.body = JSON.stringify(call.body);
  return out;
}

export interface RestRequest {
  url: string;
  init: RequestInit;
}

// The REST request of one call, on the database at base.
export function toRequest(call: Call, base: string, headers: Record<string, string> = {}): RestRequest {
  if (call.method.startsWith(FUNCTION_PREFIX)) {
    const name = encodeURIComponent(call.method.slice(FUNCTION_PREFIX.length));
    return { url: `${base}/${RPC}/${name}`, init: init({ method: "POST", body: call.params ?? {} }, headers) };
  }
  const query = new URLSearchParams();
  const url = (table: string) => {
    const q = query.toString();
    const path = `${base}/${encodeURIComponent(table)}`;
    return q ? `${path}?${q}` : path;
  };

  if (call.method === "select") {
    const p = call.params as SelectParams;
    encodeWhere(query, p.where);
    if (p.columns?.length) query.set(KEYS.select, encodeSelect(p.columns));
    if (p.order?.length) query.set(KEYS.order, encodeOrder(p.order));
    if (p.limit !== undefined) query.set(KEYS.limit, String(p.limit));
    if (p.offset !== undefined) query.set(KEYS.offset, String(p.offset));
    return { url: url(p.table), init: init({ method: "GET" }, headers) };
  }

  const write = writeOf(call);
  if (!write) throw new TypeError(`unknown method: ${call.method}`);
  const p = call.params as InsertParams | UpdateParams | DeleteParams;
  if ("where" in p) encodeWhere(query, p.where);
  if (p.returning) query.set(KEYS.select, p.returning.join(","));
  const prefer = encodePrefer({
    representation: p.returning !== undefined,
    ignoreDuplicates: "onConflict" in p && p.onConflict === "ignore",
  });
  return { url: url(p.table), init: init({ ...write, prefer }, headers) };
}

export function batchRequest(calls: Call[], base: string, headers: Record<string, string> = {}): RestRequest {
  return { url: `${base}/${BATCH}`, init: init({ method: "POST", body: calls }, headers) };
}

function writeOf(call: Call): RestCall | undefined {
  switch (call.method) {
    case "insert":
      return { method: "POST", body: (call.params as InsertParams).rows };
    case "update":
      return { method: "PATCH", body: (call.params as UpdateParams).set };
    case "delete":
      return { method: "DELETE" };
  }
  return undefined;
}

async function fromResponse(request: RpcRequest, res: Response): Promise<RpcResponse> {
  const id: Id = request.id ?? null;
  const answer = await readAnswer<unknown>(res);
  if (answer.error) return { jsonrpc: "2.0", id, error: splitBatchError(answer.error).error };
  if (request.method.startsWith(FUNCTION_PREFIX)) return { jsonrpc: "2.0", id, result: answer.data };

  const rows = answer.data as Record<string, unknown>[] | null;
  if (request.method === "select") {
    const list = rows ?? [];
    return { jsonrpc: "2.0", id, result: { rows: list, count: list.length } };
  }
  const count = rangeCount(res.headers.get("content-range"));
  return { jsonrpc: "2.0", id, result: rows ? { rows, count } : { count } };
}

// A batch error with no index of a failed call is an error of the full
// request, such as a body that is too large. Each call then gets it.
async function fromBatch(requests: RpcRequest[], res: Response): Promise<RpcResponse[]> {
  const ids = requests.map((r) => r.id ?? null);
  const answer = await readAnswer<unknown[]>(res);
  if (answer.error) {
    const { error, failed: at } = splitBatchError(answer.error as BatchError);
    return ids.map((id, i) => {
      const isRolledBack = at !== undefined && i !== at;
      return { jsonrpc: "2.0", id, error: isRolledBack ? rolledBack(at) : error };
    });
  }
  const results = answer.data ?? [];
  return ids.map((id, i) => ({ jsonrpc: "2.0", id, result: results[i] ?? null }));
}
