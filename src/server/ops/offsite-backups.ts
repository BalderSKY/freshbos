/**
 * Settings → Backups → Off-site backups (#911), for the owner only, with a browser session:
 *
 *   GET  /api/backups/offsite          the destination (secrets redacted) and the last results
 *   PUT  /api/backups/offsite          save it; needs the owner's password (and two-factor code),
 *                                      as it decides where a copy of the whole database goes
 *   POST /api/backups/offsite/test     "Test connection" (the form's values; a blank secret uses the
 *                                      saved one, for the saved endpoint, bucket and key only)
 *   POST /api/backups/offsite/run      "Back up now": the alarm runs it right away
 *   GET  /api/backups/offsite/health   the sign-in warning: is the last good backup overdue? When
 *                                      it is, a backup is tried again now.
 *
 * The backup itself runs in the alarm (src/server/offsite/run.ts).
 */
import { z } from "zod";
import { APP_VERSION } from "../../shared/version";
import { createRestorePoint } from "../backups/restore-points";
import {
  collectFilesToRestore,
  listOffsiteBackups,
  restoreOffsiteDatabase,
} from "../offsite/restore";
import {
  isConfigured,
  offsiteBackupPendingAt,
  s3ClientFor,
  testOffsiteConnection,
} from "../offsite/run";
import { MIN_PASSPHRASE_LENGTH } from "../offsite/encryption";
import { S3Error } from "../offsite/s3-client";
import {
  normalizePrefix,
  patchOffsiteState,
  readOffsiteConfig,
  readOffsiteRestoreStatus,
  readOffsiteState,
  saveOffsiteConfig,
  staleSince,
  startOffsiteFileRestore,
} from "../offsite/store";
import type { OffsiteConfig } from "../offsite/store";
import { perDatabase } from "../runtime/per-database";
import { getPrimaryBusiness } from "../services/auth-service";
import { forgetRestoredCaches } from "./admin-restore";
import { FreshAuthInput, requireFreshAuth, requireOwner } from "./backups";
import { dohResolver, publicHostProblem } from "../webhooks/destination";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** An https:// endpoint (http:// only for a local one in development, e.g. MinIO). */
export function checkEndpoint(ctx: OpContext, endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new OpError(400, "The endpoint must be a URL, like https://s3.us-east-1.amazonaws.com");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local && !ctx.env.production))
    throw new OpError(400, "The endpoint must start with https://");
  if (url.username || url.password || url.search || url.hash)
    throw new OpError(400, "The endpoint is the storage address only, with no user or query");
  if (url.pathname !== "/" && url.pathname !== "")
    throw new OpError(
      400,
      "The endpoint is the storage address only: put the bucket and folder in their own fields",
    );
  // A public address, as for webhooks (the local one above is for development only).
  const problem = url.protocol === "http:" ? null : publicHostProblem(url.hostname);
  if (problem) throw new OpError(400, problem.replace("The URL", "The endpoint"));
  return url.origin;
}

export const DestinationFields = {
  endpoint: z.string().trim().min(1, "Enter the endpoint").max(300),
  region: z
    .string()
    .trim()
    .max(64)
    .regex(/^[a-z0-9-]*$/, "The region is like us-east-1, or auto for Cloudflare R2")
    .default("auto"),
  bucket: z
    .string()
    .trim()
    .min(3, "Enter the bucket name")
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.\-_]*[a-z0-9]$/i, "That isn't a bucket name"),
  pathPrefix: z
    .string()
    .trim()
    .max(200)
    .refine((p) => !p.split("/").includes(".."), "The folder can't contain ..")
    .default(""),
  accessKeyId: z.string().trim().min(1, "Enter the access key ID").max(200),
  /** "" keeps the saved one. */
  secretAccessKey: z.string().max(500).default(""),
};

export const OffsiteSaveInput = FreshAuthInput.extend({
  config: z.object({
    ...DestinationFields,
    enabled: z.boolean(),
    /** "" keeps the saved one. */
    passphrase: z.string().max(500).default(""),
    schedule: z.enum(["daily", "weekly"]).default("daily"),
    keepCopies: z.number().int().min(1).max(365).default(14),
  }),
});

export const OffsiteTestInput = z.object(DestinationFields);

export const OffsiteRestoreInput = FreshAuthInput.extend({
  /** Folder name under `<prefix>backups/`, e.g. `freshbos-2026-12-20T02-00-00-000Z`. */
  folder: z.string().trim().min(1, "Choose a backup to restore").max(200),
  passphrase: z.string().min(1, "Enter the backup passphrase").max(500),
});

/** Prevents two off-site restores from running simultaneously on the same database. */
const restoreRunningOf = perDatabase<{ on: boolean }>(() => ({ on: false }));

function hasDestination(config: OffsiteConfig | null): config is OffsiteConfig {
  return Boolean(
    config && config.endpoint && config.bucket && config.accessKeyId && config.secretAccessKeySet,
  );
}

function savedS3Client(ctx: OpContext) {
  const config = readOffsiteConfig(ctx.sqlite);
  if (!hasDestination(config)) {
    throw new OpError(409, "Set up an off-site backup destination first");
  }
  if (!config.secretAccessKey) {
    throw new OpError(
      400,
      "The saved secret access key can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Enter it again in Settings → Backups.",
    );
  }
  const fetchImpl = ctx.services.fetch ?? ((input, init) => fetch(input, init));
  const client = s3ClientFor(config, fetchImpl, dohResolver(fetchImpl));
  return { config, client };
}

function publicConfig(config: OffsiteConfig | null) {
  if (!config) return null;
  const { secretAccessKey: _secret, passphrase: _passphrase, ...rest } = config;
  return {
    ...rest,
    secretAccessKeyReadable: !config.secretAccessKeySet || config.secretAccessKey !== null,
    passphraseReadable: !config.passphraseSet || config.passphrase !== null,
  };
}

function statusOf(ctx: OpContext) {
  const config = readOffsiteConfig(ctx.sqlite);
  const state = readOffsiteState(ctx.sqlite);
  const next = offsiteBackupPendingAt(ctx.sqlite);
  return {
    ok: true as const,
    config: publicConfig(config),
    configured: isConfigured(config),
    lastSuccess: state.lastSuccessAt
      ? {
          at: state.lastSuccessAt,
          folder: state.lastSuccessFolder,
          bytes: state.lastSuccessBytes,
          files: state.lastSuccessFiles,
        }
      : null,
    lastFailure: state.lastFailureAt
      ? {
          at: state.lastFailureAt,
          message: state.lastFailureMessage,
          consecutive: state.consecutiveFailures,
        }
      : null,
    running: state.runFolder ? { since: state.runStartedAt, files: state.runFiles ?? 0 } : null,
    nextRunAt: next === null ? null : new Date(next).toISOString(),
    staleSince: staleSince(config, state),
    restore: readOffsiteRestoreStatus(ctx.sqlite),
    minPassphraseLength: MIN_PASSPHRASE_LENGTH,
  };
}

/** GET /api/backups/offsite */
export const get = defineOp({
  access: "session",
  run: (ctx) => {
    requireOwner(ctx);
    return statusOf(ctx);
  },
});

async function wake(ctx: OpContext) {
  const next = offsiteBackupPendingAt(ctx.sqlite);
  if (next !== null) await ctx.services.scheduleAlarm?.(next);
}

/** PUT /api/backups/offsite `{ password, code?, config }` */
export const save = defineOp({
  access: "session",
  input: OffsiteSaveInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    const c = input.config;
    const endpoint = checkEndpoint(ctx, c.endpoint);
    const before = readOffsiteConfig(ctx.sqlite);
    if (!c.secretAccessKey && !before?.secretAccessKeySet)
      throw new OpError(400, "Enter the secret access key");
    if (c.passphrase && c.passphrase.length < MIN_PASSPHRASE_LENGTH)
      throw new OpError(
        400,
        `The backup passphrase needs at least ${MIN_PASSPHRASE_LENGTH} characters`,
      );
    if (!c.passphrase && !before?.passphraseSet)
      throw new OpError(400, "Choose a backup passphrase");
    saveOffsiteConfig(ctx.sqlite, { ...c, endpoint, pathPrefix: normalizePrefix(c.pathPrefix) });
    ctx.services.recordEvent("backups.offsite_configured", "backups", {
      userSourceId,
      enabled: c.enabled,
      endpointHost: new URL(endpoint).host,
      bucket: c.bucket,
      schedule: c.schedule,
      keepCopies: c.keepCopies,
      passphraseChanged: Boolean(c.passphrase),
    });
    await wake(ctx);
    return statusOf(ctx);
  },
});

/**
 * POST /api/backups/offsite/test: the form's destination. A blank secret uses the saved one, only
 * when the endpoint, bucket and access key are the saved ones.
 */
export const test = defineOp({
  access: "session",
  input: OffsiteTestInput,
  run: async (ctx, input) => {
    requireOwner(ctx);
    const saved = readOffsiteConfig(ctx.sqlite);
    const endpoint = checkEndpoint(ctx, input.endpoint);
    // The saved secret is only ever sent to the saved destination: to test another endpoint,
    // bucket or access key, type the secret again.
    const sameDestination =
      saved !== null &&
      saved.endpoint === endpoint &&
      saved.bucket === input.bucket &&
      saved.accessKeyId === input.accessKeyId;
    if (!input.secretAccessKey && saved?.secretAccessKeySet && !sameDestination)
      throw new OpError(
        400,
        "Enter the secret access key to test a different endpoint, bucket or access key",
      );
    const secret = input.secretAccessKey || saved?.secretAccessKey || "";
    if (!secret) throw new OpError(400, "Enter the secret access key");
    const config: OffsiteConfig = {
      enabled: true,
      endpoint,
      region: input.region || "auto",
      bucket: input.bucket,
      pathPrefix: normalizePrefix(input.pathPrefix),
      accessKeyId: input.accessKeyId,
      secretAccessKey: secret,
      passphrase: null,
      secretAccessKeySet: true,
      passphraseSet: false,
      schedule: "daily",
      keepCopies: 1,
      configuredAt: null,
      updatedAt: null,
    };
    const fetchImpl = ctx.services.fetch ?? ((input, init) => fetch(input, init));
    const error = await testOffsiteConnection(config, fetchImpl, dohResolver(fetchImpl));
    return { ok: true as const, connected: error === null, error };
  },
});

/** POST /api/backups/offsite/run: "Back up now". */
export const runNow = defineOp({
  access: "session",
  run: async (ctx) => {
    requireOwner(ctx);
    const config = readOffsiteConfig(ctx.sqlite);
    if (!config?.enabled || !isConfigured(config))
      throw new OpError(409, "Set up and turn on off-site backups first");
    patchOffsiteState(ctx.sqlite, { retry_at: new Date().toISOString() });
    await wake(ctx);
    return statusOf(ctx);
  },
});

/** A stale warning tries again at most this often (a sign-in in every tab mustn't hammer it). */
const STALE_RETRY_MS = 30 * 60 * 1000;

/**
 * GET /api/backups/offsite/health: whether the owner should be warned that the last good backup is
 * overdue. A run that never started (an alarm lost, a deploy) is tried again now.
 */
export const health = defineOp({
  access: "session",
  run: async (ctx) => {
    requireOwner(ctx);
    const config = readOffsiteConfig(ctx.sqlite);
    const state = readOffsiteState(ctx.sqlite);
    const since = staleSince(config, state);
    if (since && !state.runFolder) {
      const lastTry = Math.max(
        Date.parse(state.retryAt ?? "") || 0,
        Date.parse(state.lastFailureAt ?? "") || 0,
      );
      if (Date.now() - lastTry > STALE_RETRY_MS) {
        patchOffsiteState(ctx.sqlite, { retry_at: new Date().toISOString() });
        await wake(ctx);
      }
    }
    return {
      ok: true as const,
      stale: Boolean(since),
      lastSuccessAt: state.lastSuccessAt,
      lastFailureMessage: since ? state.lastFailureMessage : null,
      schedule: config?.schedule ?? null,
      appVersion: APP_VERSION,
    };
  },
});

/** GET /api/backups/offsite/list: backup folders in the saved destination, newest first (#941). */
export const list = defineOp({
  access: "session",
  run: async (ctx) => {
    requireOwner(ctx);
    const { config, client } = savedS3Client(ctx);
    try {
      const backups = await listOffsiteBackups(client, config.pathPrefix);
      return { ok: true as const, backups };
    } catch (err) {
      if (err instanceof S3Error) {
        throw new OpError(502, `Couldn't list backups in storage: ${err.message}`);
      }
      throw err;
    }
  },
});

/**
 * POST /api/backups/offsite/restore `{ password, code?, folder, passphrase }`: restores a backup
 * directly from the saved off-site bucket (#941), saving a restore point first and queuing R2
 * files to copy back in batches via the Durable Object alarm.
 */
export const restore = defineOp({
  access: "session",
  input: OffsiteRestoreInput,
  run: async (ctx, input) => {
    const { userSourceId } = await requireFreshAuth(ctx, input);
    const lock = restoreRunningOf(ctx.sqlite);
    if (lock.on) throw new OpError(409, "A restore is already in progress.");
    lock.on = true;
    try {
      const { config, client } = savedS3Client(ctx);
      const result = await restoreOffsiteDatabase({
        sqlite: ctx.sqlite,
        client,
        pathPrefix: config.pathPrefix,
        folder: input.folder,
        passphrase: input.passphrase,
        createRestorePoint: () =>
          createRestorePoint(
            ctx.sqlite,
            "before_restore",
            `Before restoring off-site backup ${input.folder}`,
            APP_VERSION,
          ),
      });
      await forgetRestoredCaches(ctx.services);
      const biz = getPrimaryBusiness(ctx.db);
      if (biz?.name) await ctx.services.identity.setBusinessName(biz.name);

      const files = collectFilesToRestore(ctx.sqlite, result.manifestFileKeys);
      const restoreStatus = startOffsiteFileRestore(ctx.sqlite, {
        folder: input.folder.trim().replaceAll(/^\/+|\/+$/g, ""),
        endpoint: config.endpoint,
        region: config.region,
        bucket: config.bucket,
        pathPrefix: config.pathPrefix,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey!,
        passphrase: input.passphrase,
        files,
      });
      if (files.length > 0) await ctx.services.scheduleAlarm?.(Date.now());

      ctx.services.recordEvent("backup.offsite_restored", "backups", {
        userSourceId,
        folder: restoreStatus.folder,
        tables: result.tables,
        rows: result.rows,
        restorePointId: result.restorePointId,
        queuedFiles: files.length,
      });
      return {
        ok: true as const,
        tables: result.tables,
        rows: result.rows,
        migrated: result.migrated,
        restorePointId: result.restorePointId,
        queuedFiles: files.length,
        restore: restoreStatus,
      };
    } finally {
      lock.on = false;
    }
  },
});
