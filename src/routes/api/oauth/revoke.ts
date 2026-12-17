import { createFileRoute } from "@tanstack/react-router";
import { oauthResponse, readOAuthParams } from "../../../server/oauth/http";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/oauth/revoke: OAuth token revocation (RFC 7009). */
export const Route = createFileRoute("/api/oauth/revoke")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        oauthResponse(request, "oauth.revoke", await readOAuthParams(request)),
    }),
  },
});
