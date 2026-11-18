// The helpers that more than one test file uses. The test Worker serves
// https://test, and the Auth DO sends the sign-in email from the mailbox
// orders@shop.example.

import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createClient, type Mailbox } from "../src";
import { base64url, pkceChallenge } from "../src/auth/tokens";

const ORIGIN = "https://test";

// The link and the code of the last sign-in email to this address.
export async function lastEmail(email: string): Promise<{ link: string; code: string }> {
  const mail = createClient<Mailbox>("mail://orders@shop.example", { env });
  const { data } = await mail
    .from("messages")
    .select("text")
    .eq("folder", "outbox")
    .like("to_addresses", `%${email}%`)
    .order("created_at", { ascending: false })
    .limit(1);
  const text = data?.[0]?.text ?? "";
  return {
    link: /Sign in: (\S+)/.exec(text)?.[1] ?? "",
    code: /Or type this code: (\d{6})/.exec(text)?.[1] ?? "",
  };
}

// The code of the last sign-in email to this address.
export async function lastCode(email: string): Promise<string> {
  return (await lastEmail(email)).code;
}

// The cookies of a response, as one Cookie header.
export function cookieHeader(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

// Signs in a fresh user in the browser with a code, and gives the cookies.
// The user row gets the groups.
export async function browserUser(groups: string[] = []): Promise<{ id: string; email: string; cookie: string }> {
  const email = `${crypto.randomUUID().slice(0, 8)}@example.com`;
  const json = { origin: ORIGIN, "content-type": "application/json" };
  await SELF.fetch(`${ORIGIN}/auth/main/otp`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ email }),
  });
  const code = await lastCode(email);
  const res = await SELF.fetch(`${ORIGIN}/auth/main/verify`, {
    method: "POST",
    headers: json,
    body: JSON.stringify({ email, code }),
  });
  const { user } = (await res.json()) as { user: { id: string } };
  if (groups.length > 0) {
    await env.AUTH.get(env.AUTH.idFromName("main")).setGroups(user.id, groups);
  }
  return { id: user.id, email, cookie: cookieHeader(res) };
}

export function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// A random PKCE verifier and its S256 challenge.
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: await pkceChallenge(verifier) };
}
