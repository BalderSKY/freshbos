import { createFileRoute } from "@tanstack/react-router";
import { OAuthConsentPage } from "../../client/pages/oauth-consent";

// The OAuth authorization endpoint for MCP clients (docs/mcp.md). No permission module: every member
// may connect apps to their own account.
export const Route = createFileRoute("/oauth/authorize")({ component: OAuthConsentPage });
