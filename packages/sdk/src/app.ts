// The bindings of the app. serve(), mcp(), studio() and the admin catalog
// read the secret, the realm and the Auth DO only from here.
//
//   const app = appEnv(env, options);
//   const auth = app.authDO();

import type { AuthDO } from "./auth/auth";
import { MIN_SECRET } from "./auth/tokens";
import { DEFAULT_REALM, DEFAULT_SECRET } from "./names";
import { ErrorCode, type RpcError } from "./protocol";
import { BINDINGS } from "./uri";

interface AppOptions {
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
  // The error of a call that needs the secret when the Worker has none.
  missingSecret: RpcError;
  realm: string;
  // The Auth DO of the realm. It throws if the Worker has no Auth binding.
  authDO(): DurableObjectStub<AuthDO>;
  // The DO of this name in the namespace of the binding. The name is lower
  // case, as in a URI. It throws if the Worker has no such binding.
  stub<T extends Rpc.DurableObjectBranded | undefined = undefined>(
    binding: string,
    name: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions,
  ): DurableObjectStub<T>;
  // The binding of this name. It throws if the Worker has none.
  binding<T>(name: string): T;
  // The binding of this name, or undefined if the Worker has none.
  optionalBinding<T>(name: string): T | undefined;
  // The string binding of this name, or undefined if it is not a string.
  optionalString(name: string): string | undefined;
}

// The bindings of env. A secret of fewer than MIN_SECRET characters throws.
export function appEnv(env: unknown, options: AppOptions = {}): AppEnv {
  const e = env as Record<string, unknown>;
  const optionalString = (name: string) => (typeof e[name] === "string" ? (e[name] as string) : undefined);
  const optionalBinding = <T>(name: string): T | undefined => (e[name] ? (e[name] as T) : undefined);
  const binding = <T>(name: string): T => {
    const value = optionalBinding<T>(name);
    if (!value) throw new Error(`the Worker has no binding ${name}`);
    return value;
  };
  const stub = <T extends Rpc.DurableObjectBranded | undefined = undefined>(
    name: string,
    id: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions,
  ): DurableObjectStub<T> => {
    const ns = binding<DurableObjectNamespace<T>>(name);
    return ns.get(ns.idFromName(id.toLowerCase()), options);
  };

  const secretName = options.secret ?? DEFAULT_SECRET;
  const secret = optionalString(secretName);
  if (secret !== undefined && secret.length < MIN_SECRET) {
    throw new Error(`the secret ${secretName} must have ${MIN_SECRET} characters or more`);
  }
  const realm = (options.realm ?? DEFAULT_REALM).toLowerCase();
  const authBinding = options.bindings?.auth ?? BINDINGS.auth;
  return {
    secret,
    secretName,
    missingSecret: { code: ErrorCode.InternalError, message: `the Worker needs the secret ${secretName}` },
    realm,
    authDO: () => stub<AuthDO>(authBinding, realm),
    stub,
    binding,
    optionalBinding,
    optionalString,
  };
}
