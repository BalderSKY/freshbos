// #962: sortable report headers, the report CSV and its file name.
import { describe, expect, it } from "vite-plus/test";
import { reportCsvRows, reportCsvText, reportFileName, sortReportRows } from "./report-export";
import type { ReportTableRow } from "./report-export";

const line = (label: string, ...cells: Array<string | number>): ReportTableRow => ({
  label,
  cells,
  kind: "line",
});

describe("sortReportRows", () => {
  it("sorts a flat table by a number column, both ways, totals staying last", () => {
    const rows = [
      line("Acme Inc.", 50),
      line("Globex", 300),
      line("Initech", 7),
      { label: "Total (USD)", cells: [357], kind: "total" as const },
    ];
    expect(sortReportRows(rows, 1, "desc").map((r) => r.label)).toEqual([
      "Globex",
      "Acme Inc.",
      "Initech",
      "Total (USD)",
    ]);
    expect(sortReportRows(rows, 1, "asc").map((r) => r.label)).toEqual([
      "Initech",
      "Acme Inc.",
      "Globex",
      "Total (USD)",
    ]);
  });

  it("sorts text naturally, and by the label column", () => {
    const rows = [line("Invoice 10", "b"), line("Invoice 9", "a"), line("invoice 2", "c")];
    expect(sortReportRows(rows, 0, "asc").map((r) => r.label)).toEqual([
      "invoice 2",
      "Invoice 9",
      "Invoice 10",
    ]);
    expect(sortReportRows(rows, 1, "desc").map((r) => r.cells[0])).toEqual(["c", "b", "a"]);
  });

  it("reads numbers written as text and puts empty cells last", () => {
    const rows = [line("A", "45%"), line("B", ""), line("C", "1,200.5"), line("D", "-3")];
    expect(sortReportRows(rows, 1, "asc").map((r) => r.label)).toEqual(["D", "A", "C", "B"]);
    expect(sortReportRows(rows, 1, "desc").map((r) => r.label)).toEqual(["C", "A", "D", "B"]);
  });

  it("sorts within each group and keeps sub-rows under their row", () => {
    const rows: ReportTableRow[] = [
      { label: "Income", cells: [""], kind: "section" },
      line("Sales", 10),
      { label: "Consulting", cells: [30], kind: "line", indentLevel: 1 },
      { label: "Sub A", cells: [1], kind: "line", indentLevel: 2 },
      { label: "Sub B", cells: [29], kind: "line", indentLevel: 2 },
      { label: "Total Income", cells: [40], kind: "subtotal" },
      { label: "Expenses", cells: [""], kind: "section" },
      line("Rent", 5),
      line("Travel", 8),
      { label: "Total Expenses", cells: [13], kind: "subtotal" },
    ];
    expect(sortReportRows(rows, 1, "desc").map((r) => r.label)).toEqual([
      "Income",
      "Sales",
      "Consulting",
      "Sub B",
      "Sub A",
      "Total Income",
      "Expenses",
      "Travel",
      "Rent",
      "Total Expenses",
    ]);
  });

  it("keeps ties in their order", () => {
    const rows = [line("B", 1), line("A", 1), line("C", 1)];
    expect(sortReportRows(rows, 1, "desc").map((r) => r.label)).toEqual(["B", "A", "C"]);
  });
});

describe("report CSV", () => {
  const report = {
    columns: [
      { key: "client", label: "Client" },
      { key: "total", label: "Total", num: true },
    ],
    rows: [
      { label: "Acme Inc.", cells: [""], kind: "section" as const },
      line("Invoice 0001", 100),
      line("=HYPERLINK()", 5),
      { label: "Total", cells: [105], kind: "total" as const },
    ],
  };

  it("carries each section into a Group column", () => {
    expect(reportCsvRows(report)).toEqual([
      { Group: "Acme Inc.", Client: "Invoice 0001", Total: 100 },
      { Group: "Acme Inc.", Client: "=HYPERLINK()", Total: 5 },
      { Group: "Acme Inc.", Client: "Total", Total: 105 },
    ]);
  });

  it("starts with a byte-order mark and never writes a formula", () => {
    const csv = reportCsvText(report);
    expect(csv.startsWith("﻿Group,Client,Total\r\n")).toBe(true);
    expect(csv).toContain("'=HYPERLINK()");
  });
});

describe("reportFileName", () => {
  const period = { start: "2026-10-01", end: "2026-12-31" };

  it("names the company, report and period", () => {
    expect(
      reportFileName({ companyName: "Acme Inc.", title: "Profit and Loss", period }, "csv"),
    ).toBe("Acme Inc. - Profit and Loss for 2026-10-01 to 2026-12-31.csv");
    expect(
      reportFileName({ companyName: "Acme Inc.", title: "Balance Sheet", period }, "pdf", {
        asOf: true,
      }),
    ).toBe("Acme Inc. - Balance Sheet as of 2026-12-31.pdf");
    expect(
      reportFileName(
        { title: "Audit Log", period: { start: "1900-01-01", end: "9999-12-31" } },
        "csv",
      ),
    ).toBe("Audit Log for All Time.csv");
  });

  it("drops characters a file name can't hold", () => {
    expect(
      reportFileName({ companyName: 'Acme / "Widgets": Inc.', title: "Item Sales", period }, "csv"),
    ).toBe("Acme - -Widgets- Inc. - Item Sales for 2026-10-01 to 2026-12-31.csv");
  });
});
