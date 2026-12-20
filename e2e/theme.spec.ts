import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import { createClient, createInvoice, expect, test } from "./helpers";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FAILING_IMPACTS = new Set(["serious", "critical"]);

async function expectDarkA11yClean(page: Page, label: string, testInfo: TestInfo) {
  await page.waitForLoadState("networkidle").catch(() => {});
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const describe = (v: (typeof results.violations)[number]) =>
    `${v.impact} ${v.id}: ${v.help}\n${v.nodes
      .slice(0, 5)
      .map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").join(" ") ?? ""}`)
      .join("\n")}`;
  const failing = results.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? ""));
  const other = results.violations.filter((v) => !FAILING_IMPACTS.has(v.impact ?? ""));
  if (other.length) {
    await testInfo.attach(`axe dark ${label} (moderate)`, {
      body: other.map(describe).join("\n"),
      contentType: "text/plain",
    });
  }
  expect.soft(failing.map(describe), `dark mode ${label} (${page.url()})`).toEqual([]);
}

test("dark theme follows system preference, persists manual overrides, keeps paper sheets light, and passes WCAG 2.2 AA", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 450);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();

  const systemMeta = await page.locator('meta[name="color-scheme"]').getAttribute("content");
  expect(systemMeta).toBe("light dark");

  const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(darkBg).toBe("rgb(12, 17, 27)");

  await page.emulateMedia({ colorScheme: "light" });
  const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(lightBg).toBe("rgb(250, 251, 252)");

  const accountBtn = page.getByRole("button", { name: /account menu/i });
  await accountBtn.click();
  await page.getByRole("radio", { name: "Dark" }).click();

  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
  expect(await page.evaluate(() => localStorage.getItem("color-scheme"))).toBe("dark");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(12, 17, 27)",
  );

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(12, 17, 27)",
  );

  const pages = [
    "/",
    "/invoices",
    `/invoices/${invoice.sourceId}`,
    `/invoices/${invoice.sourceId}/edit`,
    "/estimates",
    "/clients",
    "/payments",
    "/expenses",
    "/projects",
    "/time-tracking",
    "/accounting",
    "/reports",
    "/reports/profit-loss",
    "/bills",
    "/vendors",
    "/banking",
    "/items",
    "/team-members",
    "/settings",
    "/settings/business",
    "/settings/payments",
  ];

  for (const path of pages) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
    await expectDarkA11yClean(page, path, testInfo);
  }

  await page.goto(`/invoices/${invoice.sourceId}`);
  const paperBg = await page
    .locator(".ui-paper-sheet")
    .first()
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(paperBg).toBe("rgb(255, 255, 255)");

  await page.getByRole("button", { name: /account menu/i }).click();
  await expectDarkA11yClean(page, "account menu", testInfo);
  await page.getByRole("button", { name: /your account/i }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectDarkA11yClean(page, "your account modal", testInfo);
  await page.getByRole("button", { name: /close/i }).first().click();

  await page.getByRole("button", { name: /account menu/i }).click();
  await page.getByRole("radio", { name: "System" }).click();
  expect(await page.evaluate(() => localStorage.getItem("color-scheme"))).toBeNull();
  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe(
    "light dark",
  );
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(250, 251, 252)",
  );
});

test("login screen renders dark theme and passes WCAG 2.2 AA", async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    colorScheme: "dark",
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  try {
    await page.goto("/login");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe("rgb(12, 17, 27)");
    await expectDarkA11yClean(page, "/login", testInfo);
  } finally {
    await context.close();
  }
});
