import { env } from "cloudflare:workers";
import { createFileRoute } from "@tanstack/react-router";
import { BUSINESS_COOKIE, CLEAR_BUSINESS_COOKIE } from "../../../../server/business-id";
import { workerDirectory } from "../../../../server/business-routing";
import {
  OIDC_STATE_COOKIE,
  oidcAllowLocalhost,
  oidcPublicOrigin,
} from "../../../../server/ops/oidc";
import type { OpResult } from "../../../../server/ops/types";
import { apiHandlers, callOp, databaseStub, requestMeta } from "../../../../server/rpc";
import { loadRuntimeConfig } from "../../../../server/runtime/env";

function readCookie(cookieHeader: string | null, name: string): string {
  if (!cookieHeader) return "";
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return "";
      }
    }
  }
  return "";
}

function safeProviderError(error: string, description: string | null): string {
  if (error === "access_denied") return "Sign-in was cancelled at your identity provider.";
  if (description)
    return `Sign-in failed: ${description.replaceAll(/[\r\n]+/g, " ").slice(0, 160)}`;
  return "Sign-in failed at your identity provider. Please try again.";
}

/**
 * GET /api/auth/oidc/callback: completes Authorization Code + PKCE flow, verifies ID token via JWKS,
 * and either links the account in My Account, signs in an existing linked member, or (when enabled)
 * auto-provisions a new non-owner team member.
 */
export const Route = createFileRoute("/api/auth/oidc/callback")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const { runtimeEnv } = loadRuntimeConfig(env);
        const meta = requestMeta(request);
        const origin = oidcPublicOrigin(runtimeEnv, meta);
        const secure = origin.startsWith("https://") ? "; Secure" : "";
        const clearStateCookie = `${OIDC_STATE_COOKIE}=; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;

        const redirectWith = (location: string, extraHeaders: Array<[string, string]> = []) => {
          const headers = new Headers({ Location: location });
          headers.append("Set-Cookie", clearStateCookie);
          for (const [k, v] of extraHeaders) headers.append(k, v);
          return new Response(null, { status: 303, headers });
        };

        const params = new URL(request.url).searchParams;
        const providerError = params.get("error")?.trim();
        if (providerError) {
          const msg = safeProviderError(
            providerError,
            params.get("error_description")?.trim() ?? null,
          );
          return redirectWith(`/login?oidcError=${encodeURIComponent(msg)}`);
        }

        const code = params.get("code")?.trim().slice(0, 4096) ?? "";
        const state = params.get("state")?.trim().slice(0, 512) ?? "";
        const bindingToken = readCookie(meta.cookie, OIDC_STATE_COOKIE);
        const dir = workerDirectory();
        const who = await dir.whoIs({
          url: meta.url,
          forwardedProto: meta.forwardedProto,
          authorization: meta.authorization,
          cookie: meta.cookie,
        });

        const outcome = await dir.completeOidcCallback({
          origin,
          code,
          state,
          bindingToken,
          signedInUserId: who?.userId ?? null,
          allowLocalhost: oidcAllowLocalhost(runtimeEnv),
        });

        if (outcome.action === "error") {
          const dest = outcome.mode === "link" ? "/account" : "/login";
          return redirectWith(`${dest}?oidcError=${encodeURIComponent(outcome.message)}`);
        }

        if (outcome.action === "linked") {
          await callOp(request, "auth.oidc.recordLinked", {
            issuer: outcome.issuer,
            subject: outcome.subject,
          }).catch(() => {});
          return redirectWith("/account?oidc=linked");
        }

        const finalized = (await databaseStub(outcome.doName).call(
          "auth.oidc.finalize",
          { finalizeToken: outcome.finalizeToken },
          {
            ...meta,
            businessId: outcome.isPrimary ? null : outcome.businessId,
            doName: outcome.doName,
          },
        )) as unknown as OpResult;
        if (!finalized.ok) {
          return redirectWith(`/login?oidcError=${encodeURIComponent(finalized.error)}`);
        }
        const extraHeaders: Array<[string, string]> = [...finalized.headers];
        extraHeaders.push([
          "Set-Cookie",
          outcome.isPrimary
            ? CLEAR_BUSINESS_COOKIE
            : `${BUSINESS_COOKIE}=${outcome.businessId}; Path=/; SameSite=Lax; Max-Age=31536000${secure}`,
        ]);
        return redirectWith("/", extraHeaders);
      },
    }),
  },
});
