/**
 * OAuth 2.1 authorization server for the MCP endpoint, so Claude (web, desktop, mobile) and other
 * MCP clients can connect with sign-in instead of a pasted token. See docs/mcp.md.
 *
 *   GET  /api/oauth/authorize   checks an authorization request for the consent page (/oauth/authorize)
 *   POST /api/oauth/authorize   the signed-in member approves or denies; returns where to redirect
 *   POST /api/oauth/token       authorization_code (PKCE S256) and refresh_token (rotated) grants
 *   POST /api/oauth/register    Dynamic Client Registration (RFC 7591), public clients only
 *   POST /api/oauth/revoke      token revocation (RFC 7009)
 *   GET/DELETE /api/auth/connected-apps[/:id]   Settings → API & MCP Server
 *
 * Access tokens act as the member who approved them, with their role and module permissions, like
 * personal access tokens (src/server/ops/execute.ts), and only work on /api/mcp.
 */
import { z } from "zod";
import {
  OAuthClientError,
  isLoopbackRedirect,
  matchRedirectUri,
  parseRegistration,
  resolveClient,
} from "../oauth/clients";
import type { Fetcher } from "../oauth/clients";
import { mcpResource, normalizeResource, originOf } from "../oauth/metadata";
import {
  SCOPE_READ,
  SCOPE_WRITE,
  countDynamicClients,
  createAuthorizationCode,
  exchangeAuthorizationCode,
  listConnectedApps,
  redirectHostOf,
  refreshTokens,
  registerDynamicClient,
  revokeByToken,
  revokeConnectedApp,
} from "../oauth/store";
import type { OAuthClient } from "../oauth/store";
import { rateLimit } from "../services/auth-store";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** A hard cap on stored dynamic registrations (unused ones are purged after a day). */
export const MAX_DYNAMIC_CLIENTS = 2000;
export const REGISTER_LIMIT_PER_IP_PER_HOUR = 10;

const str = (max: number) => z.string().max(max).optional();

export const AuthorizeParams = z.object({
  response_type: str(50),
  client_id: str(2000),
  redirect_uri: str(2000),
  code_challenge: str(200),
  code_challenge_method: str(20),
  scope: str(1000),
  state: str(4000),
  resource: str(2000),
});
export type AuthorizeParams = z.infer<typeof AuthorizeParams>;

export const DecideInput = AuthorizeParams.extend({
  approve: z.boolean(),
  readOnly: z.boolean().default(false),
});

/** Token, registration and revocation responses: the route sends `body` with `status` as-is. */
export type OAuthHttpResult = { status: number; body: Record<string, unknown> };

function requestOrigin(ctx: OpContext): string {
  return originOf(ctx.request.url, ctx.request.forwardedProto);
}

function fetcherOf(ctx: OpContext): Fetcher {
  return ctx.services.fetch ?? ((input, init) => fetch(input, init));
}

type Scopes = { scope: string; writeRequested: boolean };

/** Known scopes from the request; no scope (or only ones we don't know) means read and write. */
function parseScopes(raw: string | undefined): Scopes {
  const requested = new Set((raw ?? "").split(/\s+/).filter(Boolean));
  const known = [SCOPE_READ, SCOPE_WRITE].filter((s) => requested.has(s));
  if (known.length === 0) return { scope: `${SCOPE_READ} ${SCOPE_WRITE}`, writeRequested: true };
  return {
    scope: requested.has(SCOPE_WRITE) ? `${SCOPE_READ} ${SCOPE_WRITE}` : SCOPE_READ,
    writeRequested: requested.has(SCOPE_WRITE),
  };
}

function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

type ValidRequest = {
  ok: true;
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  scopes: Scopes;
  resource: string;
  state: string | undefined;
  origin: string;
};

type InvalidRequest = {
  ok: false;
  error: string;
  description: string;
  /** Where to send the browser with the error, once the redirect URI is known to be the client's. */
  redirectTo: string | null;
};

/** Validates an authorization request (RFC 6749 §4.1.1, OAuth 2.1, RFC 8707 resource). */
async function validateAuthorizeRequest(
  ctx: OpContext,
  params: AuthorizeParams,
): Promise<ValidRequest | InvalidRequest> {
  const origin = requestOrigin(ctx);
  // Errors about the client or redirect URI are shown to the member, never redirected (§4.1.2.1).
  let client: OAuthClient;
  try {
    client = await resolveClient(ctx.sqlite, fetcherOf(ctx), params.client_id ?? "", origin);
  } catch (err) {
    if (err instanceof OAuthClientError)
      return { ok: false, error: "invalid_client", description: err.message, redirectTo: null };
    throw err;
  }
  const redirectUri = params.redirect_uri ?? "";
  if (!redirectUri)
    return {
      ok: false,
      error: "invalid_request",
      description: "redirect_uri is required",
      redirectTo: null,
    };
  if (!matchRedirectUri(client.redirectUris, redirectUri))
    return {
      ok: false,
      error: "invalid_request",
      description: "redirect_uri is not registered for this app",
      redirectTo: null,
    };

  const fail = (error: string, description: string): InvalidRequest => ({
    ok: false,
    error,
    description,
    redirectTo: redirectWith(redirectUri, {
      error,
      error_description: description,
      state: params.state,
      iss: origin,
    }),
  });
  if (params.response_type !== "code")
    return fail("unsupported_response_type", "Only response_type=code is supported");
  if (!params.code_challenge) return fail("invalid_request", "code_challenge (PKCE) is required");
  if (params.code_challenge_method !== "S256")
    return fail("invalid_request", "code_challenge_method must be S256");
  if (!/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge))
    return fail("invalid_request", "code_challenge is not a valid S256 challenge");
  const resource = mcpResource(origin);
  if (params.resource !== undefined && normalizeResource(params.resource) !== resource)
    return fail("invalid_target", "resource must be this server's MCP endpoint");

  return {
    ok: true,
    client,
    redirectUri,
    codeChallenge: params.code_challenge,
    scopes: parseScopes(params.scope),
    resource,
    state: params.state,
    origin,
  };
}

function requireBrowserSession(ctx: OpContext) {
  const auth = ctx.session!;
  if (auth.apiTokenId || auth.oauthGrantId)
    throw new OpError(403, "Connected apps can only be managed from a signed-in session");
  return auth;
}

/** GET /api/oauth/authorize: what the consent page shows (or the error to show / redirect to). */
export const authorizeCheck = defineOp({
  access: "session",
  input: AuthorizeParams,
  run: async (ctx, params) => {
    const auth = requireBrowserSession(ctx);
    if (!rateLimit(`oauth-authorize:${auth.userSourceId}`, 30, MINUTE))
      throw new OpError(429, "Too many requests. Try again in a minute.");
    const checked = await validateAuthorizeRequest(ctx, params);
    if (!checked.ok) return checked;
    const { client, redirectUri, scopes } = checked;
    let clientIdHost: string | null = null;
    if (client.kind === "cimd") clientIdHost = new URL(client.clientId).host;
    return {
      ok: true as const,
      client: {
        name: client.clientName,
        kind: client.kind,
        clientIdHost,
        clientUri: client.clientUri,
      },
      redirectHost: redirectHostOf(redirectUri),
      redirectIsLoopback: isLoopbackRedirect(redirectUri),
      redirectIsNative: !/^https?:/.test(redirectUri),
      writeRequested: scopes.writeRequested,
      member: {
        name: auth.member.fullName,
        email: auth.member.email,
        role: auth.member.roleLabel,
      },
    };
  },
});

/** POST /api/oauth/authorize: approve (mint a code) or deny; the page then redirects the browser. */
export const authorizeDecide = defineOp({
  access: "session",
  input: DecideInput,
  run: async (ctx, input) => {
    const auth = requireBrowserSession(ctx);
    const checked = await validateAuthorizeRequest(ctx, input);
    if (!checked.ok) {
      if (!checked.redirectTo) throw new OpError(400, checked.description);
      return { redirectTo: checked.redirectTo };
    }
    const { client, redirectUri, scopes, state, origin } = checked;
    if (!input.approve) {
      return {
        redirectTo: redirectWith(redirectUri, {
          error: "access_denied",
          error_description: "The request was denied",
          state,
          iss: origin,
        }),
      };
    }
    const readOnly = input.readOnly || !scopes.writeRequested;
    const code = createAuthorizationCode(ctx.sqlite, {
      clientId: client.clientId,
      userSourceId: auth.userSourceId,
      redirectUri,
      codeChallenge: checked.codeChallenge,
      scope: readOnly ? SCOPE_READ : `${SCOPE_READ} ${SCOPE_WRITE}`,
      readOnly,
      resource: checked.resource,
    });
    ctx.services.recordEvent("auth.oauth.authorize", "auth-api", {
      userSourceId: auth.userSourceId,
      clientName: client.clientName,
      redirectHost: redirectHostOf(redirectUri),
      readOnly,
    });
    return { redirectTo: redirectWith(redirectUri, { code, state, iss: origin }) };
  },
});

export const TokenInput = z.record(z.string(), z.string().max(4000));

function oauthError(status: number, error: string, description: string): OAuthHttpResult {
  return { status, body: { error, error_description: description } };
}

/** POST /api/oauth/token. */
export const token = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, params): OAuthHttpResult => {
    if (!rateLimit(`oauth-token:${ctx.request.clientIp}`, 60, MINUTE))
      return oauthError(429, "slow_down", "Too many token requests");
    const clientId = params.client_id ?? "";
    if (!clientId) return oauthError(401, "invalid_client", "client_id is required");
    let resource: string | null = null;
    if (params.resource !== undefined) {
      resource = normalizeResource(params.resource);
      if (resource !== mcpResource(requestOrigin(ctx)))
        return oauthError(400, "invalid_target", "resource must be this server's MCP endpoint");
    }
    let result;
    if (params.grant_type === "authorization_code") {
      if (!params.code || !params.redirect_uri || !params.code_verifier)
        return oauthError(
          400,
          "invalid_request",
          "code, redirect_uri and code_verifier are required",
        );
      result = exchangeAuthorizationCode(ctx.sqlite, {
        code: params.code,
        clientId,
        redirectUri: params.redirect_uri,
        codeVerifier: params.code_verifier,
        resource,
      });
    } else if (params.grant_type === "refresh_token") {
      if (!params.refresh_token)
        return oauthError(400, "invalid_request", "refresh_token is required");
      result = refreshTokens(ctx.sqlite, {
        refreshToken: params.refresh_token,
        clientId,
        resource,
      });
    } else {
      return oauthError(
        400,
        "unsupported_grant_type",
        "Supported grant types: authorization_code, refresh_token",
      );
    }
    if (!result.ok) return oauthError(400, result.error, result.description);
    return { status: 200, body: result.tokens };
  },
});

/** POST /api/oauth/register: Dynamic Client Registration for public clients. */
export const register = defineOp({
  access: "public",
  input: z.object({ body: z.unknown() }),
  run: (ctx, { body }): OAuthHttpResult => {
    if (!rateLimit(`oauth-register:${ctx.request.clientIp}`, REGISTER_LIMIT_PER_IP_PER_HOUR, HOUR))
      return oauthError(
        429,
        "too_many_requests",
        "Too many client registrations. Try again later.",
      );
    let parsed;
    try {
      parsed = parseRegistration(body);
    } catch (err) {
      if (err instanceof OAuthClientError) return oauthError(400, err.error, err.message);
      throw err;
    }
    if (countDynamicClients(ctx.sqlite) >= MAX_DYNAMIC_CLIENTS)
      return oauthError(429, "too_many_requests", "Too many registered clients. Try again later.");
    const client = registerDynamicClient(ctx.sqlite, parsed);
    return {
      status: 201,
      body: {
        client_id: client.clientId,
        client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
        client_name: client.clientName,
        ...(client.clientUri ? { client_uri: client.clientUri } : {}),
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    };
  },
});

/** POST /api/oauth/revoke (RFC 7009): always 200, even for unknown tokens. */
export const revoke = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, params): OAuthHttpResult => {
    if (!rateLimit(`oauth-revoke:${ctx.request.clientIp}`, 60, MINUTE))
      return oauthError(429, "slow_down", "Too many requests");
    if (params.token) revokeByToken(ctx.sqlite, params.token, params.client_id || null);
    return { status: 200, body: {} };
  },
});

/** GET /api/auth/connected-apps: the signed-in member's OAuth connections. */
export const listApps = defineOp({
  access: "session",
  run: (ctx) => {
    const auth = requireBrowserSession(ctx);
    return { data: listConnectedApps(ctx.sqlite, auth.userSourceId) };
  },
});

/** DELETE /api/auth/connected-apps/:id: disconnects an app right away. */
export const revokeApp = defineOp({
  access: "session",
  input: z.object({ id: z.string().min(1).max(100) }),
  run: (ctx, { id }) => {
    const auth = requireBrowserSession(ctx);
    if (!revokeConnectedApp(ctx.sqlite, auth.userSourceId, id))
      throw new OpError(404, "Connected app not found");
    ctx.services.recordEvent("auth.oauth.revoke", "auth-api", {
      userSourceId: auth.userSourceId,
      grantId: id,
    });
    return { ok: true as const };
  },
});

export const oauthOps = {
  "oauth.authorizeCheck": authorizeCheck,
  "oauth.authorizeDecide": authorizeDecide,
  "oauth.token": token,
  "oauth.register": register,
  "oauth.revoke": revoke,
  "oauth.apps.list": listApps,
  "oauth.apps.revoke": revokeApp,
};
