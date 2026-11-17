// The created flag. A database, a realm or a mailbox answers calls only after
// init() writes this flag into its storage. A call to a name that nobody
// created gets an error and writes nothing.

import { DurabaseError, ErrorCode } from "./protocol";
import { parseUri, type Address, type Scheme } from "./uri";

export const FLAG_TABLE = "_durabase_created";

// The word for one Durable Object of each scheme.
export const NOUNS: Record<Scheme, string> = {
  db: "database",
  auth: "realm",
  mail: "mailbox",
  files: "bucket",
};

// True if init() wrote the flag of this DO.
export function readFlag(storage: DurableObjectStorage): boolean {
  const row = storage.sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", FLAG_TABLE)
    .one();
  return row.n > 0;
}

// Writes the flag of the DO with the name `name`. A DO that has data but no
// flag comes from an earlier version: writeFlag() erases its data first.
// Returns false if the flag exists.
export async function writeFlag(storage: DurableObjectStorage, name: string | undefined, uri: string, now = Date.now()): Promise<boolean> {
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
    storage.sql.exec(`CREATE TABLE ${FLAG_TABLE} (uri TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`);
    storage.sql.exec(`INSERT INTO ${FLAG_TABLE} (uri, created_at) VALUES (?, ?)`, uri, now);
  });
  return true;
}

// The error of a call to a DO that nobody created.
export function notCreated(scheme: Scheme, name: string | undefined): DurabaseError {
  return new DurabaseError(ErrorCode.NotFound, `no ${NOUNS[scheme]}: ${scheme}://${name}. Create it first.`);
}
