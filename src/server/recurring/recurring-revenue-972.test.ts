// #972: Recurring Revenue counts revenue without sales tax (as FreshBooks does), includes active
// retainers, projects months after today, and keeps a stopped template's status out of Next Issue.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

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

it("leaves sales tax out of Monthly and Annualized", async () => {
  await t.request("POST", "/api/resources/taxes", { name: "Sales Tax", amount: "10" });
  const tpl = await template({
    lines: [{ name: "Hosting", qty: 1, unitCost: 100, taxName1: "Sales Tax", taxPercent1: 10 }],
  });
  expect(Number(tpl.amount)).toBe(110);
  for (const type of ["recurring-revenue", "recurring-revenue-details"]) {
    const r = report(type);
    expect(total(r).cells[4], type).toBe(100);
    expect(total(r).cells[5], type).toBe(1200);
  }
  // Details shows the invoice amount before tax too.
  const line = report("recurring-revenue-details").rows.find((x) => x.kind === "line")!;
  expect(line.cells[3]).toBe(100);
});

it("takes a template's discount off, as the invoices it makes do", async () => {
  await template({ lines: [{ name: "Hosting", qty: 2, unitCost: 50 }], discountValue: 10 });
  expect(total(report()).cells[4]).toBe(90);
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
    expect(total(report(type)).cells[4], type).toBe(500);
    expect(total(report(type)).cells[5], type).toBe(6000);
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
