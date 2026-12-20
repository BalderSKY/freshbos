/**
 * Account emails (password reset, invite and set-password links, sign-in email confirmation and
 * change) act on a login across the whole install, so they only go through mail that a business
 * can't read when the login isn't that business's alone. See docs/multiple-businesses.md.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
type Sent = { key: string; to: string[]; subject: string; text: string };
let sent: Sent[] = [];

afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
  vi.unstubAllGlobals();
  sent = [];
});

/** Resend's API, faked: every email, with the API key it was sent with (whose account sees it). */
function fakeResend() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "https://api.resend.com/emails") throw new Error(`Unexpected ${url}`);
      const body = JSON.parse(String(init?.body ?? "{}"));
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      sent.push({
        key: auth.replace(/^Bearer /, ""),
        to: body.to,
        subject: body.subject,
        text: body.text,
      });
      return new Response(JSON.stringify({ id: `m${sent.length}` }), { status: 200 });
    }),
  );
}

/** The business's own Resend account: whoever set it up reads everything sent through it. */
const ownMail = (app: App, key: string, from: string) =>
  writeSettingsSection(app.db, "emails", { provider: "resend", apiKey: key, smtpFrom: from });

const INSTALL_MAIL = {
  vars: {
    EMAIL_PROVIDER: "resend",
    EMAIL_API_KEY: "re_install",
    EMAIL_FROM: "books@example.com",
  },
};

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

async function setUp(app: App, owner: typeof TEST_OWNER, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner },
    ip(),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

const SAM = { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" };

/** Jane owns Acme; Sam owns Globex. Each business has its own Resend account. */
async function install(env: Parameters<typeof createTestApp>[0] = {}) {
  const deferred: Promise<unknown>[] = [];
  const acme = createTestApp(env, { defer: (p) => void deferred.push(p) });
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  const globex = createSecondBusiness(acme, "Globex Ltd.", env);
  apps.push(globex);
  await setUp(globex, SAM, "Globex Ltd.");
  fakeResend();
  ownMail(acme, "re_acme", "books@acme.example.com");
  ownMail(globex, "re_globex", "books@globex.example.com");
  const settle = async () => {
    await Promise.all(deferred.splice(0));
    await new Promise((r) => setTimeout(r, 20));
  };
  return { acme, globex, globexId: globex.businessId!, settle };
}

const linkIn = (mail: Sent | undefined, param: string) =>
  mail ? decodeURIComponent(new RegExp(`${param}=([^&\\s]+)`).exec(mail.text)?.[1] ?? "") : "";

describe("account links and a business's own mail", { timeout: 60_000 }, () => {
  it("a single business's owner resets their password through its own mail, as before", async () => {
    const deferred: Promise<unknown>[] = [];
    const acme = createTestApp({}, { defer: (p) => void deferred.push(p) });
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    fakeResend();
    ownMail(acme, "re_acme", "books@acme.example.com");
    acme.setCookie("");
    const res = await acme.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(res.status).toBe(200);
    await Promise.all(deferred.splice(0));
    const mail = sent.find((m) => m.text.includes("reset="));
    expect(mail?.key).toBe("re_acme");
    expect(mail?.to).toEqual([TEST_OWNER.email]);
  });

  it("never sends a reset for someone only invited here through this business's mail", async () => {
    const { acme, globex, settle } = await install();
    // Globex invites Jane, who owns Acme. She hasn't accepted.
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(invited.status).toBe(201);
    sent = [];
    globex.setCookie("");
    const res = await globex.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      message: "If an account exists for that address, a reset link has been emailed.",
    });
    await settle();
    // Nothing through Globex's account; the link went through Acme's, where Jane is the owner.
    expect(sent.filter((m) => m.key === "re_globex")).toEqual([]);
    const mail = sent.find((m) => m.text.includes("reset="));
    expect(mail?.key).toBe("re_acme");
    // That link signs her in to Acme.
    acme.setCookie("");
    const reset = await acme.request("POST", "/api/auth/reset-password", {
      token: linkIn(mail, "reset"),
      password: "a-brand-new-password-42",
    });
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
    expect(reset.json.user.role).toBe("owner");
  });

  it("a reset link used in a business the person is only invited to doesn't join it", async () => {
    const { acme, globex, globexId } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    const jane = acme.world.directory.service.findUserByEmail(TEST_OWNER.email)!.userId;
    const { token } = acme.world.directory.service.createUserToken(jane, "reset");
    globex.setCookie("");
    const res = await globex.request("POST", "/api/auth/reset-password", {
      token,
      password: "a-brand-new-password-42",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.authenticated).toBe(false);
    expect(globex.getCookie()).not.toContain("freshbos_session");
    const status = acme.world.directory.service
      .listBusinessesOf(jane)
      .find((b) => b.businessId === globexId)?.status;
    expect(status).toBe("invited");
  });

  it("uses the install's own email for a login shared by businesses", async () => {
    const { globex, settle } = await install(INSTALL_MAIL);
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    sent = [];
    globex.setCookie("");
    await globex.request("POST", "/api/auth/forgot-password", { email: TEST_OWNER.email }, ip());
    await settle();
    const resets = sent.filter((m) => m.text.includes("reset="));
    expect(resets.map((m) => m.key)).toEqual(["re_install"]);
  });

  it("sends nothing when no mail may carry the link, answering the same", async () => {
    const { acme, globex, globexId, settle } = await install();
    // Bob: a contractor in both businesses, owner of neither.
    const added = await acme.request("POST", "/api/team-members", {
      firstName: "Bob",
      email: "bob@example.com",
      role: "contractor",
    });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    await settle();
    // A new login: its invite goes through Acme's mail, as before.
    const invite = sent.find((m) => m.to.includes("bob@example.com") && m.text.includes("reset="));
    expect(invite?.key).toBe("re_acme");
    acme.setCookie("");
    const joined = await acme.request("POST", "/api/auth/reset-password", {
      token: linkIn(invite, "reset"),
      password: "bobs-own-password-1",
    });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    expect(
      (
        await globex.request("POST", "/api/team-members", {
          firstName: "Bob",
          email: "bob@example.com",
          role: "contractor",
        })
      ).status,
    ).toBe(201);
    acme.verifySignInEmail("bob@example.com");
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    sent = [];
    acme.setCookie("");
    const res = await acme.request(
      "POST",
      "/api/auth/forgot-password",
      { email: "bob@example.com" },
      ip(),
    );
    expect(res.status).toBe(200);
    expect(res.json.message).toBe(
      "If an account exists for that address, a reset link has been emailed.",
    );
    await settle();
    expect(sent.filter((m) => m.text.includes("reset="))).toEqual([]);
  });

  it("a team reset for a shared login is refused, one for a login that's only here is sent", async () => {
    const { globex, settle } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    const jane = await globex.request("GET", `/api/team-members/${TEST_OWNER.email}`);
    const refused = await globex.request(
      "POST",
      `/api/team-members/${jane.json.data.sourceId}/reset-password`,
      {},
    );
    expect(refused.status).toBe(400);
    // Lee joins Globex only, from an emailed invite.
    const lee = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "contractor",
    });
    await settle();
    const invite = sent.find((m) => m.to.includes("lee@example.com"));
    expect(invite?.key).toBe("re_globex");
    const sam = globex.getCookie();
    globex.setCookie("");
    expect(
      (
        await globex.request("POST", "/api/auth/reset-password", {
          token: linkIn(invite, "reset"),
          password: "lees-own-password-1",
        })
      ).status,
    ).toBe(200);
    globex.setCookie(sam);
    sent = [];
    const reset = await globex.request(
      "POST",
      `/api/team-members/${lee.json.data.sourceId}/reset-password`,
      {},
    );
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
    expect(sent.filter((m) => m.text.includes("reset=")).map((m) => m.key)).toEqual(["re_globex"]);
  });
});

describe("only owners change where a business's email goes", { timeout: 60_000 }, () => {
  it("an admin can't change the mail transport, but can edit the rest", async () => {
    const t = createTestApp();
    apps.push(t);
    await setUp(t, TEST_OWNER, "Acme Inc.");
    const added = await t.request("POST", "/api/team-members", {
      firstName: "Ada",
      email: "ada@example.com",
      role: "admin",
    });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    const invite = new URL(added.json.inviteUrl).searchParams.get("reset")!;
    t.setCookie("");
    const accepted = await t.request("POST", "/api/auth/reset-password", {
      token: invite,
      password: "Admin-Pw-123456!",
    });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    for (const change of [
      { provider: "resend", apiKey: "re_admins_own" },
      { apiKey: "re_admins_own" },
      { smtpHost: "smtp.example.net" },
      { smtpUser: "ada" },
      { smtpPass: "secret" },
      { smtpPort: "2525" },
      { smtpFrom: "books@example.net" },
    ]) {
      const res = await t.request("PUT", "/api/settings/emails", change);
      expect(res.status, JSON.stringify(change)).toBe(403);
    }
    // The page saves the whole section: unchanged transport fields, new templates and sender text.
    const current = await t.request("GET", "/api/settings");
    const em = current.json.emails;
    const ok = await t.request("PUT", "/api/settings/emails", {
      provider: em.provider ?? "smtp",
      smtpHost: em.smtpHost ?? "",
      smtpPort: em.smtpPort ?? "",
      smtpUser: em.smtpUser ?? "",
      smtpPass: "",
      apiKey: "",
      smtpFrom: em.smtpFrom ?? "",
      replyToEmail: "help@example.com",
      emailSignature: "The Acme team",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  });
});

describe("where a sign-in email was confirmed", { timeout: 60_000 }, () => {
  it("an address confirmed through one business's mail doesn't join another", async () => {
    const { acme, globex, settle } = await install();
    const PW = SAM.password;
    // Sam changes his sign-in email; the link goes through Globex's mail, which he reads.
    const changed = await globex.request("PUT", "/api/auth/profile", {
      email: "accountant@example.com",
      currentPassword: PW,
    });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    const mail = sent.find((m) => m.text.includes("verify="));
    expect(mail?.key).toBe("re_globex");
    const verified = await globex.request("POST", "/api/auth/verify-email", {
      token: linkIn(mail, "verify"),
    });
    expect(verified.json.emailChanged).toBe(true);
    // Acme invites its accountant by that address.
    const invited = await acme.request("POST", "/api/team-members", {
      firstName: "Acct",
      email: "accountant@example.com",
      role: "admin",
    });
    expect(invited.status, JSON.stringify(invited.json)).toBe(201);
    // Sam, signed in on Globex, tries to accept: he must confirm through Acme's mail first.
    const acmeId = acme.world.directory.service.registerBusiness("primary", "").businessId;
    acme.setCookie(globex.getCookie());
    sent = [];
    const accept = await acme.request("POST", `/api/businesses/${acmeId}/accept`, {});
    expect(accept.status, JSON.stringify(accept.json)).toBe(403);
    expect(accept.json.code).toBe("verify_email");
    await settle();
    const confirm = sent.find((m) => m.text.includes("verify="));
    expect(confirm?.key).toBe("re_acme");
    expect(confirm?.to).toEqual(["accountant@example.com"]);
    // Once confirmed through Acme's mail (the real inbox), accepting works.
    expect(
      (await acme.request("POST", "/api/auth/verify-email", { token: linkIn(confirm, "verify") }))
        .status,
    ).toBe(200);
    const again = await acme.request("POST", `/api/businesses/${acmeId}/accept`, {});
    expect(again.status, JSON.stringify(again.json)).toBe(200);
  });
});

describe("invites don't tell whether someone already has a login", { timeout: 60_000 }, () => {
  it("answers the same for a new and an existing login, with the name typed", async () => {
    const { acme } = await install();
    const fresh = await acme.request("POST", "/api/team-members", {
      firstName: "New",
      lastName: "Person",
      email: "new@example.com",
      role: "contractor",
    });
    const existing = await acme.request("POST", "/api/team-members", {
      firstName: "Typed",
      lastName: "Name",
      email: SAM.email,
      role: "contractor",
    });
    expect(fresh.status).toBe(201);
    expect(existing.status).toBe(201);
    expect(Object.keys(existing.json).sort()).toEqual(Object.keys(fresh.json).sort());
    expect(existing.json.existingAccount).toBeUndefined();
    expect(existing.json.data.firstName).toBe("Typed");
    expect(existing.json.data.lastName).toBe("Name");
  });
});

describe(
  "after a password change, access in every business is reviewed",
  { timeout: 60_000 },
  () => {
    it("lists and revokes tokens from the person's other businesses", async () => {
      const { acme, globex, globexId, settle } = await install();
      await globex.request("POST", "/api/team-members", {
        firstName: "Jane",
        email: TEST_OWNER.email,
        role: "admin",
      });
      acme.verifySignInEmail(TEST_OWNER.email);
      expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(
        200,
      );
      const inG = { "x-freshbos-business": globexId };
      const tok = await acme.request("POST", "/api/auth/tokens", { name: "in globex" }, inG);
      expect(tok.status).toBe(201);
      const bearer = { authorization: `Bearer ${tok.json.token}`, ...inG };
      expect((await acme.request("GET", "/api/dashboard", undefined, bearer)).status).toBe(200);
      // Jane resets her password from Acme.
      sent = [];
      acme.setCookie("");
      await acme.request("POST", "/api/auth/forgot-password", { email: TEST_OWNER.email }, ip());
      await settle();
      const link = linkIn(
        sent.find((m) => m.text.includes("reset=")),
        "reset",
      );
      const reset = await acme.request("POST", "/api/auth/reset-password", {
        token: link,
        password: "a-brand-new-password-42",
      });
      expect(reset.status, JSON.stringify(reset.json)).toBe(200);
      await settle();
      const notice = sent.find((m) => m.subject.includes("password was changed"));
      expect(notice?.text).toContain("in globex");
      const review = await acme.request("GET", "/api/auth/access-review");
      expect(review.json.pending).toBe(true);
      expect(review.json.tokens.map((t: { name: string }) => t.name)).toEqual(["in globex"]);
      const reviewThere = await acme.request("GET", "/api/auth/access-review", undefined, inG);
      expect(reviewThere.json.pending).toBe(true);
      const revoked = await acme.request("POST", "/api/auth/access-review", { revokeAll: true });
      expect(revoked.json.revokedTokens).toBe(1);
      expect((await acme.request("GET", "/api/dashboard", undefined, bearer)).status).toBe(401);
    });

    it("a changed password asks for the review too", async () => {
      const { acme } = await install();
      const tok = await acme.request("POST", "/api/auth/tokens", { name: "script" });
      expect(tok.status).toBe(201);
      const changed = await acme.request("POST", "/api/auth/change-password", {
        currentPassword: TEST_OWNER.password,
        newPassword: "another-new-password-7",
      });
      expect(changed.status, JSON.stringify(changed.json)).toBe(200);
      const review = await acme.request("GET", "/api/auth/access-review");
      expect(review.json.pending).toBe(true);
      expect(review.json.tokens).toHaveLength(1);
    });
  },
);

describe("sign-in events go to the person's own businesses", { timeout: 60_000 }, () => {
  it("a Better Auth request naming another business records nothing there", async () => {
    const { acme, globex, globexId } = await install();
    const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
    const registered = await acme.app.request(
      "https://books.example.com/api/auth/oauth2/register",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...ip() },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: [CALLBACK],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      },
    );
    expect(registered.status).toBe(201);
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    const verifier = "v".repeat(43);
    const challenge = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      scope: "mcp:read mcp:write offline_access",
      resource: "https://books.example.com/api/mcp",
    });
    const authorize = await acme.request("GET", `/api/auth/oauth2/authorize?${query}`);
    const location = new URL(authorize.headers.get("location")!, "https://books.example.com");
    const before = globex.sqlite
      .prepare("SELECT COUNT(*) AS n FROM app_events WHERE type LIKE 'auth.%'")
      .get() as { n: number };
    // Jane (Acme only) consents while naming Globex.
    const consent = await acme.request(
      "POST",
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: location.search.slice(1) },
      { "x-freshbos-business": globexId },
    );
    expect(consent.status).toBe(200);
    const after = globex.sqlite
      .prepare("SELECT COUNT(*) AS n FROM app_events WHERE type LIKE 'auth.%'")
      .get() as { n: number };
    expect(after.n).toBe(before.n);
  });
});
