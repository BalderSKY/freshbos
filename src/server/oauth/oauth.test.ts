/**
 * OAuth for the MCP endpoint, end to end through the real route handlers and Durable Object ops:
 * discovery, Dynamic Client Registration, Client ID Metadata Documents, the consent step, PKCE,
 * refresh rotation, revocation and the security checks around them. Simulates what Claude does
 * when a custom connector is added (https://claude.com/docs/connectors/building/authentication.md).
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { handleWellKnown } from "./metadata";

const ORIGIN = "https://books.example.com";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CIMD_URL = "https://claude.example.net/oauth/mcp-client-metadata";

type App = ReturnType<typeof createTestApp>;
let t: App | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

// The rate limiter is per process; give each request its own address unless a test needs one.
let ipCounter = 0;
const nextIp = () => `198.51.100.${(ipCounter++ % 250) + 1}`;

async function setupOwner(options: Parameters<typeof createTestApp>[1] = {}) {
  t = createTestApp({}, options);
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    { "cf-connecting-ip": nextIp() },
  );
  expect(res.status).toBe(200);
  return t;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function raw(app: App, path: string, init: RequestInit & { ip?: string } = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", init.ip ?? nextIp());
  const url = path.startsWith("http") ? path : `${ORIGIN}${path}`;
  const res = await app.app.request(url, { ...init, headers });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, json, headers: res.headers };
}

async function register(app: App, body: unknown, ip?: string) {
  return raw(app, "/api/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ip,
  });
}

async function tokenRequest(app: App, form: Record<string, string>, host = ORIGIN) {
  return raw(app, `${host}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
}

type AuthorizeOptions = {
  clientId: string;
  redirectUri?: string;
  challenge?: string;
  method?: string;
  scope?: string;
  state?: string;
  resource?: string;
};

function authorizeParams(o: AuthorizeOptions): Record<string, string> {
  const params: Record<string, string> = {
    response_type: "code",
    client_id: o.clientId,
    redirect_uri: o.redirectUri ?? CLAUDE_CALLBACK,
    code_challenge: o.challenge ?? pkce().challenge,
    code_challenge_method: o.method ?? "S256",
    state: o.state ?? "state-123",
    resource: o.resource ?? `${ORIGIN}/api/mcp`,
  };
  if (o.scope !== undefined) params.scope = o.scope;
  return params;
}

async function check(app: App, o: AuthorizeOptions) {
  const query = new URLSearchParams(authorizeParams(o)).toString();
  return app.request("GET", `/api/oauth/authorize?${query}`);
}

async function decide(app: App, o: AuthorizeOptions, approve = true, readOnly = false) {
  return app.request("POST", "/api/oauth/authorize", {
    ...authorizeParams(o),
    approve,
    readOnly,
  });
}

/** Registers a client the way Claude does (DCR) and returns its id. */
async function registerClaude(app: App, redirectUris = [CLAUDE_CALLBACK]) {
  const res = await register(app, {
    client_name: "Claude",
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  expect(res.status).toBe(201);
  return res.json.client_id as string;
}

/** Consent + code exchange. Returns the token response and the code. */
async function connect(
  app: App,
  clientId: string,
  opts: { readOnly?: boolean; scope?: string; redirectUri?: string } = {},
) {
  const { verifier, challenge } = pkce();
  const redirectUri = opts.redirectUri ?? CLAUDE_CALLBACK;
  const approved = await decide(
    app,
    { clientId, challenge, scope: opts.scope, redirectUri },
    true,
    opts.readOnly ?? false,
  );
  expect(approved.status).toBe(200);
  const redirect = new URL(approved.json.redirectTo);
  const code = redirect.searchParams.get("code")!;
  expect(code).toBeTruthy();
  const tokens = await tokenRequest(app, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: clientId,
    resource: `${ORIGIN}/api/mcp`,
  });
  expect(tokens.status).toBe(200);
  return { tokens: tokens.json, code, verifier, redirectUri };
}

async function mcp(app: App, token: string, body: unknown, host = ORIGIN) {
  return raw(app, `${host}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

const toolsList = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const toolNames = (res: { json: any }) =>
  (res.json.result.tools as Array<{ name: string }>).map((tool) => tool.name);

describe("OAuth discovery", () => {
  it("serves protected resource and authorization server metadata at the site root", async () => {
    const prm = handleWellKnown(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`))!;
    expect(prm.status).toBe(200);
    const resource = await prm.json();
    expect(resource).toMatchObject({
      resource: `${ORIGIN}/api/mcp`,
      authorization_servers: [ORIGIN],
      scopes_supported: ["mcp:read", "mcp:write"],
    });

    // Path-suffixed form (RFC 9728 §3.1) answers too.
    const suffixed = handleWellKnown(
      new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`),
    )!;
    expect((await suffixed.json()).resource).toBe(`${ORIGIN}/api/mcp`);

    const as = await handleWellKnown(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
    )!.json();
    expect(as).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/api/oauth/token`,
      registration_endpoint: `${ORIGIN}/api/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      grant_types_supported: ["authorization_code", "refresh_token"],
    });
    expect(as.scopes_supported).toContain("offline_access");

    expect(handleWellKnown(new Request(`${ORIGIN}/.well-known/security.txt`))).toBeNull();
    expect(handleWellKnown(new Request(`${ORIGIN}/api/mcp`))).toBeNull();
  });

  it("answers an unauthenticated MCP request with 401 and a resource_metadata pointer", async () => {
    const app = await setupOwner();
    const res = await raw(app, "/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate")!;
    expect(challenge).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
    );
    expect(challenge).not.toContain("invalid_token");

    const bad = await mcp(app, "fboa_not-a-real-token", toolsList);
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });
});

describe("OAuth authorization code flow (Dynamic Client Registration)", () => {
  it("connects like Claude: register, consent, exchange, call MCP, refresh with rotation", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    expect(clientId).toMatch(/^fbc_/);

    const { challenge } = pkce();
    const info = await check(app, { clientId, challenge });
    expect(info.status).toBe(200);
    expect(info.json).toMatchObject({
      ok: true,
      client: { name: "Claude", kind: "dcr", clientIdHost: null },
      redirectHost: "claude.ai",
      redirectIsLoopback: false,
      writeRequested: true,
    });

    const { tokens, code } = await connect(app, clientId);
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "mcp:read mcp:write",
    });
    expect(tokens.access_token).toMatch(/^fboa_/);
    expect(tokens.refresh_token).toMatch(/^fbor_/);

    // Codes and tokens are stored hashed, never in plain text.
    const dump = JSON.stringify([
      app.sqlite.prepare("SELECT * FROM oauth_codes").all(),
      app.sqlite.prepare("SELECT * FROM oauth_tokens").all(),
      app.sqlite.prepare("SELECT * FROM oauth_grants").all(),
    ]);
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);

    const listed = await mcp(app, tokens.access_token, toolsList);
    expect(listed.status).toBe(200);
    expect(toolNames(listed)).toContain("create_client");

    // Refresh rotates: a new pair, and the old refresh token stops working.
    const refreshed = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.refresh_token).not.toBe(tokens.refresh_token);
    expect(refreshed.json.access_token).not.toBe(tokens.access_token);
    expect(refreshed.headers.get("cache-control")).toBe("no-store");
    expect((await mcp(app, refreshed.json.access_token, toolsList)).status).toBe(200);

    // The app shows up in Settings → API & MCP Server.
    const apps = await app.request("GET", "/api/auth/connected-apps");
    expect(apps.status).toBe(200);
    expect(apps.json.data).toHaveLength(1);
    expect(apps.json.data[0]).toMatchObject({
      clientName: "Claude",
      redirectHost: "claude.ai",
      readOnly: false,
    });
    expect(apps.json.data[0].expiresAt).toBeTruthy();
  });

  it("detects refresh token reuse and revokes the whole connection", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const first = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(first.status).toBe(200);

    // The rotated-out token is presented again (e.g. it was stolen).
    const replay = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe("invalid_grant");

    // Both the attacker's and the legitimate client's tokens are dead now.
    expect((await mcp(app, first.json.access_token, toolsList)).status).toBe(401);
    const legit = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: first.json.refresh_token,
      client_id: clientId,
    });
    expect(legit.json.error).toBe("invalid_grant");
    expect((await app.request("GET", "/api/auth/connected-apps")).json.data).toHaveLength(0);
  });

  it("rejects a wrong PKCE verifier and burns the code", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { verifier, challenge } = pkce();
    const approved = await decide(app, { clientId, challenge });
    const code = new URL(approved.json.redirectTo).searchParams.get("code")!;

    const wrong = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: pkce().verifier,
      client_id: clientId,
    });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe("invalid_grant");

    const retry = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
    });
    expect(retry.json.error).toBe("invalid_grant");
  });

  it("requires S256 PKCE on the authorization request", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const plain = await check(app, { clientId, method: "plain" });
    expect(plain.json.ok).toBe(false);
    const redirect = new URL(plain.json.redirectTo);
    expect(redirect.origin + redirect.pathname).toBe(CLAUDE_CALLBACK);
    expect(redirect.searchParams.get("error")).toBe("invalid_request");
    expect(redirect.searchParams.get("state")).toBe("state-123");

    const missing = await check(app, { clientId, challenge: "" });
    expect(missing.json.ok).toBe(false);
    expect(new URL(missing.json.redirectTo).searchParams.get("error")).toBe("invalid_request");

    // An approval can't skip the check either.
    const approve = await decide(app, { clientId, method: "plain" });
    expect(new URL(approve.json.redirectTo).searchParams.get("code")).toBeNull();
  });

  it("only redirects to registered redirect URIs", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);

    for (const redirectUri of [
      "https://evil.example.org/api/mcp/auth_callback",
      "https://claude.ai/api/mcp/auth_callback/extra",
      "https://claude.ai/api/mcp/auth_callback?x=1",
      "http://localhost:4000/callback",
    ]) {
      const res = await check(app, { clientId, redirectUri });
      expect(res.json, redirectUri).toMatchObject({ ok: false, redirectTo: null });
      const approve = await decide(app, { clientId, redirectUri });
      expect(approve.status, redirectUri).toBe(400);
    }

    // The token request must repeat the exact redirect_uri of the authorization request.
    const { verifier, challenge } = pkce();
    const approved = await decide(app, { clientId, challenge });
    const code = new URL(approved.json.redirectTo).searchParams.get("code")!;
    const mismatch = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://claude.ai/other",
      code_verifier: verifier,
      client_id: clientId,
    });
    expect(mismatch.json.error).toBe("invalid_grant");
  });

  it("matches loopback redirects with any port, but the same host and path", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app, [
      "http://localhost/callback",
      "http://127.0.0.1/callback",
    ]);
    const ok = await check(app, { clientId, redirectUri: "http://localhost:51234/callback" });
    expect(ok.json).toMatchObject({
      ok: true,
      redirectHost: "localhost:51234",
      redirectIsLoopback: true,
    });
    expect(
      (await check(app, { clientId, redirectUri: "http://127.0.0.1:3118/callback" })).json.ok,
    ).toBe(true);
    for (const redirectUri of [
      "http://localhost:51234/other",
      "https://localhost:51234/callback",
      "http://localhost.evil.example/callback",
      "http://[::1]:5000/callback",
    ]) {
      expect((await check(app, { clientId, redirectUri })).json.ok, redirectUri).toBe(false);
    }
    const { tokens } = await connect(app, clientId, {
      redirectUri: "http://127.0.0.1:4567/callback",
    });
    expect(tokens.access_token).toMatch(/^fboa_/);
  });

  it("rejects a reused authorization code and revokes what it issued", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens, code, verifier } = await connect(app, clientId);
    const again = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
    });
    expect(again.status).toBe(400);
    expect(again.json.error).toBe("invalid_grant");
    expect((await mcp(app, tokens.access_token, toolsList)).status).toBe(401);
  });

  it("rejects codes used by another client or for another resource", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const otherId = await registerClaude(app);
    const { verifier, challenge } = pkce();
    const approved = await decide(app, { clientId, challenge });
    const code = new URL(approved.json.redirectTo).searchParams.get("code")!;
    const stolen = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      client_id: otherId,
    });
    expect(stolen.json.error).toBe("invalid_grant");

    const wrongResource = await check(app, {
      clientId,
      resource: "https://other.example.com/api/mcp",
    });
    expect(new URL(wrongResource.json.redirectTo).searchParams.get("error")).toBe("invalid_target");

    const tokenWrongResource = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: "fbor_x",
      client_id: clientId,
      resource: "https://other.example.com/api/mcp",
    });
    expect(tokenWrongResource.json.error).toBe("invalid_target");
  });

  it("sends the member back with access_denied when they cancel", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const denied = await decide(app, { clientId, state: "xyz" }, false);
    const redirect = new URL(denied.json.redirectTo);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe("xyz");
    expect(redirect.searchParams.get("code")).toBeNull();
  });

  it("rejects expired codes, access tokens and refresh tokens", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const past = new Date(Date.now() - 1000).toISOString();

    const { verifier, challenge } = pkce();
    const approved = await decide(app, { clientId, challenge });
    const code = new URL(approved.json.redirectTo).searchParams.get("code")!;
    app.sqlite.prepare("UPDATE oauth_codes SET expires_at = ?").run(past);
    const expiredCode = await tokenRequest(app, {
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
    });
    expect(expiredCode.json.error).toBe("invalid_grant");

    const { tokens } = await connect(app, clientId);
    app.sqlite.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE kind = 'access'").run(past);
    const expiredAccess = await mcp(app, tokens.access_token, toolsList);
    expect(expiredAccess.status).toBe(401);
    expect(expiredAccess.headers.get("www-authenticate")).toContain('error="invalid_token"');

    app.sqlite.prepare("UPDATE oauth_tokens SET expires_at = ? WHERE kind = 'refresh'").run(past);
    const expiredRefresh = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(expiredRefresh.json.error).toBe("invalid_grant");
  });

  it("validates token requests", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    expect(
      (await tokenRequest(app, { grant_type: "password", client_id: clientId })).json.error,
    ).toBe("unsupported_grant_type");
    expect(
      (await tokenRequest(app, { grant_type: "client_credentials", client_id: clientId })).json
        .error,
    ).toBe("unsupported_grant_type");
    const noClient = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: "x" });
    expect(noClient.status).toBe(401);
    expect(noClient.json.error).toBe("invalid_client");
    expect(
      (await tokenRequest(app, { grant_type: "authorization_code", client_id: clientId })).json
        .error,
    ).toBe("invalid_request");
    expect(
      (
        await tokenRequest(app, {
          grant_type: "refresh_token",
          refresh_token: "fbor_unknown",
          client_id: clientId,
        })
      ).json.error,
    ).toBe("invalid_grant");
  });
});

describe("OAuth access tokens", () => {
  it("read-only consent blocks write tools", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId, { readOnly: true });
    expect(tokens.scope).toBe("mcp:read");
    const names = toolNames(await mcp(app, tokens.access_token, toolsList));
    expect(names).toContain("list_clients");
    expect(names).not.toContain("create_client");
    const write = await mcp(app, tokens.access_token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "create_client", arguments: { data: { organization: "Nope Inc." } } },
    });
    expect(write.json.result.isError).toBe(true);
    expect(write.json.result.content[0].text).toMatch(/read-only/i);

    // A client that asks only for mcp:read is read-only even if the box wasn't ticked.
    const readScope = await connect(app, clientId, { scope: "mcp:read" });
    expect(readScope.tokens.scope).toBe("mcp:read");
    expect(toolNames(await mcp(app, readScope.tokens.access_token, toolsList))).not.toContain(
      "create_client",
    );
  });

  it("only work on the MCP endpoint of the host they were issued for", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const auth = { Authorization: `Bearer ${tokens.access_token}`, Cookie: "" };
    expect((await app.request("GET", "/api/business-profile", undefined, auth)).status).toBe(401);
    expect(
      (await app.request("GET", "/api/auth/session", undefined, auth)).json.authenticated,
    ).not.toBe(true);
    expect((await app.request("POST", "/api/auth/tokens", { name: "Nested" }, auth)).status).toBe(
      401,
    );
    expect((await app.request("GET", "/api/auth/connected-apps", undefined, auth)).status).toBe(
      401,
    );
    // Same token, another host name for this deployment: not its audience.
    expect(
      (await mcp(app, tokens.access_token, toolsList, "https://other.example.com")).status,
    ).toBe(401);
    // Refresh tokens are not access tokens.
    expect((await mcp(app, tokens.refresh_token, toolsList)).status).toBe(401);
  });

  it("disconnecting an app in Settings revokes its tokens at once", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const apps = await app.request("GET", "/api/auth/connected-apps");
    const id = apps.json.data[0].id;
    expect((await app.request("DELETE", `/api/auth/connected-apps/${id}`)).status).toBe(200);
    expect((await mcp(app, tokens.access_token, toolsList)).status).toBe(401);
    const refresh = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refresh.json.error).toBe("invalid_grant");
    expect((await app.request("DELETE", `/api/auth/connected-apps/${id}`)).status).toBe(404);
  });

  it("the revocation endpoint ends the connection", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const res = await raw(app, "/api/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refresh_token, client_id: clientId }).toString(),
    });
    expect(res.status).toBe(200);
    expect((await mcp(app, tokens.access_token, toolsList)).status).toBe(401);
  });

  it("act as the member who approved, and members can't see or revoke each other's apps", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const owner = await connect(app, clientId);
    const ownerCookie = app.getCookie();
    const ownerApps = (await app.request("GET", "/api/auth/connected-apps")).json.data;

    const invited = await app.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Dev",
      email: "casey@example.com",
      role: "contractor",
    });
    expect(invited.status).toBe(201);
    const inviteToken = new URL(invited.json.inviteUrl).searchParams.get("reset")!;
    app.setCookie("");
    const accepted = await app.request("POST", "/api/auth/reset-password", {
      token: inviteToken,
      password: "ContractorPassword123!",
    });
    expect(accepted.status).toBe(200);

    expect((await app.request("GET", "/api/auth/connected-apps")).json.data).toEqual([]);
    expect(
      (await app.request("DELETE", `/api/auth/connected-apps/${ownerApps[0].id}`)).status,
    ).toBe(404);
    expect((await mcp(app, owner.tokens.access_token, toolsList)).status).toBe(200);

    // The contractor's own connection has the contractor's permissions, not the owner's.
    const contractor = await connect(app, clientId);
    const names = toolNames(await mcp(app, contractor.tokens.access_token, toolsList));
    expect(names).toContain("list_time_entries");
    expect(names).not.toContain("run_report");
    const report = await mcp(app, contractor.tokens.access_token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "run_report", arguments: { type: "profit-loss" } },
    });
    expect(report.json.result.isError).toBe(true);

    // A refresh token can't be redeemed for another member's connection by another client.
    const otherClient = await registerClaude(app);
    const crossClient = await tokenRequest(app, {
      grant_type: "refresh_token",
      refresh_token: owner.tokens.refresh_token,
      client_id: otherClient,
    });
    expect(crossClient.json.error).toBe("invalid_grant");

    app.setCookie(ownerCookie);
    expect((await app.request("GET", "/api/auth/connected-apps")).json.data).toHaveLength(1);
  });

  it("personal access tokens can't approve OAuth requests or manage connected apps", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const pat = (await app.request("POST", "/api/auth/tokens", { name: "PAT" })).json.token;
    const auth = { Authorization: `Bearer ${pat}`, Cookie: "" };
    const res = await app.request(
      "POST",
      "/api/oauth/authorize",
      { ...authorizeParams({ clientId }), approve: true, readOnly: false },
      auth,
    );
    expect(res.status).toBe(403);
    expect((await app.request("GET", "/api/auth/connected-apps", undefined, auth)).status).toBe(
      403,
    );
    // The consent step needs a signed-in member.
    app.setCookie("");
    expect((await check(app, { clientId })).status).toBe(401);
  });

  it("a suspended or removed member's connections stop working", async () => {
    const app = await setupOwner();
    const clientId = await registerClaude(app);
    const { tokens } = await connect(app, clientId);
    const userSourceId = (
      app.sqlite.prepare("SELECT user_source_id FROM oauth_grants").get() as {
        user_source_id: string;
      }
    ).user_source_id;
    const { deleteUserAuthData } = await import("../services/auth-store");
    deleteUserAuthData(app.sqlite, userSourceId);
    expect((await mcp(app, tokens.access_token, toolsList)).status).toBe(401);
  });
});

describe("Dynamic Client Registration", () => {
  it("registers public clients only, with safe redirect URIs", async () => {
    const app = await setupOwner();
    const ok = await register(app, {
      client_name: "Claude Code",
      redirect_uris: ["http://localhost/callback", "cursor://anysphere.cursor-mcp/oauth/callback"],
      token_endpoint_auth_method: "client_secret_basic",
    });
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({
      client_name: "Claude Code",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    expect(ok.json.client_secret).toBeUndefined();

    for (const redirect_uris of [
      [],
      ["javascript:alert(1)"],
      ["data:text/html,hi"],
      ["http://evil.example.org/callback"],
      ["https://claude.ai/cb#frag"],
      ["file:///etc/passwd"],
      ["not a url"],
    ]) {
      const res = await register(app, { client_name: "Bad", redirect_uris });
      expect(res.status, JSON.stringify(redirect_uris)).toBe(400);
      expect(res.json.error).toMatch(/invalid_redirect_uri|invalid_client_metadata/);
    }
    expect(
      (
        await register(app, {
          redirect_uris: [CLAUDE_CALLBACK],
          grant_types: ["client_credentials"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await register(app, {
          redirect_uris: [CLAUDE_CALLBACK],
          token_endpoint_auth_method: "private_key_jwt",
        })
      ).status,
    ).toBe(400);
    const notJson = await raw(app, "/api/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(notJson.status).toBe(400);
  });

  it("strips hidden characters from client names", async () => {
    const app = await setupOwner();
    const res = await register(app, {
      client_name: `Cla​ude‮ \n Desktop`,
      redirect_uris: [CLAUDE_CALLBACK],
    });
    expect(res.json.client_name).toBe("Claude Desktop");
  });

  it("rate limits registrations per address", async () => {
    const app = await setupOwner();
    const ip = "203.0.113.77";
    for (let i = 0; i < 10; i++) {
      expect((await register(app, { redirect_uris: [CLAUDE_CALLBACK] }, ip)).status).toBe(201);
    }
    const limited = await register(app, { redirect_uris: [CLAUDE_CALLBACK] }, ip);
    expect(limited.status).toBe(429);
    expect((await register(app, { redirect_uris: [CLAUDE_CALLBACK] }, "203.0.113.78")).status).toBe(
      201,
    );
  });

  it("removes registrations nobody used", async () => {
    const app = await setupOwner();
    const used = await registerClaude(app);
    await connect(app, used);
    const unused = await registerClaude(app);
    app.sqlite
      .prepare("UPDATE oauth_clients SET created_at = ?")
      .run(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString());
    const { purgeExpiredOAuthRows } = await import("./store");
    purgeExpiredOAuthRows(app.sqlite);
    const ids = (
      app.sqlite.prepare("SELECT client_id FROM oauth_clients").all() as Array<{
        client_id: string;
      }>
    ).map((r) => r.client_id);
    expect(ids).toContain(used);
    expect(ids).not.toContain(unused);
  });
});

describe("Client ID Metadata Documents", () => {
  const claudeDoc = {
    client_id: CIMD_URL,
    client_name: "Claude",
    client_uri: "https://claude.example.net",
    redirect_uris: [CLAUDE_CALLBACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };

  function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
    return vi.fn(async (url: string, init?: RequestInit) => handler(url, init));
  }

  const jsonDoc = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json", ...headers },
    });

  it("fetches the document, shows its host on consent, and completes the flow", async () => {
    const fetch = fakeFetch(() => jsonDoc(claudeDoc, { "Cache-Control": "max-age=3600" }));
    const app = await setupOwner({ fetch });
    const info = await check(app, { clientId: CIMD_URL });
    expect(info.json).toMatchObject({
      ok: true,
      client: { name: "Claude", kind: "cimd", clientIdHost: "claude.example.net" },
      redirectHost: "claude.ai",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = fetch.mock.calls[0]!;
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeDefined();

    const { tokens } = await connect(app, CIMD_URL);
    expect((await mcp(app, tokens.access_token, toolsList)).status).toBe(200);
    // Cached: no second fetch while the copy is fresh.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses client_id URLs that could reach internal hosts, without fetching them", async () => {
    const fetch = fakeFetch(() => jsonDoc(claudeDoc));
    const app = await setupOwner({ fetch });
    for (const clientId of [
      "http://claude.example.net/oauth/meta",
      "https://127.0.0.1/meta",
      "https://10.0.0.5/meta",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/meta",
      "https://2130706433/meta",
      "https://localhost/meta",
      "https://metadata.internal/meta",
      "https://printer.local/meta",
      "https://intranet/meta",
      "https://claude.example.net",
      "https://claude.example.net/",
      "https://user:pass@claude.example.net/meta",
      "https://claude.example.net:8443/meta",
      "https://claude.example.net/meta#frag",
      `${ORIGIN}/api/oauth/register`,
    ]) {
      const res = await check(app, { clientId });
      expect(res.json, clientId).toMatchObject({
        ok: false,
        error: "invalid_client",
        redirectTo: null,
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects bad documents: redirects, wrong client_id, too large, not JSON, unsafe redirect URIs, timeouts", async () => {
    const cases: Array<[string, () => Response | Promise<Response>]> = [
      [
        "redirect",
        () => new Response(null, { status: 302, headers: { Location: "https://10.0.0.1/" } }),
      ],
      ["404", () => new Response("nope", { status: 404 })],
      ["mismatch", () => jsonDoc({ ...claudeDoc, client_id: "https://evil.example.org/meta" })],
      ["no name", () => jsonDoc({ ...claudeDoc, client_name: "" })],
      ["huge", () => jsonDoc({ ...claudeDoc, padding: "x".repeat(20_000) })],
      [
        "huge-declared",
        () =>
          new Response("{}", {
            headers: { "Content-Type": "application/json", "Content-Length": "999999" },
          }),
      ],
      ["html", () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } })],
      ["broken json", () => new Response("{", { headers: { "Content-Type": "application/json" } })],
      ["unsafe redirect", () => jsonDoc({ ...claudeDoc, redirect_uris: ["javascript:alert(1)"] })],
      [
        "confidential",
        () => jsonDoc({ ...claudeDoc, token_endpoint_auth_method: "private_key_jwt" }),
      ],
      [
        "timeout",
        () => Promise.reject(new DOMException("The operation was aborted", "TimeoutError")),
      ],
    ];
    for (const [label, respond] of cases) {
      const app = await setupOwner({ fetch: fakeFetch(respond) });
      const res = await check(app, { clientId: CIMD_URL });
      expect(res.json, label).toMatchObject({
        ok: false,
        error: "invalid_client",
        redirectTo: null,
      });
      app.close();
      t = undefined;
    }
  });

  it("requires the requested redirect_uri to be listed in the document", async () => {
    const app = await setupOwner({ fetch: fakeFetch(() => jsonDoc(claudeDoc)) });
    const res = await check(app, {
      clientId: CIMD_URL,
      redirectUri: "https://evil.example.org/callback",
    });
    expect(res.json).toMatchObject({ ok: false, redirectTo: null });
  });
});
