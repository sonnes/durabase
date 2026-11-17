// The flag of a namespace. Each durabase DO is one namespace, such as
// drb://shop. The DO answers calls only after init() writes the flag. A call
// to a name that nobody created gets an error and writes nothing.

import { DurabaseError, ErrorCode } from "./protocol";
import { parseUri, type Address } from "./uri";

export const NAMESPACE_TABLE = "_durabase_namespace";

// True if init() wrote the flag of this DO.
export function readFlag(storage: DurableObjectStorage): boolean {
  const row = storage.sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", NAMESPACE_TABLE)
    .one();
  return row.n > 0;
}

// Writes the flag of the DO with the name `name`. A DO that has data but no
// flag comes from an earlier version: init() erases its data first.
// Returns false if the flag exists.
export async function initNamespace(storage: DurableObjectStorage, name: string | undefined, uri: string, now = Date.now()): Promise<boolean> {
  let address: Address;
  try {
    address = parseUri(uri);
  } catch (error) {
    throw new DurabaseError(ErrorCode.InvalidParams, (error as Error).message);
  }
  if (address.path.length > 0 || address.authority !== name) {
    throw new DurabaseError(ErrorCode.InvalidParams, `the URI ${uri} is not the name of this DO: ${name}`);
  }
  if (readFlag(storage)) return false;
  await storage.deleteAll();
  storage.transactionSync(() => {
    storage.sql.exec(`CREATE TABLE ${NAMESPACE_TABLE} (uri TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`);
    storage.sql.exec(`INSERT INTO ${NAMESPACE_TABLE} (uri, created_at) VALUES (?, ?)`, uri, now);
  });
  return true;
}

// The error of a call to a namespace that nobody created.
export function notCreated(uri: string): DurabaseError {
  return new DurabaseError(ErrorCode.NotFound, `no namespace: ${uri}. Create it first.`);
}
