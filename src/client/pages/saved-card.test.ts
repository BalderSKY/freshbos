import { describe, expect, it } from "vite-plus/test";
import { autoPayDeclinedText, failureReason, pendingChargeText } from "./saved-card";

describe("AutoPay banner", () => {
  // Was a bug: "…pay with the invoice's link.. It won't be retried automatically".
  it("doesn't double the full stop after a message that has one", () => {
    expect(
      failureReason(
        "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link.",
      ),
    ).toBe(
      "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link",
    );
    expect(failureReason("Your card was declined")).toBe("Your card was declined");
    expect(failureReason(null)).toBe("the payment didn't go through");
    expect(failureReason("  ")).toBe("the payment didn't go through");
  });

  // Was a nit: "…pay with the invoice's link. It won't be retried automatically; the client can pay
  // with the invoice's link."
  it("says to use the invoice's link once", () => {
    const old = autoPayDeclinedText(
      "The client's bank wants them to confirm this payment, so they need to pay with the invoice's link.",
    );
    expect(old.match(/invoice's link/g)).toHaveLength(1);
    expect(
      autoPayDeclinedText("The client's bank wants them to confirm this payment themselves."),
    ).toBe(
      "AutoPay declined: The client's bank wants them to confirm this payment themselves. It won't be retried automatically; the client can pay with the invoice's link.",
    );
  });
});

describe("pending charge notice", () => {
  it("shows a Charge Card bank debit while it clears, not only AutoPay's (#363)", () => {
    const text = pendingChargeText(
      { kind: "charge", method: "bank", amount: "100.00" },
      "Bank account ending 6789",
      "CAD",
    );
    expect(text).toMatch(
      /^Payment processing: .*100\.00 from Bank account ending 6789 is being debited\./,
    );
    expect(text).toContain("Bank payments take a few business days to clear");
    expect(pendingChargeText({ method: "bank" }, "The saved bank account")).toMatch(
      /^AutoPay: The saved bank account is being debited\./,
    );
  });
});
