import { api, create, createClient, createInvoice, expect, test, uniq } from "./helpers";

test("an invoice with a payment keeps its currency in the editor, also with another client", async ({
  page,
}) => {
  const client = await createClient(page);
  const europe = uniq("Initech Europe");
  await create(page, "clients", { organization: europe, currencyCode: "EUR" });
  const invoice = await createInvoice(page, client.sourceId, 100, { currencyCode: "USD" });
  const path = `/api/resources/invoices/${invoice.sourceId}`;

  const pickEurope = async () => {
    await page.goto(`/invoices/${invoice.sourceId}/edit`);
    await page.getByText("Currency", { exact: true }).first().click();
    await page.getByRole("button", { name: "Change Client" }).click();
    await page.getByPlaceholder("Search clients...").fill(europe);
    await page.getByRole("button", { name: europe }).click();
    await expect(page.getByRole("main")).toContainText(europe);
  };
  const currency = page.getByRole("combobox", { name: "Currency" });

  // Not paid yet: the invoice takes the client's currency.
  await pickEurope();
  await expect(currency).toBeEnabled();
  await expect(currency).toHaveValue("EUR");

  await create(page, "payments", {
    invoiceSourceId: invoice.sourceId,
    amount: "40.00",
    type: "Check",
  });
  await pickEurope();
  await expect(currency).toBeDisabled();
  await expect(currency).toHaveAccessibleDescription("An invoice with payments keeps its currency");
  await expect(currency).toHaveValue("USD");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
  const saved = (await api(page, "GET", path)).data;
  expect([saved.currencyCode, saved.paidAmount]).toEqual(["USD", "40.00"]);
  expect(saved.clientSourceId).not.toBe(client.sourceId);
});
