// Who is an admin. An admin is a user of the Auth DO in the group "admin",
// or a user with an address in the secret DURABASE_ADMINS, divided by
// commas. The studio and the MCP server use the same rule.

import type { AppEnv } from "../app";

export const ADMIN_GROUP = "admin";
const DEFAULT_ADMINS = "DURABASE_ADMINS";

interface Admin {
  email: string;
  listed: boolean;
  inGroup: boolean;
}

// The admin of a signed-in user, or undefined if the user is not an admin.
export function adminOf(app: AppEnv, user: { email: string; groups: readonly string[] }, binding = DEFAULT_ADMINS): Admin | undefined {
  const email = user.email.toLowerCase();
  const listed = (app.optionalString(binding) ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(email);
  const inGroup = user.groups.includes(ADMIN_GROUP);
  if (!listed && !inGroup) return undefined;
  return { email, listed, inGroup };
}
