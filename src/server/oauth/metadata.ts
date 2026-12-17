/**
 * OAuth discovery documents for the MCP endpoint, served by the Worker before TanStack Start sees
 * the request (src/server.ts), because they live at the site root under `/.well-known/`:
 *
 *   /.well-known/oauth-protected-resource[/api/mcp]   RFC 9728 protected resource metadata
 *   /.well-known/oauth-authorization-server           RFC 8414 authorization server metadata
 *   /.well-known/openid-configuration                 the same document, for clients that try OIDC discovery
 *
 * The issuer and resource are the origin the request came in on, so a deployment reached through
 * workers.dev and a custom domain works on both (tokens are bound to the one they were issued for).
 */
import { SCOPE_READ, SCOPE_WRITE } from "./store";

export const MCP_PATH = "/api/mcp";
export const AUTHORIZE_PATH = "/oauth/authorize";
export const TOKEN_PATH = "/api/oauth/token";
export const REGISTER_PATH = "/api/oauth/register";
export const REVOKE_PATH = "/api/oauth/revoke";
export const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
export const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";

/** The public origin of a request (https when a TLS proxy says so). */
export function originOf(requestUrl: string, forwardedProto?: string | null): string {
  const url = new URL(requestUrl);
  if (url.protocol === "http:" && forwardedProto === "https") url.protocol = "https:";
  return url.origin;
}

/** The MCP server's canonical resource identifier (RFC 8707), e.g. https://books.example.com/api/mcp. */
export function mcpResource(origin: string): string {
  return `${origin}${MCP_PATH}`;
}

/**
 * Normalises a `resource` parameter for comparison with the canonical one: lower-case scheme and
 * host, no trailing slash. Returns null when it isn't an absolute URL without a fragment.
 */
export function normalizeResource(value: string): string | null {
  if (!value || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (url.hash || value.includes("#")) return null;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host}${path}${url.search}`;
  } catch {
    return null;
  }
}

export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResource(origin),
    authorization_servers: [origin],
    scopes_supported: [SCOPE_READ, SCOPE_WRITE],
    bearer_methods_supported: ["header"],
    resource_name: "Freshbos",
    resource_documentation: "https://github.com/wesbos/freshbos/blob/main/docs/mcp.md",
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
    token_endpoint: `${origin}${TOKEN_PATH}`,
    registration_endpoint: `${origin}${REGISTER_PATH}`,
    revocation_endpoint: `${origin}${REVOKE_PATH}`,
    scopes_supported: [SCOPE_READ, SCOPE_WRITE, "offline_access"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: "https://github.com/wesbos/freshbos/blob/main/docs/mcp.md",
  };
}

/** `WWW-Authenticate` for a 401 from /api/mcp: points the client at the resource metadata. */
export function mcpChallenge(origin: string, opts: { invalidToken?: boolean } = {}): string {
  const parts = [
    `resource_metadata="${origin}${PROTECTED_RESOURCE_PATH}"`,
    `scope="${SCOPE_READ} ${SCOPE_WRITE}"`,
  ];
  if (opts.invalidToken)
    parts.push(
      'error="invalid_token"',
      'error_description="The access token is invalid or expired"',
    );
  return `Bearer ${parts.join(", ")}`;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
    },
  });

/**
 * Answers the OAuth discovery requests, or returns null for any other path. Runs in the Worker
 * without touching the database.
 */
export function handleWellKnown(request: Request): Response | null {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/.well-known/")) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const isResource =
    path === PROTECTED_RESOURCE_PATH || path === `${PROTECTED_RESOURCE_PATH}${MCP_PATH}`;
  const isServer =
    path === AUTHORIZATION_SERVER_PATH || path === "/.well-known/openid-configuration";
  if (!isResource && !isServer) return null;
  if (request.method === "OPTIONS")
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
      },
    });
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD, OPTIONS" } });
  const origin = originOf(
    request.url,
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim(),
  );
  return json(isResource ? protectedResourceMetadata(origin) : authorizationServerMetadata(origin));
}
