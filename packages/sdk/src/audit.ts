// The audit log of one Durable Object. Each database, realm, mailbox and the
// Files DO keep the changes that the studio or app code made to them. erase()
// removes the log with the data.

export const AUDIT_TABLE = "_durabase_audit";

export interface AuditRow {
  id: number;
  at: number;
  // The email of the admin, or null for app code.
  actor: string | null;
  // create, insert, update, delete, groups, revoke or retry.
  action: string;
  // The part of the DO that changed, such as orders or sessions/<id>. An
  // empty path is the DO itself.
  path: string;
  // JSON.
  detail: string | null;
}

export interface AuditOptions {
  // The rows of one path, and of the paths below it: orders gives the rows
  // of orders and of orders/LP-1004.
  path?: string;
  // The id of the last row of the page before.
  before?: number;
  // 100 by default, and 1 to 1000.
  limit?: number;
}

export function record(storage: DurableObjectStorage, actor: string | null, action: string, path: string, detail: string | null, now = Date.now()): void {
  storage.sql.exec(
    `CREATE TABLE IF NOT EXISTS ${AUDIT_TABLE} (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, path TEXT NOT NULL, detail TEXT)`,
  );
  storage.sql.exec(`INSERT INTO ${AUDIT_TABLE} (at, actor, action, path, detail) VALUES (?, ?, ?, ?, ?)`, now, actor, action, path, detail);
}

// The rows, the newest first, a page at a time.
export function auditLog(storage: DurableObjectStorage, a: AuditOptions = {}): AuditRow[] {
  const sql = storage.sql;
  const exists = sql.exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", AUDIT_TABLE).one().n > 0;
  if (!exists) return [];
  const where: string[] = [];
  const bindings: (string | number)[] = [];
  if (a.path) {
    where.push("(path = ? OR substr(path, 1, ?) = ?)");
    bindings.push(a.path, a.path.length + 1, `${a.path}/`);
  }
  if (a.before !== undefined) {
    where.push("id < ?");
    bindings.push(a.before);
  }
  const limit = Math.min(Math.max(Math.trunc(a.limit ?? 100) || 1, 1), 1000);
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return sql.exec<AuditRow & Record<string, SqlStorageValue>>(`SELECT * FROM ${AUDIT_TABLE} ${filter} ORDER BY id DESC LIMIT ?`, ...bindings, limit).toArray();
}
