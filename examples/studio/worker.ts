// A demo of the studio. Each name is one database, such as db://acme. A
// database answers calls only after create(). remove() erases it.
//
//   pnpm --dir examples/studio dev
//
// Open http://localhost:8787 for the demo, and http://localhost:8787/_durabase
// for the studio. Sign in to the studio as admin@demo.example. Local email
// does not go to a file. The code is in the table messages of the Mailbox DO
// studio@demo.example, in the folder sent.
//
// The /demo routes call the DOs as the service role. They have no sign-in,
// so do not deploy this Worker.

import { auth, create, createClient, database, files, mailbox, remove, serve, studio, type Migration } from "../../packages/sdk/src";
import page from "./page.html";

const migrations: Migration[] = [
  {
    version: 1,
    name: "init",
    statements: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL)"],
  },
];

const SENDER = "studio@demo.example";

export const Database = database({ migrations });
export const Mailbox = mailbox();
export const Auth = auth({ from: SENDER, site: "http://localhost:8787" });
export const Files = files({ buckets: { media: { public: true, maxSize: 5_000_000 }, docs: { types: ["application/pdf", "text/plain"] } } });

interface Env {
  DB: DurableObjectNamespace;
}

// The Auth DO and the mailbox of its sender, one time in each isolate.
let ready: Promise<void> | undefined;
function createAuthAndSender(env: Env): Promise<void> {
  ready ??= (async () => {
    for (const uri of ["auth://main", `mail://${SENDER}`]) {
      const out = await create(env, uri);
      if (out.error) throw new Error(out.error.message);
    }
  })().catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  return ready;
}

function notes(env: Env, name: string) {
  return createClient(env.DB, { name }).from("notes");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    await createAuthAndSender(env);
    const fromStudio = await studio(request, env, { databases: ["acme", "littleplay"], mailboxes: [SENDER] });
    if (fromStudio) return fromStudio;
    const url = new URL(request.url);
    const name = url.searchParams.get("name") ?? "";
    const uri = `db://${name}`;

    switch (`${request.method} ${url.pathname}`) {
      case "GET /":
        return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
      case "POST /demo/create":
        return Response.json(await create(env, uri, { actor: "demo@localhost" }));
      case "POST /demo/remove":
        return Response.json(await remove(env, uri));
      case "POST /demo/notes": {
        const text = (await request.text()) || "hello";
        return Response.json(await notes(env, name).insert({ text, created_at: Date.now() }).select("id"));
      }
      case "POST /demo/seed": {
        for (const name of ["acme", "littleplay"]) {
          await create(env, `db://${name}`);
          for (const text of ["Ship the studio", "Finalize the terms", "Write the README"]) {
            await notes(env, name).insert({ text: `${text} (${name})`, created_at: Date.now() });
          }
        }
        const media = createClient("files://media", { env });
        await media.upload("logos/durabase.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>', { contentType: "image/svg+xml", upsert: true });
        await media.upload("readme.txt", "hello from the demo", { contentType: "text/plain", upsert: true });
        return Response.json({ seeded: true });
      }
      case "GET /demo/notes":
        return Response.json(await notes(env, name).select("id", "text"));
    }
    return (await serve(request, env)) ?? new Response("not found", { status: 404 });
  },
};
