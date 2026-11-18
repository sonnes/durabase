// The email-code sign-in of a browser. The auth routes of serve() and the
// consent page of oauth() call these functions.

import { ErrorCode, type RpcError } from "../protocol";
import type { AuthDO } from "./auth";
import type { User } from "./functions";
import { clearSignInCookie, isLocalOrigin, readNonce, sessionCookies, signInCookie } from "./session";
import { randomToken } from "./tokens";

const VERIFY_ERRORS = {
  invalid: "the code or the link is not valid",
  expired: "the code or the link expired. Ask for a new email.",
  tries: "too many wrong codes. Ask for a new email.",
  locked: "too many wrong codes. Use the link of the email, or try again in 24 hours.",
} as const;

// Sends the sign-in email. next must be a path of this site.
export async function sendCode(
  request: Request,
  auth: DurableObjectStub<AuthDO>,
  email: string,
  next: string | undefined,
): Promise<{ error?: RpcError; cookies: string[] }> {
  const origin = new URL(request.url).origin;
  const isPlainRemote = origin.startsWith("http:") && !isLocalOrigin(origin);
  if (isPlainRemote) {
    const message = "the session cookies need https. For wrangler dev, add --local-protocol https, or open localhost.";
    return { error: { code: ErrorCode.InvalidRequest, message }, cookies: [] };
  }
  // A browser that asks for a second email keeps its nonce, so the link of
  // each email works.
  const nonce = readNonce(request) ?? randomToken();
  // Workers RPC types drop the unknown data of an error, so the type comes back here.
  const r = (await auth.signIn(email, origin, next, nonce)) as { error?: RpcError };
  if (r.error) return { error: signInError(r.error), cookies: [] };
  return { cookies: [signInCookie(nonce)] };
}

// Signs in with the code of the email. A sign-in removes the nonce cookie of
// the browser, as the link of the email does.
export async function verifyCode(
  secret: string,
  auth: DurableObjectStub<AuthDO>,
  email: string,
  code: string,
): Promise<{ user: User; cookies: string[] } | { error: RpcError }> {
  const r = await auth.verifyCode(email, code);
  if (!r.ok) return { error: { code: ErrorCode.Forbidden, message: VERIFY_ERRORS[r.reason], data: { reason: r.reason } } };
  return { user: r.user, cookies: await signedInCookies(secret, r) };
}

// The cookies of a new session. They also remove the nonce cookie of the
// browser.
export async function signedInCookies(secret: string, verified: { user: User; sid: string; counter: number }): Promise<string[]> {
  return [...(await sessionCookies(secret, verified.user, verified.sid, verified.counter)), clearSignInCookie()];
}

// The Auth DO refuses an address or a rate with these codes. Each other
// error is internal: its message goes to the log of the Worker.
function signInError(error: RpcError): RpcError {
  if (error.code === ErrorCode.Forbidden || error.code === ErrorCode.InvalidParams) return error;
  console.error(`durabase: the sign-in failed with error ${error.code}:`, error.message);
  return { code: ErrorCode.InternalError, message: "the sign-in email was not sent" };
}
