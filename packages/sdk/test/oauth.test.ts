import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { create, createClient, type Mailbox } from "../src";
import { signAccess } from "../src/auth/tokens";

// The OAuth 2.1 server of /mcp, in the test Worker at https://test. The
// client documents come from the fake fetch of test/worker.ts:
//
//   https://claude.example/client.json   Claude, redirect https://claude.example/callback
//   https://cli.example/client.json      a CLI, redirect http://localhost/callback

const ORIGIN = "https://test";
const RESOURCE = `${ORIGIN}/mcp`;
const CLAUDE = "https://claude.example/client.json";
const CLAUDE_REDIRECT = "https://claude.example/callback";
const CLI = "https://cli.example/client.json";

function freshEmail(): string {
  return `${crypto.randomUUID().slice(0, 8)}@example.com`;
}

function authDO() {
  return env.AUTH.get(env.AUTH.idFromName("main"));
}

function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function lastCode(email: string): Promise<string> {
  const mail = createClient<Mailbox>("mail://orders@shop.example", { env });
  const { data } = await mail
    .from("messages")
    .select("text")
    .eq("folder", "outbox")
    .like("to_addresses", `%${email}%`)
    .order("created_at", { ascending: false })
    .limit(1);
  return /Or type this code: (\d{6})/.exec(data?.[0]?.text ?? "")?.[1] ?? "";
}

// Signs in a fresh user in the browser, and gives the cookies. With admin,
// the user row gets the group admin.
async function browserUser(admin = true): Promise<{ id: string; email: string; cookie: string }> {
  const email = freshEmail();
  const json = { origin: ORIGIN, "content-type": "application/json" };
  await SELF.fetch(`${ORIGIN}/auth/main/otp`, { method: "POST", headers: json, body: JSON.stringify({ email }) });
  const code = await lastCode(email);
  const res = await SELF.fetch(`${ORIGIN}/auth/main/verify`, { method: "POST", headers: json, body: JSON.stringify({ email, code }) });
  const { user } = (await res.json()) as { user: { id: string } };
  if (admin) await authDO().setGroups(user.id, ["admin"]);
  return { id: user.id, email, cookie: cookieHeader(res) };
}

function base64url(bytes: ArrayBuffer): string {
  let s = "";
  for (const c of new Uint8Array(bytes)) s += String.fromCharCode(c);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

function authorizeUrl(params: Record<string, string>): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE,
    redirect_uri: CLAUDE_REDIRECT,
    code_challenge_method: "S256",
    state: "st-1",
    resource: RESOURCE,
    ...params,
  });
  return `${ORIGIN}/oauth/authorize?${query}`;
}

function post(url: string, form: Record<string, string>, headers: Record<string, string> = {}) {
  return SELF.fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form),
  });
}

async function token(form: Record<string, string>) {
  const res = await SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  return { res, body: (await res.json()) as Record<string, any> };
}

// An admin allows Claude. Gives the code of the redirect and the verifier.
async function allow(params: Record<string, string> = {}) {
  const { id, cookie } = await browserUser();
  const { verifier, challenge } = await pkce();
  const res = await post(authorizeUrl({ code_challenge: challenge, ...params }), { action: "allow" }, { cookie });
  expect(res.status).toBe(303);
  const to = new URL(res.headers.get("location")!);
  return { to, code: to.searchParams.get("code")!, verifier, userId: id };
}

async function exchange(code: string, verifier: string, extra: Record<string, string> = {}) {
  return token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: CLAUDE,
    redirect_uri: CLAUDE_REDIRECT,
    resource: RESOURCE,
    ...extra,
  });
}

async function tokens() {
  const { code, verifier } = await allow();
  const { body } = await exchange(code, verifier);
  return body as { access_token: string; refresh_token: string };
}

async function mcpCall(bearer: string, method = "tools/list", params: Record<string, unknown> = {}) {
  const name = params.name as string | undefined;
  return SELF.fetch(RESOURCE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
      authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("discovery", () => {
  it.each(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"])("describes the resource at %s", async (path) => {
    const res = await SELF.fetch(`${ORIGIN}${path}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      scopes_supported: ["offline_access"],
      bearer_methods_supported: ["header"],
    });
  });

  it("describes the authorization server", async () => {
    const res = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(await res.json()).toEqual({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["offline_access", "openid", "email"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      // The OIDC fields, because the Worker has OIDC_SIGNING_KEY (oidc.test.ts).
      jwks_uri: `${ORIGIN}/.well-known/jwks.json`,
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["ES256"],
      claims_supported: ["iss", "sub", "aud", "iat", "exp", "nonce", "email", "email_verified"],
    });
  });

  it("points a request with no token to the metadata", async () => {
    const res = await SELF.fetch(RESOURCE, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });
});

describe("the consent page", () => {
  it("asks for the email when the browser has no session, and cannot be framed", async () => {
    const { challenge } = await pkce();
    const res = await SELF.fetch(authorizeUrl({ code_challenge: challenge }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const html = await res.text();
    expect(html).toContain("Claude");
    expect(html).toContain("claude.example");
    expect(html).toContain('name="email"');
  });

  it("shows Allow to an admin", async () => {
    const { email, cookie } = await browserUser();
    const { challenge } = await pkce();
    const html = await (await SELF.fetch(authorizeUrl({ code_challenge: challenge }), { headers: { cookie } })).text();
    expect(html).toContain(email);
    expect(html).toContain('value="allow"');
  });

  it("warns about a redirect to this computer, and accepts any port", async () => {
    const { challenge } = await pkce();
    const res = await SELF.fetch(authorizeUrl({ client_id: CLI, redirect_uri: "http://localhost:43123/callback", code_challenge: challenge }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("runs on your computer");
  });

  it.each<{ name: string; params: Record<string, string> }>([
    { name: "a client_id with http", params: { client_id: "http://claude.example/client.json" } },
    { name: "a client_id with no path", params: { client_id: "https://claude.example" } },
    { name: "a client_id on localhost", params: { client_id: "https://localhost/client.json" } },
    { name: "a client_id with an IP address", params: { client_id: "https://10.0.0.1/client.json" } },
    { name: "a client with no document", params: { client_id: "https://none.example/client.json" } },
    { name: "a document of another client_id", params: { client_id: "https://bad.example/client.json" } },
    { name: "a redirect_uri that the document does not list", params: { redirect_uri: "https://evil.example/callback" } },
  ])("refuses $name with a page and no redirect", async ({ params }) => {
    const { challenge } = await pkce();
    const res = await SELF.fetch(authorizeUrl({ code_challenge: challenge, ...params }), { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("sends an error to the client for a request with no PKCE", async () => {
    const res = await SELF.fetch(authorizeUrl({}), { redirect: "manual" });
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe(CLAUDE_REDIRECT);
    expect(to.searchParams.get("error")).toBe("invalid_request");
    expect(to.searchParams.get("state")).toBe("st-1");
  });

  it("refuses a POST from another site", async () => {
    const { cookie } = await browserUser();
    const { challenge } = await pkce();
    const res = await post(authorizeUrl({ code_challenge: challenge }), { action: "allow" }, { cookie, origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });

  it("refuses a POST with no Origin", async () => {
    const { cookie } = await browserUser();
    const { challenge } = await pkce();
    const res = await SELF.fetch(authorizeUrl({ code_challenge: challenge }), {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ action: "allow" }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
  });

  it("redirects with a code, the state and the issuer on Allow", async () => {
    const { to, code } = await allow();
    expect(to.origin + to.pathname).toBe(CLAUDE_REDIRECT);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(to.searchParams.get("state")).toBe("st-1");
    expect(to.searchParams.get("iss")).toBe(ORIGIN);
  });

  it("redirects with access_denied on Deny", async () => {
    const { cookie } = await browserUser();
    const { challenge } = await pkce();
    const res = await post(authorizeUrl({ code_challenge: challenge }), { action: "deny" }, { cookie });
    const to = new URL(res.headers.get("location")!);
    expect(to.searchParams.get("error")).toBe("access_denied");
    expect(to.searchParams.get("code")).toBeNull();
  });

  it("signs in an admin with the email code, and allows in one step", async () => {
    const { email } = await browserUser();
    const { challenge } = await pkce();
    const url = authorizeUrl({ code_challenge: challenge });
    const sent = await post(url, { action: "email", email });
    expect(sent.status).toBe(200);
    expect(await sent.text()).toContain('name="code"');
    const res = await post(url, { action: "code", email, code: await lastCode(email) });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!).searchParams.get("code")).toBeTruthy();
    expect(res.headers.getSetCookie().length).toBeGreaterThan(0);
  });

  it("shows the reason of a wrong code on the page", async () => {
    const email = freshEmail();
    const { challenge } = await pkce();
    const url = authorizeUrl({ code_challenge: challenge });
    await post(url, { action: "email", email });
    const res = await post(url, { action: "code", email, code: "000000" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("the code or the link is not valid");
  });

  it("refuses a user who is not an admin", async () => {
    const { email, cookie } = await browserUser(false);
    const { challenge } = await pkce();
    const res = await post(authorizeUrl({ code_challenge: challenge }), { action: "allow" }, { cookie });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(`${email} is not an admin`);
  });
});

describe("the token endpoint", () => {
  it("gives an access token and a refresh token for a code", async () => {
    const { code, verifier } = await allow();
    const { res, body } = await exchange(code, verifier);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600, access_token: expect.any(String), refresh_token: expect.any(String) });
    expect((await mcpCall(body.access_token)).status).toBe(200);
  });

  it("writes the client name in the audit rows", async () => {
    const { access_token } = await tokens();
    const database = crypto.randomUUID();
    await create(env, `db://${database}`);
    await mcpCall(access_token, "tools/call", { name: "rows.insert", arguments: { database, table: "counters", rows: [{ name: "a", value: 1 }] } });
    const res = await mcpCall(access_token, "tools/call", { name: "audit.list", arguments: { uri: `db://${database}` } });
    const { result } = (await res.json()) as { result: { structuredContent: { result: { detail: string }[] } } };
    expect(JSON.parse(result.structuredContent.result[0].detail)).toMatchObject({ via: "Claude" });
  });

  it.each<{ name: string; extra: (verifier: string) => Record<string, string> }>([
    { name: "a wrong verifier", extra: () => ({ code_verifier: "x".repeat(43) }) },
    { name: "another client", extra: () => ({ client_id: CLI }) },
    { name: "another redirect_uri", extra: () => ({ redirect_uri: "https://claude.example/other" }) },
    { name: "another resource", extra: () => ({ resource: "https://test/other" }) },
  ])("refuses a code with $name", async ({ extra }) => {
    const { code, verifier } = await allow();
    const { res, body } = await exchange(code, verifier, extra(verifier));
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_grant");
  });

  it("accepts a code one time only", async () => {
    const { code, verifier } = await allow();
    await exchange(code, verifier);
    const { body } = await exchange(code, verifier);
    expect(body.error).toBe("invalid_grant");
  });

  it("refuses an unknown grant type", async () => {
    const { res, body } = await token({ grant_type: "password" });
    expect(res.status).toBe(400);
    expect(body.error).toBe("unsupported_grant_type");
  });

  it("rotates the refresh token", async () => {
    const first = await tokens();
    const { res, body } = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLAUDE });
    expect(res.status).toBe(200);
    expect(body.refresh_token).not.toBe(first.refresh_token);
    expect((await mcpCall(body.access_token)).status).toBe(200);
    const next = await token({ grant_type: "refresh_token", refresh_token: body.refresh_token, client_id: CLAUDE });
    expect(next.res.status).toBe(200);
  });

  it("refuses a refresh of a user who is no longer an admin, and ends the session", async () => {
    const { code, verifier, userId } = await allow();
    const { body: first } = await exchange(code, verifier);
    await authDO().setGroups(userId, []);
    const refused = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLAUDE });
    expect(refused.res.status).toBe(400);
    expect(refused.body.error).toBe("invalid_grant");

    // The user is an admin again, but the session is gone.
    await authDO().setGroups(userId, ["admin"]);
    const again = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLAUDE });
    expect(again.body.error).toBe("invalid_grant");
  });

  it.each<{ name: string; form: (t: { refresh_token: string }) => Record<string, string> }>([
    { name: "another client", form: (t) => ({ refresh_token: t.refresh_token, client_id: CLI }) },
    { name: "a bad token", form: () => ({ refresh_token: "r1.x.0.bad", client_id: CLAUDE }) },
  ])("refuses a refresh with $name", async ({ form }) => {
    const t = await tokens();
    const { res, body } = await token({ grant_type: "refresh_token", ...form(t) });
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_grant");
  });
});

describe("the audiences", () => {
  it("refuses an access token of the browser at /mcp", async () => {
    const browser = await signAccess(env.DURABASE_AUTH_SECRET, { id: "u", email: "boss@shop.example", groups: ["admin"] }, "sid");
    const res = await mcpCall(browser);
    expect(res.status).toBe(401);
  });

  it("refuses an MCP token at the REST routes", async () => {
    const { access_token } = await tokens();
    const res = await SELF.fetch(`${ORIGIN}/db/session/rpc/whoami`, { method: "POST", headers: { authorization: `Bearer ${access_token}` } });
    expect(await res.json()).toMatchObject({ role: "anon" });
  });

  it("refuses an MCP refresh token as a browser cookie", async () => {
    const { refresh_token } = await tokens();
    const res = await SELF.fetch(`${ORIGIN}/db/session/rpc/whoami`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: `__Host-durabase-refresh=${refresh_token}` },
    });
    expect(await res.json()).toMatchObject({ role: "anon" });
  });
});
