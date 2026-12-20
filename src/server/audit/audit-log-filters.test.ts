/**
 * The Audit Log's filters and columns (#976), as FreshBooks' Audit Log report
 * (https://support.freshbooks.com/hc/en-us/articles/25756416565901): User (Your Changes), Client,
 * Change Type, Entry Type and Entry Number, and each row's Change Type, Entry Type, Entry Number
 * and link. A member never sees events of records their modules don't open. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import type { Report, ReportOptions } from "../repositories/reports";
import { auditChangeType, auditEntryType } from "../../shared/audit-filters";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let ownerCookie = "";
let samCookie = "";
let ownerId = "";
let samId = "";
let acmeId = "";
let globexId = "";
let invoice: { sourceId: string; invoiceNumber: string };
let expenseId = "";

const as = (cookie: string, method: string, path: string, body?: unknown) => {
  t.setCookie(cookie);
  return t.request(method, path, body);
};

const ALL_TIME = { start: "2020-01-01", end: "2099-12-31" };
const run = (params: Record<string, string> = {}, options: ReportOptions = {}) =>
  runReport(t.db, "audit-log", { ...ALL_TIME, ...params }, options);
// Cells: Change Type, Entry Type, Entry Number, User, Details, Event.
const events = (r: Report) => r.rows.map((x) => String(x.cells[5]));
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  ownerId = (await as(ownerCookie, "GET", "/api/auth/session")).json.user.sourceId;
  acmeId = (await as(ownerCookie, "POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data.sourceId;
  globexId = (
    await as(ownerCookie, "POST", "/api/resources/clients", { organization: "Globex Example" })
  ).json.data.sourceId;
  const inv = await as(ownerCookie, "POST", "/api/resources/invoices", {
    clientSourceId: acmeId,
    createDate: "2026-03-01",
    lines: [{ name: "Design", qty: 1, unitCost: 100 }],
  });
  expect(inv.status, JSON.stringify(inv.json)).toBe(201);
  invoice = inv.json.data;
  await as(ownerCookie, "PUT", `/api/resources/invoices/${invoice.sourceId}`, {
    notes: "Thanks!",
  });
  const exp = await as(ownerCookie, "POST", "/api/resources/expenses", {
    vendor: "Example Shop",
    amount: 20,
    date: "2026-03-02",
    clientSourceId: globexId,
  });
  expect(exp.status, JSON.stringify(exp.json)).toBe(201);
  expenseId = exp.json.data.sourceId;
  expect(
    (await as(ownerCookie, "DELETE", `/api/resources/expenses/${expenseId}`)).status,
  ).toBeLessThan(300);
  expect(
    (await as(ownerCookie, "PUT", "/api/settings/time-tracking", { roundTo: "15" })).status,
  ).toBe(200);

  // Sam, a team member, logs some time.
  const invite = await as(ownerCookie, "POST", "/api/team-members", {
    firstName: "Sam",
    lastName: "Example",
    email: "sam@example.com",
    role: "employee",
  });
  expect(invite.status, JSON.stringify(invite.json)).toBe(201);
  samId = invite.json.data.userSourceId;
  const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  await t.request("POST", "/api/auth/reset-password", { token, password: "pw-sam-example-1" });
  samCookie = t.getCookie();
  const time = await as(samCookie, "POST", "/api/resources/timeEntries", {
    duration: 600,
    isLogged: true,
  });
  expect(time.status, JSON.stringify(time.json)).toBe(201);
});

afterAll(() => t?.close());

describe("Audit Log columns (#976)", () => {
  it("shows the Change Type, Entry Type and the invoice's own number, linking to it", () => {
    const r = run();
    expect(r.columns.map((c) => c.label)).toEqual([
      "Timestamp",
      "Change Type",
      "Entry Type",
      "Entry Number",
      "User",
      "Details",
      "Event",
    ]);
    expect(r.columns[col(r, "changeType") + 1].pill).toBe(true);
    const created = r.rows.find(
      (x) =>
        x.cells[5] === "audit.invoices.create" || String(x.cells[5]).endsWith("invoices.create"),
    )!;
    expect(created.cells.slice(0, 3)).toEqual(["Create", "Invoice", invoice.invoiceNumber]);
    expect(created.cellHrefs?.[2]).toBe(`/invoices/${invoice.sourceId}`);
    const deleted = r.rows.find((x) => x.cells[1] === "Expense" && x.cells[0] === "Delete");
    expect(deleted?.cells[2]).toBe(expenseId);
    const setting = r.rows.find((x) => x.cells[5] === "settings.time-tracking.update")!;
    expect(setting.cells.slice(0, 2)).toEqual(["Settings Update", "Setting"]);
  });
});

describe("Audit Log filters (#976)", () => {
  it("Change Type: only that kind of change", () => {
    const r = run({ changeType: "delete" });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => x.cells[0] === "Delete")).toBe(true);
    const settings = run({ changeType: "settings" });
    expect(events(settings)).toEqual(["settings.time-tracking.update"]);
  });

  it("Entry Type: only that kind of record", () => {
    const r = run({ entryType: "expense" });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => x.cells[1] === "Expense")).toBe(true);
    expect(events(run({ entryType: "setting" }))).toEqual(["settings.time-tracking.update"]);
  });

  it("Client: only events of the chosen clients' records", () => {
    const acme = run({ clients: acmeId });
    expect(acme.rows.some((x) => x.cells[1] === "Invoice")).toBe(true);
    expect(acme.rows.some((x) => x.cells[1] === "Time Entry")).toBe(false);
    expect(acme.rows.some((x) => x.cells[1] === "Expense")).toBe(false);
    expect(acme.rows.some((x) => x.cells[1] === "Setting")).toBe(false);
    const globex = run({ clients: globexId });
    expect(globex.rows.length).toBeGreaterThan(0);
    expect(globex.rows.every((x) => x.cells[1] === "Expense" || x.cells[1] === "Client")).toBe(
      true,
    );
  });

  it("Entry Number: the records shown with that number", () => {
    const byNumber = run({ entryNumber: invoice.invoiceNumber });
    expect(events(byNumber)).toEqual(["invoices.update", "invoices.create"]);
    // A record with no number of its own goes by its id, with the Entry Type to tell them apart.
    const expense = run({ entryNumber: expenseId, entryType: "expense" });
    expect(events(expense)).toEqual(["expenses.delete", "expenses.create"]);
  });

  it("User: one team member's changes, and Your Changes", () => {
    const sam = run({ user: samId });
    expect(sam.rows.length).toBeGreaterThan(0);
    expect(sam.rows.every((x) => x.cells[3] === "Sam Example")).toBe(true);
    expect(sam.teamMembers?.map((m) => m.value)).toEqual(expect.arrayContaining([samId, ownerId]));
    const mine = run({ user: "me" }, { currentUserSourceId: ownerId });
    expect(mine.rows.length).toBeGreaterThan(0);
    expect(mine.rows.some((x) => x.cells[3] === "Sam Example")).toBe(false);
    expect(mine.rows.some((x) => x.cells[1] === "Invoice")).toBe(true);
    // Your Changes with no one signed in (a script) matches nothing.
    expect(run({ user: "me" }).rows).toEqual([]);
  });

  it("filters through the API, and the CSV-sized page stays filtered", async () => {
    const res = await as(ownerCookie, "GET", "/api/reports/audit-log?changeType=settings&user=me");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(events(res.json as Report)).toEqual(["settings.time-tracking.update"]);
  });
});

describe("who may see which events (#976)", () => {
  it("leaves out events of records the member's modules don't open, and their entry types", () => {
    const modules = { invoices: false, expenses: true, settings: false, clients: true };
    const r = run({}, { modules });
    expect(r.rows.some((x) => x.cells[1] === "Invoice")).toBe(false);
    expect(r.rows.some((x) => x.cells[1] === "Setting")).toBe(false);
    expect(r.rows.some((x) => x.cells[1] === "Expense")).toBe(true);
    const offered = r.auditEntryTypes?.map((e) => e.value) ?? [];
    expect(offered).not.toContain("invoice");
    expect(offered).toContain("expense");
    // Asking for a hidden entry type, or a hidden record's number, finds nothing.
    expect(run({ entryType: "invoice" }, { modules }).rows).toEqual([]);
    expect(run({ entryNumber: invoice.invoiceNumber }, { modules }).rows).toEqual([]);
  });
});

describe("change and entry types of plain events", () => {
  it.each([
    ["invoices.send_reminder", "status", "invoice"],
    ["banking.connection_restored", "status", "bank-account"],
    ["banking.transaction.unmatch", "delete", "bank-account"],
    ["banking.import_statement", "create", "bank-account"],
    ["settings.emails.update", "settings", "setting"],
    ["team_members.update", "edit", "team-member"],
    ["expenses.create", "create", "expense"],
    ["auth.login", "other", "other"],
  ])("%s is %s on %s", (type, change, entry) => {
    expect(auditChangeType(type)).toBe(change);
    expect(auditEntryType(type)).toBe(entry);
  });
});
