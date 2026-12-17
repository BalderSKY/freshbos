/**
 * Worker side of Better Auth: serialises the request, runs it in the database Durable Object (one
 * RPC, like `callDb`) and rebuilds the response.
 */
import { databaseStub } from "../rpc";
import type { SerializedRequest } from "./handler";

const MAX_BODY = 64 * 1024;

/** The Better Auth endpoints Freshbos exposes (sign-up and the rest stay closed). */
const BETTER_AUTH_PATHS = [
  /^\/api\/auth\/sign-in\/email$/,
  /^\/api\/auth\/sign-out$/,
  /^\/api\/auth\/get-session$/,
  /^\/api\/auth\/two-factor\/[a-z-]+$/,
  /^\/api\/auth\/oauth2\/[a-z-]+$/,
  /^\/api\/auth\/\.well-known\/[a-z-]+$/,
  /^\/api\/auth\/jwks$/,
];

export function isBetterAuthPath(pathname: string): boolean {
  return BETTER_AUTH_PATHS.some((pattern) => pattern.test(pathname));
}

export async function forwardToAuth(request: Request): Promise<Response> {
  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.text();
  if (body && body.length > MAX_BODY)
    return new Response(JSON.stringify({ error: "Request body is too large" }), { status: 413 });
  const headers: Array<[string, string]> = [];
  request.headers.forEach((value, key) => headers.push([key, value]));
  const serialized: SerializedRequest = { method: request.method, url: request.url, headers, body };
  const res = await databaseStub().auth(serialized);
  const out = new Headers();
  for (const [key, value] of res.headers) out.append(key, value);
  out.set("X-Content-Type-Options", "nosniff");
  return new Response(res.status === 204 || res.status === 304 ? null : res.body, {
    status: res.status,
    headers: out,
  });
}
