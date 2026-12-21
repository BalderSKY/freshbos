import { create, createClient, expect, test, today, uniq } from "./helpers";

// ▶ on a logged entry while the timer still holds time that isn't logged: the timer says so and asks
// whether to log that time first or discard it, then times the entry. The held time is never
// dropped unasked.
test("play on an entry while the timer holds time asks to log or discard it, then times the entry", async ({
  page,
}) => {
  const note = uniq("Homepage copy");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  const holdTimeThenPlay = async () => {
    await page.goto("/time-tracking");
    await expect(play).toBeVisible();
    // The timer holds 15:30 from earlier (its saved state: one per business, and the first one's).
    await page.evaluate(() => {
      const held = JSON.stringify({ running: false, elapsedSec: 930, startedAtMs: null });
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
      for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
    });
    await page.reload();
    await play.click();
    const ask = timer.getByRole("alert");
    await expect(ask).toHaveText(
      /The timer still has 00:15:30 from earlier that isn't logged\. Log it first, or discard it and start timing this entry\./,
    );
    return ask;
  };

  // Cancel keeps the held time, as it was.
  await (await holdTimeThenPlay()).getByRole("button", { name: "Cancel" }).click();
  await expect(timer.getByRole("alert")).toHaveCount(0);
  await expect(timer).toContainText("00:15:30");
  await expect(timer.getByRole("button", { name: "Resume" })).toBeVisible();

  // Discard it: the entry's own time runs on.
  await (await holdTimeThenPlay()).getByRole("button", { name: "Discard it" }).click();
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer).toContainText(/01:00:0\d/);
  await expect(timer).toContainText("Resuming the entry on");
  await expect(timer.getByLabel("Note")).toHaveValue(note);

  // Log it first: the held time becomes its own entry, then the entry's time runs on.
  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await (await holdTimeThenPlay()).getByRole("button", { name: "Log it first" }).click();
  expect((await (await logged).json()).data.duration).toBe(960);
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer).toContainText(/01:00:0\d/);
  await expect(timer.getByLabel("Note")).toHaveValue(note);
});

// Pausing a running held timer keeps the prompt open; only Resume dismisses it to keep the held time.
test("Pause keeps the busy-timer prompt open and Resume dismisses it", async ({ page }) => {
  const note = uniq("Pause keep");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({
      running: true,
      elapsedSec: 930,
      startedAtMs: Date.now() - 2000,
    });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await page.reload();
  await play.click();
  const ask = timer.getByRole("alert");
  await expect(ask).toContainText("The timer is still running, and that time isn't logged.");

  await timer.getByRole("button", { name: "Pause" }).click();
  await expect(ask).toContainText(/The timer still has 00:15:3\d from earlier that isn't logged\./);

  await timer.getByRole("button", { name: "Resume" }).click();
  await expect(timer.getByRole("alert")).toHaveCount(0);
  await expect(timer).toContainText(/00:15:3\d/);
});

// If localStorage holds time that this tab's React state doesn't have yet, play must load and keep
// that held time instead of wiping it with stale empty state.
test("play loads held time from storage instead of wiping it with stale state", async ({
  page,
}) => {
  const note = uniq("Stale state");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({ running: false, elapsedSec: 930, startedAtMs: null });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await play.click();
  const ask = timer.getByRole("alert");
  await expect(ask).toContainText("The timer still has 00:15:30 from earlier that isn't logged.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(timer).toContainText("00:15:30");
});

// Right after starting a timer (< 1s elapsed), handleLogTime ignores tracked <= 0, so Log it first
// waits until there is at least 1 second to log instead of silently doing nothing.
test("Log it first waits until a newly started timer has 1 second recorded", async ({ page }) => {
  const note = uniq("First second");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({ running: true, elapsedSec: 0, startedAtMs: Date.now() });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await play.click();
  const ask = timer.getByRole("alert");
  const logFirst = ask.getByRole("button", { name: "Log it first" });
  await expect(logFirst).toBeDisabled();
  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await expect(logFirst).toBeEnabled({ timeout: 3000 });
  await logFirst.click();
  expect((await (await logged).json()).data.duration).toBe(60);
  await expect(timer.getByLabel("Note")).toHaveValue(note);
});

// Keyboard users land on the alert when pressing Enter on play, and return to play when it closes.
test("busy-timer prompt takes focus on open and returns it to play when it closes", async ({
  page,
}) => {
  const note = uniq("Focus path");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({ running: false, elapsedSec: 930, startedAtMs: null });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await page.reload();
  await play.focus();
  await page.keyboard.press("Enter");
  const ask = timer.getByRole("alert");
  await expect(ask).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Log it first" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Discard it" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(play).toBeFocused();

  // Log it first goes away with the prompt once the time is logged: focus goes back to play too.
  await page.keyboard.press("Enter");
  await expect(ask).toBeFocused();
  await page.keyboard.press("Tab");
  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await page.keyboard.press("Enter");
  await logged;
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(play).toBeFocused();
});

// Covers held time with a client, resuming the same entry directly, and cross-tab logging (#275).
test("held time with a client, same-entry resume, and cross-tab logging work together", async ({
  page,
  context,
}) => {
  const client = await createClient(page);
  const note = uniq("Client timer");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });

  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  // Hold time belonging to a client, then log it from a second /timer tab.
  await page.evaluate(
    ({ clientId }) => {
      const held = JSON.stringify({
        running: false,
        elapsedSec: 930,
        startedAtMs: null,
        clientSourceId: clientId,
        billable: true,
      });
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
      for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
    },
    { clientId: client.sourceId },
  );
  await page.reload();
  await play.click();
  await expect(timer.getByRole("alert")).toContainText("00:15:30");

  const popout = await context.newPage();
  await popout.goto("/timer");
  const logged = popout.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await popout.getByRole("button", { name: "Log Time" }).click();
  const created = (await (await logged).json()).data;
  expect(created.duration).toBe(960);
  expect(created.clientSourceId).toBe(client.sourceId);
  await popout.close();

  // First tab starts the entry whose play was pressed.
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer.getByLabel("Note")).toHaveValue(note);

  // Pressing play again on the entry already being resumed carries on without asking. Minimize the
  // timer first, as a person would: the open panel can sit over the row.
  await timer.getByTitle("Minimize").click();
  await play.click();
  await expect(timer.getByRole("alert")).toHaveCount(0);
  await expect(timer.getByLabel("Note")).toHaveValue(note);
  expect(entry.sourceId).toBeTruthy();
});
