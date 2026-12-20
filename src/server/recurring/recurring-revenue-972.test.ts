// #972: Recurring Revenue counts revenue without sales tax (as FreshBooks does), includes active
// retainers, projects months after today, and keeps a stopped template's status out of Next Issue.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { rangePreset } from "../../shared/report-presets";

let t: ReturnType<typeof createTestApp>;
let client = "";
beforeEach(async () => {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      currencyCode: "USD",
    })
  ).json.data.sourceId;
});
afterEach(() => t.close());

const today = () => new Date().toISOString().slice(0, 10);
async function template(body: Record<string, unknown>) {
  const res = await t.request("POST", "/api/resources/recurringProfiles", {
    clientSourceId: client,
    frequency: "m",
    currencyCode: "USD",
    nextDate: "2099-01-01",
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as { sourceId: string; amount: string };
}
const report = (type = "recurring-revenue", start = today(), end = today()) =>
  runReport(t.db, type, { start, end, currency: "USD" });
const total = (r: ReturnType<typeof report>) => r.rows.find((x) => x.kind === "total")!;
/** A row's cell in the column with this key (cells start after the label column). */
const cell = (r: ReturnType<typeof report>, row: { cells: unknown[] }, key: string) =>
  row.cells[r.columns.findIndex((c) => c.key === key) - 1];

it("leaves sales tax out of Monthly and Annualized", async () => {
  await t.request("POST", "/api/resources/taxes", { name: "Sales Tax", amount: "10" });
  const tpl = await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100, taxName1: "Sales Tax", taxPercent1: 10 }],
  });
  expect(Number(tpl.amount)).toBe(110);
  for (const type of ["recurring-revenue", "recurring-revenue-details"]) {
    const r = report(type);
    expect(cell(r, total(r), "mrr"), type).toBe(100);
    expect(cell(r, total(r), "arr"), type).toBe(1200);
  }
  // Details shows the invoice amount before tax too.
  const line = report("recurring-revenue-details").rows.find((x) => x.kind === "line")!;
  expect(line.cells[3]).toBe(100);
});

it("takes a template's discount off, as the invoices it makes do", async () => {
  await template({ lines: [{ name: "Hosting", qty: 2, unitCost: 50 }], discountValue: 10 });
  const r = report();
  expect(cell(r, total(r), "mrr")).toBe(90);
});

it("projects months after today from the templates running now", async () => {
  await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  const y = Number(today().slice(0, 4)) + 1;
  const r = report("recurring-revenue", `${y}-01-01`, `${y}-12-31`);
  expect(r.mrrByMonth).toHaveLength(12);
  expect(r.mrrByMonth?.every((m) => m.mrr === 100)).toBe(true);
  expect(total(r).cells.slice(-12)).toEqual(Array(12).fill(100));
});

it("counts active retainers, and leaves out paused ones", async () => {
  const add = (status: string) =>
    t.request("POST", "/api/resources/retainers", {
      clientSourceId: client,
      title: "Monthly Retainer",
      amount: "500",
      frequency: "monthly",
      currencyCode: "USD",
      startDate: "2025-01-01",
      status,
    });
  expect((await add("active")).status).toBe(201);
  expect((await add("paused")).status).toBe(201);
  for (const type of ["recurring-revenue", "recurring-revenue-details"]) {
    const r = report(type);
    expect(cell(r, total(r), "mrr"), type).toBe(500);
    expect(cell(r, total(r), "arr"), type).toBe(6000);
  }
  const details = report("recurring-revenue-details");
  expect(details.rows.some((x) => x.cells[0] === "Monthly Retainer")).toBe(true);
});

it("shows a stopped template's status in Status, not Next Issue", async () => {
  const tpl = await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  const y = Number(today().slice(0, 4)) - 1;
  // Running last year, paused now.
  t.sqlite
    .prepare("UPDATE recurring_profiles SET create_date = ? WHERE source_id = ?")
    .run(`${y}-01-15`, tpl.sourceId);
  t.sqlite
    .prepare("UPDATE recurring_profile_events SET event_date = ? WHERE profile_source_id = ?")
    .run(`${y}-01-15`, tpl.sourceId);
  await t.request("PUT", `/api/resources/recurringProfiles/${tpl.sourceId}`, { status: "paused" });
  const r = report("recurring-revenue-details", `${y}-01-01`, today());
  const next = r.columns.findIndex((c) => c.key === "next") - 1;
  const status = r.columns.findIndex((c) => c.key === "status") - 1;
  expect(status).toBeGreaterThan(0);
  const line = r.rows.find((x) => x.kind === "line")!;
  expect(line.cells[next]).toBe("—");
  expect(String(line.cells[status]).toLowerCase()).toBe("paused");
  // Monthly and Annualized stay where the dashboard reads them.
  expect(r.columns[5].key).toBe("mrr");
  expect(r.columns[6].key).toBe("arr");
});

// ---------------------------------------------------------------------------
// Filters and the forward-looking schedule (#972, second part)
// ---------------------------------------------------------------------------

/** The first of the month `offset` months from today. */
function monthStart(offset: number) {
  const d = new Date(today());
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
  return first.toISOString().slice(0, 10);
}
const next12 = () => rangePreset("next12Months", today())!;

it("limits both reports to the clients chosen, within the member's Client Access", async () => {
  const other = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex Ltd.",
      currencyCode: "USD",
    })
  ).json.data.sourceId as string;
  await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  await template({ clientSourceId: other, lines: [{ name: "Support", qty: 1, unitCost: 40 }] });
  for (const type of ["recurring-revenue", "recurring-revenue-details"]) {
    const all = report(type);
    expect(cell(all, total(all), "mrr"), type).toBe(140);
    const one = runReport(t.db, type, {
      start: today(),
      end: today(),
      currency: "USD",
      clients: other,
    });
    expect(cell(one, total(one), "mrr"), type).toBe(40);
    expect(one.rows.filter((x) => x.kind === "line").map((x) => x.label)).toEqual(["Globex Ltd."]);
  }
  // A member who only sees Acme can't add Globex to the filter: it's dropped, not shown.
  const acmeOnly = (id: string | null) => id === client;
  const scoped = runReport(
    t.db,
    "recurring-revenue",
    { start: today(), end: today(), currency: "USD", clients: `${client},${other}` },
    { allowClient: acmeOnly },
  );
  expect(cell(scoped, total(scoped), "mrr")).toBe(100);
  const none = runReport(
    t.db,
    "recurring-revenue",
    { start: today(), end: today(), currency: "USD", clients: other },
    { allowClient: acmeOnly },
  );
  expect(cell(none, total(none), "mrr")).toBe(0);
});

it("drops Annual's empty columns and links each client", async () => {
  await template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
  const r = report();
  expect(r.columns.map((c) => c.key)).toEqual(["client", "profile", "mrr", "arr"]);
  const line = r.rows.find((x) => x.kind === "line")!;
  expect(line.href).toBe(`/clients/${client}`);
  expect(total(r).pinned).toBe(true);
  // Details links each row to its template.
  const d = report("recurring-revenue-details");
  const tplRow = d.rows.find((x) => x.kind === "line")!;
  expect(tplRow.href).toMatch(/^\/recurring-templates\/.+\/edit$/);
});

it("stops projecting a template once its remaining invoices run out", async () => {
  // Three invoices left, the first on the 1st of next month: next month and the two after it.
  await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
    nextDate: monthStart(1),
    totalOccurrences: 3,
  });
  const { start, end } = next12();
  const annual = report("recurring-revenue", start, end);
  expect(annual.mrrByMonth?.map((m) => m.mrr)).toEqual([100, 100, 100, 100, ...Array(8).fill(0)]);
  expect(annual.footnotes?.some((f) => f.includes("stop after a number of invoices"))).toBe(true);

  // Details looks ahead: each month is what's scheduled to be invoiced in it.
  const details = report("recurring-revenue-details", start, end);
  const due = details.columns.filter((c) => c.key.startsWith("due-"));
  expect(due).toHaveLength(12);
  expect(due[1].key).toBe(`due-${monthStart(1).slice(0, 7)}`);
  const line = details.rows.find((x) => x.kind === "line")!;
  expect(due.map((c) => cell(details, line, c.key))).toEqual([
    0,
    100,
    100,
    100,
    ...Array(8).fill(0),
  ]);
  expect(String(cell(details, line, "status"))).toMatch(/\(3 left\)$/);
  expect(due.map((c) => cell(details, total(details), c.key))).toEqual([
    0,
    100,
    100,
    100,
    ...Array(8).fill(0),
  ]);
});

it("schedules every issue date in a month, before sales tax", async () => {
  await t.request("POST", "/api/resources/taxes", { name: "Sales Tax", amount: "10" });
  await template({
    lines: [{ name: "Cleaning", qty: 1, unitCost: 50, taxName1: "Sales Tax", taxPercent1: 10 }],
    frequency: "w",
    nextDate: monthStart(1),
  });
  const next = monthStart(1);
  const end = rangePreset("thisMonth", next)!.end;
  const d = report("recurring-revenue-details", next, end);
  const line = d.rows.find((x) => x.kind === "line")!;
  // Weekly from the 1st: the 1st, 8th, 15th, 22nd and 29th when the month is long enough.
  const issues = [1, 8, 15, 22, 29].filter((day) => day <= Number(end.slice(8, 10))).length;
  expect(cell(d, line, `due-${next.slice(0, 7)}`)).toBe(50 * issues);
});

// Review follow-ups on #995.

it("projects nothing past the next date when a template has no invoices left", async () => {
  const tpl = await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
    nextDate: monthStart(1),
    totalOccurrences: 3,
  });
  // Three made of three, yet still active with a next date (the total lowered on an edit).
  t.sqlite
    .prepare("UPDATE recurring_profiles SET occurrences = 4 WHERE source_id = ?")
    .run(tpl.sourceId);
  const { start, end } = next12();
  const annual = report("recurring-revenue", start, end);
  expect(annual.mrrByMonth?.map((m) => m.mrr)).toEqual([100, ...Array(11).fill(0)]);
  const details = report("recurring-revenue-details", start, end);
  const line = details.rows.find((x) => x.kind === "line")!;
  expect(String(cell(details, line, "status"))).not.toMatch(/left/);
  const due = details.columns.filter((c) => c.key.startsWith("due-"));
  expect(due.map((c) => cell(details, line, c.key))).toEqual(Array(12).fill(0));
});

it("stops projecting a retainer once its Number of invoices runs out", async () => {
  const res = await t.request("POST", "/api/resources/retainers", {
    clientSourceId: client,
    title: "Two-month Retainer",
    amount: "500",
    frequency: "monthly",
    currencyCode: "USD",
    startDate: monthStart(1),
    nextIssueDate: monthStart(1),
    numberOfInvoices: 2,
    status: "active",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const { start, end } = next12();
  const annual = report("recurring-revenue", start, end);
  // It starts next month, and its second (last) invoice covers the month after.
  expect(annual.mrrByMonth?.map((m) => m.mrr)).toEqual([0, 500, 500, ...Array(9).fill(0)]);
  const details = report("recurring-revenue-details", start, end);
  const line = details.rows.find((x) => x.cells[0] === "Two-month Retainer")!;
  const due = details.columns.filter((c) => c.key.startsWith("due-"));
  expect(due.map((c) => cell(details, line, c.key))).toEqual([0, 500, 500, ...Array(9).fill(0)]);
  expect(String(cell(details, line, "status"))).toMatch(/\(2 left\)$/);
});
