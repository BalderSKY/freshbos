/**
 * Profit and Loss and Revenue by Client options (#964), FreshBooks parity:
 * Break Down Totals, % of Income, change columns, Compare Totals on Revenue by Client, the Clients
 * filter and Total Outstanding, the COGS breakdown, margins and drill-down links.
 *
 *   Acme Inc.  invoice 2026-01-15: 100 (paid 40 on 2026-02-01), invoice 2026-04-10: 300
 *   Globex     invoice 2026-02-20: 200, invoice 2025-02-20: 50 (last year)
 *   Materials (COGS) 2026-01-20: 60, Freight (COGS) 2026-05-05: 20, Office 2026-03-03: 100
 *
 *   2026 accrual: income 600, COGS 80, gross profit 520, expenses 100, net profit 420
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource } from "./resources";
import { breakdownBuckets, percentOf, pickChangeColumns } from "./report-breakdown";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };
const any = (v: unknown) => v as Record<string, any>;

function books() {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const acme = any(
    createTypedResource(db, "clients", {
      organization: "Acme Inc.",
      firstName: "Jane",
      lastName: "Doe",
      email: "jane@example.com",
    }),
  );
  const globex = any(
    createTypedResource(db, "clients", { organization: "Globex", email: "billing@example.com" }),
  );
  const invoice = (clientSourceId: string, createDate: string, unitCost: number) =>
    any(
      createTypedResource(db, "invoices", {
        clientSourceId,
        status: "sent",
        createDate,
        dueDate: createDate,
        lines: [{ name: "Work", qty: 1, unitCost }],
      }),
    );
  const a1 = invoice(acme.sourceId, "2026-01-15", 100);
  invoice(acme.sourceId, "2026-04-10", 300);
  invoice(globex.sourceId, "2026-02-20", 200);
  invoice(globex.sourceId, "2025-02-20", 50);
  createTypedResource(db, "payments", {
    invoiceSourceId: a1.sourceId,
    amount: 40,
    date: "2026-02-01",
  });
  const cat = (category: string, isCogs = false) =>
    any(createTypedResource(db, "expenseCategories", { category, isCogs }));
  const materials = cat("Materials", true);
  const freight = cat("Freight", true);
  const office = cat("Office");
  const expense = (categorySourceId: string, date: string, amount: number) =>
    createTypedResource(db, "expenses", { categorySourceId, date, amount, vendor: "Vendor" });
  expense(materials.sourceId, "2026-01-20", 60);
  expense(freight.sourceId, "2026-05-05", 20);
  expense(office.sourceId, "2026-03-03", 100);
  return { db, acme, globex };
}

const row = (r: Report, label: string) => r.rows.find((x) => x.label === label);
const keys = (r: Report) => r.columns.map((c) => c.key);

describe("Break Down Totals (#964)", () => {
  it("lays out months, quarters and years", () => {
    expect(breakdownBuckets("2026-01-01", "2026-12-31").buckets).toHaveLength(12);
    const q = breakdownBuckets("2026-01-01", "2026-12-31", "quarter").buckets!;
    expect(q.map((b) => b.label)).toEqual(["Q1 2026", "Q2 2026", "Q3 2026", "Q4 2026"]);
    expect(q[1]).toMatchObject({ start: "2026-04-01", end: "2026-06-30" });
    const y = breakdownBuckets("2024-01-01", "2026-12-31", "year").buckets!;
    expect(y.map((b) => b.label)).toEqual(["2024", "2025", "2026"]);
    // A fiscal year from July names its span.
    const fy = breakdownBuckets("2025-07-01", "2026-06-30", "quarter").buckets!;
    expect(fy.map((b) => b.label)).toEqual(["Q3 2025", "Q4 2025", "Q1 2026", "Q2 2026"]);
    expect(
      breakdownBuckets("2025-07-01", "2027-06-30", "year").buckets!.map((b) => b.label),
    ).toEqual(["Jul 25–Jun 26", "Jul 26–Jun 27"]);
    // Two years by month: 24 columns, labelled with the year.
    const m = breakdownBuckets("2025-01-01", "2026-12-31", "month").buckets!;
    expect(m).toHaveLength(24);
    expect(m[0].label).toBe("Jan 25");
    expect(breakdownBuckets("2026-01-01", "2026-12-31", "total").buckets).toBeNull();
    // A part quarter is named by its month.
    expect(
      breakdownBuckets("2026-01-01", "2026-04-30", "quarter").buckets!.map((b) => b.label),
    ).toEqual(["Q1 2026", "Apr 2026"]);
    expect(breakdownBuckets("1900-01-01", "2026-12-31", "month")).toEqual({
      buckets: null,
      tooLong: true,
    });
  });

  it("breaks Profit and Loss down by quarter, with the same totals", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "quarter" });
    expect(keys(pl)).toEqual([
      "label",
      "quarter:2026-01",
      "quarter:2026-04",
      "quarter:2026-07",
      "quarter:2026-10",
      "total",
    ]);
    expect(row(pl, "Total Income")?.cells).toEqual([300, 300, 0, 0, 600]);
    expect(row(pl, "Cost of Goods Sold")?.cells).toEqual([60, 20, 0, 0, 80]);
    expect(row(pl, "Net Profit (USD)")?.cells).toEqual([140, 280, 0, 0, 420]);
    const totals = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    expect(keys(totals)).toEqual(["label", "total"]);
    expect(row(totals, "Net Profit (USD)")?.cells).toEqual([420]);
  });

  it("breaks Revenue by Client down by year over two years", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", {
      start: "2025-01-01",
      end: "2026-12-31",
      currency: "USD",
      groupBy: "year",
    });
    expect(r.columns.map((c) => c.label)).toEqual(["Client", "2025", "2026", "Total"]);
    expect(row(r, "Globex")?.cells).toEqual([50, 200, 250]);
    expect(row(r, "Total Revenue (USD)")?.cells).toEqual([50, 600, 650]);
  });

  it("says when a period is too long to break down", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", {
      start: "1900-01-01",
      end: "2026-12-31",
      groupBy: "month",
    });
    expect(keys(pl)).toEqual(["label", "total"]);
    expect(pl.footnotes?.join(" ")).toContain("too long to break down by month");
  });
});

describe("Profit and Loss (#964)", () => {
  it("breaks Cost of Goods Sold down by category, and shows margins to a tenth", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    const i = pl.rows.findIndex((r) => r.label === "Cost of Goods Sold");
    expect(pl.rows.slice(i + 1, i + 3).map((r) => [r.label, r.cells, r.indentLevel])).toEqual([
      ["Freight", [20], 2],
      ["Materials", [60], 2],
    ]);
    // 520 / 600 and 420 / 600.
    expect(row(pl, "Gross Margin")?.cells).toEqual(["86.7%"]);
    expect(row(pl, "Net Profit Margin")?.cells).toEqual(["70%"]);
    // No income, no margin.
    const empty = runReport(db, "profit-loss", { start: "2030-01-01", end: "2030-12-31" });
    expect(row(empty, "Gross Margin")?.cells.at(-1)).toBe("—");
  });

  it("links Invoice and Payments to the period's records, each column to its own dates", () => {
    const { db } = books();
    const accrual = runReport(db, "profit-loss", YEAR);
    // Invoice Details counts what P&L does: no drafts, archived invoices kept.
    expect(row(accrual, "Invoice")?.href).toBe(
      "/reports/invoice-details?start=2026-01-01&end=2026-12-31&currency=USD",
    );
    const cash = runReport(db, "profit-loss", { ...YEAR, method: "cash", groupBy: "quarter" });
    const payments = row(cash, "Payments")!;
    expect(payments.href).toBe(
      "/reports/payments-collected?start=2026-01-01&end=2026-12-31&currency=USD",
    );
    expect(payments.cellHrefs?.[1]).toBe(
      "/reports/payments-collected?start=2026-04-01&end=2026-06-30&currency=USD",
    );
    expect(payments.cellHrefs?.at(-1)).toBe(payments.href);
    // Compared: each period's figure opens that period; the change columns open nothing.
    const compared = runReport(db, "profit-loss", { ...YEAR, compare: "previous-year" });
    expect(row(compared, "Invoice")?.cellHrefs).toEqual([
      "/reports/invoice-details?start=2026-01-01&end=2026-12-31&currency=USD",
      "/reports/invoice-details?start=2025-01-01&end=2025-12-31&currency=USD",
      null,
      null,
    ]);
  });

  it("shows COGS subcategories, and a lone Cost of Goods Sold parent's children", () => {
    const { db } = books();
    const cogs = any(
      createTypedResource(db, "expenseCategories", {
        category: "Cost of Goods Sold",
        isCogs: true,
      }),
    );
    const parts = any(
      createTypedResource(db, "expenseCategories", {
        category: "Parts",
        isCogs: true,
        parentSourceId: cogs.sourceId,
      }),
    );
    createTypedResource(db, "expenses", {
      categorySourceId: parts.sourceId,
      date: "2026-06-01",
      amount: 15,
      vendor: "Vendor",
    });
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "total" });
    const i = pl.rows.findIndex((r) => r.label === "Cost of Goods Sold");
    expect(pl.rows.slice(i + 1, i + 5).map((r) => [r.label, r.cells])).toEqual([
      ["Cost of Goods Sold", [15]],
      ["Cost of Goods Sold › Parts", [15]],
      ["Freight", [20]],
      ["Materials", [60]],
    ]);
    // Only that parent: its subcategories alone.
    const alone = runReport(db, "profit-loss", {
      start: "2026-06-01",
      end: "2026-06-30",
      groupBy: "total",
    });
    const j = alone.rows.findIndex((r) => r.label === "Cost of Goods Sold");
    expect(alone.rows[j + 1]).toMatchObject({ label: "Parts", cells: [15], indentLevel: 2 });
    expect(alone.rows[j + 2].label).toBe("Gross Profit");
  });

  it("adds % of Income, and keeps only the change columns asked for", () => {
    const { db } = books();
    const pl = runReport(db, "profit-loss", { ...YEAR, groupBy: "total", percentOfIncome: "show" });
    expect(pl.columns.at(-1)).toMatchObject({ key: "percentOfIncome", label: "% of Income" });
    expect(row(pl, "Total Income")?.cells).toEqual([600, "100%"]);
    expect(row(pl, "Total Expenses")?.cells).toEqual([100, "16.7%"]);
    expect(row(pl, "Gross Margin")?.cells).toEqual(["86.7%", ""]);

    const compared = runReport(db, "profit-loss", {
      ...YEAR,
      compare: "previous-year",
      changes: "percent",
      percentOfIncome: "show",
    });
    expect(keys(compared)).toEqual([
      "label",
      "current",
      "previous",
      "changePercent",
      "percentOfIncome",
    ]);
    // 600 this year, 50 last year: +1,100%; 600 of 600 income.
    expect(row(compared, "Total Income")?.cells).toEqual([600, 50, "+1100%", "100%"]);
    const none = runReport(db, "profit-loss", {
      ...YEAR,
      compare: "previous-year",
      changes: "none",
    });
    expect(keys(none)).toEqual(["label", "current", "previous"]);
  });
});

describe("Revenue by Client (#964)", () => {
  it("compares totals with the previous year", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", { ...YEAR, compare: "previous-year" });
    expect(keys(r)).toEqual(["label", "current", "previous", "change", "changePercent"]);
    expect(r.columns[0].label).toBe("Client");
    expect(row(r, "Globex")?.cells).toEqual([200, 50, 150, "+300%"]);
    expect(r.summaryCards?.find((c) => c.label === "Total Revenue Change")?.value).toBe(550);
  });

  it("filters to the chosen clients, within what the member may see", () => {
    const { db, acme, globex } = books();
    const r = runReport(db, "revenue-by-client", { ...YEAR, clients: acme.sourceId });
    expect(r.rows.map((x) => x.label)).toEqual(["Acme Inc.", "Total Revenue (USD)"]);
    expect(row(r, "Total Revenue (USD)")?.cells.at(-1)).toBe(400);
    // A member who can't see Acme can't filter to it.
    const hidden = runReport(
      db,
      "revenue-by-client",
      { ...YEAR, clients: `${acme.sourceId},${globex.sourceId}` },
      { allowClient: (id) => id === globex.sourceId },
    );
    expect(hidden.rows.map((x) => x.label)).toEqual(["Globex", "Total Revenue (USD)"]);
  });

  it("shows Total Outstanding on the period's invoices", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", {
      ...YEAR,
      revenueType: "outstanding",
      groupBy: "total",
    });
    // Acme: 60 left on the first invoice + 300; Globex: 200.
    expect(row(r, "Acme Inc.")?.cells).toEqual([360]);
    expect(row(r, "Globex")?.cells).toEqual([200]);
    expect(row(r, "Total Outstanding (USD)")?.cells).toEqual([560]);
    expect(r.subtitle).toBe("Total Outstanding (USD)");
  });

  it("links each client and shows its primary contact", () => {
    const { db, acme, globex } = books();
    const r = runReport(db, "revenue-by-client", YEAR);
    expect(row(r, "Acme Inc.")).toMatchObject({
      href: `/clients/${acme.sourceId}`,
      sublabel: "Jane Doe",
      clickable: true,
    });
    expect(row(r, "Globex")).toMatchObject({
      href: `/clients/${globex.sourceId}`,
      sublabel: "billing@example.com",
    });
  });

  it("keeps two clients with the same name apart when comparing", () => {
    const { db, globex } = books();
    const twin = any(createTypedResource(db, "clients", { organization: "Globex" }));
    createTypedResource(db, "invoices", {
      clientSourceId: twin.sourceId,
      status: "sent",
      createDate: "2026-03-01",
      lines: [{ name: "Work", qty: 1, unitCost: 70 }],
    });
    const r = runReport(db, "revenue-by-client", { ...YEAR, compare: "previous-year" });
    const globexes = r.rows.filter((x) => x.label === "Globex");
    expect(globexes.map((x) => [x.cells[0], x.cells[1], x.href])).toEqual([
      [200, 50, `/clients/${globex.sourceId}`],
      [70, 0, `/clients/${twin.sourceId}`],
    ]);
  });

  it("drops the empty-period notice when the other period has clients", () => {
    const { db } = books();
    for (const extra of [{}, { revenueType: "outstanding" }]) {
      const r = runReport(db, "revenue-by-client", {
        start: "2027-01-01",
        end: "2027-12-31",
        currency: "USD",
        compare: "previous-year",
        ...extra,
      });
      expect(r.rows.some((x) => x.pinned)).toBe(false);
      expect(r.rows.map((x) => x.label)).toContain("Acme Inc.");
    }
  });

  it("leaves invoices that are drafts by any status out of Total Outstanding", () => {
    const { db, acme } = books();
    const draft = any(
      createTypedResource(db, "invoices", {
        clientSourceId: acme.sourceId,
        status: "sent",
        createDate: "2026-07-01",
        lines: [{ name: "Work", qty: 1, unitCost: 120 }],
      }),
    );
    db.update(schema.invoices)
      .set({ v3Status: "draft" })
      .where(eq(schema.invoices.sourceId, draft.sourceId))
      .run();
    const r = runReport(db, "revenue-by-client", {
      ...YEAR,
      revenueType: "outstanding",
      groupBy: "total",
    });
    expect(row(r, "Acme Inc.")?.cells).toEqual([360]);
  });

  it("adds % of Income as each client's share", () => {
    const { db } = books();
    const r = runReport(db, "revenue-by-client", {
      ...YEAR,
      groupBy: "total",
      percentOfIncome: "show",
    });
    expect(row(r, "Acme Inc.")?.cells).toEqual([400, "66.7%"]);
    expect(row(r, "Total Revenue (USD)")?.cells).toEqual([600, "100%"]);
  });
});

describe("report-breakdown helpers", () => {
  it("percentOf rounds to a tenth and has no share of nothing", () => {
    expect(percentOf(1, 3)).toBe("33.3%");
    expect(percentOf(-50, 200)).toBe("-25%");
    expect(percentOf(5, 0)).toBe("—");
  });

  it("pickChangeColumns drops cells with their columns", () => {
    const columns = [
      { key: "label", label: "" },
      { key: "current", label: "A" },
      { key: "previous", label: "B" },
      { key: "change", label: "Change" },
      { key: "changePercent", label: "% Change" },
    ];
    const rows = [{ label: "x", cells: [3, 1, 2, "+200%"] }];
    expect(pickChangeColumns(columns, rows, "amount").rows[0].cells).toEqual([3, 1, 2]);
    expect(pickChangeColumns(columns, rows, undefined).rows[0].cells).toHaveLength(4);
  });
});
