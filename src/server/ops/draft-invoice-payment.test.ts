/**
 * A payment on a draft invoice is refused (#1018): as in FreshBooks, a draft has no Add a Payment,
 * Mark as Paid or Apply Credit; it is sent, or marked sent, first. Deposits are requested on sent
 * invoices, so no deposit flow needs a payment on a draft.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup(status: "draft" | "sent") {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data;
  const invoice = (
    await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status,
      lines: [{ name: "Work", qty: 1, unitCost: 7 }],
    })
  ).json.data;
  const pay = (body: Record<string, unknown> = {}) =>
    t!.request("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: "7.00",
      type: "Bank Transfer",
      ...body,
    });
  const get = async () =>
    (await t!.request("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
  return { t, invoice, pay, get };
}

describe("payments on a draft invoice (#1018)", () => {
  it("are refused with what to do instead", async () => {
    const { pay, get } = await setup("draft");
    const res = await pay();
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/Send or mark the invoice as sent first/);
    const inv = await get();
    expect(inv.outstanding).toBe("7.00");
    expect(inv.v3Status).toBe("draft");
    const payments = (await t!.request("GET", "/api/resources/payments")).json.data as unknown[];
    expect(payments).toHaveLength(0);
  });

  it("are recorded once the draft is marked sent", async () => {
    const { t, invoice, pay, get } = await setup("draft");
    expect(
      (
        await t.request("PUT", `/api/resources/invoices/${invoice.sourceId}`, {
          status: "sent",
        })
      ).status,
    ).toBe(200);
    expect((await pay()).status).toBe(201);
    expect((await get()).paymentStatus).toBe("paid");
  });

  it("Mark as Paid twice records one payment: the second sees the balance is gone", async () => {
    const { pay, get } = await setup("sent");
    expect((await pay({ expectedOutstanding: "7.00" })).status).toBe(201);
    const again = await pay({ expectedOutstanding: "7.00" });
    expect(again.status).toBe(409);
    expect(again.json.code).toBe("balance_changed");
    expect(again.json.outstanding).toBe("0.00");
    expect((await get()).outstanding).toBe("0.00");
  });
});
