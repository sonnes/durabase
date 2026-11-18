// The routes of files://<bucket>/<name>:
//
//   GET  /files/<bucket>/<name>?v=<version>             a file of a public bucket: no policy
//   GET  /files/<bucket>/<name>?v=…&exp=…&sig=…         a signed link: no DO call
//   GET  /files/<bucket>/<name>                         the current version, with the select rule
//   PUT  /files/<bucket>/<name>                         an upload. The header x-upsert: true overwrites.
//   DELETE /files/<bucket>/<name>                       removes the file
//   GET  /files/<bucket>?prefix=&limit=&offset=         the files of the select rule
//
// An error has an HTTP status and the body { code, message, data? }.

import type { Session } from "../auth/session";
import { verifyFile } from "../auth/tokens";
import { callerError, ErrorCode, type RpcError } from "../protocol";
import type { Address } from "../uri";
import { filesEnv, head, isPublic, list, r2Key, remove, upload, type FilesBindings, type FilesEnv } from "./ops";

// A file can hold HTML or SVG from a user. These headers stop it from
// running script on the site.
const SAFE_HEADERS = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
};

export async function serveFiles(
  request: Request,
  env: unknown,
  route: Address,
  bindings: FilesBindings,
  secret: string | undefined,
  session: () => Promise<Session>,
): Promise<Response> {
  const fe = filesEnv(env, bindings);
  const bucket = route.authority;
  const name = route.path.join("/");

  if (name === "") {
    if (request.method !== "GET") return fail({ code: ErrorCode.InvalidRequest, message: `use GET /files/${bucket} to list the files` }, 405);
    return listFiles(request, fe, bucket, session);
  }
  if (request.method === "GET" || request.method === "HEAD") return download(request, fe, bucket, name, secret, session);
  if (request.method === "PUT") return put(request, fe, bucket, name, session);
  if (request.method === "DELETE") return removeFile(request, fe, bucket, name, session);
  return fail({ code: ErrorCode.InvalidRequest, message: "use GET, PUT or DELETE" }, 405);
}

async function download(
  request: Request,
  fe: FilesEnv,
  bucket: string,
  name: string,
  secret: string | undefined,
  session: () => Promise<Session>,
): Promise<Response> {
  const url = new URL(request.url);
  const version = url.searchParams.get("v");
  const exp = url.searchParams.get("exp");
  const sig = url.searchParams.get("sig");

  if (version && exp && sig) {
    const valid = secret !== undefined && (await verifyFile(secret, `${bucket}/${name}/${version}`, Number(exp), sig));
    if (!valid) return new Response("the link is not valid or expired", { status: 403 });
    return respond(request, await fe.bucket.get(r2Key(bucket, name, version)), "private, max-age=60");
  }
  const open = await isPublic(fe, bucket);
  if (version && open) {
    const object = await fe.bucket.get(r2Key(bucket, name, version));
    // A public file of one version never changes.
    if (object) return respond(request, object, "public, max-age=31536000, immutable");
  }

  const s = await session();
  const row = await head(fe, s.auth, { bucket, name });
  if (!row.ok) return new Response(callerError(row.error).message, { status: 400 });
  if (!row.value || (version && version !== row.value.version)) return withCookies(new Response("not found", { status: 404 }), s.cookies);
  const object = await fe.bucket.get(r2Key(bucket, name, row.value.version));
  // A shared cache keeps a public answer for each visitor. An answer with the
  // new cookies of a session is for one browser only.
  const shared = open && s.cookies.length === 0;
  return withCookies(respond(request, object, shared ? "public, max-age=60" : "private, no-store"), s.cookies);
}

function respond(request: Request, object: R2ObjectBody | null, cache: string): Response {
  if (!object) return new Response("not found", { status: 404 });
  const headers = new Headers(SAFE_HEADERS);
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", cache);
  headers.set("content-length", String(object.size));
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

async function put(request: Request, fe: FilesEnv, bucket: string, name: string, session: () => Promise<Session>): Promise<Response> {
  const size = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(size) || size < 0) {
    return fail({ code: ErrorCode.InvalidParams, message: "an upload needs a body with a Content-Length" }, 411);
  }
  const s = await session();
  const r = await upload(fe, s.auth, {
    bucket,
    name,
    body: request.body,
    size,
    type: request.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream",
    upsert: request.headers.get("x-upsert") === "true",
  });
  return withCookies(outcome(r), s.cookies);
}

async function listFiles(request: Request, fe: FilesEnv, bucket: string, session: () => Promise<Session>): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const numbers: { limit?: number; offset?: number } = {};
  for (const key of ["limit", "offset"] as const) {
    const raw = query.get(key);
    if (raw === null) continue;
    // list() keeps each number in its range, as for the service role.
    const n = Number(raw);
    if (raw === "" || !Number.isFinite(n)) return fail({ code: ErrorCode.InvalidParams, message: `${key} needs a number` }, 400);
    numbers[key] = n;
  }
  const s = await session();
  const r = await list(fe, s.auth, { bucket, prefix: query.get("prefix") ?? undefined, ...numbers });
  return withCookies(outcome(r), s.cookies);
}

async function removeFile(request: Request, fe: FilesEnv, bucket: string, name: string, session: () => Promise<Session>): Promise<Response> {
  const s = await session();
  const r = await remove(fe, s.auth, { bucket, names: [name] });
  return withCookies(outcome(r), s.cookies);
}

function outcome(r: { ok: true; value: unknown } | { ok: false; error: RpcError }): Response {
  return r.ok ? json(r.value) : fail(callerError(r.error), status(r.error));
}

function fail(error: RpcError, statusCode = status(error)): Response {
  return json(error, statusCode);
}

function status(error: RpcError): number {
  if (error.code === ErrorCode.Forbidden) return 403;
  if ((error.data as { reason?: string } | undefined)?.reason === "not-found") return 404;
  if ((error.data as { reason?: string } | undefined)?.reason === "exists") return 409;
  return 400;
}

function json(body: unknown, statusCode = 200): Response {
  return Response.json(body, { status: statusCode });
}

function withCookies(res: Response, cookies: string[]): Response {
  for (const c of cookies) res.headers.append("set-cookie", c);
  return res;
}

