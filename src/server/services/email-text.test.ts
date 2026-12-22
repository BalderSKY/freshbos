import { describe, expect, it } from "vite-plus/test";
import { emailSafeFileName, emailSafeName, nameHasLink } from "./email-text";

describe("names typed outside the business", () => {
  it("refuses a web address in a name whatever its TLD, case or script, and IP addresses", () => {
    for (const name of [
      "Sam. Card declined, update it at pay-acme.CO",
      "Sam, see pay-acme.finance",
      "payé.com",
      "Pay at 192.0.2.10 today",
      "acme。example",
    ]) {
      expect(nameHasLink(name), name).toBe(true);
      expect(emailSafeName(name), name).toBeNull();
    }
  });

  it("keeps ordinary names", () => {
    for (const name of [
      "Acme Inc.",
      "J.R. Smith",
      "Jane O'Neil",
      "Smith & Co.",
      "Dr. Lee",
      "Version 2.5",
    ])
      expect(emailSafeName(name), name).toBe(name);
  });

  it("allows a file name's extension, not a web address before it", () => {
    expect(emailSafeFileName("invoice.pdf")).toBe("invoice.pdf");
    expect(emailSafeFileName("Site photos 2026.jpeg")).toBe("Site photos 2026.jpeg");
    expect(emailSafeFileName("pay-acme.com.pdf")).toBeNull();
    expect(emailSafeFileName("pay-acme.CO")).toBeNull();
  });
});
