// The OAuth 2.1 server of the MCP endpoint. An MCP client, such as Claude,
// gets a token of an admin here. mcp() calls oauth() first.
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   the resource (RFC 9728)
//   GET  /.well-known/oauth-authorization-server       the server (RFC 8414)
//   GET  /oauth/authorize                              the consent page
//   POST /oauth/authorize                              email, code, allow or deny
//   POST /oauth/token                                  a code or a refresh token
//
// A client has no registration. Its client_id is the https URL of its client
// document (Client ID Metadata Document), which gives its name and its
// redirect URIs. Each client uses PKCE with S256, and no client secret.
//
// The consent page signs the admin in with the email code of the Auth DO,
// and sets the session cookies of the browser. Each token of /mcp has the
// audience of /mcp, so it does not work at the REST routes. Each refresh
// token works only for its client, and each refresh asks canAllow again.
//
// A client that asks for the scope openid gets an ID token instead (oidc.ts).
// Each user of the realm can sign in to it, and canAllow does not apply.

import { z } from "zod";
import { methodNotAllowed, withCookies } from "../http";
import type { AuthDO } from "./auth";
import type { GrantKind, User } from "./functions";
import { ID_TOKEN_SECONDS, OIDC_METADATA, signIdToken, signingKey } from "./oidc";
import { authenticate, fromPage } from "./session";
import { sendCode, verifyCode } from "./signin";
import { randomToken, signAccess, signRefresh, verifyRefresh } from "./tokens";

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface OAuthOptions {
  // The path of the MCP endpoint, such as /mcp.
  path: string;
  secret: string;
  // True if the user can allow a client the access of /mcp.
  canAllow: (user: User) => boolean;
  authDO: () => DurableObjectStub<AuthDO>;
  // The fetch of the client documents. The default is the global fetch.
  fetch?: FetchFn;
  // The private JWK of the ID tokens, and its binding. With none, the server
  // gives no ID token.
  oidcKey?: OidcKey;
}

export interface OidcKey {
  binding: string;
  value: string;
}

// The life of an access token of /mcp.
const MCP_ACCESS_SECONDS = 60 * 60;

const AUTHORIZE = "/oauth/authorize";
const TOKEN = "/oauth/token";
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const SERVER_METADATA = "/.well-known/oauth-authorization-server";
const OPENID_METADATA = "/.well-known/openid-configuration";
const JWKS = "/.well-known/jwks.json";
const SCOPES = ["offline_access"];
const OIDC_SCOPES = ["openid", "email"];

// The limits of a client document.
const DOC_BYTES = 5 * 1024;
const DOC_TIMEOUT_MS = 5_000;
const DOC_MAX_AGE = 24 * 60 * 60;
const DOC_DEFAULT_AGE = 5 * 60;
const MAX_FORM = 8 * 1024;
const MAX_CLIENTS = 1000;

// The URL of the resource metadata, for the WWW-Authenticate header of a 401.
export function resourceMetadataUrl(origin: string, path: string): string {
  return `${origin}${RESOURCE_METADATA}${path}`;
}

// True if the path is a route of oauth(). mcp() checks it before it reads the
// bindings, so a request to another route of the app does not depend on them.
export function isOAuthPath(pathname: string, mcpPath: string): boolean {
  const paths = [AUTHORIZE, TOKEN, RESOURCE_METADATA, `${RESOURCE_METADATA}${mcpPath}`, SERVER_METADATA, OPENID_METADATA, JWKS];
  return paths.includes(pathname);
}

// The answer of an OAuth route, or undefined if the path is not one.
export async function oauth(request: Request, options: OAuthOptions): Promise<Response | undefined> {
  const url = new URL(request.url);
  const resource = `${url.origin}${options.path}`;
  const isResourceMetadata = url.pathname === RESOURCE_METADATA || url.pathname === `${RESOURCE_METADATA}${options.path}`;
  if (isResourceMetadata) {
    return metadata(request, {
      resource,
      authorization_servers: [url.origin],
      scopes_supported: SCOPES,
      bearer_methods_supported: ["header"],
    });
  }
  const oidcKey = options.oidcKey;
  const oidc = oidcKey !== undefined;
  if (url.pathname === JWKS && oidc) {
    const key = await signingKey(oidcKey.value, oidcKey.binding);
    return metadata(request, { keys: [key.publicJwk] }, 600);
  }
  const isServerMetadata = url.pathname === SERVER_METADATA || (url.pathname === OPENID_METADATA && oidc);
  if (isServerMetadata) {
    const oidcFields = oidc ? { jwks_uri: `${url.origin}${JWKS}`, ...OIDC_METADATA } : {};
    return metadata(request, {
      issuer: url.origin,
      authorization_endpoint: `${url.origin}${AUTHORIZE}`,
      token_endpoint: `${url.origin}${TOKEN}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: oidc ? [...SCOPES, ...OIDC_SCOPES] : SCOPES,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      ...oidcFields,
    });
  }
  const ctx: Context = { url, resource, options };
  if (url.pathname === AUTHORIZE) return authorize(request, ctx);
  if (url.pathname === TOKEN) return token(request, ctx);
  return undefined;
}

interface Context {
  url: URL;
  resource: string;
  options: OAuthOptions;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": "content-type",
};

function metadata(request: Request, body: object, maxAge = 3600): Response {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  return Response.json(body, { headers: { ...CORS, "cache-control": `max-age=${maxAge}` } });
}

// ---------------------------------------------------------------------------
// The client document

interface Client {
  id: string;
  name: string;
  redirectUris: string[];
}

const ClientDocument = z.object({
  client_id: z.string(),
  client_name: z.string().min(1).max(100),
  redirect_uris: z.array(z.string()).min(1),
  token_endpoint_auth_method: z.literal("none").optional(),
});

// The client documents of this isolate, by URL, oldest first.
const clients = new Map<string, { client: Client; until: number }>();

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

// The error of a client_id, or undefined if the URL can be a client_id. The
// server fetches the URL, so the host must not be a name or an address of a
// private network.
function clientIdError(id: string): string | undefined {
  let u: URL;
  try {
    u = new URL(id);
  } catch {
    return "the client_id is not a URL";
  }
  if (u.protocol !== "https:") return "the client_id must be an https URL";
  if (u.pathname === "/") return "the client_id must have a path";
  if (u.hash || id.includes("#")) return "the client_id must have no fragment";
  if (u.username || u.password) return "the client_id must have no user";
  const host = u.hostname;
  const isAddress = /^\d+(\.\d+){3}$/.test(host) || host.startsWith("[");
  if (isAddress || LOOPBACK.has(host) || !host.includes(".")) return "the host of the client_id must be a public name";
  return undefined;
}

async function clientDocument(id: string, fetchFn: FetchFn): Promise<Client | { error: string }> {
  const idError = clientIdError(id);
  if (idError) return { error: idError };
  const now = Date.now();
  const cached = clients.get(id);
  if (cached && cached.until > now) return cached.client;
  if (cached) clients.delete(id);

  let res: Response;
  try {
    res = await fetchFn(id, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(DOC_TIMEOUT_MS),
    });
  } catch {
    return { error: "the client document did not load" };
  }
  if (res.status !== 200) return { error: `the client document answered ${res.status}` };
  if (Number(res.headers.get("content-length") ?? 0) > DOC_BYTES) return { error: "the client document is too large" };
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > DOC_BYTES) return { error: "the client document is too large" };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { error: "the client document is not JSON" };
  }
  const doc = ClientDocument.safeParse(json);
  if (!doc.success) return { error: "the client document is not valid" };
  if (doc.data.client_id !== id) return { error: "the client_id of the client document is not its URL" };

  const client = { id, name: doc.data.client_name, redirectUris: doc.data.redirect_uris };
  const cacheControl = res.headers.get("cache-control") ?? "";
  if (!/no-store/.test(cacheControl)) {
    const age = Number(/max-age=(\d+)/.exec(cacheControl)?.[1] ?? DOC_DEFAULT_AGE);
    const oldest = clients.keys().next().value;
    if (clients.size >= MAX_CLIENTS && oldest !== undefined) clients.delete(oldest);
    clients.set(id, { client, until: now + Math.min(age, DOC_MAX_AGE) * 1000 });
  }
  return client;
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function isLoopback(u: URL): boolean {
  return u.protocol === "http:" && LOOPBACK.has(u.hostname);
}

// A redirect_uri must be in the client document. A redirect to this computer
// (RFC 8252) can have any port, because a CLI picks a free port.
function redirectAllowed(uri: string, client: Client): boolean {
  if (uri.includes("#")) return false;
  if (client.redirectUris.includes(uri)) return true;
  const u = parseUrl(uri);
  if (!u || !isLoopback(u)) return false;
  return client.redirectUris.some((listed) => {
    const l = parseUrl(listed);
    return l !== undefined && isLoopback(l) && l.hostname === u.hostname && l.pathname === u.pathname && l.search === u.search;
  });
}

// ---------------------------------------------------------------------------
// The consent page

interface Grant {
  client: Client;
  redirectUri: string;
  state: string | null;
  challenge: string;
  scope: string;
  nonce: string | null;
  terms: Terms;
}

// What the kind of a grant decides: the resource of the code, if canAllow
// applies, and the texts of the consent page, in HTML.
interface Terms {
  kind: GrantKind;
  resource: string | null;
  adminOnly: boolean;
  title: string;
  what: string;
}

// The terms of a grant, or the OAuth error of the request. The scope openid
// asks for an ID token, which needs the OIDC key. Each other scope asks for
// the access of /mcp.
function grantOf(ctx: Context, client: Client, scope: string, resource: string | null): Terms | { error: string; description: string } {
  const name = escape(client.name);
  const clientHost = escape(new URL(client.id).host);
  const isOpenId = scope.split(" ").includes("openid");
  if (isOpenId) {
    if (ctx.options.oidcKey === undefined) return { error: "invalid_scope", description: "this server gives no ID token" };
    if (resource !== null) return { error: "invalid_target", description: "a request with the scope openid has no resource" };
    return {
      kind: "id",
      resource: null,
      adminOnly: false,
      title: `${name} wants to know your email`,
      what: `<p>The app <b>${name}</b> of <b>${clientHost}</b> gets your email address. It gets no access to this site.</p>`,
    };
  }
  if (resource !== null && resource !== ctx.resource) return { error: "invalid_target", description: `the resource must be ${ctx.resource}` };
  return {
    kind: "access",
    resource: ctx.resource,
    adminOnly: true,
    title: `${name} wants to manage ${escape(ctx.url.host)}`,
    what: `<p>The app <b>${name}</b> of <b>${clientHost}</b> asks for admin access: it can read and change each database, user, mailbox and file of this site.</p>`,
  };
}

async function authorize(request: Request, ctx: Context): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
  const q = ctx.url.searchParams;
  const clientId = q.get("client_id") ?? "";
  const client = await clientDocument(clientId, ctx.options.fetch ?? ((i, init) => fetch(i, init)));
  if ("error" in client) return errorPage(400, client.error);
  const redirectUri = q.get("redirect_uri") ?? "";
  if (!redirectAllowed(redirectUri, client)) return errorPage(400, "the client document does not list the redirect_uri");

  // From here, an error goes to the client.
  const state = q.get("state");
  const fail = (error: string, description: string) => redirectTo(redirectUri, { error, error_description: description, state, iss: ctx.url.origin });
  if (q.get("response_type") !== "code") return fail("unsupported_response_type", "the response_type must be code");
  const challenge = q.get("code_challenge") ?? "";
  if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail("invalid_request", "the request needs a code_challenge with the method S256");
  }
  const scope = (q.get("scope") ?? "").split(" ").filter(Boolean).join(" ");
  const terms = grantOf(ctx, client, scope, q.get("resource"));
  if ("error" in terms) return fail(terms.error, terms.description);
  const nonce = q.get("nonce");
  if (nonce !== null && nonce.length > 256) return fail("invalid_request", "the nonce is too long");
  const grant: Grant = { client, redirectUri, state, challenge, scope, nonce, terms };

  const auth = ctx.options.authDO();
  if (request.method === "GET") {
    const user = await browserUser(request, ctx);
    if (!user) return consentPage(ctx, grant, { step: "email" });
    // A second sign-in to the same OIDC client shows no page.
    const isGranted = terms.kind === "id" && (await auth.oauthGranted(user.user.id, client.id));
    if (isGranted) return allowFor(ctx, grant, user.user, user.cookies);
    return consentPage(ctx, grant, { user: user.user, cookies: user.cookies, allowed: mayAllow(ctx, grant, user.user) });
  }

  if (!fromPage(request)) return errorPage(403, "the request must come from this page");
  const form = await readForm(request);
  if (!form) return errorPage(400, "the form is not valid");
  const action = form.get("action");
  if (action === "deny") return fail("access_denied", "the admin did not allow the client");

  if (action === "email") {
    const email = (form.get("email") ?? "").trim();
    const sent = await sendCode(request, auth, email, ctx.url.pathname + ctx.url.search);
    if (sent.error) return consentPage(ctx, grant, { step: "email", message: sent.error.message }, 400);
    return consentPage(ctx, grant, { step: "code", email }, 200, sent.cookies);
  }

  if (action === "code") {
    const email = (form.get("email") ?? "").trim();
    const verified = await verifyCode(ctx.options.secret, auth, email, form.get("code") ?? "");
    if ("error" in verified) return consentPage(ctx, grant, { step: "code", email, message: verified.error.message }, 400);
    return allowFor(ctx, grant, verified.user, verified.cookies);
  }

  if (action === "allow") {
    const user = await browserUser(request, ctx);
    if (!user) return consentPage(ctx, grant, { step: "email", message: "sign in first" }, 400);
    return allowFor(ctx, grant, user.user, user.cookies);
  }
  return errorPage(400, "the form has no valid action");
}

// The user of the browser session, with the current groups of the user row.
async function browserUser(request: Request, ctx: Context): Promise<{ user: User; cookies: string[] } | undefined> {
  const session = await authenticate(request, ctx.options.secret, ctx.options.authDO);
  if (session.auth.role !== "authenticated") return undefined;
  const user = await ctx.options.authDO().getUser(session.auth.sub);
  return user ? { user, cookies: session.cookies } : undefined;
}

function mayAllow(ctx: Context, grant: Grant, user: User): boolean {
  return !grant.terms.adminOnly || ctx.options.canAllow(user);
}

async function allowFor(ctx: Context, grant: Grant, user: User, cookies: string[]): Promise<Response> {
  const allowed = mayAllow(ctx, grant, user);
  if (!allowed) return consentPage(ctx, grant, { user, cookies, allowed }, 403);
  const code = await ctx.options.authDO().oauthGrant(user.id, {
    client_id: grant.client.id,
    client_name: grant.client.name,
    redirect_uri: grant.redirectUri,
    code_challenge: grant.challenge,
    kind: grant.terms.kind,
    resource: grant.terms.resource,
    scope: grant.scope,
    nonce: grant.nonce,
  });
  const res = redirectTo(grant.redirectUri, { code, state: grant.state, iss: ctx.url.origin });
  return withCookies(res, cookies);
}

function redirectTo(uri: string, params: Record<string, string | null>): Response {
  const to = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) to.searchParams.set(k, v);
  return new Response(null, { status: 303, headers: { location: to.toString(), "cache-control": "no-store" } });
}

async function readForm(request: Request): Promise<URLSearchParams | undefined> {
  if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return undefined;
  const text = await request.text();
  if (text.length > MAX_FORM) return undefined;
  return new URLSearchParams(text);
}

// ---------------------------------------------------------------------------
// The token endpoint

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

async function token(request: Request, ctx: Context): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return methodNotAllowed("POST");
  const form = await readForm(request);
  if (!form) return tokenError("invalid_request", "the body must be application/x-www-form-urlencoded");
  const auth = ctx.options.authDO();
  const grantType = form.get("grant_type");
  const isKnown = grantType === "authorization_code" || grantType === "refresh_token";
  if (!isKnown) return tokenError("unsupported_grant_type", "the grant_type must be authorization_code or refresh_token");
  const clientId = form.get("client_id") ?? "";
  if (!clientId) return tokenError("invalid_request", "the request needs a client_id");

  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    if (!code || !redirectUri) return tokenError("invalid_request", "the request needs a code and a redirect_uri");
    if (!VERIFIER.test(verifier)) return tokenError("invalid_grant", "the code_verifier is not valid");
    const r = await auth.oauthExchange(code, verifier, {
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: form.get("resource") ?? undefined,
    });
    if (!r.ok) return tokenError("invalid_grant", r.reason);
    switch (r.kind) {
      case "id":
        return issueIdToken(ctx, r.user, clientId, r.scope, r.nonce);
      case "session":
        return issue(ctx, r.user, r.sid, r.counter, r.client_name);
    }
  }

  const t = await verifyRefresh(ctx.options.secret, form.get("refresh_token") ?? "");
  if (!t) return tokenError("invalid_grant", "the refresh_token is not valid");
  const r = await auth.refresh(t.sid, t.counter, clientId);
  if (!r.ok) return tokenError("invalid_grant", "the refresh_token is not valid");
  return issue(ctx, r.user, r.sid, r.counter, r.client_name);
}

async function issue(ctx: Context, user: User, sid: string, counter: number, clientName: string | null): Promise<Response> {
  // A user who is no longer an admin loses the session.
  if (!ctx.options.canAllow(user)) {
    await ctx.options.authDO().signOut(sid);
    return tokenError("invalid_grant", `${user.email} is not an admin`);
  }
  const access = await signAccess(ctx.options.secret, user, sid, Date.now(), {
    aud: ctx.resource,
    client: clientName ?? undefined,
    seconds: MCP_ACCESS_SECONDS,
  });
  const body = {
    access_token: access,
    token_type: "Bearer",
    expires_in: MCP_ACCESS_SECONDS,
    refresh_token: await signRefresh(ctx.options.secret, sid, counter),
  };
  return tokenJson(body);
}

// The answer for a code with the scope openid. The client keeps its own
// sessions, so it gets no refresh token. OIDC needs an access_token in the
// answer, so it gets a random one, which no route of durabase accepts.
async function issueIdToken(ctx: Context, user: User, clientId: string, scope: string, nonce: string | null): Promise<Response> {
  const oidcKey = ctx.options.oidcKey;
  if (!oidcKey) return tokenError("invalid_grant", "this server gives no ID token");
  const key = await signingKey(oidcKey.value, oidcKey.binding);
  const body = {
    access_token: randomToken(),
    token_type: "Bearer",
    expires_in: ID_TOKEN_SECONDS,
    scope,
    id_token: await signIdToken(key, { issuer: ctx.url.origin, user, clientId, nonce }),
  };
  return tokenJson(body);
}

function tokenError(error: string, description: string): Response {
  return tokenJson({ error, error_description: description }, 400);
}

function tokenJson(body: object, status = 200): Response {
  return Response.json(body, { status, headers: { ...CORS, "cache-control": "no-store" } });
}

// ---------------------------------------------------------------------------
// The HTML

type View =
  | { step: "email"; message?: string }
  | { step: "code"; email: string; message?: string }
  | { user: User; cookies: string[]; allowed: boolean };

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}
h1{font-size:1.3rem}.box{border:1px solid #ddd;border-radius:8px;padding:1rem;margin:1rem 0}
.warn{background:#fff4e0;border-color:#f0b860}.error{color:#b00020}
input{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.25rem 0 .75rem}
button{font:inherit;padding:.5rem 1rem;margin-right:.5rem;border-radius:6px;border:1px solid #888;background:#f4f4f4}
button.primary{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
@media (prefers-color-scheme:dark){body{background:#151515;color:#eee}.box{border-color:#444}.warn{background:#3a2a10}
button{background:#2a2a2a;color:#eee}button.primary{background:#eee;color:#151515}input{background:#222;color:#eee;border:1px solid #555}}`;

function page(status: number, body: string, cookies: string[] = []): Response {
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to durabase</title><style>${STYLE}</style><body>${body}</body></html>`;
  const res = new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    },
  });
  return withCookies(res, cookies);
}

function errorPage(status: number, message: string): Response {
  return page(status, `<h1>The connection failed</h1><p class="error">${escape(message)}.</p>`);
}

function consentPage(ctx: Context, grant: Grant, view: View, status = 200, cookies: string[] = []): Response {
  const redirect = new URL(grant.redirectUri);
  const action = escape(ctx.url.pathname + ctx.url.search);
  const local = isLoopback(redirect);
  const parts = [`<h1>${grant.terms.title}</h1>`, `<div class="box">${grant.terms.what}`, `<p>After you allow it, the browser goes to <b>${escape(redirect.host)}</b>.</p></div>`];
  if (local) {
    parts.push(`<div class="box warn"><p>This app runs on your computer. Allow it only if you started it just now.</p></div>`);
  }
  if ("user" in view) {
    if (!view.allowed) {
      parts.push(`<p class="error">${escape(view.user.email)} is not an admin.</p>`);
      parts.push(emailForm(action));
    } else {
      parts.push(`<p>You are signed in as <b>${escape(view.user.email)}</b>.</p>`);
      parts.push(
        `<form method="post" action="${action}"><button class="primary" name="action" value="allow">Allow</button><button name="action" value="deny">Deny</button></form>`,
      );
    }
    cookies = [...view.cookies, ...cookies];
  } else {
    if (view.message) parts.push(`<p class="error">${escape(view.message)}</p>`);
    if (view.step === "email") parts.push(emailForm(action));
    else {
      parts.push(
        `<form method="post" action="${action}"><p>We sent a code to <b>${escape(view.email)}</b>.</p>` +
          `<input type="hidden" name="email" value="${escape(view.email)}">` +
          `<label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus></label>` +
          `<button class="primary" name="action" value="code">Allow</button><button name="action" value="deny" formnovalidate>Deny</button></form>`,
      );
    }
  }
  return page(status, parts.join(""), cookies);
}

function emailForm(action: string): string {
  return (
    `<form method="post" action="${action}"><p>Sign in with your email.</p>` +
    `<label>Email<input type="email" name="email" autocomplete="email" required autofocus></label>` +
    `<button class="primary" name="action" value="email">Send a code</button><button name="action" value="deny" formnovalidate>Deny</button></form>`
  );
}
