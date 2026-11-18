// The HTTP error contract of the routes. An error has an HTTP status and the
// body { code, message, data? }.

import { ErrorCode, type RpcError } from "./protocol";

// The default size limit of a JSON body, in bytes.
export const MAX_BODY = 1_000_000;

// The HTTP status of each durabase error. Each other code gives 500.
const STATUS: Record<number, number> = {
  [ErrorCode.ParseError]: 400,
  [ErrorCode.InvalidRequest]: 400,
  [ErrorCode.InvalidParams]: 400,
  [ErrorCode.Forbidden]: 403,
  [ErrorCode.NotFound]: 404,
  [ErrorCode.MethodNotFound]: 404,
  [ErrorCode.RowCount]: 406,
  [ErrorCode.SqlError]: 409,
  [ErrorCode.Conflict]: 409,
  [ErrorCode.FunctionError]: 422,
  [ErrorCode.RateLimited]: 429,
};

export function statusOf(error: RpcError): number {
  return STATUS[error.code] ?? 500;
}

export function restError(error: RpcError, status = statusOf(error), headers?: HeadersInit): Response {
  return Response.json(error, { status, headers });
}

// The answer to a method that the route does not take. allow lists the
// methods that it takes, such as "GET, HEAD".
export function methodNotAllowed(allow: string): Response {
  return new Response(null, { status: 405, headers: { allow } });
}

// Adds the set-cookie headers of a session to a response.
export function withCookies(res: Response, cookies: string[]): Response {
  for (const c of cookies) res.headers.append("set-cookie", c);
  return res;
}

export type Body = { ok: true; value: unknown } | { ok: false; error: RpcError; status: number };

// Reads the JSON body of a request, up to a size limit. A body that is not
// JSON gives 400, and a body over the limit gives 413.
//
// A client can send a wrong Content-Length header, or none. So the limit
// applies to the header and to the bytes that arrive.
export async function readJson(request: Request, limit: number): Promise<Body> {
  const tooLarge: Body = {
    ok: false,
    error: {
      code: ErrorCode.InvalidRequest,
      message: `the body is larger than ${limit} bytes`,
    },
    status: 413,
  };
  if (Number(request.headers.get("content-length") ?? 0) > limit) return tooLarge;

  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return tooLarge;
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return {
      ok: false,
      error: {
        code: ErrorCode.ParseError,
        message: "the body is not JSON",
      },
      status: 400,
    };
  }
}

// Reads a JSON body that the request can leave out. With no body, the value
// is undefined.
export async function readOptionalJson(request: Request, limit: number): Promise<Body> {
  const isEmpty = request.body === null || request.headers.get("content-length") === "0";
  if (isEmpty) return { ok: true, value: undefined };
  return readJson(request, limit);
}
