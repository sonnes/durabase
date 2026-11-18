// Serves the durabase routes of a Worker. Each route is REST:
//
//   /db/<name>/<table>, /db/<name>/rpc/<fn>, /db/<name>/batch   the Database DO (rest.ts)
//   POST /auth/<realm>/otp        sends the sign-in email
//   POST /auth/<realm>/verify     signs in with the code of the email
//   GET  /auth/<realm>/user       the current user, or null
//   POST /auth/<realm>/logout     signs out
//   GET  /auth/<realm>/callback   the link of the sign-in email
//   /files/<bucket>[/<name>]      list, download, upload and remove (files/serve.ts)
//
// An error has an HTTP status and the body { code, message, data? }.
//
//   const answer = await serve(request, env);
//   if (answer) return answer;
//
// A call over HTTP is anon, or authenticated with a session. The policies of
// the DO decide what it can read and write. Code with a binding to the DO
// skips serve(), and is the service role.

import type { AuthDO } from "./auth/auth";
import type { Verified } from "./auth/functions";
import { authenticate, clearCookies, clearSignInCookie, isLocalOrigin, readNonce, sameOrigin, sessionCookies, signInCookie, type Session } from "./auth/session";
import { MIN_SECRET, randomToken } from "./auth/tokens";
import { MAX_BODY, readJson } from "./body";
import { createListed } from "./create";
import type { DatabaseRpc } from "./database";
import type { FilesBindings } from "./files/ops";
import { serveFiles } from "./files/serve";
import { DEFAULT_LIMIT, limitRequest, type Limiter } from "./limit";
import { ErrorCode, type RpcError } from "./protocol";
import { DEFAULT_REALM, DEFAULT_SECRET } from "./names";
import { parseRest, restError, restResponse } from "./rest";
import { BINDINGS, parseRoute, type Address } from "./uri";

export interface ServeOptions {
  // The names of the bindings. The defaults are DB, MAILBOX, AUTH, FILES,
  // FILES_BUCKET and DURABASE_LIMIT.
  bindings?: {
    db?: string;
    auth?: string;
    // The Rate Limiting binding. With no such binding, serve() limits nothing.
    limit?: string;
  } & FilesBindings;
  // The largest JSON body, in bytes. The default is 1,000,000. An upload
  // has the limit of its bucket.
  maxBody?: number;
  // The realm of the sessions: the name of the Auth DO. The default is "main".
  realm?: string;
  // The binding of the secret. The default is "DURABASE_AUTH_SECRET".
  secret?: string;
  // Where Cloudflare creates a Database DO, on the first call only.
  locationHint?: DurableObjectLocationHint;
  // The databases, realms and mailboxes that serve() creates on the first
  // request of each isolate, such as ["db://shop", "auth://main"].
  create?: readonly string[];
}

type Env = Record<string, unknown>;

export async function serve(request: Request, env: unknown, options: ServeOptions = {}): Promise<Response | undefined> {
  const createBindings = { db: options.bindings?.db, auth: options.bindings?.auth };
  await createListed(env as object, options.create, { bindings: createBindings });
  const route = parseRoute(new URL(request.url).pathname);
  // serve() has no route for a Mailbox.
  if (!route || route.scheme === "mail") return undefined;
  const e = env as Env;
  const secretName = options.secret ?? DEFAULT_SECRET;
  const secret = typeof e[secretName] === "string" ? (e[secretName] as string) : undefined;
  if (secret !== undefined && secret.length < MIN_SECRET) {
    throw new Error(`the secret ${secretName} must have ${MIN_SECRET} characters or more`);
  }

  // The limit comes before each call to a Durable Object.
  const limiter = e[options.bindings?.limit ?? DEFAULT_LIMIT] as Limiter | undefined;
  const refused = await limitRequest(request, limiter, `${route.scheme}/${route.authority}`);
  if (refused) return refused;

  const maxBody = options.maxBody ?? MAX_BODY;
  const realm = options.realm ?? DEFAULT_REALM;
  const authDO = () => {
    const ns = binding<DurableObjectNamespace<AuthDO>>(e, options.bindings?.auth ?? BINDINGS.auth);
    return ns.get(ns.idFromName(realm));
  };

  switch (route.scheme) {
    case "auth":
      return serveAuth(request, route, realm, secret, authDO, maxBody);
    case "files":
      return serveFiles(request, e, route, options.bindings ?? {}, secret, () => authenticate(request, secret, authDO));
    case "db": {
      if (route.path.length === 0) {
        const message = "use a REST route, such as GET /db/<name>/<table> or POST /db/<name>/rpc/<function>";
        return restError({ code: ErrorCode.MethodNotFound, message }, 404);
      }
      return serveRest(request, e, route, options, maxBody, () => authenticate(request, secret, authDO));
    }
  }
}

// A REST request of /db/<name>/…: one call, or one batch, of the Database DO.
async function serveRest(
  request: Request,
  e: Env,
  route: Address,
  options: ServeOptions,
  maxBody: number,
  session: () => Promise<Session>,
): Promise<Response> {
  const hasBody = request.method === "POST" || request.method === "PATCH";
  let body: unknown;
  if (hasBody && request.body !== null && request.headers.get("content-length") !== "0") {
    const read = await readJson(request, maxBody);
    if (!read.ok) return restError(read.error, read.status === 413 ? 413 : 400);
    body = read.value;
  }
  const parsed = parseRest({
    method: request.method,
    path: route.path,
    query: new URL(request.url).searchParams,
    body,
    prefer: request.headers.get("prefer"),
  });
  if (!parsed.ok) return restError(parsed.error, parsed.status);

  const s = await session();
  const ns = binding<DurableObjectNamespace>(e, options.bindings?.db ?? BINDINGS.db);
  const hint = options.locationHint ? { locationHint: options.locationHint } : undefined;
  const stub = ns.get(ns.idFromName(route.authority), hint) as unknown as DatabaseRpc;
  const envelopes = parsed.calls.map((c, i) => ({ jsonrpc: "2.0", id: i, method: c.method, params: c.params }));
  const answer = await stub.rpcAs(parsed.kind === "batch" ? envelopes : envelopes[0], s.auth);
  return withCookies(restResponse(parsed, answer), s.cookies);
}

async function serveAuth(
  request: Request,
  route: Address,
  realm: string,
  secret: string | undefined,
  authDO: () => DurableObjectStub<AuthDO>,
  maxBody: number,
): Promise<Response | undefined> {
  if (route.authority !== realm) return restError({ code: ErrorCode.InvalidRequest, message: `unknown realm: ${route.authority}` }, 404);
  if (!secret) return restError({ code: ErrorCode.InternalError, message: `the Worker needs the secret ${DEFAULT_SECRET}` }, 500);

  if (route.path.length === 1 && route.path[0] === "callback" && request.method === "GET") {
    return callback(request, secret, authDO);
  }
  const action = route.path.length === 1 ? AUTH_ROUTES[route.path[0]] : undefined;
  if (!action) return restError({ code: ErrorCode.MethodNotFound, message: `no route ${new URL(request.url).pathname}. Use otp, verify, user or logout.` }, 404);
  if (request.method !== action.method) return restError({ code: ErrorCode.InvalidRequest, message: `use ${action.method} for /auth/${realm}/${route.path[0]}` }, 405);
  if (!sameOrigin(request)) return restError({ code: ErrorCode.Forbidden, message: "the request must come from a page of this site" }, 403);

  let params: Record<string, unknown> = {};
  if (action.method === "POST" && request.body !== null && request.headers.get("content-length") !== "0") {
    const read = await readJson(request, maxBody);
    if (!read.ok) return restError(read.error, read.status === 413 ? 413 : 400);
    const isObject = typeof read.value === "object" && read.value !== null && !Array.isArray(read.value);
    if (!isObject) return restError({ code: ErrorCode.InvalidParams, message: "the body must be one JSON object" }, 400);
    params = read.value as Record<string, unknown>;
  }
  const auth = authDO();
  const answer = (result: unknown, cookies: string[] = []) => withCookies(result === undefined ? new Response(null, { status: 204 }) : Response.json(result), cookies);
  const fail = (error: RpcError, cookies: string[] = []) => withCookies(restError(error), cookies);

  switch (route.path[0]) {
    case "otp": {
      if (typeof params.email !== "string") return fail({ code: ErrorCode.InvalidParams, message: "otp needs an email" });
      const origin = new URL(request.url).origin;
      const isPlainRemote = origin.startsWith("http:") && !isLocalOrigin(origin);
      if (isPlainRemote) {
        const message = "the session cookies need https. For wrangler dev, add --local-protocol https, or open localhost.";
        return fail({ code: ErrorCode.InvalidRequest, message });
      }
      const next = typeof params.next === "string" ? safePath(params.next, origin) : undefined;
      // A browser that asks for a second email keeps its nonce, so the link
      // of each email works.
      const nonce = readNonce(request) ?? randomToken();
      // Workers RPC types drop the unknown data of an error, so the type comes back here.
      const r = (await auth.signIn(params.email, origin, next, nonce)) as { error?: RpcError };
      return r.error ? fail(signInError(r.error)) : answer(undefined, [signInCookie(nonce)]);
    }
    case "verify": {
      if (typeof params.email !== "string" || typeof params.code !== "string") {
        return fail({ code: ErrorCode.InvalidParams, message: "verify needs an email and a code" });
      }
      const r = await auth.verifyCode(params.email, params.code);
      if (!r.ok) return fail({ code: ErrorCode.Forbidden, message: VERIFY_ERRORS[r.reason], data: { reason: r.reason } });
      return answer({ user: r.user }, await sessionCookies(secret, r.user, r.sid, r.counter));
    }
    case "user": {
      const session = await authenticate(request, secret, () => auth);
      return answer(userOf(session), session.cookies);
    }
    default: {
      const session = await authenticate(request, secret, () => auth);
      if (session.sid) await auth.signOut(session.sid);
      return answer(undefined, clearCookies());
    }
  }
}

// The REST routes of /auth/<realm>. GET /auth/<realm>/callback comes first.
const AUTH_ROUTES: Record<string, { method: "GET" | "POST" }> = {
  otp: { method: "POST" },
  verify: { method: "POST" },
  user: { method: "GET" },
  logout: { method: "POST" },
};

const VERIFY_ERRORS = {
  invalid: "the code or the link is not valid",
  expired: "the code or the link expired. Ask for a new email.",
  tries: "too many wrong codes. Ask for a new email.",
  locked: "too many wrong codes. Use the link of the email, or try again in 24 hours.",
} as const;

// The Auth DO refuses an address or a rate with these codes. Each other
// error is internal: its message goes to the log of the Worker.
function signInError(error: RpcError): RpcError {
  if (error.code === ErrorCode.Forbidden || error.code === ErrorCode.InvalidParams) return error;
  console.error(`durabase: the sign-in failed with error ${error.code}:`, error.message);
  return { code: ErrorCode.InternalError, message: "the sign-in email was not sent" };
}

// The link in the email: GET /auth/main/callback?token=…&next=/orders
//
// The link signs in only the browser that asked for it, which has the nonce
// cookie of signInWithOtp. In each other browser, the answer has the error
// "browser" and no session. The Auth DO gets no call, so the link stays open.
async function callback(request: Request, secret: string, authDO: () => DurableObjectStub<AuthDO>): Promise<Response> {
  const url = new URL(request.url);
  const next = safePath(url.searchParams.get("next"), url.origin);
  const token = url.searchParams.get("token");
  const nonce = readNonce(request);
  let r: Verified | { ok: false; reason: "browser" };
  if (!nonce) r = { ok: false, reason: "browser" };
  else if (!token) r = { ok: false, reason: "invalid" };
  else r = await authDO().verifyLink(token, nonce);
  if (!r.ok) {
    const to = new URL(next, url.origin);
    to.searchParams.set("auth_error", r.reason);
    return redirect(to.pathname + to.search + to.hash, []);
  }
  return redirect(next, [...(await sessionCookies(secret, r.user, r.sid, r.counter)), clearSignInCookie()]);
}

// The path, the query and the hash of next, if next is a URL of this site.
// Else "/", so the link cannot send the user to another site. A browser
// removes a tab and a line break from a URL, and reads a backslash as "/". So
// "/\t/evil.example" is "//evil.example" for a browser, and a text check of
// next is not sufficient.
function safePath(next: string | null, origin: string): string {
  if (!next || /[\u0000-\u001f\u007f\\]/.test(next)) return "/";
  let url: URL;
  try {
    url = new URL(next, origin);
  } catch {
    return "/";
  }
  if (url.origin !== origin) return "/";
  return url.pathname + url.search + url.hash;
}

function redirect(location: string, cookies: string[]): Response {
  return withCookies(new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } }), cookies);
}

function userOf(session: Session) {
  if (session.auth.role !== "authenticated") return null;
  const { sub, email, role, groups } = session.auth;
  return { id: sub, email, role, groups };
}

function withCookies(res: Response, cookies: string[]): Response {
  for (const c of cookies) res.headers.append("set-cookie", c);
  return res;
}


function binding<T>(env: Env, name: string): T {
  const value = env[name];
  if (!value) throw new Error(`the Worker has no binding ${name}`);
  return value as T;
}
