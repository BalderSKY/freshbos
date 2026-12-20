import { create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

test("Profitability Details shows one project from ?project=, and its rows open their records", async ({
  page,
}) => {
  const client = await createClient(page);
  const mine = await create(page, "projects", {
    title: uniq("Website"),
    clientSourceId: client.sourceId,
  });
  const other = await create(page, "projects", {
    title: uniq("Brochure"),
    clientSourceId: client.sourceId,
  });
  const vendor = uniq("Example Shop");
  const expense = await create(page, "expenses", {
    vendor,
    amount: 12,
    date: today(),
    projectSourceId: mine.sourceId,
  });
  await create(page, "expenses", {
    vendor: uniq("Other Shop"),
    amount: 7,
    date: today(),
    projectSourceId: other.sourceId,
  });

  await page.goto(`/reports/profitability-details?project=${mine.sourceId}`);
  const main = page.getByRole("main");
  await expect(main).toContainText(mine.title);
  await expect(main).not.toContainText(other.title);
  await expect(page.getByRole("button", { name: "Show all projects" })).toBeVisible();

  // The expense row's amount (the Expenses column) opens the expense.
  await main.getByRole("row").filter({ hasText: vendor }).getByRole("cell").nth(4).click();
  await expect(page).toHaveURL(new RegExp(`/expenses/${expense.sourceId}`));
});

test("a report cell looks like a link only when it opens something", async ({ page }) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 100, { createDate: today(), dueDate: today() });

  await page.goto(`/reports/accounts-aging?asOf=${today()}`);
  const row = page.getByRole("main").getByRole("row").filter({ hasText: client.organization });
  const total = row.getByRole("cell").last();
  await expect(total).toContainText("100");
  await expect(total).toHaveCSS("cursor", "default");
});
