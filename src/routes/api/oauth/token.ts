import { createFileRoute } from "@tanstack/react-router";
import { oauthResponse, readOAuthParams } from "../../../server/oauth/http";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/oauth/token: authorization_code (PKCE) and refresh_token grants. See src/server/ops/oauth.ts. */
export const Route = createFileRoute("/api/oauth/token")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        oauthResponse(request, "oauth.token", await readOAuthParams(request)),
    }),
  },
});
