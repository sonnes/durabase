// The test Worker: the Database DO with the test schema and functions, the
// Mailbox DO, the Auth DO, the Files DO, the studio, the MCP server, and the
// durabase routes of serve().

import { auth, database, files, mailbox, mcp, serve, studio } from "../src";
import { migrations, policies } from "./durabase.gen";
import * as functions from "./functions";

export const Database = database({ migrations, functions, policies });
export const Mailbox = mailbox();
export const Auth = auth({ from: "orders@shop.example", site: "https://shop.example" });
export const Files = files({
  buckets: {
    media: { public: true, maxSize: 1000, types: ["image/*", "text/plain"] },
    printables: { maxSize: 10_000, types: ["application/pdf"] },
  },
  policies,
});

// The client documents of the OAuth tests (oauth.test.ts). Each other URL
// has no document.
const CLIENTS: Record<string, object> = {
  "https://claude.example/client.json": {
    client_id: "https://claude.example/client.json",
    client_name: "Claude",
    redirect_uris: ["https://claude.example/callback"],
  },
  "https://cli.example/client.json": {
    client_id: "https://cli.example/client.json",
    client_name: "A CLI",
    redirect_uris: ["http://localhost/callback"],
  },
  "https://lw-test1.example/.well-known/oauth-client": {
    client_id: "https://lw-test1.example/.well-known/oauth-client",
    client_name: "LittleWork lw-test1",
    redirect_uris: ["https://lw-test1.example/api/auth/oidc/callback"],
    token_endpoint_auth_method: "none",
  },
  "https://bad.example/client.json": {
    client_id: "https://other.example/client.json",
    client_name: "Bad",
    redirect_uris: ["https://bad.example/callback"],
  },
};

async function clientFetch(input: RequestInfo | URL): Promise<Response> {
  const doc = CLIENTS[String(input instanceof Request ? input.url : input)];
  return doc ? Response.json(doc, { headers: { "cache-control": "max-age=60" } }) : new Response("not found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Cloudflare.Env) {
    const admin = { databases: ["http", "session"], mailboxes: ["orders@shop.example"] };
    return (
      (await studio(request, env, admin)) ?? (await mcp(request, env, { ...admin, fetch: clientFetch })) ?? (await serve(request, env)) ?? new Response("not found", { status: 404 })
    );
  },
} satisfies ExportedHandler<Cloudflare.Env>;
