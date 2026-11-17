// The Database Durable Object. A project exports it with one line:
//
//   export const Database = database({ migrations, functions });
//
// The developer writes no Durable Object class.

import { DurableObject } from "cloudflare:workers";
import { SERVICE, type Auth } from "./caller";
import { migrate, type Migration } from "./migrate";
import { parsePolicies, Policies, type Policy } from "./policy";
import { DurabaseError, ErrorCode, type RpcError, type RpcResponse } from "./protocol";
import { collectFunctions, handle, type Context, type Rows } from "./rpc";
import { loadSchema, type Schema } from "./schema";
import { initNamespace, notCreated, readFlag } from "./namespace";
import type { Scheme } from "./uri";

export interface DatabaseOptions {
  migrations: Migration[];
  // The functions module: each export made with fn() is "fn.<export name>".
  functions?: Record<string, unknown>;
  // "read" accepts select only, so each write goes through a function.
  // The default is "all".
  rows?: Rows;
  // The policies of durabase.gen.ts. The DO uses the drb:// policies, for the
  // callers of serve(). With no policies, a caller over HTTP gets no rows.
  policies?: readonly Policy[];
}

// The SDK builds the Mailbox DO and the Auth DO on the Database DO. Each one
// gives its scheme for the URI of the namespace.
interface BaseOptions extends DatabaseOptions {
  scheme?: Scheme;
}

export interface DatabaseRpc {
  // The call from code with a binding: the service role.
  rpc(body: unknown): Promise<RpcResponse | RpcResponse[] | undefined>;
  // The call from serve(), for a caller over HTTP. The policies apply.
  rpcAs(body: unknown, auth: Auth): Promise<RpcResponse | RpcResponse[] | undefined>;
  // Creates the namespace: writes the flag and runs the migrations. An error
  // comes back as a value, because Workers RPC drops the code of a thrown
  // error.
  init(uri: string): Promise<Init>;
  // Erases all data and the flag. The namespace then refuses calls, until
  // init() creates it again.
  erase(): Promise<void>;
}

export type Init = { created: boolean; error?: undefined } | { created?: undefined; error: RpcError };

export function database(options: BaseOptions) {
  const functions = collectFunctions(options.functions);
  const scheme = options.scheme ?? "drb";

  return class Database extends DurableObject implements DatabaseRpc {
    #schema!: Schema;
    #policies: Policies = new Policies("drb", []);
    #migrationError?: DurabaseError;

    #created = false;

    constructor(ctx: DurableObjectState, env: unknown) {
      super(ctx, env as never);
      ctx.blockConcurrencyWhile(async () => {
        this.#created = readFlag(ctx.storage);
        if (this.#created) this.#open();
      });
    }

    // True after init() wrote the flag of the namespace.
    get created(): boolean {
      return this.#created;
    }

    async init(uri: string): Promise<Init> {
      let created: boolean;
      try {
        created = await initNamespace(this.ctx.storage, this.ctx.id.name, uri);
      } catch (error) {
        if (error instanceof DurabaseError) return { error: error.toJSON() };
        throw error;
      }
      this.#created = true;
      if (created) this.#open();
      return { created };
    }

    async erase(): Promise<void> {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.#created = false;
    }

    #open(): void {
      this.#migrationError = undefined;
      try {
        this.#policies = parsePolicies(options.policies ?? [], "drb");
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
        migrationError: this.#created ? this.#migrationError : notCreated(`${scheme}://${this.ctx.id.name}`),
        auth,
        policies: this.#policies,
      };
      return handle(context, body);
    }
  };
}
