// The studio: a management UI for the durabase Durable Objects of one
// Worker. It serves two routes:
//
//   GET  /_durabase        the UI, one HTML page
//   POST /_durabase/rpc    the admin calls of the UI: { method, params }, with
//                          the names of the admin catalog (admin/catalog.ts)
//
//   const answer = (await studio(request, env)) ?? (await serve(request, env));
//
// Only an admin gets an answer from /_durabase/rpc. An admin is a user of the
// Auth DO in the group "admin", or a user with an address in the secret
// DURABASE_ADMINS (admin/admins.ts). The studio adds the group "admin" to
// such a user. Each admin call is the service role, so the policies do not
// apply. Each change writes an audit row into the DO that it changed.
//
// Cloudflare cannot list the names of Durable Objects. The options name the
// databases, the realms and the mailboxes of the app, and an admin can type
// each other name.

import { adminOf, ADMIN_GROUP } from "../admin/admins";
import { runAction, type Answer } from "../admin/catalog";
import type { AuthDO } from "../auth/auth";
import { authenticate } from "../auth/session";
import { MAX_BODY, readJson } from "../body";
import { createListed } from "../create";
import type { DatabaseRpc } from "../database";
import type { FilesBindings } from "../files/ops";
import { DEFAULT_REALM, DEFAULT_SECRET } from "../names";
import { ErrorCode, type RpcError } from "../protocol";
import { BINDINGS, type Scheme } from "../uri";
import { page } from "./page";

export interface StudioOptions {
  // The path of the studio. The default is /_durabase.
  path?: string;
  // The realm of the admins: the name of the Auth DO. The default is "main".
  realm?: string;
  // The binding of the secret that signs the sessions. The default is
  // DURABASE_AUTH_SECRET.
  secret?: string;
  // The binding of the list of admin addresses, divided by commas. The
  // default is DURABASE_ADMINS.
  admins?: string;
  // The names of the databases, such as ["shop"]. The studio lists them.
  databases?: string[];
  // The realms. The default is [realm].
  realms?: string[];
  // The addresses of the mailboxes.
  mailboxes?: string[];
  // The names of the bindings. The defaults are DB, MAILBOX, AUTH, FILES and
  // FILES_BUCKET.
  bindings?: Partial<Record<Scheme, string>> & FilesBindings;
  // The databases, realms and mailboxes that studio() creates on the first
  // request of each isolate, such as ["db://shop", "auth://main"].
  create?: readonly string[];
}

type Env = Record<string, unknown>;

export async function studio(request: Request, env: unknown, options: StudioOptions = {}): Promise<Response | undefined> {
  await createListed(env as object, options.create, { bindings: options.bindings });
  const base = (options.path ?? "/_durabase").replace(/\/$/, "");
  const url = new URL(request.url);
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return undefined;

  const rest = url.pathname.slice(base.length);
  const realm = options.realm ?? DEFAULT_REALM;
  if (rest === "" || rest === "/") {
    if (request.method !== "GET") return new Response("use GET", { status: 405 });
    return new Response(page({ realm, base }), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  }
  if (rest !== "/rpc") return new Response("not found", { status: 404 });
  if (request.method !== "POST") return failed({ code: ErrorCode.InvalidRequest, message: "use POST" }, 405);

  const e = env as Env;
  const secretName = options.secret ?? DEFAULT_SECRET;
  const secret = typeof e[secretName] === "string" ? (e[secretName] as string) : undefined;
  if (!secret) return failed({ code: ErrorCode.InternalError, message: `the Worker needs the secret ${secretName}` }, 500);

  const authBinding = options.bindings?.auth ?? BINDINGS.auth;
  const authNs = e[authBinding] as DurableObjectNamespace<AuthDO> | undefined;
  if (!authNs) return failed({ code: ErrorCode.InternalError, message: `the Worker has no binding ${authBinding}` }, 500);
  const authDO = () => authNs.get(authNs.idFromName(realm));

  const session = await authenticate(request, secret, authDO);
  const withCookies = (res: Response) => {
    for (const c of session.cookies) res.headers.append("set-cookie", c);
    return res;
  };
  if (session.auth.role !== "authenticated") {
    return withCookies(failed({ code: ErrorCode.Forbidden, message: "sign in first" }, 401));
  }
  const user = session.auth;
  const admin = adminOf(e, user, options.admins);
  if (!admin) {
    return withCookies(failed({ code: ErrorCode.Forbidden, message: `${user.email.toLowerCase()} is not an admin` }, 403));
  }

  const body = await readJson(request, MAX_BODY);
  if (!body.ok) return withCookies(failed(body.error, body.status));
  const call = body.value as { method?: unknown; params?: unknown };
  if (typeof call !== "object" || call === null || typeof call.method !== "string") {
    return withCookies(failed({ code: ErrorCode.InvalidRequest, message: "the body needs a method" }, 400));
  }
  const params = typeof call.params === "object" && call.params !== null ? call.params : {};

  let answer: Answer;
  if (call.method === "me") {
    // The first call of the page adds the group to an admin of the list, so
    // the next access token of the user carries it.
    if (admin.listed && !admin.inGroup) {
      const stub = authDO() as unknown as DatabaseRpc;
      await stub.rpc({ jsonrpc: "2.0", id: 1, method: "fn.set_groups", params: { id: user.sub, groups: [...user.groups, ADMIN_GROUP] } });
    }
    answer = {
      result: {
        email: admin.email,
        databases: options.databases ?? [],
        realms: options.realms ?? [realm],
        mailboxes: options.mailboxes ?? [],
      },
    };
  } else {
    const ctx = { env: e, options: { ...options, realm }, actor: admin.email, origin: url.origin, secret };
    answer = await runAction(ctx, call.method, params);
  }
  return withCookies(Response.json(answer, { headers: { "cache-control": "no-store" } }));
}

function failed(error: RpcError, status: number): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}
