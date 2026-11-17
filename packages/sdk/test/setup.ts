// Creates the namespaces with fixed names, which the tests call over HTTP or
// through the Auth DO, before each test.

import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";
import { created } from "./create";

beforeEach(async () => {
  for (const name of ["http", "session", "client-test"]) await created(env.DB, "drb", name);
  await created(env.AUTH, "auth", "main");
  await created(env.MAILBOX, "mail", "orders@shop.example");
});
