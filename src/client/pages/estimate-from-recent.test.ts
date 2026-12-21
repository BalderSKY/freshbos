import { describe, expect, it } from "vite-plus/test";
import type { EstimateRow } from "../lib/api";
import { computeDocumentTotals } from "./documents/totals";
import { estimateCopyEditorData } from "./forms";

// Create from Recent… (#515): a new estimate starts with what Duplicate copies, with a new number.
describe("estimateCopyEditorData", () => {
  const est = {
    sourceId: "e1",
    clientSourceId: "c1",
    estimateNumber: "EST-0007",
    createDate: "2025-01-02",
    currencyCode: "EUR",
    amount: "90.00",
    discountValue: "10",
    rawJson: {
      lines: [{ name: "Design", description: "Logo", qty: 2, unitCost: "50", taxName1: "VAT" }],
      notes: "Thanks!",
      terms: "Valid for 30 days",
      po_number: "PO-1",
      depositPercent: 25,
      dueDate: "2025-02-01",
    },
  } as unknown as EstimateRow;

  it("copies lines, discount, deposit, notes, terms and PO but not the number or dates", () => {
    const data = estimateCopyEditorData(est, undefined);
    expect(data).toMatchObject({
      type: "estimate",
      documentNumber: "",
      currencyCode: "EUR",
      poNumber: "PO-1",
      discountPercent: 10,
      depositPercent: 25,
      notes: "Thanks!",
      terms: "Valid for 30 days",
    });
    expect(data.issueDate).toBeUndefined();
    expect(data.dueDate).toBeUndefined();
    expect(data.lines).toHaveLength(1);
    expect(data.lines?.[0]).toMatchObject({ name: "Design", qty: 2 });
  });

  it("keeps a proposal a proposal", () => {
    const proposal = {
      ...est,
      rawJson: { ...(est.rawJson as object), documentType: "proposal" },
    } as EstimateRow;
    expect(estimateCopyEditorData(proposal, undefined).type).toBe("proposal");
  });

  it("keeps compoundedTax after dropping late fee and bad debt lines so totals hold without taxes", () => {
    const compoundEst = {
      ...est,
      currencyCode: "USD",
      discountValue: "0",
      rawJson: {
        lines: [
          { name: "Late Fee", qty: 1, unitCost: "25", late_fee: true },
          { name: "Bad Debt", qty: 1, unitCost: "-10" },
          {
            name: "Site photos",
            qty: 1,
            unitCost: "200",
            taxName1: "HST",
            taxPercent1: 13,
            taxName2: "Levy",
            taxPercent2: 10,
            compoundedTax: true,
          },
          {
            name: "Prints",
            qty: 1,
            unitCost: "100",
            taxName1: "HST",
            taxPercent1: 13,
            taxName2: "Levy",
            taxPercent2: 10,
            compounded_tax: true,
          },
        ],
      },
    } as unknown as EstimateRow;
    const data = estimateCopyEditorData(compoundEst, undefined);
    expect(data.lines).toHaveLength(2);
    expect(data.lines?.map((l) => l.compoundedTax)).toEqual([true, true]);
    expect(computeDocumentTotals(data.lines!, { currency: "USD" }).total).toBe(372.9);
  });
});
