/**
 * Expense Report (#965): FreshBooks' Group By (Category, Merchant, Source, Client, Project), Limit
 * To (Internal, clients, a project), the Detail view with Tax 1 and Tax 2, links to the expense
 * list, and the Reconcile expense refunds that Profit and Loss counts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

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

// Two months, so the summary has monthly columns: Mar, Apr, Total.
const range = { start: "2026-03-01", end: "2026-04-30", currency: "USD" };

async function books() {
  const supplies = await add("expenseCategories", { category: "Example Supplies" });
  const travel = await add("expenseCategories", { category: "Example Travel" });
  const acme = await add("clients", { organization: "Acme Inc.", currencyCode: "USD" });
  const site = await add("projects", { title: "Website", clientSourceId: acme.sourceId });
  const paper = await add("expenses", {
    vendor: "Example Paper Co.",
    currencyCode: "USD",
    date: "2026-03-05",
    amount: 105,
    notes: "Printer paper",
    categorySourceId: supplies.sourceId,
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: "5.00",
    taxInclusive: true,
  });
  const flight = await add("expenses", {
    vendor: "Example Air",
    currencyCode: "USD",
    date: "2026-04-10",
    amount: 300,
    categorySourceId: travel.sourceId,
    clientSourceId: acme.sourceId,
    projectSourceId: site.sourceId,
  });
  const pens = await add("expenses", {
    vendor: "Example Paper Co.",
    currencyCode: "USD",
    date: "2026-04-12",
    amount: 20,
    categorySourceId: supplies.sourceId,
    clientSourceId: acme.sourceId,
  });
  return { supplies, travel, acme, site, paper, flight, pens };
}

/** A deposit marked "Expense refund" in Reconcile, in the given category. */
function refund(categorySourceId: string, amount: string, date: string) {
  app.sqlite
    .prepare(
      "INSERT INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{}')",
    )
    .run();
  app.sqlite
    .prepare(
      `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, amount, currency_code, description, merchant, status, raw_json)
       VALUES ('tx-1', 'bank-1', ?, ?, 'USD', 'Refund', 'Example Paper Co.', 'matched', '{}')`,
    )
    .run(date, `-${amount}`);
  app.sqlite
    .prepare(
      "INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, match_source_id, created_at) VALUES ('tx-1', 'expense_refund', ?, ?)",
    )
    .run(categorySourceId, date);
}

const row = (r: ReturnType<typeof runReport>, label: string) =>
  r.rows.find((x) => x.label === label);
const lines = (r: ReturnType<typeof runReport>) =>
  r.rows.filter((x) => x.kind === "line").map((x) => [x.label, ...x.cells]);

describe("Expense Report (#965)", () => {
  it("groups by category by default, with links to the expense list per month", async () => {
    await books();
    const r = runReport(app.db, "expense-report", range);
    expect(r.columns.map((c) => c.label)).toEqual(["Expense Category", "Mar", "Apr", "Total"]);
    expect(lines(r)).toEqual([
      ["Example Travel", 0, 300, 300],
      ["Example Supplies", 105, 20, 125],
    ]);
    const supplies = row(r, "Example Supplies")!;
    const q = (from: string, to: string) =>
      `/expenses?category=Example+Supplies&from=${from}&to=${to}&currency=USD&archived=include&exact=1`;
    expect(supplies.href).toBe(q("2026-03-01", "2026-04-30"));
    expect(supplies.cellHrefs).toEqual([
      q("2026-03-01", "2026-03-31"),
      q("2026-04-01", "2026-04-30"),
      q("2026-03-01", "2026-04-30"),
    ]);
    expect(row(r, "Total Expenses (USD)")?.cells).toEqual([105, 320, 425]);
  });

  it("groups by merchant, source, client or project", async () => {
    await books();
    const by = (groupBy: string) => runReport(app.db, "expense-report", { ...range, groupBy });

    const merchant = by("merchant");
    expect(merchant.columns[0].label).toBe("Merchant");
    expect(lines(merchant)).toEqual([
      ["Example Air", 0, 300, 300],
      ["Example Paper Co.", 105, 20, 125],
    ]);
    expect(row(merchant, "Example Paper Co.")?.href).toContain("merchant=Example+Paper+Co.");

    expect(lines(by("source"))).toEqual([["Manual Entry", 105, 320, 425]]);

    const client = by("client");
    expect(lines(client)).toEqual([
      ["Acme Inc.", 0, 320, 320],
      ["Internal", 105, 0, 105],
    ]);
    expect(row(client, "Internal")?.href).toBeUndefined();

    const project = by("project");
    expect(lines(project)).toEqual([
      ["Website", 0, 300, 300],
      ["No Project", 105, 20, 125],
    ]);
  });

  it("limits to internal expenses, clients' expenses, chosen clients or a project", async () => {
    const { acme, site } = await books();
    const total = (p: Record<string, string>) =>
      row(
        runReport(app.db, "expense-report", { ...range, ...p }),
        "Total Expenses (USD)",
      )?.cells.at(-1);
    expect(total({ limitTo: "internal" })).toBe(105);
    expect(total({ limitTo: "clients" })).toBe(320);
    expect(total({ clients: acme.sourceId })).toBe(320);
    expect(total({ project: site.sourceId })).toBe(300);
    expect(total({ project: site.sourceId, limitTo: "internal" })).toBe(0);
    const r = runReport(app.db, "expense-report", { ...range, project: site.sourceId });
    // The Project choices stay every project with expenses in the period.
    expect(r.filterOptions?.project).toEqual([{ value: site.sourceId, label: "Website" }]);
  });

  it("lists each expense with its taxes in the Detail view", async () => {
    const { paper, pens } = await books();
    const r = runReport(app.db, "expense-report", { ...range, view: "details" });
    expect(r.columns.map((c) => c.label)).toEqual([
      "Expense Category / Merchant",
      "Date",
      "Description",
      "Tax 1",
      "Tax 2",
      "Amount",
    ]);
    const i = r.rows.findIndex((x) => x.label === "Example Supplies");
    expect(r.rows[i].kind).toBe("section");
    expect(r.rows.slice(i + 1, i + 4)).toMatchObject([
      {
        label: "Example Paper Co.",
        cells: ["2026-03-05", "Printer paper", 5, 0, 105],
        href: `/expenses/${paper.sourceId}`,
      },
      {
        label: "Example Paper Co.",
        cells: ["2026-04-12", "", 0, 0, 20],
        href: `/expenses/${pens.sourceId}`,
      },
      { label: "Total Example Supplies", kind: "subtotal", cells: ["", "2 expenses", 5, 0, 125] },
    ]);
    expect(row(r, "Total Expenses (USD)")?.cells).toEqual(["", "", 5, 0, 425]);
  });

  it("counts Reconcile expense refunds, as Profit and Loss does", async () => {
    const { supplies, acme } = await books();
    refund(supplies.sourceId, "25.00", "2026-04-20");
    const r = runReport(app.db, "expense-report", range);
    const i = r.rows.findIndex((x) => x.label === "Expense Refunds");
    expect(r.rows[i].kind).toBe("section");
    expect(r.rows[i + 1]).toMatchObject({ label: "Example Supplies", cells: [0, -25, -25] });
    expect(r.rows[i + 2]).toMatchObject({ label: "Total Expense Refunds", cells: [0, -25, -25] });
    expect(row(r, "Total Expenses (USD)")?.cells).toEqual([105, 295, 400]);
    expect(r.footnotes?.join(" ")).toContain("Expense Refunds");
    // Refunds have no client or project: a report limited to them leaves them out.
    const acmeOnly = runReport(app.db, "expense-report", { ...range, clients: acme.sourceId });
    expect(row(acmeOnly, "Expense Refunds")).toBeUndefined();
  });

  it("only counts the clients a member with Client Access may see", async () => {
    await books();
    const r = runReport(
      app.db,
      "expense-report",
      { ...range, groupBy: "client" },
      { allowClient: (id) => id === null },
    );
    expect(lines(r)).toEqual([["Internal", 105, 0, 105]]);
  });

  it("never names a project outside the member's Client Access (#1010 review)", async () => {
    const { site } = await books();
    const r = runReport(
      app.db,
      "expense-report",
      { ...range, project: site.sourceId, groupBy: "project" },
      { allowClient: (id) => id === null },
    );
    expect(r.filterOptions?.project).toEqual([]);
    expect(JSON.stringify(r)).not.toContain("Website");
  });

  it("links only when the expense list can keep the filters (#1010 review)", async () => {
    const { acme, site } = await books();
    const href = (p: Record<string, string>) =>
      runReport(app.db, "expense-report", { ...range, ...p }).rows.find(
        (x) => x.label === "Example Supplies",
      )?.href;
    expect(href({ clients: acme.sourceId })).toContain(`client=${acme.sourceId}`);
    expect(href({ limitTo: "internal" })).toBeUndefined();
    expect(href({ project: site.sourceId })).toBeUndefined();
    const other = await add("clients", { organization: "Other Co.", currencyCode: "USD" });
    expect(href({ clients: `${acme.sourceId},${other.sourceId}` })).toBeUndefined();
  });

  it("marks a deleted project and doesn't link it (#1010 review)", async () => {
    const { site } = await books();
    await api("DELETE", `resources/projects/${site.sourceId}`);
    const r = runReport(app.db, "expense-report", { ...range, groupBy: "project" });
    const deleted = r.rows.find((x) => x.label === "Website (deleted)");
    expect(deleted?.cells.at(-1)).toBe(300);
    expect(deleted?.href).toBeUndefined();
  });
});

it("rounds an older fractional JPY tax to whole yen in Details (#1010 review)", async () => {
  const e = await add("expenses", {
    vendor: "Example Shop",
    currencyCode: "JPY",
    date: "2026-03-05",
    amount: 1000,
    taxName1: "Tax",
    taxPercent1: "10",
    taxAmount1: "91",
    taxInclusive: true,
  });
  app.sqlite
    .prepare("UPDATE expense_taxes SET tax_amount = '90.91' WHERE expense_source_id = ?")
    .run(e.sourceId);
  const r = runReport(app.db, "expense-report", { ...range, currency: "JPY", view: "details" });
  expect(r.rows.find((x) => x.href === `/expenses/${e.sourceId}`)?.cells[2]).toBe(91);
});

describe("expense list exact matching (#1010 review)", () => {
  it("matches a report row's category and merchant exactly", async () => {
    const { filterExpenseList } = await import("../shared/expense-list");
    const e = (vendor: string, categoryName: string, categoryParent = "") => ({
      sourceId: vendor + categoryName,
      vendor,
      notes: "",
      amount: "1",
      currencyCode: "USD",
      date: "2026-03-01",
      clientSourceId: null,
      clientName: "",
      categoryName,
      categoryParent,
      billable: false,
      hasReceipt: false,
      visibilityState: 0,
    });
    const rows = [e("Example", "Travel"), e("Example Air", "Flights", "Travel")];
    const ids = (f: Record<string, string>) => filterExpenseList(rows, f).map((r) => r.vendor);
    expect(ids({ category: "Travel" })).toEqual(["Example", "Example Air"]);
    expect(ids({ category: "Travel", exact: "1" })).toEqual(["Example"]);
    expect(ids({ merchant: "Example" })).toEqual(["Example", "Example Air"]);
    expect(ids({ merchant: "example", exact: "1" })).toEqual(["Example"]);
  });
});
