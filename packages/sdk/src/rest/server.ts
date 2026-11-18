// The server side of the REST grammar of wire.ts. Each request becomes one
// call, or one batch, of the Database DO. The DO keeps its call format.

import { restError } from "../http";
import {
  DurabaseError,
  ErrorCode,
  FUNCTION_PREFIX,
  type Call,
  type DeleteParams,
  type InsertParams,
  type RowsResult,
  type RpcError,
  type RpcResponse,
  type SelectParams,
  type UpdateParams,
} from "../protocol";
import { BATCH, batchError, decodeCount, decodeFilter, decodeOrder, decodePrefer, decodeSelect, invalid, isReserved, KEYS, RPC, selectRange, writeRange } from "./wire";

const MAX_BATCH = 100;

type RestKind = "select" | "insert" | "update" | "delete" | "fn" | "batch";

interface RestInput {
  method: string;
  // The parts of the path after /db/<name>.
  path: string[];
  query: URLSearchParams;
  // The parsed JSON body, or undefined for no body.
  body: unknown;
  prefer: string | null;
}

type RestRequest =
  | { ok: true; kind: RestKind; calls: Call[]; representation?: boolean }
  | { ok: false; status: number; error: RpcError; allow?: string };

// A 404 or a 405. A 405 has the methods of the route in allow. A bad
// request is a DurabaseError with InvalidParams.
class RouteError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly allow?: string,
  ) {
    super(message);
  }
}

export function parseRest(input: RestInput): RestRequest {
  try {
    return parse(input);
  } catch (error) {
    if (error instanceof RouteError) {
      const failure = { ok: false as const, status: error.status, error: { code: ErrorCode.InvalidRequest, message: error.message } };
      return error.allow ? { ...failure, allow: error.allow } : failure;
    }
    if (error instanceof DurabaseError) return { ok: false, status: 400, error: error.toJSON() };
    throw error;
  }
}

function parse(input: RestInput): RestRequest {
  const { method, path } = input;

  if (path.length === 2 && path[0] === RPC) {
    if (method !== "POST") throw new RouteError(405, `use POST for /${RPC}/${path[1]}`, "POST");
    const call: Call = { method: `${FUNCTION_PREFIX}${path[1]}`, params: input.body ?? {} };
    return { ok: true, kind: "fn", calls: [call] };
  }
  if (path.length === 1 && path[0] === BATCH) {
    if (method !== "POST") throw new RouteError(405, `use POST for /${BATCH}`, "POST");
    return { ok: true, kind: "batch", calls: batchCalls(input.body) };
  }
  if (path.length !== 1) throw new RouteError(404, `no route /${path.join("/")}`);

  const table = path[0];
  const prefer = decodePrefer(input.prefer);
  const q = parseQuery(input.query);
  const isRead = method === "GET" || method === "HEAD";
  if (!isRead) {
    for (const key of [KEYS.order, KEYS.limit, KEYS.offset]) {
      if (q[key] !== undefined) throw invalid(`${key} applies only to GET`);
    }
  }
  const returning = prefer.representation ? (q.columns ?? ["*"]) : undefined;
  const withReturning = <P extends object>(params: P) => (returning ? { ...params, returning } : params);
  const withWhere = <P extends object>(params: P) => (q.where ? { ...params, where: q.where } : params);

  switch (method) {
    case "GET":
    case "HEAD": {
      const params: SelectParams = { table, ...q };
      return { ok: true, kind: "select", calls: [{ method: "select", params }] };
    }
    case "POST": {
      const body = input.body;
      const isRow = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
      const rows = Array.isArray(body) ? body : [body];
      if (!rows.every(isRow)) throw invalid("the body must be a row or a list of rows");
      const params = withReturning({ table, rows, ...(prefer.ignoreDuplicates ? { onConflict: "ignore" } : {}) }) as InsertParams;
      return { ok: true, kind: "insert", calls: [{ method: "insert", params }], representation: prefer.representation };
    }
    case "PATCH": {
      const set = input.body;
      const isObject = typeof set === "object" && set !== null && !Array.isArray(set);
      if (!isObject) throw invalid("the body must be one object of columns");
      const params = withReturning(withWhere({ table, set })) as UpdateParams;
      return { ok: true, kind: "update", calls: [{ method: "update", params }], representation: prefer.representation };
    }
    case "DELETE": {
      const params = withReturning(withWhere({ table })) as DeleteParams;
      return { ok: true, kind: "delete", calls: [{ method: "delete", params }], representation: prefer.representation };
    }
  }
  throw new RouteError(405, "use GET, POST, PATCH or DELETE", "GET, HEAD, POST, PATCH, DELETE");
}

function batchCalls(body: unknown): Call[] {
  if (!Array.isArray(body)) throw invalid("the body must be a list of calls");
  if (body.length > MAX_BATCH) throw invalid(`a batch has ${MAX_BATCH} calls at most`);
  return body.map((c, i) => {
    const isCall = typeof c === "object" && c !== null && typeof (c as { method?: unknown }).method === "string";
    if (!isCall) throw invalid(`call ${i} of the batch needs a method`);
    const { method, params } = c as Call;
    return params === undefined ? ({ method } as Call) : { method, params };
  });
}

type Query = Omit<SelectParams, "table">;

function parseQuery(query: URLSearchParams): Query {
  const out: Query = {};
  const select = query.get(KEYS.select);
  if (select) out.columns = decodeSelect(select);
  const order = query.get(KEYS.order);
  if (order) out.order = decodeOrder(order);
  for (const key of [KEYS.limit, KEYS.offset]) {
    const raw = query.get(key);
    if (raw !== null) out[key] = decodeCount(key, raw);
  }
  for (const [column, raw] of query) {
    if (isReserved(column)) continue;
    const [op, value] = decodeFilter(column, raw);
    const where = (out.where ??= {});
    (where[column] ??= {})[op as keyof (typeof where)[string]] = value;
  }
  return out;
}

export function restResponse(request: Extract<RestRequest, { ok: true }>, answer: RpcResponse | RpcResponse[]): Response {
  const answers = Array.isArray(answer) ? answer : [answer];
  const failedAt = answers.findIndex((a) => "error" in a && a.error.code !== ErrorCode.BatchRolledBack);
  if (failedAt >= 0) {
    const error = (answers[failedAt] as { error: RpcError }).error;
    const body = request.kind === "batch" ? batchError(error, failedAt) : error;
    return restError(body);
  }
  const results = answers.map((a) => (a as { result: unknown }).result);
  if (request.kind === "batch") return Response.json(results);
  if (request.kind === "fn") return Response.json(results[0] ?? null);

  const rows = results[0] as RowsResult;
  if (request.kind === "select") {
    const offset = (request.calls[0].params as SelectParams).offset ?? 0;
    const range = selectRange(offset, rows.rows?.length ?? 0);
    return Response.json(rows.rows ?? [], { headers: { "content-range": range } });
  }
  const headers = { "content-range": writeRange(rows.count) };
  if (request.representation) return Response.json(rows.rows ?? [], { status: request.kind === "insert" ? 201 : 200, headers });
  return new Response(null, { status: request.kind === "insert" ? 201 : 204, headers });
}
