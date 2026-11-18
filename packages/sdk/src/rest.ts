// The REST routes of a database, in the style of PostgREST. Each request
// becomes one call, or one batch, of the Database DO. The DO keeps its call
// format.
//
//   GET    /db/<name>/<table>?select=&<col>=<op>.<v>&order=&limit=&offset=   select
//   POST   /db/<name>/<table>           body: a row or a list of rows          insert
//   PATCH  /db/<name>/<table>?<filters> body: the columns to set               update
//   DELETE /db/<name>/<table>?<filters>                                        delete
//   POST   /db/<name>/rpc/<fn>          body: the arguments                    fn.<fn>
//   POST   /db/<name>/batch             body: [{ method, params }]             one transaction
//
// The Prefer header:
//   return=representation   a write gives the changed rows. Else it gives no body.
//   resolution=ignore-duplicates   an insert skips a row that breaks a key.
//
// A filter value stays a string. SQLite converts it to the type of the
// column, so amount_paise=gte.100 compares numbers.

import { ErrorCode, Op, type Call, type Column, type RowsResult, type RpcError, type RpcResponse } from "./protocol";

// The largest batch, in calls.
export const MAX_BATCH = 100;

export type RestKind = "select" | "insert" | "update" | "delete" | "fn" | "batch";

export interface RestInput {
  method: string;
  // The parts of the path after /db/<name>.
  path: string[];
  query: URLSearchParams;
  // The parsed JSON body, or undefined for no body.
  body: unknown;
  prefer: string | null;
}

export type RestRequest =
  | { ok: true; kind: RestKind; calls: Call[]; representation?: boolean }
  | { ok: false; status: number; error: RpcError };

const RESERVED = new Set(["select", "order", "limit", "offset"]);
const OPS: readonly string[] = Op.options;

class RestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new RestError(400, message);

export function parseRest(input: RestInput): RestRequest {
  try {
    return parse(input);
  } catch (error) {
    if (!(error instanceof RestError)) throw error;
    const code = error.status === 400 ? ErrorCode.InvalidParams : ErrorCode.InvalidRequest;
    return { ok: false, status: error.status, error: { code, message: error.message } };
  }
}

function parse(input: RestInput): RestRequest {
  const { method, path } = input;

  if (path.length === 2 && path[0] === "rpc") {
    if (method !== "POST") throw new RestError(405, `use POST for /rpc/${path[1]}`);
    const call: Call = { method: `fn.${path[1]}`, params: input.body ?? {} };
    return { ok: true, kind: "fn", calls: [call] };
  }
  if (path.length === 1 && path[0] === "batch") {
    if (method !== "POST") throw new RestError(405, "use POST for /batch");
    return { ok: true, kind: "batch", calls: batchCalls(input.body) };
  }
  if (path.length !== 1) throw new RestError(404, `no route /${path.join("/")}`);

  const table = path[0];
  const prefer = parsePrefer(input.prefer);
  const q = parseQuery(input.query);
  const isRead = method === "GET" || method === "HEAD";
  if (!isRead) {
    for (const key of ["order", "limit", "offset"] as const) {
      if (q[key] !== undefined) throw invalid(`${key} applies only to GET`);
    }
  }
  const returning = prefer.representation ? (q.columns ?? ["*"]) : undefined;
  const withWhere = (params: Record<string, unknown>) => (q.where ? { ...params, where: q.where } : params);
  const withReturning = (params: Record<string, unknown>) => (returning ? { ...params, returning } : params);

  switch (method) {
    case "GET":
    case "HEAD": {
      const params: Record<string, unknown> = { table };
      if (q.columns) params.columns = q.columns;
      if (q.where) params.where = q.where;
      if (q.order) params.order = q.order;
      if (q.limit !== undefined) params.limit = q.limit;
      if (q.offset !== undefined) params.offset = q.offset;
      return { ok: true, kind: "select", calls: [{ method: "select", params }] };
    }
    case "POST": {
      const body = input.body;
      const isRow = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
      const rows = Array.isArray(body) ? body : [body];
      if (!rows.every(isRow)) throw invalid("the body must be a row or a list of rows");
      const params: Record<string, unknown> = { table, rows };
      if (prefer.ignoreDuplicates) params.onConflict = "ignore";
      const call: Call = { method: "insert", params: withReturning(params) };
      return { ok: true, kind: "insert", calls: [call], representation: prefer.representation };
    }
    case "PATCH": {
      const set = input.body;
      if (typeof set !== "object" || set === null || Array.isArray(set)) throw invalid("the body must be one object of columns");
      const call: Call = { method: "update", params: withReturning(withWhere({ table, set })) };
      return { ok: true, kind: "update", calls: [call], representation: prefer.representation };
    }
    case "DELETE": {
      const call: Call = { method: "delete", params: withReturning(withWhere({ table })) };
      return { ok: true, kind: "delete", calls: [call], representation: prefer.representation };
    }
  }
  throw new RestError(405, "use GET, POST, PATCH or DELETE");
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

function parsePrefer(header: string | null): { representation: boolean; ignoreDuplicates: boolean } {
  const tokens = (header ?? "").split(",").map((t) => t.trim());
  return {
    representation: tokens.includes("return=representation"),
    ignoreDuplicates: tokens.includes("resolution=ignore-duplicates"),
  };
}

interface Query {
  columns?: Column[];
  where?: Record<string, Record<string, unknown>>;
  order?: [string, "asc" | "desc"][];
  limit?: number;
  offset?: number;
}

function parseQuery(query: URLSearchParams): Query {
  const out: Query = {};
  const select = query.get("select");
  if (select) out.columns = parseSelect(select);
  const order = query.get("order");
  if (order) out.order = parseOrder(order);
  for (const key of ["limit", "offset"] as const) {
    const raw = query.get(key);
    if (raw === null) continue;
    const isCount = /^\d+$/.test(raw);
    if (!isCount) throw invalid(`${key} needs a number of 0 or more`);
    out[key] = Number(raw);
  }
  for (const [column, raw] of query) {
    if (RESERVED.has(column)) continue;
    const [op, value] = parseFilter(column, raw);
    const where = (out.where ??= {});
    (where[column] ??= {})[op] = value;
  }
  return out;
}

function parseFilter(column: string, raw: string): [string, unknown] {
  const dot = raw.indexOf(".");
  if (dot < 0) throw invalid(`a filter needs an operator, such as ${column}=eq.${raw}`);
  const op = raw.slice(0, dot);
  const value = raw.slice(dot + 1);
  if (!OPS.includes(op)) throw invalid(`unknown operator ${op} in ${column}=${raw}`);
  switch (op) {
    case "is": {
      const values: Record<string, null | boolean> = { null: null, true: true, false: false };
      if (!(value in values)) throw invalid(`is needs null, true or false: ${column}`);
      return [op, values[value]];
    }
    case "in": {
      const isList = value.startsWith("(") && value.endsWith(")");
      if (!isList) throw invalid(`in needs a list, such as ${column}=in.(a,b)`);
      return [op, splitList(value.slice(1, -1)).map(unquote)];
    }
    case "like":
      return [op, value.replaceAll("*", "%")];
  }
  return [op, value];
}

// select=id,state,order_items(title,quantity)
function parseSelect(select: string): Column[] {
  return splitList(select).map((part) => {
    const open = part.indexOf("(");
    if (open < 0) return part;
    if (!part.endsWith(")")) throw invalid(`an embed needs a closing ): ${part}`);
    const inner = splitList(part.slice(open + 1, -1));
    if (inner.some((c) => c.includes("("))) throw invalid(`an embed has one level only: ${part}`);
    return { [part.slice(0, open)]: inner };
  });
}

// order=created_at.desc,id
function parseOrder(order: string): [string, "asc" | "desc"][] {
  return splitList(order).map((part) => {
    const [column, direction = "asc", ...rest] = part.split(".");
    const isDirection = direction === "asc" || direction === "desc";
    if (!column || !isDirection || rest.length > 0) throw invalid(`order needs <column>.asc or <column>.desc: ${part}`);
    return [column, direction];
  });
}

// Splits at each comma that is not in parentheses or in double quotes.
function splitList(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "(") depth++;
    else if (!quoted && ch === ")") depth--;
    else if (!quoted && depth === 0 && ch === ",") {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((p) => p.length > 0);
}

// "a,b" → a,b. In quotes, a backslash keeps the next character: "say \"hi\"".
function unquote(value: string): string {
  const isQuoted = value.length >= 2 && value.startsWith('"') && value.endsWith('"');
  return isQuoted ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;
}

// The HTTP status of each durabase error. Each other code gives 500.
const STATUS: Record<number, number> = {
  [ErrorCode.ParseError]: 400,
  [ErrorCode.InvalidRequest]: 400,
  [ErrorCode.InvalidParams]: 400,
  [ErrorCode.Forbidden]: 403,
  [ErrorCode.NotFound]: 404,
  [ErrorCode.MethodNotFound]: 404,
  [ErrorCode.RowCount]: 406,
  [ErrorCode.SqlError]: 409,
  [ErrorCode.FunctionError]: 422,
  [ErrorCode.RateLimited]: 429,
};

export function statusOf(error: RpcError): number {
  return STATUS[error.code] ?? 500;
}

export function restError(error: RpcError, status = statusOf(error)): Response {
  return Response.json(error, { status });
}

// The response of a REST request, from the answer of the DO.
export function restResponse(request: Extract<RestRequest, { ok: true }>, answer: RpcResponse | RpcResponse[] | undefined): Response {
  const answers = answer === undefined ? [] : Array.isArray(answer) ? answer : [answer];
  const failedAt = answers.findIndex((a) => "error" in a && a.error.code !== ErrorCode.BatchRolledBack);
  if (failedAt >= 0) {
    const error = (answers[failedAt] as { error: RpcError }).error;
    const body = request.kind === "batch" ? { ...error, failed: failedAt } : error;
    return Response.json(body, { status: statusOf(error) });
  }
  const results = answers.map((a) => (a as { result: unknown }).result);
  if (request.kind === "batch") return Response.json(results);
  if (request.kind === "fn") return Response.json(results[0] ?? null);

  const rows = results[0] as RowsResult;
  if (request.kind === "select") {
    const offset = Number((request.calls[0].params as { offset?: number }).offset ?? 0);
    const n = rows.rows?.length ?? 0;
    const range = n > 0 ? `${offset}-${offset + n - 1}/*` : "*/*";
    return Response.json(rows.rows ?? [], { headers: { "content-range": range } });
  }
  const headers = { "content-range": `*/${rows.count}` };
  if (request.representation) return Response.json(rows.rows ?? [], { status: request.kind === "insert" ? 201 : 200, headers });
  return new Response(null, { status: request.kind === "insert" ? 201 : 204, headers });
}
