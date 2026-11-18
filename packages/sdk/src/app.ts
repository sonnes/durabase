// The bindings of the app. serve(), mcp(), studio() and the admin catalog
// read the secret, the realm and the Auth DO only from here.
//
//   const app = appEnv(env, options);
//   const auth = app.authDO();

import type { AuthDO } from "./auth/auth";
import { MIN_SECRET } from "./auth/tokens";
import { DEFAULT_REALM, DEFAULT_SECRET } from "./names";
import { BINDINGS } from "./uri";

export interface AppOptions {
  // The binding of the secret. The default is DURABASE_AUTH_SECRET.
  secret?: string;
  // The realm of the sessions: the name of the Auth DO. The default is "main".
  realm?: string;
  // The names of the bindings. The default of auth is AUTH.
  bindings?: { auth?: string };
}

export interface AppEnv {
  // The secret that signs the tokens and the links, or undefined if the
  // Worker has none.
  secret: string | undefined;
  // The binding of the secret, for the error messages.
  secretName: string;
  realm: string;
  // The Auth DO of the realm. It throws if the Worker has no Auth binding.
  authDO(): DurableObjectStub<AuthDO>;
  // The binding of this name. It throws if the Worker has none.
  binding<T>(name: string): T;
  // The string binding of this name, or undefined if it is not a string.
  optionalString(name: string): string | undefined;
}

// The bindings of env. A secret of fewer than MIN_SECRET characters throws.
export function appEnv(env: unknown, options: AppOptions = {}): AppEnv {
  const e = env as Record<string, unknown>;
  const optionalString = (name: string) => (typeof e[name] === "string" ? (e[name] as string) : undefined);
  const binding = <T>(name: string): T => {
    const value = e[name];
    if (!value) throw new Error(`the Worker has no binding ${name}`);
    return value as T;
  };

  const secretName = options.secret ?? DEFAULT_SECRET;
  const secret = optionalString(secretName);
  if (secret !== undefined && secret.length < MIN_SECRET) {
    throw new Error(`the secret ${secretName} must have ${MIN_SECRET} characters or more`);
  }
  const realm = options.realm ?? DEFAULT_REALM;
  const authBinding = options.bindings?.auth ?? BINDINGS.auth;
  const authDO = () => {
    const ns = binding<DurableObjectNamespace<AuthDO>>(authBinding);
    return ns.get(ns.idFromName(realm));
  };
  return {
    secret,
    secretName,
    realm,
    authDO,
    binding,
    optionalString,
  };
}
