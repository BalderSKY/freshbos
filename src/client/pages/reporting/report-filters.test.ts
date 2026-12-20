import { describe, expect, it } from "vite-plus/test";
import { applyQuickFilter, isQuickFilterActive, reportFilters } from "./report-filters";

// Quick filters on Profit and Loss and Revenue by Client (#964).
const quick = (label: string) =>
  reportFilters("profit-loss").quickFilters.find((q) => q.label === label)!;

describe("quick filters (#964)", () => {
  it("% of Income turns on and off without touching the period or comparison", () => {
    const search = { preset: "lastQuarter", compare: "previous-year" as const };
    const on = applyQuickFilter(search, quick("% of Income"));
    expect(on).toEqual({ ...search, percentOfIncome: "show" });
    expect(isQuickFilterActive(on, quick("% of Income"))).toBe(true);
    expect(applyQuickFilter(on, quick("% of Income"))).toEqual(search);
  });

  it("a period chip sets the period and comparison and keeps the rest", () => {
    const next = applyQuickFilter(
      { preset: "lastQuarter", compare: "previous-year", percentOfIncome: "show", clients: "c1" },
      quick("This Year"),
    );
    expect(next).toEqual({ preset: "thisYear", percentOfIncome: "show", clients: "c1" });
    expect(applyQuickFilter({}, quick("This Year vs Last Year"))).toEqual({
      preset: "thisYear",
      compare: "previous-year",
    });
  });

  it("This Year is active on the default period", () => {
    expect(isQuickFilterActive({}, quick("This Year"))).toBe(true);
    expect(isQuickFilterActive({ compare: "previous-year" }, quick("This Year vs Last Year"))).toBe(
      true,
    );
    expect(isQuickFilterActive({ preset: "lastQuarter" }, quick("This Year"))).toBe(false);
    expect(
      isQuickFilterActive({ start: "2026-01-01", end: "2026-02-01" }, quick("This Year")),
    ).toBe(false);
  });
});
