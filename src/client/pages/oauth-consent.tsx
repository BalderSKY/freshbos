/**
 * OAuth consent screen (`/oauth/authorize`), the authorization endpoint MCP clients such as Claude
 * send the browser to. The signed-in member sees which app is asking, where it will receive access
 * (the redirect host), and can allow read-only access. The server re-checks everything on submit
 * (src/server/ops/oauth.ts) and answers with the URL to send the browser back to.
 *
 * Signed-out visitors see the login screen first (AuthGate); this page renders on its own, without
 * the app's navigation.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Link2 } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { AuthLayout, FormError } from "./login";

const PARAM_KEYS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "state",
  "resource",
] as const;

type CheckResult =
  | {
      ok: true;
      client: {
        name: string;
        kind: "dcr" | "cimd";
        clientIdHost: string | null;
        clientUri: string | null;
      };
      redirectHost: string;
      redirectIsLoopback: boolean;
      redirectIsNative: boolean;
      writeRequested: boolean;
      member: { name: string; email: string; role: string };
    }
  | { ok: false; error: string; description: string; redirectTo: string | null };

function readParams(): Record<string, string> {
  const search = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
  const out: Record<string, string> = {};
  for (const key of PARAM_KEYS) {
    const value = search.get(key);
    if (value !== null) out[key] = value;
  }
  return out;
}

export function OAuthConsentPage() {
  const params = useMemo(() => readParams(), []);
  const query = new URLSearchParams(params).toString();
  const check = useQuery({
    queryKey: ["oauth-authorize", query],
    queryFn: () => apiGet<CheckResult>(`/api/oauth/authorize?${query}`),
    retry: false,
    staleTime: Infinity,
  });
  const [readOnly, setReadOnly] = useState(false);
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = `Connect an app · ${APP_NAME}`;
  }, []);

  // Request errors the client should hear about (bad PKCE, scope, ...) go straight back to it.
  const data = check.data;
  useEffect(() => {
    if (data && !data.ok && data.redirectTo) window.location.assign(data.redirectTo);
  }, [data]);

  const decide = async (approve: boolean) => {
    setSubmitting(approve ? "approve" : "deny");
    setError(null);
    try {
      const res = await apiSend<{ redirectTo: string }>("/api/oauth/authorize", "POST", {
        ...params,
        approve,
        readOnly,
      });
      window.location.assign(res.redirectTo);
    } catch (err) {
      setError(errorMessage(err));
      setSubmitting(null);
    }
  };

  if (check.isLoading || (data && !data.ok && data.redirectTo)) {
    return (
      <AuthLayout>
        <p className="muted" aria-busy="true">
          Loading…
        </p>
      </AuthLayout>
    );
  }

  if (check.error || !data || !data.ok) {
    return (
      <AuthLayout>
        <h1 className="auth-title">Can't connect this app</h1>
        <FormError
          message={
            check.error
              ? errorMessage(check.error)
              : (data && !data.ok && data.description) || "The request is invalid."
          }
        />
        <p className="muted" style={{ fontSize: 13.5 }}>
          Start the connection again from the app. If it keeps failing, the app may not support{" "}
          {APP_NAME}'s sign-in; use a personal access token from Settings → API &amp; MCP Server
          instead.
        </p>
      </AuthLayout>
    );
  }

  const writeAllowed = data.writeRequested && !readOnly;
  const verifiedBy = data.client.kind === "cimd" ? data.client.clientIdHost : null;

  return (
    <AuthLayout>
      <h1 className="auth-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Link2 size={20} aria-hidden="true" /> Connect {data.client.name}?
      </h1>
      <p style={{ margin: "0 0 12px", fontSize: 14 }}>
        <strong>{data.client.name}</strong> wants to use your {APP_NAME} books as{" "}
        <strong>{data.member.name || data.member.email}</strong> ({data.member.role}).
      </p>
      <dl style={{ display: "grid", gap: 6, margin: "0 0 14px", fontSize: 13.5 }}>
        <div>
          <dt className="muted" style={{ display: "inline" }}>
            Sends you back to:{" "}
          </dt>
          <dd style={{ display: "inline", margin: 0 }}>
            <strong>{data.redirectHost}</strong>
          </dd>
        </div>
        <div>
          <dt className="muted" style={{ display: "inline" }}>
            App identity:{" "}
          </dt>
          <dd style={{ display: "inline", margin: 0 }}>
            {verifiedBy ? (
              <>
                published by <strong>{verifiedBy}</strong>
              </>
            ) : (
              "self-registered (the name isn't verified)"
            )}
          </dd>
        </div>
      </dl>

      {data.redirectIsLoopback || data.redirectIsNative ? (
        <div
          className="notice warn"
          role="note"
          style={{ display: "flex", gap: 8, marginBottom: 14, fontSize: 13.5 }}
        >
          <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            {data.redirectIsLoopback
              ? "Access goes to a program on this computer. "
              : "Access goes to an app installed on this device. "}
            Only continue if you started connecting from that app just now.
          </span>
        </div>
      ) : null}

      <p style={{ margin: "0 0 6px", fontSize: 13.5 }}>It will be able to:</p>
      <ul style={{ margin: "0 0 14px", paddingLeft: 20, fontSize: 13.5, display: "grid", gap: 4 }}>
        <li>Read clients, invoices, estimates, expenses, payments, time and reports</li>
        {writeAllowed ? <li>Create and change records</li> : null}
        <li>Only what your role allows; you can disconnect it any time in Settings</li>
      </ul>

      {data.writeRequested ? (
        <label
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
            fontSize: 13.5,
            marginBottom: 16,
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            checked={readOnly}
            onChange={(e) => setReadOnly(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <span>
            <strong>Read-only</strong>: let it look things up and run reports, but not create, edit
            or delete anything
          </span>
        </label>
      ) : (
        <p className="muted" style={{ fontSize: 13.5, margin: "0 0 16px" }}>
          This app asked for read-only access.
        </p>
      )}

      <FormError message={error} />
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn primary auth-submit"
          onClick={() => decide(true)}
          disabled={submitting !== null}
          style={{ flex: 1 }}
        >
          {submitting === "approve" ? "Connecting…" : "Allow"}
        </button>
        <button
          type="button"
          className="btn auth-submit"
          onClick={() => decide(false)}
          disabled={submitting !== null}
          style={{ flex: 1 }}
        >
          {submitting === "deny" ? "Cancelling…" : "Cancel"}
        </button>
      </div>
    </AuthLayout>
  );
}
