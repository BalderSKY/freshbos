/**
 * OAuth 2.1 authorization server storage for the MCP endpoint (docs/mcp.md): registered clients
 * (Dynamic Client Registration and cached Client ID Metadata Documents), grants ("connected apps"),
 * authorization codes and access/refresh tokens.
 *
 * Everything lives in the database Durable Object's SQLite, next to sessions and personal access
 * tokens, and the tables are created at startup like the other auth tables (`ensureOAuthTables`), so
 * no migration or extra binding is needed. Codes and tokens are stored as SHA-256 hashes only.
 *
 * The Durable Object runs one op at a time and these functions never await, so each
 * read-check-write sequence below (code redemption, refresh rotation) is atomic.
 */
import { createHash } from "node:crypto";
import { randomToken, safeEqual, sha256Hex } from "../security/passwords";
import type { SqlLike } from "../services/auth-store";

export const OAUTH_ACCESS_TOKEN_PREFIX = "fboa_";
export const OAUTH_REFRESH_TOKEN_PREFIX = "fbor_";
export const OAUTH_CLIENT_ID_PREFIX = "fbc_";

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
/** A refresh token lives this long after it is issued; each refresh issues a new one. */
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
/** Unused dynamically registered clients are removed after this long. */
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
const GRANT_LAST_USED_THROTTLE_MS = 60_000;

export const SCOPE_READ = "mcp:read";
export const SCOPE_WRITE = "mcp:write";
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE] as const;

/** Backups leave these out: grants and tokens are credentials, clients are re-registered on demand. */
export const OAUTH_TABLES = ["oauth_clients", "oauth_codes", "oauth_grants", "oauth_tokens"];

const DDL = [
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    client_name TEXT NOT NULL,
    client_uri TEXT,
    redirect_uris TEXT NOT NULL,
    created_at TEXT NOT NULL,
    fetched_at TEXT,
    cache_until TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_source_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scope TEXT NOT NULL,
    read_only INTEGER NOT NULL,
    resource TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    grant_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_grants (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    user_source_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    read_only INTEGER NOT NULL,
    resource TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_grants_user_idx ON oauth_grants(user_source_id)`,
  `CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_tokens_grant_idx ON oauth_tokens(grant_id)`,
];

export function ensureOAuthTables(sqlite: SqlLike): void {
  for (const ddl of DDL) sqlite.exec(ddl);
}

const nowIso = () => new Date().toISOString();
const isPast = (iso: string | null | undefined) => !iso || !(Date.parse(iso) > Date.now());

/** PKCE S256: BASE64URL(SHA256(code_verifier)) compared in constant time. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  // RFC 7636 §4.1: 43-128 characters from the unreserved set.
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return safeEqual(computed, challenge);
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export type OAuthClientKind = "dcr" | "cimd";

export type OAuthClient = {
  clientId: string;
  kind: OAuthClientKind;
  clientName: string;
  clientUri: string | null;
  redirectUris: string[];
  createdAt: string;
  /** For metadata documents: the cached copy is fresh until then. */
  cacheUntil: string | null;
};

type ClientRow = {
  client_id: string;
  kind: OAuthClientKind;
  client_name: string;
  client_uri: string | null;
  redirect_uris: string;
  created_at: string;
  cache_until: string | null;
};

function toClient(row: ClientRow): OAuthClient {
  let redirectUris: string[] = [];
  try {
    const parsed = JSON.parse(row.redirect_uris);
    if (Array.isArray(parsed)) redirectUris = parsed.filter((u) => typeof u === "string");
  } catch {
    redirectUris = [];
  }
  return {
    clientId: row.client_id,
    kind: row.kind,
    clientName: row.client_name,
    clientUri: row.client_uri,
    redirectUris,
    createdAt: row.created_at,
    cacheUntil: row.cache_until,
  };
}

export function getClient(sqlite: SqlLike, clientId: string): OAuthClient | null {
  if (!clientId || clientId.length > 2048) return null;
  const row = sqlite
    .prepare(
      "SELECT client_id, kind, client_name, client_uri, redirect_uris, created_at, cache_until FROM oauth_clients WHERE client_id = ?",
    )
    .get(clientId) as ClientRow | undefined;
  return row ? toClient(row) : null;
}

export function countDynamicClients(sqlite: SqlLike): number {
  const row = sqlite.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE kind = 'dcr'").get() as
    | { n?: number }
    | undefined;
  return Number(row?.n ?? 0);
}

export function registerDynamicClient(
  sqlite: SqlLike,
  input: { clientName: string; clientUri: string | null; redirectUris: string[] },
): OAuthClient {
  const clientId = `${OAUTH_CLIENT_ID_PREFIX}${randomToken(16)}`;
  const createdAt = nowIso();
  sqlite
    .prepare(
      "INSERT INTO oauth_clients (client_id, kind, client_name, client_uri, redirect_uris, created_at) VALUES (?, 'dcr', ?, ?, ?, ?)",
    )
    .run(
      clientId,
      input.clientName,
      input.clientUri,
      JSON.stringify(input.redirectUris),
      createdAt,
    );
  return {
    clientId,
    kind: "dcr",
    clientName: input.clientName,
    clientUri: input.clientUri,
    redirectUris: input.redirectUris,
    createdAt,
    cacheUntil: null,
  };
}

/** Saves (or refreshes) the cached copy of a client's metadata document. */
export function saveMetadataDocumentClient(
  sqlite: SqlLike,
  input: {
    clientId: string;
    clientName: string;
    clientUri: string | null;
    redirectUris: string[];
    cacheUntil: string;
  },
): OAuthClient {
  const now = nowIso();
  sqlite
    .prepare(
      `INSERT INTO oauth_clients (client_id, kind, client_name, client_uri, redirect_uris, created_at, fetched_at, cache_until)
       VALUES (?, 'cimd', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, client_uri = excluded.client_uri,
         redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at, cache_until = excluded.cache_until`,
    )
    .run(
      input.clientId,
      input.clientName,
      input.clientUri,
      JSON.stringify(input.redirectUris),
      now,
      now,
      input.cacheUntil,
    );
  return getClient(sqlite, input.clientId)!;
}

// ---------------------------------------------------------------------------
// Authorization codes
// ---------------------------------------------------------------------------

export type CodeRequest = {
  clientId: string;
  userSourceId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  readOnly: boolean;
  resource: string;
};

export function createAuthorizationCode(sqlite: SqlLike, input: CodeRequest): string {
  const code = randomToken(32);
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, user_source_id, redirect_uri, code_challenge, scope, read_only, resource, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sha256Hex(code),
      input.clientId,
      input.userSourceId,
      input.redirectUri,
      input.codeChallenge,
      input.scope,
      input.readOnly ? 1 : 0,
      input.resource,
      new Date(now).toISOString(),
      new Date(now + AUTHORIZATION_CODE_TTL_MS).toISOString(),
    );
  return code;
}

type CodeRow = {
  client_id: string;
  user_source_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  read_only: number;
  resource: string;
  expires_at: string;
  used_at: string | null;
  grant_id: string | null;
};

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

export type ExchangeResult =
  | { ok: true; tokens: TokenResponse; grantId: string }
  | { ok: false; error: "invalid_grant" | "invalid_target"; description: string };

function issueTokens(sqlite: SqlLike, grantId: string, scope: string): TokenResponse {
  const access = `${OAUTH_ACCESS_TOKEN_PREFIX}${randomToken(32)}`;
  const refresh = `${OAUTH_REFRESH_TOKEN_PREFIX}${randomToken(32)}`;
  const now = Date.now();
  const insert = sqlite.prepare(
    "INSERT INTO oauth_tokens (token_hash, grant_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  );
  const createdAt = new Date(now).toISOString();
  insert.run(
    sha256Hex(access),
    grantId,
    "access",
    createdAt,
    new Date(now + ACCESS_TOKEN_TTL_MS).toISOString(),
  );
  insert.run(
    sha256Hex(refresh),
    grantId,
    "refresh",
    createdAt,
    new Date(now + REFRESH_TOKEN_TTL_MS).toISOString(),
  );
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refresh_token: refresh,
    scope,
  };
}

/**
 * Redeems an authorization code (RFC 6749 §4.1.3 + PKCE). A code works once: presenting it again
 * revokes the grant it created (OAuth 2.1 §4.1.3), since one of the two requests is an attacker's.
 */
export function exchangeAuthorizationCode(
  sqlite: SqlLike,
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string | null;
  },
): ExchangeResult {
  const invalid = (description: string): ExchangeResult => ({
    ok: false,
    error: "invalid_grant",
    description,
  });
  if (!input.code || input.code.length > 200) return invalid("Invalid authorization code");
  const codeHash = sha256Hex(input.code);
  const row = sqlite
    .prepare(
      "SELECT client_id, user_source_id, redirect_uri, code_challenge, scope, read_only, resource, expires_at, used_at, grant_id FROM oauth_codes WHERE code_hash = ?",
    )
    .get(codeHash) as CodeRow | undefined;
  if (!row) return invalid("Invalid authorization code");
  if (row.used_at) {
    if (row.grant_id) revokeGrantById(sqlite, row.grant_id);
    return invalid("Authorization code was already used");
  }
  // Burn the code before any other check, so a failed attempt can't be retried.
  sqlite.prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?").run(nowIso(), codeHash);
  if (isPast(row.expires_at)) return invalid("Authorization code expired");
  if (row.client_id !== input.clientId) return invalid("Code was issued to another client");
  if (row.redirect_uri !== input.redirectUri) return invalid("redirect_uri does not match");
  if (!verifyPkceS256(input.codeVerifier, row.code_challenge))
    return invalid("PKCE verification failed");
  if (input.resource !== null && input.resource !== row.resource)
    return { ok: false, error: "invalid_target", description: "resource does not match" };

  const client = getClient(sqlite, row.client_id);
  const grantId = `oag_${randomToken(12)}`;
  sqlite
    .prepare(
      `INSERT INTO oauth_grants (id, client_id, client_name, redirect_uri, user_source_id, scope, read_only, resource, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      grantId,
      row.client_id,
      client?.clientName ?? "Unknown app",
      row.redirect_uri,
      row.user_source_id,
      row.scope,
      row.read_only,
      row.resource,
      nowIso(),
    );
  sqlite.prepare("UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?").run(grantId, codeHash);
  return { ok: true, tokens: issueTokens(sqlite, grantId, row.scope), grantId };
}

type TokenRow = {
  grant_id: string;
  kind: "access" | "refresh";
  expires_at: string;
  used_at: string | null;
};

type GrantRow = {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  user_source_id: string;
  scope: string;
  read_only: number;
  resource: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

const GRANT_COLUMNS =
  "id, client_id, client_name, redirect_uri, user_source_id, scope, read_only, resource, created_at, last_used_at, revoked_at";

function getGrantRow(sqlite: SqlLike, id: string): GrantRow | null {
  return (
    (sqlite.prepare(`SELECT ${GRANT_COLUMNS} FROM oauth_grants WHERE id = ?`).get(id) as
      | GrantRow
      | undefined) ?? null
  );
}

/**
 * Refresh token grant with rotation (OAuth 2.1 §4.3.1). The old refresh token stops working as the
 * new one is issued; presenting a rotated one again means it leaked, so the whole grant is revoked.
 */
export function refreshTokens(
  sqlite: SqlLike,
  input: { refreshToken: string; clientId: string; resource: string | null },
): ExchangeResult {
  const invalid = (description: string): ExchangeResult => ({
    ok: false,
    error: "invalid_grant",
    description,
  });
  const token = input.refreshToken;
  if (!token || !token.startsWith(OAUTH_REFRESH_TOKEN_PREFIX) || token.length > 200)
    return invalid("Invalid refresh token");
  const tokenHash = sha256Hex(token);
  const row = sqlite
    .prepare(
      "SELECT grant_id, kind, expires_at, used_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'",
    )
    .get(tokenHash) as TokenRow | undefined;
  if (!row) return invalid("Invalid refresh token");
  const grant = getGrantRow(sqlite, row.grant_id);
  if (!grant || grant.revoked_at) return invalid("This connection was revoked");
  if (row.used_at) {
    revokeGrantById(sqlite, grant.id);
    return invalid("Refresh token was already used; the connection has been revoked");
  }
  if (isPast(row.expires_at)) return invalid("Refresh token expired");
  if (grant.client_id !== input.clientId) return invalid("Refresh token belongs to another client");
  if (input.resource !== null && input.resource !== grant.resource)
    return { ok: false, error: "invalid_target", description: "resource does not match" };
  sqlite
    .prepare("UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?")
    .run(nowIso(), tokenHash);
  return { ok: true, tokens: issueTokens(sqlite, grant.id, grant.scope), grantId: grant.id };
}

export type OAuthAccess = {
  grantId: string;
  userSourceId: string;
  readOnly: boolean;
  resource: string;
};

/** Looks up an OAuth access token. Null when unknown, expired, or its grant was revoked. */
export function getOAuthAccessToken(
  sqlite: SqlLike,
  token: string | null | undefined,
): OAuthAccess | null {
  if (!token || !token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) || token.length > 200) return null;
  const row = sqlite
    .prepare(
      "SELECT grant_id, kind, expires_at, used_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'",
    )
    .get(sha256Hex(token)) as TokenRow | undefined;
  if (!row || isPast(row.expires_at)) return null;
  const grant = getGrantRow(sqlite, row.grant_id);
  if (!grant || grant.revoked_at) return null;
  const now = Date.now();
  const lastUsed = grant.last_used_at ? Date.parse(grant.last_used_at) : 0;
  if (!lastUsed || now - lastUsed >= GRANT_LAST_USED_THROTTLE_MS) {
    sqlite
      .prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?")
      .run(new Date(now).toISOString(), grant.id);
  }
  return {
    grantId: grant.id,
    userSourceId: grant.user_source_id,
    readOnly: Boolean(grant.read_only),
    resource: grant.resource,
  };
}

/**
 * RFC 7009 revocation: revoking either token of a grant ends the whole connection. Unknown tokens
 * are ignored (the endpoint answers 200 either way).
 */
export function revokeByToken(sqlite: SqlLike, token: string, clientId: string | null): void {
  if (!token || token.length > 200) return;
  const row = sqlite
    .prepare("SELECT grant_id FROM oauth_tokens WHERE token_hash = ?")
    .get(sha256Hex(token)) as { grant_id?: string } | undefined;
  if (!row?.grant_id) return;
  const grant = getGrantRow(sqlite, row.grant_id);
  if (!grant) return;
  if (clientId && grant.client_id !== clientId) return;
  revokeGrantById(sqlite, grant.id);
}

export function revokeGrantById(sqlite: SqlLike, grantId: string): void {
  sqlite
    .prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .run(nowIso(), grantId);
  sqlite.prepare("DELETE FROM oauth_tokens WHERE grant_id = ?").run(grantId);
}

// ---------------------------------------------------------------------------
// Connected apps (Settings → API & MCP Server)
// ---------------------------------------------------------------------------

export type ConnectedApp = {
  id: string;
  clientId: string;
  clientName: string;
  /** Host the app receives codes at, e.g. claude.ai or localhost. */
  redirectHost: string;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  /** When the connection lapses unless the app refreshes it. */
  expiresAt: string | null;
};

export function redirectHostOf(uri: string): string {
  try {
    const url = new URL(uri);
    return url.host || `${url.protocol}//`;
  } catch {
    return uri;
  }
}

/** The member's live connections: not revoked and holding a refresh token that hasn't expired. */
export function listConnectedApps(sqlite: SqlLike, userSourceId: string): ConnectedApp[] {
  const rows = sqlite
    .prepare(
      `SELECT g.id, g.client_id, g.client_name, g.redirect_uri, g.read_only, g.created_at, g.last_used_at,
              MAX(t.expires_at) AS expires_at
       FROM oauth_grants g JOIN oauth_tokens t ON t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL
       WHERE g.user_source_id = ? AND g.revoked_at IS NULL
       GROUP BY g.id
       ORDER BY g.created_at DESC`,
    )
    .all(userSourceId) as Array<{
    id: string;
    client_id: string;
    client_name: string;
    redirect_uri: string;
    read_only: number;
    created_at: string;
    last_used_at: string | null;
    expires_at: string | null;
  }>;
  return rows
    .filter((row) => !isPast(row.expires_at))
    .map((row) => ({
      id: row.id,
      clientId: row.client_id,
      clientName: row.client_name,
      redirectHost: redirectHostOf(row.redirect_uri),
      readOnly: Boolean(row.read_only),
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
    }));
}

/** Revokes one of the member's connections. False when it isn't theirs or is already revoked. */
export function revokeConnectedApp(
  sqlite: SqlLike,
  userSourceId: string,
  grantId: string,
): boolean {
  const grant = getGrantRow(sqlite, grantId);
  if (!grant || grant.user_source_id !== userSourceId || grant.revoked_at) return false;
  revokeGrantById(sqlite, grantId);
  return true;
}

export function revokeUserOAuthGrants(sqlite: SqlLike, userSourceId: string): void {
  const rows = sqlite
    .prepare("SELECT id FROM oauth_grants WHERE user_source_id = ? AND revoked_at IS NULL")
    .all(userSourceId) as Array<{ id: string }>;
  for (const row of rows) revokeGrantById(sqlite, row.id);
}

/** Housekeeping: expired codes and tokens, old revoked grants, and dynamic clients nobody used. */
export function purgeExpiredOAuthRows(sqlite: SqlLike): void {
  const now = Date.now();
  const dayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  sqlite.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(dayAgo);
  sqlite.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(dayAgo);
  // Rotated refresh tokens are kept until they expire for reuse detection.
  sqlite
    .prepare("DELETE FROM oauth_grants WHERE revoked_at IS NOT NULL AND revoked_at < ?")
    .run(new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString());
  sqlite
    .prepare(
      `DELETE FROM oauth_clients WHERE kind = 'dcr' AND created_at < ?
         AND client_id NOT IN (SELECT client_id FROM oauth_grants)
         AND client_id NOT IN (SELECT client_id FROM oauth_codes)`,
    )
    .run(new Date(now - UNUSED_CLIENT_TTL_MS).toISOString());
}
