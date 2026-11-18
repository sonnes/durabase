// Who is an admin. An admin is a user of the Auth DO in the group "admin",
// or a user with an address in the secret DURABASE_ADMINS, divided by
// commas. The studio and the MCP server use the same rule.

import type { Auth } from "../caller";

export const ADMIN_GROUP = "admin";
export const DEFAULT_ADMINS = "DURABASE_ADMINS";

export interface Admin {
  email: string;
  // The address is in DURABASE_ADMINS.
  listed: boolean;
  // The user is in the group admin.
  inGroup: boolean;
}

// The admin of auth, or undefined if the caller is not an admin.
export function adminOf(env: Record<string, unknown>, auth: Auth, binding = DEFAULT_ADMINS): Admin | undefined {
  if (auth.role !== "authenticated") return undefined;
  const email = auth.email.toLowerCase();
  const listed = String(env[binding] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(email);
  const inGroup = auth.groups.includes(ADMIN_GROUP);
  if (!listed && !inGroup) return undefined;
  return { email, listed, inGroup };
}
