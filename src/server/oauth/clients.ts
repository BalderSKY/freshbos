/**
 * OAuth client identity for the MCP authorization server: redirect URI rules, Dynamic Client
 * Registration input (RFC 7591) and Client ID Metadata Documents (CIMD, the client_id is an https
 * URL serving the client's metadata), fetched with SSRF guards.
 */
import type { SqlLike } from "../services/auth-store";
import { getClient, saveMetadataDocumentClient } from "./store";
import type { OAuthClient } from "./store";

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;
export const CIMD_MAX_BYTES = 16 * 1024;
export const CIMD_TIMEOUT_MS = 5000;
const CIMD_MIN_CACHE_SECONDS = 5 * 60;
const CIMD_MAX_CACHE_SECONDS = 24 * 60 * 60;
const CIMD_DEFAULT_CACHE_SECONDS = 60 * 60;

/** Schemes that must never receive an authorization code. */
const FORBIDDEN_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "blob:",
  "about:",
  "filesystem:",
  "ws:",
  "wss:",
  "ftp:",
  "mailto:",
  "tel:",
]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export class OAuthClientError extends Error {
  constructor(
    readonly error: "invalid_client" | "invalid_client_metadata" | "invalid_redirect_uri",
    message: string,
  ) {
    super(message);
    this.name = "OAuthClientError";
  }
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** A loopback redirect (RFC 8252 §7.3): plain http to localhost, 127.0.0.1 or [::1]. */
export function isLoopbackRedirect(uri: string): boolean {
  const url = parseUrl(uri);
  return Boolean(url && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
}

/**
 * Whether a client may register this redirect URI: https anywhere, http only on loopback, or a
 * native app's private-use scheme (RFC 8252 §7.1, e.g. `cursor://...`). Never a fragment.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (typeof uri !== "string" || !uri || uri.length > MAX_URI_LENGTH) return false;
  const url = parseUrl(uri);
  if (!url || url.hash || uri.includes("#")) return false;
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return Boolean(url.hostname);
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  if (FORBIDDEN_SCHEMES.has(url.protocol)) return false;
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * Matches a requested redirect_uri against the client's registered ones: exact string comparison,
 * except that loopback redirects ignore the port (RFC 8252 §7.3; native apps such as Claude Code
 * listen on a new port each time).
 */
export function matchRedirectUri(registered: string[], requested: string): boolean {
  if (!requested || requested.length > MAX_URI_LENGTH) return false;
  if (registered.includes(requested)) return true;
  if (!isLoopbackRedirect(requested)) return false;
  const want = parseUrl(requested)!;
  return registered.some((candidate) => {
    if (!isLoopbackRedirect(candidate)) return false;
    const have = parseUrl(candidate)!;
    return (
      have.hostname === want.hostname &&
      have.pathname === want.pathname &&
      have.search === want.search &&
      !want.username &&
      !want.password &&
      !want.hash
    );
  });
}

/** Control, zero-width and bidi-override characters, which could disguise a name. */
function isHiddenCharacter(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/** Display name from client metadata: plain text, no control characters, at most 100 characters. */
export function cleanClientName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  let visible = "";
  for (const ch of value) if (!isHiddenCharacter(ch.codePointAt(0) ?? 0)) visible += ch;
  const cleaned = visible.replaceAll(/\s+/g, " ").trim().slice(0, 100);
  return cleaned || fallback;
}

function cleanClientUri(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URI_LENGTH) return null;
  const url = parseUrl(value);
  return url && url.protocol === "https:" ? url.toString() : null;
}

function checkRedirectUris(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new OAuthClientError("invalid_redirect_uri", "redirect_uris must list at least one URI");
  if (value.length > MAX_REDIRECT_URIS)
    throw new OAuthClientError("invalid_redirect_uri", "Too many redirect_uris");
  for (const uri of value) {
    if (typeof uri !== "string" || !isAllowedRedirectUri(uri))
      throw new OAuthClientError(
        "invalid_redirect_uri",
        "redirect_uris must use https, a loopback http address, or an app's own scheme",
      );
  }
  return [...new Set(value as string[])];
}

/** Only public clients: we never issue client secrets (`token_endpoint_auth_method: none`). */
function checkPublicClient(meta: Record<string, unknown>): void {
  const method = meta.token_endpoint_auth_method;
  if (method !== undefined && method !== "none")
    throw new OAuthClientError(
      "invalid_client_metadata",
      "Only public clients are supported (token_endpoint_auth_method: none)",
    );
  const grants = meta.grant_types;
  if (
    grants !== undefined &&
    (!Array.isArray(grants) ||
      grants.some((g) => g !== "authorization_code" && g !== "refresh_token"))
  )
    throw new OAuthClientError(
      "invalid_client_metadata",
      "grant_types may only include authorization_code and refresh_token",
    );
  const responses = meta.response_types;
  if (responses !== undefined && (!Array.isArray(responses) || responses.some((r) => r !== "code")))
    throw new OAuthClientError("invalid_client_metadata", "response_types may only include code");
}

/** Validates an RFC 7591 registration request. Returns what to store. */
export function parseRegistration(body: unknown): {
  clientName: string;
  clientUri: string | null;
  redirectUris: string[];
} {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new OAuthClientError("invalid_client_metadata", "Expected a JSON object");
  const meta = body as Record<string, unknown>;
  const redirectUris = checkRedirectUris(meta.redirect_uris);
  // Clients that ask for a secret still get a public registration; RFC 7591 §3.2.1 lets the server
  // choose, and the response says `none`. Other unsupported values are refused.
  const forPolicy = { ...meta };
  if (meta.token_endpoint_auth_method === "client_secret_basic")
    delete forPolicy.token_endpoint_auth_method;
  if (meta.token_endpoint_auth_method === "client_secret_post")
    delete forPolicy.token_endpoint_auth_method;
  checkPublicClient(forPolicy);
  return {
    clientName: cleanClientName(meta.client_name, "Unnamed app"),
    clientUri: cleanClientUri(meta.client_uri),
    redirectUris,
  };
}

// ---------------------------------------------------------------------------
// Client ID Metadata Documents
// ---------------------------------------------------------------------------

/** IPv4/IPv6 literals and names that only resolve inside a network. */
function isInternalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) return true;
  if (host.startsWith("[") || host.includes(":")) return true;
  if (/^\d+(\.\d+){3}$/.test(host) || /^[\d.]+$/.test(host) || /^0x/i.test(host)) return true;
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".intranet") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".arpa")
  );
}

/** A client_id that names a metadata document (https, a public host name, a path, no fragment). */
export function isMetadataDocumentClientId(clientId: string): boolean {
  return clientId.startsWith("https://");
}

/** Throws unless `clientId` is safe to fetch as a metadata document. Returns the parsed URL. */
export function checkMetadataDocumentUrl(clientId: string, ownOrigin: string): URL {
  const fail = (message: string) => new OAuthClientError("invalid_client", message);
  if (clientId.length > MAX_URI_LENGTH) throw fail("client_id is too long");
  const url = parseUrl(clientId);
  if (!url || url.protocol !== "https:") throw fail("client_id URL must use https");
  if (url.username || url.password) throw fail("client_id URL must not contain credentials");
  if (url.hash || clientId.includes("#")) throw fail("client_id URL must not contain a fragment");
  if (url.port && url.port !== "443") throw fail("client_id URL must use the default https port");
  if (url.pathname === "/" || !url.pathname) throw fail("client_id URL must have a path");
  if (/\/\.\.?(\/|$)/.test(url.pathname)) throw fail("client_id URL must not contain dot segments");
  if (isInternalHostname(url.hostname))
    throw fail("client_id URL must be on a public host name, not an IP address or local name");
  if (url.origin === ownOrigin) throw fail("client_id URL must not point at this server");
  return url;
}

function cacheSeconds(cacheControl: string | null): number {
  if (!cacheControl) return CIMD_DEFAULT_CACHE_SECONDS;
  if (/no-store|no-cache/i.test(cacheControl)) return CIMD_MIN_CACHE_SECONDS;
  const maxAge = /max-age=(\d+)/i.exec(cacheControl);
  if (!maxAge) return CIMD_DEFAULT_CACHE_SECONDS;
  return Math.min(CIMD_MAX_CACHE_SECONDS, Math.max(CIMD_MIN_CACHE_SECONDS, Number(maxAge[1])));
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes)
    throw new OAuthClientError("invalid_client", "Client metadata is too large");
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new OAuthClientError("invalid_client", "Client metadata is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Fetches and validates a Client ID Metadata Document: no redirects, 5 s, 16 KB, JSON only. */
export async function fetchClientMetadataDocument(
  fetcher: Fetcher,
  url: URL,
  clientId: string,
): Promise<{
  clientName: string;
  clientUri: string | null;
  redirectUris: string[];
  cacheUntil: string;
}> {
  let response: Response;
  try {
    response = await fetcher(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
    });
  } catch {
    throw new OAuthClientError("invalid_client", "Couldn't fetch the client metadata document");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new OAuthClientError(
      "invalid_client",
      `Client metadata document answered ${response.status}`,
    );
  }
  const type = response.headers.get("content-type") ?? "";
  if (type && !/json/i.test(type)) {
    await response.body?.cancel().catch(() => {});
    throw new OAuthClientError("invalid_client", "Client metadata document is not JSON");
  }
  const text = await readLimited(response, CIMD_MAX_BYTES);
  let meta: unknown;
  try {
    meta = JSON.parse(text);
  } catch {
    throw new OAuthClientError("invalid_client", "Client metadata document is not valid JSON");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta))
    throw new OAuthClientError("invalid_client", "Client metadata document must be a JSON object");
  const doc = meta as Record<string, unknown>;
  if (doc.client_id !== clientId)
    throw new OAuthClientError(
      "invalid_client",
      "client_id in the metadata document doesn't match its URL",
    );
  if (typeof doc.client_name !== "string" || !doc.client_name.trim())
    throw new OAuthClientError("invalid_client", "Client metadata document has no client_name");
  try {
    checkPublicClient(doc);
  } catch (err) {
    throw new OAuthClientError("invalid_client", (err as Error).message);
  }
  let redirectUris: string[];
  try {
    redirectUris = checkRedirectUris(doc.redirect_uris);
  } catch (err) {
    throw new OAuthClientError("invalid_client", (err as Error).message);
  }
  const seconds = cacheSeconds(response.headers.get("cache-control"));
  return {
    clientName: cleanClientName(doc.client_name, url.hostname),
    clientUri: cleanClientUri(doc.client_uri),
    redirectUris,
    cacheUntil: new Date(Date.now() + seconds * 1000).toISOString(),
  };
}

/**
 * The client for an authorization request: a registered (DCR) client, or a metadata document
 * client, fetched and cached when its copy is missing or stale. Throws OAuthClientError.
 */
export async function resolveClient(
  sqlite: SqlLike,
  fetcher: Fetcher,
  clientId: string,
  ownOrigin: string,
): Promise<OAuthClient> {
  if (!clientId) throw new OAuthClientError("invalid_client", "client_id is required");
  if (!isMetadataDocumentClientId(clientId)) {
    const client = getClient(sqlite, clientId);
    if (!client || client.kind !== "dcr")
      throw new OAuthClientError("invalid_client", "Unknown client_id");
    return client;
  }
  const url = checkMetadataDocumentUrl(clientId, ownOrigin);
  const cached = getClient(sqlite, clientId);
  if (
    cached &&
    cached.kind === "cimd" &&
    cached.cacheUntil &&
    Date.parse(cached.cacheUntil) > Date.now()
  )
    return cached;
  const doc = await fetchClientMetadataDocument(fetcher, url, clientId);
  return saveMetadataDocumentClient(sqlite, { clientId, ...doc });
}
