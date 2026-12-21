/**
 * Client statements over HTTP: the JSON the app's Statement modal shows, the printable page and the
 * PDF all come from one computation (src/shared/client-statement.ts), so they agree.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { configureEmailBinding } from "./services/email-service";
import {
  generateClientStatementPdfBuffer,
  renderClientStatementHtml,
} from "./services/pdf-service";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  configureEmailBinding(null);
});

async function overpaidClient() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: "USD",
    })
  ).json.data;
  const invoice = async (amount: number, createDate: string) =>
    (
      await t!.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate,
        currencyCode: "USD",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      })
    ).json.data;
  const a = await invoice(200, "2026-03-01");
  const b = await invoice(120, "2026-03-02");
  await invoice(80, "2026-03-03");
  const pay = async (body: Record<string, unknown>) => {
    const res = await t!.request("POST", "/api/resources/payments", {
      currencyCode: "USD",
      ...body,
    });
    expect(res.status).toBe(201);
    return res.json.data;
  };
  await pay({ invoiceSourceId: a.sourceId, amount: 50, date: "2026-03-10", type: "Bank Transfer" });
  // $50 more than the invoice's balance: $50 becomes Overpayment credit.
  await pay({ invoiceSourceId: a.sourceId, amount: 200, date: "2026-03-11", type: "Check" });
  const credits = (await t.request("GET", "/api/resources/creditNotes")).json.data as Array<{
    sourceId: string;
    creditType: string;
  }>;
  const credit = credits.find((c) => c.creditType === "overpayment");
  expect(credit).toBeTruthy();
  // The credit is applied to the $120 invoice.
  await pay({
    invoiceSourceId: b.sourceId,
    amount: 50,
    date: "2026-03-12",
    creditNoteSourceId: credit!.sourceId,
  });
  return { t, client };
}

describe("client statement", () => {
  it("ends the running balance at the balance due when overpayment credit was applied", async () => {
    const { t, client } = await overpaidClient();
    const res = await t.request("GET", `/api/clients/${client.sourceId}/statement?format=json`);
    expect(res.status).toBe(200);
    const st = res.json.data;
    expect(st.closingMinor).toBe(15000);
    expect(st.paidMinor).toBe(25000);
    expect(st.rows.at(-1).balanceMinor).toBe(15000);
    const overpayment = st.rows.find((r: { kind: string }) => r.kind === "overpayment_credit");
    expect(overpayment).toMatchObject({ creditMinor: 0, infoMinor: 5000 });

    const html = renderClientStatementHtml(t.db, client.sourceId) ?? "";
    expect(html).toContain("Overpayment credit #");
    expect(html).not.toContain("Credit Note #");
    expect(html).toContain("$150.00");
    expect(html).not.toContain("$100.00");
  }, 30_000);

  it("adds a section for each other currency the client was invoiced in", async () => {
    const { t, client } = await overpaidClient();
    const eur = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2026-03-05",
      currencyCode: "EUR",
      lines: [{ name: "Work", qty: 1, unitCost: 75 }],
    });
    expect(eur.status).toBe(201);
    const st = (await t.request("GET", `/api/clients/${client.sourceId}/statement?format=json`))
      .json.data;
    expect(st.currency).toBe("USD");
    expect(st.closingMinor).toBe(15000);
    expect(st.otherCurrencies).toMatchObject([
      { currency: "EUR", closingMinor: 7500, invoicedMinor: 7500 },
    ]);
    const html = renderClientStatementHtml(t.db, client.sourceId) ?? "";
    expect(html).toContain("Balance Due (EUR)");
    expect(html).toContain("€75.00");
    const pdf = generateClientStatementPdfBuffer(t.db, client.sourceId, {});
    expect(pdf && pdf.length).toBeGreaterThan(1000);
  }, 30_000);

  it("covers only the chosen period, with the balance brought forward", async () => {
    const { t, client } = await overpaidClient();
    const empty = (
      await t.request(
        "GET",
        `/api/clients/${client.sourceId}/statement?format=json&start=2020-01-01&end=2020-12-31`,
      )
    ).json.data;
    expect(empty).toMatchObject({
      openingMinor: 0,
      invoicedMinor: 0,
      paidMinor: 0,
      closingMinor: 0,
      rows: [],
    });
    const html = renderClientStatementHtml(t.db, client.sourceId, {
      start: "2020-01-01",
      end: "2020-12-31",
    });
    expect(html).toContain("No activity in this period.");
    expect(html).not.toContain("$400.00");
    expect(html).not.toContain("$150.00");

    // From the second payment on: the invoices and first payment are the opening balance.
    const later = (
      await t.request(
        "GET",
        `/api/clients/${client.sourceId}/statement?format=json&start=2026-03-11&end=2026-12-31`,
      )
    ).json.data;
    expect(later).toMatchObject({
      openingMinor: 35000,
      invoicedMinor: 0,
      paidMinor: 20000,
      closingMinor: 15000,
    });
    const laterHtml =
      renderClientStatementHtml(t.db, client.sourceId, {
        start: "2026-03-11",
        end: "2026-12-31",
      }) ?? "";
    expect(laterHtml).toContain("Opening Balance");
    expect(laterHtml).toContain("$350.00");

    const pdf = await t.request(
      "GET",
      `/api/clients/${client.sourceId}/statement?format=pdf&start=2026-03-11&end=2026-12-31`,
    );
    expect(pdf.status).toBe(200);
  }, 30_000);

  it("shows one chosen currency, lists the client's currencies, and links invoices with their due date (#968)", async () => {
    const { t, client } = await overpaidClient();
    const eur = await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2026-03-05",
      dueDate: "2026-04-04",
      currencyCode: "EUR",
      lines: [{ name: "Work", qty: 1, unitCost: 75 }],
    });
    expect(eur.status).toBe(201);
    const url = `/api/clients/${client.sourceId}/statement?format=json`;
    const all = (await t.request("GET", url)).json.data;
    expect(all.currencies).toEqual(["USD", "EUR"]);

    const only = (await t.request("GET", `${url}&currency=eur`)).json.data;
    expect(only).toMatchObject({ currency: "EUR", closingMinor: 7500, otherCurrencies: [] });
    expect(only.currencies).toEqual(["USD", "EUR"]);
    expect(only.rows).toMatchObject([
      { kind: "invoice", invoiceSourceId: eur.json.data.sourceId, dueDate: "2026-04-04" },
    ]);
    const usd = (await t.request("GET", `${url}&currency=USD`)).json.data;
    expect(usd).toMatchObject({ currency: "USD", closingMinor: 15000, otherCurrencies: [] });
    // A payment links to the invoice it pays.
    const payment = usd.rows.find((r: { kind: string }) => r.kind === "payment");
    expect(payment.invoiceSourceId).toBeTruthy();
    expect(payment.dueDate).toBeNull();

    // A currency the client has nothing in is refused rather than shown empty.
    expect((await t.request("GET", `${url}&currency=JPY`)).status).toBe(400);
    expect((await t.request("GET", `${url}&currency=nope1`)).status).toBe(400);

    // The printable page and the PDF follow the chosen currency.
    const html = renderClientStatementHtml(t.db, client.sourceId, { currency: "EUR" }) ?? "";
    expect(html).toContain("Balance Due (EUR)");
    expect(html).not.toContain("Balance Due (USD)");
    expect(html).toContain("Invoice Due");
    const pdf = await t.request("GET", `${url.replace("json", "pdf")}&currency=EUR`);
    expect(pdf.status).toBe(200);
  }, 30_000);

  it("refuses emailing a statement for a currency the client has no records in (#968)", async () => {
    const { t, client } = await overpaidClient();
    const send = vi.fn(async () => ({ messageId: "<stmt@example.com>" }));
    configureEmailBinding({ send });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });

    // Client only has USD: JPY must be refused with 400 for both client_statement and statement.
    for (const entityType of ["client_statement", "statement"] as const) {
      const bad = await t.request("POST", "/api/emails/send", {
        entityType,
        entitySourceId: client.sourceId,
        clientSourceId: client.sourceId,
        toEmail: "jane@example.com",
        subject: "Account statement",
        body: "Please see attached.",
        statementCurrency: "JPY",
      });
      expect(bad.status, JSON.stringify(bad.json)).toBe(400);
      expect(bad.json.error).toMatch(/JPY/);
    }
    expect(send).not.toHaveBeenCalled();

    // USD is valid and sends cleanly.
    const ok = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      entitySourceId: client.sourceId,
      clientSourceId: client.sourceId,
      toEmail: "jane@example.com",
      subject: "Account statement",
      body: "Please see attached.",
      statementCurrency: "USD",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  }, 30_000);
});
