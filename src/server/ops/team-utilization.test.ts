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
      label: "Website",
      indentLevel: 2,
      href: `/projects/${projectId}`,
    });
    expect(internal).toMatchObject({ label: "Internal", indentLevel: 1 });
    expect(internal.cells[col(r, "nonbillable")]).toBe(2);
    expect(none).toMatchObject({ label: "No project", indentLevel: 2 });
  });

  it("names a deleted member as Time Entry Details does", async () => {
    const del = await call("DELETE", `/api/team-members/${alexId}`);
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    const r = runReport(t.db, "team-utilization", RANGE);
    expect(row(r, "Alex Example (deleted)").cells[col(r, "total")]).toBe(40);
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
});
