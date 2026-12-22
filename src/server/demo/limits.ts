/**
 * How much work one demo may cause (docs/demo.md). A visitor is anonymous, so a script must not be
 * able to grow its database or write rows for hours. Counters live in the demo's own database and go
 * with it. The size limits every install has are in docs/limits.md.
 */
import { count } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { recurringExpenses, recurringProfiles, retainers } from "../../db/schema";
import { OpError } from "../ops/types";
import { durableRateLimit, durableRateLimitReached } from "../services/auth-store";
import { isDemoDatabase } from "./outbox";
import { DEMO_MAX_DATABASE_BYTES } from "./uploads";

/** Requests that may change something: a person clicking around stays far below both. */
export const DEMO_WRITES_PER_MINUTE = 120;
export const DEMO_WRITES_PER_DEMO = 2_000;
/** Statement imports, previews included: each one reads and writes a row per transaction. */
export const DEMO_STATEMENTS_PER_DEMO = 20;
/** Templates of each kind: recurring invoices, recurring expenses, retainers. */
export const DEMO_MAX_TEMPLATES = 20;
/** Invoices and expenses the background job may make from them. */
export const DEMO_MAX_SCHEDULED_RECORDS = 2_000;

const MINUTE_MS = 60_000;
/** Longer than any demo lives (DEMO_TTL_HOURS is at most 168). */
const LIFETIME_MS = 8 * 24 * 60 * MINUTE_MS;

const STATEMENT_OPS = new Set(["banking.importStatement", "banking.parsePreview"]);

/** Counts a request that may write, or throws 429. A refused one isn't counted, so it writes nothing. */
export function countDemoWrite(sqlite: SqliteDatabase, op: string, method: string): void {
  if (method === "GET" || method === "HEAD" || op === "auth.logout") return;
  const limits: Array<[key: string, limit: number, windowMs: number, message: string]> = [
    [
      "demo-writes-minute",
      DEMO_WRITES_PER_MINUTE,
      MINUTE_MS,
      "That's a lot of changes at once. Wait a minute and try again.",
    ],
    [
      "demo-writes",
      DEMO_WRITES_PER_DEMO,
      LIFETIME_MS,
      "This demo has reached its limit of changes. Start over to get a fresh one.",
    ],
  ];
  if (STATEMENT_OPS.has(op))
    limits.push([
      "demo-statements",
      DEMO_STATEMENTS_PER_DEMO,
      LIFETIME_MS,
      `A demo can read ${DEMO_STATEMENTS_PER_DEMO} bank statements. Start over to get a fresh one.`,
    ]);
  for (const [key, limit, , message] of limits)
    if (!durableRateLimitReached(sqlite, key, limit).allowed)
      throw new OpError(429, message, { demo: "limit" });
  for (const [key, limit, windowMs] of limits) durableRateLimit(sqlite, key, limit, windowMs);
}

/** Refuses another template once a demo has DEMO_MAX_TEMPLATES of that kind. Nothing elsewhere. */
export function assertDemoTemplateRoom(
  db: DatabaseClient,
  table: typeof recurringProfiles | typeof recurringExpenses | typeof retainers,
): void {
  if (!isDemoDatabase(db)) return;
  const existing = db.select({ n: count() }).from(table).get()?.n ?? 0;
  if (existing >= DEMO_MAX_TEMPLATES)
    throw new OpError(
      413,
      `A demo can have ${DEMO_MAX_TEMPLATES} recurring templates of each kind.`,
      { demo: "limit" },
    );
}

/**
 * The room a demo's background job has left. It is asked before every record (`takeRecord`), not only
 * between steps: one step can make 600 records, each with notes of 100,000 characters.
 */
export function demoBackgroundRoom(sqlite: SqliteDatabase, databaseSize: () => number) {
  const KEY = "demo-scheduled-records";
  const fits = () => databaseSize() <= DEMO_MAX_DATABASE_BYTES;
  return {
    left: () => fits() && durableRateLimitReached(sqlite, KEY, DEMO_MAX_SCHEDULED_RECORDS).allowed,
    takeRecord: () =>
      fits() && durableRateLimit(sqlite, KEY, DEMO_MAX_SCHEDULED_RECORDS, LIFETIME_MS).allowed,
  };
}
