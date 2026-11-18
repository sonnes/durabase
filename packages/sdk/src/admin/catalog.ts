// The admin catalog: each action that an admin can do on the app, as
// noun.verb. The studio and the MCP server (mcp.ts) both call it.
//
//   databases.list .create .remove .describe
//   rows.select .insert .update .delete
//   functions.list .call
//   realms.list .create .remove
//   users.list .get .set_groups
//   sessions.list .revoke
//   mailboxes.list .create .remove
//   messages.list .get .send .reply .retry .move .mark_read
//   buckets.list
//   files.list .get_url .remove
//   audit.list
//
// Each action is the service role, so the policies do not apply. Each change
// writes an audit row into the DO that it changed.

import { z } from "zod";
import { SERVICE } from "../caller";
import { create, remove } from "../create";
import type { DatabaseRpc, Described } from "../database";
import type { FilesDO } from "../files/files";
import { filesEnv, list as listFiles, remove as removeFiles, signedUrl, type FilesBindings } from "../files/ops";
import type { AppEnv } from "../app";
import { MarkReadInput, MoveInput, ReplyInput, RetryInput, SendInput } from "../mailbox/functions";
import { Column, ErrorCode, Where, type RpcError, type RpcResponse } from "../protocol";
import { inputJsonSchema, issuesMessage } from "../rpc";
import { BINDINGS, parseUri, type Address, type Scheme } from "../uri";

export interface AdminOptions {
  // The names of the databases, such as ["shop"].
  databases?: string[];
  // The default realm. The default is "main".
  realm?: string;
  // The realms. The default is [realm].
  realms?: string[];
  // The addresses of the mailboxes.
  mailboxes?: string[];
  // The names of the bindings.
  bindings?: Partial<Record<Scheme, string>> & FilesBindings;
}

// The caller of an action.
export interface AdminContext {
  // The bindings of the DOs, for create, remove and the Files DO.
  env: Record<string, unknown>;
  // The secret, the realm and the Auth DO of the app.
  app: AppEnv;
  options: AdminOptions;
  // The email of the admin, for the audit rows.
  actor: string;
  // The name of the MCP client, such as "Claude". The audit rows keep it.
  via?: string;
  // The origin of the site, for files.get_url.
  origin: string;
}

export interface Caller {
  actor: string;
  origin: string;
  via?: string;
}

// The context of the actions of one admin. It keeps only the options of the
// catalog.
export function adminContext(env: unknown, app: AppEnv, options: AdminOptions, caller: Caller): AdminContext {
  return {
    env: env as Record<string, unknown>,
    app,
    options: {
      databases: options.databases,
      realms: options.realms,
      mailboxes: options.mailboxes,
      bindings: options.bindings,
    },
    actor: caller.actor,
    via: caller.via,
    origin: caller.origin,
  };
}

export type Answer = { result: unknown } | { error: RpcError };

export interface Hints {
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
}

export interface Action<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  hints: Hints;
  run(ctx: AdminContext, args: z.output<S>): Promise<Answer>;
}

function action<S extends z.ZodType>(a: Action<S>): Action {
  return a as unknown as Action;
}

const Name = z.string().min(1);
const Database = z.object({
  database: Name.describe("The name of a database, such as shop. A URI such as auth://main or mail://help@shop.example reads the tables of that DO."),
});
const Realm = z.object({ realm: Name.optional().describe("The name of the realm. The default is the realm of the app.") });
const Mailbox = z.object({ mailbox: z.string().email().describe("The address of the mailbox") });
const Bucket = z.object({ bucket: Name.describe("The name of the bucket") });
const Page = {
  limit: z.number().int().min(1).max(500).default(50),
  offset: z.number().int().min(0).default(0),
};
const Order = z.array(z.tuple([z.string(), z.enum(["asc", "desc"])])).describe('Such as [["created_at", "desc"]]');
const Row = z.record(z.string(), z.unknown());

type Target = { stub: DatabaseRpc } | { error: RpcError };

// The DO of the database argument: a name of a database, or a URI of a
// database, a realm or a mailbox.
function database(ctx: AdminContext, nameOrUri: string): Target {
  if (!nameOrUri.includes("://")) return stub(ctx, "db", nameOrUri.toLowerCase());
  let address: Address;
  try {
    address = parseUri(nameOrUri);
  } catch (error) {
    return { error: { code: ErrorCode.InvalidParams, message: (error as Error).message } };
  }
  if (address.scheme === "files" || address.path.length > 0) {
    return { error: { code: ErrorCode.InvalidParams, message: `not the URI of a database, a realm or a mailbox: ${nameOrUri}` } };
  }
  return stub(ctx, address.scheme, address.authority);
}

function stub(ctx: AdminContext, scheme: Exclude<Scheme, "files">, name: string): Target {
  const binding = ctx.options.bindings?.[scheme] ?? BINDINGS[scheme];
  const ns = ctx.env[binding] as DurableObjectNamespace | undefined;
  if (!ns) return { error: { code: ErrorCode.InternalError, message: `the Worker has no binding ${binding}` } };
  return { stub: ns.get(ns.idFromName(name)) as unknown as DatabaseRpc };
}

function realmOf(ctx: AdminContext, realm: string | undefined): string {
  return realm ?? ctx.app.realm;
}

async function call(target: Target, method: string, params: unknown): Promise<Answer> {
  if ("error" in target) return target;
  const out = (await target.stub.rpc({ jsonrpc: "2.0", id: 1, method, params })) as RpcResponse;
  return "error" in out ? { error: out.error } : { result: out.result };
}

async function rows(target: Target, params: object): Promise<Answer> {
  const out = await call(target, "select", params);
  return "error" in out ? out : { result: (out.result as { rows: unknown[] }).rows };
}

// Writes an audit row after a change. detail gets the client of the call.
async function audit(ctx: AdminContext, target: Target, action: string, path: string, detail?: object): Promise<void> {
  if ("error" in target) return;
  const full = ctx.via ? { ...detail, via: ctx.via } : detail;
  await target.stub.record(ctx.actor, action, path, full === undefined ? undefined : JSON.stringify(full));
}

// Runs a change, and writes the audit row if the change worked.
async function change(ctx: AdminContext, target: Target, method: string, params: unknown, action: string, path: string, detail?: object): Promise<Answer> {
  const out = await call(target, method, params);
  if (!("error" in out)) await audit(ctx, target, action, path, detail);
  return out;
}

async function createUri(ctx: AdminContext, uri: string): Promise<Answer> {
  const out = await create(ctx.env, uri, { actor: ctx.actor, bindings: ctx.options.bindings });
  return out.error ? { error: out.error } : { result: out };
}

async function removeUri(ctx: AdminContext, uri: string): Promise<Answer> {
  const out = await remove(ctx.env, uri, { bindings: ctx.options.bindings });
  return out.error ? { error: out.error } : { result: out };
}

function files(ctx: AdminContext) {
  return filesEnv(ctx.env, ctx.options.bindings ?? {});
}

export const ACTIONS: readonly Action[] = [
  // ---- databases
  action({
    name: "databases.list",
    description: "Lists the databases of the app. A database that the app does not list can still exist.",
    input: z.object({}),
    hints: { readOnly: true },
    run: async (ctx) => ({ result: ctx.options.databases ?? [] }),
  }),
  action({
    name: "databases.create",
    description: "Creates a database and runs its migrations. A database that exists stays the same.",
    input: Database,
    hints: { idempotent: true, destructive: false },
    run: (ctx, a) => createUri(ctx, `db://${a.database}`),
  }),
  action({
    name: "databases.remove",
    description: "Erases a database: all rows, the schema and the audit log. This cannot be undone.",
    input: Database,
    hints: { destructive: true },
    run: (ctx, a) => removeUri(ctx, `db://${a.database}`),
  }),
  action({
    name: "databases.describe",
    description: "Gives the tables of a database, with their columns, keys and row counts, the size and the schema version.",
    input: Database,
    hints: { readOnly: true },
    run: async (ctx, a) => {
      const target = database(ctx, a.database);
      if ("error" in target) return target;
      const out = (await target.stub.describe()) as Described;
      return out.error !== undefined ? { error: { code: ErrorCode.NotFound, message: out.error } } : { result: out };
    },
  }),

  // ---- rows
  action({
    name: "rows.select",
    description:
      'Reads rows of one table. where has an operator object for each column, such as {"state": {"eq": "paid"}, "amount": {"gte": 100}}. The operators are eq, neq, gt, gte, lt, lte, in, is and like.',
    input: Database.extend({
      table: Name,
      columns: z.array(Column).optional().describe('Column names, or {"other_table": ["column"]} for the rows of a foreign key'),
      where: Where.optional(),
      order: Order.optional(),
      ...Page,
    }),
    hints: { readOnly: true },
    run: (ctx, a) => rows(database(ctx, a.database), { table: a.table, columns: a.columns, where: a.where, order: a.order, limit: a.limit, offset: a.offset }),
  }),
  action({
    name: "rows.insert",
    description: "Inserts rows into one table, and gives the new rows.",
    input: Database.extend({
      table: Name,
      rows: z.array(Row).min(1).max(500),
      on_conflict: z.literal("ignore").optional().describe("ignore skips a row that breaks a unique key"),
    }),
    hints: { destructive: false },
    run: (ctx, a) =>
      change(
        ctx,
        database(ctx, a.database),
        "insert",
        { table: a.table, rows: a.rows, onConflict: a.on_conflict, returning: ["*"] },
        "insert",
        a.table,
        { rows: a.rows },
      ),
  }),
  action({
    name: "rows.update",
    description: "Sets columns of the rows that match where, and gives the changed rows. where is required.",
    input: Database.extend({ table: Name, set: Row, where: Where }),
    hints: { destructive: true },
    run: (ctx, a) =>
      change(ctx, database(ctx, a.database), "update", { table: a.table, set: a.set, where: a.where, returning: ["*"] }, "update", a.table, {
        where: a.where,
        set: a.set,
      }),
  }),
  action({
    name: "rows.delete",
    description: "Deletes the rows that match where, and gives the deleted rows. where is required.",
    input: Database.extend({ table: Name, where: Where }),
    hints: { destructive: true },
    run: (ctx, a) =>
      change(ctx, database(ctx, a.database), "delete", { table: a.table, where: a.where, returning: ["*"] }, "delete", a.table, { where: a.where }),
  }),

  // ---- functions
  action({
    name: "functions.list",
    description: "Lists the functions of a database. A function with a schema gives the JSON Schema of its arguments.",
    input: Database,
    hints: { readOnly: true },
    run: async (ctx, a) => {
      const target = database(ctx, a.database);
      if ("error" in target) return target;
      return { result: await target.stub.functions() };
    },
  }),
  action({
    name: "functions.call",
    description: "Calls a public or private function of a database, as the service role, in one transaction.",
    input: Database.extend({ name: Name, args: z.unknown().optional() }),
    hints: { destructive: true },
    run: (ctx, a) => change(ctx, database(ctx, a.database), `fn.${a.name}`, a.args, "call", `functions/${a.name}`, { args: a.args }),
  }),

  // ---- realms, users and sessions
  action({
    name: "realms.list",
    description: "Lists the realms of the app. A realm is one Auth DO with its users and sessions.",
    input: z.object({}),
    hints: { readOnly: true },
    run: async (ctx) => ({ result: ctx.options.realms ?? [realmOf(ctx, undefined)] }),
  }),
  action({
    name: "realms.create",
    description: "Creates a realm.",
    input: z.object({ realm: Name }),
    hints: { idempotent: true, destructive: false },
    run: (ctx, a) => createUri(ctx, `auth://${a.realm}`),
  }),
  action({
    name: "realms.remove",
    description: "Erases a realm: all users and sessions. Each user must sign in again. This cannot be undone.",
    input: z.object({ realm: Name }),
    hints: { destructive: true },
    run: (ctx, a) => removeUri(ctx, `auth://${a.realm}`),
  }),
  action({
    name: "users.list",
    description: "Lists the users of a realm, the newest first.",
    input: Realm.extend({ email: z.string().optional().describe("A like pattern, such as %@shop.example"), ...Page }),
    hints: { readOnly: true },
    run: (ctx, a) =>
      rows(stub(ctx, "auth", realmOf(ctx, a.realm)), {
        table: "users",
        where: a.email ? { email: { like: a.email } } : undefined,
        order: [["created_at", "desc"]],
        limit: a.limit,
        offset: a.offset,
      }),
  }),
  action({
    name: "users.get",
    description: "Gives one user, with the sessions of the user.",
    input: Realm.extend({ id: Name }),
    hints: { readOnly: true },
    run: async (ctx, a) => {
      const target = stub(ctx, "auth", realmOf(ctx, a.realm));
      const user = await rows(target, { table: "users", where: { id: { eq: a.id } } });
      if ("error" in user) return user;
      const found = (user.result as unknown[])[0];
      if (!found) return { error: { code: ErrorCode.NotFound, message: `no user ${a.id}` } };
      const sessions = await rows(target, { table: "sessions", where: { user_id: { eq: a.id } }, order: [["created_at", "desc"]], limit: 100 });
      if ("error" in sessions) return sessions;
      return { result: { ...(found as object), sessions: sessions.result } };
    },
  }),
  action({
    name: "users.set_groups",
    description: "Sets the groups of a user, such as [\"admin\"]. The next access token of the user carries them.",
    input: Realm.extend({ id: Name, groups: z.array(Name) }),
    hints: { idempotent: true, destructive: true },
    run: (ctx, a) =>
      change(ctx, stub(ctx, "auth", realmOf(ctx, a.realm)), "fn.set_groups", { id: a.id, groups: a.groups }, "groups", `users/${a.id}`, { groups: a.groups }),
  }),
  action({
    name: "sessions.list",
    description: "Lists the sessions of a realm, or of one user, the newest first.",
    input: Realm.extend({ user_id: Name.optional(), ...Page }),
    hints: { readOnly: true },
    run: (ctx, a) =>
      rows(stub(ctx, "auth", realmOf(ctx, a.realm)), {
        table: "sessions",
        where: a.user_id ? { user_id: { eq: a.user_id } } : undefined,
        order: [["created_at", "desc"]],
        limit: a.limit,
        offset: a.offset,
      }),
  }),
  action({
    name: "sessions.revoke",
    description: "Signs out one session. The access token of the session works until it expires.",
    input: Realm.extend({ sid: Name }),
    hints: { idempotent: true, destructive: true },
    run: (ctx, a) => change(ctx, stub(ctx, "auth", realmOf(ctx, a.realm)), "fn.sign_out", { sid: a.sid }, "revoke", `sessions/${a.sid}`),
  }),

  // ---- mailboxes and messages
  action({
    name: "mailboxes.list",
    description: "Lists the mailboxes of the app.",
    input: z.object({}),
    hints: { readOnly: true },
    run: async (ctx) => ({ result: ctx.options.mailboxes ?? [] }),
  }),
  action({
    name: "mailboxes.create",
    description: "Creates a mailbox for an address.",
    input: Mailbox,
    hints: { idempotent: true, destructive: false },
    run: (ctx, a) => createUri(ctx, `mail://${a.mailbox}`),
  }),
  action({
    name: "mailboxes.remove",
    description: "Erases a mailbox and all its messages. This cannot be undone.",
    input: Mailbox,
    hints: { destructive: true },
    run: (ctx, a) => removeUri(ctx, `mail://${a.mailbox}`),
  }),
  action({
    name: "messages.list",
    description: "Lists the messages of a mailbox, the newest first, with no body.",
    input: Mailbox.extend({ folder: z.enum(["inbox", "outbox", "sent", "failed", "trash"]).optional(), ...Page }),
    hints: { readOnly: true },
    run: (ctx, a) =>
      rows(stub(ctx, "mail", a.mailbox), {
        table: "messages",
        columns: ["id", "folder", "thread_id", "from_address", "from_name", "to_addresses", "subject", "read", "attempts", "error", "created_at", "sent_at"],
        where: a.folder ? { folder: { eq: a.folder } } : undefined,
        order: [["created_at", "desc"]],
        limit: a.limit,
        offset: a.offset,
      }),
  }),
  action({
    name: "messages.get",
    description: "Gives one message of a mailbox, with its text and html.",
    input: Mailbox.extend({ id: Name }),
    hints: { readOnly: true },
    run: async (ctx, a) => {
      const out = await rows(stub(ctx, "mail", a.mailbox), { table: "messages", where: { id: { eq: a.id } } });
      if ("error" in out) return out;
      const found = (out.result as unknown[])[0];
      return found ? { result: found } : { error: { code: ErrorCode.NotFound, message: `no message ${a.id}` } };
    },
  }),
  action({
    name: "messages.send",
    description: "Queues a new email from the mailbox. The alarm of the mailbox sends it.",
    input: Mailbox.extend({ message: SendInput }),
    hints: { destructive: false },
    run: (ctx, a) => change(ctx, stub(ctx, "mail", a.mailbox), "fn.send", a.message, "send", "messages", { subject: a.message.subject }),
  }),
  action({
    name: "messages.reply",
    description: "Queues a reply to a message, in its thread.",
    input: Mailbox.extend({ message: ReplyInput }),
    hints: { destructive: false },
    run: (ctx, a) => change(ctx, stub(ctx, "mail", a.mailbox), "fn.reply", a.message, "reply", `messages/${a.message.id}`),
  }),
  action({
    name: "messages.retry",
    description: "Moves a failed message back to the outbox, so the alarm sends it again.",
    input: Mailbox.extend(RetryInput.shape),
    hints: { idempotent: true, destructive: false },
    run: (ctx, a) => change(ctx, stub(ctx, "mail", a.mailbox), "fn.retry", { id: a.id }, "retry", `messages/${a.id}`),
  }),
  action({
    name: "messages.move",
    description: "Moves an inbound message to the inbox or the trash.",
    input: Mailbox.extend(MoveInput.shape),
    hints: { idempotent: true, destructive: false },
    run: (ctx, a) => change(ctx, stub(ctx, "mail", a.mailbox), "fn.move", { id: a.id, folder: a.folder }, "move", `messages/${a.id}`, { folder: a.folder }),
  }),
  action({
    name: "messages.mark_read",
    description: "Marks a message read or unread.",
    input: Mailbox.extend(MarkReadInput.shape),
    hints: { idempotent: true, destructive: false },
    run: (ctx, a) => change(ctx, stub(ctx, "mail", a.mailbox), "fn.mark_read", { id: a.id, read: a.read }, "read", `messages/${a.id}`, { read: a.read }),
  }),

  // ---- buckets and files
  action({
    name: "buckets.list",
    description: "Lists the buckets of the app, with their size limit, types and access. A Worker with no Files DO has no buckets.",
    input: z.object({}),
    hints: { readOnly: true },
    run: async (ctx) => {
      const hasFiles = ctx.env[ctx.options.bindings?.files ?? BINDINGS.files] !== undefined;
      if (!hasFiles) return { result: [] };
      return { result: await files(ctx).files.buckets() };
    },
  }),
  action({
    name: "files.list",
    description: "Lists the files of a bucket, under a prefix.",
    input: Bucket.extend({ prefix: z.string().optional(), ...Page }),
    hints: { readOnly: true },
    run: async (ctx, a) => {
      const out = await listFiles(files(ctx), SERVICE, { bucket: a.bucket, prefix: a.prefix, limit: a.limit, offset: a.offset });
      return out.ok ? { result: out.value } : { error: out.error };
    },
  }),
  action({
    name: "files.get_url",
    description: "Gives a signed link to the current version of a file. The link stops when it expires, or after a new upload.",
    input: Bucket.extend({ name: Name, expires_in: z.number().int().min(1).max(7 * 24 * 3600).default(3600).describe("Seconds") }),
    hints: { readOnly: true },
    run: async (ctx, a) => {
      const secret = ctx.app.secret;
      if (!secret) return { error: { code: ErrorCode.InternalError, message: `the Worker needs the secret ${ctx.app.secretName}` } };
      const out = await signedUrl(files(ctx), secret, { origin: ctx.origin, bucket: a.bucket, name: a.name, expiresIn: a.expires_in });
      return out.ok ? { result: out.value } : { error: out.error };
    },
  }),
  action({
    name: "files.remove",
    description: "Removes files of a bucket. This cannot be undone.",
    input: Bucket.extend({ names: z.array(Name).min(1).max(100) }),
    hints: { destructive: true },
    run: async (ctx, a) => {
      const fe = files(ctx);
      const out = await removeFiles(fe, SERVICE, { bucket: a.bucket, names: a.names });
      if (!out.ok) return { error: out.error };
      const detail = ctx.via ? JSON.stringify({ via: ctx.via }) : undefined;
      for (const name of out.value) await (fe.files as unknown as FilesDO).record(ctx.actor, "delete", `${a.bucket}/${name}`, detail);
      return { result: out.value };
    },
  }),

  // ---- audit
  action({
    name: "audit.list",
    description: 'Lists the audit rows of one DO, the newest first. uri is db://<name>, auth://<realm>, mail://<address> or "files".',
    input: z.object({
      uri: Name,
      path: z.string().optional().describe("The rows of one path and the paths below it, such as orders"),
      before: z.number().int().optional().describe("The id of the last row of the page before"),
      limit: z.number().int().min(1).max(1000).default(100),
    }),
    hints: { readOnly: true },
    run: async (ctx, a) => {
      const options = { path: a.path, before: a.before, limit: a.limit };
      if (a.uri === "files") return { result: await (files(ctx).files as unknown as FilesDO).auditLog(options) };
      const target = database(ctx, a.uri);
      if ("error" in target) return target;
      return { result: await target.stub.auditLog(options) };
    },
  }),
];

const BY_NAME = new Map(ACTIONS.map((a) => [a.name, a]));

export function findAction(name: string): Action | undefined {
  return BY_NAME.get(name);
}

// Runs the action of this name. An unknown name is MethodNotFound.
export async function runAction(ctx: AdminContext, name: string, args: unknown): Promise<Answer> {
  const a = BY_NAME.get(name);
  if (!a) return { error: { code: ErrorCode.MethodNotFound, message: `unknown action: ${name}` } };
  return callAction(ctx, a, args);
}

// Parses the arguments, and runs the action.
export async function callAction(ctx: AdminContext, a: Action, args: unknown): Promise<Answer> {
  const parsed = a.input.safeParse(args ?? {});
  if (!parsed.success) return { error: { code: ErrorCode.InvalidParams, message: issuesMessage(parsed.error) } };
  try {
    return await a.run(ctx, parsed.data);
  } catch (error) {
    console.error(`durabase admin: ${a.name} failed:`, error);
    return { error: { code: ErrorCode.InternalError, message: error instanceof Error ? error.message : String(error) } };
  }
}

// The action that reads a URI, or undefined if no action reads it:
//
//   db://shop, auth://main      databases.describe
//   db://shop/orders            rows.select
//   mail://help@shop.example    messages.list
//   files://media               files.list
export function uriAction(uri: string): { name: string; args: Record<string, unknown> } | undefined {
  let address: Address;
  try {
    address = parseUri(uri);
  } catch {
    return undefined;
  }
  const { scheme, authority, path } = address;
  if (path.length === 1 && scheme === "db") return { name: "rows.select", args: { database: authority, table: path[0] } };
  if (path.length > 0) return undefined;
  if (scheme === "db") return { name: "databases.describe", args: { database: authority } };
  if (scheme === "auth") return { name: "databases.describe", args: { database: `auth://${authority}` } };
  if (scheme === "mail") return { name: "messages.list", args: { mailbox: authority } };
  return { name: "files.list", args: { bucket: authority } };
}

// The JSON Schema of the input of an action, for tools/list.
export function inputSchema(a: Action): Record<string, unknown> {
  return inputJsonSchema(a.input);
}
