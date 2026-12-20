// #971: Profitability Summary and Details as FreshBooks has them: As Of, Group By Client or Project,
// the Clients and Project filters (within Client Access), expenses at cost, an Unbilled column,
// credit notes, two-decimal margins, a labour note in another currency, and Details broken down by
// service and expense category. Fictional data only.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import type { Report } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { ...TEST_BUSINESS, currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  for (const [sourceId, organization, currencyCode] of [
    ["c-acme", "Acme Inc.", "USD"],
    ["c-example", "Example Co.", "USD"],
    ["c-euro", "Euro GmbH", "EUR"],
  ])
    app.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode, rawJson: {} })
      .run();
  app.db
    .insert(schema.services)
    .values({ sourceId: "s-design", name: "Design", rawJson: {} })
    .run();
  app.db
    .insert(schema.services)
    .values({ sourceId: "s-dev", name: "Development", rawJson: {} })
    .run();
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(method + " " + path + " " + r.status + " " + r.json.error);
  return r.json.data ?? r.json;
}

const report = (type: string, params: Record<string, string> = {}, options = {}) =>
  runReport(app.db, type, { asOf: "2026-12-31", currency: "USD", ...params }, options);
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const row = (r: Report, label: string) => r.rows.find((x) => x.label === label);
const val = (r: Report, label: string, key: string) => row(r, label)?.cells[col(r, key)];

function project(
  sourceId: string,
  title: string,
  clientSourceId: string,
  v: Partial<typeof schema.projects.$inferInsert> = {},
) {
  app.db
    .insert(schema.projects)
    .values({
      sourceId,
      title,
      clientSourceId,
      active: true,
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
      ...v,
    })
    .run();
}
function time(
  sourceId: string,
  projectSourceId: string,
  v: Partial<typeof schema.timeEntries.$inferInsert> = {},
) {
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      duration: 3600,
      startedAt: "2026-03-02T10:00:00",
      localStartedAt: "2026-03-02T10:00:00",
      isLogged: true,
      billable: true,
      rawJson: {},
      ...v,
    })
    .run();
}
async function billProject(projectSourceId: string, date = "2026-03-10") {
  const r = await app.request(
    "POST",
    `/api/resources/projects/${projectSourceId}/actions/generate_invoice`,
    { currencyCode: "USD", includeExpenses: true },
  );
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  const id = (r.json.invoiceSourceId ?? r.json.data?.sourceId) as string;
  await api("POST", `resources/invoices/${id}/actions/mark_sent`, {});
  app.db
    .update(schema.invoices)
    .set({ createDate: date })
    .where(eq(schema.invoices.sourceId, id))
    .run();
  return id;
}
function expense(
  sourceId: string,
  projectSourceId: string,
  v: Partial<typeof schema.expenses.$inferInsert> = {},
) {
  app.db
    .insert(schema.expenses)
    .values({
      sourceId,
      projectSourceId,
      vendor: "Example Supplier",
      amount: "100.00",
      currencyCode: "USD",
      date: "2026-03-01",
      status: 0,
      visibilityState: 0,
      rawJson: {},
      ...v,
    })
    .run();
}

describe("#971 Profitability Summary", () => {
  it("is As Of: everything up to the date, from any year", async () => {
    project("p-1", "Website", "c-acme");
    time("t-old", "p-1", {
      startedAt: "2025-02-02T10:00:00",
      localStartedAt: "2025-02-02T10:00:00",
    });
    await billProject("p-1", "2025-02-10");
    time("t-late", "p-1", {
      startedAt: "2027-01-05T10:00:00",
      localStartedAt: "2027-01-05T10:00:00",
    });
    const r = report("profitability-summary");
    expect(r.dateRangeLabel).toMatch(/^As of/);
    expect(val(r, "Website", "billed")).toBe(100);
    expect(val(r, "Website", "hours")).toBe("1.0h");
    // Before anything happened, there is nothing.
    expect(row(report("profitability-summary", { asOf: "2025-01-31" }), "Website")).toBeUndefined();
  });

  it("counts expenses at cost, without recoverable sales tax", async () => {
    project("p-1", "Website", "c-acme");
    await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-03-10",
      amount: 113,
      projectSourceId: "p-1",
      taxName1: "HST",
      taxPercent1: "13",
      taxAmount1: "13.00",
      taxInclusive: true,
    });
    const r = report("profitability-summary");
    const pl = runReport(app.db, "profit-loss", { start: "2026-01-01", end: "2026-12-31" });
    const plExpenses = Number(
      pl.rows.find((x) => x.label.startsWith("Total Expenses"))?.cells.at(-1),
    );
    expect(val(r, "Website", "expenses")).toBe(plExpenses);
    expect(plExpenses).toBe(100);
  });

  it("filters to the chosen clients and project, and offers the projects to pick", async () => {
    project("p-1", "Website", "c-acme");
    project("p-2", "Logo", "c-example");
    time("t-1", "p-1");
    time("t-2", "p-2");
    const both = report("profitability-summary");
    expect(both.projects?.map((p) => p.label)).toEqual(["Logo", "Website"]);
    const one = report("profitability-summary", { clients: "c-example" });
    expect(row(one, "Website")).toBeUndefined();
    expect(row(one, "Logo")).toBeDefined();
    expect(one.projects?.map((p) => p.label)).toEqual(["Logo"]);
    const proj = report("profitability-summary", { project: "p-1" });
    expect(proj.rows.filter((x) => x.kind === "line").map((x) => x.label)).toEqual(["Website"]);
  });

  it("never lets a member name a client outside their Client Access", async () => {
    project("p-1", "Website", "c-acme");
    project("p-2", "Logo", "c-example");
    time("t-1", "p-1");
    time("t-2", "p-2");
    const allowClient = (id: string | null) => id === "c-acme";
    const r = report("profitability-summary", { clients: "c-example,c-acme" }, { allowClient });
    expect(r.rows.filter((x) => x.kind === "line").map((x) => x.label)).toEqual(["Website"]);
    expect(r.projects?.map((p) => p.label)).toEqual(["Website"]);
    const hidden = report("profitability-summary", { clients: "c-example" }, { allowClient });
    expect(row(hidden, "Logo")).toBeUndefined();
  });

  it("groups by client", async () => {
    project("p-1", "Website", "c-acme");
    project("p-2", "Logo", "c-acme");
    project("p-3", "Brochure", "c-example");
    time("t-1", "p-1");
    time("t-2", "p-2");
    time("t-3", "p-3");
    await billProject("p-1");
    await billProject("p-2");
    const r = report("profitability-summary", { groupBy: "client" });
    expect(r.columns[0].label).toBe("Client");
    expect(val(r, "Acme Inc.", "projects")).toBe("2 projects");
    expect(val(r, "Acme Inc.", "billed")).toBe(200);
    expect(val(r, "Example Co.", "hours")).toBe("1.0h");
    expect(row(r, "Acme Inc.")?.href).toBe(
      "/reports/profitability-summary?clients=c-acme&asOf=2026-12-31&currency=USD",
    );
  });

  it("shows Unbilled time and expenses, a two-decimal margin, and links to Details", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1");
    await billProject("p-1");
    time("t-2", "p-1", { duration: 1800 });
    expense("x-1", "p-1", { amount: "30.00", billable: true });
    const r = report("profitability-summary");
    // 0.5h at 100, and the 30.00 billable expense.
    expect(val(r, "Website", "unbilled")).toBe(80);
    // 100 billed, 30 expenses: 70% margin.
    expect(val(r, "Website", "margin")).toBe("70.00%");
    expect(r.columns.find((c) => c.key === "margin")?.tone).toBe("sign");
    expect(row(r, "Website")?.href).toBe(
      "/reports/profitability-details?project=p-1&asOf=2026-12-31&currency=USD",
    );
    expect(r.summaryCards?.find((c) => c.label === "Unbilled")?.value).toBe(80);
    const total = r.rows.find((x) => x.kind === "total");
    expect(total?.pinned).toBe(true);
  });

  it("counts as Unbilled, as of the date, what was billed later", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1", { startedAt: "2026-01-15T10:00:00", localStartedAt: "2026-01-15T10:00:00" });
    expense("x-1", "p-1", { amount: "50.00", billable: true, date: "2026-01-15" });
    await billProject("p-1", "2026-06-01");
    const before = report("profitability-summary", { asOf: "2026-03-31" });
    expect(val(before, "Website", "billed")).toBe(0);
    expect(val(before, "Website", "unbilled")).toBe(150);
    const after = report("profitability-summary");
    expect(val(after, "Website", "billed")).toBe(150);
    expect(val(after, "Website", "unbilled")).toBe(0);
  });

  it("counts a flat rate's price as Unbilled until it is billed", async () => {
    project("p-flat", "Flat site", "c-acme", {
      projectType: "fixed_price",
      fixedPriceAmount: "3000.00",
    });
    await billProject("p-flat", "2026-06-01");
    expect(
      val(report("profitability-summary", { asOf: "2026-03-31" }), "Flat site", "unbilled"),
    ).toBe(3000);
    expect(val(report("profitability-summary"), "Flat site", "unbilled")).toBe(0);
  });

  it("keeps the date and currency on its drill-down links", () => {
    project("p-eu", "Euro site", "c-euro");
    expense("x-eu", "p-eu", { amount: "20.00", currencyCode: "EUR" });
    const r = report("profitability-summary", { asOf: "2026-06-30", currency: "EUR" });
    expect(row(r, "Euro site")?.href).toBe(
      "/reports/profitability-details?project=p-eu&asOf=2026-06-30&currency=EUR",
    );
    const byClient = report("profitability-summary", {
      asOf: "2026-06-30",
      currency: "EUR",
      groupBy: "client",
    });
    expect(row(byClient, "Euro GmbH")?.href).toBe(
      "/reports/profitability-summary?clients=c-euro&asOf=2026-06-30&currency=EUR",
    );
  });

  it("offers a deleted project only while it has money, marked (deleted)", async () => {
    project("p-gone", "Old work", "c-acme");
    project("p-spent", "Spent work", "c-acme");
    expense("x-1", "p-spent", { amount: "10.00" });
    await api("DELETE", "resources/projects/p-gone");
    await api("DELETE", "resources/projects/p-spent");
    const labels = report("profitability-summary").projects?.map((p) => p.label);
    expect(labels).toEqual(["Spent work (deleted)"]);
  });

  it("takes a credit note's discount off what it deducts", () => {
    project("p-1", "Website", "c-acme");
    app.db
      .insert(schema.creditNotes)
      .values({
        sourceId: "cn-d",
        clientSourceId: "c-acme",
        creditNumber: "CN-D",
        creditType: "credit",
        amount: "90.00",
        currencyCode: "USD",
        date: "2026-04-01",
        status: "sent",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    app.db
      .insert(schema.creditNoteLines)
      .values({
        creditNoteSourceId: "cn-d",
        sourceId: "1",
        name: "Refund",
        quantity: "1",
        unitCostAmount: "100.00",
        amount: "100.00",
        currencyCode: "USD",
        rawJson: { project_id: "p-1" },
      })
      .run();
    // 100 less its 10 discount: 90 comes off, as Profit and Loss counts it.
    expect(val(report("profitability-summary"), "Website", "billed")).toBe(-90);
  });

  it("takes a credit note line marked with the project off its revenue", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1");
    await billProject("p-1");
    app.db
      .insert(schema.creditNotes)
      .values({
        sourceId: "cn-1",
        clientSourceId: "c-acme",
        creditNumber: "CN-1",
        creditType: "credit",
        amount: "25.00",
        currencyCode: "USD",
        date: "2026-04-01",
        status: "sent",
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    app.db
      .insert(schema.creditNoteLines)
      .values({
        creditNoteSourceId: "cn-1",
        sourceId: "1",
        name: "Refund",
        quantity: "1",
        unitCostAmount: "25.00",
        amount: "25.00",
        currencyCode: "USD",
        rawJson: { project_id: "p-1" },
      })
      .run();
    expect(val(report("profitability-summary"), "Website", "billed")).toBe(75);
  });

  it("says why labour is 0 in a currency other than the base currency", () => {
    project("p-eu", "Euro site", "c-euro");
    time("t-eu", "p-eu");
    const r = report("profitability-summary", { currency: "EUR" });
    expect(r.footnotes?.some((f) => f.includes("Labour Cost is 0 in EUR"))).toBe(true);
    const usd = report("profitability-summary");
    expect(usd.footnotes?.some((f) => f.includes("Labour Cost is 0"))).toBe(false);
  });
});

describe("#971 Profitability Details", () => {
  it("breaks a project down by service and expense category", async () => {
    project("p-1", "Website", "c-acme");
    time("t-1", "p-1", { serviceSourceId: "s-design", duration: 7200 });
    time("t-2", "p-1", { serviceSourceId: "s-dev" });
    await billProject("p-1");
    expense("x-1", "p-1", { amount: "40.00" });
    const r = report("profitability-details", { project: "p-1" });
    expect(row(r, "Website")?.kind).toBe("section");
    expect(row(r, "Services")).toBeDefined();
    expect(val(r, "Design", "hours")).toBe("2.0h");
    expect(val(r, "Design", "billed")).toBe(200);
    expect(val(r, "Development", "billed")).toBe(100);
    expect(row(r, "Expense Categories")).toBeDefined();
    const cat = r.rows.find((x) => x.cells[0] === "Expense category");
    expect(cat?.cells[col(r, "expenses")]).toBe(40);
    expect(val(r, "Total Website", "billed")).toBe(300);
    expect(val(r, "Total Website", "profit")).toBe(260);
    // No invoice-by-invoice list any more.
    expect(r.rows.some((x) => String(x.cells[0]).startsWith("Invoice"))).toBe(false);
  });

  it("shows a flat-rate project's price as Flat Rate", async () => {
    project("p-flat", "Flat site", "c-acme", {
      projectType: "fixed_price",
      fixedPriceAmount: "3000.00",
    });
    await billProject("p-flat");
    const r = report("profitability-details");
    expect(val(r, "Flat Rate", "billed")).toBe(3000);
  });
});
