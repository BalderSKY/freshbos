/**
 * Auth persistence: password credentials, server-side sessions, single-use tokens (password reset,
 * team invites), public share tokens, per-user notification read state and processed Stripe events.
 *
 * Tables are created with `CREATE TABLE IF NOT EXISTS` at startup (see `ensureAuthTables`), so this
 * works the same on Node (better-sqlite3) and on the Worker (Durable Object SQLite adapter).
 * Credentials never live in `users.raw_json`, so generic queries can never leak them.
 */
import {
  hashPassword,
  isKnownDefaultPassword,
  needsRehash,
  randomToken,
  sha256Hex,
  verifyLegacySha256Password,
  verifyPasswordHash,
} from "../security/passwords";
import { ensureOAuthTables, purgeExpiredOAuthRows, revokeUserOAuthGrants } from "../oauth/store";
import { ensureClientPortalTables, purgeExpiredClientPortalRows } from "./client-portal-store";

export interface SqlStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqlLike {
  prepare(sql: string): SqlStatementLike;
  exec(sql: string): unknown;
}

export const SESSION_COOKIE_NAME = "freshbos_session";
export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SESSION_REFRESH_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
export const INVITE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const AUTH_DDL = [
  `CREATE TABLE IF NOT EXISTS auth_credentials (
    user_source_id TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id_hash TEXT PRIMARY KEY,
    user_source_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    user_agent TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_source_id)`,
  `CREATE TABLE IF NOT EXISTS auth_tokens (
    token_hash TEXT PRIMARY KEY,
    user_source_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auth_tokens_user_idx ON auth_tokens(user_source_id)`,
  `CREATE TABLE IF NOT EXISTS public_tokens (
    token TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_source_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS public_tokens_entity_unique ON public_tokens(entity_type, entity_source_id)`,
  `CREATE TABLE IF NOT EXISTS notification_reads (
    user_source_id TEXT NOT NULL,
    event_id INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (user_source_id, event_id)
  )`,
  `CREATE TABLE IF NOT EXISTS stripe_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    processed_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_api_tokens (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    user_source_id TEXT NOT NULL,
    name TEXT NOT NULL,
    read_only INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    expires_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auth_api_tokens_user_idx ON auth_api_tokens(user_source_id)`,
  `CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
];

export function ensureAuthTables(sqlite: SqlLike): void {
  for (const ddl of AUTH_DDL) sqlite.exec(ddl);
  ensureClientPortalTables(sqlite);
  ensureOAuthTables(sqlite);
  migrateLegacyCredentials(sqlite);
}

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function getMeta(sqlite: SqlLike, key: string): string | null {
  const row = sqlite.prepare("SELECT value FROM app_meta WHERE key = ?").get(key) as
    | { value?: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(sqlite: SqlLike, key: string, value: string): void {
  sqlite
    .prepare(
      "INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}

const SECRET_USER_KEYS = [
  "passwordHash",
  "passwordSalt",
  "magicToken",
  "magicTokenExpiresAt",
  "password",
];
/**
 * SHA-256 fingerprints of the user ids and permission keys of the two demo team members that old
 * versions seeded on every install. Stored as hashes so no personal names live in the source.
 */
const SEEDED_FAKE_USER_ID_HASHES = new Set([
  "bdc91589f3b9acb633fef7a0bc0dca4f90fef6f966d68f456f66d563853aeea2",
  "f5e500ba20926567a71e46d5eb4221b3a95e8463076cfa9e3a51b37350483227",
]);
const SEEDED_FAKE_PERMISSION_KEY_HASHES = new Set([
  "0deaff978e10371ca7a0bc672f210de745a13f1aa83ccaaeaec390ec8f30fa7c",
  "ea695c933b435131c65de054c61f669cfcf494a32e7250d70d7a874874ead44a",
]);

/**
 * One-time (idempotent) migration:
 * - moves legacy SHA-256 hashes out of users.raw_json into auth_credentials (marked legacy, upgraded
 *   to scrypt on next successful login),
 * - drops any credential that still equals a known default password (e.g. the old `password123`),
 * - strips password/magic-link fields from users.raw_json,
 * - removes the two demo team members the old seeding code created on every install.
 */
export function migrateLegacyCredentials(sqlite: SqlLike): void {
  const rows = sqlite.prepare("SELECT source_id, raw_json FROM users").all() as Array<{
    source_id: string;
    raw_json: unknown;
  }>;
  for (const row of rows) {
    const raw = parseJson(row.raw_json);
    if (!SECRET_USER_KEYS.some((k) => k in raw)) continue;
    const salt = raw.passwordSalt;
    const hash = raw.passwordHash;
    let migrated = false;
    if (typeof salt === "string" && typeof hash === "string") {
      const usesDefault = ["password123"].some((pw) => verifyLegacySha256Password(pw, salt, hash));
      const existing = sqlite
        .prepare("SELECT 1 AS x FROM auth_credentials WHERE user_source_id = ?")
        .get(row.source_id);
      if (!usesDefault && !existing) {
        sqlite
          .prepare(
            "INSERT INTO auth_credentials (user_source_id, password_hash, updated_at) VALUES (?, ?, ?)",
          )
          .run(row.source_id, `legacy-sha256$${salt}$${hash}`, nowIso());
        migrated = true;
      } else if (existing) {
        migrated = true;
      }
    }
    for (const key of SECRET_USER_KEYS) delete raw[key];
    raw.hasPassword = migrated;
    sqlite
      .prepare("UPDATE users SET raw_json = ? WHERE source_id = ?")
      .run(JSON.stringify(raw), row.source_id);
  }

  if (!getMeta(sqlite, "seeded_demo_members_removed")) {
    const userIds = (
      sqlite.prepare("SELECT source_id FROM users WHERE source_id LIKE 'user-%'").all() as Array<{
        source_id: string;
      }>
    )
      .map((r) => r.source_id)
      .filter((id) => SEEDED_FAKE_USER_ID_HASHES.has(sha256Hex(id)));
    for (const id of userIds) {
      sqlite.prepare("DELETE FROM memberships WHERE user_source_id = ?").run(id);
      sqlite.prepare("DELETE FROM users WHERE source_id = ?").run(id);
      sqlite.prepare("DELETE FROM auth_credentials WHERE user_source_id = ?").run(id);
    }
    const permissionKeys = (
      sqlite.prepare("SELECT key FROM permissions WHERE key LIKE 'member:team-%'").all() as Array<{
        key: string;
      }>
    )
      .map((r) => r.key)
      .filter((key) => SEEDED_FAKE_PERMISSION_KEY_HASHES.has(sha256Hex(key)));
    for (const key of permissionKeys)
      sqlite.prepare("DELETE FROM permissions WHERE key = ?").run(key);
    setMeta(sqlite, "seeded_demo_members_removed", nowIso());
  }
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export function hasCredential(sqlite: SqlLike, userSourceId: string): boolean {
  return Boolean(
    sqlite
      .prepare("SELECT 1 AS x FROM auth_credentials WHERE user_source_id = ?")
      .get(userSourceId),
  );
}

export function listUsersWithCredentials(sqlite: SqlLike): Set<string> {
  const rows = sqlite.prepare("SELECT user_source_id FROM auth_credentials").all() as Array<{
    user_source_id: string;
  }>;
  return new Set(rows.map((r) => r.user_source_id));
}

export function setPassword(sqlite: SqlLike, userSourceId: string, password: string): void {
  const hash = hashPassword(password);
  sqlite
    .prepare(
      `INSERT INTO auth_credentials (user_source_id, password_hash, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_source_id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
    )
    .run(userSourceId, hash, nowIso());
  const row = sqlite.prepare("SELECT raw_json FROM users WHERE source_id = ?").get(userSourceId) as
    | { raw_json?: unknown }
    | undefined;
  if (row) {
    const raw = parseJson(row.raw_json);
    for (const key of SECRET_USER_KEYS) delete raw[key];
    raw.hasPassword = true;
    raw.passwordUpdatedAt = nowIso();
    sqlite
      .prepare("UPDATE users SET raw_json = ? WHERE source_id = ?")
      .run(JSON.stringify(raw), userSourceId);
  }
}

/** Verifies a password. Upgrades legacy hashes in place on success. */
export function verifyPassword(sqlite: SqlLike, userSourceId: string, password: string): boolean {
  const row = sqlite
    .prepare("SELECT password_hash FROM auth_credentials WHERE user_source_id = ?")
    .get(userSourceId) as { password_hash?: string } | undefined;
  const stored = row?.password_hash;
  if (!stored) {
    // Burn comparable CPU time so response timing does not reveal whether the account has a password.
    verifyPasswordHash(password, dummyHash());
    return false;
  }
  if (stored.startsWith("legacy-sha256$")) {
    const [, salt, hex] = stored.split("$");
    if (!verifyLegacySha256Password(password, salt, hex)) return false;
    if (isKnownDefaultPassword(password)) return false;
    setPassword(sqlite, userSourceId, password);
    return true;
  }
  if (!verifyPasswordHash(password, stored)) return false;
  if (needsRehash(stored)) setPassword(sqlite, userSourceId, password);
  return true;
}

// Computed lazily: Cloudflare Workers forbid random generation at module (global) scope, and it keeps
// an expensive scrypt call out of module import.
let dummyHashValue: string | null = null;
function dummyHash(): string {
  if (!dummyHashValue) dummyHashValue = hashPassword(randomToken(16));
  return dummyHashValue;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export type SessionRecord = {
  idHash: string;
  userSourceId: string;
  createdAt: string;
  expiresAt: string;
};

export function createSession(
  sqlite: SqlLike,
  userSourceId: string,
  userAgent?: string | null,
): { token: string; expiresAt: Date } {
  const token = randomToken(32);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  sqlite
    .prepare(
      "INSERT INTO auth_sessions (id_hash, user_source_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      sha256Hex(token),
      userSourceId,
      now.toISOString(),
      expiresAt.toISOString(),
      now.toISOString(),
      (userAgent ?? "").slice(0, 300),
    );
  return { token, expiresAt };
}

/** Looks a session up by its raw token. Returns null for unknown, expired or revoked sessions. */
export function getSession(
  sqlite: SqlLike,
  token: string | null | undefined,
): (SessionRecord & { refreshed?: Date }) | null {
  if (!token || token.length < 20 || token.length > 200) return null;
  const idHash = sha256Hex(token);
  const row = sqlite
    .prepare(
      "SELECT id_hash, user_source_id, created_at, expires_at, revoked_at FROM auth_sessions WHERE id_hash = ?",
    )
    .get(idHash) as
    | {
        id_hash: string;
        user_source_id: string;
        created_at: string;
        expires_at: string;
        revoked_at: string | null;
      }
    | undefined;
  if (!row || row.revoked_at) return null;
  const expires = Date.parse(row.expires_at);
  if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  const record: SessionRecord & { refreshed?: Date } = {
    idHash: row.id_hash,
    userSourceId: row.user_source_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
  if (expires - Date.now() < SESSION_REFRESH_THRESHOLD_MS) {
    const next = new Date(Date.now() + SESSION_TTL_MS);
    sqlite
      .prepare("UPDATE auth_sessions SET expires_at = ?, last_seen_at = ? WHERE id_hash = ?")
      .run(next.toISOString(), nowIso(), idHash);
    record.expiresAt = next.toISOString();
    record.refreshed = next;
  }
  return record;
}

export function revokeSession(sqlite: SqlLike, token: string | null | undefined): void {
  if (!token) return;
  sqlite
    .prepare("UPDATE auth_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL")
    .run(nowIso(), sha256Hex(token));
}

/** Revokes every session for a user, optionally keeping the current one. */
export function revokeUserSessions(
  sqlite: SqlLike,
  userSourceId: string,
  exceptToken?: string | null,
): void {
  if (exceptToken) {
    sqlite
      .prepare(
        "UPDATE auth_sessions SET revoked_at = ? WHERE user_source_id = ? AND revoked_at IS NULL AND id_hash != ?",
      )
      .run(nowIso(), userSourceId, sha256Hex(exceptToken));
  } else {
    sqlite
      .prepare(
        "UPDATE auth_sessions SET revoked_at = ? WHERE user_source_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), userSourceId);
  }
}

export function purgeExpiredAuthRows(sqlite: SqlLike): void {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  sqlite
    .prepare(
      "DELETE FROM auth_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)",
    )
    .run(cutoff, cutoff);
  sqlite.prepare("DELETE FROM auth_tokens WHERE expires_at < ? OR used_at IS NOT NULL").run(cutoff);
  purgeExpiredClientPortalRows(sqlite);
  purgeExpiredOAuthRows(sqlite);
}

export const DEFAULT_EVENT_RETENTION_DAYS = 365;
export const MAX_EVENT_ROWS = 100_000;

/**
 * Retention for `app_events` (the activity/notification log): deletes events older than
 * `retentionDays` (0 keeps them forever), caps the table at `maxRows`, and drops read markers
 * for events that no longer exist. Returns the number of events deleted.
 */
export function pruneAppEvents(
  sqlite: SqlLike,
  opts: { retentionDays?: number; maxRows?: number; now?: Date } = {},
): number {
  const retentionDays = opts.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS;
  const maxRows = opts.maxRows ?? MAX_EVENT_ROWS;
  // Counted with SELECT first: the Worker's SQLite adapter does not report `changes`.
  const count = (sql: string, ...params: unknown[]) =>
    Number((sqlite.prepare(sql).get(...params) as { n?: number } | undefined)?.n ?? 0);
  let deleted = 0;
  if (retentionDays > 0) {
    const cutoff = new Date(
      (opts.now ?? new Date()).getTime() - retentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const n = count("SELECT COUNT(*) AS n FROM app_events WHERE received_at < ?", cutoff);
    if (n > 0) sqlite.prepare("DELETE FROM app_events WHERE received_at < ?").run(cutoff);
    deleted += n;
  }
  if (maxRows > 0) {
    const total = count("SELECT COUNT(*) AS n FROM app_events");
    if (total > maxRows) {
      sqlite
        .prepare(
          "DELETE FROM app_events WHERE id <= (SELECT id FROM app_events ORDER BY id DESC LIMIT 1 OFFSET ?)",
        )
        .run(maxRows);
      deleted += total - maxRows;
    }
  }
  if (deleted > 0) {
    sqlite
      .prepare("DELETE FROM notification_reads WHERE event_id NOT IN (SELECT id FROM app_events)")
      .run();
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// Single-use tokens (password reset / team invite)
// ---------------------------------------------------------------------------

export type TokenPurpose = "reset" | "invite";

export function createUserToken(
  sqlite: SqlLike,
  userSourceId: string,
  purpose: TokenPurpose,
): { token: string; expiresAt: Date } {
  const token = randomToken(32);
  const ttl = purpose === "invite" ? INVITE_TOKEN_TTL_MS : RESET_TOKEN_TTL_MS;
  const expiresAt = new Date(Date.now() + ttl);
  // Only one live token per user and purpose.
  sqlite
    .prepare("DELETE FROM auth_tokens WHERE user_source_id = ? AND purpose = ?")
    .run(userSourceId, purpose);
  sqlite
    .prepare(
      "INSERT INTO auth_tokens (token_hash, user_source_id, purpose, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(sha256Hex(token), userSourceId, purpose, nowIso(), expiresAt.toISOString());
  return { token, expiresAt };
}

/** Validates and consumes a single-use token. Returns the user id and purpose, or null. */
export function consumeUserToken(
  sqlite: SqlLike,
  token: string,
): { userSourceId: string; purpose: TokenPurpose } | null {
  if (!token || token.length < 20 || token.length > 200) return null;
  const tokenHash = sha256Hex(token);
  const row = sqlite
    .prepare(
      "SELECT user_source_id, purpose, expires_at, used_at FROM auth_tokens WHERE token_hash = ?",
    )
    .get(tokenHash) as
    | { user_source_id: string; purpose: TokenPurpose; expires_at: string; used_at: string | null }
    | undefined;
  if (!row || row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  sqlite
    .prepare("UPDATE auth_tokens SET used_at = ? WHERE token_hash = ?")
    .run(nowIso(), tokenHash);
  return { userSourceId: row.user_source_id, purpose: row.purpose };
}

/** Checks a token without consuming it (used to show the "set password" form). */
export function peekUserToken(
  sqlite: SqlLike,
  token: string,
): { userSourceId: string; purpose: TokenPurpose } | null {
  if (!token || token.length < 20 || token.length > 200) return null;
  const row = sqlite
    .prepare(
      "SELECT user_source_id, purpose, expires_at, used_at FROM auth_tokens WHERE token_hash = ?",
    )
    .get(sha256Hex(token)) as
    | { user_source_id: string; purpose: TokenPurpose; expires_at: string; used_at: string | null }
    | undefined;
  if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) return null;
  return { userSourceId: row.user_source_id, purpose: row.purpose };
}

export function deleteUserAuthData(sqlite: SqlLike, userSourceId: string): void {
  sqlite.prepare("DELETE FROM auth_credentials WHERE user_source_id = ?").run(userSourceId);
  sqlite.prepare("DELETE FROM auth_tokens WHERE user_source_id = ?").run(userSourceId);
  revokeUserApiTokens(sqlite, userSourceId);
  revokeUserOAuthGrants(sqlite, userSourceId);
  revokeUserSessions(sqlite, userSourceId);
}

// ---------------------------------------------------------------------------
// Personal access tokens (API / MCP bearer tokens)
// ---------------------------------------------------------------------------

export const API_TOKEN_PREFIX = "fbos_";
const API_TOKEN_LAST_USED_THROTTLE_MS = 60_000;

export type ApiTokenRecord = {
  id: string;
  userSourceId: string;
  name: string;
  tokenPrefix: string;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

type ApiTokenRow = {
  id: string;
  user_source_id: string;
  name: string;
  token_prefix: string;
  read_only: number;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at?: string | null;
};

function toApiTokenRecord(row: ApiTokenRow): ApiTokenRecord {
  return {
    id: row.id,
    userSourceId: row.user_source_id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    readOnly: Boolean(row.read_only),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
  };
}

export function createApiToken(
  sqlite: SqlLike,
  userSourceId: string,
  opts: { name: string; readOnly?: boolean; expiresInDays?: number | null },
): { token: string; record: ApiTokenRecord } {
  const id = `tok_${randomToken(12)}`;
  const token = `${API_TOKEN_PREFIX}${randomToken(32)}`;
  const tokenPrefix = token.slice(0, API_TOKEN_PREFIX.length + 8);
  const createdAt = nowIso();
  const expiresAt =
    opts.expiresInDays && opts.expiresInDays > 0
      ? new Date(Date.now() + opts.expiresInDays * 24 * 60 * 60 * 1000).toISOString()
      : null;
  const readOnly = Boolean(opts.readOnly);
  const name = opts.name.trim().slice(0, 100) || "MCP Token";

  sqlite
    .prepare(
      `INSERT INTO auth_api_tokens (id, token_hash, token_prefix, user_source_id, name, read_only, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      sha256Hex(token),
      tokenPrefix,
      userSourceId,
      name,
      readOnly ? 1 : 0,
      createdAt,
      expiresAt,
    );

  return {
    token,
    record: {
      id,
      userSourceId,
      name,
      tokenPrefix,
      readOnly,
      createdAt,
      lastUsedAt: null,
      expiresAt,
    },
  };
}

/** Looks up a personal access token by raw value. Returns null if unknown, revoked, or expired. */
export function getApiToken(
  sqlite: SqlLike,
  token: string | null | undefined,
): ApiTokenRecord | null {
  if (!token || !token.startsWith(API_TOKEN_PREFIX) || token.length < 24 || token.length > 200)
    return null;
  const tokenHash = sha256Hex(token);
  const row = sqlite
    .prepare(
      `SELECT id, user_source_id, name, token_prefix, read_only, created_at, last_used_at, expires_at, revoked_at
       FROM auth_api_tokens WHERE token_hash = ?`,
    )
    .get(tokenHash) as ApiTokenRow | undefined;
  if (!row || row.revoked_at) return null;
  if (row.expires_at) {
    const expires = Date.parse(row.expires_at);
    if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  }
  const now = Date.now();
  const lastUsed = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  let lastUsedAt = row.last_used_at;
  if (!lastUsed || now - lastUsed >= API_TOKEN_LAST_USED_THROTTLE_MS) {
    lastUsedAt = new Date(now).toISOString();
    sqlite
      .prepare("UPDATE auth_api_tokens SET last_used_at = ? WHERE id = ?")
      .run(lastUsedAt, row.id);
  }
  return toApiTokenRecord({ ...row, last_used_at: lastUsedAt });
}

export function listApiTokens(sqlite: SqlLike, userSourceId: string): ApiTokenRecord[] {
  const rows = sqlite
    .prepare(
      `SELECT id, user_source_id, name, token_prefix, read_only, created_at, last_used_at, expires_at
       FROM auth_api_tokens
       WHERE user_source_id = ? AND revoked_at IS NULL
       ORDER BY created_at DESC`,
    )
    .all(userSourceId) as ApiTokenRow[];
  const now = Date.now();
  return rows
    .filter((row) => !row.expires_at || Date.parse(row.expires_at) > now)
    .map(toApiTokenRecord);
}

export function revokeApiToken(sqlite: SqlLike, userSourceId: string, id: string): boolean {
  const existing = sqlite
    .prepare(
      "SELECT id FROM auth_api_tokens WHERE id = ? AND user_source_id = ? AND revoked_at IS NULL",
    )
    .get(id, userSourceId) as { id?: string } | undefined;
  if (!existing) return false;
  sqlite
    .prepare("UPDATE auth_api_tokens SET revoked_at = ? WHERE id = ? AND user_source_id = ?")
    .run(nowIso(), id, userSourceId);
  return true;
}

export function revokeUserApiTokens(sqlite: SqlLike, userSourceId: string): void {
  sqlite
    .prepare(
      "UPDATE auth_api_tokens SET revoked_at = ? WHERE user_source_id = ? AND revoked_at IS NULL",
    )
    .run(nowIso(), userSourceId);
}

// ---------------------------------------------------------------------------
// Public share tokens (invoice / estimate / checkout-link portal URLs)
// ---------------------------------------------------------------------------

export type PublicEntityType = "invoice" | "estimate" | "checkout_link";

export function getOrCreatePublicToken(
  sqlite: SqlLike,
  entityType: PublicEntityType,
  entitySourceId: string,
): string {
  const existing = sqlite
    .prepare("SELECT token FROM public_tokens WHERE entity_type = ? AND entity_source_id = ?")
    .get(entityType, entitySourceId) as { token?: string } | undefined;
  if (existing?.token) return existing.token;
  const token = randomToken(24); // 192 bits
  sqlite
    .prepare(
      "INSERT INTO public_tokens (token, entity_type, entity_source_id, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(token, entityType, entitySourceId, nowIso());
  return token;
}

export function resolvePublicToken(
  sqlite: SqlLike,
  entityType: PublicEntityType,
  token: string,
): string | null {
  if (!token || token.length < 16 || token.length > 200) return null;
  const row = sqlite
    .prepare("SELECT entity_source_id FROM public_tokens WHERE token = ? AND entity_type = ?")
    .get(token, entityType) as { entity_source_id?: string } | undefined;
  return row?.entity_source_id ?? null;
}

export function revokePublicToken(
  sqlite: SqlLike,
  entityType: PublicEntityType,
  entitySourceId: string,
): void {
  sqlite
    .prepare("DELETE FROM public_tokens WHERE entity_type = ? AND entity_source_id = ?")
    .run(entityType, entitySourceId);
}

// ---------------------------------------------------------------------------
// Per-user notification read state
// ---------------------------------------------------------------------------

export function listReadNotificationIds(
  sqlite: SqlLike,
  userSourceId: string,
  eventIds: number[],
): Set<number> {
  if (eventIds.length === 0) return new Set();
  const placeholders = eventIds.map(() => "?").join(",");
  const rows = sqlite
    .prepare(
      `SELECT event_id FROM notification_reads WHERE user_source_id = ? AND event_id IN (${placeholders})`,
    )
    .all(userSourceId, ...eventIds) as Array<{ event_id: number }>;
  return new Set(rows.map((r) => Number(r.event_id)));
}

export function markNotificationsRead(
  sqlite: SqlLike,
  userSourceId: string,
  eventIds: number[],
): void {
  const stmt = sqlite.prepare(
    "INSERT INTO notification_reads (user_source_id, event_id, read_at) VALUES (?, ?, ?) ON CONFLICT(user_source_id, event_id) DO NOTHING",
  );
  const now = nowIso();
  for (const id of eventIds) {
    if (Number.isInteger(id)) stmt.run(userSourceId, id, now);
  }
}

// ---------------------------------------------------------------------------
// Stripe event idempotency
// ---------------------------------------------------------------------------

/** Returns true if the event was newly recorded (i.e. not processed before). */
export function recordStripeEventOnce(sqlite: SqlLike, id: string, type: string): boolean {
  const existing = sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(id);
  if (existing) return false;
  sqlite
    .prepare("INSERT INTO stripe_events (id, type, processed_at) VALUES (?, ?, ?)")
    .run(id, type, nowIso());
  return true;
}

// ---------------------------------------------------------------------------
// Rate limiting (in-memory, per process / per Durable Object instance)
// ---------------------------------------------------------------------------

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

/** Fixed-window limiter. Returns true when the request is allowed. */
export function rateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  if (rateBuckets.size > 10_000) {
    for (const [k, v] of rateBuckets) if (v.resetAt <= now) rateBuckets.delete(k);
  }
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

export function resetRateLimit(key: string): void {
  rateBuckets.delete(key);
}
