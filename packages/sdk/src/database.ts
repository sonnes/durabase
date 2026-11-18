// The Database Durable Object. A project exports it with one line:
//
//   export const Database = database({ migrations, functions });
//
// The developer writes no Durable Object class.

import { DurableObject } from "cloudflare:workers";
import { SERVICE, type Auth } from "./caller";
import { migrate, MIGRATIONS_TABLE, type Migration } from "./migrate";
import { parsePolicies, Policies, type Policy } from "./policy";
import { DurabaseError, ErrorCode, type RpcError, type RpcResponse } from "./protocol";
import { collectFunctions, handle, listFunctions, type Context, type FunctionInfo, type Rows } from "./rpc";
import { loadSchema, quote, type Schema } from "./schema";
import { auditLog, record, type AuditOptions, type AuditRow } from "./audit";
import { notCreated, readFlag, writeFlag } from "./flag";
import type { Scheme } from "./uri";

export interface DatabaseOptions {
  migrations: Migration[];
  // The functions module: each export made with fn() is "fn.<export name>".
  functions?: Record<string, unknown>;
  // "read" accepts select only, so each write goes through a function.
  // The default is "all".
  rows?: Rows;
  // The policies of durabase.gen.ts. The DO uses the db:// policies, for the
  // callers of serve(). With no policies, a caller over HTTP gets no rows.
  policies?: readonly Policy[];
}

// The SDK builds the Mailbox DO and the Auth DO on the Database DO. Each one
// gives its scheme for its URI.
interface BaseOptions extends DatabaseOptions {
  scheme?: Scheme;
}

export interface DatabaseRpc {
  // The call from code with a binding: the service role.
  rpc(body: unknown): Promise<RpcResponse | RpcResponse[] | undefined>;
  // The call from serve(), for a caller over HTTP. The policies apply.
  rpcAs(body: unknown, auth: Auth): Promise<RpcResponse | RpcResponse[] | undefined>;
  // Creates the DO: writes the flag, runs the migrations, and writes the
  // audit row "create". An error comes back as a value, because Workers RPC
  // drops the code of a thrown error.
  init(uri: string, actor?: string): Promise<Init>;
  // Erases all data, the flag and the audit log. The DO then refuses calls,
  // until init() creates it again. False if nobody created the DO.
  erase(): Promise<boolean>;
  // Writes an audit row. detail is JSON.
  record(actor: string | null, action: string, path: string, detail?: string): Promise<void>;
  // The audit rows, the newest first.
  auditLog(options?: AuditOptions): Promise<AuditRow[]>;
  // The tables, their columns and row counts, the size and the version of
  // the schema. The studio reads it.
  describe(): Promise<Described>;
  // The functions, with the JSON Schema of the arguments of each function
  // that has a zod schema.
  functions(): Promise<FunctionInfo[]>;
}

export interface ColumnInfo {
  name: string;
  type: string;
  notnull: boolean;
  // The position in the primary key, from 1. 0 for a column out of the key.
  pk: number;
}

export interface TableSummary {
  name: string;
  columns: ColumnInfo[];
  // The primary key, or ["rowid"] for a table with none.
  key: string[];
  rows: number;
}

export type Described =
  | { tables: TableSummary[]; size: number; version: number; writable: boolean; error?: undefined }
  | { tables?: undefined; error: string };

export type Init = { created: boolean; error?: undefined } | { created?: undefined; error: RpcError };

export function database(options: BaseOptions) {
  const functions = collectFunctions(options.functions);
  const scheme = options.scheme ?? "db";

  return class Database extends DurableObject implements DatabaseRpc {
    #schema!: Schema;
    #policies: Policies = new Policies("db", []);
    #migrationError?: DurabaseError;

    #created = false;

    constructor(ctx: DurableObjectState, env: unknown) {
      super(ctx, env as never);
      ctx.blockConcurrencyWhile(async () => {
        this.#created = readFlag(ctx.storage);
        if (this.#created) this.#open();
      });
    }

    // True after init() wrote the flag of the DO.
    get created(): boolean {
      return this.#created;
    }

    async init(uri: string, actor?: string): Promise<Init> {
      let created: boolean;
      try {
        created = await writeFlag(this.ctx.storage, this.ctx.id.name, uri);
      } catch (error) {
        if (error instanceof DurabaseError) return { error: error.toJSON() };
        throw error;
      }
      this.#created = true;
      if (created) {
        this.#open();
        record(this.ctx.storage, actor ?? null, "create", "", null);
      }
      return { created };
    }

    async describe(): Promise<Described> {
      if (!this.#created) return { error: notCreated(scheme, this.ctx.id.name).message };
      const sql = this.ctx.storage.sql;
      const names = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '_durabase_%' AND name NOT LIKE '__miniflare_%' ORDER BY name",
        )
        .toArray()
        .map((r) => r.name);
      const tables = names.map((name): TableSummary => {
        const columns = sql
          .exec<{ name: string; type: string; notnull: number; pk: number }>(`PRAGMA table_info(${quote(name)})`)
          .toArray()
          .map((c) => ({ name: c.name, type: c.type, notnull: c.notnull === 1, pk: c.pk }));
        const key = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
        const rows = sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${quote(name)}`).one().n;
        return { name, columns, key: key.length ? key : ["rowid"], rows };
      });
      const version = sql.exec<{ v: number | null }>(`SELECT max(version) AS v FROM ${MIGRATIONS_TABLE}`).one().v ?? 0;
      return { tables, size: sql.databaseSize, version, writable: (options.rows ?? "all") === "all" };
    }

    async functions(): Promise<FunctionInfo[]> {
      return listFunctions(functions);
    }

    async erase(): Promise<boolean> {
      if (!this.#created) return false;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.#created = false;
      return true;
    }

    async record(actor: string | null, action: string, path: string, detail?: string): Promise<void> {
      record(this.ctx.storage, actor, action, path, detail ?? null);
    }

    async auditLog(options: AuditOptions = {}): Promise<AuditRow[]> {
      return auditLog(this.ctx.storage, options);
    }

    #open(): void {
      this.#migrationError = undefined;
      try {
        this.#policies = parsePolicies(options.policies ?? [], "db");
        migrate(this.ctx.storage, options.migrations);
      } catch (error) {
        this.#migrationError =
          error instanceof DurabaseError
            ? error
            : new DurabaseError(ErrorCode.MigrationFailed, error instanceof Error ? error.message : String(error));
      }
      this.#schema = loadSchema(this.ctx.storage.sql);
    }

    async rpc(body: unknown): Promise<RpcResponse | RpcResponse[] | undefined> {
      return this.rpcAs(body, SERVICE);
    }

    async rpcAs(body: unknown, auth: Auth): Promise<RpcResponse | RpcResponse[] | undefined> {
      const context: Context = {
        storage: this.ctx.storage,
        schema: this.#schema,
        functions,
        env: this.env,
        name: this.ctx.id.name,
        rows: options.rows ?? "all",
        migrationError: this.#created ? this.#migrationError : notCreated(scheme, this.ctx.id.name),
        auth,
        policies: this.#policies,
      };
      return handle(context, body);
    }
  };
}
