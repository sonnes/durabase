# durabase

[![npm](https://img.shields.io/npm/v/@durabaseio/sdk)](https://www.npmjs.com/package/@durabaseio/sdk)
[![license](https://img.shields.io/github/license/sonnes/durabase)](LICENSE)

A typed database, mailbox, auth and file store for Cloudflare Workers, built from your SQL schema. Like Supabase, but on Cloudflare.

You write SQL schema files, plain functions and policies. durabase writes the migrations and the TypeScript types, and it owns the Durable Objects. Your Worker exports each class in one line, and a client in the style of supabase-js reads and writes rows over REST routes in the style of PostgREST. A customer signs in with a link or a code from one email, and the policies decide which rows and files each caller can read and write. An admin agent, such as Claude, manages the whole app over MCP.

> **Status:** 0.0.4. The API can change in each release before 1.0.

## What You Get

| Part | What it does |
|---|---|
| `database()` | A Durable Object with SQLite. It applies your migrations on the first call after a deploy, and answers the calls for rows and functions. |
| `durabase init` | Writes a new project: a schema, a function, the policies, the Worker and the bindings in `wrangler.jsonc`. |
| `durabase db diff` | Compares your schema files with your migrations, and writes the next migration and the types. |
| `durabase gen` | Writes the row types, the function types, the migrations and the policies into one TypeScript file. |
| `createClient()` | `from().select().eq()`, `insert()`, `update()`, `delete()`, `rpc()` and `batch()`, typed from your schema. |
| `fn()` | A function that runs in the Durable Object, in one SQLite transaction. |
| `mailbox()` | A Durable Object for one email address: the inbox, the outbox and sent. It sends with Cloudflare Email Service and receives with Email Routing. |
| `auth()` | A Durable Object that keeps the users, the sign-in codes and the sessions. |
| `files()` | A Durable Object with one row for each file. R2 keeps the bytes. |
| `create()`, `remove()` | Make a database, a realm or a mailbox before its first call, and erase it. |
| `serve()` | The REST routes of the databases, sign-in and the files. |
| `studio()` | An admin UI for the rows, the users, the mail, the files and the audit log. |
| `mcp()` | The admin API as an MCP server at `/mcp`, with an OAuth 2.1 server for the MCP client. |
| `policies.yaml` | The rules that decide what a caller over HTTP can read and write. |

## Install

```bash
pnpm add @durabaseio/sdk
```

The package includes the `durabase` CLI. npm installs the binary for your platform as an optional dependency.

| Package | Contents |
|---|---|
| [`@durabaseio/sdk`](https://www.npmjs.com/package/@durabaseio/sdk) | The client, `database()`, `mailbox()`, `auth()`, `files()`, `serve()`, `studio()`, `mcp()`, `create()`, `fn()`, `limitRequest()`, `receiveEmail()`, `signValue()`, and the `durabase` command |
| `@durabaseio/cli-darwin-arm64`, `-darwin-x64`, `-linux-arm64`, `-linux-x64`, `-win32-x64` | The CLI binary for one platform. Do not install these packages yourself. |

The SDK runs in Cloudflare Workers. The Durable Objects need SQLite storage: declare each class in `new_sqlite_classes`.

## Quick Start

### 1. Start a Project

In the folder of a Worker project, run:

```bash
npx durabase init
npx wrangler types
npx wrangler dev
```

`durabase init` writes these files. It keeps each file that exists.

| File | Contents |
|---|---|
| `durabase/schema/notes.sql` | The table `notes` |
| `durabase/functions/index.ts` | The public function `add_note` |
| `durabase/policies.yaml` | A user reads only their own notes |
| `durabase/migrations/0001_init.sql`, `durabase/durabase.gen.ts` | The first migration and the types |
| `src/index.ts` | The Durable Objects, `serve()` and `studio()` |
| `.dev.vars` | A random `DURABASE_AUTH_SECRET` for `wrangler dev` |

`init` adds each binding that is missing to `wrangler.jsonc`, and keeps the comments of the file. If the project has no `wrangler.jsonc`, `init` writes one. `init` does not read `wrangler.toml`.

`-parts` selects the parts, such as `-parts db,files`. The default is `db,auth,mail,files`. `auth` also selects `mail`, because a Mailbox sends the sign-in email. `-from` sets the address of that Mailbox.

Then `init` prints the commands that make the R2 buckets and the secrets for a deploy. The steps below show each file of the project.

### 2. Write the Schema

Put the desired state of your database in `durabase/schema/*.sql`. Edit these files, not the migrations.

```sql
-- durabase/schema/orders.sql
create table orders (
  id text primary key,
  state text not null check (state in ('pending', 'paid', 'shipped')),
  amount integer not null,
  customer_email text not null,
  created_at integer not null
);

create table order_items (
  order_id text not null references orders (id),
  product_id text not null,
  quantity integer not null,
  primary key (order_id, product_id)
);
```

### 3. Write the Migration and the Types

```bash
npx durabase db diff -f add_orders
```

This command writes `durabase/migrations/0002_add_orders.sql`. Then it writes `durabase/durabase.gen.ts`, with the type of each row, the functions, the policies and the list of migrations. A `CHECK (state IN (...))` becomes a union type: `"pending" | "paid" | "shipped"`.

- `db diff` writes the types only if `durabase/durabase.gen.ts` exists. In a project without `init`, run `npx durabase gen` one time first.
- After a change to a function or to `policies.yaml`, run `npx durabase gen`.
- `gen` and `db diff` refuse a table with the name `rpc` or `batch`, in upper or lower case, because the REST routes use these names.
- `gen` finds `durabase/functions/index.ts` by itself. For another folder, add `-functions <dir>`. For another output file, add `-out <file>`, and run `gen` after each `db diff`.

### 4. Write Functions

A function gets `tx`, which reads and writes rows with no `await`. If the function throws, SQLite rolls back all its writes.

```ts
// durabase/functions/index.ts
import { createFn } from "@durabaseio/sdk";
import type { Tables } from "../durabase.gen";

const fn = createFn<Tables>();

export const pay_order = fn((tx, a: { id: string }) => {
  const changed = tx.from("orders").update({ state: "paid" }).eq("id", a.id).eq("state", "pending").run();
  if (changed === 0) throw new Error(`order ${a.id} is not pending`);
});
```

A function cannot be `async`, because it runs inside `transactionSync`.

A function made with `fn()` answers only code with a binding to the Durable Object. To let callers over HTTP call a function, make it with `fn.public()`. `tx` skips the policies, so a public function must check `tx.auth` itself:

```ts
import { DurabaseError, ErrorCode } from "@durabaseio/sdk";

export const my_orders = fn.public((tx) => {
  if (tx.auth.role !== "authenticated") throw new DurabaseError(ErrorCode.Forbidden, "sign in first");
  return tx.from("orders").select("id", "state").eq("customer_email", tx.auth.email).all();
});
```

A `DurabaseError` keeps its code, here `-32005`. Each other error gives `-32003`.

Give a zod schema as the first argument. Then the Durable Object checks the arguments before the function runs. The type of the arguments comes from the schema. The handler gets the parsed value, with the defaults:

```ts
import { z } from "zod";

export const add_counter = fn.public(
  z.object({ name: z.string().min(1), by: z.number().int().default(1) }),
  (tx, a) => {
    tx.sql("UPDATE counters SET value = value + ? WHERE name = ?", a.by, a.name);
  },
);
```

Arguments that do not match the schema give the error `-32602`, with each problem in the message, such as `by: Invalid input: expected number, received string`. MCP shows the schema to the agent as JSON Schema.

### 5. Export the Durable Object

```ts
// src/index.ts
import { database } from "@durabaseio/sdk";
import { migrations } from "../durabase/durabase.gen";
import * as functions from "../durabase/functions";

export const Database = database({ migrations, functions });
```

```jsonc
// wrangler.jsonc
{
  "durable_objects": { "bindings": [{ "name": "DB", "class_name": "Database" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Database"] }]
}
```

### 6. Use the Client

```ts
import { create, createClient } from "@durabaseio/sdk";
import type { Database } from "../durabase/durabase.gen";

await create(env, "db://shop"); // one time, before the first call

const db = createClient<Database>("db://shop", { env });

const { data, error } = await db
  .from("orders")
  .select("id", "state", { order_items: ["product_id", "quantity"] })
  .eq("state", "paid")
  .order("created_at", { ascending: false })
  .limit(20);

await db.rpc("pay_order", { id: "o_1" });
```

`select()` takes one argument for each column. An object embeds the rows of a table that has a foreign key to this table, or that this table points to. A wrong column name fails to compile.

`batch()` sends several calls in one request, and the Durable Object runs them in one transaction. If one call fails, no call changes a row:

```ts
const [order, items] = await db.batch([
  db.from("orders").insert({ id: "o_2", state: "pending", amount: 900, customer_email: "asha@example.com", created_at: Date.now() }),
  db.from("order_items").insert([{ order_id: "o_2", product_id: "bricks", quantity: 3 }]),
]);
```

The first argument of the client is a URI. The scheme names the Durable Object, and the name after `//` is the name of the object: `db://shop` is the Database DO with the name `shop`.

| Target | Use |
|---|---|
| `createClient("db://shop", { env })` | In a Worker. The call goes over Workers RPC to the binding `DB`. The caller is the service role, and the policies do not apply. |
| `createClient("db://shop")` | In a browser. The call goes to the REST routes of `/db/shop` on the site, with the session cookie. The policies apply. |
| `createClient(env.DB, { name })` | In a Worker, with the name of a database. The default name is `db`. |
| `createClient({ fetcher, url })` | Through a service binding. |

The scheme `mail` uses the binding `MAILBOX`, and `files` uses `FILES` and `FILES_BUCKET`. `createClient("db://shop", { env, binding })` changes the binding. A `mail://` client needs `env`, because `serve()` has no route for a mailbox.

## Create a Database

A database, a realm and a mailbox answer calls only after `create()`. A call to a name that nobody created gets the error `-32007`, or a 404 over HTTP. This call writes nothing, so a request cannot make a Durable Object.

```ts
import { create, remove } from "@durabaseio/sdk";

await create(env, "db://shop");                 // { created: true }
await create(env, "db://shop");                 // { created: false }, and the rows stay
await create(env, "auth://main");               // the realm of serve() and studio()
await create(env, "mail://orders@example.com"); // the sender of the sign-in email

await remove(env, "db://shop");                 // { removed: true }
```

- `create()` writes a flag into the storage of the Durable Object, and then applies the migrations. If the flag exists, `create()` changes nothing.
- `remove()` erases all data and the audit log. Then the name gets `-32007` until `create()` makes it again.
- `remove()` of a mailbox does not erase its files in the R2 bucket `MAILBOX_FILES`.
- Each call returns its error as a value, such as `{ error: { code: -32602, message } }`.
- A bucket needs no `create()`. The `buckets` of `files()` make it.
- `create(env, uri, { actor })` writes the email of an admin into the audit row. The option `bindings` changes the bindings `DB`, `AUTH` and `MAILBOX`.

To create the fixed names of an app, give them to `serve()` and `studio()` in the option `create`. On the first request of each isolate, each function calls `create()` for each name in the list. If a create fails, each request fails until a create succeeds.

```ts
const options = { create: ["db://shop", "auth://main", "mail://orders@example.com"] };
return (await studio(request, env, options)) ?? (await serve(request, env, options));
```

CAUTION: `create()` erases the data of a Durable Object that has no flag. A Durable Object from 0.0.4 or earlier has no flag. Export its rows before you upgrade.

## Serve the Routes over HTTP

`serve()` answers each durabase route, and returns `undefined` for each other path:

```ts
import { auth, files, serve } from "@durabaseio/sdk";

export const Auth = auth({ from: "orders@example.com" });

export default {
  async fetch(request: Request, env: Env) {
    return (await serve(request, env)) ?? new Response("not found", { status: 404 });
  },
};
```

| Route | URI | Does |
|---|---|---|
| `GET`, `POST`, `PATCH`, `DELETE /db/<name>/<table>` | `db://<name>/<table>` | Select, insert, update and delete rows |
| `POST /db/<name>/rpc/<function>` | `db://<name>` | Call a public function |
| `POST /db/<name>/batch` | `db://<name>` | Several calls in one transaction |
| `POST /auth/main/otp` | `auth://main` | Send the sign-in email |
| `POST /auth/main/verify` | `auth://main` | Sign in with the code |
| `GET /auth/main/user` | `auth://main` | The current user, or `null` |
| `POST /auth/main/logout` | `auth://main` | Sign out |
| `GET /auth/main/callback` | | The link of the sign-in email |
| `GET /files/<bucket>?prefix=` | `files://<bucket>` | List the files |
| `GET`, `PUT`, `DELETE /files/<bucket>/<name>` | `files://<bucket>/<name>` | Download, upload and remove a file |

A call over HTTP is `anon`, or `authenticated` after sign-in. Only the policies and the public functions are open to these callers. A table with no policy gives no rows to a select, and refuses each write.

`serve()` takes these options:

| Option | Default | Use |
|---|---|---|
| `maxBody` | `1000000` | The largest JSON body, in bytes. A larger body gets a 413. An upload has the `maxSize` of its bucket. |
| `bindings` | `DB`, `AUTH`, `FILES`, `FILES_BUCKET`, `DURABASE_LIMIT` | The names of the bindings: `db`, `auth`, `files`, `filesBucket` and `limit`. |
| `realm` | `main` | The name of the Auth DO. durabase changes it to lower case. |
| `secret` | `DURABASE_AUTH_SECRET` | The binding of the secret. |
| `locationHint` | | Where Cloudflare creates a Database DO, on the first call. |
| `create` | `[]` | The databases, realms and mailboxes to create on the first request of each isolate. |

`/db/<name>` serves each database that `create()` made. Each other name gets a 404. A batch has 100 calls at most.

### REST Routes

The routes of `/db` follow the style of PostgREST. The client builds these requests for you. Use them directly from another language, or with `curl`:

```bash
curl 'https://example.com/db/shop/orders?select=id,state,order_items(product_id,quantity)&state=eq.paid&order=created_at.desc&limit=20'
curl -X PATCH 'https://example.com/db/shop/orders?id=eq.o_1' -H 'Prefer: return=representation' -d '{"state":"shipped"}'
curl -X POST 'https://example.com/db/shop/rpc/my_orders' -d '{}'
```

| Part | Syntax |
|---|---|
| A filter | `<column>=<op>.<value>`. The operators are `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `in` and `is`. |
| `like` | `*` is the wildcard: `name=like.Ra*`. |
| `in` | `id=in.(o_1,o_2)`. A value with a comma goes in double quotes. |
| `is` | `is.null`, `is.true` or `is.false`. |
| `select` | `select=id,state,order_items(product_id)`. An embed has one level. |
| `order` | `order=created_at.desc,id`. The default direction is `asc`. |
| `limit`, `offset` | Numbers. |
| `Prefer` | `return=representation` gives the changed rows. `resolution=ignore-duplicates` skips an inserted row that breaks a key. |
| A batch | The body is a list of calls, `[{ "method": "insert", "params": { ... } }]`. |

- A filter value stays text. SQLite converts it to the type of the column, so `amount=gte.100` compares numbers.
- A filter on a column with the name `select`, `order`, `limit` or `offset` has no REST form, because these names are query keys. For this filter, the client over HTTP throws a `TypeError`. The promise rejects, and gives no `{ data, error }`.
- The client over HTTP also throws a `TypeError` for `neq(column, null)`. For "not null", use a function.
- A `HEAD` takes the same query as a `GET`. A write refuses `order`, `limit` and `offset` with a 400.
- A select gives the rows with the header `Content-Range: 0-19/*`. A write gives `Content-Range: */<count>`.
- An insert answers 201, also with `return=representation`. An update or a delete with `return=representation` answers 200 with the rows. Each other write answers 204.
- A failed batch gives the error with the field `failed`, the index of the call that failed.
- An update and a delete need a filter.

An error has an HTTP status and a JSON body with the code of the Durable Object:

```json
{ "code": -32005, "message": "no access to insert db://shop/orders" }
```

| Status | Codes |
|---|---|
| 400 | `-32700`, `-32600`, `-32602` |
| 403 | `-32005` |
| 404 | `-32601`, `-32007`, and `-32600` for a path with no route or an unknown realm |
| 405 | `-32600` for a method that the route does not take. The `Allow` header gives the methods of the route. |
| 406 | `-32004` |
| 409 | `-32002`, `-32008` |
| 422 | `-32003` |
| 429 | `-32006` |
| 500 | Each other code |

### Rate Limit

`serve()` counts each request with a [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), before it calls a Durable Object. Add the binding `DURABASE_LIMIT` to the Worker:

```jsonc
// wrangler.jsonc
{
  "ratelimits": [
    { "name": "DURABASE_LIMIT", "namespace_id": "1001", "simple": { "limit": 100, "period": 60 } }
  ]
}
```

- The key of one count is the IP address of the caller, the scheme and the name, such as `203.0.113.7 db/shop`. So each database, each bucket and the sign-in have their own count for one IP address.
- A caller over the limit gets a 429 with the header `Retry-After: 60` and the error `-32006`.
- With no binding, `serve()` limits nothing.
- Cloudflare counts in each location, so the limit is not exact. The Auth DO keeps the exact limits of one email address.

`limitRequest()` gives the same limit to a route of the app. It returns the 429 answer, or `undefined` if the request can go on:

```ts
import { limitRequest } from "@durabaseio/sdk";

const refused = await limitRequest(request, env.DURABASE_LIMIT, "subscribe");
if (refused) return refused;
```

## Auth

A customer signs in with a link or a 6-digit code from one email. The Mailbox DO of the `from` address sends the email.

```ts
const db = createClient<Database>("db://shop");

await db.auth.signInWithOtp({ email: "asha@example.com", next: "/orders" });
const { data: user, error } = await db.auth.verifyOtp({ email: "asha@example.com", code: "482913" });
await db.auth.getUser();
await db.auth.signOut();
```

The link signs in by itself and goes to the path in `next`. The default is `/`, and a path of another site also gives `/`. `verifyOtp` names the code `code`, and supabase-js names it `token`.

The link signs in only the browser that asked for the email. `signInWithOtp` gives that browser the cookie `__Host-durabase-signin` for 10 minutes, and the link needs it. So a person cannot sign another person in to an account with a link. In another browser or on another device, the link goes to `next` with `?auth_error=browser` and stays open, and the customer types the code. The other values of `auth_error` are `invalid` and `expired`.

`auth()` stores each email in lower case, and `$auth.email` is in lower case. Store each email of your tables in lower case too, so that a rule such as `{ customer_email: { eq: $auth.email } }` matches.

The Worker needs these bindings:

| Binding | Type | Use |
|---|---|---|
| `AUTH` | Durable Object, class `Auth` | The users, the open codes and the sessions |
| `MAILBOX` | Durable Object, class `Mailbox` | Sends the sign-in email |
| `DURABASE_AUTH_SECRET` | Secret, of 32 characters or more | Signs the tokens, the code hashes and the file links |

```bash
npx wrangler secret put DURABASE_AUTH_SECRET
```

- The Worker keeps the session in two HttpOnly cookies, `__Host-durabase-access` and `__Host-durabase-refresh`. Script on the page cannot read them.
- The access token is an HS256 JWT for 5 minutes, signed with `DURABASE_AUTH_SECRET`. The Worker checks it with no call to a Durable Object. After a sign-out, a copy of the access token works until the 5 minutes end.
- `serve()`, `studio()`, `mcp()`, `signValue()` and `verifyValue()` throw an error for a secret of fewer than 32 characters. `serve()`, `studio()` and `mcp()` throw only for a request to one of their own paths.
- `createClient("files://<bucket>", { env })` also throws for a secret of fewer than 32 characters.
- When the access token expires, the Worker gets a new one from the Auth DO with the refresh token. A session lasts 30 days.
- The refresh token of the step before works for 60 seconds more, for two tabs that refresh together. An older refresh token is a copy, so it ends the session.
- The cookies need HTTPS. A browser accepts them on `http://localhost` and `http://127.0.0.1`, so `wrangler dev` works with no change. On another `http` site, `signInWithOtp` fails, and its message gives the fix: `wrangler dev --local-protocol https`.
- On `localhost` and `127.0.0.1`, the Auth DO writes the sign-in code to the log of `wrangler dev`, because local email goes to no inbox. On another site, it logs no code.
- A POST with the cookie must come from a page of the site. Else the call is `anon`.
- A client that is not a browser can send the access token in an `Authorization: Bearer` header.
- The Auth DO keeps only the hashes of the link and the code. A code stops after 10 minutes, or after 5 wrong tries. One address gets 5 emails in 1 hour at most. After the fifth email, the codes of the sent emails still sign in.
- After 20 wrong codes in 24 hours for one address, `verifyOtp` fails with the reason `locked` until the 24 hours end. The link of an email still signs in.
- `env.AUTH.get(env.AUTH.idFromName("main")).setGroups(userId, ["staff"])` sets the groups of a user. The next access token carries them.

A function reads the caller from `tx.auth`:

```ts
type Auth =
  | { role: "service" } // code with a binding
  | { role: "anon" }
  | { role: "authenticated"; sub: string; email: string; groups: string[] };
```

## Policies

Write the policies in `durabase/policies.yaml`. Each key is the URI of a table, a column or a group of files. Each value gives a rule for `select`, `insert`, `update` or `delete`:

```yaml
db://shop/orders:
  select: { customer_email: { eq: $auth.email } }

db://shop/orders#customer:          # a column
  select: false

db://shop/order_items:
  select:
    orders:                         # one row of orders must match
      id: { eq: $row.order_id }
      customer_email: { eq: $auth.email }

db://*/products:                    # each database
  select: true

files://media/avatars/*:
  insert: { $auth.role: { eq: authenticated } }
  delete: { owner_id: { eq: $auth.sub } }
```

A rule is the `where` JSON of a query, with vars in place of values:

- An object: each condition must match. A list of objects: one object must match. `true` and `false` match each row and no row.
- The vars are `$auth.role`, `$auth.sub`, `$auth.email`, `$auth.groups`, `$ns` (the name of the Durable Object) and `$now`. A var with no value, such as `$auth.email` for `anon`, matches no row.
- `$row.<column>` names a column of the outer row, in a rule for another table.
- A column and a var take `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `in` and `is`. `in` takes a list of values, or `$auth.groups`.
- `$auth.groups` is a list, and takes only `has`: `{ $auth.groups: { has: staff } }`.
- To write a text that starts with `$`, write `$$`.
- A rule for a column must be `true` or `false`. A select of `*` leaves out a closed column. A filter or a sort on a closed column fails with `-32005`.
- A files key names one file, or ends in `*` for each file under a prefix.

`npx durabase gen` checks each table, column, var and operator against the schema, and writes the rules into `durabase.gen.ts` as `policies`. Give the list to each Durable Object. A policy change reaches each Durable Object with the next deploy:

```ts
import { migrations, policies } from "../durabase/durabase.gen";

export const Database = database({ migrations, functions, policies });
```

The service role skips the policies. A function also skips them.

| Call | Policy |
|---|---|
| A select | The rule filters the rows. With no rule, the result is empty. One select gives 1000 rows at most. |
| An insert | Each new row must match the rule. |
| An update | The `update` rule and the `select` rule pick the rows. Each changed row must still match the `update` rule. |
| A delete | The `delete` rule and the `select` rule pick the rows. |

An update or a delete changes only the rows that the caller can select, as in Postgres. With no `select` rule, it changes no row and its count is 0.

If a write does not match its rule, the call fails with `-32005`, and SQLite rolls back the call or the batch.

## Files

One `Files` Durable Object keeps a row for each file of all buckets. One R2 bucket keeps the bytes, at the key `<bucket>/<name>/<version>`. Each upload writes a new version.

```ts
import { files } from "@durabaseio/sdk";
import { policies } from "../durabase/durabase.gen";

export const Files = files({
  buckets: {
    media: { public: true, maxSize: 5_000_000, types: ["image/*"] },
    printables: { maxSize: 50_000_000, types: ["application/pdf"] },
  },
  policies,
});
```

| Binding | Type | Use |
|---|---|---|
| `FILES` | Durable Object, class `Files` | The `objects` table |
| `FILES_BUCKET` | R2 bucket | The bytes |

```ts
const media = createClient("files://media"); // in the browser

await media.upload("avatars/asha.jpg", file);                    // the insert rule
await media.upload("avatars/asha.jpg", file, { upsert: true });  // the update rule
const { data } = await media.list("avatars/");                   // the select rule
await media.remove(["avatars/asha.jpg"]);                        // the delete rule
media.getPublicUrl("products/1.jpg");                            // /files/media/products/1.jpg

// In the Worker, as the service role. A signed link needs the origin of the site.
const printables = createClient("files://printables", { env, origin: "https://example.com" });
const { data: link } = await printables.createSignedUrl("atlas/india.pdf", { expiresIn: 7 * 24 * 3600 });
// "https://example.com/files/printables/atlas/india.pdf?v=…&exp=…&sig=…"
```

- A download from a public bucket needs no policy. `list` on that bucket still needs the `select` rule. A cache can keep a URL with the version for 1 year.
- If you make a public bucket private, each URL of its files needs the `select` rule after the deploy. A cache can still have a copy of a file from the time that the bucket was public.
- `list` gives 100 files by default, and 1000 files at most with `limit`.
- A signed link needs no call to the Durable Object. A new upload or a remove of the file stops the link.
- A download of a private file needs the `select` rule.
- Each download has the headers `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`, so an uploaded HTML file cannot run script on the site.
- An error of `/files` has an HTTP status and the body `{ code, message }`, as on `/db` and `/auth`. The client gives `{ data, error }`.
- An upload to a name that exists fails with a 409 and `-32008`, unless `upsert` is true. The bucket refuses a file over `maxSize`, or of a type that is not in `types`.
- A download of a file that does not exist, or with a wrong `?v=`, fails with a 404 and `-32007`.
- A signed link that is not valid, or that expired, fails with a 403 and `-32005`.

## Mailbox

A `Mailbox` Durable Object keeps the mail of one email address. durabase owns its schema, so you write no SQL for it.

```ts
import { mailbox, receiveEmail } from "@durabaseio/sdk";

export const Mailbox = mailbox();

export default {
  async email(message: ForwardableEmailMessage, env: Env) {
    await receiveEmail(message, env.MAILBOX, { addresses: ["help@example.com"] });
  },
};
```

The Worker needs three bindings. You can change the binding names with `mailbox({ email, bucket })`.

| Binding | Type | Use |
|---|---|---|
| `MAILBOX` | Durable Object, class `Mailbox` | The mailboxes. The name of each one is its address, in lower case. |
| `EMAIL` | `send_email` | Sends the outbox. |
| `MAILBOX_FILES` | R2 bucket | Keeps the raw message and the attachments of each inbound message. |

Send, read and reply with the database client:

```ts
import { createClient, type Mailbox } from "@durabaseio/sdk";

const mail = createClient<Mailbox>(env.MAILBOX, { name: "orders@example.com" });

await mail.rpc("send", {
  to: "asha@example.com",
  subject: "Your order",
  text: "Thanks for your order.",
  key: "order-o_1", // a second send with this key queues nothing
});

const { data: inbox } = await mail
  .from("messages")
  .select("id", "from_address", "subject", "read")
  .eq("folder", "inbox");

await mail.rpc("reply", { id: inbox![0].id, text: "We sent it today." });
```

- `send()` and `reply()` write the message to the outbox. An alarm sends it. If a send fails, the alarm tries again after 1, 2, 4 and more minutes, at most 6 hours apart. After 12 tries, the message goes to the `failed` folder, with the error.
- An error that is the same on each try, such as `E_RECIPIENT_SUPPRESSED` or `E_HEADER_NOT_ALLOWED`, moves the message to `failed` at once.
- `reply()` sets `In-Reply-To` and `References`, so the reply stays in the thread.
- `send()` takes `headers`. Email Service accepts the `List-*` headers, `Precedence`, `Auto-Submitted`, and each `X-*` header. `send()` refuses each other header.
- `send()` and `reply()` refuse a line break in the subject, in a name and in a header value.
- `from_address` of an inbound message is the address of the `From` header, which the sender writes. `envelope_from` is the address of the SMTP envelope (`MAIL FROM`). Neither address proves who wrote the message, so do not give access by `from_address`.

A newsletter gives each email a link that unsubscribes with one click. `signValue()` signs the address with a secret of the Worker, so the link needs no stored token:

```ts
import { signValue, verifyValue } from "@durabaseio/sdk";

const s = await signValue(env.NEWSLETTER_SECRET, `leave:${email}`);
const link = `https://example.com/leave?e=${encodeURIComponent(email)}&s=${s}`;

await mail.rpc("send", {
  to: email,
  subject: "News",
  text: `The news.\n\nUnsubscribe: ${link}`,
  key: `issue-7:${email}`,
  headers: {
    "List-Unsubscribe": `<${link}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  },
});

// In the route of the link:
const ok = await verifyValue(env.NEWSLETTER_SECRET, `leave:${email}`, s);
```

Give each kind of value its own prefix, such as `confirm:` and `leave:`. A signature for one kind is then not valid for the other.
- The client can only select rows. Each change goes through `send`, `reply`, `mark_read` or `move`.
- Mail to an address that is not in `addresses` gets a permanent SMTP error.

## Studio

`studio()` serves an admin UI at `/_durabase`. It returns `undefined` for each other path:

```ts
import { serve, studio } from "@durabaseio/sdk";

export default {
  async fetch(request: Request, env: Env) {
    const options = { databases: ["shop"], mailboxes: ["orders@example.com"] };
    return (
      (await studio(request, env, options)) ??
      (await serve(request, env)) ??
      new Response("not found", { status: 404 })
    );
  },
};
```

To sign in to the studio:

1. Create the realm `auth://main` and the mailbox of its `from` address.
2. Set the secret `DURABASE_ADMINS` to the email addresses of the admins, divided by commas.
3. Put `serve()` in the `fetch` of the Worker, with the same `realm` as `studio()`. The page signs in through the routes `/auth/<realm>/otp`, `/verify` and `/logout` of `serve()`.
4. Open `/_durabase`, and sign in with the code from the email.

When an address in `DURABASE_ADMINS` signs in, the studio adds the user to the group `admin`. This change writes an audit row with the action `groups` and the path `users/<id>`. Each user in this group is an admin. The studio runs each call of an admin as the service role, so the policies do not apply. It refuses a call from another origin.

| Page | Shows |
|---|---|
| Database | The tables of one database and their rows. An admin can insert, edit and delete a row by its key, and create or remove a database. |
| Auth | The users and the sessions of one realm. An admin can sign out a session and change the groups of a user. |
| Mail | The folders of one mailbox. An admin can send a failed message again. |
| Files | The files of each bucket. An admin can delete a file. |
| Audit | The changes to one database, realm or mailbox, or to the files, the newest first. |

The studio and MCP call the same admin actions, such as `rows.select` and `sessions.revoke`. Each change from the studio writes a row into the audit log of the Durable Object that it changed. The row keeps the time, the email of the admin, the action, the path, such as `orders` or `sessions/<id>`, and the detail. A change from `create()` with no `actor` shows as app code.

`studio()` takes these options:

| Option | Default | Use |
|---|---|---|
| `path` | `/_durabase` | The path of the studio. |
| `realm` | `main` | The realm of the admins. |
| `secret` | `DURABASE_AUTH_SECRET` | The binding of the secret. |
| `admins` | `DURABASE_ADMINS` | The binding of the list of admin addresses. |
| `databases`, `realms`, `mailboxes` | `[]`, `[realm]`, `[]` | The names that the studio lists. An admin can also type a name. |
| `create` | `[]` | The databases, realms and mailboxes to create on the first request of each isolate. |
| `bindings` | `DB`, `AUTH`, `MAILBOX`, `FILES`, `FILES_BUCKET` | The names of the bindings. |

## MCP

`mcp()` serves the admin API of the app as an MCP server at `/mcp`. An agent, such as Claude, can read and change each database, user, mailbox and file. It returns `undefined` for each other path:

```ts
import { mcp, serve, studio } from "@durabaseio/sdk";

export default {
  async fetch(request: Request, env: Env) {
    const options = { databases: ["shop"], mailboxes: ["orders@example.com"] };
    return (
      (await studio(request, env, options)) ??
      (await mcp(request, env, options)) ??
      (await serve(request, env)) ??
      new Response("not found", { status: 404 })
    );
  },
};
```

To connect Claude:

1. Do the steps of the studio sign-in: the realm, the mailbox and `DURABASE_ADMINS`.
2. In Claude, add a custom connector with the URL `https://<your site>/mcp`.
3. On the consent page of your site, sign in with the email code, and select Allow.

Each tool is one admin action. The tools run as the service role, so the policies do not apply.

| Noun | Actions |
|---|---|
| `databases` | `list`, `create`, `remove`, `describe` |
| `rows` | `select`, `insert`, `update`, `delete` |
| `functions` | `list`, `call` |
| `realms` | `list`, `create`, `remove` |
| `users` | `list`, `get`, `set_groups` |
| `sessions` | `list`, `revoke` |
| `mailboxes` | `list`, `create`, `remove` |
| `messages` | `list`, `get`, `send`, `reply`, `retry`, `move`, `mark_read` |
| `buckets` | `list` |
| `files` | `list`, `get_url`, `remove` |
| `audit` | `list` |

- Each tool has a JSON Schema for its arguments, and the hints `readOnlyHint`, `destructiveHint` and `idempotentHint`. `openWorldHint` is `false` for each tool.
- `rows.update` and `rows.delete` need a `where`. Each write gives the changed rows.
- `functions.call` calls a public or a private function.
- Each change writes an audit row with the email of the admin and the name of the client, such as `Claude`.
- The server speaks only MCP `2026-07-28`, over Streamable HTTP with no session. A request of another version gets the error `-32022`.

The resources are the URIs of the app. `resources/list` gives one URI for each name from `databases.list`, `realms.list`, `mailboxes.list` and `buckets.list`. A read gives the JSON of one action:

| URI | A read gives |
|---|---|
| `db://<name>`, `auth://<realm>` | `databases.describe`: the tables and the schema |
| `db://<name>/<table>` | `rows.select`: the rows |
| `mail://<address>` | `messages.list` |
| `files://<bucket>` | `files.list` |
| Each other URI | The MCP error `-32002`, resource not found |

### OAuth

The Auth DO is the OAuth 2.1 server of the MCP client. The client finds it from the 401 of `/mcp`, so the setup needs no client ID:

| Route | Does |
|---|---|
| `GET /.well-known/oauth-protected-resource/mcp`, `GET /.well-known/oauth-protected-resource` | Names `/mcp` and its authorization server |
| `GET /.well-known/oauth-authorization-server` | The endpoints and the methods of the server |
| `GET`, `POST /oauth/authorize` | The consent page |
| `POST /oauth/token` | Gives tokens for a code or a refresh token |

- A client registers nothing. Its `client_id` is the https URL of its client document, which gives its name and its redirect URIs.
- The server fetches a client document only over https, from a public host name. It refuses a redirect and a document larger than 5 KB, and stops after 5 seconds.
- A `redirect_uri` must be in the client document. A redirect to `localhost` or `127.0.0.1` can have any port, and the consent page shows a warning for it.
- Each client uses PKCE with `S256`, and has no client secret.
- Only an admin can allow a client. The consent page signs the admin in with the email code.
- A consent `POST` with no `Origin` header, or with the origin of another site, gets a 403.
- The access token lasts 1 hour, and works only at `/mcp`. A browser session token does not work at `/mcp`, and an MCP token does not work at `/db`.
- Each refresh gives a new refresh token. A refresh token works only for its client. Each refresh checks the admin again.
- If the user is not an admin any more, the refresh fails with `invalid_grant`, and the server signs out the session. That refresh token does not work again.
- `sessions.revoke` stops the refresh token of a client. Its access token works until the hour ends.
- The metadata routes take `GET` and `HEAD`. Another method gets a 405 with `Allow: GET, HEAD`.
- `/oauth/token` takes only `POST`, and `/oauth/authorize` takes `GET` and `POST`. Another method gets a 405 with an `Allow` header.
- The metadata routes and `/oauth/token` answer `OPTIONS` with a 204 and the CORS headers. CORS allows the request headers `content-type` and `mcp-protocol-version`.
- If the Worker has no `DURABASE_AUTH_SECRET`, `mcp()` serves no OAuth route.

`mcp()` takes `databases`, `realms`, `mailboxes`, `realm`, `secret`, `admins` and `bindings`, as `studio()` does. It also takes these options:

| Option | Default | Use |
|---|---|---|
| `path` | `/mcp` | The path of the MCP endpoint. |
| `oidcKey` | `OIDC_SIGNING_KEY` | The binding of the signing key of the ID tokens. |
| `fetch` | The global `fetch` | The fetch of the client documents. |

### OIDC Sign-In

A client that asks for the scopes `openid email` gets an OIDC ID token with the email of the user. Another app, such as a LittleWork workspace, can then sign a person in with the email code of your site.

1. Make an ES256 key. This command prints a private JWK:
   ```bash
   node -e 'crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign"]).then(k=>crypto.subtle.exportKey("jwk",k.privateKey)).then(j=>console.log(JSON.stringify(j)))'
   ```
2. Put the JWK in the secret `OIDC_SIGNING_KEY`:
   ```bash
   npx wrangler secret put OIDC_SIGNING_KEY
   ```

- `/.well-known/openid-configuration` and `/.well-known/jwks.json` describe the server and the public key.
- If the Worker has no `OIDC_SIGNING_KEY`, a request with the scope `openid` fails with `invalid_scope`.
- A request with the scope `openid` and a `resource` fails with `invalid_target`.
- Each user of the realm can sign in. The group `admin` is not necessary.
- The ID token lasts 5 minutes, and has the claims `iss`, `sub`, `aud`, `email`, `email_verified` and `nonce`. The client gets no refresh token, and its access token works at no route.
- The first sign-in to a client shows Allow and Deny. The next sign-in of the same user goes back to the client with no page.
- To change the key, set a new secret.

## Protocol

Code with a binding calls a Durable Object with JSON-RPC 2.0 over Workers RPC. The REST routes of `serve()` turn each request into one of these calls. A batch is an array of requests, and it runs in one transaction.

| Method | Params |
|---|---|
| `select` | `table`, `columns`, `where`, `order`, `limit`, `offset` |
| `insert` | `table`, `rows`, `onConflict`, `returning` |
| `update` | `table`, `set`, `where` (required), `returning` |
| `delete` | `table`, `where` (required), `returning` |
| `fn.<name>` | The arguments of the function |

```json
{"jsonrpc":"2.0","id":1,"method":"select","params":{"table":"orders","columns":["id","state"],"where":{"state":{"eq":"paid"}}}}
```

The Durable Object accepts only the table and column names of its schema. Each value becomes a SQL binding.

| Code | Meaning |
|---|---|
| -32700 | The body is not JSON. |
| -32600 | The request is not a JSON-RPC 2.0 request. |
| -32601 | The method or the function does not exist. |
| -32602 | A param is not correct, such as an unknown column. |
| -32000 | A migration failed. Each call gets this error until a deploy corrects the migration. |
| -32001 | Another call of the batch failed, so SQLite rolled back this call. |
| -32002 | SQLite refused the statement. |
| -32003 | The function threw an error. |
| -32004 | `single()` got no row, or more than one row. |
| -32005 | A policy refused the call. |
| -32006 | The caller sent too many requests. |
| -32007 | The database, the realm, the mailbox or the file does not exist. |
| -32008 | The file exists. |
| -32603 | An internal error. |

A caller over HTTP gets a fixed message for `-32000`, `-32002` and `-32603`. If a function throws an error that is not a `DurabaseError`, the caller gets `the function <name> failed`. The message of SQLite or of the exception goes to the log of the Worker. To give a message to a caller over HTTP, throw a `DurabaseError` in the function. Code with a binding gets each message.

## Limits

- `db diff` uses [sqldef](https://github.com/sqldef/sqldef). SQLite cannot change a CHECK constraint or the type of a column with `ALTER TABLE`, and `db diff` writes no migration for these changes.
- There are no API keys. Code with a binding is the service role.
- The sign-in link works only in the browser that asked for the email. In each other browser, the customer types the code.
- After 20 wrong codes for one address, the codes of that address do not sign in for 24 hours. A person who knows the address can cause this lock. The link still signs in.
- A Durable Object holds one SQLite database. One name is one database.

## Development

```bash
pnpm install
pnpm build:cli   # builds cli/bin/durabase
pnpm test        # the SDK tests in workerd, and the CLI tests
pnpm typecheck
make -C cli check  # the Go lint
```

`AGENTS.md` has the rules for the Go code and the TypeScript code.

## License

[MIT](LICENSE)
