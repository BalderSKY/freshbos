/**
 * Off-site backups (#911): a full run against a fake S3-compatible bucket (multipart uploads,
 * incremental file copies, keeping N copies), failures and retries, the overdue warning, and
 * owner-only access to Settings → Backups → Off-site backups.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { decryptBytes } from "./encryption";
import { applyRetention, offsiteBackupPendingAt, runOffsiteBackupStep } from "./run";
import { createS3Client } from "./s3-client";
import {
  DAY_MS,
  readOffsiteConfig,
  readOffsiteState,
  saveOffsiteConfig,
  staleSince,
} from "./store";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

const PASS = "a long backup passphrase";
const ENDPOINT = "https://s3.example.com";

/** An S3-compatible bucket in memory, answering the calls the backup makes. */
function fakeS3() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  const calls: string[] = [];
  const state = { failWith: null as number | null, multipartsCompleted: 0 };
  const fetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/"))
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    if (state.failWith)
      return new Response(
        `<Error><Code>InvalidAccessKeyId</Code><Message>The key is wrong</Message></Error>`,
        { status: state.failWith },
      );
    const [, bucket, ...rest] = url.pathname.split("/");
    expect(bucket).toBe("books-backup");
    const key = rest.map(decodeURIComponent).join("/");
    const body = init.body ? new Uint8Array(init.body as ArrayBuffer) : new Uint8Array();
    calls.push(`${method} ${key}${url.search}`);
    if (method === "PUT" && url.searchParams.has("uploadId")) {
      uploads
        .get(url.searchParams.get("uploadId")!)!
        .parts.set(Number(url.searchParams.get("partNumber")), body);
      return new Response("", {
        headers: { etag: `"part-${url.searchParams.get("partNumber")}"` },
      });
    }
    if (method === "PUT") {
      objects.set(key, body);
      return new Response("");
    }
    if (method === "POST" && url.searchParams.has("uploads")) {
      const id = `upload-${uploads.size + 1}`;
      uploads.set(id, { key, parts: new Map() });
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    if (method === "POST" && url.searchParams.has("uploadId")) {
      const upload = uploads.get(url.searchParams.get("uploadId")!)!;
      const parts = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, p]) => p);
      objects.set(upload.key, Buffer.concat(parts));
      uploads.delete(url.searchParams.get("uploadId")!);
      state.multipartsCompleted++;
      return new Response("<CompleteMultipartUploadResult/>");
    }
    if (method === "DELETE" && url.searchParams.has("uploadId")) {
      uploads.delete(url.searchParams.get("uploadId")!);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const delimiter = url.searchParams.get("delimiter");
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      if (delimiter) {
        const folders = [
          ...new Set(
            keys
              .map((k) => k.slice(prefix.length))
              .filter((k) => k.includes(delimiter))
              .map((k) => prefix + k.slice(0, k.indexOf(delimiter) + 1)),
          ),
        ];
        return new Response(
          `<ListBucketResult>${folders.map((f) => `<CommonPrefixes><Prefix>${f}</Prefix></CommonPrefixes>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
        );
      }
      return new Response(
        `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
      );
    }
    return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
  };
  return { objects, calls, state, fetch };
}

async function setUp(env = {}) {
  const t = createTestApp(env);
  apps.push(t);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

function configure(t: TestApp, overrides: Partial<Parameters<typeof saveOffsiteConfig>[1]> = {}) {
  saveOffsiteConfig(t.sqlite, {
    enabled: true,
    endpoint: ENDPOINT,
    region: "auto",
    bucket: "books-backup",
    pathPrefix: "freshbos",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret-example-key",
    passphrase: PASS,
    schedule: "daily",
    keepCopies: 2,
    ...overrides,
  });
}

async function addStoredFile(t: TestApp, key: string, bytes: Uint8Array) {
  await t.backend.services.storage.put(key, bytes, "application/pdf");
  t.sqlite
    .prepare(
      "INSERT INTO files (source_id, local_path, byte_length, storage_status, raw_json) VALUES (?, ?, ?, 'stored', '{}')",
    )
    .run(`file-${key}`, key, bytes.byteLength);
}

function step(t: TestApp, s3: ReturnType<typeof fakeS3>, now: number, extra = {}) {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const run = runOffsiteBackupStep({
    sqlite: t.sqlite,
    storage: t.backend.services.storage,
    fetch: s3.fetch,
    recordEvent: (type, source, payload) => {
      events.push({ type, payload });
      t.backend.services.recordEvent(type, source, payload);
    },
    mirrorForBackup: () => t.backend.services.identity.mirrorForBackup(),
    source: "https://books.example.com",
    appVersion: "test",
    now: () => now,
    ...extra,
  });
  return run.then((next) => ({ next, events }));
}

const folders = (s3: ReturnType<typeof fakeS3>) =>
  [
    ...new Set(
      [...s3.objects.keys()].filter((k) => k.includes("/backups/")).map((k) => k.split("/")[2]),
    ),
  ].sort();

describe("off-site backup runs", () => {
  it("uploads the encrypted database and files, then copies only new or changed files", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    await addStoredFile(t, "receipts/a.pdf", new TextEncoder().encode("%PDF-1.4 receipt a"));
    await addStoredFile(t, "receipts/b.pdf", new TextEncoder().encode("%PDF-1.4 receipt b"));
    configure(t);
    const start = Date.parse("2026-12-20T02:00:00Z");
    expect(offsiteBackupPendingAt(t.sqlite, start)).toBeLessThanOrEqual(start);

    const first = await step(t, s3, start);
    const [folder] = folders(s3);
    expect(folder).toMatch(/^freshbos-2026-12-20T02-00-00-000Z$/);
    const sql = await decryptBytes(
      PASS,
      s3.objects.get(`freshbos/backups/${folder}/database.sql.enc`)!,
    );
    const text = new TextDecoder().decode(sql);
    expect(text).toMatch(/^-- Freshbos backup of https:\/\/books\.example\.com/);
    expect(text).toContain(TEST_BUSINESS.name);
    // Nothing readable at the destination.
    expect(
      Buffer.from(s3.objects.get(`freshbos/backups/${folder}/database.sql.enc`)!).toString(),
    ).not.toContain(TEST_BUSINESS.name);
    const manifest = JSON.parse(
      new TextDecoder().decode(
        await decryptBytes(PASS, s3.objects.get(`freshbos/backups/${folder}/manifest.json.enc`)!),
      ),
    );
    expect(manifest.tables.length).toBeGreaterThan(10);
    expect(
      new TextDecoder().decode(
        await decryptBytes(PASS, s3.objects.get("freshbos/files/receipts/a.pdf.enc")!),
      ),
    ).toBe("%PDF-1.4 receipt a");
    const state = readOffsiteState(t.sqlite);
    expect(state.lastSuccessAt).toBe(new Date(start).toISOString());
    expect(state.lastSuccessFiles).toBe(2);
    expect(first.next).toBe(start + DAY_MS);
    expect(first.events).toEqual([]);

    // A day later: the files are already there; only a new one is copied.
    await addStoredFile(t, "receipts/c.pdf", new TextEncoder().encode("%PDF-1.4 receipt c"));
    s3.calls.length = 0;
    await step(t, s3, start + DAY_MS);
    const fileWrites = s3.calls.filter((c) => c.startsWith("PUT freshbos/files/"));
    expect(fileWrites).toEqual(["PUT freshbos/files/receipts/c.pdf.enc"]);
    expect(readOffsiteState(t.sqlite).lastSuccessFiles).toBe(1);

    // A file whose size changed is copied again.
    t.sqlite.prepare("UPDATE files SET byte_length = 99 WHERE local_path = 'receipts/a.pdf'").run();
    s3.calls.length = 0;
    await step(t, s3, start + 2 * DAY_MS);
    expect(s3.calls.filter((c) => c.startsWith("PUT freshbos/files/"))).toEqual([
      "PUT freshbos/files/receipts/a.pdf.enc",
    ]);
    // Keep 2: the first copy is gone.
    expect(folders(s3)).toHaveLength(2);
    expect(folders(s3)).not.toContain(folder);
  });

  it("streams big uploads as multipart parts", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    const big = new Uint8Array(300_000).map((_, i) => i % 251);
    await addStoredFile(t, "projects/big.zip", big);
    configure(t);
    await step(t, s3, Date.now(), { partBytes: 64 * 1024 });
    expect(s3.state.multipartsCompleted).toBeGreaterThanOrEqual(1);
    expect(s3.calls.filter((c) => c.includes("partNumber=")).length).toBeGreaterThan(4);
    expect(
      await decryptBytes(PASS, s3.objects.get("freshbos/files/projects/big.zip.enc")!),
    ).toEqual(big);
  });

  it("carries on at the next alarm when the time runs out", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    for (const n of [1, 2, 3]) await addStoredFile(t, `receipts/${n}.pdf`, new Uint8Array([n]));
    configure(t);
    let clock = Date.parse("2026-12-20T02:00:00Z");
    // Every read of the clock moves it on a minute: the budget runs out after the database.
    const res = await runOffsiteBackupStep({
      sqlite: t.sqlite,
      storage: t.backend.services.storage,
      fetch: s3.fetch,
      recordEvent: () => {},
      mirrorForBackup: async () => {},
      source: "x",
      appVersion: "test",
      now: () => (clock += 60_000),
      budgetMs: 90_000,
    });
    const state = readOffsiteState(t.sqlite);
    expect(state.runFolder).not.toBeNull();
    expect(state.lastSuccessAt).toBeNull();
    expect(res).toBe(clock);
    await step(t, s3, clock);
    expect(readOffsiteState(t.sqlite).runFolder).toBeNull();
    expect([...s3.objects.keys()].filter((k) => k.startsWith("freshbos/files/"))).toHaveLength(3);
    // One backup folder, not two.
    expect(folders(s3)).toHaveLength(1);
  });

  it("records a failure, tells the owner once, and retries with backoff", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    s3.state.failWith = 403;
    configure(t);
    const start = Date.parse("2026-12-20T02:00:00Z");
    const first = await step(t, s3, start);
    expect(first.events.map((e) => e.type)).toEqual(["backups.offsite_failed"]);
    expect(String(first.events[0].payload.message)).toContain("InvalidAccessKeyId");
    expect(readOffsiteState(t.sqlite).lastFailureMessage).toMatch(/403 InvalidAccessKeyId/);
    expect(first.next).toBe(start + 60 * 60 * 1000);
    const second = await step(t, s3, start + 60 * 60 * 1000);
    expect(second.events).toEqual([]);
    expect(second.next).toBe(start + 60 * 60 * 1000 + 3 * 60 * 60 * 1000);
    // The owner's email is queued once.
    const emails = t.sqlite
      .prepare(
        "SELECT subject, to_email FROM notification_emails WHERE kind = 'offsite_backup_failed'",
      )
      .all() as Array<{ subject: string; to_email: string }>;
    expect(emails.length).toBeLessThanOrEqual(1);
    // Working again.
    s3.state.failWith = null;
    const third = await step(t, s3, start + 5 * 60 * 60 * 1000);
    expect(third.events.map((e) => e.type)).toEqual(["backups.offsite_recovered"]);
    expect(readOffsiteState(t.sqlite).consecutiveFailures).toBe(0);
  });

  it("keeps the newest N backup folders", async () => {
    const s3 = fakeS3();
    const client = createS3Client(
      {
        endpoint: ENDPOINT,
        region: "auto",
        bucket: "books-backup",
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "secret-example-key",
      },
      s3.fetch,
    );
    for (const day of ["01", "02", "03", "04"]) {
      s3.objects.set(
        `p/backups/freshbos-2026-12-${day}T00-00-00-000Z/database.sql.enc`,
        new Uint8Array([1]),
      );
      s3.objects.set(
        `p/backups/freshbos-2026-12-${day}T00-00-00-000Z/manifest.json.enc`,
        new Uint8Array([1]),
      );
    }
    s3.objects.set("p/files/receipts/a.pdf.enc", new Uint8Array([1]));
    s3.objects.set("p/backups/someone-elses/notes.txt", new Uint8Array([1]));
    expect(await applyRetention(client, "p/", 2)).toBe(2);
    expect([...s3.objects.keys()].sort()).toEqual([
      "p/backups/freshbos-2026-12-03T00-00-00-000Z/database.sql.enc",
      "p/backups/freshbos-2026-12-03T00-00-00-000Z/manifest.json.enc",
      "p/backups/freshbos-2026-12-04T00-00-00-000Z/database.sql.enc",
      "p/backups/freshbos-2026-12-04T00-00-00-000Z/manifest.json.enc",
      "p/backups/someone-elses/notes.txt",
      "p/files/receipts/a.pdf.enc",
    ]);
  });
});

describe("overdue warning", () => {
  it("is stale after the schedule plus a margin, counted from the last good backup", async () => {
    const t = await setUp();
    configure(t);
    const config = readOffsiteConfig(t.sqlite);
    const state = readOffsiteState(t.sqlite);
    const on = Date.parse(config!.configuredAt!);
    // Never backed up: counted from when it was turned on.
    expect(staleSince(config, state, on + 2 * DAY_MS - 1)).toBeNull();
    expect(staleSince(config, state, on + 2 * DAY_MS + 1)).not.toBeNull();
    const done = { ...state, lastSuccessAt: new Date(on + 10 * DAY_MS).toISOString() };
    expect(staleSince(config, done, on + 11 * DAY_MS)).toBeNull();
    expect(staleSince(config, done, on + 12 * DAY_MS + 1)).toBe(done.lastSuccessAt);
    // Weekly: a week and two days.
    const weekly = { ...config!, schedule: "weekly" as const };
    expect(staleSince(weekly, done, on + 18 * DAY_MS)).toBeNull();
    expect(staleSince(weekly, done, on + 19 * DAY_MS + 1)).not.toBeNull();
    // Off: never stale.
    expect(staleSince({ ...config!, enabled: false }, done, on + 100 * DAY_MS)).toBeNull();
  });

  it("warns the owner and tries again when they sign in", async () => {
    const alarms: number[] = [];
    const t = createTestApp({}, { scheduleAlarm: (at) => void alarms.push(at) });
    apps.push(t);
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    configure(t);
    const fresh = await t.request("GET", "/api/backups/offsite/health");
    expect(fresh.status).toBe(200);
    expect(fresh.json.stale).toBe(false);
    // Turned on three days ago and never finished (the alarm was lost).
    const old = new Date(Date.now() - 3 * DAY_MS).toISOString();
    t.sqlite
      .prepare("UPDATE offsite_backup_config SET configured_at = ?, retry_at = NULL")
      .run(old);
    alarms.length = 0;
    const stale = await t.request("GET", "/api/backups/offsite/health");
    expect(stale.json.stale).toBe(true);
    expect(readOffsiteState(t.sqlite).retryAt).not.toBeNull();
    expect(alarms.length).toBe(1);
    expect(alarms[0]).toBeLessThanOrEqual(Date.now());
    // A second check right after doesn't ask again.
    await t.request("GET", "/api/backups/offsite/health");
    expect(alarms.length).toBe(1);
  });
});

describe("Settings → Backups → Off-site backups: who may use it", () => {
  async function inviteAdmin(t: TestApp): Promise<string> {
    const owner = t.getCookie();
    const res = await t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Admin",
      email: "admin@example.com",
      role: "admin",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const token = new URL(res.json.inviteUrl).searchParams.get("reset");
    t.setCookie("");
    expect(
      (
        await t.request("POST", "/api/auth/reset-password", {
          token,
          password: "admin-password-123",
        })
      ).status,
    ).toBe(200);
    const cookie = t.getCookie();
    t.setCookie(owner);
    return cookie;
  }

  const body = (password: string) => ({
    password,
    config: {
      enabled: true,
      endpoint: ENDPOINT,
      region: "auto",
      bucket: "books-backup",
      pathPrefix: "freshbos",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret-example-key",
      passphrase: PASS,
      schedule: "weekly",
      keepCopies: 4,
    },
  });

  it("is for the owner only, and saving needs their password", async () => {
    const t = await setUp({ vars: { SETTINGS_ENCRYPTION_KEY: "x".repeat(40) } });
    const adminCookie = await inviteAdmin(t);
    t.setCookie(adminCookie);
    expect((await t.request("GET", "/api/backups/offsite")).status).toBe(403);
    expect(
      (await t.request("PUT", "/api/backups/offsite", body("admin-password-123"))).status,
    ).toBe(403);
    expect((await t.request("POST", "/api/backups/offsite/test", body("").config)).status).toBe(
      403,
    );
    expect((await t.request("POST", "/api/backups/offsite/run")).status).toBe(403);
    expect((await t.request("GET", "/api/backups/offsite/health")).status).toBe(403);
    expect(readOffsiteConfig(t.sqlite)).toBeNull();

    // The owner: a wrong password saves nothing.
    await t.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email,
      password: TEST_OWNER.password,
    });
    expect((await t.request("PUT", "/api/backups/offsite", body("not-the-password"))).status).toBe(
      403,
    );
    expect(readOffsiteConfig(t.sqlite)).toBeNull();
    const short = body(TEST_OWNER.password);
    short.config.passphrase = "short";
    expect((await t.request("PUT", "/api/backups/offsite", short)).status).toBe(400);

    const saved = await t.request("PUT", "/api/backups/offsite", body(TEST_OWNER.password));
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.config.schedule).toBe("weekly");
    expect(saved.json.config.secretAccessKeySet).toBe(true);
    // Secrets never come back, and are sealed at rest.
    const got = await t.request("GET", "/api/backups/offsite");
    expect(JSON.stringify(got.json)).not.toContain("secret-example-key");
    expect(JSON.stringify(got.json)).not.toContain(PASS);
    const row = t.sqlite
      .prepare("SELECT secret_access_key, passphrase FROM offsite_backup_config")
      .get() as { secret_access_key: string; passphrase: string };
    expect(row.secret_access_key).toMatch(/^enc:v1:/);
    expect(row.passphrase).toMatch(/^enc:v1:/);
    expect(readOffsiteConfig(t.sqlite)!.passphrase).toBe(PASS);

    // Saved again with blank secrets: kept.
    const again = body(TEST_OWNER.password);
    again.config.secretAccessKey = "";
    again.config.passphrase = "";
    expect((await t.request("PUT", "/api/backups/offsite", again)).status).toBe(200);
    expect(readOffsiteConfig(t.sqlite)!.secretAccessKey).toBe("secret-example-key");

    // Never in a backup file.
    const list = await t.request("GET", "/api/backups");
    expect(list.status).toBe(200);
    const { listExportTables } = await import("../ops/admin");
    const tables = listExportTables(t.sqlite).tables.map((x) => x.name);
    expect(tables).not.toContain("offsite_backup_config");
    expect(tables).not.toContain("offsite_backup_files");
  });

  it("refuses an endpoint that isn't https or has a path", async () => {
    const t = await setUp();
    for (const endpoint of ["http://s3.example.com", "https://s3.example.com/bucket", "ftp://x"]) {
      const b = body(TEST_OWNER.password);
      b.config.endpoint = endpoint;
      expect((await t.request("PUT", "/api/backups/offsite", b)).status, endpoint).toBe(400);
    }
  });
});
