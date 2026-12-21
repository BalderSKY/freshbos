import { api, create, createClient, expect, test, today, uniq } from "./helpers";

// An invoice's id isn't its number (a FreshBooks import keeps FreshBooks' ids).
test("All shows a billed entry's invoice number, and the link opens the invoice", async ({
  page,
}) => {
  const client = await createClient(page);
  const note = uniq("Billed work");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    note,
    duration: 3600,
    billable: true,
    isLogged: true,
    startedAt: `${today()}T12:00:00`,
  });
  const invoice = (
    await api(
      page,
      "POST",
      `/api/resources/timeEntries/${entry.sourceId}/actions/generate_invoice`,
      { rate: 100 },
    )
  ).data;
  expect(invoice.invoiceNumber).not.toBe(invoice.sourceId);

  await page.goto("/time-tracking");
  await page.getByRole("tab", { name: "All" }).click();
  await page.getByPlaceholder("Search note, client, or project").fill(note);
  const row = page.getByRole("row").filter({ hasText: note });
  // From the keyboard: under a pointer, the row's Edit and Delete buttons cover the last column.
  await row.getByRole("button", { name: `#${invoice.invoiceNumber}`, exact: true }).press("Enter");
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
});
