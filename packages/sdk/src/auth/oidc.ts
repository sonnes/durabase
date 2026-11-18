// The OIDC ID token of the Auth DO. A client that asks for the scopes
// "openid email", such as a LittleWork daemon, gets an ID token that proves
// the email of the user. The OAuth server of oauth.ts serves the flow.
//
//   GET /.well-known/openid-configuration   the metadata, with the OIDC fields
//   GET /.well-known/jwks.json              the public key
//
// The Worker signs the ID token with ES256. The key is a private JWK of the
// curve P-256 in the Worker secret OIDC_SIGNING_KEY. Make one with:
//
//   node -e 'crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign"]).then(k=>crypto.subtle.exportKey("jwk",k.privateKey)).then(j=>console.log(JSON.stringify(j)))'
//
// To change the key, set a new secret. Each ID token lasts 5 minutes, and a
// client reads it one time, so no old key needs to stay.

import type { User } from "./functions";
import { base64url } from "./tokens";

export const DEFAULT_OIDC_KEY = "OIDC_SIGNING_KEY";
export const ID_TOKEN_SECONDS = 5 * 60;

export const OIDC_METADATA = {
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["ES256"],
  claims_supported: ["iss", "sub", "aud", "iat", "exp", "nonce", "email", "email_verified"],
};

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  // The public JWK, for the JWKS.
  publicJwk: JsonWebKey & { kid: string; use: "sig"; alg: "ES256" };
}

const encoder = new TextEncoder();
const keys = new Map<string, Promise<SigningKey>>();

// The signing key of a secret value. The key of each value is made one time
// in each isolate. The errors name the binding of the secret.
export function signingKey(value: string, binding: string): Promise<SigningKey> {
  let k = keys.get(value);
  if (!k) {
    k = importKey(value, binding);
    keys.set(value, k);
    k.catch(() => keys.delete(value));
  }
  return k;
}

async function importKey(value: string, binding: string): Promise<SigningKey> {
  let jwk: JsonWebKey & { kid?: string };
  try {
    jwk = JSON.parse(value) as JsonWebKey & { kid?: string };
  } catch {
    throw new Error(`the secret ${binding} must be a JWK in JSON`);
  }
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d || !jwk.x || !jwk.y) {
    throw new Error(`the secret ${binding} must be a private JWK of the curve P-256`);
  }
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  // The kid is the JWK thumbprint (RFC 7638), if the JWK has no kid.
  const thumbprint = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  const kid = jwk.kid ?? base64url(await crypto.subtle.digest("SHA-256", encoder.encode(thumbprint)));
  return {
    kid,
    privateKey,
    publicJwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, kid, use: "sig", alg: "ES256" },
  };
}

export interface IdTokenClaims {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  nonce?: string;
  email: string;
  email_verified: true;
}

// An ID token for the client, with the email of the user.
export async function signIdToken(
  key: SigningKey,
  claims: { issuer: string; user: User; clientId: string; nonce: string | null },
  now = Date.now(),
): Promise<string> {
  const iat = Math.floor(now / 1000);
  const body: IdTokenClaims = {
    iss: claims.issuer,
    sub: claims.user.id,
    aud: claims.clientId,
    iat,
    exp: iat + ID_TOKEN_SECONDS,
    ...(claims.nonce === null ? {} : { nonce: claims.nonce }),
    email: claims.user.email,
    email_verified: true,
  };
  const header = { alg: "ES256", typ: "JWT", kid: key.kid };
  const input = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(body)))}`;
  // WebCrypto gives the signature as r and s, which is the form of a JWS.
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, encoder.encode(input));
  return `${input}.${base64url(signature)}`;
}
