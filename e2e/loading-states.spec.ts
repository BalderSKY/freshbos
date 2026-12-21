import type { Locator, Page, Route } from "@playwright/test";
import { create, expect, test, uniq } from "./helpers";

/**
 * "Nothing here" is only said once the answer is in: while a list loads, or after it failed to, the
 * page says that instead.
 */

type Answer = { status?: number; json: unknown };
const FAILED: Answer = { status: 500, json: { error: "Unavailable" } };
const EMPTY: Answer = { json: { data: [] } };

/** Holds the page's GETs of `path` until answer() is called, then gives them all that answer. */
async function holdGet(page: Page, path: string) {
  let current: Answer | null = null;
  const held: Route[] = [];
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (route.request().method() !== "GET") await route.fallback();
      else if (current) await route.fulfill(current);
      else held.push(route);
    },
  );
  return {
    answer: async (next: Answer) => {
      current = next;
      for (const route of held.splice(0)) await route.fulfill(next);
    },
    hold: () => {
      current = null;
    },
    /** How many requests are waiting for an answer. */
    waiting: () => held.length,
  };
}

/** Loading, then failed with Retry, then (retried) really empty: `empty` shows only in the last. */
async function expectThreeStates(
  area: Locator,
  gate: Awaited<ReturnType<typeof holdGet>>,
  { failed, empty, answer = EMPTY }: { failed: string; empty: string; answer?: Answer },
) {
  await expect(area.getByText("Loading…")).toBeVisible();
  await expect(area.getByText(empty)).toHaveCount(0);

  await gate.answer(FAILED);
  await expect(area.getByText(failed)).toBeVisible();
  await expect(area.getByText(empty)).toHaveCount(0);

  await gate.answer(answer);
  await area.getByRole("button", { name: "Retry" }).click();
  await expect(area.getByText(empty)).toBeVisible();
  await expect(area.getByText(failed)).toHaveCount(0);
  await expect(area.getByText("Loading…")).toHaveCount(0);
}

const SERVICES = "/api/resources/services";

test.describe("services checklist", () => {
  const states = {
    failed: "Couldn't load services.",
    empty: "No services yet. Add them under Items & Services.",
  };

  test("Settings → Time Tracking", async ({ page }) => {
    const services = await holdGet(page, SERVICES);
    await page.goto("/settings/time-tracking");
    const list = page.getByRole("group", { name: "Default services for new projects" });
    await expectThreeStates(list, services, states);
  });

  test("New Project and Edit Project", async ({ page }) => {
    const project = await create(page, "projects", {
      title: uniq("Loading services"),
      projectType: "hourly_rate",
    });
    for (const path of ["/projects/new", `/projects/${project.sourceId}/edit`]) {
      const services = await holdGet(page, SERVICES);
      await page.goto(path);
      await expectThreeStates(page.getByRole("group", { name: "Services" }), services, states);
      await page.unrouteAll();
    }
  });
});

test.describe("the Service dropdown says the services are loading or didn't load", () => {
  /** Opens `path` and its form with the services held, failed and then really empty. */
  async function expectLabels(page: Page, path: string, openForm: () => Promise<void>) {
    const none = page.getByLabel("Service", { exact: true }).locator("option").first();
    const services = await holdGet(page, SERVICES);
    await page.goto(path);
    await openForm();
    await expect(none).toHaveText("Loading services…");
    await services.answer(FAILED);
    await expect(none).toHaveText("Couldn't load services");

    await services.answer(EMPTY);
    await page.goto(path);
    await openForm();
    await expect(none).toHaveText("No services yet");
  }

  test("Time Tracking", async ({ page }) => {
    await expectLabels(page, "/time-tracking", () =>
      page.getByRole("button", { name: "New Entry" }).click(),
    );
  });

  test("Projects → Log Time", async ({ page }) => {
    const project = await create(page, "projects", {
      title: uniq("Loading services"),
      projectType: "hourly_rate",
    });
    await expectLabels(page, "/projects", async () => {
      const row = page.getByRole("row").filter({ hasText: project.title });
      await row.getByRole("button", { name: "More" }).click();
      await page.getByRole("menuitem", { name: "Log Time" }).click();
    });
  });

  test("the timer", async ({ page }) => {
    await expectLabels(page, "/timer", async () => {});
  });
});
