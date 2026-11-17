// The Management DO. One for each deployment, with the name "main". It keeps
// the list of namespaces that create() made, and an audit row for each
// change. A project exports it with one line:
//
//   export const Management = management();
//
// The Management DO is not on the path of a request. Each namespace DO checks
// the flag in its own storage.

import { DurableObject } from "cloudflare:workers";
import type { DatabaseRpc } from "../database";
import { migrate } from "../migrate";
import { ErrorCode } from "../protocol";
import { BINDINGS, parseUri, type Address, type Scheme } from "../uri";
import { migrations, type Tables } from "./management.gen";

export interface ManagementOptions {
  // The binding of each scheme. The defaults are in BINDINGS.
  bindings?: Partial<Record<Scheme, string>>;
}

export type Namespace = Tables["namespaces"]["row"];

// An error as a value. Workers RPC turns a field of type unknown into never,
// so this type has no data.
export interface ManagementError {
  code: number;
  message: string;
}

export interface Actor {
  // The email of the admin. Leave it out for app code.
  actor?: string;
}

export type Created = { namespace: Namespace; error?: undefined } | { namespace?: undefined; error: ManagementError };
export type Removed = { removed: true; error?: undefined } | { removed?: undefined; error: ManagementError };

export interface ListOptions {
  scheme?: string;
  // The URI of the last row of the page before.
  after?: string;
  // 100 by default, and 1 to 1000.
  limit?: number;
}

// The name of the one Management DO, and its default binding.
export const MANAGEMENT_DO = "main";
export const MANAGEMENT_BINDING = "DURABASE";

const SCHEMES: readonly string[] = ["drb", "mail", "auth"];

function invalid(message: string): { error: ManagementError } {
  return { error: { code: ErrorCode.InvalidParams, message } };
}

export function management(options: ManagementOptions = {}) {
  return class Management extends DurableObject {
    constructor(ctx: DurableObjectState, env: unknown) {
      super(ctx, env as never);
      ctx.blockConcurrencyWhile(async () => {
        migrate(ctx.storage, migrations);
      });
    }

    // Creates the namespace of the URI, such as drb://tenant-42. A namespace
    // that exists keeps its data. A namespace that failed tries again.
    async create(uri: string, by: Actor = {}): Promise<Created> {
      const address = this.#address(uri);
      if ("error" in address) return address;
      const row = this.#row(uri);
      if (row?.state === "deleting") return invalid(`the namespace ${uri} is in deletion. Delete it again, then create it.`);
      const now = Date.now();
      if (!row) {
        this.ctx.storage.sql.exec(
          "INSERT INTO namespaces (uri, scheme, state, created_by, created_at, updated_at) VALUES (?, ?, 'creating', ?, ?, ?)",
          uri, address.scheme, by.actor ?? null, now, now,
        );
        this.#audit(by, "create", uri);
      } else if (row.state !== "ready") {
        this.#setState(uri, "creating", null);
      }
      const out = await this.#stub(address).init(uri);
      if (out.error) this.#setState(uri, "failed", out.error.message);
      else this.#setState(uri, "ready", null);
      return { namespace: this.#row(uri)! };
    }

    // The namespaces in URI order, a page at a time.
    async list(a: ListOptions = {}): Promise<Namespace[]> {
      const limit = Math.min(Math.max(Math.trunc(a.limit ?? 100) || 1, 1), 1000);
      const where: string[] = ["uri > ?"];
      const bindings: (string | number)[] = [a.after ?? ""];
      if (a.scheme !== undefined) {
        where.push("scheme = ?");
        bindings.push(a.scheme);
      }
      return this.ctx.storage.sql
        .exec<Namespace>(`SELECT * FROM namespaces WHERE ${where.join(" AND ")} ORDER BY uri LIMIT ?`, ...bindings, limit)
        .toArray();
    }

    // Erases all data of the namespace and removes its row. If the erase
    // fails, the row stays in the state deleting. Call remove() again.
    async remove(uri: string, by: Actor = {}): Promise<Removed> {
      const address = this.#address(uri);
      if ("error" in address) return address;
      if (!this.#row(uri)) return { error: { code: ErrorCode.NotFound, message: `no namespace: ${uri}` } };
      this.#setState(uri, "deleting", null);
      await this.#stub(address).erase();
      this.ctx.storage.sql.exec("DELETE FROM namespaces WHERE uri = ?", uri);
      this.#audit(by, "delete", uri);
      return { removed: true };
    }

    #address(uri: string): Address | { error: ManagementError } {
      let address: Address;
      try {
        address = parseUri(uri);
      } catch (error) {
        return invalid((error as Error).message);
      }
      if (!SCHEMES.includes(address.scheme)) return invalid(`the scheme ${address.scheme} has no namespaces. Use drb, mail or auth.`);
      if (address.path.length > 0) return invalid(`the URI ${uri} has a path. A namespace URI is <scheme>://<name>.`);
      return address;
    }

    #stub(address: Address): DatabaseRpc {
      const binding = options.bindings?.[address.scheme] ?? BINDINGS[address.scheme];
      const ns = (this.env as unknown as Record<string, unknown>)[binding] as DurableObjectNamespace | undefined;
      if (!ns) throw new Error(`the Worker has no binding ${binding}`);
      return ns.get(ns.idFromName(address.authority)) as unknown as DatabaseRpc;
    }

    #row(uri: string): Namespace | undefined {
      return this.ctx.storage.sql.exec<Namespace>("SELECT * FROM namespaces WHERE uri = ?", uri).toArray()[0];
    }

    #setState(uri: string, state: Namespace["state"], error: string | null): void {
      this.ctx.storage.sql.exec("UPDATE namespaces SET state = ?, error = ?, updated_at = ? WHERE uri = ?", state, error, Date.now(), uri);
    }

    #audit(by: Actor, action: string, uri: string): void {
      this.ctx.storage.sql.exec("INSERT INTO audit (at, actor, action, uri) VALUES (?, ?, ?, ?)", Date.now(), by.actor ?? null, action, uri);
    }
  };
}

export type ManagementDO = InstanceType<ReturnType<typeof management>>;

function managementOf(env: object, binding: string): DurableObjectStub<ManagementDO> {
  const ns = (env as Record<string, unknown>)[binding] as DurableObjectNamespace<ManagementDO> | undefined;
  if (!ns) throw new Error(`the Worker has no binding ${binding}`);
  return ns.get(ns.idFromName(MANAGEMENT_DO));
}

// Creates a namespace from app code, such as at a sign-up:
//
//   await create(env, "drb://tenant-42");
export async function create(env: object, uri: string, by: Actor = {}, binding = MANAGEMENT_BINDING): Promise<Created> {
  return (await managementOf(env, binding).create(uri, by)) as Created;
}

// Erases a namespace and all its data.
export async function remove(env: object, uri: string, by: Actor = {}, binding = MANAGEMENT_BINDING): Promise<Removed> {
  return (await managementOf(env, binding).remove(uri, by)) as Removed;
}
