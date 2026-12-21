/**
 * GET /api/invoices/next-number and /api/estimates/next-number (#717): the number New Invoice and
 * New Estimate show is the one the server then gives the document (#513 numbering).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("next document number", () => {
  it("matches the number a new invoice or estimate is saved with", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const acme = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const next = async (kind: string) =>
      (await app.request("GET", `/api/${kind}/next-number`)).json.data.number as string;

    expect(await next("invoices")).toBe("0000001");
    expect(await next("estimates")).toBe("0000001");

    await app.request("POST", "/api/resources/invoices", {
      clientSourceId: acme.sourceId,
      invoiceNumber: "INV-0099",
      lines: [{ name: "Work", qty: 1, unitCost: 10 }],
    });
    expect(await next("invoices")).toBe("INV-0100");
    const inv = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: acme.sourceId,
        lines: [{ name: "Work", qty: 1, unitCost: 10 }],
      })
    ).json.data;
    expect(inv.invoiceNumber).toBe("INV-0100");

    await app.request("POST", "/api/resources/estimates", {
      clientSourceId: acme.sourceId,
      estimateNumber: "EST-100",
      lines: [{ name: "Work", qty: 1, unitCost: 10 }],
    });
    expect(await next("estimates")).toBe("EST-101");
    // Estimates and invoices are numbered separately.
    expect(await next("invoices")).toBe("INV-0101");
  });

  it("continues the last credit's number, prefix and all", async () => {
    t = createTestApp();
    const app = t;
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const acme = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const credit = async (creditNumber?: string) =>
      (
        await app.request("POST", "/api/resources/creditNotes", {
          clientSourceId: acme.sourceId,
          amount: "10",
          creditNumber,
        })
      ).json.data.creditNumber as string;

    expect(await credit()).toBe("0000001");
    expect(await credit()).toBe("0000002");
    await credit("CN-0100");
    expect(await credit()).toBe("CN-0101");
    expect(await credit()).toBe("CN-0102");
  });
});
