// The functions of the Auth DO. Each one runs in one transaction and gets
// only hashes: the Auth DO hashes the link token and the code before it
// calls a function (auth.ts). All functions are private, so only code with
// a binding can call them.

import { z } from "zod";
import { createFn } from "../fn";
import { DurabaseError, ErrorCode } from "../protocol";
import type { Tables } from "./auth.gen";

const fn = createFn<Tables>();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const CODE_MINUTES = 10;
export const CODES_PER_HOUR = 5;
export const TRIES_PER_CODE = 5;
// One code has 1,000,000 values. With this limit, a search for the code of
// an address gets 20 tries in 24 hours.
export const WRONG_CODES_PER_DAY = 20;
export const SESSION_DAYS = 30;
// A refresh token one step old still works for this time. Two tabs can
// refresh at the same time, or a response can get lost.
export const REUSE_MS = 60_000;

export interface User {
  id: string;
  email: string;
  groups: string[];
}

export type Verified = { ok: true; user: User; sid: string; counter: number } | { ok: false; reason: "invalid" | "expired" | "tries" | "locked" };
export type Refreshed = { ok: true; user: User; sid: string; counter: number; client_name: string | null } | { ok: false };
// The kind of an OAuth code. An "access" code gives a session of the MCP
// endpoint. An "id" code (the scope openid) gives only an ID token.
export type GrantKind = "access" | "id";

export type Exchanged =
  | { ok: true; kind: "session"; user: User; sid: string; counter: number; client_name: string }
  | { ok: true; kind: "id"; user: User; scope: string; nonce: string | null }
  | { ok: false; reason: string };

// An OAuth code works one time, for this time.
export const OAUTH_CODE_MS = 60_000;

function parse<T extends z.ZodTypeAny>(schema: T, args: unknown): z.output<T> {
  const r = schema.safeParse(args);
  if (!r.success) throw new DurabaseError(ErrorCode.InvalidParams, r.error.issues.map((i) => i.message).join("; "));
  return r.data;
}

function toUser(row: { id: string; email: string; groups: string }): User {
  return { id: row.id, email: row.email, groups: JSON.parse(row.groups) as string[] };
}

const StartInput = z.object({ email: z.string().email(), link_hash: z.string(), code_hash: z.string() });

// Opens a sign-in. Refuses after 5 emails in 1 hour for one address. The
// codes that the address has stay open.
export const start = fn((tx, args: z.input<typeof StartInput>) => {
  const a = parse(StartInput, args);
  tx.sql("DELETE FROM codes WHERE expires_at < ?", tx.now - HOUR);
  tx.sql("DELETE FROM wrong_codes WHERE since <= ?", tx.now - DAY);
  const [{ n }] = tx.sql<{ n: number }>("SELECT count(*) AS n FROM codes WHERE email = ? AND created_at > ?", a.email, tx.now - HOUR);
  if (n >= CODES_PER_HOUR) {
    throw new DurabaseError(ErrorCode.Forbidden, "too many sign-in emails. Try again in 1 hour.", { reason: "rate-limit" });
  }
  tx.from("codes")
    .insert({
      link_hash: a.link_hash,
      code_hash: a.code_hash,
      email: a.email,
      expires_at: tx.now + CODE_MINUTES * MINUTE,
      tries: 0,
      created_at: tx.now,
    })
    .run();
});

const VerifyInput = z.union([
  z.object({ link_hash: z.string() }),
  z.object({ email: z.string().email(), code_hash: z.string() }),
]);

// Accepts a link or a code. On success, it removes the open codes of the
// email, makes the user row if it is new, and opens a session.
//
// After 20 wrong codes in 24 hours, no code of the address signs in. A link
// still signs in, because its token has 256 random bits.
export const verify = fn((tx, args: z.input<typeof VerifyInput>): Verified => {
  const a = parse(VerifyInput, args);
  let email: string;
  if ("link_hash" in a) {
    const row = tx.from("codes").select("email", "expires_at").eq("link_hash", a.link_hash).maybeOne();
    if (!row) return { ok: false, reason: "invalid" };
    if (row.expires_at <= tx.now) return { ok: false, reason: "expired" };
    email = row.email;
  } else {
    const [wrong] = tx.sql<{ count: number }>("SELECT count FROM wrong_codes WHERE email = ? AND since > ?", a.email, tx.now - DAY);
    if (wrong && wrong.count >= WRONG_CODES_PER_DAY) return { ok: false, reason: "locked" };
    const open = tx.from("codes").select("code_hash", "tries").eq("email", a.email).gt("expires_at", tx.now).all();
    if (open.length === 0) return { ok: false, reason: "expired" };
    const live = open.filter((c) => c.tries < TRIES_PER_CODE);
    if (live.length === 0) return { ok: false, reason: "tries" };
    if (!live.some((c) => c.code_hash === a.code_hash)) {
      tx.sql("UPDATE codes SET tries = tries + 1 WHERE email = ?", a.email);
      // SQLite reads since and count of the old row for each CASE.
      tx.sql(
        `INSERT INTO wrong_codes (email, since, count) VALUES (?, ?, 1)
         ON CONFLICT (email) DO UPDATE SET
           count = CASE WHEN since > ? THEN count + 1 ELSE 1 END,
           since = CASE WHEN since > ? THEN since ELSE excluded.since END`,
        a.email,
        tx.now,
        tx.now - DAY,
        tx.now - DAY,
      );
      return { ok: false, reason: "invalid" };
    }
    email = a.email;
  }

  tx.sql("DELETE FROM codes WHERE email = ?", email);
  tx.insertOrIgnore("users", { id: crypto.randomUUID(), email, groups: "[]", created_at: tx.now });
  tx.sql("UPDATE users SET last_sign_in_at = ? WHERE email = ?", tx.now, email);
  const user = tx.from("users").select("id", "email", "groups").eq("email", email).one();

  const sid = crypto.randomUUID();
  tx.from("sessions")
    .insert({ id: sid, user_id: user.id, counter: 0, refreshed_at: tx.now, not_after: tx.now + SESSION_DAYS * DAY, created_at: tx.now })
    .run();
  return { ok: true, user: toUser(user), sid, counter: 0 };
});

const RefreshInput = z.object({
  sid: z.string(),
  counter: z.number().int().nonnegative(),
  client_id: z.string().optional(),
});

// Moves the counter of the session on by 1. The token of the last step
// still works for 1 minute, and gets the current counter. An older token is
// a copy, of a thief or of the owner, so it ends the session.
//
// client_id is the OAuth client of the session. A browser gives none, so a
// browser cannot use the refresh token of an OAuth session, and a client
// cannot use the token of another client.
export const refresh = fn((tx, args: z.input<typeof RefreshInput>): Refreshed => {
  const a = parse(RefreshInput, args);
  const s = tx
    .from("sessions")
    .select("user_id", "counter", "refreshed_at", "not_after", "revoked_at", "client_id", "client_name")
    .eq("id", a.sid)
    .maybeOne();
  if (!s || s.revoked_at !== null || s.not_after <= tx.now) return { ok: false };
  if (s.client_id !== (a.client_id ?? null)) return { ok: false };

  let counter: number;
  if (a.counter === s.counter) {
    counter = s.counter + 1;
    tx.from("sessions").update({ counter, refreshed_at: tx.now }).eq("id", a.sid).run();
  } else if (a.counter === s.counter - 1 && tx.now - s.refreshed_at < REUSE_MS) {
    counter = s.counter;
  } else {
    tx.from("sessions").update({ revoked_at: tx.now }).eq("id", a.sid).run();
    return { ok: false };
  }
  const user = tx.from("users").select("id", "email", "groups").eq("id", s.user_id).maybeOne();
  if (!user) return { ok: false };
  return { ok: true, user: toUser(user), sid: a.sid, counter, client_name: s.client_name };
});

const GrantInput = z.object({
  code_hash: z.string(),
  user_id: z.string(),
  client_id: z.string(),
  client_name: z.string(),
  redirect_uri: z.string(),
  code_challenge: z.string(),
  kind: z.enum(["access", "id"]),
  // An "id" code has no resource.
  resource: z.string().nullable(),
  scope: z.string(),
  nonce: z.string().nullable(),
});

// Keeps the hash of an OAuth code. The code works one time, for 1 minute.
// An "id" code also keeps the grant of the client, so the next sign-in to
// the client shows no consent page.
export const oauth_grant = fn((tx, args: z.input<typeof GrantInput>) => {
  const a = parse(GrantInput, args);
  tx.sql("DELETE FROM oauth_codes WHERE expires_at <= ?", tx.now);
  tx.from("oauth_codes")
    .insert({ ...a, expires_at: tx.now + OAUTH_CODE_MS })
    .run();
  if (a.kind === "id") {
    tx.insertOrIgnore("oauth_grants", { user_id: a.user_id, client_id: a.client_id, created_at: tx.now });
  }
});

// True if the user allowed the OIDC client before.
export const oauth_granted = fn((tx, args: { user_id: string; client_id: string }): boolean => {
  const row = tx.from("oauth_grants").select("created_at").eq("user_id", args.user_id).eq("client_id", args.client_id).maybeOne();
  return row !== null;
});

const ExchangeInput = z.object({
  code_hash: z.string(),
  client_id: z.string(),
  redirect_uri: z.string(),
  // The S256 challenge of the verifier that the client sent.
  code_challenge: z.string(),
  // The resource of the token request. The default is the resource of the code.
  resource: z.string().optional(),
});

// Takes an OAuth code. An "access" code opens a session of the client. The
// code goes also if a check fails, so nobody can try a second verifier.
export const oauth_exchange = fn((tx, args: z.input<typeof ExchangeInput>): Exchanged => {
  const a = parse(ExchangeInput, args);
  const code = tx.from("oauth_codes").select("*").eq("code_hash", a.code_hash).maybeOne();
  if (!code) return { ok: false, reason: "the code is not valid" };
  tx.from("oauth_codes").delete().eq("code_hash", a.code_hash).run();
  if (code.expires_at <= tx.now) return { ok: false, reason: "the code expired" };
  if (code.client_id !== a.client_id) return { ok: false, reason: "the code is of another client" };
  if (code.redirect_uri !== a.redirect_uri) return { ok: false, reason: "the redirect_uri is not the redirect_uri of the code" };
  if (code.code_challenge !== a.code_challenge) return { ok: false, reason: "the code_verifier is not valid" };
  if (a.resource !== undefined && a.resource !== code.resource) return { ok: false, reason: "the resource is not the resource of the code" };
  const user = tx.from("users").select("id", "email", "groups").eq("id", code.user_id).maybeOne();
  if (!user) return { ok: false, reason: "the user does not exist" };
  if (code.kind === "id") return { ok: true, kind: "id", user: toUser(user), scope: code.scope, nonce: code.nonce };

  const sid = crypto.randomUUID();
  tx.from("sessions")
    .insert({
      id: sid,
      user_id: user.id,
      counter: 0,
      refreshed_at: tx.now,
      not_after: tx.now + SESSION_DAYS * DAY,
      created_at: tx.now,
      client_id: code.client_id,
      client_name: code.client_name,
    })
    .run();
  return { ok: true, kind: "session", user: toUser(user), sid, counter: 0, client_name: code.client_name };
});

export const sign_out = fn((tx, args: { sid: string }) => {
  tx.from("sessions").update({ revoked_at: tx.now }).eq("id", args.sid).run();
});

export const get_user = fn((tx, args: { id: string }): User | null => {
  const user = tx.from("users").select("id", "email", "groups").eq("id", args.id).maybeOne();
  return user ? toUser(user) : null;
});

const GroupsInput = z.object({ id: z.string(), groups: z.array(z.string().min(1)) });

// The next access token of the user carries the groups.
export const set_groups = fn((tx, args: z.input<typeof GroupsInput>) => {
  const a = parse(GroupsInput, args);
  const n = tx.from("users").update({ groups: JSON.stringify(a.groups) }).eq("id", a.id).run();
  if (n === 0) throw new DurabaseError(ErrorCode.InvalidParams, `no user: ${a.id}`);
});
