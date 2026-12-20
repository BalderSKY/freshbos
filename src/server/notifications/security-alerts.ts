/**
 * Security emails for self-hosted installs. Once a day the Durable Object alarm
 * (src/server/runtime/database-do.ts) asks GitHub, as the update banner does (src/server/ops/system.ts):
 * - the project's published security advisories: one whose fixed version is newer than the running
 *   version is `security.advisory_published`, told once per advisory;
 * - security-releases.json on the project's main branch, where a coming security release is
 *   announced a couple of days ahead (SECURITY.md): `security.release_announced`, told once per
 *   version and time (a release moved to another time is told again).
 *
 * Each is claimed in `notification_alerts` before it is recorded, as the document alerts are
 * (./document-alerts.ts), and the event emails the owners and admins (./notification-emails.ts).
 * Only the app name leaves the Worker. UPDATE_CHECK=off turns it off, with the banner.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_VERSION, compareVersions } from "../../shared/version";
import { updateChecksOff, updateLinks } from "../ops/system";
import { listTeamMembers } from "../services/auth-service";
import { getMeta, setMeta } from "../services/auth-store";
import { isEmailConfigured } from "../services/email-service";
import { hasPushSubscriptions } from "./push";
import { claimNotificationAlert } from "./preferences";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** When to check GitHub next (app_meta, epoch ms). */
const NEXT_CHECK_KEY = "security_alerts_next_at";
const RELEASE_VERSION = /^v?(\d+\.\d+\.\d+)$/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const PATCHED_VERSION = /(?:^|[^a-z0-9.])v?(\d+\.\d+\.\d+)(?![\d.])/gi;
const SEVERITIES = new Set(["low", "medium", "high", "critical"]);

const repo = () => new URL(REPO_URL).pathname.replaceAll(/^\/|\/$/g, "");

/** GitHub's JSON, or undefined when it can't be read. With `allow404`, 404 is null (no file). */
async function getJson(fetchImpl: Fetch, url: string, allow404 = false): Promise<unknown> {
  try {
    const res = await fetchImpl(url, {
      // Only the app name: no install, business or user details leave the Worker.
      headers: { Accept: "application/vnd.github+json", "User-Agent": APP_NAME },
      signal: AbortSignal.timeout(5000),
    });
    if (allow404 && res.status === 404) return null;
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

const severityOf = (v: unknown) => (SEVERITIES.has(String(v)) ? String(v) : null);

/** Published advisories fixed in a version newer than this one: id, severity, fixed version. */
function newerFixes(json: unknown) {
  if (!Array.isArray(json)) return [];
  return json.flatMap((a) => {
    const id = String(a?.ghsa_id ?? "");
    if (!/^GHSA(-[a-z0-9]{4}){3}$/i.test(id) || !Array.isArray(a.vulnerabilities)) return [];
    const fixed = a.vulnerabilities
      .flatMap((v: any) =>
        [...String(v?.patched_versions ?? "").matchAll(PATCHED_VERSION)].map((m) => m[1]!),
      )
      .sort(compareVersions)
      .at(-1);
    if (!fixed || compareVersions(fixed, APP_VERSION) <= 0) return [];
    return [{ ghsaId: id, severity: severityOf(a.severity), fixedVersion: fixed }];
  });
}

/** Announced releases still to come, for a version newer than this one. */
function comingReleases(json: unknown, now: number) {
  const list = (json as { announcements?: unknown } | null)?.announcements;
  if (!Array.isArray(list)) return [];
  return list.flatMap((n) => {
    const version = String(n?.version ?? "")
      .trim()
      .match(RELEASE_VERSION)?.[1];
    const rawAt = String(n?.releaseAt ?? "").trim();
    const at = ISO_TIMESTAMP.test(rawAt) ? Date.parse(rawAt) : Number.NaN;
    if (!version || !(at > now) || compareVersions(version, APP_VERSION) <= 0) return [];
    return [{ version, releaseAt: new Date(at).toISOString(), severity: severityOf(n.severity) }];
  });
}

/**
 * One alarm step: asks GitHub when a day has passed since it last answered, and records what's new.
 * Returns when to run next (an hour when GitHub couldn't be read), or null when it is off
 * (securityAlertsPendingAt). Never throws.
 */
export async function runSecurityAlertsStep(deps: {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  fetch?: Fetch;
  recordEvent: RecordEvent;
  vars?: Record<string, unknown>;
  now?: number;
}): Promise<number | null> {
  const now = deps.now ?? Date.now();
  const due = securityAlertsPendingAt(deps, deps.vars, now);
  if (due === null || due > now) return due;
  try {
    const fetchImpl = deps.fetch ?? fetch;
    const [advisories, notice] = await Promise.all([
      getJson(
        fetchImpl,
        `https://api.github.com/repos/${repo()}/security-advisories?state=published&per_page=100`,
      ),
      getJson(
        fetchImpl,
        `https://raw.githubusercontent.com/${repo()}/main/security-releases.json`,
        true,
      ),
    ]);
    const links = { updateLinks: updateLinks(deps.vars) };
    const fixes = newerFixes(advisories).filter((f) =>
      claimNotificationAlert(deps.sqlite, `security_advisory:${f.ghsaId}`),
    );
    if (fixes.length)
      deps.recordEvent("security.advisory_published", "updates", { advisories: fixes, ...links });
    for (const r of comingReleases(notice, now))
      if (claimNotificationAlert(deps.sqlite, `security_release:${r.version}:${r.releaseAt}`))
        deps.recordEvent("security.release_announced", "updates", { ...r, ...links });
    const next = now + (advisories === undefined || notice === undefined ? HOUR_MS : DAY_MS);
    setMeta(deps.sqlite, NEXT_CHECK_KEY, String(next));
    return next;
  } catch (err) {
    console.error(`[${APP_NAME}] Security alerts step failed`, err);
    try {
      setMeta(deps.sqlite, NEXT_CHECK_KEY, String(now + HOUR_MS));
    } catch {
      // Best effort: the alarm will still wait an hour unless another alarm fires first.
    }
    return now + HOUR_MS;
  }
}

/** Whether an active owner or admin with Settings access has a push subscription (mirrors toRecipients). */
function hasRecipientPushSubscription(db: DatabaseClient, sqlite: SqliteDatabase): boolean {
  if (!hasPushSubscriptions(sqlite)) return false;
  const ids = new Set(
    (
      sqlite.prepare("SELECT DISTINCT user_source_id FROM push_subscriptions").all() as Array<{
        user_source_id: string;
      }>
    ).map((r) => r.user_source_id),
  );
  return listTeamMembers(db).some(
    (m) =>
      m.status === "Active" &&
      (m.role === "owner" || m.role === "admin") &&
      m.permissions.modules.settings &&
      ids.has(m.userSourceId),
  );
}

/**
 * When the next check is due (now if never), or null when UPDATE_CHECK is off or nobody could be
 * told (no email or eligible push set up), so an idle business stays idle. Never throws.
 */
export function securityAlertsPendingAt(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase },
  vars: Record<string, unknown> | undefined,
  now = Date.now(),
): number | null {
  if (updateChecksOff(vars)) return null;
  try {
    // shortcut: email set up later is checked at the next alarm or start-up, not at once; fine for a daily check.
    if (!isEmailConfigured(deps.db) && !hasRecipientPushSubscription(deps.db, deps.sqlite))
      return null;
    const next = Number(getMeta(deps.sqlite, NEXT_CHECK_KEY));
    return next > 0 ? next : now;
  } catch {
    return null;
  }
}
