import { createFileRoute } from "@tanstack/react-router";
import { AuthorizeParams, DecideInput } from "../../../server/ops/oauth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET /api/oauth/authorize?<authorization request>: checks the request for the consent page.
 * POST /api/oauth/authorize: the signed-in member approves or denies it (cookie session only).
 */
export const Route = createFileRoute("/api/oauth/authorize")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const params: Record<string, string> = {};
        for (const [key, value] of new URL(request.url).searchParams) {
          if (key in AuthorizeParams.shape && !(key in params)) params[key] = value;
        }
        return callDb(request, "oauth.authorizeCheck", params);
      },
      POST: async ({ request }) =>
        callDb(request, "oauth.authorizeDecide", await readJson(request, DecideInput)),
    }),
  },
});
