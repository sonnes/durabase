import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createClient, type Mailbox } from "../src";

// The OIDC ID token of the Auth DO, for a LittleWork daemon. The daemon is a
// public client with a client document (test/worker.ts). The Worker signs
// the ID token with the ES256 key of OIDC_SIGNING_KEY (test/wrangler.jsonc).

const ORIGIN = "https://test";
const DAEMON = "https://lw-test1.example/.well-known/oauth-client";
const CALLBACK = "https://lw-test1.example/api/auth/oidc/callback";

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

// A user who is not an admin, signed in in the browser.
async function browserUser(): Promise<{ id: string; email: string; cookie: string }> {
  const email = `${crypto.randomUUID().slice(0, 8)}@example.com`;
  const json = { origin: ORIGIN, "content-type": "application/json" };
  await SELF.fetch(`${ORIGIN}/auth/main/otp`, { method: "POST", headers: json, body: JSON.stringify({ email }) });
  const code = await lastCode(email);
  const res = await SELF.fetch(`${ORIGIN}/auth/main/verify`, { method: "POST", headers: json, body: JSON.stringify({ email, code }) });
  const { user } = (await res.json()) as { user: { id: string } };
  return { id: user.id, email, cookie: cookieHeader(res) };
}

function base64url(bytes: ArrayBuffer): string {
  let s = "";
  for (const c of new Uint8Array(bytes)) s += String.fromCharCode(c);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

function authorizeUrl(params: Record<string, string>): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: DAEMON,
    redirect_uri: CALLBACK,
    code_challenge_method: "S256",
    scope: "openid email",
    nonce: "n-1",
    state: "st-1",
    ...params,
  });
  return `${ORIGIN}/oauth/authorize?${query}`;
}

async function allow(cookie: string, challenge: string) {
  const res = await SELF.fetch(authorizeUrl({ code_challenge: challenge }), {
    method: "POST",
    redirect: "manual",
    headers: { origin: ORIGIN, cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ action: "allow" }),
  });
  expect(res.status).toBe(303);
  return new URL(res.headers.get("location")!).searchParams.get("code")!;
}

async function exchange(code: string, verifier: string) {
  const res = await SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: DAEMON, redirect_uri: CALLBACK }),
  });
  return { res, body: (await res.json()) as Record<string, any> };
}

// The claims of an ID token, after a check of its signature with the JWKS.
async function verifyIdToken(token: string): Promise<Record<string, unknown>> {
  const [header, payload, signature] = token.split(".");
  const { kid, alg } = JSON.parse(new TextDecoder().decode(fromBase64url(header))) as { kid: string; alg: string };
  expect(alg).toBe("ES256");
  const { keys } = (await (await SELF.fetch(`${ORIGIN}/.well-known/jwks.json`)).json()) as { keys: (JsonWebKey & { kid: string })[] };
  const jwk = keys.find((k) => k.kid === kid)!;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromBase64url(signature), new TextEncoder().encode(`${header}.${payload}`));
  expect(ok).toBe(true);
  return JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as Record<string, unknown>;
}

describe("OIDC discovery", () => {
  it("describes the provider", async () => {
    const res = await SELF.fetch(`${ORIGIN}/.well-known/openid-configuration`);
    expect(await res.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      jwks_uri: `${ORIGIN}/.well-known/jwks.json`,
      scopes_supported: ["offline_access", "openid", "email"],
      id_token_signing_alg_values_supported: ["ES256"],
      subject_types_supported: ["public"],
    });
  });

  it("gives the public key, with no private part", async () => {
    const res = await SELF.fetch(`${ORIGIN}/.well-known/jwks.json`);
    expect(res.headers.get("cache-control")).toBe("max-age=600");
    const { keys } = (await res.json()) as { keys: Record<string, string>[] };
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kty: "EC", crv: "P-256", use: "sig", alg: "ES256", kid: expect.any(String) });
    expect(keys[0].d).toBeUndefined();
  });
});

describe("the sign-in of a daemon", () => {
  it("asks each user of the realm for the email, with no admin check", async () => {
    const { email, cookie } = await browserUser();
    const { challenge } = await pkce();
    const res = await SELF.fetch(authorizeUrl({ code_challenge: challenge }), { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("LittleWork lw-test1 wants to know your email");
    expect(html).toContain(email);
    expect(html).not.toContain("admin access");
    expect(html).toContain('value="allow"');
  });

  it("gives an ID token with the email and the nonce, and no refresh token", async () => {
    const { id, email, cookie } = await browserUser();
    const { verifier, challenge } = await pkce();
    const code = await allow(cookie, challenge);
    const { res, body } = await exchange(code, verifier);
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 300, access_token: expect.any(String), id_token: expect.any(String) });
    expect(body.refresh_token).toBeUndefined();
    const claims = await verifyIdToken(body.id_token);
    expect(claims).toMatchObject({ iss: ORIGIN, sub: id, aud: DAEMON, email, email_verified: true, nonce: "n-1" });
    expect((claims.exp as number) - (claims.iat as number)).toBe(300);

    const mcp = await SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { authorization: `Bearer ${body.access_token}` }, body: "{}" });
    expect(mcp.status).toBe(401);
  });

  it("shows no page on the second sign-in to the same daemon", async () => {
    const { cookie } = await browserUser();
    const first = await pkce();
    await allow(cookie, first.challenge);
    const { challenge } = await pkce();
    const res = await SELF.fetch(authorizeUrl({ code_challenge: challenge }), { headers: { cookie }, redirect: "manual" });
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe(CALLBACK);
    expect(to.searchParams.get("code")).toBeTruthy();
  });

  it("refuses the scope openid with a resource", async () => {
    const { challenge } = await pkce();
    const res = await SELF.fetch(authorizeUrl({ code_challenge: challenge, resource: `${ORIGIN}/mcp` }), { redirect: "manual" });
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
  });
});
