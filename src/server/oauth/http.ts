/**
 * Worker-side helpers for the OAuth routes (src/routes/api/oauth/*): reading form-encoded token
 * requests and answering with OAuth's JSON error format.
 */
import { ApiError, callOp, jsonResponse } from "../rpc";
import type { OAuthHttpResult } from "../ops/oauth";
import type { OpResult } from "../ops/types";

const MAX_FORM_BYTES = 16 * 1024;

/**
 * Reads a token or revocation request: `application/x-www-form-urlencoded` (RFC 6749 §4.1.3), or
 * JSON for lenient clients. A client_id in HTTP Basic auth is accepted too (public clients send no
 * secret, so the password part is ignored).
 */
export async function readOAuthParams(request: Request): Promise<Record<string, string>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_FORM_BYTES) throw new ApiError(413, "Request body is too large");
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) throw new ApiError(413, "Request body is too large");
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  const params: Record<string, string> = {};
  if (type.includes("application/json")) {
    let body: unknown = {};
    try {
      body = text.trim() ? JSON.parse(text) : {};
    } catch {
      throw new ApiError(400, "Request body must be valid JSON");
    }
    if (body && typeof body === "object" && !Array.isArray(body)) {
      for (const [key, value] of Object.entries(body)) {
        if (typeof value === "string") params[key] = value;
      }
    }
  } else {
    for (const [key, value] of new URLSearchParams(text)) {
      if (!(key in params)) params[key] = value;
    }
  }
  const authorization = request.headers.get("authorization") ?? "";
  if (!params.client_id && authorization.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = atob(authorization.slice(6).trim());
      const user = decoded.split(":")[0];
      if (user) params.client_id = decodeURIComponent(user);
    } catch {
      // ignore malformed Basic credentials
    }
  }
  return params;
}

type OAuthOp = "oauth.token" | "oauth.register" | "oauth.revoke";

/** Runs an OAuth op and sends its `{ status, body }` as-is, never cached (RFC 6749 §5.1). */
export async function oauthResponse(
  request: Request,
  op: OAuthOp,
  input: unknown,
): Promise<Response> {
  const result = (await callOp(request, op, input as never)) as OpResult<OAuthHttpResult>;
  const headers = { "Cache-Control": "no-store", Pragma: "no-cache" };
  if (!result.ok) {
    return jsonResponse(
      {
        error: result.status === 400 ? "invalid_request" : "server_error",
        error_description: result.error,
      },
      { status: result.status, headers },
    );
  }
  const { status, body } = result.data;
  return jsonResponse(body, { status, headers });
}
