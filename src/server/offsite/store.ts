/**
 * Off-site backups (#911): the destination, schedule and last results, in this business's
 * database. The tables are made on first use and are never in a backup file (a restore must not
 * point another install at this bucket, and the secrets are sealed with this install's key).
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { perDatabase } from "../runtime/per-database";
import { openSealedSecret, sealSecret } from "../security/secret-box";

export const OFFSITE_CONFIG_TABLE = "offsite_backup_config";
export const OFFSITE_FILES_TABLE = "offsite_backup_files";
export const OFFSITE_TABLES = [OFFSITE_CONFIG_TABLE, OFFSITE_FILES_TABLE];

const DDL = `
CREATE TABLE IF NOT EXISTS ${OFFSITE_CONFIG_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  endpoint TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'auto',
  bucket TEXT NOT NULL DEFAULT '',
  path_prefix TEXT NOT NULL DEFAULT '',
  access_key_id TEXT NOT NULL DEFAULT '',
  secret_access_key TEXT NOT NULL DEFAULT '',
  passphrase TEXT NOT NULL DEFAULT '',
  schedule TEXT NOT NULL DEFAULT 'daily',
  keep_copies INTEGER NOT NULL DEFAULT 14,
  configured_at TEXT,
  updated_at TEXT,
  last_success_at TEXT,
  last_success_folder TEXT,
  last_success_bytes INTEGER,
  last_success_files INTEGER,
  last_failure_at TEXT,
  last_failure_message TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  run_folder TEXT,
  run_started_at TEXT,
  run_salt TEXT,
  run_bytes INTEGER,
  run_files INTEGER
);
CREATE TABLE IF NOT EXISTS ${OFFSITE_FILES_TABLE} (
  key TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  etag TEXT,
  uploaded_at TEXT NOT NULL
);
`;

/** Whether this database's tables were made (once per database handle). */
const readyOf = perDatabase(() => ({ ready: false }));

export function ensureOffsiteTables(sqlite: SqliteDatabase): void {
  const state = readyOf(sqlite);
  if (state.ready) return;
  sqlite.exec(DDL);
  state.ready = true;
}

export type Schedule = "daily" | "weekly";
export const DAY_MS = 24 * 60 * 60 * 1000;
export const SCHEDULE_MS: Record<Schedule, number> = { daily: DAY_MS, weekly: 7 * DAY_MS };
/** How late the last good backup may be before the owner is warned (#911: a day for daily). */
export const STALE_MARGIN_MS: Record<Schedule, number> = { daily: DAY_MS, weekly: 2 * DAY_MS };

export type OffsiteConfig = {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  /** "" or ending in "/". */
  pathPrefix: string;
  accessKeyId: string;
  /** Opened (decrypted); null when set but it can't be read (SETTINGS_ENCRYPTION_KEY changed). */
  secretAccessKey: string | null;
  passphrase: string | null;
  secretAccessKeySet: boolean;
  passphraseSet: boolean;
  schedule: Schedule;
  keepCopies: number;
  configuredAt: string | null;
  updatedAt: string | null;
};

export type OffsiteState = {
  lastSuccessAt: string | null;
  lastSuccessFolder: string | null;
  lastSuccessBytes: number | null;
  lastSuccessFiles: number | null;
  lastFailureAt: string | null;
  lastFailureMessage: string | null;
  consecutiveFailures: number;
  retryAt: string | null;
  runFolder: string | null;
  runStartedAt: string | null;
  runSalt: string | null;
  runBytes: number | null;
  runFiles: number | null;
};

type Row = Record<string, unknown>;

function row(sqlite: SqliteDatabase): Row | null {
  ensureOffsiteTables(sqlite);
  return (
    (sqlite.prepare(`SELECT * FROM ${OFFSITE_CONFIG_TABLE} WHERE id = 1`).get() as Row) ?? null
  );
}

const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export function readOffsiteConfig(sqlite: SqliteDatabase): OffsiteConfig | null {
  const r = row(sqlite);
  if (!r) return null;
  const secret = str(r.secret_access_key) ?? "";
  const passphrase = str(r.passphrase) ?? "";
  return {
    enabled: Number(r.enabled) === 1,
    endpoint: str(r.endpoint) ?? "",
    region: str(r.region) || "auto",
    bucket: str(r.bucket) ?? "",
    pathPrefix: str(r.path_prefix) ?? "",
    accessKeyId: str(r.access_key_id) ?? "",
    secretAccessKey: secret ? openSealedSecret(secret) : null,
    passphrase: passphrase ? openSealedSecret(passphrase) : null,
    secretAccessKeySet: Boolean(secret),
    passphraseSet: Boolean(passphrase),
    schedule: r.schedule === "weekly" ? "weekly" : "daily",
    keepCopies: Math.max(1, Number(r.keep_copies) || 14),
    configuredAt: str(r.configured_at),
    updatedAt: str(r.updated_at),
  };
}

export function readOffsiteState(sqlite: SqliteDatabase): OffsiteState {
  const r = row(sqlite) ?? {};
  return {
    lastSuccessAt: str(r.last_success_at),
    lastSuccessFolder: str(r.last_success_folder),
    lastSuccessBytes: num(r.last_success_bytes),
    lastSuccessFiles: num(r.last_success_files),
    lastFailureAt: str(r.last_failure_at),
    lastFailureMessage: str(r.last_failure_message),
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    retryAt: str(r.retry_at),
    runFolder: str(r.run_folder),
    runStartedAt: str(r.run_started_at),
    runSalt: str(r.run_salt),
    runBytes: num(r.run_bytes),
    runFiles: num(r.run_files),
  };
}

/** Normalises a path prefix: no leading slash, "" or ending in "/". */
export function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  return trimmed ? `${trimmed}/` : "";
}

export type OffsiteConfigInput = {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  pathPrefix: string;
  accessKeyId: string;
  /** "" keeps the saved one. */
  secretAccessKey: string;
  /** "" keeps the saved one. */
  passphrase: string;
  schedule: Schedule;
  keepCopies: number;
};

/**
 * Saves the destination and schedule. Secrets left blank keep their saved values. A new
 * destination or passphrase starts the file copies over (they're encrypted for, and kept at, the
 * old one), and a backup runs soon after.
 */
export function saveOffsiteConfig(
  sqlite: SqliteDatabase,
  input: OffsiteConfigInput,
  now = new Date(),
) {
  const before = readOffsiteConfig(sqlite);
  const iso = now.toISOString();
  const prefix = normalizePrefix(input.pathPrefix);
  const secret = input.secretAccessKey
    ? sealSecret(input.secretAccessKey)
    : before?.secretAccessKeySet
      ? (str(row(sqlite)?.secret_access_key) ?? "")
      : "";
  const passphrase = input.passphrase
    ? sealSecret(input.passphrase)
    : before?.passphraseSet
      ? (str(row(sqlite)?.passphrase) ?? "")
      : "";
  const moved =
    !before ||
    before.endpoint !== input.endpoint ||
    before.bucket !== input.bucket ||
    before.pathPrefix !== prefix ||
    Boolean(input.passphrase);
  sqlite
    .prepare(
      `INSERT INTO ${OFFSITE_CONFIG_TABLE} (id, enabled, endpoint, region, bucket, path_prefix, access_key_id, secret_access_key, passphrase, schedule, keep_copies, configured_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, endpoint = excluded.endpoint,
         region = excluded.region, bucket = excluded.bucket, path_prefix = excluded.path_prefix,
         access_key_id = excluded.access_key_id, secret_access_key = excluded.secret_access_key,
         passphrase = excluded.passphrase, schedule = excluded.schedule,
         keep_copies = excluded.keep_copies, updated_at = excluded.updated_at,
         configured_at = COALESCE(configured_at, excluded.configured_at)`,
    )
    .run(
      input.enabled ? 1 : 0,
      input.endpoint,
      input.region || "auto",
      input.bucket,
      prefix,
      input.accessKeyId,
      secret,
      passphrase,
      input.schedule,
      input.keepCopies,
      iso,
      iso,
    );
  if (moved) {
    sqlite.prepare(`DELETE FROM ${OFFSITE_FILES_TABLE}`).run();
    // A new place: back up there soon, and drop an unfinished copy meant for the old one.
    sqlite
      .prepare(
        `UPDATE ${OFFSITE_CONFIG_TABLE} SET run_folder = NULL, run_started_at = NULL, run_salt = NULL, run_bytes = NULL, run_files = NULL, retry_at = ?, consecutive_failures = 0 WHERE id = 1`,
      )
      .run(iso);
  }
  // Turned on: the "last good backup" clock starts now, not at the first save.
  if (input.enabled && !before?.enabled)
    sqlite
      .prepare(`UPDATE ${OFFSITE_CONFIG_TABLE} SET configured_at = ?, retry_at = ? WHERE id = 1`)
      .run(iso, iso);
}

export function patchOffsiteState(sqlite: SqliteDatabase, patch: Partial<Record<string, unknown>>) {
  ensureOffsiteTables(sqlite);
  const cols = Object.keys(patch);
  if (!cols.length) return;
  sqlite
    .prepare(
      `UPDATE ${OFFSITE_CONFIG_TABLE} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = 1`,
    )
    .run(...cols.map((c) => (patch[c] === undefined ? null : patch[c])));
}

/**
 * Whether a stored file was already copied as it is now: the same size, and the same fingerprint
 * (its SHA-256, or R2's etag) unless `etag` is undefined (not known without asking R2: a file's key
 * is new for every upload, so the size is enough then).
 */
export function alreadyCopied(
  sqlite: SqliteDatabase,
  key: string,
  size: number,
  etag: string | null | undefined,
): boolean {
  const r = sqlite
    .prepare(`SELECT size, etag FROM ${OFFSITE_FILES_TABLE} WHERE key = ?`)
    .get(key) as { size: number; etag: string | null } | undefined;
  if (!r || Number(r.size) !== size) return false;
  return etag === undefined || (r.etag ?? null) === (etag ?? null);
}

export function markCopied(
  sqlite: SqliteDatabase,
  key: string,
  size: number,
  etag: string | null,
  at: string,
) {
  sqlite
    .prepare(
      `INSERT INTO ${OFFSITE_FILES_TABLE} (key, size, etag, uploaded_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET size = excluded.size, etag = excluded.etag, uploaded_at = excluded.uploaded_at`,
    )
    .run(key, size, etag, at);
}

export function listCopiedKeys(sqlite: SqliteDatabase): string[] {
  ensureOffsiteTables(sqlite);
  return (
    sqlite.prepare(`SELECT key FROM ${OFFSITE_FILES_TABLE} ORDER BY key`).all() as Array<{
      key: string;
    }>
  ).map((r) => r.key);
}

export function forgetCopied(sqlite: SqliteDatabase, key: string): void {
  ensureOffsiteTables(sqlite);
  sqlite.prepare(`DELETE FROM ${OFFSITE_FILES_TABLE} WHERE key = ?`).run(key);
}

/**
 * When the last good backup is overdue: older than the schedule plus a margin (or, before the
 * first one, that long after backups were turned on). Null when it isn't.
 */
export function staleSince(
  config: OffsiteConfig | null,
  state: OffsiteState,
  now = Date.now(),
): string | null {
  if (!config?.enabled) return null;
  const from = Date.parse(state.lastSuccessAt ?? config.configuredAt ?? "");
  if (!Number.isFinite(from)) return null;
  const due = from + SCHEDULE_MS[config.schedule] + STALE_MARGIN_MS[config.schedule];
  return now > due ? new Date(from).toISOString() : null;
}
