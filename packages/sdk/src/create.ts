// Creates and removes a database, a realm or a mailbox from app code:
//
//   await create(env, "db://tenant-42");
//   await remove(env, "db://tenant-42");
//
// Each call goes to the DO itself. The DO keeps its created flag and its
// audit log in its own storage.

import type { DatabaseRpc } from "./database";
import { NOUNS } from "./flag";
import { ErrorCode } from "./protocol";
import { BINDINGS, parseUri, type Address, type Scheme } from "./uri";

export interface CreateOptions {
  // The email of the admin, for the audit row. Leave it out for app code.
  actor?: string;
  // The binding of each scheme. The defaults are DB, AUTH and MAILBOX.
  bindings?: Partial<Record<Scheme, string>>;
}

// An error as a value. Workers RPC turns a field of type unknown into never,
// so this type has no data.
export interface CreateError {
  code: number;
  message: string;
}

// created is false if the DO exists. It keeps its data.
export type Created = { created: boolean; error?: undefined } | { created?: undefined; error: CreateError };
export type Removed = { removed: true; error?: undefined } | { removed?: undefined; error: CreateError };

export async function create(env: object, uri: string, options: CreateOptions = {}): Promise<Created> {
  const target = stubOf(env, uri, options);
  if ("error" in target) return target;
  const out = await target.stub.init(uri, options.actor);
  return out.error ? { error: { code: out.error.code, message: out.error.message } } : { created: out.created };
}

// The create() of each URI in createListed(), one time in each isolate.
const listed = new Map<string, Promise<void>>();

// Creates each URI of the list one time in each isolate. serve() and studio()
// call it with their option create. If a create fails, the next call tries
// again, and each call fails until a create succeeds.
export async function createListed(env: object, uris: readonly string[] | undefined, options: CreateOptions = {}): Promise<void> {
  if (!uris || uris.length === 0) return;
  await Promise.all(uris.map((uri) => createOnce(env, uri, options)));
}

function createOnce(env: object, uri: string, options: CreateOptions): Promise<void> {
  const known = listed.get(uri);
  if (known) return known;

  const once = create(env, uri, options).then((out) => {
    if (out.error) throw new Error(`create ${uri}: ${out.error.message}`);
  });
  once.catch(() => listed.delete(uri));
  listed.set(uri, once);
  return once;
}

// Erases all data and the audit log of the DO. Its name then gets the error
// NotFound, until create() makes it again.
export async function remove(env: object, uri: string, options: CreateOptions = {}): Promise<Removed> {
  const target = stubOf(env, uri, options);
  if ("error" in target) return target;
  if (!(await target.stub.erase())) {
    return { error: { code: ErrorCode.NotFound, message: `no ${NOUNS[target.address.scheme]}: ${uri}` } };
  }
  return { removed: true };
}

function stubOf(env: object, uri: string, options: CreateOptions): { stub: DatabaseRpc; address: Address } | { error: CreateError } {
  let address: Address;
  try {
    address = parseUri(uri);
  } catch (error) {
    return { error: { code: ErrorCode.InvalidParams, message: (error as Error).message } };
  }
  if (address.scheme === "files") {
    return { error: { code: ErrorCode.InvalidParams, message: "a bucket is a key of the files() options. It needs no create()." } };
  }
  if (address.path.length > 0) {
    return { error: { code: ErrorCode.InvalidParams, message: `the URI ${uri} has a path. Use <scheme>://<name>.` } };
  }
  const binding = options.bindings?.[address.scheme] ?? BINDINGS[address.scheme];
  const ns = (env as Record<string, unknown>)[binding] as DurableObjectNamespace | undefined;
  if (!ns) throw new Error(`the Worker has no binding ${binding}`);
  return { stub: ns.get(ns.idFromName(address.authority)) as unknown as DatabaseRpc, address };
}
