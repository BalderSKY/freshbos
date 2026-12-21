import { env } from "cloudflare:workers";
import { createFileRoute } from "@tanstack/react-router";
import { OIDC_STATE_COOKIE, oidcPublicOrigin } from "../../../../server/ops/oidc";
import { apiHandlers, callOp } from "../../../../server/rpc";
import { loadRuntimeConfig } from "../../../../server/runtime/env";

/**
 * GET /api/auth/oidc/start[?mode=link]: starts Authorization Code + PKCE (S256) flow, sets the
 * short-lived HttpOnly browser binding cookie, and redirects to the IdP authorization endpoint.
 */
export const Route = createFileRoute("/api/auth/oidc/start")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const mode = new URL(request.url).searchParams.get("mode") === "link" ? "link" : "login";
        const result = await callOp(request, "auth.oidc.start", { mode });
        const { runtimeEnv } = loadRuntimeConfig(env);
        const origin = oidcPublicOrigin(runtimeEnv, {
          url: request.url,
          forwardedProto: request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? null,
        });
        if (!result.ok) {
          const dest = mode === "link" && result.status !== 401 ? "/account" : "/login";
          return new Response(null, {
            status: 303,
            headers: { Location: `${dest}?oidcError=${encodeURIComponent(result.error)}` },
          });
        }
        const secure = origin.startsWith("https://") ? "; Secure" : "";
        const headers = new Headers({
          Location: result.data.authorizeUrl,
          "Set-Cookie": `${OIDC_STATE_COOKIE}=${encodeURIComponent(result.data.bindingToken)}; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
        });
        return new Response(null, { status: 303, headers });
      },
    }),
  },
});
