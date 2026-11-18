// The REST routes of /auth/<realm>, and the HTTP method of each route. The
// server, AuthClient and the studio page read this table. The browser imports
// this module, so it imports nothing.
//
// GET /auth/<realm>/callback is the link of the sign-in email. It is not in
// this table, because no client calls it.

export const AUTH_ROUTES = {
  otp: "POST",
  verify: "POST",
  user: "GET",
  logout: "POST",
} as const satisfies Record<string, "GET" | "POST">;

export type AuthRoute = keyof typeof AUTH_ROUTES;

export function isAuthRoute(name: string): name is AuthRoute {
  return Object.hasOwn(AUTH_ROUTES, name);
}

// The route of the link of the sign-in email.
export const CALLBACK = "callback";

// callbackPath("main") is "/auth/main/callback".
export function callbackPath(realm: string): string {
  return `/auth/${encodeURIComponent(realm)}/${CALLBACK}`;
}

// authPath("main", "otp") is "/auth/main/otp".
export function authPath(realm: string, route: AuthRoute): string {
  return `/auth/${encodeURIComponent(realm)}/${route}`;
}
