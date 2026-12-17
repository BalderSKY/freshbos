/**
 * Better Auth inside the database Durable Object (spike for #99).
 *
 * One instance per public origin (the MCP resource and issuer are that origin's URLs), built
 * lazily inside the Durable Object on the existing Drizzle client, so Better Auth reads and writes
 * the same SQLite database as every op. No new binding.
 */
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, twoFactor } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { DatabaseClient } from "../../db/d1-adapter";
import * as schema from "../../db/schema";
import { hashPassword, verifyPasswordHash } from "../security/passwords";

export type AuthDeps = {
  db: DatabaseClient;
  /** Public origin, e.g. https://books.example.com. */
  origin: string;
  secret: string;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

export function createFreshbosAuth(deps: AuthDeps) {
  const fetcher = deps.fetch ?? ((input, init) => fetch(input, init));
  return betterAuth({
    appName: "Freshbos",
    baseURL: deps.origin,
    basePath: "/api/auth",
    secret: deps.secret,
    database: drizzleAdapter(deps.db, { provider: "sqlite", schema }),
    telemetry: { enabled: false },
    disabledPaths: ["/token"],
    emailAndPassword: {
      enabled: true,
      password: {
        hash: async (password) => hashPassword(password),
        verify: async ({ hash, password }) => verifyPasswordHash(password, hash),
      },
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/login",
        consentPage: "/oauth/consent",
        resource: `${deps.origin}/api/mcp`,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
      }),
      cimd({
        fetchClientMetadataResource: (input, init) =>
          fetcher(input as string, { ...init, redirect: "manual" }),
        metadataProfile: "mcp-2026-07-28",
      }),
      twoFactor({ issuer: "Freshbos" }),
    ],
  });
}
