// A function runs in the Database DO, in one transaction with the call.
// It gets tx, which reads and writes rows with no await. If the function
// throws, SQLite rolls back all its writes.

import type { z } from "zod";
import type { Auth } from "./caller";
import { DurabaseError, ErrorCode, type RowsResult } from "./protocol";
import { Query, type TxTable } from "./query";
import type { AnyDatabase, TableName, TablesShape } from "./types";

export interface Tx<T extends TablesShape = AnyDatabase["tables"]> {
  from<N extends TableName<T>>(table: N): TxTable<T, N>;
  // Inserts the row if no row has its key. Returns true if the row went in.
  insertOrIgnore<N extends TableName<T>>(table: N, row: T[N]["insert"]): boolean;
  // Runs any SQL statement. Use ? for each value.
  sql<R extends Record<string, SqlStorageValue> = Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): R[];
  // The time of the call, in milliseconds.
  readonly now: number;
  // The env of the Database DO.
  readonly env: unknown;
  // The name of the DO, from idFromName().
  readonly name: string | undefined;
  // The caller. tx skips the policies, so a function checks the caller itself.
  readonly auth: Auth;
}

const BRAND = "__durabase_function";

export interface DurabaseFunction<A, R> {
  readonly [BRAND]: true;
  // A public function answers callers over HTTP. A private function answers
  // only code with a binding to the DO.
  readonly public: boolean;
  // The schema of the arguments. With it, the DO parses the arguments before
  // the call, and functions() gives their JSON Schema.
  readonly args?: z.ZodType;
  readonly handler: (tx: Tx<any>, args: A) => R;
}

// Returns fn() for the tables of a project, so tx has the row types:
//
//   export const fn = createFn<Tables>();
//   export default fn((tx, args: { id: string }) => tx.from("orders").select("state").eq("id", args.id).one());
//
// fn.public() makes a function that callers over HTTP can call. A zod
// schema before the handler checks the arguments:
//
//   export const pay = fn(z.object({ id: z.string() }), (tx, a) => ...);
export function createFn<T extends TablesShape>() {
  function make(isPublic: boolean) {
    function define<S extends z.ZodType, R = unknown>(args: S, handler: (tx: Tx<T>, args: z.output<S>) => R): DurabaseFunction<z.input<S>, R>;
    function define<A = void, R = unknown>(handler: (tx: Tx<T>, args: A) => R): DurabaseFunction<A, R>;
    function define(first: unknown, second?: unknown): DurabaseFunction<unknown, unknown> {
      const hasSchema = typeof second === "function";
      const handler = (hasSchema ? second : first) as (tx: Tx<any>, args: unknown) => unknown;
      const out: DurabaseFunction<unknown, unknown> = { [BRAND]: true, public: isPublic, handler };
      return hasSchema ? { ...out, args: first as z.ZodType } : out;
    }
    return define;
  }
  return Object.assign(make(false), { public: make(true) });
}

// fn() with no generated types.
export const fn = createFn<AnyDatabase["tables"]>();

export function isFunction(v: unknown): v is DurabaseFunction<unknown, unknown> {
  return typeof v === "object" && v !== null && (v as Record<string, unknown>)[BRAND] === true;
}

// The args and the result of each function in a module.
export type FunctionsOf<M> = {
  [K in keyof M as M[K] extends DurabaseFunction<any, any> ? K : never]: M[K] extends DurabaseFunction<infer A, infer R>
    ? { args: A; returns: R }
    : never;
};

// The builder of a function: the same calls as the client, with sync terminals.
export class TxQuery extends Query {
  constructor(
    table: string,
    private readonly run_: (call: ReturnType<Query["toCall"]>) => RowsResult,
  ) {
    super(table);
  }

  all(): unknown[] {
    return (this.exec().rows ?? []) as unknown[];
  }

  one(): unknown {
    this.mode = "single";
    return this.shape(this.exec());
  }

  maybeOne(): unknown {
    this.mode = "maybe";
    return this.shape(this.exec());
  }

  run(): number {
    if (this.method === "select") {
      throw new DurabaseError(ErrorCode.InvalidParams, "run() is for insert, update and delete. Use all() for a select.");
    }
    return this.exec().count;
  }

  private exec(): RowsResult {
    return this.run_(this.toCall());
  }
}
