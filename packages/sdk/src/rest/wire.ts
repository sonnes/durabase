// The REST grammar of /db/<name>, in the style of PostgREST. The server
// (server.ts) and the client (client.ts) both use it.
//
//   GET    /<table>?select=&<col>=<op>.<v>&order=&limit=&offset=   select
//   POST   /<table>              body: a row or a list of rows      insert
//   PATCH  /<table>?<filters>    body: the columns to set           update
//   DELETE /<table>?<filters>                                       delete
//   POST   /rpc/<fn>             body: the arguments                fn.<fn>
//   POST   /batch                body: [{ method, params }]         one transaction
//
//   select=id,state,order_items(title,quantity)
//   order=created_at.desc,id
//   <col>=in.(a,"b,c")   <col>=is.null   <col>=like.*asha*   (* is the % of SQL, on both sides)
//
// The Prefer header:
//   return=representation           a write gives the changed rows. Else it gives no body.
//   resolution=ignore-duplicates    an insert skips a row that breaks a key.
//
// A filter value stays a string. SQLite converts it to the type of the
// column, so amount_paise=gte.100 compares numbers.
//
// A select answer has Content-Range <first>-<last>/* or */*. A write answer
// has Content-Range */<count>. A failed batch answers with the error of the
// call that failed, and the index of that call in the field failed.
//
// The browser imports this file. It must not import cloudflare:workers.

import { DurabaseError, ErrorCode, Op, type Column, type RpcError, type SelectParams, type Where } from "../protocol";

export const RPC = "rpc";
export const BATCH = "batch";

export const KEYS = {
  select: "select",
  order: "order",
  limit: "limit",
  offset: "offset",
} as const;

const RESERVED: ReadonlySet<string> = new Set(Object.values(KEYS));
const OPS: readonly string[] = Op.options;

const REPRESENTATION = "return=representation";
const IGNORE_DUPLICATES = "resolution=ignore-duplicates";

const invalid = (message: string) => new DurabaseError(ErrorCode.InvalidParams, message);

export type Order = NonNullable<SelectParams["order"]>;

export function isReserved(key: string): boolean {
  return RESERVED.has(key);
}

// The query value of one filter: eq.paid, in.(a,b), is.null.
export function encodeFilter(column: string, op: string, value: unknown): string {
  if (isReserved(column)) throw new TypeError(`a filter on the column ${column} has no REST form: ${column} is a query key`);
  // eq null is IS NULL in the DO. REST has is.null for it.
  if (op === "eq" && value === null) return "is.null";
  if (op === "neq" && value === null) throw new TypeError(`neq(${column}, null) has no REST form. Use not null in a function.`);
  switch (op) {
    case "is":
      return `is.${String(value)}`;
    case "in": {
      const values = Array.isArray(value) ? value : [];
      return `in.(${values.map((v) => quote(text(v))).join(",")})`;
    }
    case "like":
      return `like.${text(value).replaceAll("%", "*")}`;
  }
  return `${op}.${text(value)}`;
}

export function decodeFilter(column: string, raw: string): [string, unknown] {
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

export function encodeWhere(query: URLSearchParams, where: Where | undefined): void {
  for (const [column, ops] of Object.entries(where ?? {})) {
    for (const [op, value] of Object.entries(ops)) {
      query.append(column, encodeFilter(column, op, value));
    }
  }
}

export function encodeSelect(columns: Column[]): string {
  return columns.map(selectPart).join(",");
}

function selectPart(c: Column): string {
  if (typeof c === "string") return c;
  return Object.entries(c)
    .map(([name, cols]) => `${name}(${cols.join(",")})`)
    .join(",");
}

export function decodeSelect(select: string): Column[] {
  return splitList(select).map((part) => {
    const open = part.indexOf("(");
    if (open < 0) return part;
    if (!part.endsWith(")")) throw invalid(`an embed needs a closing ): ${part}`);
    const inner = splitList(part.slice(open + 1, -1));
    if (inner.some((c) => c.includes("("))) throw invalid(`an embed has one level only: ${part}`);
    return { [part.slice(0, open)]: inner };
  });
}

export function encodeOrder(order: Order): string {
  return order.map(([column, direction]) => `${column}.${direction}`).join(",");
}

export function decodeOrder(order: string): Order {
  return splitList(order).map((part) => {
    const [column, direction = "asc", ...rest] = part.split(".");
    const isDirection = direction === "asc" || direction === "desc";
    if (!column || !isDirection || rest.length > 0) throw invalid(`order needs <column>.asc or <column>.desc: ${part}`);
    return [column, direction];
  });
}

export function decodeCount(key: string, raw: string): number {
  const isCount = /^\d+$/.test(raw);
  if (!isCount) throw invalid(`${key} needs a number of 0 or more`);
  return Number(raw);
}

export interface Prefer {
  representation: boolean;
  ignoreDuplicates: boolean;
}

export function encodePrefer(prefer: Prefer): string | undefined {
  const tokens: string[] = [];
  if (prefer.representation) tokens.push(REPRESENTATION);
  if (prefer.ignoreDuplicates) tokens.push(IGNORE_DUPLICATES);
  return tokens.length ? tokens.join(", ") : undefined;
}

export function decodePrefer(header: string | null): Prefer {
  const tokens = (header ?? "").split(",").map((t) => t.trim());
  return {
    representation: tokens.includes(REPRESENTATION),
    ignoreDuplicates: tokens.includes(IGNORE_DUPLICATES),
  };
}

export function selectRange(offset: number, rows: number): string {
  return rows > 0 ? `${offset}-${offset + rows - 1}/*` : "*/*";
}

export function writeRange(count: number): string {
  return `*/${count}`;
}

// The count of a write answer, from its Content-Range.
export function rangeCount(header: string | null): number {
  const count = Number((header ?? "").split("/")[1] ?? 0);
  return count || 0;
}

export type BatchError = RpcError & { failed?: number };

export function batchError(error: RpcError, failed: number): BatchError {
  return { ...error, failed };
}

// Splits the error of a batch answer into the error and the index of the
// call that failed. The index is missing for an error of the full request.
export function splitBatchError(body: BatchError): { error: RpcError; failed?: number } {
  const { failed, ...error } = body;
  return typeof failed === "number" ? { error, failed } : { error };
}

// The text of a value in a URL. SQLite converts it to the type of the column.
function text(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (v instanceof Date) return String(v.getTime());
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// In quotes, a backslash keeps the next character: "say \"hi\"".
function quote(v: string): string {
  const needsQuotes = /[,()"\\]/.test(v);
  return needsQuotes ? `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : v;
}

function unquote(value: string): string {
  const isQuoted = value.length >= 2 && value.startsWith('"') && value.endsWith('"');
  return isQuoted ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;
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
