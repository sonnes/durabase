// Before each test, creates the databases, the realm and the mailbox that
// have fixed names. The tests call them over HTTP or through the Auth DO.

import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";
import { created } from "./create";

beforeEach(async () => {
  for (const name of ["http", "session", "client-test"]) await created(env.DB, "db", name);
  await created(env.AUTH, "auth", "main");
  await created(env.MAILBOX, "mail", "orders@shop.example");
});
