// Creates a database, a realm or a mailbox for a test. Each durabase DO
// refuses calls until init() writes its flag.

import type { Scheme } from "../src";

interface Binding {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): unknown;
}

export async function created(ns: Binding, scheme: Scheme, name: string): Promise<string> {
  const stub = ns.get(ns.idFromName(name)) as unknown as { init(uri: string): Promise<{ error?: { message: string } }> };
  const out = await stub.init(`${scheme}://${name}`);
  if (out.error) throw new Error(out.error.message);
  return name;
}
