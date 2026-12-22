/**
 * Text that people outside the business type (a client's name, a portal invitee's name, an
 * uploaded file's name) and that Freshbos puts into an email sent from the business's address.
 * Such text must not read as the business's own words or carry a link: see emailSafeName.
 */

/** Common TLDs detected as bare web addresses when a personal message omits a scheme or path. */
const BARE_LINK_TLDS = new Set([
  "com",
  "net",
  "org",
  "io",
  "co",
  "ai",
  "app",
  "dev",
  "me",
  "info",
  "biz",
  "xyz",
  "site",
  "online",
  "store",
  "shop",
  "cloud",
  "tech",
  "link",
  "click",
  "page",
  "pro",
  "top",
  "live",
  "pay",
  "bank",
  "club",
  "vip",
  "icu",
  "space",
  "support",
  "cfd",
  "sbs",
  "cyou",
  "pw",
  "ws",
  "edu",
  "gov",
  "mil",
  "int",
  "example",
  "invalid",
  "test",
  "us",
  "uk",
  "ca",
  "au",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "eu",
  "ch",
  "se",
  "no",
  "dk",
  "fi",
  "jp",
  "cn",
  "in",
  "br",
  "ru",
  "pl",
  "be",
  "at",
  "nz",
  "sg",
  "hk",
  "kr",
  "mx",
  "za",
  "ly",
  "to",
  "cc",
  "tv",
  "gg",
  "tk",
  "ml",
  "ga",
  "cf",
  "gq",
  "sh",
  "is",
  "rs",
  "ua",
  "cz",
  "ie",
  "pt",
  "gr",
  "ro",
  "hr",
  "ee",
  "il",
  "tr",
  "id",
  "vn",
  "th",
  "ph",
  "my",
  "tw",
  "ar",
  "cl",
  "pe",
]);

/**
 * True when a client-authored invite note contains a URL or link-like web address (scheme,
 * protocol-relative link, `www.`, domain or IP address with path, or bare domain). Leaves ordinary
 * prose, abbreviations (`e.g.`), decimals (`$10.50`, `v2.0`), file names (`invoices.zip`) and email
 * addresses alone.
 */
export function inviteMessageHasLink(value: string | null | undefined): boolean {
  if (!value) return false;
  if (/\b[a-z][a-z0-9+.-]{1,15}:\/\//i.test(value)) return true;
  if (/\b(?:mailto|tel|sms|javascript|data|vbscript|file):/i.test(value)) return true;
  if (/(?:^|[\s(<[{"'])\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(value)) return true;
  if (/(?:^|[\s(<[{"'])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(value)) return true;
  // An @ in front (`@example.com/pay`) is still a link; after a name (`ap@example.com`) it's an email.
  if (/(?<![\w.-]|[\w.%+-]@)\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\/[^\s]*/i.test(value)) return true;
  if (/(?<![\w.-])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\/[^\s]*/.test(value)) return true;
  const bareDomain = /(?<![@\w.-])\b((?:[a-z0-9-]+\.)+(xn--[a-z0-9-]+|[a-z]{2,24}))\b/gi;
  for (const match of value.matchAll(bareDomain)) {
    const full = match[1];
    const tld = match[2];
    const lowerTld = tld.toLowerCase();
    if (!lowerTld.startsWith("xn--") && !BARE_LINK_TLDS.has(lowerTld)) continue;
    // Avoid flagging a missing space after a period like "Done.To confirm" on a 2-letter TLD.
    const labels = full.split(".");
    if (
      labels.length === 2 &&
      tld.length === 2 &&
      tld !== lowerTld &&
      full !== full.toUpperCase()
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** Dots a mail program may read as one in a web address (full stop, ideographic and full-width). */
const DOT = "[.\u3002\uFF0E\uFF61]";
/** Any dotted name ending in two or more letters, in any script and case ("pay-acme.CO", "payé.com"). */
const ANY_DOMAIN = new RegExp(`[\\p{L}\\p{N}-]+(?:${DOT}[\\p{L}\\p{N}-]+)*${DOT}\\p{L}{2,}`, "u");
/** A bare IPv4 address. */
const IPV4 = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.]*\d)/;

/**
 * Stricter than inviteMessageHasLink, for names: a name never needs a web address, so any dotted
 * name ending in letters counts, whatever its TLD or case, and so does an IP address. Ordinary
 * names with dots ("Acme Inc.", "J.R. Smith") have no letters after a dot inside a word.
 */
export function nameHasLink(value: string | null | undefined): boolean {
  if (!value) return false;
  return inviteMessageHasLink(value) || ANY_DOMAIN.test(value) || IPV4.test(value);
}

/** Line breaks, tabs, other control characters and invisible direction marks. */
// eslint-disable-next-line no-control-regex
const NOT_ONE_LINE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+/g;

/**
 * A name typed outside the business, made safe to put into an email: one line (control characters
 * and line breaks become a space, runs of spaces one), at most `max` characters. Null when nothing is
 * left or when it holds a link, web address or IP address (nameHasLink), so the caller uses neutral
 * wording instead.
 */
export function emailSafeName(value: string | null | undefined, max = 120): string | null {
  if (!value) return null;
  const line = value
    .replaceAll(NOT_ONE_LINE, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  if (!line || nameHasLink(line)) return null;
  return line;
}

/**
 * An uploaded file's name, made safe like emailSafeName. Its last extension ("report.pdf") is
 * allowed unless it is a common TLD; the rest is checked as a name, so "pay-acme.com.pdf" and
 * "pay-acme.co" are refused.
 */
export function emailSafeFileName(value: string | null | undefined, max = 120): string | null {
  if (!value) return null;
  const line = value
    .replaceAll(NOT_ONE_LINE, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  if (!line) return null;
  const ext = /\.([A-Za-z0-9]{1,10})$/.exec(line);
  // An "extension" that is a common TLD (".co", ".com") makes the whole name a web address.
  if (ext && BARE_LINK_TLDS.has(ext[1]!.toLowerCase())) return null;
  const stem = ext ? line.slice(0, ext.index) : line;
  if (!stem || nameHasLink(stem)) return null;
  return line;
}
