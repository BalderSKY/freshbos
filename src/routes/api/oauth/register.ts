import { createFileRoute } from "@tanstack/react-router";
import { oauthResponse } from "../../../server/oauth/http";
import { ApiError, apiHandlers, jsonResponse, readJson } from "../../../server/rpc";

/** POST /api/oauth/register: Dynamic Client Registration (RFC 7591) for public MCP clients. */
export const Route = createFileRoute("/api/oauth/register")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        let body: unknown;
        try {
          body = await readJson(request, undefined, 64 * 1024);
        } catch (err) {
          if (err instanceof ApiError && err.status === 400)
            return jsonResponse(
              { error: "invalid_client_metadata", error_description: err.message },
              { status: 400 },
            );
          throw err;
        }
        return oauthResponse(request, "oauth.register", { body });
      },
    }),
  },
});
