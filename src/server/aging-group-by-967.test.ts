/**
 * Accounts Aging and Accounts Payable Aging (#967): FreshBooks' Group By, Overdue (days past the
 * due date, the default) or Outstanding (days since the issue date), AP Aging's row order, and the
 * drill-down links from a client's amounts to its invoices.
 */
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { businessToday, loadReportBusinessInfo } from "./repositories/business-info";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Example Trading", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);

async function invoice(
  clientSourceId: string,
  createDate: string,
  dueDate: string,
  amount: number,
) {
  return add("invoices", {
    clientSourceId,
    currencyCode: "USD",
    createDate,
    dueDate,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost: amount }],
  });
}

async function bill(vendor: string, issueDate: string, dueDate: string, amount: string) {
  const v = await add("billVendors", { name: vendor, currencyCode: "USD" });
  return add("bills", {
    vendorSourceId: v.sourceId,
    title: vendor,
    bill_number: vendor,
    issue_date: issueDate,
    due_date: dueDate,
    currency: "USD",
    currencyCode: "USD",
    status: "unpaid",
    subtotal: amount,
    tax: "0.00",
    amount,
    category: "Supplies",
  });
}

const asOf = "2026-06-30";
const cells = (r: ReturnType<typeof runReport>, label: string) =>
  r.rows.find((x) => x.label === label)?.cells;

it("ages invoices by days past due by default, and by days since issue when grouped by Outstanding", async () => {
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  // Issued 75 days before, due 15 days before: 1–30 overdue, 61–90 outstanding.
  await invoice(acme.sourceId, "2026-04-16", "2026-06-15", 100);
  // Issued 10 days before, not due yet: Current, or 0–30 outstanding.
  await invoice(acme.sourceId, "2026-06-20", "2026-07-20", 40);

  const overdue = runReport(app.db, "accounts-aging", { asOf, currency: "USD" });
  expect(overdue.columns.map((c) => c.label)).toEqual([
    "Client",
    "Current",
    "1–30",
    "31–60",
    "61–90",
    "91+",
    "Total",
  ]);
  expect(cells(overdue, "Acme Inc.")).toEqual([40, 100, 0, 0, 0, 140]);
  expect(
    runReport(app.db, "accounts-aging", { asOf, currency: "USD", groupBy: "overdue" }).rows,
  ).toEqual(overdue.rows);

  const outstanding = runReport(app.db, "accounts-aging", {
    asOf,
    currency: "USD",
    groupBy: "outstanding",
  });
  expect(outstanding.columns.map((c) => c.label)).toEqual([
    "Client",
    "0–30",
    "31–60",
    "61–90",
    "91+",
    "Total",
  ]);
  expect(cells(outstanding, "Acme Inc.")).toEqual([40, 0, 100, 0, 140]);
  expect(cells(outstanding, "Total Accounts Receivable (USD)")).toEqual([40, 0, 100, 0, 140]);
  expect(outstanding.summaryCards).toEqual([
    { label: "Total Outstanding", value: 140, isMoney: true },
    { label: "0–30 Days", value: 40, isMoney: true },
    { label: "31–90 Days", value: 100, isMoney: true },
    { label: "91+ Days", value: 0, isMoney: true },
  ]);
});

it("ages bills the same two ways, and lists vendors largest balance first", async () => {
  await bill("Small Supplies Co.", "2026-06-25", "2026-07-25", "50.00");
  await bill("Big Hardware Co.", "2025-12-01", "2026-06-10", "300.00");

  const overdue = runReport(app.db, "accounts-payable-aging", { asOf, currency: "USD" });
  expect(overdue.rows.map((r) => r.label)).toEqual([
    "Big Hardware Co.",
    "Small Supplies Co.",
    "Total Accounts Payable (USD)",
  ]);
  expect(cells(overdue, "Big Hardware Co.")).toEqual([0, 300, 0, 0, 0, 300]);
  expect(cells(overdue, "Small Supplies Co.")).toEqual([50, 0, 0, 0, 0, 50]);

  const outstanding = runReport(app.db, "accounts-payable-aging", {
    asOf,
    currency: "USD",
    groupBy: "outstanding",
  });
  expect(outstanding.columns.map((c) => c.label)).toEqual([
    "Vendor",
    "0–30",
    "31–60",
    "61–90",
    "91+",
    "Total",
  ]);
  expect(cells(outstanding, "Big Hardware Co.")).toEqual([0, 0, 0, 300, 300]);
  expect(cells(outstanding, "Small Supplies Co.")).toEqual([50, 0, 0, 0, 50]);
  expect(outstanding.summaryCards?.[0]).toMatchObject({ value: 350 });
});

it("links a client's amounts to its invoices only when the report is as of today", async () => {
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const today = businessToday(loadReportBusinessInfo(app.db));
  const back = (days: number) => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - days);
    return d.toISOString().slice(0, 10);
  };
  await invoice(acme.sourceId, back(45), back(40), 100);

  const now = runReport(app.db, "accounts-aging", { asOf: today, currency: "USD" });
  const row = now.rows.find((r) => r.label === "Acme Inc.")!;
  const id = encodeURIComponent(acme.sourceId);
  expect(row.href).toBe(`/invoices?client=${id}&bucket=outstanding&currency=USD`);
  expect(row.cellHrefs).toEqual([
    null,
    `/invoices?client=${id}&aging=1-30&currency=USD`,
    `/invoices?client=${id}&aging=31-60&currency=USD`,
    `/invoices?client=${id}&aging=61-90&currency=USD`,
    `/invoices?client=${id}&aging=91%2B&currency=USD`,
    row.href,
  ]);

  const byIssue = runReport(app.db, "accounts-aging", {
    asOf: today,
    currency: "USD",
    groupBy: "outstanding",
  });
  const issued = byIssue.rows.find((r) => r.label === "Acme Inc.")!;
  expect(issued.cellHrefs?.[1]).toBe(
    `/invoices?client=${id}&bucket=outstanding&currency=USD&from=${back(60)}&to=${back(31)}`,
  );
  expect(issued.cellHrefs?.[3]).toBe(
    `/invoices?client=${id}&bucket=outstanding&currency=USD&to=${back(91)}`,
  );

  const past = runReport(app.db, "accounts-aging", { asOf: back(1), currency: "USD" });
  const old = past.rows.find((r) => r.label === "Acme Inc.")!;
  expect(old.href).toBeUndefined();
  expect(old.cellHrefs).toBeUndefined();
  expect(past.footnotes?.join(" ")).toContain("only when the report is as of today");
});

it("keeps a member with Client Access to their own clients", async () => {
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const other = await add("clients", { organization: "Other Co.", currencyCode: "USD" });
  await invoice(acme.sourceId, "2026-06-01", "2026-06-15", 100);
  await invoice(other.sourceId, "2026-06-01", "2026-06-15", 70);
  const r = runReport(
    app.db,
    "accounts-aging",
    { asOf, currency: "USD", groupBy: "outstanding" },
    { allowClient: (id) => id === acme.sourceId },
  );
  expect(r.rows.map((x) => x.label)).toEqual(["Acme Inc.", "Total Accounts Receivable (USD)"]);
});
