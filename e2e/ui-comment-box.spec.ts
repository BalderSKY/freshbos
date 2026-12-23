import { create, createClient, createInvoice, expect, test } from "./helpers";

for (const kind of ["invoice", "estimate"] as const) {
  test(`History and Comments on an ${kind}: a comment keeps its lines, and the cards are evenly spaced`, async ({
    page,
  }) => {
    const client = await createClient(page);
    const doc =
      kind === "invoice"
        ? await createInvoice(page, client.sourceId, 40)
        : await create(page, "estimates", {
            clientSourceId: client.sourceId,
            lines: [{ name: "Design", qty: 1, unitCost: 40 }],
          });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/${kind}s/${doc.sourceId}`);

    const box = page.getByRole("textbox", { name: "Comment", exact: true });
    const add = page.getByRole("button", { name: "Add Comment" });
    const reply = page.getByRole("textbox", { name: "Reply to the client" });
    for (const field of [box, reply]) {
      // Three lines fit without scrolling.
      await field.fill("1\n2\n3");
      expect(await field.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(
        0,
      );
      await field.fill("");
    }
    await box.fill("  \n ");
    await expect(add).toBeDisabled();
    await box.fill("Called the client.");
    await box.press("Enter");
    await box.pressSequentially("Sent a new copy.");
    await expect(box).toHaveValue("Called the client.\nSent a new copy.");
    await add.click();
    await expect(box).toHaveValue("");
    const posted = page
      .locator(`#${kind}-history-body`)
      .getByText("Called the client.\nSent a new copy.");
    await expect(posted).toBeVisible();
    // innerText has the line break only when the page shows it.
    expect(await posted.innerText()).toBe("Called the client.\nSent a new copy.");

    const gaps = await page.locator(".doc-side").evaluate((side) => {
      const cards = [...side.children].map((card) => card.getBoundingClientRect());
      return cards.slice(1).map((card, i) => Math.round(card.top - cards[i].bottom));
    });
    expect(gaps.length).toBeGreaterThanOrEqual(2);
    expect(new Set(gaps), `gaps ${gaps.join(", ")}`).toEqual(new Set([24]));
  });
}
