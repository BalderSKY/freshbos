/**
 * Settings → Backups → Off-site backups (#911): a copy of the books, and the uploaded files, in an
 * S3-compatible bucket the owner controls (Cloudflare R2 in another account, Backblaze B2, AWS S3,
 * Wasabi, MinIO), daily or weekly, encrypted with a passphrase only the owner knows.
 *
 * Saving asks for the owner's password again: it decides where a copy of the whole database goes.
 * Server: src/server/ops/offsite-backups.ts and src/server/offsite/.
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudUpload } from "lucide-react";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { ApiError, apiGet, apiSend, errorMessage } from "../lib/api";
import { DecimalInput } from "../components/decimal-input";
import { Modal } from "../components/form-bits";
import { useToast } from "../components/toast";

export const OFFSITE_KEY = ["backups-offsite"] as const;
const DOCS_URL = `${REPO_URL}/blob/main/docs/offsite-backups.md`;

type OffsiteStatus = {
  config: {
    enabled: boolean;
    endpoint: string;
    region: string;
    bucket: string;
    pathPrefix: string;
    accessKeyId: string;
    secretAccessKeySet: boolean;
    passphraseSet: boolean;
    secretAccessKeyReadable: boolean;
    passphraseReadable: boolean;
    schedule: "daily" | "weekly";
    keepCopies: number;
    updatedAt: string | null;
  } | null;
  configured: boolean;
  lastSuccess: {
    at: string;
    folder: string | null;
    bytes: number | null;
    files: number | null;
  } | null;
  lastFailure: { at: string; message: string | null; consecutive: number } | null;
  running: { since: string | null; files: number } | null;
  nextRunAt: string | null;
  staleSince: string | null;
  minPassphraseLength: number;
};

type Form = {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  pathPrefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  passphrase: string;
  passphraseAgain: string;
  schedule: "daily" | "weekly";
  keepCopies: number;
};

const EMPTY: Form = {
  enabled: true,
  endpoint: "",
  region: "auto",
  bucket: "",
  pathPrefix: "freshbos",
  accessKeyId: "",
  secretAccessKey: "",
  passphrase: "",
  passphraseAgain: "",
  schedule: "daily",
  keepCopies: 14,
};

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

function size(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function OffsiteBackupsSection({ twoFactorRequired }: { twoFactorRequired: boolean }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data, error } = useQuery({
    queryKey: OFFSITE_KEY,
    queryFn: () => apiGet<OffsiteStatus>("/api/backups/offsite"),
    // While a backup runs, check on it.
    refetchInterval: (q) => (q.state.data?.running ? 10_000 : false),
  });
  const [form, setForm] = useState<Form>(EMPTY);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);

  // Filled from the saved settings when they load or are saved (not at every refresh).
  const savedAt = data?.config?.updatedAt ?? null;
  useEffect(() => {
    const c = data?.config;
    if (!c) return;
    setForm({
      ...EMPTY,
      enabled: c.enabled,
      endpoint: c.endpoint,
      region: c.region,
      bucket: c.bucket,
      pathPrefix: c.pathPrefix.replace(/\/$/, ""),
      accessKeyId: c.accessKeyId,
      schedule: c.schedule,
      keepCopies: c.keepCopies,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedAt]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const minLength = data?.minPassphraseLength ?? 12;
  const passphraseProblem = form.passphrase
    ? form.passphrase.length < minLength
      ? `At least ${minLength} characters.`
      : form.passphrase !== form.passphraseAgain
        ? "The two passphrases don't match."
        : null
    : data?.config?.passphraseSet
      ? null
      : "Choose a passphrase.";
  const canSave =
    form.endpoint.trim() &&
    form.bucket.trim() &&
    form.accessKeyId.trim() &&
    (form.secretAccessKey || data?.config?.secretAccessKeySet) &&
    !passphraseProblem;

  const destination = () => ({
    endpoint: form.endpoint.trim(),
    region: form.region.trim() || "auto",
    bucket: form.bucket.trim(),
    pathPrefix: form.pathPrefix.trim(),
    accessKeyId: form.accessKeyId.trim(),
    secretAccessKey: form.secretAccessKey,
  });

  const test = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiSend<{ connected: boolean; error: string | null }>(
        "/api/backups/offsite/test",
        "POST",
        destination(),
      );
      setTestResult(
        res.connected
          ? { ok: true, message: `Connected: ${APP_NAME} can write, list and delete there.` }
          : { ok: false, message: res.error ?? "Couldn't connect." },
      );
    } catch (err) {
      setTestResult({ ok: false, message: errorMessage(err, "Couldn't test the connection.") });
    } finally {
      setTesting(false);
    }
  };

  const backUpNow = async () => {
    setRunning(true);
    try {
      queryClient.setQueryData(OFFSITE_KEY, await apiSend("/api/backups/offsite/run", "POST"));
      toast("Backing up now. This page shows when it's done.", "success");
    } catch (err) {
      toast(errorMessage(err, "Couldn't start the backup."), "error");
    } finally {
      setRunning(false);
    }
  };

  const c = data?.config;
  return (
    <section
      className="card"
      style={{ padding: 20, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 12 }}
    >
      <h2 style={{ margin: 0, fontSize: 16, display: "flex", alignItems: "center", gap: 8 }}>
        <CloudUpload size={16} /> Off-site backups
      </h2>
      <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
        A copy of this business's books and uploaded files, made automatically in storage you
        control outside this Cloudflare account: Cloudflare R2 in another account, Backblaze B2, AWS
        S3 or any S3-compatible bucket. Everything is encrypted with your backup passphrase before
        it leaves, so the storage provider can't read it.{" "}
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
          How to set it up and restore
        </a>
      </p>
      {error ? (
        <div className="notice warn" role="alert">
          {errorMessage(error, "Couldn't load off-site backups.")}
        </div>
      ) : null}

      {data && c ? (
        <div
          style={{
            display: "grid",
            gap: 4,
            padding: 12,
            border: "1px solid var(--border)",
            borderRadius: 8,
            fontSize: 13.5,
          }}
        >
          <div>
            <strong>Last backup: </strong>
            {data.lastSuccess
              ? `${when(data.lastSuccess.at)}${data.lastSuccess.bytes !== null ? ` · ${size(data.lastSuccess.bytes)} uploaded` : ""}${data.lastSuccess.files ? ` · ${data.lastSuccess.files} new files` : ""}`
              : "none yet"}
          </div>
          {data.running ? (
            <div className="muted">
              Backing up now{data.running.files ? ` (${data.running.files} files copied)` : ""}…
            </div>
          ) : null}
          {data.lastFailure && (!data.lastSuccess || data.lastFailure.at > data.lastSuccess.at) ? (
            <div style={{ color: "var(--danger-text)" }}>
              <strong>Last attempt failed</strong> ({when(data.lastFailure.at)}):{" "}
              {data.lastFailure.message}
            </div>
          ) : null}
          {data.staleSince ? (
            <div style={{ color: "var(--amber)" }}>
              The last good backup is older than the schedule allows. It's being tried again.
            </div>
          ) : null}
          {c.enabled && data.nextRunAt && !data.running ? (
            <div className="muted">Next backup: {when(data.nextRunAt)}</div>
          ) : null}
          {!c.enabled ? <div className="muted">Off-site backups are off.</div> : null}
          {!c.secretAccessKeyReadable || !c.passphraseReadable ? (
            <div style={{ color: "var(--danger-text)" }}>
              The saved {c.secretAccessKeyReadable ? "passphrase" : "secret access key"} can't be
              read (was SETTINGS_ENCRYPTION_KEY changed?). Enter it again and save.
            </div>
          ) : null}
          {c.enabled && data.configured ? (
            <div style={{ marginTop: 6 }}>
              <button
                type="button"
                className="btn btn-secondary sm"
                disabled={running || Boolean(data.running)}
                onClick={() => void backUpNow()}
              >
                Back up now
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSave) setConfirming(true);
        }}
        style={{ display: "grid", gap: 10, fontSize: 13.5 }}
      >
        <label style={{ display: "grid", gap: 4 }}>
          <span>Endpoint</span>
          <input
            className="input"
            placeholder="https://<account id>.r2.cloudflarestorage.com"
            value={form.endpoint}
            onChange={(e) => set("endpoint", e.target.value)}
          />
        </label>
        <div
          style={{
            display: "grid",
            gap: 10,
            gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          }}
        >
          <label style={{ display: "grid", gap: 4 }}>
            <span>Bucket</span>
            <input
              className="input"
              value={form.bucket}
              onChange={(e) => set("bucket", e.target.value)}
            />
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Region</span>
            <input
              className="input"
              placeholder="auto"
              value={form.region}
              onChange={(e) => set("region", e.target.value)}
            />
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Folder in the bucket</span>
            <input
              className="input"
              placeholder="freshbos"
              value={form.pathPrefix}
              onChange={(e) => set("pathPrefix", e.target.value)}
            />
          </label>
        </div>
        <div
          style={{
            display: "grid",
            gap: 10,
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          }}
        >
          <label style={{ display: "grid", gap: 4 }}>
            <span>Access key ID</span>
            <input
              className="input"
              autoComplete="off"
              value={form.accessKeyId}
              onChange={(e) => set("accessKeyId", e.target.value)}
            />
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Secret access key</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              placeholder={c?.secretAccessKeySet ? "Saved (leave blank to keep it)" : ""}
              value={form.secretAccessKey}
              onChange={(e) => set("secretAccessKey", e.target.value)}
            />
          </label>
        </div>
        <div>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={
              testing ||
              !form.endpoint.trim() ||
              !form.bucket.trim() ||
              !form.accessKeyId.trim() ||
              !(form.secretAccessKey || c?.secretAccessKeySet)
            }
            onClick={() => void test()}
          >
            {testing ? "Testing…" : "Test connection"}
          </button>
          {testResult ? (
            <span
              role="status"
              style={{
                marginLeft: 10,
                color: testResult.ok ? "var(--success-text, inherit)" : "var(--danger-text)",
              }}
            >
              {testResult.message}
            </span>
          ) : null}
        </div>

        <div
          style={{
            display: "grid",
            gap: 10,
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          }}
        >
          <label style={{ display: "grid", gap: 4 }}>
            <span>{c?.passphraseSet ? "New backup passphrase" : "Backup passphrase"}</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              placeholder={
                c?.passphraseSet ? "Saved (leave blank to keep it)" : `${minLength}+ characters`
              }
              value={form.passphrase}
              onChange={(e) => set("passphrase", e.target.value)}
            />
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Passphrase again</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              value={form.passphraseAgain}
              onChange={(e) => set("passphraseAgain", e.target.value)}
            />
          </label>
        </div>
        <p style={{ margin: 0, fontSize: 13, color: "var(--amber)" }}>
          Write the passphrase down somewhere other than {APP_NAME}. Without it, nobody can restore
          the off-site copies: not you, and not {APP_NAME}. Changing it applies to new copies only;
          older ones still need the old passphrase.
        </p>
        {form.passphrase && passphraseProblem ? (
          <span style={{ fontSize: 12.5, color: "var(--danger-text)" }}>{passphraseProblem}</span>
        ) : null}

        <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "end" }}>
          <label style={{ display: "grid", gap: 4 }}>
            <span>How often</span>
            <select
              className="input"
              value={form.schedule}
              onChange={(e) => set("schedule", e.target.value as Form["schedule"])}
            >
              <option value="daily">Every day</option>
              <option value="weekly">Every week</option>
            </select>
          </label>
          <label style={{ display: "grid", gap: 4 }}>
            <span>Copies to keep</span>
            <DecimalInput
              className="input"
              maxDecimals={0}
              maxIntegerDigits={3}
              value={form.keepCopies}
              onValueChange={(n) =>
                set("keepCopies", Math.max(1, Math.min(365, Math.round(n) || 1)))
              }
              style={{ width: 100 }}
            />
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "center", paddingBottom: 8 }}>
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => set("enabled", e.target.checked)}
            />
            <span>Back up automatically</span>
          </label>
        </div>
        <div>
          <button type="submit" className="btn primary" disabled={!canSave}>
            Save off-site backups
          </button>
        </div>
      </form>

      {confirming ? (
        <SaveDialog
          twoFactorRequired={twoFactorRequired}
          config={{
            ...destination(),
            enabled: form.enabled,
            passphrase: form.passphrase,
            schedule: form.schedule,
            keepCopies: form.keepCopies,
          }}
          onClose={() => setConfirming(false)}
          onSaved={(status) => {
            queryClient.setQueryData(OFFSITE_KEY, status);
            void queryClient.invalidateQueries({ queryKey: ["backups-offsite-health"] });
            setConfirming(false);
            toast(
              form.enabled ? "Saved. The first backup starts in a moment." : "Saved.",
              "success",
            );
          }}
        />
      ) : null}
    </section>
  );
}

function SaveDialog({
  twoFactorRequired,
  config,
  onClose,
  onSaved,
}: {
  twoFactorRequired: boolean;
  config: Record<string, unknown>;
  onClose: () => void;
  onSaved: (status: OffsiteStatus) => void;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(twoFactorRequired);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSaved(
        await apiSend<OffsiteStatus>("/api/backups/offsite", "PUT", {
          password,
          ...(needsCode && code ? { code: code.trim() } : {}),
          config,
        }),
      );
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as Record<string, unknown> | null) : null;
      if (body?.twoFactorRequired) setNeedsCode(true);
      setError(errorMessage(err, "Couldn't save."));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Save off-site backups"
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="submit"
            form="offsite-confirm"
            className="btn primary"
            disabled={busy || !password || (needsCode && !code.trim())}
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <form
        id="offsite-confirm"
        onSubmit={submit}
        style={{ display: "grid", gap: 12, fontSize: 13.5, lineHeight: 1.5 }}
      >
        <p style={{ margin: 0 }}>
          Off-site backups send a copy of all of this business's books to this bucket. Confirm it's
          you.
        </p>
        <label style={{ display: "grid", gap: 4 }}>
          <span>Your password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>
        {needsCode ? (
          <label style={{ display: "grid", gap: 4 }}>
            <span>Code from your authenticator app, or a backup code</span>
            <input
              className="input"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : null}
        {error ? (
          <div className="notice warn" role="alert">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
