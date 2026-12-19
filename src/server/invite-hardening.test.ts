/**
 * Invites and member edits never touch someone else's login (#290): a business can invite an
 * existing login, but never get a link that sets its password, never change its sign-in email,
 * and never rewrite it in the directory.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });
const ORIGIN = { Origin: "https://books.example.com" };

async function setUp(app: App, owner: typeof TEST_OWNER, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner },
    ip(),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

async function install({ verified = true } = {}) {
  const acme = createTestApp();
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  if (verified) acme.verifySignInEmail(TEST_OWNER.email);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  await setUp(globex, { ...TEST_OWNER, email: "sam@globex.example.com" }, "Globex Ltd.");
  const janeId = (
    acme.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
      source_id: string;
    }
  ).source_id;
  return { acme, globex, globexId: globex.businessId!, janeId };
}

/** Globex invites Jane (who signs in to Acme). Returns her member id there. */
async function inviteJane(globex: App): Promise<string> {
  const res = await globex.request("POST", "/api/team-members", {
    firstName: "Jane",
    email: TEST_OWNER.email,
    role: "contractor",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  expect(JSON.stringify(res.json)).not.toContain("reset=");
  return res.json.data.sourceId as string;
}

const noResetLink = (res: { json: unknown }) =>
  expect(JSON.stringify(res.json)).not.toMatch(/reset=|invite=1/);

const janeCanSignIn = async (acme: App) => {
  acme.setCookie("");
  const res = await acme.request(
    "POST",
    "/api/auth/login",
    { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
    { ...ip(), ...ORIGIN },
  );
  expect(res.status).toBe(200);
};

describe("a business can't take over someone's login", { timeout: 60_000 }, () => {
  it("never gives a set-password link for an existing login (invite, resend, re-invite)", async () => {
    const { acme, globex, globexId } = await install();
    const memberId = await inviteJane(globex);
    noResetLink(await globex.request("POST", `/api/team-members/${memberId}/invite`, {}));
    // Declined, then invited again: still only the invitation.
    expect((await acme.request("POST", `/api/businesses/${globexId}/decline`, {})).status).toBe(
      200,
    );
    await inviteJane(globex);
    // Accepted, left, invited again.
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    expect((await acme.request("POST", `/api/businesses/${globexId}/leave`, {})).status).toBe(200);
    const again = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(again.status).toBe(201);
    noResetLink(again);
    noResetLink(
      await globex.request("POST", `/api/team-members/${again.json.data.sourceId}/invite`, {}),
    );
    await janeCanSignIn(acme);
  });

  it("refuses an invite link for a login that has a password", async () => {
    const { acme, janeId } = await install();
    const { token } = await acme.world.directory.client.createUserToken(janeId, "invite");
    acme.setCookie("");
    const res = await acme.request("POST", "/api/auth/reset-password", {
      token,
      password: "An-attackers-password-1",
    });
    expect(res.status).toBe(400);
    await janeCanSignIn(acme);
  });

  it("never lets a business change someone's sign-in email", async () => {
    const { acme, globex, globexId, janeId } = await install();
    const memberId = await inviteJane(globex);
    // Invited (pending), and after joining.
    const edit = () =>
      globex.request("PUT", `/api/team-members/${memberId}`, { email: "sam+jane@example.com" });
    expect((await edit()).status).toBe(400);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    expect((await edit()).status).toBe(400);
    // Signing in through Globex doesn't copy Globex's record of her over her login.
    acme.world.directory.service.ensureMember(globexId, janeId, {
      name: "Someone Else",
      email: "sam+jane@example.com",
    });
    expect(acme.world.directory.service.loginEmailOf(janeId)).toBe(TEST_OWNER.email);
    await janeCanSignIn(acme);
  });

  it("needs a confirmed sign-in email to join another business with a login", async () => {
    const { acme, globex, globexId, janeId } = await install({ verified: false });
    await inviteJane(globex);
    const accept = () => acme.request("POST", `/api/businesses/${globexId}/accept`, {});
    const first = await accept();
    expect(first.status).toBe(403);
    expect(first.json.code).toBe("verify_email");
    // The emailed link confirms it (here straight from the directory, as the email isn't set up).
    const started = acme.world.directory.service.startEmailVerification(janeId)!;
    expect(started.email).toBe(TEST_OWNER.email);
    acme.setCookie("");
    expect(
      (await acme.request("POST", "/api/auth/verify-email", { token: started.token })).status,
    ).toBe(200);
    expect(
      (await acme.request("POST", "/api/auth/verify-email", { token: started.token })).status,
    ).toBe(400);
    await janeCanSignIn(acme);
    expect((await accept()).status).toBe(200);
  });

  it("only confirms the address the link was sent to", async () => {
    const { acme, janeId } = await install({ verified: false });
    const started = acme.world.directory.service.startEmailVerification(janeId)!;
    // The sign-in email changed (My Account) before the link was used.
    await acme.world.directory.client.updateProfile(janeId, {
      firstName: "Jane",
      lastName: "Doe",
      email: "jane.doe@example.com",
      phone: "",
      timezone: "",
      language: null,
    });
    expect(acme.world.directory.service.confirmEmailVerification(started.token)).toBeNull();
    expect(acme.world.directory.service.isEmailVerified(janeId)).toBe(false);
  });
});
