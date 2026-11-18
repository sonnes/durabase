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
import { adminContext, runAction, type AdminContext, type AdminOptions, type Answer } from "../admin/catalog";
import { appEnv } from "../app";
import { AUTH_ROUTES, authPath, type AuthRoute } from "../auth/routes";
import { authenticate } from "../auth/session";
import { createListed } from "../create";
import { MAX_BODY, readJson, withCookies } from "../http";
import { ErrorCode, type RpcError } from "../protocol";
import { page, type AuthUrls } from "./page";

export interface StudioOptions extends AdminOptions {
  // The path of the studio. The default is /_durabase.
  path?: string;
  // The binding of the secret that signs the sessions. The default is
  // DURABASE_AUTH_SECRET.
  secret?: string;
  // The binding of the list of admin addresses, divided by commas. The
  // default is DURABASE_ADMINS.
  admins?: string;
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
  const app = appEnv(env, options);
  const realm = app.realm;
  if (rest === "" || rest === "/") {
    if (request.method !== "GET") return new Response("use GET", { status: 405 });
    const auth = Object.fromEntries(
      Object.entries(AUTH_ROUTES).map(([route, method]) => [route, { method, url: authPath(realm, route as AuthRoute) }]),
    ) as AuthUrls;
    return new Response(page({ realm, base, auth }), {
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
  const { secret, authDO } = app;
  if (!secret) return failed({ code: ErrorCode.InternalError, message: `the Worker needs the secret ${app.secretName}` }, 500);

  const session = await authenticate(request, secret, authDO);
  if (session.auth.role !== "authenticated") {
    return withCookies(failed({ code: ErrorCode.Forbidden, message: "sign in first" }, 401), session.cookies);
  }
  const user = session.auth;
  const admin = adminOf(e, user, options.admins);
  if (!admin) {
    return withCookies(failed({ code: ErrorCode.Forbidden, message: `${user.email.toLowerCase()} is not an admin` }, 403), session.cookies);
  }

  const body = await readJson(request, MAX_BODY);
  if (!body.ok) return withCookies(failed(body.error, body.status), session.cookies);
  const call = body.value as { method?: unknown; params?: unknown };
  if (typeof call !== "object" || call === null || typeof call.method !== "string") {
    return withCookies(failed({ code: ErrorCode.InvalidRequest, message: "the body needs a method" }, 400), session.cookies);
  }
  const params = typeof call.params === "object" && call.params !== null ? call.params : {};

  const ctx = adminContext(env, app, options, { actor: admin.email, origin: url.origin });
  const needsGroup = admin.listed && !admin.inGroup;
  const answer = call.method === "me" ? await me(ctx, needsGroup, user.sub, user.groups) : await runAction(ctx, call.method, params);
  return withCookies(Response.json(answer, { headers: { "cache-control": "no-store" } }), session.cookies);
}

// The admin and the lists of the app. The first call of the page adds the
// group to an admin of the list, so the next access token of the user
// carries it.
async function me(ctx: AdminContext, grant: boolean, id: string, groups: readonly string[]): Promise<Answer> {
  if (grant) {
    const granted = await runAction(ctx, "users.set_groups", { id, groups: [...groups, ADMIN_GROUP] });
    if ("error" in granted) return granted;
  }
  const lists: Record<string, unknown> = {};
  for (const name of ["databases", "realms", "mailboxes"]) {
    const out = await runAction(ctx, `${name}.list`, {});
    if ("error" in out) return out;
    lists[name] = out.result;
  }
  return { result: { email: ctx.actor, ...lists } };
}

function failed(error: RpcError, status: number): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}
