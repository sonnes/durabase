// Creates a namespace for a test. Each durabase DO refuses calls until
// init() writes its flag.

import type { Scheme } from "../src";

interface Namespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): unknown;
}

export async function created(ns: Namespace, scheme: Scheme, name: string): Promise<string> {
  const stub = ns.get(ns.idFromName(name)) as unknown as { init(uri: string): Promise<{ error?: { message: string } }> };
  const out = await stub.init(`${scheme}://${name}`);
  if (out.error) throw new Error(out.error.message);
  return name;
}
