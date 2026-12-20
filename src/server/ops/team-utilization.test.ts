/**
 * Team Utilization (#974), as FreshBooks' report
 * (https://support.freshbooks.com/hc/en-us/articles/13571171728653): the Team Member filter, the
 * Utilization Rate (billable hours / capacity, two decimals), each member's time by client and
 * project, and the same member lookup as Time Entry Details. Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { runReport } from "../repositories/reports";
import type { Report } from "../repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { eq } from "drizzle-orm";
import { users } from "../../db/schema";
import { reportCsvRows, sortReportRows } from "../../shared/report-export";
import { generateReportPdfBuffer, pdfWithFonts } from "../services/pdf-service";
import { readablePdf } from "../pdf-test-text";

let t: ReturnType<typeof createTestApp>;
let ownerCookie = "";
let samId = "";
let alexId = "";
let clientId = "";
let projectId = "";

const call = (method: string, path: string, body?: unknown) => {
  t.setCookie(ownerCookie);
  return t.request(method, path, body);
};

async function invite(firstName: string, email: string): Promise<string> {
  const res = await call("POST", "/api/team-members", {
    firstName,
    lastName: "Example",
    email,
    role: "employee",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data.userSourceId;
}

async function logTime(body: Record<string, unknown>) {
  const res = await call("POST", "/api/resources/timeEntries", {
    isLogged: true,
    startedAt: "2026-11-10T12:00:00",
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
}

// Four weeks: Monday 2026-11-02 to Sunday 2026-11-29.
const RANGE = { start: "2026-11-02", end: "2026-11-29" };
const col = (r: Report, key: string) => r.columns.findIndex((c) => c.key === key) - 1;
const row = (r: Report, label: string) => r.rows.find((x) => x.label === label)!;

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  clientId = (await call("POST", "/api/resources/clients", { organization: "Acme Inc." })).json.data
    .sourceId;
  projectId = (
    await call("POST", "/api/resources/projects", { title: "Website", clientSourceId: clientId })
  ).json.data.sourceId;
  samId = await invite("Sam", "sam@example.com");
  alexId = await invite("Alex", "alex@example.com");
  for (const id of [samId, alexId]) {
    const res = await call("PUT", `/api/team-members/${id}`, { capacityHours: 10 });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  }
  // Sam: 8h billable on the Website project, 2h internal non-billable.
  await logTime({
    identitySourceId: samId,
    duration: 8 * 3600,
    billable: true,
    projectSourceId: projectId,
    clientSourceId: clientId,
  });
  await logTime({ identitySourceId: samId, duration: 2 * 3600, billable: false });
  // Alex: 40h of non-billable work, and a timer still running.
  await logTime({ identitySourceId: alexId, duration: 40 * 3600, billable: false });
  await logTime({
    identitySourceId: alexId,
    duration: 3600,
    billable: true,
    isLogged: false,
    activeTimer: true,
  });
  // A running timer saved as logged is still running (#993 review).
  await logTime({
    identitySourceId: alexId,
    duration: 3600,
    billable: true,
    isLogged: true,
    activeTimer: true,
  });
});

afterAll(() => t?.close());

describe("Team Utilization (#974)", () => {
  it("shows the Utilization Rate as billable hours over capacity, to two decimals", () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    const rate = col(r, "utilizationRate");
    expect(r.columns[rate + 1].label).toBe("Utilization Rate");
    // Sam: 8 billable of 40 capacity (10h × 4 weeks).
    expect(row(r, "Sam Example").cells[rate]).toBe("20.00%");
    expect(row(r, "Sam Example").cells[col(r, "capacity")]).toBe(40);
    // Alex: 40h logged, none billable: 0.00%, while Logged / Capacity is 100%.
    expect(row(r, "Alex Example").cells[rate]).toBe("0.00%");
    expect(row(r, "Alex Example").cells[col(r, "capacityUse")]).toBe("100%");
    // Totals: 8 billable of 80.
    expect(row(r, "Total").cells[rate]).toBe("10.00%");
  });

  it("leaves a running timer out", () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    expect(row(r, "Alex Example").cells[col(r, "total")]).toBe(40);
    expect(row(r, "Alex Example").cells[col(r, "billable")]).toBe(0);
  });

  it("limits the report to one team member, and lists the members to choose from", () => {
    const r = runReport(t.db, "team-utilization", { ...RANGE, teamMember: samId });
    expect(r.teamMember).toBe(samId);
    expect(r.teamMembers?.map((m) => m.value)).toEqual(expect.arrayContaining([samId, alexId]));
    const members = r.rows.filter((x) => x.kind === "line" && !x.indentLevel).map((x) => x.label);
    expect(members).toEqual(["Sam Example"]);
    expect(row(r, "Total").cells[col(r, "total")]).toBe(10);
    expect(r.subtitle).toContain("Sam Example");
  });

  it("breaks each member's time down by client and project", () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    const at = r.rows.findIndex((x) => x.label === "Sam Example: by Client and Project");
    expect(r.rows[at].kind).toBe("section");
    const [client, project, internal, none] = r.rows.slice(at + 1, at + 5);
    expect(client).toMatchObject({
      label: "Acme Inc.",
      indentLevel: 1,
      href: `/clients/${clientId}`,
    });
    expect(client.cells[col(r, "total")]).toBe(8);
    expect(project).toMatchObject({
      label: "Acme Inc. / Website",
      indentLevel: 2,
      href: `/projects/${projectId}`,
    });
    expect(internal).toMatchObject({ label: "Internal", indentLevel: 1 });
    expect(internal.cells[col(r, "nonbillable")]).toBe(2);
    expect(none).toMatchObject({ label: "Internal / No project", indentLevel: 2 });
    // A CSV row still says whose project it is (#993 review).
    const csv = reportCsvRows(r).map((x) => x["Team Member"]);
    expect(csv).toContain("Acme Inc. / Website");
  });

  it("names a deleted member as Time Entry Details does", async () => {
    const del = await call("DELETE", `/api/team-members/${alexId}`);
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    // They left on 2026-11-16: capacity counts only their two weeks (#993 review).
    const u = t.db.select().from(users).where(eq(users.sourceId, alexId)).get()!;
    t.db
      .update(users)
      .set({ rawJson: { ...(u.rawJson as object), deletedAt: "2026-11-15T12:00:00.000Z" } })
      .where(eq(users.sourceId, alexId))
      .run();
    const r = runReport(t.db, "team-utilization", RANGE);
    expect(row(r, "Alex Example (deleted)").cells[col(r, "total")]).toBe(40);
    expect(row(r, "Alex Example (deleted)").cells[col(r, "capacity")]).toBe(20);
    const details = runReport(t.db, "time-entry-details", { ...RANGE, currency: "USD" });
    expect(details.rows.some((x) => x.cells[0] === "Alex Example (deleted)")).toBe(true);
  });

  it("shows a member who sees only their own time just their own", () => {
    const own = { ownerIds: new Set([samId]), managedProjectIds: new Set<string>() };
    const r = runReport(t.db, "team-utilization", RANGE, { ownTime: own });
    const members = r.rows.filter((x) => x.kind === "line" && !x.indentLevel).map((x) => x.label);
    expect(members).toEqual(["Sam Example"]);
    expect(r.teamMembers?.map((m) => m.value)).toEqual([samId]);
  });

  it("shows a project manager their team's hours on their projects, but no one else's capacity", () => {
    // A manager of the Website project, who sees only their own time otherwise (#993 review).
    const own = { ownerIds: new Set(["someone-else"]), managedProjectIds: new Set([projectId]) };
    const r = runReport(t.db, "team-utilization", RANGE, { ownTime: own });
    const sam = row(r, "Sam Example");
    expect(sam.cells[col(r, "total")]).toBe(8);
    expect(sam.cells[col(r, "capacity")]).toBe("");
    expect(sam.cells[col(r, "utilizationRate")]).toBe("—");
    expect(row(r, "Total").cells[col(r, "capacity")]).toBe("");
    // Filtering to Sam names Sam, not "Former team member".
    const one = runReport(
      t.db,
      "team-utilization",
      { ...RANGE, teamMember: samId },
      { ownTime: own },
    );
    expect(one.subtitle).toContain("Sam Example");
    expect(one.subtitle).not.toContain("Former team member");
  });

  it("measures an open-ended range from the first time logged to today, not from 1900", () => {
    const r = runReport(t.db, "team-utilization", { start: "1900-01-01", end: "9999-12-31" });
    const cap = Number(row(r, "Sam Example").cells[col(r, "capacity")]);
    // 10h a week from 2026-11-10 to today: a few hundred hours at most, never millions.
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(10 * 52 * 5);
  });

  it("sorts rows with no Utilization Rate last, either way", () => {
    const rows = ["—", "0.00%", "20.00%"].map((v) => ({
      label: v,
      cells: [v],
      kind: "line" as const,
    }));
    expect(sortReportRows(rows, 1, "asc").map((x) => x.label)).toEqual(["0.00%", "20.00%", "—"]);
    expect(sortReportRows(rows, 1, "desc").map((x) => x.label)).toEqual(["20.00%", "0.00%", "—"]);
  });

  it("prints hours with an h, and the whole Utilization Rate header, in the emailed PDF", async () => {
    const r = runReport(t.db, "team-utilization", RANGE);
    const pdf = await pdfWithFonts(() => generateReportPdfBuffer(t.db, r));
    const text = readablePdf(new Uint8Array(pdf!));
    expect(text).toContain("Utilization Rate");
    expect(text).not.toContain("Utilization R…");
    expect(text).toContain("8.00h");
    expect(text).toContain("40.00h");
  });
});
