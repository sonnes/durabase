// The JSON-RPC 2.0 messages between the client and the Database Durable
// Object. The client and the DO use the same schemas.

import { z } from "zod";

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  MigrationFailed: -32000,
  BatchRolledBack: -32001,
  SqlError: -32002,
  FunctionError: -32003,
  RowCount: -32004,
  // A policy refused the call.
  Forbidden: -32005,
  // The caller sent too many requests.
  RateLimited: -32006,
  // Nobody created the database, realm or mailbox of the call, or the file
  // does not exist.
  NotFound: -32007,
  // The file exists.
  Conflict: -32008,
  InternalError: -32603,
} as const;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

// An error with a JSON-RPC code. The DO sends it to the client.
export class DurabaseError extends Error implements RpcError {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "DurabaseError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }

  toJSON(): RpcError {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

// A fetch function: the global fetch, or a binding of a Worker.
export type FetchFn = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

// True if v is a plain JSON object: not null and not an array.
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// The InvalidParams error of a zod mismatch. The message has the path and
// the message of each issue, such as "table: Invalid input".
export function invalidParams(error: z.ZodError): DurabaseError {
  const issues = error.issues.map((i) => ({ path: i.path.map(String), message: i.message }));
  const message = issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
  return new DurabaseError(ErrorCode.InvalidParams, message, { issues });
}

// The JSON Schema of the input of a zod schema.
export function inputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
}

// The message of these errors comes from SQLite or from an exception, so it
// can name tables, columns and code of the app.
const INTERNAL: Record<number, string> = {
  [ErrorCode.InternalError]: "internal error",
  [ErrorCode.SqlError]: "the database refused the statement",
  [ErrorCode.MigrationFailed]: "a migration failed",
};

// The error for a caller over HTTP. An internal error gets a fixed message,
// and its real message goes to the log of the Worker.
export function callerError(error: RpcError): RpcError {
  const message = INTERNAL[error.code];
  if (message === undefined) return error;
  console.error(`durabase: error ${error.code}:`, error.message);
  return { code: error.code, message };
}

export const Op = z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "in", "is", "like"]);
export type Op = z.infer<typeof Op>;

const nonEmpty = (v: object) => Object.keys(v).length > 0;

// { state: { neq: "pending" }, amount_paise: { gte: 100, lt: 500 } }
const Filter = z.partialRecord(Op, z.unknown()).refine(nonEmpty, "a filter needs an operator");
export const Where = z.record(z.string(), Filter);
export type Where = z.infer<typeof Where>;

// A column name, or one level of embedded rows: { order_items: ["title"] }.
export const Column = z.union([
  z.string(),
  z.record(z.string(), z.array(z.string())).refine(nonEmpty, "an embed needs a table"),
]);
export type Column = z.infer<typeof Column>;

const Returning = z.array(z.string()).optional();
const Row = z.record(z.string(), z.unknown());

export const SelectParams = z.object({
  table: z.string(),
  columns: z.array(Column).optional(),
  where: Where.optional(),
  order: z.array(z.tuple([z.string(), z.enum(["asc", "desc"])])).optional(),
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
});
export type SelectParams = z.infer<typeof SelectParams>;

// onConflict "ignore" skips a row that breaks a UNIQUE or PRIMARY KEY.
export const InsertParams = z.object({
  table: z.string(),
  rows: z.array(Row).min(1),
  onConflict: z.literal("ignore").optional(),
  returning: Returning,
});
export type InsertParams = z.infer<typeof InsertParams>;

// An update and a delete need a where, so one call cannot change all rows
// by accident.
const requiredWhere = (what: string) =>
  z
    .record(z.string(), Filter, { error: (issue) => (issue.input === undefined ? `${what} needs a where` : undefined) })
    .refine(nonEmpty, `${what} needs a where`);

export const UpdateParams = z.object({
  table: z.string(),
  set: Row.refine(nonEmpty, "set needs a column"),
  where: requiredWhere("an update"),
  returning: Returning,
});
export type UpdateParams = z.infer<typeof UpdateParams>;

export const DeleteParams = z.object({
  table: z.string(),
  where: requiredWhere("a delete"),
  returning: Returning,
});
export type DeleteParams = z.infer<typeof DeleteParams>;

export const Id = z.union([z.string(), z.number(), z.null()]);
export type Id = z.infer<typeof Id>;

// The envelope. The DO reads params with the schema of the method.
export const RpcRequest = z.object({
  jsonrpc: z.literal("2.0"),
  id: Id.optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequest>;

// A function is "fn.<name>". The spec reserves the names that start with "rpc.".
export const FUNCTION_PREFIX = "fn.";

export type Method = "select" | "insert" | "update" | "delete" | `fn.${string}`;

export interface Call {
  method: Method;
  params: unknown;
}

// The result of a row method. rows is missing on a write with no returning.
export interface RowsResult {
  rows?: Record<string, unknown>[];
  count: number;
}

export type RpcResponse =
  | { jsonrpc: "2.0"; id: Id; result: unknown }
  | { jsonrpc: "2.0"; id: Id; error: RpcError };

// A batch is an array. The DO runs the full array in one transaction.
export type RpcBody = RpcRequest | RpcRequest[];

// The error of each call in a batch after the call at index failed.
export function rolledBack(failed: number): RpcError {
  return { code: ErrorCode.BatchRolledBack, message: `rolled back, because call ${failed} of the batch failed`, data: { failed } };
}

// Sends one call or one batch to a Database DO, over its binding or over HTTP.
export type Transport = (body: RpcBody) => Promise<RpcResponse | RpcResponse[] | undefined>;
